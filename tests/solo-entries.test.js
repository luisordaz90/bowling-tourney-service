// tests/solo-entries.test.js
// KAN-75: individual entrants are solo teams, and every score has a team.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;

async function league() {
  return (await request(app).post('/api/leagues').send({ name: unique('Solo League') })).body.id;
}
async function tournament({ leagueId, entryType = 'solo', scheduleType = 'open', maxTeams = 8 } = {}) {
  const res = await request(app).post('/api/tournaments').send({
    name: unique('Solo Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId: leagueId ?? await league(),
    entryType, scheduleType, rankingMethod: scheduleType === 'open' ? 'pins' : 'points',
    config: { sessions: { total: 3, frequency: 'weekly' }, registration: { maxTeams } },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id;
}
async function player(name = 'Solo Bowler') {
  return (await request(app).post('/api/players').send({ name: unique(name), email: `${randomUUID()}@solo.test` })).body.id;
}
const enter = (tournamentId, playerId) => request(app).post('/api/registrations/solo').send({ tournamentId, playerId });

describe('POST /api/registrations/solo', () => {
  it('creates the player\'s solo team, registers it, and puts the player on its roster', async () => {
    const t = await tournament();
    const p = await player();
    const res = await enter(t, p);
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    const team = await query('SELECT team_type FROM teams WHERE id = $1', [res.body.teamId]);
    expect(team.rows[0].team_type).toBe('solo');
    const roster = await query('SELECT player_id, role, is_active FROM team_players WHERE team_id = $1 AND tournament_id = $2', [res.body.teamId, t]);
    expect(roster.rows).toEqual([{ player_id: p, role: 'captain', is_active: true }]);
  });

  it('entering the same player again changes nothing', async () => {
    const t = await tournament();
    const p = await player();
    const first = await enter(t, p);
    const again = await enter(t, p);
    expect(again.status).toBe(200);
    expect(again.body.teamId).toBe(first.body.teamId);
  });

  it('reuses the player\'s solo team in their next tournament', async () => {
    const p = await player();
    const first = await enter(await tournament(), p);
    const second = await enter(await tournament(), p);
    expect(second.status).toBe(201);
    expect(second.body.teamId).toBe(first.body.teamId);
  });

  it('only for solo tournaments', async () => {
    const res = await enter(await tournament({ entryType: 'team' }), await player());
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ENTRY_TYPE_MISMATCH');
  });

  it('follows the registration rules (capacity)', async () => {
    const t = await tournament({ maxTeams: 1 });
    await enter(t, await player());
    const res = await enter(t, await player());
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TOURNAMENT_FULL');
  });

  it('a failed entry leaves no orphan solo team', async () => {
    const t = await tournament({ maxTeams: 1 });
    await enter(t, await player());
    const p = await player('Orphan check');
    await enter(t, p);
    const teams = await query(
      "SELECT 1 FROM teams t JOIN team_players tp ON tp.team_id = t.id WHERE t.team_type = 'solo' AND tp.player_id = $1", [p]);
    expect(teams.rows).toEqual([]);
  });

  it('requires league admin rights', async () => {
    const res = await request(app).post('/api/registrations/solo').set({ 'X-User-Role': 'player' })
      .send({ tournamentId: await tournament(), playerId: await player() });
    expect(res.status).toBe(403);
  });
});

describe('Scores need a team', () => {
  async function openSession(entryType) {
    const t = await tournament({ entryType });
    await request(app).post('/api/sessions').send({ tournamentId: t, sessionNumber: 1, sessionDate: '2026-03-02' });
    return t;
  }
  const submit = (tournamentId, playerId, teamId) => request(app).post('/api/scores')
    .send({ tournamentId, sessionNumber: 1, playerId, teamId, scores: [180, 190, 200] });

  it('an open-format score without a team is rejected', async () => {
    const t = await openSession('solo');
    const p = await player();
    await enter(t, p);
    const res = await submit(t, p);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('an individual scores through their solo team', async () => {
    const t = await openSession('solo');
    const p = await player();
    const { teamId } = (await enter(t, p)).body;
    const res = await submit(t, p, teamId);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.teamId).toBe(teamId);
  });

  it('a player not on the team\'s roster can\'t be scored', async () => {
    const t = await openSession('solo');
    const { teamId } = (await enter(t, await player())).body;
    const res = await submit(t, await player(), teamId);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PLAYER_NOT_ON_ROSTER');
  });

  it('no score is ever stored without a team', async () => {
    const result = await query('SELECT COUNT(*) AS n FROM scores WHERE team_id IS NULL');
    expect(result.rows[0].n).toBe(0);
  });
});

describe('GET /api/teams', () => {
  it('hides solo teams unless asked for', async () => {
    const { teamId } = (await enter(await tournament(), await player())).body;
    const standard = (await request(app).get('/api/teams')).body.map(t => t.id);
    const solo = (await request(app).get('/api/teams?type=solo')).body.map(t => t.id);
    const all = (await request(app).get('/api/teams?type=all')).body.map(t => t.id);
    expect(standard).not.toContain(teamId);
    expect(solo).toContain(teamId);
    expect(all).toContain(teamId);
  });

  it('rejects an unknown type', async () => {
    expect((await request(app).get('/api/teams?type=mixed')).status).toBe(400);
  });
});

describe('Solo team size (migration 037)', () => {
  it('a different player can\'t join someone\'s solo team', async () => {
    const t = await tournament();
    const { teamId } = (await enter(t, await player())).body;
    await expect(query(
      'INSERT INTO team_players (team_id, player_id, tournament_id, role) VALUES ($1, $2, $3, $4)',
      [teamId, await player(), t, 'regular']
    )).rejects.toThrow(/cannot have more than one player/);
  });
});
