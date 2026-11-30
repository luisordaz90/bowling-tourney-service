// tests/errors-core-controllers.test.js
// KAN-79: error statuses and codes from the league, league admin, tournament,
// team and player controllers.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
const expectError = (res, status, code) => {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect(res.body.code).toBe(code);
  expect(typeof res.body.error).toBe('string');
};

async function createLeague() {
  const res = await request(app).post('/api/leagues').send({ name: unique('Err League') });
  return res.body;
}

async function createTournament(leagueId) {
  const res = await request(app).post('/api/tournaments').send({
    name: unique('Err Cup'), startDate: '2026-03-01', endDate: '2026-06-01', maxTeams: 4,
    totalSessions: 3, sessionType: 'weekly', leagueId,
  });
  return res.body;
}

async function createTeam() {
  const res = await request(app).post('/api/teams').send({
    name: unique('Err Team'), captainName: 'Cap', captainEmail: `${randomUUID()}@err.test`,
  });
  return res.body;
}

describe('400 VALIDATION_ERROR and INVALID_INPUT', () => {
  it('missing required field', async () => {
    expectError(await request(app).post('/api/leagues').send({}), 400, 'VALIDATION_ERROR');
  });

  it('malformed UUID in the URL', async () => {
    expectError(await request(app).get('/api/leagues/not-a-uuid'), 400, 'INVALID_INPUT');
  });
});

describe('404 for the resource in the URL', () => {
  it.each([
    ['/api/leagues', 'LEAGUE_NOT_FOUND'],
    ['/api/tournaments', 'TOURNAMENT_NOT_FOUND'],
    ['/api/teams', 'TEAM_NOT_FOUND'],
    ['/api/players', 'PLAYER_NOT_FOUND'],
  ])('GET %s/{unknown id}', async (base, code) => {
    expectError(await request(app).get(`${base}/${randomUUID()}`), 404, code);
  });

  it('DELETE an unknown team', async () => {
    expectError(await request(app).delete(`/api/teams/${randomUUID()}`), 404, 'TEAM_NOT_FOUND');
  });
});

describe('400 for an unknown ID in the body', () => {
  it('tournament with an unknown league', async () => {
    const res = await request(app).post('/api/tournaments').send({
      name: unique('Err Cup'), startDate: '2026-03-01', endDate: '2026-06-01', maxTeams: 4,
      totalSessions: 3, sessionType: 'weekly', leagueId: randomUUID(),
    });
    expectError(res, 400, 'LEAGUE_NOT_FOUND');
  });

  it('validate-assignment with an unknown tournament', async () => {
    const res = await request(app).post('/api/leagues/validate-assignment')
      .send({ playerId: randomUUID(), teamId: randomUUID(), tournamentId: randomUUID() });
    expectError(res, 400, 'TOURNAMENT_NOT_FOUND');
  });
});

describe('409 conflicts', () => {
  it('duplicate league name', async () => {
    const league = await createLeague();
    expectError(await request(app).post('/api/leagues').send({ name: league.name }), 409, 'LEAGUE_NAME_TAKEN');
  });

  it('renaming a league to an existing name', async () => {
    const a = await createLeague();
    const b = await createLeague();
    expectError(await request(app).put(`/api/leagues/${b.id}`).send({ name: a.name }), 409, 'LEAGUE_NAME_TAKEN');
  });

  it('duplicate team name', async () => {
    const team = await createTeam();
    const res = await request(app).post('/api/teams')
      .send({ name: team.name, captainName: 'Cap', captainEmail: 'cap@err.test' });
    expectError(res, 409, 'TEAM_NAME_TAKEN');
  });

  it('deleting a team registered in a tournament', async () => {
    const league = await createLeague();
    const tournament = await createTournament(league.id);
    const team = await createTeam();
    await request(app).post('/api/registrations/teams').send({ tournamentId: tournament.id, teamId: team.id });
    expectError(await request(app).delete(`/api/teams/${team.id}`), 409, 'TEAM_REGISTERED');
  });

  it('assigning the same league admin twice', async () => {
    const league = await createLeague();
    const player = await request(app).post('/api/players').send({ name: 'Admin', email: `${randomUUID()}@err.test` });
    const assign = () => request(app).post(`/api/leagues/${league.id}/admins`).send({ playerId: player.body.id });
    expect((await assign()).status).toBe(201);
    expectError(await assign(), 409, 'ALREADY_LEAGUE_ADMIN');
  });
});
