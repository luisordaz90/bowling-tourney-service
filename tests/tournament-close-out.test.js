// tests/tournament-close-out.test.js
// KAN-50: a tournament completes only when everything is played or cancelled; its
// final standings are frozen, and its scores, matches, sessions and rosters can't change.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
const ids = { teams: [], players: [] };

const setStatus = status => request(app).put(`/api/tournaments/${ids.tournament}`).send({ status });
const submit = (team, game) => request(app).post('/api/scores').send({
  tournamentId: ids.tournament, sessionNumber: 1, playerId: ids.players[team], teamId: ids.teams[team],
  scores: [game, game, game],
});
const standings = async () => (await request(app).get(`/api/standings?tournamentId=${ids.tournament}`)).body;

// Paired, four one-bowler teams, one session with two matches: 0 v 1 and 2 v 3.
beforeAll(async () => {
  const league = (await request(app).post('/api/leagues').send({ name: unique('Close League') })).body.id;
  ids.tournament = (await request(app).post('/api/tournaments').send({
    name: unique('Close Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId: league,
    scheduleType: 'paired', rankingMethod: 'points',
    config: { sessions: { total: 1, frequency: 'weekly', lineupSize: 1 }, registration: { maxTeams: 4 } },
  })).body.id;

  for (let i = 0; i < 4; i++) {
    const team = (await request(app).post('/api/teams').send({
      name: unique(`Close Team ${i}`), captainName: 'Cap', captainEmail: `${randomUUID()}@close.test`,
    })).body.id;
    const bowler = (await request(app).post('/api/players')
      .send({ name: `Close Bowler ${i}`, email: `${randomUUID()}@close.test` })).body.id;
    await request(app).post('/api/registrations/teams').send({ tournamentId: ids.tournament, teamId: team });
    await request(app).post('/api/registrations/players')
      .send({ tournamentId: ids.tournament, teamId: team, playerId: bowler, role: 'captain' });
    ids.teams.push(team);
    ids.players.push(bowler);
  }

  ids.session = (await request(app).post('/api/sessions')
    .send({ tournamentId: ids.tournament, sessionNumber: 1, sessionDate: '2026-03-02' })).body.id;
  ids.matches = [];
  for (const [home, away] of [[0, 1], [2, 3]]) {
    ids.matches.push((await request(app).post('/api/matches').send({
      tournamentId: ids.tournament, homeTeamId: ids.teams[home], awayTeamId: ids.teams[away],
      sessionId: ids.session, sessionNumber: 1,
    })).body.id);
  }
  const activated = await setStatus('active');
  expect(activated.status, JSON.stringify(activated.body)).toBe(200);
});

describe('Completing a tournament', () => {
  it('is refused while a session or match is still to play', async () => {
    const res = await setStatus('completed');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TOURNAMENT_NOT_FINISHED');
    expect(res.body.details.reasons).toEqual([
      'session 1 isn\'t completed or cancelled',
      '2 matches aren\'t played or cancelled',
    ]);
  });

  it('is refused while a postponed match is pending, even with every session completed', async () => {
    expect((await submit(0, 200)).status).toBe(201);
    expect((await submit(1, 150)).status).toBe(201);
    await request(app).put(`/api/matches/${ids.matches[1]}/postpone`).send({ matchDate: '2026-03-09' });

    const res = await setStatus('completed');
    expect(res.status).toBe(409);
    expect(res.body.details.reasons).toEqual(['1 match isn\'t played or cancelled']);
  });

  it('succeeds once the postponed match is played', async () => {
    expect((await submit(2, 190)).status).toBe(201);
    expect((await submit(3, 180)).status).toBe(201);

    const res = await setStatus('completed');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('completed');
  });
});

describe('A completed tournament', () => {
  it('serves the standings frozen at completion, not the live ones', async () => {
    const frozen = await standings();
    expect(frozen.find(s => s.teamId === ids.teams[0])).toMatchObject({ rank: 1, totalPoints: 4 });

    // A data fix behind the API's back no longer changes the final standings.
    await query('UPDATE team_statistics SET total_points = 99 WHERE tournament_id = $1 AND team_id = $2',
      [ids.tournament, ids.teams[1]]);
    expect(await standings()).toEqual(frozen);
  });

  it('rejects session, match and roster writes with 409 TOURNAMENT_CLOSED', async () => {
    const writes = [
      request(app).post('/api/sessions').send({ tournamentId: ids.tournament, sessionNumber: 2, sessionDate: '2026-03-16' }),
      request(app).post('/api/matches').send({
        tournamentId: ids.tournament, homeTeamId: ids.teams[0], awayTeamId: ids.teams[2], sessionId: ids.session, sessionNumber: 1,
      }),
      request(app).put(`/api/registrations/players/${ids.players[0]}`)
        .send({ tournamentId: ids.tournament, teamId: ids.teams[0], role: 'regular' }),
      request(app).delete(`/api/registrations/players/${ids.players[3]}?tournamentId=${ids.tournament}&teamId=${ids.teams[3]}`),
      request(app).put('/api/registrations/tournament-players')
        .send({ tournamentId: ids.tournament, playerId: ids.players[0], category: 'oro' }),
    ];
    for (const res of await Promise.all(writes)) {
      expect(res.status, `${res.req.method} ${res.req.path}: ${JSON.stringify(res.body)}`).toBe(409);
      expect(res.body.code).toBe('TOURNAMENT_CLOSED');
    }
  });

  it('rejects score changes at the database, whatever the path', async () => {
    await expect(query('UPDATE scores SET score = 300 WHERE tournament_id = $1', [ids.tournament]))
      .rejects.toMatchObject({ code: 'BT001' });
    await expect(query('DELETE FROM scores WHERE tournament_id = $1', [ids.tournament]))
      .rejects.toMatchObject({ code: 'BT001' });
  });

  it('can still be deleted as a whole', async () => {
    expect((await request(app).delete(`/api/tournaments/${ids.tournament}`)).status).toBe(204);
    const left = await query('SELECT COUNT(*)::int AS n FROM scores WHERE tournament_id = $1', [ids.tournament]);
    expect(left.rows[0].n).toBe(0);
  });
});

describe('A cancelled tournament', () => {
  it('is closed to writes too', async () => {
    const league = (await request(app).post('/api/leagues').send({ name: unique('Cancel League') })).body.id;
    const tournament = (await request(app).post('/api/tournaments').send({
      name: unique('Cancel Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId: league,
      scheduleType: 'paired', rankingMethod: 'points',
      config: { sessions: { total: 1, frequency: 'weekly' }, registration: { maxTeams: 4 } },
    })).body.id;
    expect((await request(app).put(`/api/tournaments/${tournament}`).send({ status: 'cancelled' })).status).toBe(200);

    const res = await request(app).post('/api/sessions').send({ tournamentId: tournament, sessionNumber: 1, sessionDate: '2026-03-02' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TOURNAMENT_CLOSED');
  });
});
