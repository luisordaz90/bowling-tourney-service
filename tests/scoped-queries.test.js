// tests/scoped-queries.test.js
// KAN-19: GET /api/me, and ?scope=managed|playing on the league and tournament lists,
// with `managed` and `myParticipation` on every item.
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

async function player(name) {
  return (await request(app).post('/api/players').send({ name, email: `${randomUUID()}@scope.test` })).body.id;
}
const league = async name => (await request(app).post('/api/leagues').send({ name: unique(name) })).body.id;
const tournament = async (leagueId, extra = {}) => (await request(app).post('/api/tournaments').send({
  name: unique('Scope Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId,
  scheduleType: 'open', rankingMethod: 'pins',
  config: { sessions: { total: 1, frequency: 'weekly' }, registration: { maxTeams: 8 } },
  ...extra,
})).body.id;

const leagues = (who, scope = '') => request(app).get(`/api/leagues${scope}`).set(as(who));
const tournaments = (who, scope = '') => request(app).get(`/api/tournaments${scope}`).set(as(who));
const idsOf = res => res.body.map(item => item.id);

beforeAll(async () => {
  // admin runs league A and bowls in league B; sub is an active substitute in B;
  // removed was on B's roster and left; solo entered league C on their own.
  ids.leagueA = await league('Scope A');
  ids.leagueB = await league('Scope B');
  ids.leagueC = await league('Scope C');
  ids.tournamentA = await tournament(ids.leagueA);
  ids.tournamentB = await tournament(ids.leagueB);
  ids.tournamentC = await tournament(ids.leagueC, { entryType: 'solo' });

  for (const name of ['admin', 'sub', 'removed', 'solo', 'regular']) ids[name] = await player(`Scope ${name}`);
  await query('INSERT INTO league_admins (player_id, league_id) VALUES ($1, $2)', [ids.admin, ids.leagueA]);

  ids.teamB = (await request(app).post('/api/teams')
    .send({ name: unique('Scope Team'), captainName: 'Cap', captainEmail: `${randomUUID()}@scope.test` })).body.id;
  await request(app).post('/api/registrations/teams').send({ tournamentId: ids.tournamentB, teamId: ids.teamB });
  for (const [playerId, role] of [[ids.admin, 'captain'], [ids.sub, 'substitute'], [ids.removed, 'regular']]) {
    await request(app).post('/api/registrations/players')
      .send({ tournamentId: ids.tournamentB, teamId: ids.teamB, playerId, role });
  }
  await request(app).delete(`/api/registrations/players/${ids.removed}?tournamentId=${ids.tournamentB}&teamId=${ids.teamB}`);

  await request(app).post('/api/sessions').send({ tournamentId: ids.tournamentB, sessionNumber: 1, sessionDate: '2026-03-05' });
  const bowled = await request(app).post('/api/scores').send({
    tournamentId: ids.tournamentB, sessionNumber: 1, teamId: ids.teamB, playerId: ids.admin, scores: [180, 190, 200],
  });
  expect(bowled.status, JSON.stringify(bowled.body)).toBe(201);

  const solo = await request(app).post('/api/registrations/solo').send({ tournamentId: ids.tournamentC, playerId: ids.solo });
  expect(solo.status, JSON.stringify(solo.body)).toBe(201);
});

describe('GET /api/me', () => {
  it('returns the player, the superadmin flag and the leagues they administer', async () => {
    const res = await request(app).get('/api/me').set(as(ids.admin));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      player: { id: ids.admin, name: 'Scope admin', email: expect.any(String), status: 'invited' },
      superadmin: false,
      managedLeagues: [{ id: ids.leagueA, name: expect.stringMatching(/^Scope A/) }],
    });
  });

  it('a regular player manages nothing', async () => {
    expect((await request(app).get('/api/me').set(as(ids.regular))).body.managedLeagues).toEqual([]);
  });
});

