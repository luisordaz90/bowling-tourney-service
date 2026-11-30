// middleware/loadAccessContext.js
// Builds the caller's grants once per request (KAN-71):
//
//   req.access = { playerId, superadmin, adminOfLeagues, memberships }
//
// Auth0 says who the caller is; the database says what they can do. League
// admin status comes only from league_admins (KAN-32 o) and memberships from
// player_memberships, loaded for every caller regardless of role. Nothing is
// cached between requests, so roster and admin changes apply immediately.
// Written to req.access, never to the cached req.player.
//
// Runs after requirePlayer when JWT auth is on; with auth off (tests,
// SKIP_AUTH=true) the identity comes from the test headers (utils/authMode).

const { query } = require('../config/database');
const { currentPlayerId, isSuperadmin } = require('../utils/authMode');

async function loadAccessContext(req, res, next) {
  const playerId = currentPlayerId(req);
  let adminOfLeagues = [];
  let memberships = [];

  if (playerId) {
    const [leagues, rosters] = await Promise.all([
      query('SELECT league_id FROM league_admins WHERE player_id = $1', [playerId]),
      query(
        `SELECT tournament_id, team_id, role, is_active
         FROM player_memberships WHERE player_id = $1`,
        [playerId]
      ),
    ]);
    adminOfLeagues = leagues.rows.map(r => r.league_id);
    memberships = rosters.rows.map(r => ({
      tournamentId: r.tournament_id, teamId: r.team_id, role: r.role, isActive: r.is_active,
    }));
  }

  req.access = { playerId, superadmin: isSuperadmin(req), adminOfLeagues, memberships };
  next();
}

module.exports = loadAccessContext;
