// tests/my-matches.test.js
// KAN-43: a player's schedule across rosters, upcoming and past: paired matches with
// opponent and result, open-format sessions, and nothing from a roster they left.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
const ids = {};

async function player(name) {
  return (await request(app).post('/api/players').send({ name, email: `${randomUUID()}@schedule.test` })).body.id;
}
async function team(name) {
  return (await request(app).post('/api/teams')
    .send({ name: unique(name), captainName: 'Cap', captainEmail: `${randomUUID()}@schedule.test` })).body.id;
}
async function tournament(format, roster) {
  const league = (await request(app).post('/api/leagues').send({ name: unique('Schedule League') })).body.id;
  const id = (await request(app).post('/api/tournaments').send({
    name: unique(`Schedule ${format}`), startDate: '2026-03-01', endDate: '2026-06-01', leagueId: league,
    scheduleType: format, rankingMethod: format === 'open' ? 'pins' : 'points',
    config: { sessions: { total: 2, frequency: 'weekly', lineupSize: 1 }, registration: { maxTeams: 4 } },
  })).body.id;
  for (const [teamId, playerId] of roster) {
    await request(app).post('/api/registrations/teams').send({ tournamentId: id, teamId });
    await request(app).post('/api/registrations/players').send({ tournamentId: id, teamId, playerId, role: 'captain' });
  }
  return id;
}
const session = async (tournamentId, n, date) => (await request(app).post('/api/sessions')
  .send({ tournamentId, sessionNumber: n, sessionDate: date })).body.id;
const match = async (tournamentId, sessionId, n, home, away) => (await request(app).post('/api/matches')
  .send({ tournamentId, sessionId, sessionNumber: n, homeTeamId: home, awayTeamId: away })).body.id;
const bowl = (tournamentId, n, teamId, playerId, game) => request(app).post('/api/scores')
  .send({ tournamentId, sessionNumber: n, teamId, playerId, scores: [game, game, game] });
const mine = (query = '') => request(app).get(`/api/me/matches${query}`).set('X-Player-Id', ids.player);

beforeAll(async () => {
  ids.player = await player('Schedule Bowler');
  const rival = await player('Rival');
  ids.myTeam = await team('My Team');
  ids.rivalTeam = await team('Rival Team');

  // Paired: week 1 played (won 600 to 450), week 2 to come.
  ids.paired = await tournament('paired', [[ids.myTeam, ids.player], [ids.rivalTeam, rival]]);
  ids.pairedWeek1 = await match(ids.paired, await session(ids.paired, 1, '2026-03-02'), 1, ids.myTeam, ids.rivalTeam);
  ids.pairedWeek2 = await match(ids.paired, await session(ids.paired, 2, '2026-03-09'), 2, ids.rivalTeam, ids.myTeam);
  expect((await bowl(ids.paired, 1, ids.myTeam, ids.player, 200)).status).toBe(201);
  expect((await bowl(ids.paired, 1, ids.rivalTeam, rival, 150)).status).toBe(201);

  // Open: week 1 bowled and completed, week 2 to come.
  ids.soloTeam = await team('Open Entry');
  ids.open = await tournament('open', [[ids.soloTeam, ids.player]]);
  ids.openWeek1 = await session(ids.open, 1, '2026-03-03');
  ids.openWeek2 = await session(ids.open, 2, '2026-03-10');
  expect((await bowl(ids.open, 1, ids.soloTeam, ids.player, 170)).status).toBe(201);
  for (const status of ['active', 'completed']) {
    await request(app).put(`/api/sessions/${ids.openWeek1}/status`).send({ status });
  }

  // A roster they left: its upcoming match isn't theirs any more.
  const formerTeam = await team('Former Team');
  const other = await team('Other Team');
  const otherPlayer = await player('Other');
  ids.left = await tournament('paired', [[formerTeam, ids.player], [other, otherPlayer]]);
  await match(ids.left, await session(ids.left, 1, '2026-03-04'), 1, formerTeam, other);
  await request(app).delete(`/api/registrations/players/${ids.player}?tournamentId=${ids.left}&teamId=${formerTeam}`);
});

describe('GET /api/me/matches', () => {
  it('upcoming: matches and open sessions still to play, soonest first, not from a roster I left', async () => {
    const res = await mine();
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      {
        kind: 'match', id: ids.pairedWeek2, tournamentId: ids.paired, tournamentName: expect.any(String),
        sessionId: expect.any(String), sessionNumber: 2, date: '2026-03-09', status: 'scheduled',
        team: { id: ids.myTeam, name: expect.any(String) },
        opponent: { id: ids.rivalTeam, name: expect.any(String) },
        result: null,
      },
      expect.objectContaining({
        kind: 'session', id: ids.openWeek2, tournamentId: ids.open, sessionId: ids.openWeek2, sessionNumber: 2,
        date: '2026-03-10', status: 'scheduled', team: { id: ids.soloTeam, name: expect.any(String) },
        opponent: null, result: null,
      }),
    ]);
  });

  it('past: most recent first, with outcome, points and my pins', async () => {
    const res = await mine('?status=past');
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      expect.objectContaining({
        kind: 'session', id: ids.openWeek1, date: '2026-03-03', status: 'completed', opponent: null,
        result: { outcome: null, points: null, opponentPoints: null, pins: 510 },
      }),
      expect.objectContaining({
        kind: 'match', id: ids.pairedWeek1, date: '2026-03-02', status: 'completed',
        opponent: { id: ids.rivalTeam, name: expect.any(String) },
        result: { outcome: 'won', points: 4, opponentPoints: 0, pins: 600 },
      }),
    ]);
  });

  it('filters by tournament and pages', async () => {
    const paired = await mine(`?status=past&tournamentId=${ids.paired}`);
    expect(paired.body.items.map(i => i.id)).toEqual([ids.pairedWeek1]);

    const first = await mine('?limit=1');
    expect(first.body.items.map(i => i.id)).toEqual([ids.pairedWeek2]);
    const second = await mine(`?limit=1&cursor=${first.body.pagination.cursor}`);
    expect(second.body.items.map(i => i.id)).toEqual([ids.openWeek2]);
    expect(second.body.pagination.cursor).toBeNull();

    // A cursor belongs to its filters.
    const replayed = await mine(`?status=past&limit=1&cursor=${first.body.pagination.cursor}`);
    expect(replayed.body.code).toBe('INVALID_CURSOR');
  });

  it('rejects an unknown status with 400 and a caller with no player with 401', async () => {
    expect((await mine('?status=later')).status).toBe(400);
    expect((await request(app).get('/api/me/matches')).status).toBe(401);
  });
});
