// tests/legacy-route-permissions.test.js
// KAN-13: deprecated nested write routes enforce the same permission as their
// flat equivalents. A player without grants gets 403 on every one of them.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const ids = {};
const player = { 'X-User-Role': 'player' };

beforeAll(async () => {
  ids.league = (await request(app).post('/api/leagues').send({ name: `Legacy ${randomUUID().slice(0, 8)}` })).body.id;
  ids.tournament = (await request(app).post('/api/tournaments').send({
    name: `Legacy Cup ${randomUUID().slice(0, 8)}`, startDate: '2026-03-01', endDate: '2026-06-01',
    maxTeams: 4, totalSessions: 3, sessionType: 'weekly', leagueId: ids.league,
  })).body.id;
  ids.player = (await request(app).post('/api/players').send({ name: 'Legacy', email: `${randomUUID()}@legacy.test` })).body.id;
  player['X-Player-Id'] = ids.player;
});

const id = () => randomUUID();
const ROUTES = [
  ['post', t => `/api/tournaments/${t}/matches`, { homeTeamId: id(), awayTeamId: id() }],
  ['post', t => `/api/tournaments/${t}/teams`, { teamId: id() }],
  ['delete', t => `/api/tournaments/${t}/teams/${id()}`],
  ['post', t => `/api/tournaments/${t}/teams/${id()}/players`, { playerId: id() }],
  ['delete', t => `/api/tournaments/${t}/teams/${id()}/players/${id()}`],
  ['post', t => `/api/tournaments/${t}/sessions`, { sessionNumber: 1, sessionDate: '2026-03-02' }],
  ['post', t => `/api/tournaments/${t}/schedule/round-robin`, {}],
  ['delete', t => `/api/tournaments/${t}/schedule`],
  ['put', t => `/api/tournaments/${t}/sessions/1/scores/${id()}`, { scores: [100, 100, 100] }],
  ['delete', t => `/api/tournaments/${t}/sessions/1/scores/${id()}`],
  ['post', () => `/api/matches/${id()}/team-scores`, { teamId: id() }],
  ['post', () => `/api/matches/${id()}/team-scores/calculate`, { teamId: id() }],
  ['put', t => `/api/player-statistics/${id()}/${t}`, { gamesPlayed: 1 }],
  ['put', t => `/api/team-statistics/${id()}/${t}`, { totalMatchesPlayed: 1 }],
];

describe('Deprecated write routes require permissions', () => {
  it.each(ROUTES.map(([method, url, body]) => [method.toUpperCase(), url(':t'), method, url, body]))(
    '%s %s → 403 for a player without grants',
    async (_, __, method, url, body) => {
      let req = request(app)[method](url(ids.tournament)).set(player);
      if (body) req = req.send(body);
      const res = await req;
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
    },
  );
});

// match:update now resolves the league through the match, so admins of that
// league are allowed (before, league admins were always refused).
describe('match:update resolves the match\'s league', () => {
  const { query } = require('../config/database');
  let matchId;
  const admin = {};

  beforeAll(async () => {
    const teams = [];
    for (const name of ['Legacy Home', 'Legacy Away']) {
      const team = await request(app).post('/api/teams')
        .send({ name: `${name} ${randomUUID().slice(0, 8)}`, captainName: 'Cap', captainEmail: `${randomUUID()}@legacy.test` });
      teams.push(team.body.id);
      await request(app).post('/api/registrations/teams').send({ tournamentId: ids.tournament, teamId: team.body.id });
    }
    matchId = (await request(app).post(`/api/tournaments/${ids.tournament}/matches`)
      .send({ homeTeamId: teams[0], awayTeamId: teams[1] })).body.id;

    const adminId = (await request(app).post('/api/players').send({ name: 'Legacy admin', email: `${randomUUID()}@legacy.test` })).body.id;
    await query('INSERT INTO league_admins (player_id, league_id) VALUES ($1, $2)', [adminId, ids.league]);
    Object.assign(admin, { 'X-User-Role': 'player', 'X-Player-Id': adminId });
  });

  it('admin of the match\'s league can update its status', async () => {
    const res = await request(app).put(`/api/matches/${matchId}/status`).set(admin).send({ status: 'in_progress' });
    expect(res.status).toBe(200);
  });

  it('a player without grants cannot', async () => {
    const res = await request(app).put(`/api/matches/${matchId}/status`).set(player).send({ status: 'in_progress' });
    expect(res.status).toBe(403);
  });
});
