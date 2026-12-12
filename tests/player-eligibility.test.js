// tests/player-eligibility.test.js
// KAN-45: league admins suspend, ban and reinstate players; ineligible players can't
// join a roster or have scores submitted in the league.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
const as = playerId => ({ 'X-User-Role': 'player', 'X-Player-Id': playerId });
const ids = {};
const unknown = '00000000-0000-4000-8000-000000000000';

async function player(name) {
  return (await request(app).post('/api/players').send({ name, email: `${randomUUID()}@eligibility.test` })).body.id;
}
const setEligibility = (who, playerId, body, leagueId = ids.league) =>
  request(app).put(`/api/leagues/${leagueId}/eligibility/${playerId}`).set(as(who)).send(body);
const addToRoster = (playerId, teamId = ids.away) => request(app).post('/api/registrations/players')
  .send({ tournamentId: ids.tournament, teamId, playerId, role: 'regular' });
const submit = playerId => request(app).post('/api/scores')
  .send({ tournamentId: ids.tournament, sessionNumber: 1, playerId, teamId: ids.home, scores: [180, 190, 200] });

beforeAll(async () => {
  ids.league = (await request(app).post('/api/leagues').send({ name: unique('Eligibility League') })).body.id;
  ids.otherLeague = (await request(app).post('/api/leagues').send({ name: unique('Eligibility Other') })).body.id;
  ids.tournament = (await request(app).post('/api/tournaments').send({
    name: unique('Eligibility Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId: ids.league,
    scheduleType: 'paired', rankingMethod: 'points',
    config: { sessions: { total: 1, frequency: 'weekly', lineupSize: 2 }, registration: { maxTeams: 4, rosterMax: 4 } },
  })).body.id;
  for (const side of ['home', 'away']) {
    ids[side] = (await request(app).post('/api/teams').send({
      name: unique(side), captainName: 'Cap', captainEmail: `${randomUUID()}@eligibility.test`,
    })).body.id;
    await request(app).post('/api/registrations/teams').send({ tournamentId: ids.tournament, teamId: ids[side] });
  }
  ids.bowler = await player('Aaron Bowler');
  await request(app).post('/api/registrations/players')
    .send({ tournamentId: ids.tournament, teamId: ids.home, playerId: ids.bowler, role: 'captain' });
  await request(app).post('/api/schedule/generate').send({ tournamentId: ids.tournament });

  ids.newcomer = await player('Betty Newcomer');
  ids.expired = await player('Carl Expired');
  ids.admin = await player('League admin');
  ids.otherAdmin = await player('Other league admin');
  await query('INSERT INTO league_admins (player_id, league_id) VALUES ($1, $2), ($3, $4)',
    [ids.admin, ids.league, ids.otherAdmin, ids.otherLeague]);
});

describe('Setting eligibility', () => {
  it('the league admin suspends a player; who and why are recorded', async () => {
    const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();
    const res = await setEligibility(ids.admin, ids.newcomer, { status: 'suspended', reason: 'Unpaid fees', expiresAt });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      playerId: ids.newcomer, playerName: 'Betty Newcomer', leagueId: ids.league,
      status: 'suspended', reason: 'Unpaid fees', effectiveAt: expect.stringMatching(/Z$/),
      expiresAt, inEffect: true, updatedAt: expect.stringMatching(/Z$/), updatedBy: ids.admin,
    });
  });

  it('validates status, reason and expiresAt', async () => {
    const past = new Date(Date.now() - 86400000).toISOString();
    const future = new Date(Date.now() + 86400000).toISOString();
    expect((await setEligibility(ids.admin, ids.newcomer, { status: 'expelled', reason: 'x' })).status).toBe(400);
    expect((await setEligibility(ids.admin, ids.newcomer, { status: 'banned' })).status).toBe(400);
    expect((await setEligibility(ids.admin, ids.newcomer, { status: 'banned', reason: 'x', expiresAt: past })).status).toBe(400);
    expect((await setEligibility(ids.admin, ids.newcomer, { status: 'eligible', expiresAt: future })).status).toBe(400);
  });

  it('a regular player and an admin of another league get 403', async () => {
    expect((await setEligibility(ids.bowler, ids.newcomer, { status: 'banned', reason: 'x' })).status).toBe(403);
    expect((await setEligibility(ids.otherAdmin, ids.newcomer, { status: 'banned', reason: 'x' })).status).toBe(403);
  });

  it('an unknown player or league is 404', async () => {
    const noPlayer = await setEligibility(ids.admin, unknown, { status: 'banned', reason: 'x' });
    expect(noPlayer.status).toBe(404);
    expect(noPlayer.body.code).toBe('PLAYER_NOT_FOUND');
    const noLeague = await request(app).get(`/api/leagues/${unknown}/eligibility`);
    expect(noLeague.status).toBe(404);
    expect(noLeague.body.code).toBe('LEAGUE_NOT_FOUND');
  });
});

