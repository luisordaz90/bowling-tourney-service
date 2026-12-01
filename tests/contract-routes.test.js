// tests/contract-routes.test.js
// Contract check: the routes the app mounts and bowling_api_oas.yaml must match
// one-to-one, including deprecation flags, and every $ref must resolve.
const express = require('express');
const app = require('../server');
const { closePool } = require('../config/database');
const { loadSpec, resolveRef, collectRefs, specOperations, mountedRoutes } = require('./contract/oas');

afterAll(async () => {
  await closePool();
});

const spec = loadSpec();
const mounted = mountedRoutes(app);
const documented = specOperations(spec);

describe('Contract: routes vs spec', () => {
  it('every mounted route is documented', () => {
    const undocumented = Object.keys(mounted).filter(key => !documented[key]);
    expect(undocumented).toEqual([]);
  });

  it('every documented operation is mounted', () => {
    const unimplemented = Object.keys(documented).filter(key => !mounted[key]);
    expect(unimplemented).toEqual([]);
  });

  it('deprecation flags match the deprecate() middleware', () => {
    const mismatched = Object.keys(mounted)
      .filter(key => documented[key] && documented[key].deprecated !== mounted[key].deprecated)
      .map(key => `${key}: spec deprecated=${documented[key].deprecated}, route deprecated=${mounted[key].deprecated}`);
    expect(mismatched).toEqual([]);
  });

  // Pieces added ahead of the ticket that uses them.
  const UNUSED_ON_PURPOSE = {
    'schemas/Pagination': 'KAN-26',
    'parameters/LimitParam': 'KAN-26',
    'parameters/CursorParam': 'KAN-26',
  };

  it('every component is referenced (no dead spec entries)', () => {
    const refs = new Set(collectRefs(spec));
    const unused = ['schemas', 'responses', 'parameters']
      .flatMap(section => Object.keys(spec.components[section] || {}).map(name => `${section}/${name}`))
      .filter(key => !refs.has(`#/components/${key}`) && !UNUSED_ON_PURPOSE[key]);
    expect(unused).toEqual([]);
  });

  it('every $ref resolves', () => {
    const unresolved = collectRefs(spec).filter(ref => {
      try { resolveRef(spec, ref); return false; } catch { return true; }
    });
    expect(unresolved).toEqual([]);
  });
});

// Guards against the checker silently passing because route discovery broke.
describe('Contract: route discovery', () => {
  const deprecate = () => (req, res, next) => { res.set('Deprecation', 'true'); next(); };

  it('finds routes on mounted routers, with params and deprecation', () => {
    const fake = express();
    const router = express.Router();
    router.get('/', (req, res) => res.end());
    router.put('/:teamId', deprecate(), (req, res) => res.end());
    fake.use('/api/things', router);
    fake.get('/api/health', (req, res) => res.end());

    expect(mountedRoutes(fake)).toEqual({
      'GET /api/things': { deprecated: false },
      'PUT /api/things/{teamId}': { deprecated: true },
      'GET /api/health': { deprecated: false },
    });
  });

  it('discovers the real app routes', () => {
    expect(Object.keys(mounted).length).toBeGreaterThan(50);
  });
});
