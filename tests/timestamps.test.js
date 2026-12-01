// tests/timestamps.test.js
// KAN-81: calendar dates round-trip as 'YYYY-MM-DD' and instants are real UTC
// instants, whatever the process time zone (run the suite with TZ=... to check).
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');
const { toDateOnly, addDays } = require('../utils/dates');

afterAll(async () => {
  await closePool();
});

const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
let leagueId;

beforeAll(async () => {
  leagueId = (await request(app).post('/api/leagues').send({ name: unique('TS League') })).body.id;
});

async function createTournament(extra = {}) {
  return request(app).post('/api/tournaments').send({
    name: unique('TS Cup'), startDate: '2026-03-01', endDate: '2026-06-01', maxTeams: 4,
    totalSessions: 3, sessionType: 'weekly', leagueId, ...extra,
  });
}

describe('Calendar dates', () => {
  it('a tournament keeps the dates it was given', async () => {
    const created = await createTournament();
    expect(created.status).toBe(201);
    expect(created.body.startDate).toBe('2026-03-01');
    expect(created.body.endDate).toBe('2026-06-01');

    const fetched = await request(app).get(`/api/tournaments/${created.body.id}`);
    expect(fetched.body.startDate).toBe('2026-03-01');

    const stored = await query('SELECT start_date::text AS d FROM tournaments WHERE id = $1', [created.body.id]);
    expect(stored.rows[0].d).toBe('2026-03-01');
  });

  it('accepts the date part of an ISO date-time', async () => {
    const created = await createTournament({ startDate: '2026-03-01T00:00:00.000Z' });
    expect(created.body.startDate).toBe('2026-03-01');
  });

  it('rejects an impossible date', async () => {
    const res = await createTournament({ startDate: '2026-02-30' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('a session keeps its date', async () => {
    const tournamentId = (await createTournament()).body.id;
    const res = await request(app).post('/api/sessions')
      .send({ tournamentId, sessionNumber: 1, sessionDate: '2026-04-14' });
    expect(res.status).toBe(201);
    expect(res.body.sessionDate).toBe('2026-04-14');
  });

  it('generated sessions start on the tournament start date, one week apart', async () => {
    const tournamentId = (await createTournament()).body.id;
    for (const name of ['TS Home', 'TS Away', 'TS Third']) {
      const team = await request(app).post('/api/teams')
        .send({ name: unique(name), captainName: 'Cap', captainEmail: `${randomUUID()}@ts.test` });
      await request(app).post('/api/registrations/teams').send({ tournamentId, teamId: team.body.id });
    }
    expect((await request(app).post('/api/schedule/generate').send({ tournamentId })).status).toBe(201);

    const sessions = await query(
      'SELECT session_date::text AS d FROM tournament_sessions WHERE tournament_id = $1 ORDER BY session_number',
      [tournamentId]
    );
    expect(sessions.rows.map(r => r.d)).toEqual(['2026-03-01', '2026-03-08', '2026-03-15']);
  });
});

describe('Instants', () => {
  it('createdAt is the real creation time, in UTC', async () => {
    const before = Date.now();
    const created = await createTournament();
    const createdAt = created.body.createdAt;
    expect(createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
    expect(Math.abs(new Date(createdAt).getTime() - before)).toBeLessThan(60 * 1000);
  });
});

describe('Schema', () => {
  it('no column is timestamp without time zone', async () => {
    const result = await query(`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type = 'timestamp without time zone'`);
    expect(result.rows).toEqual([]);
  });

  it('calendar columns are dates', async () => {
    const result = await query(`
      SELECT table_name || '.' || column_name AS col FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type = 'date' ORDER BY 1`);
    expect(result.rows.map(r => r.col)).toEqual(
      ['matches.match_date', 'tournament_sessions.session_date', 'tournaments.end_date', 'tournaments.start_date']
    );
  });
});

describe('utils/dates', () => {
  it('toDateOnly', () => {
    expect(toDateOnly('2026-03-01', 'd')).toBe('2026-03-01');
    expect(toDateOnly('2026-03-01T23:59:59-06:00', 'd')).toBe('2026-03-01');
    expect(toDateOnly(null, 'd')).toBeNull();
    expect(() => toDateOnly('2026-13-01', 'd')).toThrow(/YYYY-MM-DD/);
    expect(() => toDateOnly('nope', 'd')).toThrow(/YYYY-MM-DD/);
  });

  it('addDays crosses months and leap days', () => {
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-01-31', 7)).toBe('2026-02-07');
  });
});
