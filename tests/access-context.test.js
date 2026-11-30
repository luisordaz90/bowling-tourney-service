// tests/access-context.test.js
// KAN-71: req.access per persona, and the player_memberships index.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');
const loadAccessContext = require('../middleware/loadAccessContext');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
const ids = {};

// Runs the middleware the way Express would, with JWT auth off (test headers).
async function accessFor(headers) {
  const req = { headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) };
  await new Promise((resolve, reject) => loadAccessContext(req, {}, err => (err ? reject(err) : resolve())));
  return req.access;
}

async function league() {
  return (await request(app).post('/api/leagues').send({ name: unique('Access League') })).body.id;
}
async function tournament(leagueId) {
  return (await request(app).post('/api/tournaments').send({
    name: unique('Access Cup'), startDate: '2026-03-01', endDate: '2026-06-01',
    maxTeams: 4, totalSessions: 3, sessionType: 'weekly', leagueId,
  })).body.id;
}
async function team() {
  return (await request(app).post('/api/teams').send({
    name: unique('Access Team'), captainName: 'Cap', captainEmail: `${randomUUID()}@access.test`,
  })).body.id;
}
async function player(name) {
  return (await request(app).post('/api/players').send({ name, email: `${randomUUID()}@access.test` })).body.id;
}
async function roster(tournamentId, teamId, playerId, role) {
  await request(app).post('/api/registrations/players').send({ tournamentId, teamId, playerId, role });
}

beforeAll(async () => {
  ids.leagueA = await league();
  ids.leagueB = await league();
  ids.tournamentB = await tournament(ids.leagueB);
  ids.teamB = await team();
  await request(app).post('/api/registrations/teams').send({ tournamentId: ids.tournamentB, teamId: ids.teamB });

  // League admin of A who captains a team in B
  ids.adminA = await player('Admin of A');
  await query('INSERT INTO league_admins (player_id, league_id) VALUES ($1, $2)', [ids.adminA, ids.leagueA]);
  await roster(ids.tournamentB, ids.teamB, ids.adminA, 'captain');

  ids.regular = await player('Regular');
  await roster(ids.tournamentB, ids.teamB, ids.regular, 'regular');

  ids.removedSub = await player('Removed sub');
  await roster(ids.tournamentB, ids.teamB, ids.removedSub, 'substitute');
  await request(app).delete(`/api/registrations/players/${ids.removedSub}?tournamentId=${ids.tournamentB}&teamId=${ids.teamB}`);

  ids.outsider = await player('Outsider');
});

describe('req.access per persona', () => {
  it('superadmin (test header)', async () => {
    const access = await accessFor({ 'X-User-Role': 'superadmin', 'X-Player-Id': ids.outsider });
    expect(access).toMatchObject({ playerId: ids.outsider, superadmin: true, adminOfLeagues: [], memberships: [] });
  });

  it('league admin of A who captains a team in B', async () => {
    const access = await accessFor({ 'X-User-Role': 'player', 'X-Player-Id': ids.adminA });
    expect(access.superadmin).toBe(false);
    expect(access.adminOfLeagues).toEqual([ids.leagueA]);
    expect(access.memberships).toEqual([
      { tournamentId: ids.tournamentB, teamId: ids.teamB, role: 'captain', isActive: true },
    ]);
  });

  it('regular player', async () => {
    const access = await accessFor({ 'X-User-Role': 'player', 'X-Player-Id': ids.regular });
    expect(access.adminOfLeagues).toEqual([]);
    expect(access.memberships).toEqual([
      { tournamentId: ids.tournamentB, teamId: ids.teamB, role: 'regular', isActive: true },
    ]);
  });

  it('removed substitute keeps the membership as inactive', async () => {
    const access = await accessFor({ 'X-User-Role': 'player', 'X-Player-Id': ids.removedSub });
    expect(access.memberships).toEqual([
      { tournamentId: ids.tournamentB, teamId: ids.teamB, role: 'substitute', isActive: false },
    ]);
  });

  it('the league_admin header grants nothing without an assignment', async () => {
    const access = await accessFor({ 'X-User-Role': 'league_admin', 'X-Player-Id': ids.outsider });
    expect(access).toMatchObject({ superadmin: false, adminOfLeagues: [], memberships: [] });
  });

  it('no player identity', async () => {
    const access = await accessFor({ 'X-User-Role': 'player' });
    expect(access).toEqual({ playerId: null, superadmin: false, adminOfLeagues: [], memberships: [] });
  });
});

describe('Permissions use the grants', () => {
  const newTournament = leagueId => ({
    name: unique('Perm Cup'), startDate: '2026-03-01', endDate: '2026-06-01',
    maxTeams: 4, totalSessions: 3, sessionType: 'weekly', leagueId,
  });

  it('league admin of A can create a tournament in A', async () => {
    const res = await request(app).post('/api/tournaments')
      .set({ 'X-User-Role': 'player', 'X-Player-Id': ids.adminA }).send(newTournament(ids.leagueA));
    expect(res.status).toBe(201);
  });

  it('league admin of A cannot create a tournament in B, where they only play', async () => {
    const res = await request(app).post('/api/tournaments')
      .set({ 'X-User-Role': 'player', 'X-Player-Id': ids.adminA }).send(newTournament(ids.leagueB));
    expect(res.status).toBe(403);
  });
});
