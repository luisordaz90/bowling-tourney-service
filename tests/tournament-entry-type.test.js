// tests/tournament-entry-type.test.js
// KAN-76 (part 1): a tournament takes teams or individual entrants, never both.
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
let leagueId;

beforeAll(async () => {
  leagueId = (await request(app).post('/api/leagues').send({ name: unique('Entry League'), defaultConfig: { registration: { maxTeams: 16 } } })).body.id;
});

const create = (body = {}) => request(app).post('/api/tournaments').send({
  name: unique('Entry Cup'), startDate: '2026-03-01', endDate: '2026-06-01', leagueId,
  config: { sessions: { total: 4, frequency: 'weekly' } }, ...body,
});

describe('Create', () => {
  it('defaults to a team tournament', async () => {
    const res = await create();
    expect(res.status).toBe(201);
    expect(res.body.entryType).toBe('team');
    expect(res.body.config.sessions.lineupSize).toBe(3);
  });

  it('a solo tournament gets one player per entry', async () => {
    const res = await create({ entryType: 'solo' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.entryType).toBe('solo');
    expect(res.body.config.sessions.lineupSize).toBe(1);
    expect(res.body.config.registration).toMatchObject({ rosterMin: 1, rosterMax: 1 });
  });

  it('a solo tournament can\'t field more than one player', async () => {
    const res = await create({ entryType: 'solo', config: { sessions: { total: 4, frequency: 'weekly', lineupSize: 3 } } });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_CONFIG');
    expect(res.body.details.errors.join()).toMatch(/solo tournaments need/);
  });

  it('rejects an unknown entry type', async () => {
    expect((await create({ entryType: 'mixed' })).status).toBe(400);
  });
});

describe('Update', () => {
  it('switching a draft to solo sets the limits to 1', async () => {
    const { id } = (await create()).body;
    const res = await request(app).put(`/api/tournaments/${id}`).send({ entryType: 'solo' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.entryType).toBe('solo');
    expect(res.body.config.registration).toMatchObject({ rosterMin: 1, rosterMax: 1 });
  });

  it('not once teams are registered', async () => {
    const { id } = (await create()).body;
    const team = await request(app).post('/api/teams').send({ name: unique('Entry Team'), captainName: 'C', captainEmail: `${randomUUID()}@e.test` });
    await request(app).post('/api/registrations/teams').send({ tournamentId: id, teamId: team.body.id });
    const res = await request(app).put(`/api/tournaments/${id}`).send({ entryType: 'solo' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TOURNAMENT_HAS_REGISTRATIONS');
  });

  it('not once the tournament is past draft', async () => {
    const { id } = (await create()).body;
    await query("UPDATE tournaments SET status = 'cancelled' WHERE id = $1", [id]);
    const res = await request(app).put(`/api/tournaments/${id}`).send({ entryType: 'solo' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TOURNAMENT_NOT_DRAFT');
  });

  it('resending the current entry type is not a change', async () => {
    const { id } = (await create()).body;
    await query("UPDATE tournaments SET status = 'cancelled' WHERE id = $1", [id]);
    expect((await request(app).put(`/api/tournaments/${id}`).send({ entryType: 'team' })).status).toBe(200);
  });

  it('a solo tournament\'s limits stay at 1', async () => {
    const { id } = (await create({ entryType: 'solo' })).body;
    const res = await request(app).put(`/api/tournaments/${id}`).send({ config: { registration: { rosterMax: 2 } } });
    expect(res.status).toBe(400);
  });
});

describe('Database', () => {
  it('rejects a solo tournament with a larger roster', async () => {
    const { id } = (await create({ entryType: 'solo' })).body;
    await expect(query(
      "UPDATE tournaments SET config = jsonb_set(config, '{registration,roster_max}', '2') WHERE id = $1", [id]
    )).rejects.toThrow(/chk_solo_one_player/);
  });
});
