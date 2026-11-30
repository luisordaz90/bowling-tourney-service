// utils/authMode.js
// Decides when the X-User-Role / X-Player-Id test headers may be trusted.
//
// Headers are a stand-in for the JWT when JWT auth is switched off (tests, or
// SKIP_AUTH=true locally). They are never read for a request that carries a
// verified token (req.auth), so a logged-in user can't override their identity
// or role, whatever the environment.

const ROLE_CLAIM = 'https://bowling-tournament-api.com/roles';

function skipAuthEnabled(env = process.env) {
  return env.SKIP_AUTH === 'true';
}

// True when server.js doesn't mount jwtCheck/requirePlayer.
function authDisabled(env = process.env) {
  return env.NODE_ENV === 'test' || skipAuthEnabled(env);
}

// Fails fast on configurations that would expose the API without auth.
function assertSafeAuthConfig(env = process.env) {
  if (env.NODE_ENV === 'production' && skipAuthEnabled(env)) {
    throw new Error('SKIP_AUTH=true is not allowed when NODE_ENV=production');
  }
}

function trustTestHeaders(req, env = process.env) {
  return !req.auth && authDisabled(env);
}

// The token's roles claim is used only for superadmin (KAN-32 o). League admin
// status comes from league_admins rows; a league_admin claim grants nothing.
function superadminFromClaims(payload) {
  const claimed = payload?.[ROLE_CLAIM];
  return Array.isArray(claimed) && claimed.includes('superadmin');
}

// With a verified token: the claim. With JWT auth off: the X-User-Role header;
// tests without the header default to superadmin for backward compatibility.
function isSuperadmin(req, env = process.env) {
  if (req.auth) return superadminFromClaims(req.auth.payload);
  if (!trustTestHeaders(req, env)) return false;
  const header = req.headers['x-user-role'];
  return header === undefined ? env.NODE_ENV === 'test' : header === 'superadmin';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A malformed test header counts as no identity rather than failing every query.
function currentPlayerId(req) {
  if (req.player?.id) return req.player.id;
  if (!trustTestHeaders(req)) return null;
  const header = req.headers['x-player-id'];
  return header && UUID_RE.test(header) ? header : null;
}

module.exports = {
  skipAuthEnabled, authDisabled, assertSafeAuthConfig, trustTestHeaders, superadminFromClaims, isSuperadmin, currentPlayerId,
};
