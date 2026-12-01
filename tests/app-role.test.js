// tests/app-role.test.js
// KAN-74: the app works when connected as the low-privilege bowling_app role.
//
// Connects as the admin user but switches the session role with PGOPTIONS, so every
// query is checked against bowling_app's privileges without needing its password.
// Set before the app (and its pool) is loaded.
process.env.PGOPTIONS = '-c role=bowling_app';

const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, assertLeastPrivilege, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
  delete process.env.PGOPTIONS;
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;

async function tournament(leagueId, format) {
  const res = await request(app).post('/api/tournaments').send({
    name: unique('Role Cup'), startDate: '2026-03-01', endDate: '2026-06-01', maxTeams: 4,
    totalSessions: 1, sessionType: 'weekly', leagueId, lineupSize: 1, ...format,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id;
}

async function teamWithPlayer(tournamentId) {
  const teamId = (await request(app).post('/api/teams').send({
    name: unique('Role Team'), captainName: 'Cap', captainEmail: `${randomUUID()}@role.test`,
  })).body.id;
  const playerId = (await request(app).post('/api/players').send({ name: 'Role Player', email: `${randomUUID()}@role.test` })).body.id;
  expect((await request(app).post('/api/registrations/teams').send({ tournamentId, teamId })).status).toBe(201);
  expect((await request(app).post('/api/registrations/players')
    .send({ tournamentId, teamId, playerId, role: 'captain' })).status).toBe(201);
  return { teamId, playerId };
}

describe('Connected as bowling_app', () => {
  it('the session role is bowling_app and passes the startup check', async () => {
    const result = await query('SELECT current_user');
    expect(result.rows[0].current_user).toBe('bowling_app');
    await expect(assertLeastPrivilege()).resolves.toBe('bowling_app');
  });

  it('cannot run DDL', async () => {
    await expect(query('CREATE TABLE role_probe (id int)')).rejects.toThrow(/permission denied/);
  });

  it('cannot read the migration history', async () => {
    await expect(query('SELECT * FROM migrations LIMIT 1')).rejects.toThrow(/permission denied|does not exist/);
  });
});

describe('App flows as bowling_app', () => {
  let leagueId;

  beforeAll(async () => {
    const res = await request(app).post('/api/leagues').send({ name: unique('Role League') });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    leagueId = res.body.id;
  });

  it('a completed paired match updates both teams\' statistics', async () => {
    const tournamentId = await tournament(leagueId, { scheduleType: 'paired', rankingMethod: 'points' });
    const home = await teamWithPlayer(tournamentId);
    const away = await teamWithPlayer(tournamentId);
    expect((await request(app).post('/api/schedule/generate').send({ tournamentId })).status).toBe(201);

    for (const [side, base] of [[home, 200], [away, 150]]) {
      const res = await request(app).post('/api/scores').send({
        tournamentId, sessionNumber: 1, playerId: side.playerId, teamId: side.teamId, scores: [base, base, base],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }

    const stats = await query('SELECT team_id FROM team_statistics WHERE tournament_id = $1', [tournamentId]);
    expect(stats.rows.map(r => r.team_id).sort()).toEqual([home.teamId, away.teamId].sort());
  });

  it('removing a roster player works', async () => {
    const tournamentId = await tournament(leagueId, {});
    const { teamId, playerId } = await teamWithPlayer(tournamentId);
    const res = await request(app).delete(`/api/registrations/players/${playerId}`).query({ tournamentId, teamId });
    expect(res.status).toBe(200);
    const row = await query('SELECT is_active FROM team_players WHERE player_id = $1 AND tournament_id = $2', [playerId, tournamentId]);
    expect(row.rows[0].is_active).toBe(false);
  });

  it('open-format scores insert', async () => {
    const tournamentId = await tournament(leagueId, { scheduleType: 'open', rankingMethod: 'pins' });
    const { teamId, playerId } = await teamWithPlayer(tournamentId);
    await request(app).post('/api/sessions').send({ tournamentId, sessionNumber: 1, sessionDate: '2026-03-02' });
    const res = await request(app).post('/api/scores')
      .send({ tournamentId, sessionNumber: 1, playerId, teamId, scores: [180, 190, 200] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });
});
