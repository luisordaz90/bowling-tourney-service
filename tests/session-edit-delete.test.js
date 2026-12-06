// tests/session-edit-delete.test.js
// KAN-58: edit a scheduled session's name/date/notes, and delete a session that has
// no scores or matches. Both are league-admin only.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;

async function tournament() {
  const leagueId = (await request(app).post('/api/leagues').send({ name: unique('SE League') })).body.id;
  const res = await request(app).post('/api/tournaments').send({
    name: unique('SE Cup'), startDate: '2026-03-01', endDate: '2026-09-01', leagueId,
    entryType: 'solo', scheduleType: 'open', rankingMethod: 'pins',
    config: { sessions: { total: 10, frequency: 'weekly' }, registration: { maxTeams: 16 } },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id;
}
async function session(tournamentId, sessionNumber = 1) {
  const res = await request(app).post('/api/sessions')
    .send({ tournamentId, sessionNumber, sessionName: 'Week 1', sessionDate: `2026-03-0${sessionNumber}` });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id;
}

describe('PUT /api/sessions/:id', () => {
  it('edits name, date and notes of a scheduled session', async () => {
    const id = await session(await tournament());
    const res = await request(app).put(`/api/sessions/${id}`)
      .send({ sessionName: 'Opening Night', sessionDate: '2026-03-15', notes: 'moved' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ sessionName: 'Opening Night', sessionDate: '2026-03-15', notes: 'moved' });
  });

  it('requires at least one field', async () => {
    const id = await session(await tournament());
    expect((await request(app).put(`/api/sessions/${id}`).send({})).status).toBe(400);
  });

  it('refuses to edit once the session is active', async () => {
    const id = await session(await tournament());
    await request(app).put(`/api/sessions/${id}/status`).send({ status: 'active' });
    const res = await request(app).put(`/api/sessions/${id}`).send({ sessionName: 'Too late' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SESSION_NOT_SCHEDULED');
  });

  it('404 for an unknown session', async () => {
    expect((await request(app).put(`/api/sessions/${randomUUID()}`).send({ sessionName: 'x' })).status).toBe(404);
  });

  it('403 for a non-admin', async () => {
    const id = await session(await tournament());
    const res = await request(app).put(`/api/sessions/${id}`).set('X-User-Role', 'player').send({ sessionName: 'x' });
    expect(res.status).toBe(403);
  });
});

describe('DELETE /api/sessions/:id', () => {
  it('deletes a session with no scores or matches', async () => {
    const id = await session(await tournament());
    expect((await request(app).delete(`/api/sessions/${id}`)).status).toBe(204);
    const gone = await query('SELECT 1 FROM tournament_sessions WHERE id = $1', [id]);
    expect(gone.rows).toEqual([]);
  });

  it('refuses when the session has scores', async () => {
    const t = await tournament();
    const id = await session(t);
    const playerId = (await request(app).post('/api/players').send({ name: unique('P'), email: `${randomUUID()}@se.test` })).body.id;
    const teamId = (await request(app).post('/api/registrations/solo').send({ tournamentId: t, playerId })).body.teamId;
    await query(
      `INSERT INTO scores (session_id, tournament_id, player_id, team_id, match_id, game_number, score, handicap_applied)
       VALUES ($1, $2, $3, $4, NULL, 1, 150, 0)`,
      [id, t, playerId, teamId]
    );
    const res = await request(app).delete(`/api/sessions/${id}`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SESSION_HAS_SCORES');
  });

  it('refuses when the session has matches', async () => {
    const t = await tournament();
    const id = await session(t);
    // A bare match row referencing the session (enough to trip the guard).
    const teamA = (await request(app).post('/api/teams').send({ name: unique('A'), captainName: 'a', captainEmail: `${randomUUID()}@se.test` })).body.id;
    const teamB = (await request(app).post('/api/teams').send({ name: unique('B'), captainName: 'b', captainEmail: `${randomUUID()}@se.test` })).body.id;
    await query(
      `INSERT INTO matches (tournament_id, session_id, home_team_id, away_team_id, status)
       VALUES ($1, $2, $3, $4, 'scheduled')`,
      [t, id, teamA, teamB]
    );
    const res = await request(app).delete(`/api/sessions/${id}`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SESSION_HAS_MATCHES');
  });

  it('404 for an unknown session', async () => {
    expect((await request(app).delete(`/api/sessions/${randomUUID()}`)).status).toBe(404);
  });

  it('403 for a non-admin', async () => {
    const id = await session(await tournament());
    expect((await request(app).delete(`/api/sessions/${id}`).set('X-User-Role', 'player')).status).toBe(403);
  });
});
