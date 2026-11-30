// tests/team-permissions.test.js
// KAN-13: permissions on POST/PUT/DELETE /api/teams (team identity rule, KAN-32 p).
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

const newTeam = () => ({ name: unique('TP Team'), captainName: 'Cap', captainEmail: `${randomUUID()}@tp.test` });
async function team() {
  return (await request(app).post('/api/teams').send(newTeam())).body.id;
}
async function player(name) {
  return (await request(app).post('/api/players').send({ name, email: `${randomUUID()}@tp.test` })).body.id;
}
async function tournament(leagueId) {
  return (await request(app).post('/api/tournaments').send({
    name: unique('TP Cup'), startDate: '2026-03-01', endDate: '2026-06-01',
    maxTeams: 8, totalSessions: 3, sessionType: 'weekly', leagueId,
  })).body.id;
}
const register = (tournamentId, teamId) => request(app).post('/api/registrations/teams').send({ tournamentId, teamId });
const rename = (headers, teamId) => request(app).put(`/api/teams/${teamId}`).set(headers).send({ name: unique('Renamed') });

beforeAll(async () => {
  ids.leagueA = (await request(app).post('/api/leagues').send({ name: unique('TP A') })).body.id;
  ids.leagueB = (await request(app).post('/api/leagues').send({ name: unique('TP B') })).body.id;
  ids.tournamentA = await tournament(ids.leagueA);
  ids.tournamentB = await tournament(ids.leagueB);

  // A team registered in both leagues, with a captain in A
  ids.twoLeagueTeam = await team();
  await register(ids.tournamentA, ids.twoLeagueTeam);
  await register(ids.tournamentB, ids.twoLeagueTeam);
  ids.captain = await player('Captain');
  await request(app).post('/api/registrations/players')
    .send({ tournamentId: ids.tournamentA, teamId: ids.twoLeagueTeam, playerId: ids.captain, role: 'captain' });
  ids.regular = await player('Regular');
  await request(app).post('/api/registrations/players')
    .send({ tournamentId: ids.tournamentA, teamId: ids.twoLeagueTeam, playerId: ids.regular, role: 'regular' });

  ids.adminA = await player('Admin of A');
  ids.adminAB = await player('Admin of A and B');
  await query('INSERT INTO league_admins (player_id, league_id) VALUES ($1, $2), ($3, $2), ($3, $4)',
    [ids.adminA, ids.leagueA, ids.adminAB, ids.leagueB]);
});

describe('POST /api/teams', () => {
  it('a league admin can create a team', async () => {
    expect((await request(app).post('/api/teams').set(as(ids.adminA)).send(newTeam())).status).toBe(201);
  });

  it('a regular player cannot', async () => {
    const res = await request(app).post('/api/teams').set(as(ids.regular)).send(newTeam());
    expect(res.status).toBe(403);
  });
});

describe('PUT /api/teams/{teamId}', () => {
  it('the team\'s captain can rename it', async () => {
    expect((await rename(as(ids.captain), ids.twoLeagueTeam)).status).toBe(200);
  });

  it('a league admin of every league the team plays in can rename it', async () => {
    expect((await rename(as(ids.adminAB), ids.twoLeagueTeam)).status).toBe(200);
  });

  it('a league admin of only one of those leagues cannot', async () => {
    expect((await rename(as(ids.adminA), ids.twoLeagueTeam)).status).toBe(403);
  });

  it('a regular player on the team cannot', async () => {
    expect((await rename(as(ids.regular), ids.twoLeagueTeam)).status).toBe(403);
  });

  it('a captain loses the right once their tournament is completed', async () => {
    const teamId = await team();
    const t = await tournament(ids.leagueA);
    await register(t, teamId);
    const cap = await player('Past captain');
    await request(app).post('/api/registrations/players').send({ tournamentId: t, teamId, playerId: cap, role: 'captain' });
    await query("UPDATE tournaments SET status = 'completed' WHERE id = $1", [t]);
    expect((await rename(as(cap), teamId)).status).toBe(403);
  });

  it('any league admin can rename a team with no registrations', async () => {
    expect((await rename(as(ids.adminA), await team())).status).toBe(200);
  });
});

describe('DELETE /api/teams/{teamId}', () => {
  it('a league admin can delete a team with no registrations', async () => {
    expect((await request(app).delete(`/api/teams/${await team()}`).set(as(ids.adminA))).status).toBe(204);
  });

  it('the captain cannot delete the team', async () => {
    expect((await request(app).delete(`/api/teams/${ids.twoLeagueTeam}`).set(as(ids.captain))).status).toBe(403);
  });
});
