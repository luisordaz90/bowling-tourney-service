// middleware/requireTeamContext.js
//
// Validates that the authenticated player is an active member of the team
// being targeted by the request, then stores the teamId in requestContext
// so that withTransaction() applies SET LOCAL app.current_team_id for RLS.
//
// Must run after loadAccessContext so that req.access is populated.
//
// teamId resolution order:
//   1. req.body.teamId       — score submissions, team score calculation
//   2. req.params.teamId     — nested tournament/team routes
//   3. req.params.id         — direct team routes (PUT /teams/:id)
//
// Requests with no resolvable teamId are passed through unchanged.

const { query, requestContext } = require('../config/database');
const logger = require('../config/logger');
const { ValidationError, UnauthorizedError, ForbiddenError } = require('../utils/errors');
const { isAnyLeagueAdmin } = require('../utils/access');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const requireTeamContext = async (req, res, next) => {
  const teamId = req.body?.teamId ?? req.params?.teamId ?? null;

  if (!teamId) return next();

  // Validate UUID format — withTransaction uses string interpolation for SET LOCAL
  if (!UUID_RE.test(teamId)) {
    return next(new ValidationError('Invalid team ID format', 'INVALID_INPUT'));
  }

  const isAdmin = req.access.superadmin || isAnyLeagueAdmin(req.access);

  const playerId = req.access.playerId;
  if (!playerId && !isAdmin) {
    return next(new UnauthorizedError('Player identity required'));
  }

  try {
    // Admins skip membership check — they operate on behalf of teams
    if (!isAdmin) {
      // Validate membership and load team role
      const memberResult = await query(
        `SELECT role
         FROM   team_players
         WHERE  player_id = $1
           AND  team_id   = $2
           AND  is_active = true
         LIMIT  1`,
        [playerId, teamId]
      );

      if (memberResult.rows.length === 0) {
        return next(new ForbiddenError('Not a member of this team', 'NOT_TEAM_MEMBER'));
      }

      // Expose team-level role (captain/regular/substitute) on the request
      req.teamPlayerRole = memberResult.rows[0].role;
    }

    req.teamId = teamId;

    // Store teamId in async context so withTransaction applies SET LOCAL
    requestContext.run({ teamId }, next);
  } catch (error) {
    logger.error('requireTeamContext: failed to establish team context', error);
    next(error);
  }
};

module.exports = requireTeamContext;
