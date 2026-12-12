// middleware/authorize.js
// Permission-based route guard. Grants come from req.access (loadAccessContext):
// superadmin from the token, league admin from league_admins rows.

const logger = require('../config/logger');
const { ForbiddenError } = require('../utils/errors');
const { isLeagueAdmin, isAnyLeagueAdmin, rosterRole } = require('../utils/access');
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

  // Session routes using :id param (e.g., PUT/DELETE /api/sessions/:id)
  if (req.params.id && req.baseUrl?.includes('/sessions')) {
    return (await owners.session(req.params.id))?.leagueId ?? null;
  }

  if (req.params.matchId) return (await owners.match(req.params.matchId))?.leagueId ?? null;

  const tournamentId = req.params.id || req.params.tournamentId || req.body?.tournamentId || req.query?.tournamentId;
  return (await owners.tournament(tournamentId))?.leagueId ?? null;
}

const superadminOrAnyLeagueAdmin = (req) => req.access.superadmin || isAnyLeagueAdmin(req.access);

const superadminOrAdminOfLeague = async (req) => {
  if (req.access.superadmin) return true;
  if (!isAnyLeagueAdmin(req.access)) return false;
  return isLeagueAdmin(req.access, await resolveLeagueId(req));
};

// The tournament a registration request is about: URL on the nested routes, body on
// create and query on delete for the flat ones.
const registrationTournamentId = req => req.params.tournamentId ?? req.body?.tournamentId ?? req.query?.tournamentId;
const registrationTournament = req => owners.tournament(registrationTournamentId(req));

// Superadmin, or admin of the league the request's tournament belongs to.
const adminOfRegistrationLeague = async (req) => {
  if (req.access.superadmin) return true;
  if (!isAnyLeagueAdmin(req.access)) return false;
  return isLeagueAdmin(req.access, (await registrationTournament(req))?.leagueId);
};

// League admin of every league the resource belongs to; any league admin when it
// belongs to none yet (global players and teams, KAN-32 p).
const adminOfEveryLeague = (access, leagues) => isAnyLeagueAdmin(access)
  && leagues.every(leagueId => isLeagueAdmin(access, leagueId));

// Score routes: the tournament and session come from the URL (nested routes) or the
// body/query (flat routes); the team from the body.
const scoreScope = req => ({
  tournamentId: req.params.tournamentId ?? req.body?.tournamentId ?? req.query?.tournamentId,
  sessionNumber: req.params.sessionNumber ?? req.body?.sessionNumber ?? req.query?.sessionNumber,
  teamId: req.body?.teamId,
});

// The caller's active roster role on the request's team in the request's tournament.
const scoreTeamRole = (req) => {
  const { teamId, tournamentId } = scoreScope(req);
  return rosterRole(req.access, teamId, tournamentId);
};

const adminOfScoreLeague = async (req) => {
  if (req.access.superadmin) return true;
  if (!isAnyLeagueAdmin(req.access)) return false;
  return isLeagueAdmin(req.access, (await owners.tournament(scoreScope(req).tournamentId))?.leagueId);
};

// Corrections (KAN-62): admins of the tournament's league, or the team's captain
// while the team's match in that session isn't completed.
const scoreCorrection = async (req) => {
  if (await adminOfScoreLeague(req)) return true;
  if (scoreTeamRole(req) !== 'captain') return false;
  const { tournamentId, sessionNumber, teamId } = scoreScope(req);
  return (await owners.teamMatchStatus(tournamentId, sessionNumber, teamId)) !== 'completed';
};

const PERMISSIONS = {
  'player:create': superadminOrAnyLeagueAdmin,

  // Players are global: a league admin may delete one only if they run every league
  // the player is rostered in (any league admin when the player is on no roster).
  'player:delete': async (req) => {
    if (req.access.superadmin) return true;
    return adminOfEveryLeague(req.access, await owners.playerLeagues(req.params.id));
  },

  'team:create': superadminOrAnyLeagueAdmin,

  // Team identity (name, contact), KAN-32 p: superadmin; the team's captain in a
  // tournament that is still open; or a league admin of every league the team is in.
  'team:update': async (req) => {
    if (req.access.superadmin) return true;
    const { teamId } = req.params;
    const captainOf = req.access.memberships
      .filter(m => m.teamId === teamId && m.role === 'captain' && m.isActive)
      .map(m => m.tournamentId);
    if ((await owners.openTournaments(captainOf)).length > 0) return true;
    return adminOfEveryLeague(req.access, await owners.teamLeagues(teamId));
  },

  // A team can only be deleted while it has no registrations (409 otherwise).
  'team:delete': async (req) => req.access.superadmin
    || adminOfEveryLeague(req.access, await owners.teamLeagues(req.params.teamId)),

  // Admins can edit any player; players can edit their own profile
  'player:update': (req) => superadminOrAnyLeagueAdmin(req)
    || (!!req.access.playerId && req.access.playerId === req.params.id),

  'league:create': (req) => req.access.superadmin,
  'league:update': superadminOrAdminOfLeague,
  'league:admin:manage': (req) => req.access.superadmin,
  'league:violation:manage': superadminOrAdminOfLeague,
  'league:eligibility:manage': superadminOrAdminOfLeague,

  'tournament:create': superadminOrAdminOfLeague,
  'tournament:update': superadminOrAdminOfLeague,
  'tournament:delete': superadminOrAdminOfLeague,

  'session:create': superadminOrAdminOfLeague,
  'session:update': superadminOrAdminOfLeague,
  'session:delete': superadminOrAdminOfLeague,

  'schedule:generate': superadminOrAdminOfLeague,
  'schedule:delete': superadminOrAdminOfLeague,

  // Score submission (KAN-62): admins of the tournament's league; the team's captain
  // for any player on the team; regular players and substitutes for themselves only.
  'score:submit': async (req) => {
    if (await adminOfScoreLeague(req)) return true;
    const role = scoreTeamRole(req);
    if (role === 'captain') return true;
    return ['regular', 'substitute'].includes(role)
      && !!req.access.playerId && req.body?.playerId === req.access.playerId;
  },
  'score:update': scoreCorrection,
  'score:delete': scoreCorrection,

  // Registering a team: admins of the tournament's league (captains once the
  // approval flow lands, KAN-53).
  'registration:team:manage': adminOfRegistrationLeague,

  // Roster changes: admins of the tournament's league, or that team's captain in that tournament.
  'registration:player:manage': async (req) => {
    if (await adminOfRegistrationLeague(req)) return true;
    const teamId = req.params.teamId ?? req.body?.teamId ?? req.query?.teamId;
    return rosterRole(req.access, teamId, registrationTournamentId(req)) === 'captain';
  },

  // Setting a player's tier/handicap origin is an admin decision (it drives the
  // handicap caps), so captains can't; admins of the tournament's league only.
  'registration:player:tier': adminOfRegistrationLeague,

  // Changing a roster role: admins of the tournament's league; a team's captain may
  // move their own players between regular and substitute only (not to/from captain).
  'registration:player:role': async (req) => {
    if (await adminOfRegistrationLeague(req)) return true;
    const teamId = req.body?.teamId;
    if (rosterRole(req.access, teamId, registrationTournamentId(req)) !== 'captain') return false;
    return ['regular', 'substitute'].includes(req.body?.role);
  },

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
