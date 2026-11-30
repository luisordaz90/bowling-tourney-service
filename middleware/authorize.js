// middleware/authorize.js
// Permission-based route guard. Grants come from req.access (loadAccessContext):
// superadmin from the token, league admin from league_admins rows.

const logger = require('../config/logger');
const { ForbiddenError } = require('../utils/errors');
const { isLeagueAdmin, isAnyLeagueAdmin } = require('../utils/access');
const owners = require('../utils/owners');

// Resolves the league ID relevant to the current request.
// Checks params and body, and for tournament endpoints looks up the tournament's league.
async function resolveLeagueId(req) {
  if (req.params.leagueId) return req.params.leagueId;
  if (req.body?.leagueId) return req.body.leagueId;

  // For league routes using :id param (e.g., PUT /api/leagues/:id)
  if (req.params.id && req.baseUrl?.includes('/leagues')) {
    return req.params.id;
  }

  const tournamentId = req.params.id || req.params.tournamentId || req.body?.tournamentId || req.query?.tournamentId;
  return (await owners.tournament(tournamentId))?.leagueId ?? null;
}

const superadminOrAnyLeagueAdmin = (req) => req.access.superadmin || isAnyLeagueAdmin(req.access);

const superadminOrAdminOfLeague = async (req) => {
  if (req.access.superadmin) return true;
  if (!isAnyLeagueAdmin(req.access)) return false;
  return isLeagueAdmin(req.access, await resolveLeagueId(req));
};

const PERMISSIONS = {
  'player:create': superadminOrAnyLeagueAdmin,

  // Admins can edit any player; players can edit their own profile
  'player:update': (req) => superadminOrAnyLeagueAdmin(req)
    || (!!req.access.playerId && req.access.playerId === req.params.id),

  'league:create': (req) => req.access.superadmin,
  'league:update': superadminOrAdminOfLeague,
  'league:admin:manage': (req) => req.access.superadmin,

  'tournament:create': superadminOrAdminOfLeague,
  'tournament:update': superadminOrAdminOfLeague,
  'tournament:delete': superadminOrAdminOfLeague,

  'session:create': superadminOrAdminOfLeague,
  'session:update': superadminOrAdminOfLeague,

  'schedule:generate': superadminOrAdminOfLeague,
  'schedule:delete': superadminOrAdminOfLeague,

  // Score permissions — admins have full access; captains can submit for their team
  'score:submit': (req) => superadminOrAnyLeagueAdmin(req) || req.teamPlayerRole === 'captain',
  'score:update': superadminOrAnyLeagueAdmin,
  'score:delete': superadminOrAnyLeagueAdmin,

  'match:create': superadminOrAdminOfLeague,
  'match:update': superadminOrAdminOfLeague,

  'statistics:update': superadminOrAnyLeagueAdmin,
};

function authorize(permission) {
  const guard = async (req, res, next) => {
    const check = PERMISSIONS[permission];
    if (!check) {
      return next(new Error(`Unknown permission requested: ${permission}`));
    }

    try {
      const allowed = await check(req);
      if (!allowed) {
        logger.warn({
          permission,
          playerId: req.access?.playerId,
          superadmin: req.access?.superadmin,
          adminOfLeagues: req.access?.adminOfLeagues,
        }, 'Authorization denied');
        return next(new ForbiddenError());
      }
      next();
    } catch (error) {
      next(error);
    }
  };
  // Lets tests/write-routes-authorized.test.js find the guard on each route.
  guard.permission = permission;
  return guard;
}

module.exports = authorize;
