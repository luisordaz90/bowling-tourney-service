// tests/forfeits.test.js
// KAN-61: a team that doesn't show up forfeits; the match completes, the other team
// gets the forfeit points, standings and the session follow, and reopening undoes it.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
const as = playerId => ({ 'X-User-Role': 'player', 'X-Player-Id': playerId });

async function player(name) {
  return (await request(app).post('/api/players').send({ name, email: `${randomUUID()}@forfeit.test` })).body.id;
}

// A paired tournament with two one-bowler teams and one match per session.
async function tournament(leagueId, { sessions = 1, points } = {}) {
  const t = { id: null, sessions: {}, matches: {} };
  t.id = (await request(app).post('/api/tournaments').send({
    name: unique('Forfeit Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId,
    scheduleType: 'paired', rankingMethod: 'points',
    config: {
      sessions: { total: sessions, frequency: 'weekly', lineupSize: 1 },
      registration: { maxTeams: 4 },
      ...(points && { points }),
    },
  })).body.id;

  for (const side of ['home', 'away']) {
    t[side] = (await request(app).post('/api/teams').send({
      name: unique(side), captainName: 'Cap', captainEmail: `${randomUUID()}@forfeit.test`,
    })).body.id;
    t[`${side}Player`] = await player(`${side} bowler`);
    await request(app).post('/api/registrations/teams').send({ tournamentId: t.id, teamId: t[side] });
    await request(app).post('/api/registrations/players')
      .send({ tournamentId: t.id, teamId: t[side], playerId: t[`${side}Player`], role: 'captain' });
  }

  for (let n = 1; n <= sessions; n++) {
    t.sessions[n] = (await request(app).post('/api/sessions')
      .send({ tournamentId: t.id, sessionNumber: n, sessionDate: `2026-03-0${n}` })).body.id;
    t.matches[n] = (await request(app).post('/api/matches').send({
      tournamentId: t.id, homeTeamId: t.home, awayTeamId: t.away, sessionId: t.sessions[n], sessionNumber: n,
    })).body.id;
  }
  return t;
}

const forfeit = (matchId, who, body) => request(app).put(`/api/matches/${matchId}/forfeit`).set(as(who)).send(body);
const submit = (t, n, playerId, teamId, game) => request(app).post('/api/scores')
  .send({ tournamentId: t.id, sessionNumber: n, playerId, teamId, scores: [game, game, game] });
async function standing(t, teamId) {
  const res = await request(app).get(`/api/standings?tournamentId=${t.id}`);
  return res.body.find(s => s.teamId === teamId);
}
async function teamStats(t, teamId) {
  return (await query(
    `SELECT total_matches_played, total_team_score, team_average::float AS team_average, forfeit_matches
     FROM team_statistics WHERE tournament_id = $1 AND team_id = $2`,
    [t.id, teamId]
  )).rows[0];
}
const sessionStatus = async id => (await query('SELECT status FROM tournament_sessions WHERE id = $1', [id])).rows[0].status;

const ids = {};

beforeAll(async () => {
  ids.league = (await request(app).post('/api/leagues').send({ name: unique('Forfeit League') })).body.id;
  ids.otherLeague = (await request(app).post('/api/leagues').send({ name: unique('Forfeit Other') })).body.id;
  ids.admin = await player('League admin');
  ids.otherAdmin = await player('Other league admin');
  ids.regular = await player('Regular player');
  await query('INSERT INTO league_admins (player_id, league_id) VALUES ($1, $2), ($3, $4)',
    [ids.admin, ids.league, ids.otherAdmin, ids.otherLeague]);
});

describe('Forfeiting a match with the default points (a full match)', () => {
  let t;
  beforeAll(async () => {
    t = await tournament(ids.league);
  });

  it('validates the request and the caller', async () => {
    const match = t.matches[1];
    expect((await forfeit(match, ids.admin, {})).status).toBe(400);

    const stranger = await forfeit(match, ids.admin, { forfeitingTeamId: randomUUID() });
    expect(stranger.status).toBe(400);
    expect(stranger.body.code).toBe('TEAM_NOT_IN_MATCH');

    const unknown = await request(app).put(`/api/matches/${randomUUID()}/forfeit`)
      .set('X-User-Role', 'superadmin').send({ forfeitingTeamId: t.away });
    expect(unknown.status).toBe(404);
    expect((await forfeit(match, ids.regular, { forfeitingTeamId: t.away })).status).toBe(403);
    expect((await forfeit(match, ids.otherAdmin, { forfeitingTeamId: t.away })).status).toBe(403);
  });

  it('completes the match for the team that showed up, with every game and the series', async () => {
    const res = await forfeit(t.matches[1], ids.admin, { forfeitingTeamId: t.away });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: t.matches[1],
      status: 'completed',
      winnerTeamId: t.home,
      forfeitedByTeamId: t.away,
      pointsBreakdown: {
        homeTeam: { gamePoints: [1, 1, 1], seriesPoints: 1, totalPoints: 4 },
        awayTeam: { gamePoints: [0, 0, 0], seriesPoints: 0, totalPoints: 0 },
      },
    });
  });

  it('completes the session, since its only match is completed', async () => {
    expect(await sessionStatus(t.sessions[1])).toBe('completed');
  });

  it('standings count it as played, won or lost, with points but no pins', async () => {
    expect(await standing(t, t.home)).toMatchObject({ matchesPlayed: 1, matchesWon: 1, totalPoints: 4, totalScore: 0 });
    expect(await standing(t, t.away)).toMatchObject({ matchesPlayed: 1, matchesLost: 1, totalPoints: 0, totalScore: 0 });
  });

  it('a completed match can\'t be forfeited again', async () => {
    const res = await forfeit(t.matches[1], ids.admin, { forfeitingTeamId: t.home });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('MATCH_COMPLETED');
  });

  it('a cancelled match can\'t be forfeited', async () => {
    const other = await tournament(ids.league);
    await request(app).put(`/api/matches/${other.matches[1]}/status`).send({ status: 'cancelled' });
    const res = await forfeit(other.matches[1], ids.admin, { forfeitingTeamId: other.away });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('MATCH_CANCELLED');
  });
});