describe('League list scope', () => {
  it('a league admin who plays elsewhere: managed → A, playing → B, both → A and B, none → all', async () => {
    expect(idsOf(await leagues(ids.admin, '?scope=managed'))).toEqual([ids.leagueA]);
    expect(idsOf(await leagues(ids.admin, '?scope=playing'))).toEqual([ids.leagueB]);
    expect(idsOf(await leagues(ids.admin, '?scope=managed&scope=playing')).sort()).toEqual([ids.leagueA, ids.leagueB].sort());
    expect(idsOf(await leagues(ids.admin, '?scope=managed,playing')).sort()).toEqual([ids.leagueA, ids.leagueB].sort());
    expect(idsOf(await leagues(ids.admin))).toEqual(expect.arrayContaining([ids.leagueA, ids.leagueB, ids.leagueC]));
  });

  it('every item carries managed and myParticipation, whatever the scope', async () => {
    const all = (await leagues(ids.admin)).body;
    expect(all.find(l => l.id === ids.leagueA)).toMatchObject({ managed: true, myParticipation: null });
    expect(all.find(l => l.id === ids.leagueB)).toMatchObject({
      managed: false,
      myParticipation: { roles: ['captain'], isCurrent: true, lastPlayedOn: '2026-03-05' },
    });
    expect(all.find(l => l.id === ids.leagueC)).toMatchObject({ managed: false, myParticipation: null });
  });

  it('an active substitute, a removed player and a solo entrant are all playing', async () => {
    expect((await leagues(ids.sub, '?scope=playing')).body).toEqual([
      expect.objectContaining({ id: ids.leagueB, myParticipation: { roles: ['substitute'], isCurrent: true, lastPlayedOn: null } }),
    ]);
    expect((await leagues(ids.removed, '?scope=playing')).body).toEqual([
      expect.objectContaining({ id: ids.leagueB, myParticipation: { roles: ['regular'], isCurrent: false, lastPlayedOn: null } }),
    ]);
    expect(idsOf(await leagues(ids.solo, '?scope=playing'))).toEqual([ids.leagueC]);
  });

  it('a superadmin manages everything; a regular player manages nothing', async () => {
    const superadmin = await request(app).get('/api/leagues?scope=managed').set({ 'X-User-Role': 'superadmin' });
    expect(idsOf(superadmin)).toEqual(expect.arrayContaining([ids.leagueA, ids.leagueB, ids.leagueC]));
    expect(superadmin.body.every(l => l.managed)).toBe(true);

    const regular = await leagues(ids.regular, '?scope=managed');
    expect(regular.status).toBe(200);
    expect(regular.body).toEqual([]);
  });

  it('rejects an unknown scope with 400', async () => {
    expect((await leagues(ids.admin, '?scope=mine')).status).toBe(400);
  });
});

describe('Tournament list scope', () => {
  it('managed → tournaments in leagues I run; playing → tournaments I\'m rostered in', async () => {
    expect(idsOf(await tournaments(ids.admin, '?scope=managed'))).toEqual([ids.tournamentA]);
    expect(idsOf(await tournaments(ids.admin, '?scope=playing'))).toEqual([ids.tournamentB]);
    expect(idsOf(await tournaments(ids.removed, '?scope=playing'))).toEqual([ids.tournamentB]);

    const all = (await tournaments(ids.admin)).body;
    expect(all.find(t => t.id === ids.tournamentA)).toMatchObject({ managed: true, myParticipation: null });
    expect(all.find(t => t.id === ids.tournamentB)).toMatchObject({
      managed: false, myParticipation: { roles: ['captain'], isCurrent: true, lastPlayedOn: '2026-03-05' },
    });
  });
});

describe('Removed substitutes keep their history', () => {
  it('/me/teams?includeInactive=true lists rosters they left', async () => {
    expect((await request(app).get('/api/me/teams').set(as(ids.removed))).body).toEqual([]);
    const all = (await request(app).get('/api/me/teams?includeInactive=true').set(as(ids.removed))).body;
    expect(all).toEqual([expect.objectContaining({ id: ids.teamB, tournamentId: ids.tournamentB, isActive: false })]);
  });

  it('/me/leagues is deprecated in favour of /leagues?scope=playing', async () => {
    const res = await request(app).get('/api/me/leagues').set(as(ids.sub));
    expect(res.headers.deprecation).toBe('true');
    expect(res.headers.link).toContain('/api/leagues?scope=playing');
  });
});
