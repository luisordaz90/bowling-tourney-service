// tests/league-archive.test.js
// KAN-47: archive leagues (superadmin), hide archived from default lists, and stop
// archived leagues from hosting new tournaments. No hard delete.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
const league = async () => (await request(app).post('/api/leagues').send({ name: unique('Arch League') })).body.id;
const archive = (id, headers = {}) => request(app).put(`/api/leagues/${id}`).set(headers).send({ status: 'archived' });
const createTournament = leagueId => request(app).post('/api/tournaments').send({
  name: unique('Arch Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId,
  config: { sessions: { total: 3, frequency: 'weekly' }, registration: { maxTeams: 4 } },
});

describe('archiving', () => {
  it('a superadmin can archive a league', async () => {
    const id = await league();
    const res = await archive(id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('archived');
  });

  it('a league admin (not superadmin) cannot archive', async () => {
    const id = await league();
    const playerId = (await request(app).post('/api/players').send({ name: unique('Admin'), email: `${randomUUID()}@arch.test` })).body.id;
    await request(app).post(`/api/leagues/${id}/admins`).send({ playerId });
    const res = await archive(id, { 'X-User-Role': 'player', 'X-Player-Id': playerId });
    expect(res.status).toBe(403);
  });

  it('rejects an invalid status with 400', async () => {
    const id = await league();
    const res = await request(app).put(`/api/leagues/${id}`).send({ status: 'retired' });
    expect(res.status).toBe(400);
  });
});

describe('effects of archiving', () => {
  it('an archived league rejects new tournaments', async () => {
    const id = await league();
    await archive(id);
    const res = await createTournament(id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('LEAGUE_ARCHIVED');
  });

  it('an active league still hosts tournaments', async () => {
    const id = await league();
    expect((await createTournament(id)).status).toBe(201);
  });
});

describe('list filtering', () => {
  it('hides archived leagues by default, shows them with ?status=archived', async () => {
    const id = await league();
    await archive(id);
    const def = (await request(app).get('/api/leagues')).body.map(l => l.id);
    expect(def).not.toContain(id);
    const archived = (await request(app).get('/api/leagues?status=archived')).body.map(l => l.id);
    expect(archived).toContain(id);
  });
});
