// utils/authMode.js
// Decides when the X-User-Role / X-Player-Id test headers may be trusted.
//
// Headers are a stand-in for the JWT when JWT auth is switched off (tests, or
// SKIP_AUTH=true locally). They are never read for a request that carries a
// verified token (req.auth), so a logged-in user can't override their identity
// or role, whatever the environment.

const ROLE_CLAIM = 'https://bowling-tournament-api.com/roles';
const ROLES_BY_PRECEDENCE = ['superadmin', 'league_admin', 'player'];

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

// Highest-privilege known role from the token; no or unknown roles → player.
function roleFromClaims(payload) {
  const claimed = payload?.[ROLE_CLAIM];
  const roles = Array.isArray(claimed) ? claimed : [];
  return ROLES_BY_PRECEDENCE.find(role => roles.includes(role)) ?? 'player';
}

function currentPlayerId(req) {
  if (req.player?.id) return req.player.id;
  return trustTestHeaders(req) ? req.headers['x-player-id'] ?? null : null;
}

module.exports = {
  skipAuthEnabled, authDisabled, assertSafeAuthConfig, trustTestHeaders, roleFromClaims, currentPlayerId,
};
