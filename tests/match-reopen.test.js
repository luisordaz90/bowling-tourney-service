// tests/match-reopen.test.js
// KAN-60: reopen a completed match, fix a score, and the points and standings follow.
// KAN-63: until it is reopened, a completed match's scores can't change.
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
  return (await request(app).post('/api/players').send({ name, email: `${randomUUID()}@reopen.test` })).body.id;
}

const submit = (playerId, teamId, game) => request(app).post('/api/scores')
  .send({ tournamentId: ids.tournament, sessionNumber: 1, playerId, teamId, scores: [game, game, game] });
const reopen = (who, body = { reason: 'Away bowler\'s scores were swapped' }) =>
  request(app).post(`/api/matches/${ids.match}/reopen`).set(as(who)).send(body);
const matchRow = async () => (await request(app).get(`/api/matches/${ids.match}`)).body;
const sessionStatus = async () => (await query(
  'SELECT status FROM tournament_sessions WHERE tournament_id = $1 AND session_number = 1', [ids.tournament]
)).rows[0].status;
async function standing(teamId) {
  const res = await request(app).get(`/api/standings?tournamentId=${ids.tournament}`);
  return res.body.find(s => s.teamId === teamId);
}

beforeAll(async () => {
  ids.league = (await request(app).post('/api/leagues').send({ name: unique('Reopen League') })).body.id;
  ids.otherLeague = (await request(app).post('/api/leagues').send({ name: unique('Reopen Other') })).body.id;
  ids.tournament = (await request(app).post('/api/tournaments').send({
    name: unique('Reopen Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId: ids.league,
    scheduleType: 'paired', rankingMethod: 'points',
    config: { sessions: { total: 1, frequency: 'weekly', lineupSize: 1 }, registration: { maxTeams: 4 } },
  })).body.id;

  for (const side of ['home', 'away']) {
    ids[side] = (await request(app).post('/api/teams').send({
      name: unique(side), captainName: 'Cap', captainEmail: `${randomUUID()}@reopen.test`,
    })).body.id;
    ids[`${side}Player`] = await player(`${side} bowler`);
    await request(app).post('/api/registrations/teams').send({ tournamentId: ids.tournament, teamId: ids[side] });
    await request(app).post('/api/registrations/players')
      .send({ tournamentId: ids.tournament, teamId: ids[side], playerId: ids[`${side}Player`], role: 'captain' });
  }
  await request(app).post('/api/schedule/generate').send({ tournamentId: ids.tournament });

  const match = await query(
    'SELECT id, home_team_id FROM matches WHERE tournament_id = $1', [ids.tournament]
  );
  ids.match = match.rows[0].id;
  // The schedule picks home and away; follow it.
  if (match.rows[0].home_team_id !== ids.home) {
    [ids.home, ids.away, ids.homePlayer, ids.awayPlayer] = [ids.away, ids.home, ids.awayPlayer, ids.homePlayer];
  }

  ids.admin = await player('League admin');
  ids.otherAdmin = await player('Other league admin');
  ids.regular = await player('Regular player');
  await query('INSERT INTO league_admins (player_id, league_id) VALUES ($1, $2), ($3, $4)',
    [ids.admin, ids.league, ids.otherAdmin, ids.otherLeague]);
});

describe('Reopening a match', () => {
  it('only a completed match can be reopened', async () => {
    const res = await reopen(ids.admin);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('MATCH_NOT_COMPLETED');
  });

  describe('once completed', () => {
    beforeAll(async () => {
      expect((await submit(ids.homePlayer, ids.home, 200)).status).toBe(201);
      // Wrong: the away bowler actually rolled 250s.
      expect((await submit(ids.awayPlayer, ids.away, 150)).status).toBe(201);
      expect((await matchRow()).status).toBe('completed');
    });

    it('the match is won by home and standings show it', async () => {
      expect(await standing(ids.home)).toMatchObject({ matchesPlayed: 1, matchesWon: 1, totalPoints: 4 });
      expect(await standing(ids.away)).toMatchObject({ matchesPlayed: 1, matchesLost: 1, totalPoints: 0 });
    });

    it('requires a reason', async () => {
      const res = await reopen(ids.admin, { reason: '  ' });
      expect(res.status).toBe(400);
    });

    it('a regular player or an admin of another league cannot reopen', async () => {
      expect((await reopen(ids.regular)).status).toBe(403);
      expect((await reopen(ids.otherAdmin)).status).toBe(403);
    });

    it('its scores can\'t be corrected or deleted until it is reopened (KAN-63)', async () => {
      const body = { tournamentId: ids.tournament, sessionNumber: 1, teamId: ids.away };
      const put = await request(app).put(`/api/scores/${ids.awayPlayer}`).set(as(ids.admin))
        .send({ ...body, scores: [250, 250, 250] });
      const del = await request(app).delete(`/api/scores/${ids.awayPlayer}`).set(as(ids.admin)).send(body);
      for (const res of [put, del]) {
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ code: 'MATCH_COMPLETED', details: { matchId: ids.match } });
      }
      expect(await standing(ids.home)).toMatchObject({ matchesPlayed: 1, totalPoints: 4 });
    });

    it('its status can no longer be changed directly', async () => {
      const res = await request(app).put(`/api/matches/${ids.match}/status`).send({ status: 'in_progress' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('MATCH_COMPLETED');
    });

    it('the league admin reopens it: points and standings are removed, who and why recorded', async () => {
      const res = await reopen(ids.admin);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        id: expect.any(String),
        matchId: ids.match,
        reopenedBy: ids.admin,
        reason: 'Away bowler\'s scores were swapped',
        previousWinnerTeamId: ids.home,
        previousPoints: { home: 4, away: 0 },
        reopenedAt: expect.stringMatching(/Z$/),
      });

      const match = await matchRow();
      expect(match.status).toBe('in_progress');
      expect(match.winnerTeamId).toBeNull();
      expect(match.pointsBreakdown).toBeNull();
      expect(await sessionStatus()).toBe('active');
      expect(await standing(ids.home)).toMatchObject({ matchesPlayed: 0, matchesWon: 0, totalPoints: 0, totalScore: 0 });
      expect(await standing(ids.away)).toMatchObject({ matchesPlayed: 0, matchesLost: 0, totalPoints: 0, totalScore: 0 });

      const audit = await query('SELECT reopened_by, reason FROM match_reopenings WHERE match_id = $1', [ids.match]);
      expect(audit.rows).toEqual([{ reopened_by: ids.admin, reason: 'Away bowler\'s scores were swapped' }]);
    });

    it('fixing the score completes it again with the corrected result', async () => {
      const res = await request(app).put(`/api/scores/${ids.awayPlayer}`).set(as(ids.admin))
        .send({ tournamentId: ids.tournament, sessionNumber: 1, teamId: ids.away, scores: [250, 250, 250] });
      expect(res.status).toBe(200);

      const match = await matchRow();
      expect(match.status).toBe('completed');
      expect(match.winnerTeamId).toBe(ids.away);
      expect(match.pointsBreakdown.awayTeam.totalPoints).toBe(4);
      expect(await sessionStatus()).toBe('completed');
      expect(await standing(ids.away)).toMatchObject({ matchesPlayed: 1, matchesWon: 1, totalPoints: 4, totalScore: 750 });
      expect(await standing(ids.home)).toMatchObject({ matchesPlayed: 1, matchesLost: 1, totalPoints: 0, totalScore: 600 });
    });

    it('a match in a completed tournament cannot be reopened', async () => {
      await query("UPDATE tournaments SET status = 'completed' WHERE id = $1", [ids.tournament]);
      const res = await reopen(ids.admin);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('TOURNAMENT_CLOSED');
    });
  });
});
