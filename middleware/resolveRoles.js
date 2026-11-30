// middleware/resolveRoles.js
// Resolves the user's role and league admin scopes.
// With a verified JWT: role from the token's roles claim only.
// With JWT auth off (tests, SKIP_AUTH=true): role from the X-User-Role header.

const { query } = require('../config/database');
const { trustTestHeaders, roleFromClaims, currentPlayerId } = require('../utils/authMode');

const KNOWN_ROLES = ['superadmin', 'league_admin', 'player'];

function resolveRole(req) {
  if (req.auth) return roleFromClaims(req.auth.payload);
  if (!trustTestHeaders(req)) return 'player';

  // Tests without an explicit role header default to superadmin for backward compat.
  const fallback = process.env.NODE_ENV === 'test' ? 'superadmin' : 'player';
  const role = req.headers['x-user-role'] ?? fallback;
  return KNOWN_ROLES.includes(role) ? role : 'player';
}

async function resolveRoles(req, res, next) {
  try {
    const role = resolveRole(req);
    const playerId = currentPlayerId(req);

    if (!req.player) {
      req.player = {};
    }
    req.player.id = req.player.id ?? playerId;
    req.player.role = role;
    req.player.adminOfLeagues = [];

    if (role === 'league_admin' && playerId) {
      const result = await query(
        'SELECT league_id FROM league_admins WHERE player_id = $1',
        [playerId]
      );
      req.player.adminOfLeagues = result.rows.map(r => r.league_id);
    }

    next();
  } catch (error) {
    next(error);
  }
}

module.exports = resolveRoles;
