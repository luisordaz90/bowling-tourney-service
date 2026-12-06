// tests/stats-and-validation.test.js
// KAN-15: three bugs found while probing routes —
//  1. team stats 500 after a tied game (0.5 game points cast to ::int)
//  2. team status set mismatch (controller vs DB CHECK)
//  3. players.email had no unique constraint, so EMAIL_TAKEN never fired
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
const email = () => `${randomUUID()}@kan15.test`;

describe('team stats after a tie', () => {
  it('returns 200 with fractional game/series points (was 500)', async () => {
    const leagueId = (await request(app).post('/api/leagues').send({ name: unique('Tie League') })).body.id;
    const tournamentId = (await request(app).post('/api/tournaments').send({
      name: unique('Tie Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId,
      scheduleType: 'paired', rankingMethod: 'points',
      config: { sessions: { total: 1, frequency: 'weekly', lineupSize: 3 }, registration: { maxTeams: 4 } },
    })).body.id;

    const teams = [];
    for (const side of ['Home', 'Away']) {
      const teamId = (await request(app).post('/api/teams')
        .send({ name: unique(side), captainName: side, captainEmail: email() })).body.id;
      await request(app).post('/api/registrations/teams').send({ tournamentId, teamId });
      const players = [];
      for (let p = 0; p < 3; p++) {
        const playerId = (await request(app).post('/api/players').send({ name: unique('P'), email: email() })).body.id;
        await request(app).post('/api/registrations/players')
          .send({ tournamentId, teamId, playerId, role: p === 0 ? 'captain' : 'regular' });
        players.push(playerId);
      }
      teams.push({ teamId, players });
    }

    await request(app).post('/api/schedule/generate').send({ tournamentId });

    // Everyone bowls 150 in all three games, so every game and the series tie → 0.5 each.
    for (const { teamId, players } of teams) {
      for (const playerId of players) {
        const res = await request(app).post('/api/scores')
          .send({ tournamentId, sessionNumber: 1, playerId, teamId, scores: [150, 150, 150] });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
      }
    }

    const res = await request(app).get(`/api/statistics/teams/${teams[0].teamId}`).query({ tournamentId });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.pointsBreakdown.totalGamePointsWon).toBe(1.5); // 0.5 × 3 tied games
    expect(res.body.pointsBreakdown.seriesPointsWon).toBe(0.5);    // tied series
  });
});

describe('team status', () => {
  const makeTeam = async () =>
    (await request(app).post('/api/teams').send({ name: unique('Status'), captainName: 'C', captainEmail: email() })).body.id;

  it('accepts suspended (allowed by the DB)', async () => {
    const teamId = await makeTeam();
    const res = await request(app).put(`/api/teams/${teamId}`).send({ status: 'suspended' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('suspended');
  });

  it('rejects withdrawn (not a team status) with 400, not 500', async () => {
    const teamId = await makeTeam();
    const res = await request(app).put(`/api/teams/${teamId}`).send({ status: 'withdrawn' });
    expect(res.status).toBe(400);
  });
});

describe('duplicate player email', () => {
  it('rejects a second player with the same email', async () => {
    const addr = email();
    const first = await request(app).post('/api/players').send({ name: unique('First'), email: addr });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const second = await request(app).post('/api/players').send({ name: unique('Second'), email: addr });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('EMAIL_TAKEN');
  });
});
