// tests/tournament-players.test.js
// KAN-56 (part 1): per-edition player registration — tier (category) and handicap
// origin, kept in tournament_players, created on roster add and set by an admin.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;

async function league() {
  return (await request(app).post('/api/leagues').send({ name: unique('TP League') })).body.id;
}
async function tournament({ leagueId, entryType = 'team' } = {}) {
  const res = await request(app).post('/api/tournaments').send({
    name: unique('TP Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId: leagueId ?? await league(),
    entryType, scheduleType: entryType === 'solo' ? 'open' : 'paired', rankingMethod: entryType === 'solo' ? 'pins' : 'points',
    config: { sessions: { total: 3, frequency: 'weekly' }, registration: { maxTeams: 8 } },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id;
}
async function player(name = 'TP Bowler') {
  return (await request(app).post('/api/players').send({ name: unique(name), email: `${randomUUID()}@tp.test` })).body.id;
}
async function roster(tournamentId, playerId, role = 'regular') {
  const teamId = (await request(app).post('/api/teams')
    .send({ name: unique('TP Team'), captainName: 'Cap', captainEmail: `${randomUUID()}@tp.test` })).body.id;
  await request(app).post('/api/registrations/teams').send({ tournamentId, teamId });
  const res = await request(app).post('/api/registrations/players').send({ tournamentId, teamId, playerId, role });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return teamId;
}
const getRow = async (tournamentId, playerId) =>
  (await request(app).get(`/api/registrations/tournament-players?tournamentId=${tournamentId}&playerId=${playerId}`)).body[0];
const setTier = (body, headers = {}) =>
  request(app).put('/api/registrations/tournament-players').set(headers).send(body);

describe('Row lifecycle', () => {
  it('rostering a player creates a tournament_players row with null tier and origin', async () => {
    const t = await tournament();
    const p = await player();
    await roster(t, p);
    const rows = await query('SELECT category, handicap_origin, starting_handicap FROM tournament_players WHERE tournament_id = $1 AND player_id = $2', [t, p]);
    expect(rows.rows).toEqual([{ category: null, handicap_origin: null, starting_handicap: null }]);
  });

  it('a solo entrant gets a row too', async () => {
    const t = await tournament({ entryType: 'solo' });
    const p = await player();
    await request(app).post('/api/registrations/solo').send({ tournamentId: t, playerId: p });
    const rows = await query('SELECT 1 FROM tournament_players WHERE tournament_id = $1 AND player_id = $2', [t, p]);
    expect(rows.rows).toHaveLength(1);
  });

  it('re-rostering a removed player keeps the admin-set tier', async () => {
    const t = await tournament();
    const p = await player();
    const teamId = await roster(t, p);
    await setTier({ tournamentId: t, playerId: p, category: 'oro' });
    await request(app).delete(`/api/registrations/players/${p}`).query({ tournamentId: t, teamId });
    await request(app).post('/api/registrations/players').send({ tournamentId: t, teamId, playerId: p });
    expect((await getRow(t, p)).category).toBe('oro');
  });

  it('there is only ever one row per player per tournament', async () => {
    const t = await tournament();
    const p = await player();
    const teamId = await roster(t, p);
    await request(app).delete(`/api/registrations/players/${p}`).query({ tournamentId: t, teamId });
    await request(app).post('/api/registrations/players').send({ tournamentId: t, teamId, playerId: p });
    const rows = await query('SELECT COUNT(*)::int AS n FROM tournament_players WHERE tournament_id = $1 AND player_id = $2', [t, p]);
    expect(rows.rows[0].n).toBe(1);
  });
});

describe('PUT /api/registrations/tournament-players', () => {
  it('sets category, handicap origin and starting handicap', async () => {
    const t = await tournament();
    const p = await player();
    await roster(t, p);
    const res = await setTier({ tournamentId: t, playerId: p, category: 'plata', handicapOrigin: 'carried_over', startingHandicap: 12 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ tournamentId: t, playerId: p, category: 'plata', handicapOrigin: 'carried_over', startingHandicap: 12 });
    expect(await getRow(t, p)).toMatchObject({ category: 'plata', handicapOrigin: 'carried_over', startingHandicap: 12 });
  });

  it('replaces the editable fields: omitted ones reset to null', async () => {
    const t = await tournament();
    const p = await player();
    await roster(t, p);
    await setTier({ tournamentId: t, playerId: p, category: 'oro', handicapOrigin: 'new' });
    const res = await setTier({ tournamentId: t, playerId: p, category: 'bronce' });
    expect(res.body).toMatchObject({ category: 'bronce', handicapOrigin: null, startingHandicap: null });
  });

  it('upserts for a player who is not yet rostered', async () => {
    const t = await tournament();
    const p = await player();
    const res = await setTier({ tournamentId: t, playerId: p, category: 'women' });
    expect(res.status).toBe(200);
    expect(await getRow(t, p)).toMatchObject({ category: 'women' });
  });

  it('rejects an unknown category', async () => {
    const t = await tournament();
    const p = await player();
    await roster(t, p);
    const res = await setTier({ tournamentId: t, playerId: p, category: 'gold' });
    expect(res.status).toBe(400);
  });

  it('rejects an unknown handicap origin', async () => {
    const t = await tournament();
    const p = await player();
    await roster(t, p);
    const res = await setTier({ tournamentId: t, playerId: p, handicapOrigin: 'inherited' });
    expect(res.status).toBe(400);
  });

  it('rejects a starting handicap without carried_over', async () => {
    const t = await tournament();
    const p = await player();
    await roster(t, p);
    const res = await setTier({ tournamentId: t, playerId: p, handicapOrigin: 'new', startingHandicap: 10 });
    expect(res.status).toBe(400);
  });

  it('rejects a negative starting handicap', async () => {
    const t = await tournament();
    const p = await player();
    await roster(t, p);
    const res = await setTier({ tournamentId: t, playerId: p, handicapOrigin: 'carried_over', startingHandicap: -1 });
    expect(res.status).toBe(400);
  });

  it('rejects an unknown tournament or player', async () => {
    const t = await tournament();
    const p = await player();
    expect((await setTier({ tournamentId: randomUUID(), playerId: p })).status).toBe(400);
    expect((await setTier({ tournamentId: t, playerId: randomUUID() })).status).toBe(400);
  });

  it('requires league admin rights (a plain player, incl. a captain, can\'t)', async () => {
    const t = await tournament();
    const p = await player();
    await roster(t, p, 'captain');
    const res = await setTier({ tournamentId: t, playerId: p, category: 'oro' }, { 'X-User-Role': 'player', 'X-Player-Id': p });
    expect(res.status).toBe(403);
  });
});

describe('GET /api/registrations/tournament-players', () => {
  it('requires tournamentId', async () => {
    expect((await request(app).get('/api/registrations/tournament-players')).status).toBe(400);
  });

  it('lists every registered player with details, newest tier shown', async () => {
    const t = await tournament();
    const p1 = await player('Aaron');
    const p2 = await player('Zane');
    await roster(t, p1);
    await roster(t, p2);
    await setTier({ tournamentId: t, playerId: p1, category: 'oro' });
    const res = await request(app).get(`/api/registrations/tournament-players?tournamentId=${t}`);
    expect(res.status).toBe(200);
    const byPlayer = Object.fromEntries(res.body.map(r => [r.playerId, r]));
    expect(byPlayer[p1].category).toBe('oro');
    expect(byPlayer[p2].category).toBe(null);
    expect(byPlayer[p1].playerDetails).toHaveProperty('name');
  });

  it('filters by playerId', async () => {
    const t = await tournament();
    const p1 = await player();
    const p2 = await player();
    await roster(t, p1);
    await roster(t, p2);
    const res = await request(app).get(`/api/registrations/tournament-players?tournamentId=${t}&playerId=${p1}`);
    expect(res.body.map(r => r.playerId)).toEqual([p1]);
  });
});
