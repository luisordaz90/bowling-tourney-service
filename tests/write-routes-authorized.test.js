// tests/write-routes-authorized.test.js
// Fail-closed rule (KAN-72): every POST/PUT/PATCH/DELETE under /api must carry an
// authorize(...) guard. A new unguarded write route fails this test.
//
// Known gaps are listed with the ticket that adds the check; remove an entry in
// the PR that fixes it (a stale entry fails too). EXEMPT is for writes that change
// nothing, with the reason.
const app = require('../server');
const { closePool } = require('../config/database');
const { mountedRoutes } = require('./contract/oas');

afterAll(async () => {
  await closePool();
});

const KNOWN_GAPS = {
  // KAN-67: registration routes and player delete
  'POST /api/registrations/teams': 'KAN-67',
  'DELETE /api/registrations/teams/{teamId}': 'KAN-67',
  'POST /api/registrations/players': 'KAN-67',
  'DELETE /api/registrations/players/{playerId}': 'KAN-67',
  'DELETE /api/players/{id}': 'KAN-67',
  // KAN-13: team routes and legacy (deprecated) routes
  'POST /api/teams': 'KAN-13',
  'PUT /api/teams/{teamId}': 'KAN-13',
  'DELETE /api/teams/{teamId}': 'KAN-13',
  'POST /api/tournaments/{tournamentId}/matches': 'KAN-13',
  'POST /api/tournaments/{tournamentId}/teams': 'KAN-13',
  'DELETE /api/tournaments/{tournamentId}/teams/{teamId}': 'KAN-13',
  'POST /api/tournaments/{tournamentId}/teams/{teamId}/players': 'KAN-13',
  'DELETE /api/tournaments/{tournamentId}/teams/{teamId}/players/{playerId}': 'KAN-13',
  'POST /api/tournaments/{tournamentId}/sessions': 'KAN-13',
  'POST /api/tournaments/{tournamentId}/schedule/round-robin': 'KAN-13',
  'DELETE /api/tournaments/{tournamentId}/schedule': 'KAN-13',
  'PUT /api/tournaments/{tournamentId}/sessions/{sessionNumber}/scores/{playerId}': 'KAN-13',
  'DELETE /api/tournaments/{tournamentId}/sessions/{sessionNumber}/scores/{playerId}': 'KAN-13',
  'POST /api/matches/{matchId}/team-scores': 'KAN-13',
  'POST /api/matches/{matchId}/team-scores/calculate': 'KAN-13',
  'PUT /api/player-statistics/{playerId}/{tournamentId}': 'KAN-13',
  'PUT /api/team-statistics/{teamId}/{tournamentId}': 'KAN-13',
};

const EXEMPT = {
  'POST /api/leagues/validate-assignment': 'Read-only check: answers whether an assignment would be valid, writes nothing',
};

const unguarded = Object.entries(mountedRoutes(app))
  .filter(([key]) => /^(POST|PUT|PATCH|DELETE) \/api\//.test(key))
  .filter(([, route]) => !route.permission)
  .map(([key]) => key);

describe('Every write route has authorize()', () => {
  it('has no unguarded write routes outside the known gaps', () => {
    const unexpected = unguarded.filter(key => !KNOWN_GAPS[key] && !EXEMPT[key]);
    expect(unexpected).toEqual([]);
  });

  it('has no stale entries in KNOWN_GAPS', () => {
    const fixed = Object.keys(KNOWN_GAPS).filter(key => !unguarded.includes(key));
    expect(fixed).toEqual([]);
  });

  it('finds the guard on routes that have one', () => {
    const routes = mountedRoutes(app);
    expect(routes['POST /api/leagues'].permission).toBe('league:create');
    expect(routes['POST /api/scores'].permission).toBe('score:submit');
  });
});
