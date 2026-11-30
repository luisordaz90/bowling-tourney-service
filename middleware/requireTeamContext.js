// middleware/requireTeamContext.js
//
// For writes that target a team (body.teamId or params.teamId), checks the caller
// may act for that team in that tournament, exposes their roster role as
// req.teamPlayerRole, and stores the teamId in requestContext so that
// withTransaction() applies SET LOCAL app.current_team_id for RLS.
//
// Must run after loadAccessContext so that req.access is populated.
//
// The tournament comes from params.tournamentId, body.tournamentId,
// query.tournamentId, or the match in params.matchId. Membership must match the
// team **and** the tournament: a roster role in one tournament grants nothing in
// another (KAN-70). Admins pass when they are superadmin or admin of the
// tournament's league.
//
// When no tournament can be resolved, the caller must be an active member of the
// team in some tournament, and no roster role is granted.
//
// Reads pass through: reads are open (KAN-32 q). Requests with no teamId too.

const { requestContext } = require('../config/database');
const { ValidationError, UnauthorizedError, ForbiddenError } = require('../utils/errors');
const { isLeagueAdmin, rosterRole } = require('../utils/access');
const owners = require('../utils/owners');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const READ_METHODS = ['GET', 'HEAD', 'OPTIONS'];

async function resolveTournament(req) {
  const tournamentId = req.params?.tournamentId ?? req.body?.tournamentId ?? req.query?.tournamentId;
  if (tournamentId) return UUID_RE.test(tournamentId) ? owners.tournament(tournamentId) : null;
  if (req.params?.matchId && UUID_RE.test(req.params.matchId)) return owners.match(req.params.matchId);
  return null;
}

const requireTeamContext = async (req, res, next) => {
  if (READ_METHODS.includes(req.method)) return next();

  const teamId = req.body?.teamId ?? req.params?.teamId ?? null;
  if (!teamId) return next();

  // Validate UUID format — withTransaction uses string interpolation for SET LOCAL
  if (!UUID_RE.test(teamId)) {
    return next(new ValidationError('Invalid team ID format', 'INVALID_INPUT'));
  }

  const { access } = req;
  const owner = await resolveTournament(req);
  const isAdmin = access.superadmin || (owner && isLeagueAdmin(access, owner.leagueId));

  if (!isAdmin) {
    if (!access.playerId) {
      return next(new UnauthorizedError('Player identity required'));
    }
    if (owner) {
      const role = rosterRole(access, teamId, owner.tournamentId);
      if (!role) {
        return next(new ForbiddenError('Not a member of this team in this tournament', 'NOT_TEAM_MEMBER'));
      }
      req.teamPlayerRole = role;
    } else if (!access.memberships.some(m => m.teamId === teamId && m.isActive)) {
      return next(new ForbiddenError('Not a member of this team', 'NOT_TEAM_MEMBER'));
    }
  }

  req.teamId = teamId;

  // Store teamId in async context so withTransaction applies SET LOCAL
  requestContext.run({ teamId }, next);
};

module.exports = requireTeamContext;
