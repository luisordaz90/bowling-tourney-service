// tests/player-history.test.js
// KAN-66: a player's record across tournaments and seasons: team, tier, games,
// average, handicap and final placement per edition, newest first, paged.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
const ids = {};

async function player(name) {
  return (await request(app).post('/api/players').send({ name, email: `${randomUUID()}@history.test` })).body.id;
}
async function team(name) {
  return (await request(app).post('/api/teams')
    .send({ name: unique(name), captainName: 'Cap', captainEmail: `${randomUUID()}@history.test` })).body.id;
}

// A paired tournament with one session and one match between two one-bowler teams.
async function tournament(leagueId, { name, startDate, season, year, roster }) {
  const id = (await request(app).post('/api/tournaments').send({
    name: unique(name), startDate, endDate: `${year}-12-31`, leagueId, season, year,
    scheduleType: 'paired', rankingMethod: 'points',
    config: { sessions: { total: 1, frequency: 'weekly', lineupSize: 1 }, registration: { maxTeams: 4 } },
  })).body.id;
  for (const [teamId, playerId] of roster) {
    await request(app).post('/api/registrations/teams').send({ tournamentId: id, teamId });
    await request(app).post('/api/registrations/players').send({ tournamentId: id, teamId, playerId, role: 'captain' });
  }
  const session = (await request(app).post('/api/sessions')
    .send({ tournamentId: id, sessionNumber: 1, sessionDate: startDate })).body.id;
  await request(app).post('/api/matches').send({
    tournamentId: id, homeTeamId: roster[0][0], awayTeamId: roster[1][0], sessionId: session, sessionNumber: 1,
  });
  return id;
}

const bowl = (tournamentId, teamId, playerId, game) => request(app).post('/api/scores')
  .send({ tournamentId, sessionNumber: 1, teamId, playerId, scores: [game, game, game] });
const setStatus = (tournamentId, status) => request(app).put(`/api/tournaments/${tournamentId}`).send({ status });
const history = (query = '') => request(app).get(`/api/statistics/players/${ids.player}/history${query}`);

beforeAll(async () => {
  ids.league = (await request(app).post('/api/leagues').send({ name: unique('History League') })).body.id;
  ids.otherLeague = (await request(app).post('/api/leagues').send({ name: unique('History Other') })).body.id;
  ids.player = await player('History Bowler');
  const [rival1, rival2, rival3] = [await player('Rival 1'), await player('Rival 2'), await player('Rival 3')];
  ids.team2025 = await team('Spring Team');
  ids.team2026 = await team('Autumn Team');
  ids.team2027 = await team('Next Team');
  const [opp1, opp2, opp3] = [await team('Opp 1'), await team('Opp 2'), await team('Opp 3')];

  // 2025: wins its only match, tournament completed → placement 1.
  ids.t2025 = await tournament(ids.league, {
    name: 'Spring Cup', startDate: '2025-03-01', season: 'spring', year: 2025,
    roster: [[ids.team2025, ids.player], [opp1, rival1]],
  });
  expect((await setStatus(ids.t2025, 'active')).status).toBe(200);
  expect((await bowl(ids.t2025, ids.team2025, ids.player, 200)).status).toBe(201);
  expect((await bowl(ids.t2025, opp1, rival1, 150)).status).toBe(201);
  expect((await setStatus(ids.t2025, 'completed')).status).toBe(200);

  // 2026: another team, tier oro, loses; still active → no placement yet.
  ids.t2026 = await tournament(ids.league, {
    name: 'Autumn Cup', startDate: '2026-09-01', season: 'autumn', year: 2026,
    roster: [[ids.team2026, ids.player], [opp2, rival2]],
  });
  await request(app).put('/api/registrations/tournament-players')
    .send({ tournamentId: ids.t2026, playerId: ids.player, category: 'oro' });
  expect((await setStatus(ids.t2026, 'active')).status).toBe(200);
  expect((await bowl(ids.t2026, ids.team2026, ids.player, 180)).status).toBe(201);
  expect((await bowl(ids.t2026, opp2, rival2, 190)).status).toBe(201);

  // 2027: on a roster in another league, nothing bowled yet.
  ids.t2027 = await tournament(ids.otherLeague, {
    name: 'Next Cup', startDate: '2027-01-10', season: 'winter', year: 2027,
    roster: [[ids.team2027, ids.player], [opp3, rival3]],
  });
});

describe('Player history across tournaments', () => {
  it('lists every tournament, newest first, with team, tier, games, average, handicap and placement', async () => {
    const res = await history();
    expect(res.status).toBe(200);
    expect(res.body.pagination).toEqual({ cursor: null, limit: 50 });
    expect(res.body.items).toEqual([
      expect.objectContaining({
        tournamentId: ids.t2027, leagueId: ids.otherLeague, season: 'winter', year: 2027, startDate: '2027-01-10',
        status: 'draft', teamId: ids.team2027, category: null,
        gamesPlayed: 0, average: null, handicap: null, placement: null,
      }),
      expect.objectContaining({
        tournamentId: ids.t2026, leagueId: ids.league, season: 'autumn', year: 2026, status: 'active',
        teamId: ids.team2026, category: 'oro',
        // FLOOR((220 - 180) * 0.9)
        gamesPlayed: 3, average: 180, handicap: 36, placement: null,
      }),
      expect.objectContaining({
        tournamentId: ids.t2025, season: 'spring', year: 2025, status: 'completed', rankingMethod: 'points',
        teamId: ids.team2025, category: null,
        // FLOOR((220 - 200) * 0.9); won the only match → first
        gamesPlayed: 3, average: 200, handicap: 18, placement: 1,
      }),
    ]);
  });

  it('is the same at /api/me/history', async () => {
    const mine = await request(app).get('/api/me/history').set('X-Player-Id', ids.player);
    expect(mine.status).toBe(200);
    expect(mine.body).toEqual((await history()).body);
  });

  it('pages with limit and cursor', async () => {
    const first = await history('?limit=2');
    expect(first.body.items.map(i => i.tournamentId)).toEqual([ids.t2027, ids.t2026]);
    expect(first.body.pagination.cursor).toEqual(expect.any(String));

    const second = await history(`?limit=2&cursor=${first.body.pagination.cursor}`);
    expect(second.body.items.map(i => i.tournamentId)).toEqual([ids.t2025]);
    expect(second.body.pagination.cursor).toBeNull();
  });

  it('rejects a bad limit or cursor with 400 and an unknown player with 404', async () => {
    expect((await history('?limit=0')).status).toBe(400);
    expect((await history('?cursor=nonsense')).body.code).toBe('INVALID_CURSOR');
    expect((await request(app).get(`/api/statistics/players/${randomUUID()}/history`)).status).toBe(404);
  });
});
