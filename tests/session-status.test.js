// tests/session-status.test.js
// KAN-57: PUT /api/sessions/:id/status enforces the session lifecycle and runs the
// same handicap recalculation on manual completion that auto-completion does.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;

async function tournament() {
  const leagueId = (await request(app).post('/api/leagues').send({ name: unique('Sess League') })).body.id;
  const res = await request(app).post('/api/tournaments').send({
    name: unique('Sess Cup'), startDate: '2026-03-01', endDate: '2026-09-01', leagueId,
    entryType: 'solo', scheduleType: 'open', rankingMethod: 'pins',
    config: { sessions: { total: 10, frequency: 'weekly' }, registration: { maxTeams: 16 },
      handicap: { baseScore: 210, percentage: 90, floor: 0 } },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id;
}
async function session(tournamentId, sessionNumber = 1) {
  const res = await request(app).post('/api/sessions')
    .send({ tournamentId, sessionNumber, sessionDate: `2026-03-0${sessionNumber}` });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id;
}
const setStatus = (sessionId, status) => request(app).put(`/api/sessions/${sessionId}/status`).send({ status });

describe('transitions', () => {
  it('scheduled → active → completed', async () => {
    const id = await session(await tournament());
    expect((await setStatus(id, 'active')).status).toBe(200);
    expect((await setStatus(id, 'completed')).status).toBe(200);
  });

  it('scheduled and active can be cancelled', async () => {
    const t = await tournament();
    const a = await session(t, 1);
    expect((await setStatus(a, 'cancelled')).status).toBe(200);
    const b = await session(t, 2);
    await setStatus(b, 'active');
    expect((await setStatus(b, 'cancelled')).status).toBe(200);
  });

  it('rejects scheduled → completed (must go active first)', async () => {
    const id = await session(await tournament());
    const res = await setStatus(id, 'completed');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INVALID_SESSION_TRANSITION');
    expect(res.body.details).toEqual({ from: 'scheduled', to: 'completed' });
  });

  it('rejects reopening a completed session', async () => {
    const id = await session(await tournament());
    await setStatus(id, 'active');
    await setStatus(id, 'completed');
    expect((await setStatus(id, 'scheduled')).status).toBe(409);
    expect((await setStatus(id, 'active')).status).toBe(409);
  });

  it('rejects changing a cancelled session', async () => {
    const id = await session(await tournament());
    await setStatus(id, 'cancelled');
    expect((await setStatus(id, 'active')).status).toBe(409);
  });

  it('rejects an unknown status with 400', async () => {
    const id = await session(await tournament());
    expect((await setStatus(id, 'paused')).status).toBe(400);
  });

  it('404 for an unknown session', async () => {
    expect((await setStatus(randomUUID(), 'active')).status).toBe(404);
  });
});

describe('handicap recalculation on completion', () => {
  it("computes the handicap for a player the trigger skipped (a partial series)", async () => {
    const t = await tournament();
    const sessionId = await session(t);
    const playerId = (await request(app).post('/api/players').send({ name: unique('Sub'), email: `${randomUUID()}@s.test` })).body.id;
    const teamId = (await request(app).post('/api/registrations/solo').send({ tournamentId: t, playerId })).body.teamId;

    // Two of three games recorded directly: the trigger waits for the full series, so
    // it leaves no statistics row — exactly the gap the completion recalc fills.
    for (let g = 1; g <= 2; g++) {
      await query(
        `INSERT INTO scores (session_id, tournament_id, player_id, team_id, match_id, game_number, score, handicap_applied)
         VALUES ($1, $2, $3, $4, NULL, $5, $6, 0)`,
        [sessionId, t, playerId, teamId, g, 150]
      );
    }
    const before = await query('SELECT 1 FROM player_statistics WHERE tournament_id = $1 AND player_id = $2', [t, playerId]);
    expect(before.rows).toEqual([]);

    await setStatus(sessionId, 'active');
    expect((await setStatus(sessionId, 'completed')).status).toBe(200);

    // avg 150 over 2 games => (210 - 150) * 0.9 = 54
    const after = await query('SELECT current_handicap, games_played FROM player_statistics WHERE tournament_id = $1 AND player_id = $2', [t, playerId]);
    expect(after.rows).toEqual([{ current_handicap: 54, games_played: 2 }]);
  });
});
