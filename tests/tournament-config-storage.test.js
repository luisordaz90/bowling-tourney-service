// tests/tournament-config-storage.test.js
// KAN-77 (storage): settings live in tournaments.config and leagues.default_config;
// the old columns are generated from them for compatibility until KAN-78.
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
  leagueId = (await request(app).post('/api/leagues').send({ name: unique('Cfg League') })).body.id;
});

const createTournament = (extra = {}) => request(app).post('/api/tournaments').send({
  name: unique('Cfg Cup'), startDate: '2026-03-01', endDate: '2026-06-01', maxTeams: 6,
  totalSessions: 5, sessionType: 'weekly', leagueId, lineupSize: 4, ...extra,
});

describe('tournaments.config', () => {
  it('create stores every setting in config, grouped by area', async () => {
    const res = await createTournament();
    expect(res.status).toBe(201);
    expect(res.body.config.sessions).toEqual({ total: 5, frequency: 'weekly', gamesPerSession: 3, lineupSize: 4 });
    expect(res.body.config.registration).toEqual({ maxTeams: 6, rosterMin: 4, rosterMax: null });
    expect(res.body.config.handicap).toMatchObject({ baseScore: 220, percentage: 90, floor: 0, cap: null });
    expect(res.body.config.points).toMatchObject({ perGameWin: 1, perGameTie: 0.5 });
  });

  it('the deprecated fields are generated from config', async () => {
    const res = await createTournament();
    expect(res.body).toMatchObject({ maxTeams: 6, totalSessions: 5, sessionType: 'weekly', lineupSize: 4 });
    expect(res.body.scoringConfig).toEqual({
      gamesPerSession: 3, handicap: res.body.config.handicap, points: res.body.config.points,
    });
  });

  it('updating maxTeams, totalSessions or sessionType patches config', async () => {
    const { id } = (await createTournament()).body;
    const res = await request(app).put(`/api/tournaments/${id}`).send({ maxTeams: 10, totalSessions: 8, sessionType: 'biweekly' });
    expect(res.status).toBe(200);
    expect(res.body.config.registration.maxTeams).toBe(10);
    expect(res.body.config.sessions).toMatchObject({ total: 8, frequency: 'biweekly' });
    expect(res.body).toMatchObject({ maxTeams: 10, totalSessions: 8, sessionType: 'biweekly' });
  });

  it('generating a longer schedule raises config.sessions.total', async () => {
    const { id } = (await createTournament({ totalSessions: 1, lineupSize: 1 })).body;
    for (const name of ['Cfg A', 'Cfg B', 'Cfg C', 'Cfg D']) {
      const team = await request(app).post('/api/teams')
        .send({ name: unique(name), captainName: 'Cap', captainEmail: `${randomUUID()}@cfg.test` });
      await request(app).post('/api/registrations/teams').send({ tournamentId: id, teamId: team.body.id });
    }
    expect((await request(app).post('/api/schedule/generate').send({ tournamentId: id })).status).toBe(201);
    const after = await query("SELECT config #>> '{sessions,total}' AS total FROM tournaments WHERE id = $1", [id]);
    expect(after.rows[0]).toEqual({ total: '3' });
  });

  it('the database rejects a lineup larger than the roster minimum', async () => {
    const { id } = (await createTournament()).body;
    await expect(query(
      "UPDATE tournaments SET config = jsonb_set(config, '{sessions,lineup_size}', '9') WHERE id = $1", [id]
    )).rejects.toThrow(/chk_config_roster/);
  });

  it('the compatibility columns are gone; responses still carry the deprecated fields (KAN-78)', async () => {
    const columns = await query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public'
         AND (table_name, column_name) IN (('tournaments', 'max_teams'), ('tournaments', 'total_sessions'),
           ('tournaments', 'session_type'), ('tournaments', 'lineup_size'), ('tournaments', 'scoring_config'),
           ('leagues', 'max_teams_per_tournament'))`
    );
    expect(columns.rows).toEqual([]);

    // PL/pgSQL bodies aren't dependency-tracked: none may still name a dropped column
    // (JSON paths such as '{registration,max_teams}' are fine).
    const fns = await query(
      `SELECT p.proname, p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'`
    );
    const dropped = /(?<![{,\w])(max_teams|total_sessions|session_type|lineup_size|scoring_config|max_teams_per_tournament)\b/;
    expect(fns.rows.filter(f => dropped.test(f.prosrc)).map(f => f.proname)).toEqual([]);

    const { id } = (await createTournament({ maxTeams: 6, totalSessions: 4, sessionType: 'weekly', lineupSize: 2 })).body;
    const res = await request(app).get(`/api/tournaments/${id}`);
    expect(res.body).toMatchObject({ maxTeams: 6, totalSessions: 4, sessionType: 'weekly', lineupSize: 2 });
    expect(res.body.scoringConfig).toEqual({
      gamesPerSession: res.body.config.sessions.gamesPerSession,
      handicap: res.body.config.handicap,
      points: res.body.config.points,
    });
  });
});

describe('leagues.default_config', () => {
  it('maxTeamsPerTournament is stored as a default and generated back', async () => {
    const res = await request(app).post('/api/leagues').send({ name: unique('Cfg Defaults'), maxTeamsPerTournament: 12 });
    expect(res.status).toBe(201);
    expect(res.body.defaultConfig).toEqual({ registration: { maxTeams: 12 } });
    expect(res.body.maxTeamsPerTournament).toBe(12);

    const cleared = await request(app).put(`/api/leagues/${res.body.id}`).send({ maxTeamsPerTournament: null });
    expect(cleared.body.defaultConfig).toEqual({ registration: {} });
    expect(cleared.body.maxTeamsPerTournament).toBeNull();
  });

  it('a league without defaults has an empty default config', async () => {
    const res = await request(app).get(`/api/leagues/${leagueId}`);
    expect(res.body.defaultConfig).toEqual({});
    expect(res.body.maxTeamsPerTournament).toBeNull();
  });
});
