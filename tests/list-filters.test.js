// tests/list-filters.test.js
// KAN-20: filters on the tournaments, teams and players lists.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const tag = randomUUID().slice(0, 8);
const unique = prefix => `${prefix} ${tag} ${randomUUID().slice(0, 4)}`;
const as = playerId => ({ 'X-User-Role': 'player', 'X-Player-Id': playerId });
const ids = {};
const idsOf = res => res.body.map(item => item.id);

async function player(name) {
  return (await request(app).post('/api/players').send({ name: `${name} ${tag}`, email: `${randomUUID()}@filters.test` })).body.id;
}
async function team(name) {
  return (await request(app).post('/api/teams')
    .send({ name: unique(name), captainName: 'Cap', captainEmail: `${randomUUID()}@filters.test` })).body.id;
}
async function tournament(leagueId, { season, year }) {
  return (await request(app).post('/api/tournaments').send({
    name: unique('Filter Cup'), startDate: `${year}-03-01`, endDate: `${year}-06-01`, leagueId, season, year,
    scheduleType: 'open', rankingMethod: 'pins',
    config: { sessions: { total: 1, frequency: 'weekly' }, registration: { maxTeams: 8 } },
  })).body.id;
}
async function enter(tournamentId, teamId, playerId) {
  await request(app).post('/api/registrations/teams').send({ tournamentId, teamId });
  await request(app).post('/api/registrations/players').send({ tournamentId, teamId, playerId, role: 'captain' });
}

beforeAll(async () => {
  ids.leagueA = (await request(app).post('/api/leagues').send({ name: unique('Filter A') })).body.id;
  ids.leagueB = (await request(app).post('/api/leagues').send({ name: unique('Filter B') })).body.id;
  ids.spring = await tournament(ids.leagueA, { season: 'spring', year: 2025 });
  ids.autumn = await tournament(ids.leagueA, { season: 'autumn', year: 2026 });
  ids.other = await tournament(ids.leagueB, { season: 'spring', year: 2026 });
  await query("UPDATE tournaments SET status = 'active' WHERE id = $1", [ids.autumn]);

  ids.alice = await player('Alice Filter');
  ids.bob = await player('Bob Filter');
  ids.carol = await player('Carol Filter');
  ids.strikers = await team('Strikers');
  ids.spares = await team('Spares');
  ids.idle = await team('Idle');
  await enter(ids.spring, ids.strikers, ids.alice);
  await enter(ids.other, ids.spares, ids.bob);
  await request(app).put(`/api/teams/${ids.idle}`).send({ status: 'inactive' });

  ids.admin = await player('Admin Filter');
  await query('INSERT INTO league_admins (player_id, league_id) VALUES ($1, $2)', [ids.admin, ids.leagueA]);
});

describe('GET /api/tournaments filters', () => {
  it('leagueId takes several values', async () => {
    const both = await request(app).get(`/api/tournaments?leagueId=${ids.leagueA}&leagueId=${ids.leagueB}`);
    expect(idsOf(both).sort()).toEqual([ids.spring, ids.autumn, ids.other].sort());
    const comma = await request(app).get(`/api/tournaments?leagueId=${ids.leagueA},${ids.leagueB}`);
    expect(idsOf(comma).sort()).toEqual([ids.spring, ids.autumn, ids.other].sort());
  });

  it('filters by status, year and season', async () => {
    const league = `leagueId=${ids.leagueA},${ids.leagueB}`;
    expect(idsOf(await request(app).get(`/api/tournaments?${league}&status=active`))).toEqual([ids.autumn]);
    expect(idsOf(await request(app).get(`/api/tournaments?${league}&status=draft,active`)).sort())
      .toEqual([ids.spring, ids.autumn, ids.other].sort());
    expect(idsOf(await request(app).get(`/api/tournaments?${league}&year=2026`)).sort()).toEqual([ids.autumn, ids.other].sort());
    expect(idsOf(await request(app).get(`/api/tournaments?${league}&season=spring&year=2025`))).toEqual([ids.spring]);
  });

  it('rejects an unknown status or a non-integer year', async () => {
    expect((await request(app).get('/api/tournaments?status=finished')).status).toBe(400);
    expect((await request(app).get('/api/tournaments?year=soon')).status).toBe(400);
  });
});

describe('GET /api/teams filters', () => {
  it('filters by tournament, league, status and name', async () => {
    expect(idsOf(await request(app).get(`/api/teams?tournamentId=${ids.spring}`))).toEqual([ids.strikers]);
    expect(idsOf(await request(app).get(`/api/teams?leagueId=${ids.leagueB}`))).toEqual([ids.spares]);
    expect(idsOf(await request(app).get(`/api/teams?status=inactive&q=${tag}`))).toEqual([ids.idle]);
    expect(idsOf(await request(app).get(`/api/teams?q=strikers ${tag}`))).toEqual([ids.strikers]);
  });

  it('a withdrawn registration doesn\'t count', async () => {
    await request(app).delete(`/api/registrations/teams/${ids.spares}?tournamentId=${ids.other}`);
    expect(idsOf(await request(app).get(`/api/teams?leagueId=${ids.leagueB}`))).toEqual([]);
  });

  it('scope: managed → registered in my leagues; playing → my rosters', async () => {
    expect(idsOf(await request(app).get(`/api/teams?scope=managed&q=${tag}`).set(as(ids.admin)))).toEqual([ids.strikers]);
    expect(idsOf(await request(app).get('/api/teams?scope=playing').set(as(ids.alice)))).toEqual([ids.strikers]);
    expect((await request(app).get('/api/teams?scope=managed').set(as(ids.carol))).body).toEqual([]);
  });

  it('takes % and _ in q literally, and rejects an unknown status', async () => {
    expect((await request(app).get(`/api/teams?q=${encodeURIComponent('%')}${tag}`)).body).toEqual([]);
    expect((await request(app).get('/api/teams?status=retired')).status).toBe(400);
  });
});

describe('GET /api/players filters', () => {
  it('filters by tournament, team and name', async () => {
    expect(idsOf(await request(app).get(`/api/players?tournamentId=${ids.spring}`))).toEqual([ids.alice]);
    expect(idsOf(await request(app).get(`/api/players?teamId=${ids.strikers}`))).toEqual([ids.alice]);
    expect(idsOf(await request(app).get(`/api/players?tournamentId=${ids.spring}&teamId=${ids.spares}`))).toEqual([]);
    expect(idsOf(await request(app).get(`/api/players?q=carol filter ${tag}`))).toEqual([ids.carol]);
  });

  it('filters by status', async () => {
    const invited = await request(app).get(`/api/players?status=invited&q=${tag}`);
    expect(idsOf(invited)).toEqual(expect.arrayContaining([ids.alice, ids.bob, ids.carol]));
    expect((await request(app).get(`/api/players?status=active&q=${tag}`)).body).toEqual([]);
  });

  it('rejects a repeated q', async () => {
    expect((await request(app).get('/api/players?q=a&q=b')).status).toBe(400);
  });
});
