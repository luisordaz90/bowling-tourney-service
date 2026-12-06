// tests/roster-role.test.js
// KAN-54: change a player's roster role in place (keeping their history), with the
// one-captain-per-team rule and the captain-only regular<->substitute permission.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
const email = () => `${randomUUID()}@role.test`;

async function tournament() {
  const leagueId = (await request(app).post('/api/leagues').send({ name: unique('Role League') })).body.id;
  return (await request(app).post('/api/tournaments').send({
    name: unique('Role Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId,
    scheduleType: 'paired', rankingMethod: 'points',
    config: { sessions: { total: 3, frequency: 'weekly', lineupSize: 4 }, registration: { maxTeams: 4 } },
  })).body.id;
}
async function team(tournamentId) {
  const teamId = (await request(app).post('/api/teams')
    .send({ name: unique('Team'), captainName: 'C', captainEmail: email() })).body.id;
  await request(app).post('/api/registrations/teams').send({ tournamentId, teamId });
  return teamId;
}
async function addPlayer(tournamentId, teamId, role = 'regular') {
  const playerId = (await request(app).post('/api/players').send({ name: unique('P'), email: email() })).body.id;
  const res = await request(app).post('/api/registrations/players').send({ tournamentId, teamId, playerId, role });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return playerId;
}
const setRole = (tournamentId, teamId, playerId, role, headers = {}) =>
  request(app).put(`/api/registrations/players/${playerId}`).set(headers).send({ tournamentId, teamId, role });
const roleOf = async (tournamentId, teamId, playerId) =>
  (await query('SELECT role FROM team_players WHERE tournament_id=$1 AND team_id=$2 AND player_id=$3', [tournamentId, teamId, playerId])).rows[0]?.role;

describe('role changes', () => {
  it('moves a player between regular and substitute on the same row', async () => {
    const t = await tournament();
    const tm = await team(t);
    const p = await addPlayer(t, tm, 'regular');
    const rowIdBefore = (await query('SELECT id FROM team_players WHERE player_id=$1', [p])).rows[0].id;

    expect((await setRole(t, tm, p, 'substitute')).status).toBe(200);
    expect(await roleOf(t, tm, p)).toBe('substitute');

    const rowIdAfter = (await query('SELECT id FROM team_players WHERE player_id=$1', [p])).rows[0].id;
    expect(rowIdAfter).toBe(rowIdBefore); // same row, history kept
  });

  it('404 when the player is not on the roster', async () => {
    const t = await tournament();
    const tm = await team(t);
    const res = await setRole(t, tm, randomUUID(), 'substitute');
    expect(res.status).toBe(404);
  });

  it('rejects an invalid role with 400', async () => {
    const t = await tournament();
    const tm = await team(t);
    const p = await addPlayer(t, tm);
    expect((await setRole(t, tm, p, 'coach')).status).toBe(400);
  });
});

describe('one captain per team', () => {
  it('promoting a player to captain demotes the current captain to regular', async () => {
    const t = await tournament();
    const tm = await team(t);
    const cap = await addPlayer(t, tm, 'captain');
    const other = await addPlayer(t, tm, 'regular');

    expect((await setRole(t, tm, other, 'captain')).status).toBe(200);
    expect(await roleOf(t, tm, other)).toBe('captain');
    expect(await roleOf(t, tm, cap)).toBe('regular');

    const captains = await query(
      "SELECT COUNT(*)::int AS n FROM team_players WHERE tournament_id=$1 AND team_id=$2 AND role='captain' AND is_active=true",
      [t, tm]
    );
    expect(captains.rows[0].n).toBe(1);
  });
});

describe('permissions', () => {
  it("a team captain may move their own players between regular and substitute", async () => {
    const t = await tournament();
    const tm = await team(t);
    const cap = await addPlayer(t, tm, 'captain');
    const p = await addPlayer(t, tm, 'regular');
    const res = await setRole(t, tm, p, 'substitute', { 'X-User-Role': 'player', 'X-Player-Id': cap });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  it('a captain cannot promote a player to captain', async () => {
    const t = await tournament();
    const tm = await team(t);
    const cap = await addPlayer(t, tm, 'captain');
    const p = await addPlayer(t, tm, 'regular');
    const res = await setRole(t, tm, p, 'captain', { 'X-User-Role': 'player', 'X-Player-Id': cap });
    expect(res.status).toBe(403);
  });

  it('a regular player cannot change roles', async () => {
    const t = await tournament();
    const tm = await team(t);
    const p1 = await addPlayer(t, tm, 'regular');
    const p2 = await addPlayer(t, tm, 'regular');
    const res = await setRole(t, tm, p2, 'substitute', { 'X-User-Role': 'player', 'X-Player-Id': p1 });
    expect(res.status).toBe(403);
  });
});