describe('Forfeiting with a configured forfeitWin, after a bowled match', () => {
  let t;
  beforeAll(async () => {
    t = await tournament(ids.league, { sessions: 2, points: { forfeitWin: 2 } });
    // Session 1 is bowled: home 600, away 450.
    expect((await submit(t, 1, t.homePlayer, t.home, 200)).status).toBe(201);
    expect((await submit(t, 1, t.awayPlayer, t.away, 150)).status).toBe(201);
    // Session 2: home bowls, away doesn't show.
    expect((await submit(t, 2, t.homePlayer, t.home, 210)).status).toBe(201);
  });

  it('gives the team that showed up forfeitWin points, not split into games and series', async () => {
    const res = await forfeit(t.matches[2], ids.admin, { forfeitingTeamId: t.away });

    expect(res.status).toBe(200);
    expect(res.body.pointsBreakdown).toEqual({
      homeTeam: { gamePoints: [0, 0, 0], seriesPoints: 0, totalPoints: 2 },
      awayTeam: { gamePoints: [0, 0, 0], seriesPoints: 0, totalPoints: 0 },
    });
    expect(await standing(t, t.home)).toMatchObject({ matchesPlayed: 2, matchesWon: 2, totalPoints: 6 });
  });

  it('leaves the forfeit out of the team average, and its pins out of the team total', async () => {
    expect(await teamStats(t, t.home)).toEqual({
      total_matches_played: 2, total_team_score: 600, team_average: 600, forfeit_matches: 1,
    });
    expect(await teamStats(t, t.away)).toEqual({
      total_matches_played: 2, total_team_score: 450, team_average: 450, forfeit_matches: 1,
    });
  });

  it('keeps the scores already entered on the bowler\'s record', async () => {
    const stats = await query(
      'SELECT games_played, total_pins FROM player_statistics WHERE tournament_id = $1 AND player_id = $2',
      [t.id, t.homePlayer]
    );
    expect(stats.rows[0]).toEqual({ games_played: 6, total_pins: 1230 });
  });

  it('reopening undoes the forfeit; the match then completes from its scores', async () => {
    const reopened = await request(app).post(`/api/matches/${t.matches[2]}/reopen`).set(as(ids.admin))
      .send({ reason: 'Away team arrived late and bowled' });
    expect(reopened.status).toBe(200);
    expect(reopened.body.previousPoints).toEqual({ home: 2, away: 0 });

    const match = (await request(app).get(`/api/matches/${t.matches[2]}`)).body;
    expect(match).toMatchObject({ status: 'in_progress', winnerTeamId: null, forfeitedByTeamId: null, pointsBreakdown: null });
    expect(await teamStats(t, t.home)).toEqual({
      total_matches_played: 1, total_team_score: 600, team_average: 600, forfeit_matches: 0,
    });

    expect((await submit(t, 2, t.awayPlayer, t.away, 220)).status).toBe(201);
    const completed = (await request(app).get(`/api/matches/${t.matches[2]}`)).body;
    expect(completed).toMatchObject({ status: 'completed', winnerTeamId: t.away, forfeitedByTeamId: null });
    expect(await teamStats(t, t.away)).toEqual({
      total_matches_played: 2, total_team_score: 1110, team_average: 555, forfeit_matches: 0,
    });
  });
});
