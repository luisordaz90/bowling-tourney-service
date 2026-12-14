// tests/postpone.test.js
// KAN-59: postpone a match to a new date without holding its session open, play it
// later, and reschedule a whole session with its matches.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
const as = playerId => ({ 'X-User-Role': 'player', 'X-Player-Id': playerId });
const ids = { teams: [], players: [], sessions: {} };

async function player(name) {
  return (await request(app).post('/api/players').send({ name, email: `${randomUUID()}@postpone.test` })).body.id;
}
async function session(n, date) {
  ids.sessions[n] = (await request(app).post('/api/sessions')
    .send({ tournamentId: ids.tournament, sessionNumber: n, sessionDate: date })).body.id;
  return ids.sessions[n];
}
async function match(n, home, away) {
  return (await request(app).post('/api/matches').send({
    tournamentId: ids.tournament, homeTeamId: ids.teams[home], awayTeamId: ids.teams[away],
    sessionId: ids.sessions[n], sessionNumber: n,
  })).body.id;
}

const postpone = (matchId, body, who = ids.admin) =>
  request(app).put(`/api/matches/${matchId}/postpone`).set(as(who)).send(body);
const getMatch = async matchId => (await request(app).get(`/api/matches/${matchId}`)).body;
const submit = (n, team, game) => request(app).post('/api/scores').send({
  tournamentId: ids.tournament, sessionNumber: n, playerId: ids.players[team], teamId: ids.teams[team],
  scores: [game, game, game],
});
const sessionStatus = async n => (await query('SELECT status FROM tournament_sessions WHERE id = $1', [ids.sessions[n]])).rows[0].status;
async function matchesPlayed(team) {
  const res = await request(app).get(`/api/standings?tournamentId=${ids.tournament}`);
  return res.body.find(s => s.teamId === ids.teams[team])?.matchesPlayed ?? 0;
}

beforeAll(async () => {
  ids.league = (await request(app).post('/api/leagues').send({ name: unique('Postpone League') })).body.id;
  ids.tournament = (await request(app).post('/api/tournaments').send({
    name: unique('Postpone Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId: ids.league,
    scheduleType: 'paired', rankingMethod: 'points',
    config: { sessions: { total: 3, frequency: 'weekly', lineupSize: 1 }, registration: { maxTeams: 4 } },
  })).body.id;

  for (let i = 0; i < 4; i++) {
    const team = (await request(app).post('/api/teams').send({
      name: unique(`Team ${i}`), captainName: 'Cap', captainEmail: `${randomUUID()}@postpone.test`,
    })).body.id;
    const bowler = await player(`Bowler ${i}`);
    await request(app).post('/api/registrations/teams').send({ tournamentId: ids.tournament, teamId: team });
    await request(app).post('/api/registrations/players')
      .send({ tournamentId: ids.tournament, teamId: team, playerId: bowler, role: 'captain' });
    ids.teams.push(team);
    ids.players.push(bowler);
  }

  await session(1, '2026-03-02');
  ids.played = await match(1, 0, 1);
  ids.postponed = await match(1, 2, 3);

  ids.admin = await player('League admin');
  ids.regular = await player('Regular player');
  await query('INSERT INTO league_admins (player_id, league_id) VALUES ($1, $2)', [ids.admin, ids.league]);
});

describe('Postponing a match', () => {
  it('validates the request and the caller', async () => {
    expect((await postpone(ids.postponed, {})).status).toBe(400);
    expect((await postpone(ids.postponed, { matchDate: '2026-02-30' })).status).toBe(400);
    expect((await postpone(ids.postponed, { matchDate: '2026-03-16' }, ids.regular)).status).toBe(403);

    const unknown = await request(app).put(`/api/matches/${randomUUID()}/postpone`)
      .set('X-User-Role', 'superadmin').send({ matchDate: '2026-03-16' });
    expect(unknown.status).toBe(404);
  });

  it('sets it to postponed with its new date', async () => {
    const res = await postpone(ids.postponed, { matchDate: '2026-03-16' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: ids.postponed, status: 'postponed', matchDate: '2026-03-16' });
  });

  it('postponing it again moves the date', async () => {
    const res = await postpone(ids.postponed, { matchDate: '2026-03-23' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'postponed', matchDate: '2026-03-23' });
  });

  it('doesn\'t hold its session open: the session completes with the other match', async () => {
    expect((await submit(1, 0, 200)).status).toBe(201);
    expect((await submit(1, 1, 150)).status).toBe(201);

    expect((await getMatch(ids.played)).status).toBe('completed');
    expect(await sessionStatus(1)).toBe('completed');
  });

  it('standings leave it out until it is played', async () => {
    expect(await matchesPlayed(0)).toBe(1);
    expect(await matchesPlayed(2)).toBe(0);
    expect(await matchesPlayed(3)).toBe(0);
  });

  it('is played on its new date: in_progress on the first score, completed on the last', async () => {
    expect((await submit(1, 2, 180)).status).toBe(201);
    expect((await getMatch(ids.postponed)).status).toBe('in_progress');

    expect((await submit(1, 3, 170)).status).toBe(201);
    expect(await getMatch(ids.postponed)).toMatchObject({ status: 'completed', winnerTeamId: ids.teams[2] });
    expect(await matchesPlayed(2)).toBe(1);
    expect(await matchesPlayed(3)).toBe(1);
    expect(await sessionStatus(1)).toBe('completed');
  });

  it('a completed or cancelled match can\'t be postponed', async () => {
    const completed = await postpone(ids.played, { matchDate: '2026-03-30' });
    expect(completed.status).toBe(409);
    expect(completed.body.code).toBe('MATCH_COMPLETED');

    await session(3, '2026-03-30');
    const cancelled = await match(3, 0, 2);
    await request(app).put(`/api/matches/${cancelled}/status`).send({ status: 'cancelled' });
    const res = await postpone(cancelled, { matchDate: '2026-04-06' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('MATCH_CANCELLED');
  });
});

describe('Rescheduling a session', () => {
  let scheduled, moved;
  beforeAll(async () => {
    await session(2, '2026-03-09');
    scheduled = await match(2, 0, 3);
    moved = await match(2, 1, 2);
  });

  it('a session whose only open match is postponed doesn\'t complete', async () => {
    await postpone(moved, { matchDate: '2026-04-20' });
    expect(await sessionStatus(2)).toBe('scheduled');
  });

  it('moving its date moves its scheduled matches; a postponed one keeps its own date', async () => {
    const res = await request(app).put(`/api/sessions/${ids.sessions[2]}`).send({ sessionDate: '2026-03-12' });
    expect(res.status).toBe(200);

    expect((await getMatch(scheduled)).matchDate).toBe('2026-03-12');
    expect((await getMatch(moved)).matchDate).toBe('2026-04-20');
  });
});
