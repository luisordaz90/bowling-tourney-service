// tests/player-memberships.test.js
// KAN-71: the player_memberships view (migration 030).
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
let tournamentId, teamId, playerId;

beforeAll(async () => {
  const league = await request(app).post('/api/leagues').send({ name: unique('PM League') });
  tournamentId = (await request(app).post('/api/tournaments').send({
    name: unique('PM Cup'), startDate: '2026-03-01', endDate: '2026-06-01',
    maxTeams: 4, totalSessions: 3, sessionType: 'weekly', leagueId: league.body.id,
  })).body.id;
  teamId = (await request(app).post('/api/teams').send({
    name: unique('PM Team'), captainName: 'Cap', captainEmail: `${randomUUID()}@pm.test`,
  })).body.id;
  playerId = (await request(app).post('/api/players').send({ name: 'PM Player', email: `${randomUUID()}@pm.test` })).body.id;
  await request(app).post('/api/registrations/teams').send({ tournamentId, teamId });
  await request(app).post('/api/registrations/players').send({ tournamentId, teamId, playerId, role: 'captain' });
});

describe('player_memberships', () => {
  it('has one row per roster entry, active or not', async () => {
    const before = await query('SELECT * FROM player_memberships WHERE player_id = $1', [playerId]);
    expect(before.rows).toEqual([{ player_id: playerId, tournament_id: tournamentId, team_id: teamId, role: 'captain', is_active: true }]);

    await request(app).delete(`/api/registrations/players/${playerId}?tournamentId=${tournamentId}&teamId=${teamId}`);
    const after = await query('SELECT is_active FROM player_memberships WHERE player_id = $1', [playerId]);
    expect(after.rows).toEqual([{ is_active: false }]);
  });

  it('a filtered lookup is served by an index, not a sequential scan', async () => {
    const results = await query(`
      SELECT set_config('enable_seqscan', 'off', true);
      EXPLAIN SELECT 1 FROM player_memberships WHERE player_id = '${playerId}' AND tournament_id = '${tournamentId}'
    `);
    const plan = results[1].rows.map(r => r['QUERY PLAN']).join('\n');
    // Postgres costs the composite (player_id, tournament_id) index and the single-column
    // tournament_id index equally here and may pick either; both are index scans. Asserting
    // the exact index name was flaky, so assert the property that matters: no seq scan.
    expect(plan).toMatch(/Index (Only )?Scan|Bitmap Index Scan/);
    expect(plan).not.toMatch(/Seq Scan/);
  });
});
