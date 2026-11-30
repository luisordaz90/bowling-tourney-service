// tests/team-context.test.js
// KAN-70: requireTeamContext scopes team membership to the tournament.
// Uses the production middleware order with a stub in place of jwtCheck.
const express = require('express');
const request = require('supertest');
const { randomUUID } = require('crypto');
const app = require('../server');
const { query, closePool } = require('../config/database');
const requirePlayer = require('../middleware/requirePlayer');
const loadAccessContext = require('../middleware/loadAccessContext');
const requireTeamContext = require('../middleware/requireTeamContext');
const { errorHandler } = require('../middleware/errorHandler');

afterAll(async () => {
  await closePool();
});

const NS = 'https://bowling-tournament-api.com';
const unique = prefix => `${prefix} ${randomUUID().slice(0, 8)}`;
const ids = {};

function chain(playerId) {
  const probe = express();
  probe.use(express.json());
  probe.use((req, res, next) => {
    req.auth = {
      payload: {
        [`${NS}/player_id`]: playerId,
        [`${NS}/player_name`]: 'Ctx Player',
        [`${NS}/player_email`]: `${playerId}@ctx.test`,
        [`${NS}/roles`]: [],
      },
    };
    next();
  });
  probe.use('/api', requirePlayer);
  probe.use('/api', loadAccessContext);
  probe.use('/api', requireTeamContext);
  probe.all('/api/probe', (req, res) => res.json({ teamPlayerRole: req.teamPlayerRole ?? null }));
  probe.use(errorHandler);
  return probe;
}

const write = (playerId, body) => request(chain(playerId)).post('/api/probe').send(body);

async function tournament(leagueId) {
  return (await request(app).post('/api/tournaments').send({
    name: unique('Ctx Cup'), startDate: '2026-03-01', endDate: '2026-06-01',
    maxTeams: 4, totalSessions: 3, sessionType: 'weekly', leagueId,
  })).body.id;
}
async function player(name) {
  return (await request(app).post('/api/players').send({ name, email: `${randomUUID()}@ctx.test` })).body.id;
}
const roster = (tournamentId, playerId, role) =>
  request(app).post('/api/registrations/players').send({ tournamentId, teamId: ids.team, playerId, role });

beforeAll(async () => {
  ids.league = (await request(app).post('/api/leagues').send({ name: unique('Ctx League') })).body.id;
  ids.otherLeague = (await request(app).post('/api/leagues').send({ name: unique('Ctx Other') })).body.id;
  ids.x = await tournament(ids.league);
  ids.y = await tournament(ids.league);
  ids.team = (await request(app).post('/api/teams').send({
    name: unique('Ctx Team'), captainName: 'Cap', captainEmail: `${randomUUID()}@ctx.test`,
  })).body.id;
  for (const t of [ids.x, ids.y]) {
    await request(app).post('/api/registrations/teams').send({ tournamentId: t, teamId: ids.team });
  }

  ids.captainOfX = await player('Captain of X only');
  await roster(ids.x, ids.captainOfX, 'captain');

  ids.captainXRegularY = await player('Captain in X, regular in Y');
  await roster(ids.x, ids.captainXRegularY, 'captain');
  await roster(ids.y, ids.captainXRegularY, 'regular');

  ids.removed = await player('Removed from X');
  await roster(ids.x, ids.removed, 'substitute');
  await request(app).delete(`/api/registrations/players/${ids.removed}?tournamentId=${ids.x}&teamId=${ids.team}`);

  ids.adminHere = await player('Admin of this league');
  ids.adminElsewhere = await player('Admin of another league');
  await query('INSERT INTO league_admins (player_id, league_id) VALUES ($1, $2), ($3, $4)',
    [ids.adminHere, ids.league, ids.adminElsewhere, ids.otherLeague]);

  ids.outsider = await player('Outsider');
});

describe('Membership is scoped to the tournament', () => {
  it('captain of the team in X acts as captain in X', async () => {
    const res = await write(ids.captainOfX, { teamId: ids.team, tournamentId: ids.x });
    expect(res.status).toBe(200);
    expect(res.body.teamPlayerRole).toBe('captain');
  });

  it('captain in X is not a member in Y', async () => {
    const res = await write(ids.captainOfX, { teamId: ids.team, tournamentId: ids.y });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('NOT_TEAM_MEMBER');
  });

  it('captain in X and regular in Y gets the Y role in Y', async () => {
    const res = await write(ids.captainXRegularY, { teamId: ids.team, tournamentId: ids.y });
    expect(res.status).toBe(200);
    expect(res.body.teamPlayerRole).toBe('regular');
  });

  it('a removed player is no longer a member', async () => {
    const res = await write(ids.removed, { teamId: ids.team, tournamentId: ids.x });
    expect(res.status).toBe(403);
  });
});

describe('Admins', () => {
  it('admin of the tournament\'s league passes without a roster row', async () => {
    const res = await write(ids.adminHere, { teamId: ids.team, tournamentId: ids.x });
    expect(res.status).toBe(200);
    expect(res.body.teamPlayerRole).toBeNull();
  });

  it('admin of another league does not', async () => {
    const res = await write(ids.adminElsewhere, { teamId: ids.team, tournamentId: ids.x });
    expect(res.status).toBe(403);
  });
});

describe('Other requests', () => {
  it('reads pass through, even for non-members', async () => {
    const res = await request(chain(ids.outsider)).get('/api/probe').query({ tournamentId: ids.x });
    expect(res.status).toBe(200);
  });

  it('without a tournament, an active member passes with no roster role', async () => {
    const res = await write(ids.captainOfX, { teamId: ids.team });
    expect(res.status).toBe(200);
    expect(res.body.teamPlayerRole).toBeNull();
  });

  it('without a tournament, a non-member is rejected', async () => {
    const res = await write(ids.outsider, { teamId: ids.team });
    expect(res.status).toBe(403);
  });

  it('a malformed team ID is rejected', async () => {
    const res = await write(ids.captainOfX, { teamId: 'nope', tournamentId: ids.x });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_INPUT');
  });
});
