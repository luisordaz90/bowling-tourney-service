// tests/contract-responses.test.js
// Contract check: live responses match the schemas in bowling_api_oas.yaml.
// Builds one paired tournament through the API (league, two teams of three,
// schedule, one completed match), validating every write response on the way,
// then calls every documented GET with real IDs and validates the 200 body.
const request = require('supertest');
const app = require('../server');
const { closePool } = require('../config/database');
const { loadSpec, specOperations, validate, responseSchema } = require('./contract/oas');

afterAll(async () => {
  await closePool();
});

const spec = loadSpec();
const operations = specOperations(spec);
const ids = {};
const writeMismatches = [];

// Sends a request, checks the status is documented for that operation and the
// body matches its schema, and returns the response.
async function call(method, oasPath, url, body) {
  const operation = operations[`${method.toUpperCase()} ${oasPath}`];
  if (!operation) throw new Error(`Not in spec: ${method.toUpperCase()} ${oasPath}`);
  let req = request(app)[method](url).set('X-Player-Id', ids.player || '');
  if (body) req = req.send(body);
  const res = await req;
  writeMismatches.push(...mismatches(operation, res).map(e => `${method.toUpperCase()} ${oasPath}: ${e}`));
  return res;
}

function mismatches(operation, res) {
  const schema = responseSchema(spec, operation.op, res.status);
  if (schema === undefined) return [`status ${res.status} not documented (body: ${JSON.stringify(res.body)})`];
  if (schema === null) {
    const empty = res.text === '' || res.text === undefined;
    return empty ? [] : [`status ${res.status} documents no body but got ${res.text.slice(0, 80)}`];
  }
  return validate(spec, schema, res.body);
}

beforeAll(async () => {
  const league = await call('post', '/api/leagues', '/api/leagues', { name: 'Contract League' });
  ids.league = league.body.id;

  const tournament = await call('post', '/api/tournaments', '/api/tournaments', {
    name: 'Contract Cup', startDate: '2026-03-01', endDate: '2026-06-01', maxTeams: 4,
    totalSessions: 1, sessionType: 'weekly', leagueId: ids.league,
    scheduleType: 'paired', rankingMethod: 'points', lineupSize: 3,
  });
  ids.tournament = tournament.body.id;

  ids.teams = [];
  ids.players = [];
  for (const [t, team] of ['Home', 'Away'].entries()) {
    const created = await call('post', '/api/teams', '/api/teams', {
      name: `Contract ${team}`, captainName: `${team} Captain`, captainEmail: `${team.toLowerCase()}@contract.test`,
    });
    ids.teams.push(created.body.id);
    await call('post', '/api/registrations/teams', '/api/registrations/teams', {
      tournamentId: ids.tournament, teamId: created.body.id,
    });
    for (let p = 0; p < 3; p++) {
      const player = await call('post', '/api/players', '/api/players', {
        name: `${team} Player ${p}`, email: `${team.toLowerCase()}${p}@contract.test`,
      });
      ids.players.push({ id: player.body.id, teamId: created.body.id, teamIndex: t });
      await call('post', '/api/registrations/players', '/api/registrations/players', {
        tournamentId: ids.tournament, teamId: created.body.id, playerId: player.body.id,
        role: p === 0 ? 'captain' : 'regular',
      });
    }
  }
  ids.player = ids.players[0].id;
  ids.team = ids.teams[0];

  await call('post', '/api/schedule/generate', '/api/schedule/generate', { tournamentId: ids.tournament });

  const round = await request(app).get(`/api/matches?tournamentId=${ids.tournament}&sessionNumber=1`);
  const match = round.body.matches?.[0] ?? round.body[0];
  ids.match = match.id ?? match.matchId;

  // Distinct totals, home team ahead: avoids ties (KAN-15: team stats 500 after a tie).
  for (const player of ids.players) {
    const base = player.teamIndex === 0 ? 200 : 150;
    await call('post', '/api/scores', '/api/scores', {
      tournamentId: ids.tournament, sessionNumber: 1, playerId: player.id, teamId: player.teamId,
      scores: [base, base + 5, base + 10],
    });
  }
});

describe('Contract: write responses', () => {
  it('fixture writes return documented statuses and bodies matching the spec', () => {
    expect(writeMismatches).toEqual([]);
  });
});

// Value for each path/query parameter; `id` depends on the resource.
function paramValue(name, oasPath) {
  if (name === 'id') {
    if (oasPath.startsWith('/api/leagues')) return ids.league;
    if (oasPath.startsWith('/api/tournaments')) return ids.tournament;
    if (oasPath.startsWith('/api/players')) return ids.player;
  }
  return {
    leagueId: ids.league, tournamentId: ids.tournament, teamId: ids.team,
    playerId: ids.player, matchId: ids.match, sessionNumber: 1,
  }[name];
}

const getOperations = Object.values(operations).filter(o => o.method === 'get');

describe('Contract: read responses', () => {
  it.each(getOperations.map(o => [o.path, o]))('GET %s returns 200 matching the spec', async (oasPath, operation) => {
    let url = oasPath.replace(/\{([^}]+)\}/g, (_, name) => paramValue(name, oasPath));
    const query = operation.params
      .filter(p => p.in === 'query' && p.required)
      .map(p => `${p.name}=${paramValue(p.name, oasPath)}`);
    if (query.length) url += `?${query.join('&')}`;

    const res = await request(app).get(url).set('X-Player-Id', ids.player);

    expect(res.status, `GET ${url}: ${JSON.stringify(res.body)}`).toBe(200);
    expect(mismatches(operation, res)).toEqual([]);
  });
});
