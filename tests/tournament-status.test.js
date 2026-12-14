// tests/tournament-status.test.js
// KAN-48: tournament status transitions.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;

// A tournament in its own league (a league can only have one active tournament).
async function tournament({ format = 'paired', teams = 2, sessions = 1, leagueId } = {}) {
  const league = leagueId ?? (await request(app).post('/api/leagues').send({ name: unique('Status League') })).body.id;
  const res = await request(app).post('/api/tournaments').send({
    name: unique('Status Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId: league,
    scheduleType: format, rankingMethod: format === 'open' ? 'pins' : 'points',
    // Roster minimum of 1: each fixture team's captain makes its roster ready (KAN-55)
    config: { sessions: { total: 3, frequency: 'weekly', lineupSize: 1 }, registration: { maxTeams: 8, rosterMin: 1 } },
  });
  const id = res.body.id;
  for (let i = 0; i < teams; i++) {
    const team = await request(app).post('/api/teams')
      .send({ name: unique('Status Team'), captainName: 'Cap', captainEmail: `${randomUUID()}@status.test` });
    await request(app).post('/api/registrations/teams').send({ tournamentId: id, teamId: team.body.id });
    const captain = await request(app).post('/api/players').send({ name: 'Status Captain', email: `${randomUUID()}@status.test` });
    await request(app).post('/api/registrations/players')
      .send({ tournamentId: id, teamId: team.body.id, playerId: captain.body.id, role: 'captain' });
  }
  for (let n = 1; n <= sessions; n++) {
    await request(app).post('/api/sessions').send({ tournamentId: id, sessionNumber: n, sessionDate: '2026-03-02' });
  }
  return { id, leagueId: league };
}

const setStatus = (id, status) => request(app).put(`/api/tournaments/${id}`).send({ status });
const force = (id, status) => query('UPDATE tournaments SET status = $1 WHERE id = $2', [status, id]);

describe('Allowed transitions', () => {
  it.each([
    ['draft', 'active'],
    ['draft', 'cancelled'],
    ['active', 'completed'],
    ['active', 'cancelled'],
  ])('%s → %s', async (from, to) => {
    const { id } = await tournament();
    if (from !== 'draft') await force(id, from);
    // Completing needs every session finished (KAN-50); this fixture has nothing to play.
    if (to === 'completed') await query("UPDATE tournament_sessions SET status = 'cancelled' WHERE tournament_id = $1", [id]);
    const res = await setStatus(id, to);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe(to);
  });

  it('resending the current status is a no-op', async () => {
    const { id } = await tournament({ teams: 0, sessions: 0 });
    expect((await setStatus(id, 'draft')).status).toBe(200);
  });
});

describe('Rejected transitions', () => {
  it.each([
    ['draft', 'completed'],
    ['active', 'draft'],
    ['completed', 'draft'],
    ['completed', 'active'],
    ['completed', 'cancelled'],
    ['cancelled', 'draft'],
    ['cancelled', 'active'],
    ['cancelled', 'completed'],
  ])('%s → %s', async (from, to) => {
    const { id } = await tournament();
    if (from !== 'draft') await force(id, from);
    const res = await setStatus(id, to);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INVALID_STATUS_TRANSITION');
    expect(res.body.details).toMatchObject({ from, to });
  });
});

describe('Activation requirements', () => {
  it('a paired tournament needs two teams', async () => {
    const { id } = await tournament({ teams: 1 });
    const res = await setStatus(id, 'active');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TOURNAMENT_NOT_READY');
    expect(res.body.details.reasons).toEqual(['needs at least 2 registered teams']);
  });

  it('withdrawn teams don\'t count', async () => {
    const { id } = await tournament({ teams: 2 });
    await query("UPDATE tournament_teams SET status = 'withdrawn' WHERE id = (SELECT id FROM tournament_teams WHERE tournament_id = $1 LIMIT 1)", [id]);
    expect((await setStatus(id, 'active')).status).toBe(409);
  });

  it('needs sessions', async () => {
    const { id } = await tournament({ sessions: 0 });
    const res = await setStatus(id, 'active');
    expect(res.body.details.reasons).toEqual(['needs at least one session (create sessions or generate the schedule)']);
  });

  it('an open tournament can start with one team', async () => {
    const { id } = await tournament({ format: 'open', teams: 1 });
    expect((await setStatus(id, 'active')).status).toBe(200);
  });

  it('the league can only have one active tournament', async () => {
    const first = await tournament();
    expect((await setStatus(first.id, 'active')).status).toBe(200);
    const second = await tournament({ leagueId: first.leagueId });
    const res = await setStatus(second.id, 'active');
    expect(res.status).toBe(409);
    expect(res.body.details.reasons).toEqual(['the league already has an active tournament']);
  });

  it('lists every reason at once', async () => {
    const { id } = await tournament({ teams: 0, sessions: 0 });
    const res = await setStatus(id, 'active');
    expect(res.body.details.reasons).toHaveLength(2);
  });
});
