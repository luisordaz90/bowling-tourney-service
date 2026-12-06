// tests/tournament-rule-edits.test.js
// KAN-49: edit a tournament's format/identity columns after creation.
//  - scheduleType / rankingMethod / entryType only while draft
//  - name / description / season / year / dates in any status but completed/cancelled
//  - open must rank by pins
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;

async function draftTournament(overrides = {}) {
  const leagueId = (await request(app).post('/api/leagues').send({ name: unique('Edit League') })).body.id;
  const res = await request(app).post('/api/tournaments').send({
    name: unique('Edit Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId,
    scheduleType: 'paired', rankingMethod: 'points',
    config: { sessions: { total: 3, frequency: 'weekly', lineupSize: 1 }, registration: { maxTeams: 4, rosterMin: 1 } },
    ...overrides,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id, leagueId };
}
const update = (id, body) => request(app).put(`/api/tournaments/${id}`).send(body);

// Activate: register two ready teams (lineupSize 1) and a session, then set active.
async function activate(id) {
  await request(app).post('/api/sessions').send({ tournamentId: id, sessionNumber: 1, sessionDate: '2026-03-02' });
  for (const n of [1, 2]) {
    const teamId = (await request(app).post('/api/teams').send({ name: unique(`T${n}`), captainName: 'C', captainEmail: `${randomUUID()}@e.test` })).body.id;
    await request(app).post('/api/registrations/teams').send({ tournamentId: id, teamId });
    const playerId = (await request(app).post('/api/players').send({ name: unique('P'), email: `${randomUUID()}@e.test` })).body.id;
    await request(app).post('/api/registrations/players').send({ tournamentId: id, teamId, playerId, role: 'captain' });
  }
  const res = await update(id, { status: 'active' });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

describe('format columns (draft only)', () => {
  it('edits scheduleType, rankingMethod and entryType while draft', async () => {
    const { id } = await draftTournament();
    const res = await update(id, { scheduleType: 'open', rankingMethod: 'pins', entryType: 'solo' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ scheduleType: 'open', rankingMethod: 'pins', entryType: 'solo' });
  });

  it('rejects a format change once active with 409 TOURNAMENT_NOT_DRAFT', async () => {
    const { id } = await draftTournament();
    await activate(id);
    const res = await update(id, { scheduleType: 'open', rankingMethod: 'pins' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TOURNAMENT_NOT_DRAFT');
  });

  it('rejects an open tournament ranked by points with 400', async () => {
    const { id } = await draftTournament();
    const res = await update(id, { scheduleType: 'open' }); // still rankingMethod points
    expect(res.status).toBe(400);
  });

  it('allows open + pins together', async () => {
    const { id } = await draftTournament();
    expect((await update(id, { scheduleType: 'open', rankingMethod: 'pins' })).status).toBe(200);
  });

  it('rejects an unknown scheduleType with 400', async () => {
    const { id } = await draftTournament();
    expect((await update(id, { scheduleType: 'ladder' })).status).toBe(400);
  });
});

describe('identity columns (any status but completed/cancelled)', () => {
  it('edits name, season and year while active', async () => {
    const { id } = await draftTournament();
    await activate(id);
    const res = await update(id, { name: 'Renamed', season: 'Spring', year: 2027 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ name: 'Renamed', season: 'Spring', year: 2027 });
  });

  it('rejects editing details once cancelled with 409 TOURNAMENT_CLOSED', async () => {
    const { id } = await draftTournament();
    await update(id, { status: 'cancelled' });
    const res = await update(id, { name: 'Nope' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TOURNAMENT_CLOSED');
  });
});
