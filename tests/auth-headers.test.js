// tests/auth-headers.test.js
// Regression for KAN-69: with a verified JWT, the X-User-Role / X-Player-Id test
// headers must be ignored. Mounts the production middleware chain with a stub in
// place of jwtCheck (which would set req.auth after verifying the token).
const express = require('express');
const request = require('supertest');
const { randomUUID } = require('crypto');
const requirePlayer = require('../middleware/requirePlayer');
const resolveRoles = require('../middleware/resolveRoles');
const leagueRoutes = require('../routes/leagues');
const meRoutes = require('../routes/me');
const { closePool } = require('../config/database');
const { skipAuthEnabled, authDisabled, assertSafeAuthConfig, roleFromClaims } = require('../utils/authMode');

afterAll(async () => {
  await closePool();
});

const NS = 'https://bowling-tournament-api.com';

// Production chain: jwtCheck (stubbed) → requirePlayer → resolveRoles → routes.
function productionApp(claims) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.auth = { payload: claims };
    next();
  });
  app.use('/api', requirePlayer);
  app.use('/api', resolveRoles);
  app.use('/api/leagues', leagueRoutes);
  app.use('/api/me', meRoutes);
  return app;
}

function tokenFor(playerId, roles) {
  const claims = {
    [`${NS}/player_id`]: playerId,
    [`${NS}/player_name`]: `Player ${playerId.slice(0, 8)}`,
    [`${NS}/player_email`]: `${playerId}@auth-headers.test`,
  };
  if (roles !== undefined) claims[`${NS}/roles`] = roles;
  return claims;
}

const createLeague = (app, headers = {}) =>
  request(app).post('/api/leagues').set(headers).send({ name: `League ${randomUUID().slice(0, 8)}` });

describe('Verified JWT: role comes from the token only', () => {
  it('ignores X-User-Role when the token has no roles', async () => {
    const app = productionApp(tokenFor(randomUUID(), []));
    const res = await createLeague(app, { 'X-User-Role': 'superadmin' });
    expect(res.status).toBe(403);
  });

  it('ignores X-User-Role when the roles claim is missing', async () => {
    const app = productionApp(tokenFor(randomUUID()));
    const res = await createLeague(app, { 'X-User-Role': 'superadmin' });
    expect(res.status).toBe(403);
  });

  it('grants the role the token carries', async () => {
    const app = productionApp(tokenFor(randomUUID(), ['superadmin']));
    const res = await createLeague(app);
    expect(res.status).toBe(201);
  });

  it('uses the highest-privilege role when the token has several', async () => {
    const app = productionApp(tokenFor(randomUUID(), ['player', 'superadmin']));
    const res = await createLeague(app);
    expect(res.status).toBe(201);
  });
});

describe('Verified JWT: identity comes from the token only', () => {
  it('ignores X-Player-Id on /api/me', async () => {
    const me = randomUUID();
    const someoneElse = randomUUID();
    // Make sure the other player exists, so a leak would return their record.
    await request(productionApp(tokenFor(someoneElse, []))).get('/api/me/dashboard');

    const res = await request(productionApp(tokenFor(me, [])))
      .get('/api/me/dashboard')
      .set('X-Player-Id', someoneElse);

    expect(res.status).toBe(200);
    expect(res.body.player.id).toBe(me);
  });
});

describe('authMode', () => {
  it('only treats SKIP_AUTH=true as enabled', () => {
    expect(skipAuthEnabled({ SKIP_AUTH: 'true' })).toBe(true);
    expect(skipAuthEnabled({ SKIP_AUTH: 'false' })).toBe(false);
    expect(skipAuthEnabled({ SKIP_AUTH: '1' })).toBe(false);
    expect(skipAuthEnabled({})).toBe(false);
  });

  it('keeps JWT auth on outside tests unless SKIP_AUTH=true', () => {
    expect(authDisabled({ NODE_ENV: 'test' })).toBe(true);
    expect(authDisabled({ NODE_ENV: 'development', SKIP_AUTH: 'true' })).toBe(true);
    expect(authDisabled({ NODE_ENV: 'development', SKIP_AUTH: 'false' })).toBe(false);
    expect(authDisabled({ NODE_ENV: 'production' })).toBe(false);
  });

  it('refuses SKIP_AUTH=true in production', () => {
    expect(() => assertSafeAuthConfig({ NODE_ENV: 'production', SKIP_AUTH: 'true' })).toThrow();
    expect(() => assertSafeAuthConfig({ NODE_ENV: 'production' })).not.toThrow();
    expect(() => assertSafeAuthConfig({ NODE_ENV: 'development', SKIP_AUTH: 'true' })).not.toThrow();
  });

  it('maps token roles to a known role, defaulting to player', () => {
    expect(roleFromClaims({ [`${NS}/roles`]: [] })).toBe('player');
    expect(roleFromClaims({})).toBe('player');
    expect(roleFromClaims({ [`${NS}/roles`]: ['admin'] })).toBe('player');
    expect(roleFromClaims({ [`${NS}/roles`]: ['league_admin'] })).toBe('league_admin');
  });
});
