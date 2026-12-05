// tests/roster-readiness.test.js
// KAN-55: roster readiness, shown per team and required to activate a tournament.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;

async function setup({ entryType = 'team' } = {}) {
  const leagueId = (await request(app).post('/api/leagues').send({ name: unique('Ready League') })).body.id;
  const tournamentId = (await request(app).post('/api/tournaments').send({
    name: unique('Ready Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId, entryType,
    scheduleType: entryType === 'solo' ? 'open' : 'paired', rankingMethod: entryType === 'solo' ? 'pins' : 'points',
    config: { sessions: { total: 3, frequency: 'weekly', ...(entryType === 'solo' ? {} : { lineupSize: 2 }) }, registration: { maxTeams: 8 } },
  })).body.id;
  await request(app).post('/api/sessions').send({ tournamentId, sessionNumber: 1, sessionDate: '2026-03-02' });
  return tournamentId;
}
async function team(tournamentId, roles) {
  const teamId = (await request(app).post('/api/teams')
    .send({ name: unique('Ready Team'), captainName: 'Cap', captainEmail: `${randomUUID()}@ready.test` })).body.id;
  await request(app).post('/api/registrations/teams').send({ tournamentId, teamId });
  const players = [];
  for (const role of roles) {
    const playerId = (await request(app).post('/api/players').send({ name: 'Ready Player', email: `${randomUUID()}@ready.test` })).body.id;
    await request(app).post('/api/registrations/players').send({ tournamentId, teamId, playerId, role });
    players.push(playerId);
  }
  return { teamId, players };
}
const readiness = async tournamentId => Object.fromEntries(
  (await request(app).get(`/api/registrations/teams?tournamentId=${tournamentId}`)).body
    .map(r => [r.teamId, { rosterReady: r.rosterReady, rosterReasons: r.rosterReasons }])
);
const activate = tournamentId => request(app).put(`/api/tournaments/${tournamentId}`).send({ status: 'active' });

describe('Readiness per team', () => {
  it('ready with rosterMin active players including a captain', async () => {
    const t = await setup();
    const { teamId } = await team(t, ['captain', 'regular']);
    expect((await readiness(t))[teamId]).toEqual({ rosterReady: true, rosterReasons: [] });
  });

  it('a short roster', async () => {
    const t = await setup();
    const { teamId } = await team(t, ['captain']);
    expect((await readiness(t))[teamId]).toEqual({
      rosterReady: false, rosterReasons: ['needs at least 2 active players (has 1)'],
    });
  });

  it('no captain', async () => {
    const t = await setup();
    const { teamId } = await team(t, ['regular', 'regular']);
    expect((await readiness(t))[teamId]).toEqual({ rosterReady: false, rosterReasons: ['has no captain'] });
  });

  it('a removed captain no longer counts', async () => {
    const t = await setup();
    const { teamId, players } = await team(t, ['captain', 'regular', 'regular']);
    await request(app).delete(`/api/registrations/players/${players[0]}`).query({ tournamentId: t, teamId });
    expect((await readiness(t))[teamId].rosterReasons).toEqual(['has no captain']);
  });

  it('withdrawn teams have no readiness', async () => {
    const t = await setup();
    const { teamId } = await team(t, []);
    await query("UPDATE tournament_teams SET status = 'withdrawn' WHERE tournament_id = $1 AND team_id = $2", [t, teamId]);
    expect((await readiness(t))[teamId]).toEqual({ rosterReady: null, rosterReasons: [] });
  });

  it('a solo entrant is ready on entry', async () => {
    const t = await setup({ entryType: 'solo' });
    const playerId = (await request(app).post('/api/players').send({ name: 'Solo Ready', email: `${randomUUID()}@ready.test` })).body.id;
    const { teamId } = (await request(app).post('/api/registrations/solo').send({ tournamentId: t, playerId })).body;
    expect((await readiness(t))[teamId]).toEqual({ rosterReady: true, rosterReasons: [] });
  });
});

describe('Activation', () => {
  it('fails and names every team that isn\'t ready', async () => {
    const t = await setup();
    await team(t, ['captain', 'regular']);
    await team(t, ['regular']);
    const res = await activate(t);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TOURNAMENT_NOT_READY');
    expect(res.body.details.reasons).toHaveLength(1);
    expect(res.body.details.reasons[0]).toMatch(/^team Ready Team \w+ needs at least 2 active players \(has 1\) and has no captain$/);
  });

  it('succeeds once every roster is ready', async () => {
    const t = await setup();
    await team(t, ['captain', 'regular']);
    await team(t, ['captain', 'substitute']);
    expect((await activate(t)).status).toBe(200);
  });
});