describe('Enforcement', () => {
  it('a suspended player can\'t join a roster in the league', async () => {
    const res = await addToRoster(ids.newcomer);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'PLAYER_INELIGIBLE', details: { status: 'suspended', reason: 'Unpaid fees' } });
  });

  it('a banned rostered player can\'t have scores submitted; reinstated, they can', async () => {
    expect((await setEligibility(ids.admin, ids.bowler, { status: 'banned', reason: 'Misconduct' })).status).toBe(200);
    const blocked = await submit(ids.bowler);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('PLAYER_INELIGIBLE');

    const reinstated = await setEligibility(ids.admin, ids.bowler, { status: 'eligible' });
    expect(reinstated.body).toMatchObject({ status: 'eligible', reason: null, expiresAt: null, inEffect: false });
    expect((await submit(ids.bowler)).status).toBe(201);
  });

  it('an expired suspension no longer applies', async () => {
    await setEligibility(ids.admin, ids.expired, { status: 'suspended', reason: 'Late', expiresAt: new Date(Date.now() + 60000).toISOString() });
    await query("UPDATE player_league_eligibility SET expiry_date = now() - interval '1 day' WHERE player_id = $1", [ids.expired]);
    expect((await addToRoster(ids.expired)).status).toBe(201);
  });

  it('a suspension in another league doesn\'t apply here', async () => {
    const elsewhere = await player('Dana Elsewhere');
    await setEligibility(ids.otherAdmin, elsewhere, { status: 'banned', reason: 'Other league only' }, ids.otherLeague);
    expect((await addToRoster(elsewhere)).status).toBe(201);
  });
});

describe('GET /api/leagues/:leagueId/eligibility', () => {
  it('pages through every record once, by name', async () => {
    const seen = [];
    let cursor = null;
    do {
      const res = await request(app).get(`/api/leagues/${ids.league}/eligibility`)
        .query({ limit: 1, ...(cursor && { cursor }) });
      expect(res.status).toBe(200);
      expect(res.body.pagination.limit).toBe(1);
      expect(res.body.items.length).toBeLessThanOrEqual(1);
      seen.push(...res.body.items.map(i => i.playerName));
      cursor = res.body.pagination.cursor;
    } while (cursor);
    expect(seen).toEqual(['Aaron Bowler', 'Betty Newcomer', 'Carl Expired']);
  });

  it('filters by status and reports whether it is in effect', async () => {
    const res = await request(app).get(`/api/leagues/${ids.league}/eligibility?status=suspended`);
    expect(res.body.items.map(i => [i.playerName, i.inEffect])).toEqual([['Betty Newcomer', true], ['Carl Expired', false]]);
    expect(res.body.pagination).toEqual({ cursor: null, limit: 50 });
  });

  it('rejects a cursor from other filters, a malformed one and a bad limit', async () => {
    const first = await request(app).get(`/api/leagues/${ids.league}/eligibility?limit=1`);
    const reused = await request(app).get(`/api/leagues/${ids.league}/eligibility`)
      .query({ status: 'suspended', cursor: first.body.pagination.cursor });
    expect(reused.status).toBe(400);
    expect(reused.body.code).toBe('INVALID_CURSOR');
    expect((await request(app).get(`/api/leagues/${ids.league}/eligibility?cursor=nope`)).body.code).toBe('INVALID_CURSOR');
    expect((await request(app).get(`/api/leagues/${ids.league}/eligibility?limit=0`)).status).toBe(400);
  });
});
