// tests/league-violations.test.js
// KAN-46: league admins resolve or dismiss open violations; who, when and why are recorded.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
const as = playerId => ({ 'X-User-Role': 'player', 'X-Player-Id': playerId });
const ids = {};

async function player(name) {
  return (await request(app).post('/api/players').send({ name, email: `${randomUUID()}@violations.test` })).body.id;
}
async function violation(leagueId = ids.league) {
  const res = await query(
    `INSERT INTO team_league_violations (team_id, league_id, player_id, violation_type, description)
     VALUES ($1, $2, $3, 'multiple_teams', 'Player on two teams') RETURNING id`,
    [ids.team, leagueId, ids.bowler]
  );
  return res.rows[0].id;
}
const close = (who, violationId, body, leagueId = ids.league) =>
  request(app).put(`/api/leagues/${leagueId}/violations/${violationId}`).set(as(who)).send(body);

beforeAll(async () => {
  ids.league = (await request(app).post('/api/leagues').send({ name: unique('Violations League') })).body.id;
  ids.otherLeague = (await request(app).post('/api/leagues').send({ name: unique('Violations Other') })).body.id;
  ids.team = (await request(app).post('/api/teams').send({
    name: unique('Violators'), captainName: 'Cap', captainEmail: `${randomUUID()}@violations.test`,
  })).body.id;
  ids.bowler = await player('Bowler');
  ids.admin = await player('League admin');
  ids.otherAdmin = await player('Other league admin');
  await query('INSERT INTO league_admins (player_id, league_id) VALUES ($1, $2), ($3, $4)',
    [ids.admin, ids.league, ids.otherAdmin, ids.otherLeague]);
});

describe('Resolving and dismissing violations', () => {
  it('the league admin resolves an open violation; who, when and why are recorded', async () => {
    const id = await violation();
    const res = await close(ids.admin, id, { status: 'resolved', note: 'Player left the second team' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id, leagueId: ids.league, teamId: ids.team, status: 'resolved',
      resolvedBy: ids.admin, resolutionNote: 'Player left the second team',
      resolvedAt: expect.stringMatching(/Z$/), playerName: 'Bowler',
    });

    const list = await request(app).get(`/api/leagues/${ids.league}/violations?status=resolved`);
    expect(list.body.find(v => v.id === id)).toMatchObject({ resolvedBy: ids.admin, resolutionNote: 'Player left the second team' });
  });

  it('the league admin dismisses one', async () => {
    const res = await close(ids.admin, await violation(), { status: 'dismissed', note: 'False positive' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('dismissed');
  });

  it('a closed violation stays closed', async () => {
    const id = await violation();
    await close(ids.admin, id, { status: 'dismissed', note: 'False positive' });
    const res = await close(ids.admin, id, { status: 'resolved', note: 'Changed my mind' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('VIOLATION_CLOSED');
  });

  it('requires resolved or dismissed and a note', async () => {
    const id = await violation();
    expect((await close(ids.admin, id, { status: 'open', note: 'x' })).status).toBe(400);
    expect((await close(ids.admin, id, { status: 'resolved' })).status).toBe(400);
    expect((await close(ids.admin, id, { status: 'resolved', note: '  ' })).status).toBe(400);
  });

  it('a regular player and an admin of another league get 403', async () => {
    const id = await violation();
    expect((await close(ids.bowler, id, { status: 'resolved', note: 'x' })).status).toBe(403);
    expect((await close(ids.otherAdmin, id, { status: 'resolved', note: 'x' })).status).toBe(403);
  });

  it('a violation of another league is not found through this one', async () => {
    const id = await violation(ids.otherLeague);
    const res = await close(ids.admin, id, { status: 'resolved', note: 'x' });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('VIOLATION_NOT_FOUND');
  });
});
