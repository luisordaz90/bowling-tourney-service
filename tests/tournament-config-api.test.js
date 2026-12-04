// tests/tournament-config-api.test.js
// KAN-77 (API): config in camelCase, defaults from the league, one schema, and
// settings that only change while the tournament is a draft.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;

async function league(defaultConfig) {
  const res = await request(app).post('/api/leagues').send({ name: unique('Cfg API League'), defaultConfig });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id;
}

const create = (leagueId, body = {}) => request(app).post('/api/tournaments').send({
  name: unique('Cfg API Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId, ...body,
});

describe('Create with config', () => {
  it('system defaults ← league defaults ← request', async () => {
    const leagueId = await league({ registration: { maxTeams: 12 }, handicap: { baseScore: 210 } });
    const res = await create(leagueId, {
      config: { sessions: { total: 5, frequency: 'weekly' }, handicap: { percentage: 80 } },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.config).toEqual({
      sessions: { total: 5, frequency: 'weekly', gamesPerSession: 3, lineupSize: 3 },
      registration: { maxTeams: 12, rosterMin: 3, rosterMax: null },
      handicap: { baseScore: 210, percentage: 80, floor: 0, cap: null },
      points: { perGameWin: 1, perGameTie: 0.5, perSeriesWin: 1, perSeriesTie: 0.5, bonusCategories: [], perBonus: 1 },
    });
  });

  it('the request overrides the league default', async () => {
    const leagueId = await league({ registration: { maxTeams: 12 } });
    const res = await create(leagueId, { config: { sessions: { total: 5, frequency: 'weekly' }, registration: { maxTeams: 6 } } });
    expect(res.body.config.registration.maxTeams).toBe(6);
  });

  it('keeps handicap caps and minGames (they used to be dropped)', async () => {
    const leagueId = await league();
    const viaConfig = await create(leagueId, { config: {
      sessions: { total: 5, frequency: 'weekly' }, registration: { maxTeams: 8 },
      handicap: { caps: { oro: 15, plata: 30 }, minGames: 9 },
    } });
    expect(viaConfig.body.config.handicap).toMatchObject({ caps: { oro: 15, plata: 30 }, minGames: 9 });

    const viaLegacy = await create(leagueId, {
      maxTeams: 8, totalSessions: 5, sessionType: 'weekly',
      scoringConfig: { handicap: { caps: { bronce: 50 }, min_games: 6 } },
    });
    expect(viaLegacy.body.config.handicap).toMatchObject({ caps: { bronce: 50 }, minGames: 6 });
  });

  it('a later change to the league defaults does not alter existing tournaments', async () => {
    const leagueId = await league({ registration: { maxTeams: 12 } });
    const { id } = (await create(leagueId, { config: { sessions: { total: 5, frequency: 'weekly' } } })).body;
    await request(app).put(`/api/leagues/${leagueId}`).send({ defaultConfig: { registration: { maxTeams: 20 } } });
    expect((await request(app).get(`/api/tournaments/${id}`)).body.config.registration.maxTeams).toBe(12);
  });

  it.each([
    ['a required setting is missing', { sessions: { frequency: 'weekly' }, registration: { maxTeams: 8 } }, /sessions\.total is required/],
    ['an unknown setting', { sessions: { total: 5, frequency: 'weekly', laneCount: 4 }, registration: { maxTeams: 8 } }, /sessions\.laneCount is not a known setting/],
    ['a value out of range', { sessions: { total: 5, frequency: 'weekly', gamesPerSession: 0 }, registration: { maxTeams: 8 } }, /gamesPerSession must be between/],
    ['rosterMin below lineupSize', { sessions: { total: 5, frequency: 'weekly', lineupSize: 4 }, registration: { maxTeams: 8, rosterMin: 3 } }, /rosterMin must be at least config\.sessions\.lineupSize/],
    ['rosterMax below rosterMin', { sessions: { total: 5, frequency: 'weekly' }, registration: { maxTeams: 8, rosterMin: 4, rosterMax: 3 } }, /rosterMax must be at least/],
  ])('rejects %s with 400 INVALID_CONFIG', async (_, config, message) => {
    const res = await create(await league(), { config });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_CONFIG');
    expect(res.body.details.errors.join('\n')).toMatch(message);
  });
});

describe('Update config', () => {
  let leagueId;
  beforeAll(async () => { leagueId = await league({ registration: { maxTeams: 8 } }); });
  const draft = async (inLeague = leagueId) =>
    (await create(inLeague, { config: { sessions: { total: 5, frequency: 'weekly' } } })).body.id;
  // A league can have only one active tournament, so each activated one gets its own league.
  const active = async () => {
    const id = await draft(await league({ registration: { maxTeams: 8 } }));
    await query("UPDATE tournaments SET status = 'active' WHERE id = $1", [id]);
    return id;
  };

  it('merges a partial config while the tournament is a draft', async () => {
    const id = await draft();
    const res = await request(app).put(`/api/tournaments/${id}`).send({ config: { handicap: { baseScore: 200 } } });
    expect(res.status).toBe(200);
    expect(res.body.config.handicap).toMatchObject({ baseScore: 200, percentage: 90 });
    expect(res.body.config.sessions.total).toBe(5);
  });

  it('rejects a change once the tournament is active', async () => {
    const id = await active();
    const res = await request(app).put(`/api/tournaments/${id}`).send({ config: { registration: { maxTeams: 10 } } });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TOURNAMENT_NOT_DRAFT');
    const legacy = await request(app).put(`/api/tournaments/${id}`).send({ totalSessions: 9 });
    expect(legacy.status).toBe(409);
  });

  it('accepts unchanged settings on an active tournament (edit forms resend them)', async () => {
    const id = await active();
    const res = await request(app).put(`/api/tournaments/${id}`)
      .send({ name: 'Renamed', maxTeams: 8, totalSessions: 5, sessionType: 'weekly' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.name).toBe('Renamed');
  });

  it('validates the merged config', async () => {
    const id = await draft();
    const res = await request(app).put(`/api/tournaments/${id}`).send({ config: { registration: { rosterMin: 1 } } });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_CONFIG');
  });
});

describe('League defaultConfig', () => {
  it('is validated as a partial config', async () => {
    const res = await request(app).post('/api/leagues').send({ name: unique('Bad defaults'), defaultConfig: { sessions: { total: 'lots' } } });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_CONFIG');
  });

  it('is replaced on update', async () => {
    const leagueId = await league({ registration: { maxTeams: 8 }, handicap: { baseScore: 200 } });
    const res = await request(app).put(`/api/leagues/${leagueId}`).send({ defaultConfig: { points: { perBonus: 2 } } });
    expect(res.body.defaultConfig).toEqual({ points: { perBonus: 2 } });
  });
});
