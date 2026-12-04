// tests/registration-rules.test.js
// KAN-76 (part 2): registration rules, on the flat and nested routes.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;

async function league() {
  return (await request(app).post('/api/leagues').send({ name: unique('Rules League') })).body.id;
}
async function tournament({ leagueId, entryType = 'team', maxTeams = 8, rosterMax = null, status } = {}) {
  const res = await request(app).post('/api/tournaments').send({
    name: unique('Rules Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId: leagueId ?? await league(), entryType,
    config: {
      sessions: { total: 3, frequency: 'weekly' },
      registration: entryType === 'solo' ? { maxTeams } : { maxTeams, rosterMin: 3, rosterMax },
    },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  if (status) await query('UPDATE tournaments SET status = $1 WHERE id = $2', [status, res.body.id]);
  return res.body.id;
}
async function team({ solo = false } = {}) {
  const id = (await request(app).post('/api/teams').send({
    name: unique('Rules Team'), captainName: 'Cap', captainEmail: `${randomUUID()}@rules.test`,
  })).body.id;
  if (solo) await query("UPDATE teams SET team_type = 'solo' WHERE id = $1", [id]);
  return id;
}
async function player() {
  return (await request(app).post('/api/players').send({ name: 'Rules Player', email: `${randomUUID()}@rules.test` })).body.id;
}

const register = (tournamentId, teamId) => request(app).post('/api/registrations/teams').send({ tournamentId, teamId });
const addPlayer = (tournamentId, teamId, playerId, role = 'regular') =>
  request(app).post('/api/registrations/players').send({ tournamentId, teamId, playerId, role });
const removePlayer = (tournamentId, teamId, playerId) =>
  request(app).delete(`/api/registrations/players/${playerId}`).query({ tournamentId, teamId });
const expectConflict = (res, code) => {
  expect(res.status, JSON.stringify(res.body)).toBe(409);
  expect(res.body.code).toBe(code);
};

describe('Team registration', () => {
  it('only while the tournament is a draft', async () => {
    const t = await tournament({ status: 'active' });
    expectConflict(await register(t, await team()), 'TOURNAMENT_NOT_DRAFT');
  });

  it('a team tournament takes standard teams, not solo teams', async () => {
    const t = await tournament();
    const res = await register(t, await team({ solo: true }));
    expectConflict(res, 'ENTRY_TYPE_MISMATCH');
    expect(res.body.details).toEqual({ entryType: 'team', teamType: 'solo' });
  });

  it('a solo tournament takes solo teams only', async () => {
    const t = await tournament({ entryType: 'solo' });
    expectConflict(await register(t, await team()), 'ENTRY_TYPE_MISMATCH');
    expect((await register(t, await team({ solo: true }))).status).toBe(201);
  });

  it('capacity comes from config.registration.maxTeams', async () => {
    const t = await tournament({ maxTeams: 2 });
    expect((await register(t, await team())).status).toBe(201);
    expect((await register(t, await team())).status).toBe(201);
    const res = await register(t, await team());
    expectConflict(res, 'TOURNAMENT_FULL');
    expect(res.body.details).toEqual({ maxTeams: 2 });
  });

  it('a withdrawn team frees its place (it used to keep counting)', async () => {
    const t = await tournament({ maxTeams: 1 });
    const first = await team();
    await register(t, first);
    await query("UPDATE tournament_teams SET status = 'withdrawn' WHERE tournament_id = $1 AND team_id = $2", [t, first]);
    expect((await register(t, await team())).status).toBe(201);
  });

  it('a withdrawn team can register again', async () => {
    const t = await tournament();
    const teamId = await team();
    await register(t, teamId);
    await query("UPDATE tournament_teams SET status = 'withdrawn' WHERE tournament_id = $1 AND team_id = $2", [t, teamId]);
    const res = await register(t, teamId);
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('registered');
  });
});

describe('Roster changes', () => {
  it('roster size is capped by config.registration.rosterMax', async () => {
    const t = await tournament({ rosterMax: 3 });
    const teamId = await team();
    await register(t, teamId);
    for (let i = 0; i < 3; i++) expect((await addPlayer(t, teamId, await player())).status).toBe(201);
    const res = await addPlayer(t, teamId, await player());
    expectConflict(res, 'ROSTER_FULL');
    expect(res.body.details).toEqual({ rosterMax: 3 });
  });

  it('substitutes can join while the tournament is active', async () => {
    const t = await tournament();
    const teamId = await team();
    await register(t, teamId);
    await query("UPDATE tournaments SET status = 'active' WHERE id = $1", [t]);
    expect((await addPlayer(t, teamId, await player(), 'substitute')).status).toBe(201);
  });

  it('not once the tournament is completed', async () => {
    const t = await tournament();
    const teamId = await team();
    await register(t, teamId);
    await query("UPDATE tournaments SET status = 'completed' WHERE id = $1", [t]);
    expectConflict(await addPlayer(t, teamId, await player()), 'TOURNAMENT_CLOSED');
  });

  it('a removed player rejoins on the same row (it used to fail)', async () => {
    const t = await tournament();
    const teamId = await team();
    await register(t, teamId);
    const playerId = await player();
    const first = await addPlayer(t, teamId, playerId);
    await removePlayer(t, teamId, playerId);
    const again = await addPlayer(t, teamId, playerId, 'substitute');
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body).toMatchObject({ id: first.body.id, isActive: true, leftDate: null, role: 'substitute' });
  });

  it('an active player can\'t be added twice', async () => {
    const t = await tournament();
    const teamId = await team();
    await register(t, teamId);
    const playerId = await player();
    await addPlayer(t, teamId, playerId);
    expectConflict(await addPlayer(t, teamId, playerId), 'PLAYER_ALREADY_ON_ROSTER');
  });

  it('one active team per player per league → PLAYER_IN_OTHER_TEAM (was a generic RULE_VIOLATION)', async () => {
    const leagueId = await league();
    const x = await tournament({ leagueId });
    const y = await tournament({ leagueId });
    const teamA = await team();
    const teamB = await team();
    await register(x, teamA);
    await register(y, teamB);
    const playerId = await player();
    await addPlayer(x, teamA, playerId);
    expectConflict(await addPlayer(y, teamB, playerId), 'PLAYER_IN_OTHER_TEAM');
  });
});

describe('Nested routes follow the same rules', () => {
  it('team registration only while draft', async () => {
    const t = await tournament({ status: 'active' });
    const res = await request(app).post(`/api/tournaments/${t}/teams`).send({ teamId: await team() });
    expectConflict(res, 'TOURNAMENT_NOT_DRAFT');
  });

  it('an unknown tournament in the URL is 404', async () => {
    const res = await request(app).post(`/api/tournaments/${randomUUID()}/teams`).send({ teamId: await team() });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('TOURNAMENT_NOT_FOUND');
  });

  it('a removed player rejoins through the nested route too', async () => {
    const t = await tournament();
    const teamId = await team();
    await register(t, teamId);
    const playerId = await player();
    await request(app).post(`/api/tournaments/${t}/teams/${teamId}/players`).send({ playerId });
    await request(app).delete(`/api/tournaments/${t}/teams/${teamId}/players/${playerId}`);
    const res = await request(app).post(`/api/tournaments/${t}/teams/${teamId}/players`).send({ playerId });
    expect(res.status).toBe(201);
  });
});
