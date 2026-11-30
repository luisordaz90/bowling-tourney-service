// tests/registration-permissions.test.js
// KAN-67: permissions on the registration routes and player delete.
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
  return (await request(app).post('/api/players').send({ name, email: `${randomUUID()}@regperm.test` })).body.id;
}
async function team() {
  return (await request(app).post('/api/teams').send({
    name: unique('RegPerm Team'), captainName: 'Cap', captainEmail: `${randomUUID()}@regperm.test`,
  })).body.id;
}

beforeAll(async () => {
  ids.league = (await request(app).post('/api/leagues').send({ name: unique('RegPerm League') })).body.id;
  ids.otherLeague = (await request(app).post('/api/leagues').send({ name: unique('RegPerm Other') })).body.id;
  ids.tournament = (await request(app).post('/api/tournaments').send({
    name: unique('RegPerm Cup'), startDate: '2026-03-01', endDate: '2026-06-01',
    maxTeams: 8, totalSessions: 3, sessionType: 'weekly', leagueId: ids.league,
  })).body.id;
  ids.team = await team();
  await request(app).post('/api/registrations/teams').send({ tournamentId: ids.tournament, teamId: ids.team });

  ids.admin = await player('League admin');
  ids.otherAdmin = await player('Other league admin');
  await query('INSERT INTO league_admins (player_id, league_id) VALUES ($1, $2), ($3, $4)',
    [ids.admin, ids.league, ids.otherAdmin, ids.otherLeague]);

  ids.captain = await player('Captain');
  ids.regular = await player('Regular');
  for (const [playerId, role] of [[ids.captain, 'captain'], [ids.regular, 'regular']]) {
    await request(app).post('/api/registrations/players')
      .send({ tournamentId: ids.tournament, teamId: ids.team, playerId, role });
  }
});

describe('Team registration', () => {
  const register = (headers, teamId) => request(app).post('/api/registrations/teams').set(headers)
    .send({ tournamentId: ids.tournament, teamId });
  const unregister = (headers, teamId) => request(app).delete(`/api/registrations/teams/${teamId}`).set(headers)
    .query({ tournamentId: ids.tournament });

  it('admin of the tournament\'s league can register and unregister a team', async () => {
    const teamId = await team();
    expect((await register(as(ids.admin), teamId)).status).toBe(201);
    expect((await unregister(as(ids.admin), teamId)).status).toBe(204);
  });

  it.each([
    ['admin of another league', 'otherAdmin'],
    ['captain', 'captain'],
    ['regular player', 'regular'],
  ])('%s cannot register a team', async (_, who) => {
    const res = await register(as(ids[who]), await team());
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

  it('captain cannot unregister their own team', async () => {
    expect((await unregister(as(ids.captain), ids.team)).status).toBe(403);
  });
});

describe('Roster changes', () => {
  const add = (headers, playerId) => request(app).post('/api/registrations/players').set(headers)
    .send({ tournamentId: ids.tournament, teamId: ids.team, playerId, role: 'substitute' });
  const remove = (headers, playerId) => request(app).delete(`/api/registrations/players/${playerId}`).set(headers)
    .query({ tournamentId: ids.tournament, teamId: ids.team });

  it('admin of the tournament\'s league can add and remove a player', async () => {
    const sub = await player('Sub by admin');
    expect((await add(as(ids.admin), sub)).status).toBe(201);
    expect((await remove(as(ids.admin), sub)).status).toBe(200);
  });

  it('the team\'s captain can add and remove a player', async () => {
    const sub = await player('Sub by captain');
    expect((await add(as(ids.captain), sub)).status).toBe(201);
    expect((await remove(as(ids.captain), sub)).status).toBe(200);
  });

  it.each([
    ['admin of another league', 'otherAdmin'],
    ['regular player on the team', 'regular'],
  ])('%s cannot add a player', async (_, who) => {
    const res = await add(as(ids[who]), await player('Sub'));
    expect(res.status).toBe(403);
  });

  it('a regular player cannot remove a teammate', async () => {
    expect((await remove(as(ids.regular), ids.captain)).status).toBe(403);
  });
});

describe('Player delete', () => {
  it('a league admin can delete a player who is on no roster', async () => {
    const loner = await player('Loner');
    expect((await request(app).delete(`/api/players/${loner}`).set(as(ids.admin))).status).toBe(204);
  });

  it('a league admin cannot delete a player rostered in a league they don\'t run', async () => {
    const res = await request(app).delete(`/api/players/${ids.regular}`).set(as(ids.otherAdmin));
    expect(res.status).toBe(403);
  });

  it('a regular player cannot delete anyone', async () => {
    const loner = await player('Loner 2');
    expect((await request(app).delete(`/api/players/${loner}`).set(as(ids.regular))).status).toBe(403);
  });
});
