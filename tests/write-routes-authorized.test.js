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

const KNOWN_GAPS = {};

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
