// tests/score-permissions.test.js
// KAN-62: score permissions per team role.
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
  return (await request(app).post('/api/players').send({ name, email: `${randomUUID()}@scoreperm.test` })).body.id;
}
async function team(name) {
  return (await request(app).post('/api/teams').send({
    name: unique(name), captainName: 'Cap', captainEmail: `${randomUUID()}@scoreperm.test`,
  })).body.id;
}

const submit = (who, playerId, teamId, base) => request(app).post('/api/scores').set(as(who))
  .send({ tournamentId: ids.tournament, sessionNumber: 1, playerId, teamId, scores: [base, base + 5, base + 10] });
const correct = (who, playerId, teamId, base) => request(app).put(`/api/scores/${playerId}`).set(as(who))
  .send({ tournamentId: ids.tournament, sessionNumber: 1, teamId, scores: [base, base + 1, base + 2] });

beforeAll(async () => {
  ids.league = (await request(app).post('/api/leagues').send({ name: unique('ScorePerm League') })).body.id;
  ids.otherLeague = (await request(app).post('/api/leagues').send({ name: unique('ScorePerm Other') })).body.id;
  ids.tournament = (await request(app).post('/api/tournaments').send({
    name: unique('ScorePerm Cup'), startDate: '2026-03-01', endDate: '2026-06-01', maxTeams: 4,
    totalSessions: 1, sessionType: 'weekly', leagueId: ids.league,
    scheduleType: 'paired', rankingMethod: 'points', lineupSize: 2,
  })).body.id;

  ids.home = await team('Home');
  ids.away = await team('Away');
  const roster = {
    home: [['captain', 'Home captain'], ['regular', 'Home regular'], ['substitute', 'Home sub']],
    away: [['captain', 'Away captain'], ['regular', 'Away regular']],
  };
  for (const side of ['home', 'away']) {
    await request(app).post('/api/registrations/teams').send({ tournamentId: ids.tournament, teamId: ids[side] });
    for (const [role, name] of roster[side]) {
      const id = await player(name);
      ids[`${side}_${role}`] = id;
      await request(app).post('/api/registrations/players')
        .send({ tournamentId: ids.tournament, teamId: ids[side], playerId: id, role });
    }
  }
  await request(app).post('/api/schedule/generate').send({ tournamentId: ids.tournament });

  ids.admin = await player('League admin');
  ids.otherAdmin = await player('Other league admin');
  await query('INSERT INTO league_admins (player_id, league_id) VALUES ($1, $2), ($3, $4)',
    [ids.admin, ids.league, ids.otherAdmin, ids.otherLeague]);
});

describe('Submitting scores', () => {
  it('a regular player submits their own score', async () => {
    expect((await submit(ids.home_regular, ids.home_regular, ids.home, 200)).status).toBe(201);
  });

  it('a regular player cannot submit for a teammate', async () => {
    const res = await submit(ids.home_regular, ids.home_substitute, ids.home, 200);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

  it('a captain submits for a teammate', async () => {
    expect((await submit(ids.away_captain, ids.away_regular, ids.away, 150)).status).toBe(201);
  });

  it('a captain cannot submit for the other team', async () => {
    const res = await submit(ids.away_captain, ids.home_substitute, ids.home, 150);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

  it('a captain of the same team in another tournament cannot submit here', async () => {
    const other = (await request(app).post('/api/tournaments').send({
      name: unique('ScorePerm Other Cup'), startDate: '2026-03-01', endDate: '2026-06-01', maxTeams: 4,
      totalSessions: 1, sessionType: 'weekly', leagueId: ids.league,
    })).body.id;
    await request(app).post('/api/registrations/teams').send({ tournamentId: other, teamId: ids.home });
    const elsewhereCaptain = await player('Captain elsewhere');
    await request(app).post('/api/registrations/players')
      .send({ tournamentId: other, teamId: ids.home, playerId: elsewhereCaptain, role: 'captain' });

    const res = await submit(elsewhereCaptain, ids.home_substitute, ids.home, 200);
    expect(res.status).toBe(403);
  });

  it('an admin of another league cannot submit', async () => {
    expect((await submit(ids.otherAdmin, ids.home_substitute, ids.home, 200)).status).toBe(403);
  });
});

describe('Correcting scores', () => {
  it('a captain corrects a teammate\'s score while the match is open', async () => {
    expect((await correct(ids.home_captain, ids.home_regular, ids.home, 210)).status).toBe(200);
  });

  it('a regular player cannot correct their own score', async () => {
    expect((await correct(ids.home_regular, ids.home_regular, ids.home, 220)).status).toBe(403);
  });

  it('a regular player cannot delete their own score', async () => {
    const res = await request(app).delete(`/api/scores/${ids.home_regular}`).set(as(ids.home_regular))
      .send({ tournamentId: ids.tournament, sessionNumber: 1, teamId: ids.home });
    expect(res.status).toBe(403);
  });

  it('a captain can\'t reach another team\'s player through their own team', async () => {
    const res = await correct(ids.home_captain, ids.away_regular, ids.home, 100);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('SCORE_NOT_FOUND');
  });

  it('an admin of another league cannot correct', async () => {
    expect((await correct(ids.otherAdmin, ids.home_regular, ids.home, 230)).status).toBe(403);
  });

  describe('once the match is completed', () => {
    beforeAll(async () => {
      // Two players per team (lineup 2) complete the match.
      await submit(ids.home_captain, ids.home_substitute, ids.home, 200);
      await submit(ids.away_captain, ids.away_captain, ids.away, 150);
      const status = await query(
        `SELECT m.status FROM matches m JOIN tournament_sessions s ON s.id = m.session_id
         WHERE s.tournament_id = $1 AND s.session_number = 1`, [ids.tournament]);
      expect(status.rows[0].status).toBe('completed');
    });

    it('the captain can no longer correct', async () => {
      expect((await correct(ids.home_captain, ids.home_regular, ids.home, 240)).status).toBe(403);
    });

    it('an admin of the tournament\'s league can only after reopening it (KAN-63)', async () => {
      const blocked = await correct(ids.admin, ids.home_regular, ids.home, 240);
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('MATCH_COMPLETED');

      const reopened = await request(app).post(`/api/matches/${blocked.body.details.matchId}/reopen`)
        .set(as(ids.admin)).send({ reason: 'Score correction' });
      expect(reopened.status).toBe(200);
      expect((await correct(ids.admin, ids.home_regular, ids.home, 240)).status).toBe(200);
    });
  });
});
