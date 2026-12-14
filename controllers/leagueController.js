// controllers/leagueController.js
const { query, withTransaction } = require('../config/database');
const { ConflictError, ValidationError, ForbiddenError, missingReference, notFound } = require('../utils/errors');
const { fromApi, deepMerge, assertValid } = require('../config/tournamentConfig');
const { toCamelCase } = require('../utils/helpers');
const { parseScope, participationJoin, managedExpr, scopeCondition, withScopeFields } = require('../utils/scope');

// League Management

// A league's default config: `defaultConfig` (camelCase, partial), plus the deprecated
// maxTeamsPerTournament when given. Validated as a partial tournament config.
function leagueDefaults(defaultConfig, maxTeamsPerTournament) {
  let defaults = defaultConfig === undefined || defaultConfig === null ? {} : fromApi(defaultConfig);
  if (maxTeamsPerTournament !== undefined && maxTeamsPerTournament !== null && maxTeamsPerTournament !== '') {
    defaults = deepMerge(defaults, { registration: { max_teams: parseInt(maxTeamsPerTournament, 10) } });
  }
  assertValid(defaults, { partial: true });
  return defaults;
}

// A league row as the API returns it, with the deprecated maxTeamsPerTournament read
// from default_config now that its column is gone (KAN-78).
const leagueResponse = row => toCamelCase({
  ...row,
  max_teams_per_tournament: row.default_config?.registration?.max_teams ?? null,
});

const createLeague = async (req, res, next) => {
  try {
    const { name, description, leagueType, maxTeamsPerTournament, defaultConfig } = req.body;
    
    if (!name) {
      throw new ValidationError('League name is required');
    }

    const result = await query(
      `INSERT INTO leagues (name, description, league_type, default_config)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [name, description || null, leagueType || 'standard', JSON.stringify(leagueDefaults(defaultConfig, maxTeamsPerTournament))]
    );

    res.status(201).json(leagueResponse(result.rows[0]));
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'leagues_name_key') {
      return next(new ConflictError('League name already exists', 'LEAGUE_NAME_TAKEN'));
    }

    next(error);
  }
};

// ?scope=managed|playing narrows the list; every item says whether the caller manages
// the league and how they play in it (KAN-19, utils/scope.js).
const getLeagues = async (req, res, next) => {
  try {
    const { status, leagueType } = req.query;
    const scopes = parseScope(req.query.scope);

    const queryParams = [];
    const managed = managedExpr(queryParams, req.access, 'l.id');
    const participation = participationJoin(queryParams, req.access?.playerId, 't.league_id = l.id');
    let queryText = `SELECT l.*, ${managed} AS managed, mp.* FROM leagues l ${participation} WHERE 1=1`;

    if (status) {
      queryParams.push(status);
      queryText += ` AND l.status = $${queryParams.length}`;
    } else {
      // Archived leagues are hidden unless asked for with ?status=archived (KAN-47)
      queryText += ` AND l.status <> 'archived'`;
    }

    if (leagueType) {
      queryParams.push(leagueType);
      queryText += ` AND l.league_type = $${queryParams.length}`;
    }

    const inScope = scopeCondition(scopes, managed);
    if (inScope) queryText += ` AND ${inScope}`;

    queryText += ' ORDER BY l.name';

    const result = await query(queryText, queryParams);
    res.json(result.rows.map(row => withScopeFields(row, leagueResponse)));
  } catch (error) {
    next(error);
  }
};

const getLeagueById = async (req, res, next) => {
  try {
    const result = await query('SELECT * FROM leagues WHERE id = $1', [req.params.id]);
    
    if (result.rows.length === 0) {
      throw notFound('League');
    }
    
    res.json(leagueResponse(result.rows[0]));
  } catch (error) {
    next(error);
  }
};

const updateLeague = async (req, res, next) => {
  try {
    const { name, description, leagueType, status, maxTeamsPerTournament, defaultConfig } = req.body;

    const updateFields = [];
    const updateValues = [];
    let paramCounter = 1;

    if (name !== undefined) {
      updateFields.push(`name = $${paramCounter++}`);
      updateValues.push(name);
    }
    if (description !== undefined) {
      updateFields.push(`description = $${paramCounter++}`);
      updateValues.push(description);
    }
    if (leagueType !== undefined) {
      updateFields.push(`league_type = $${paramCounter++}`);
      updateValues.push(leagueType);
    }
    if (status !== undefined) {
      if (!['active', 'inactive', 'archived'].includes(status)) {
        throw new ValidationError('Invalid league status');
      }
      // Archiving is a superadmin action (KAN-47).
      if (status === 'archived' && !req.access?.superadmin) {
        throw new ForbiddenError('Only a superadmin can archive a league');
      }
      updateFields.push(`status = $${paramCounter++}`);
      updateValues.push(status);
    }
    // defaultConfig replaces the league's defaults (a partial tournament config)
    if (defaultConfig !== undefined) {
      updateFields.push(`default_config = $${paramCounter++}`);
      updateValues.push(JSON.stringify(leagueDefaults(defaultConfig)));
    }

    // Deprecated: stored in default_config (migration 035); null removes the default
    if (maxTeamsPerTournament !== undefined && defaultConfig === undefined) {
      updateFields.push(maxTeamsPerTournament === null
        ? `default_config = default_config #- '{registration,max_teams}'`
        : `default_config = jsonb_set(default_config, '{registration}',
             COALESCE(default_config -> 'registration', '{}'::jsonb) || jsonb_build_object('max_teams', $${paramCounter++}::int))`);
      if (maxTeamsPerTournament !== null) updateValues.push(parseInt(maxTeamsPerTournament));
    }

    if (updateFields.length === 0) {
      throw new ValidationError('No fields to update');
    }

    updateFields.push(`updated_at = CURRENT_TIMESTAMP`);
    updateValues.push(req.params.id);

    const result = await query(
      `UPDATE leagues SET ${updateFields.join(', ')} WHERE id = $${paramCounter} RETURNING *`,
      updateValues
    );

    if (result.rows.length === 0) {
      throw notFound('League');
    }

    res.json(leagueResponse(result.rows[0]));
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'leagues_name_key') {
      return next(new ConflictError('League name already exists', 'LEAGUE_NAME_TAKEN'));
    }

    next(error);
  }
};

// Validation and Eligibility Endpoints

const validatePlayerTeamAssignment = async (req, res, next) => {
  try {
    const { playerId, teamId, tournamentId } = req.body;
    
    if (!playerId || !teamId || !tournamentId) {
      throw new ValidationError('Player ID, team ID, and tournament ID are required');
    }

    // Get tournament and league info
    const tournamentResult = await query(
      'SELECT id, league_id, status FROM tournaments WHERE id = $1',
      [tournamentId]
    );
    
    if (tournamentResult.rows.length === 0) {
      throw missingReference('Tournament');
    }
    
    const tournament = tournamentResult.rows[0];
    const validation = {
      isValid: true,
      violations: [],
      warnings: []
    };

    // Check if player is already on another team in the same league
    const existingAssignmentResult = await query(
      `SELECT t.name as team_name, tournament.name as tournament_name
       FROM team_players tp
       JOIN teams t ON tp.team_id = t.id
       JOIN tournaments tournament ON tp.tournament_id = tournament.id
       WHERE tp.player_id = $1 
       AND tp.team_id != $2
       AND tp.is_active = true
       AND tournament.league_id = $3
       AND tournament.status IN ('active', 'draft')`,
      [playerId, teamId, tournament.league_id]
    );
    
    if (existingAssignmentResult.rows.length > 0) {
      validation.isValid = false;
      validation.violations.push({
        type: 'multiple_teams_in_league',
        message: `Player is already assigned to team "${existingAssignmentResult.rows[0].team_name}" in tournament "${existingAssignmentResult.rows[0].tournament_name}" for this league`,
        conflictingTeam: existingAssignmentResult.rows[0].team_name,
        conflictingTournament: existingAssignmentResult.rows[0].tournament_name
      });
    }
    
    // Check player eligibility for the league
    const eligibilityResult = await query(
      `SELECT status, reason, expiry_date
       FROM player_league_eligibility
       WHERE player_id = $1 AND league_id = $2`,
      [playerId, tournament.league_id]
    );
    
    if (eligibilityResult.rows.length > 0) {
      const eligibility = eligibilityResult.rows[0];
      if (eligibility.status !== 'eligible') {
        const isExpired = eligibility.expiry_date && new Date(eligibility.expiry_date) < new Date();
        
        if (!isExpired) {
          validation.isValid = false;
          validation.violations.push({
            type: 'player_ineligible',
            message: `Player is ${eligibility.status} in this league`,
            reason: eligibility.reason,
            expiryDate: eligibility.expiry_date
          });
        } else {
          validation.warnings.push({
            type: 'expired_ineligibility',
            message: 'Player had expired ineligibility record in this league'
          });
        }
      }
    }
    
    res.json(toCamelCase(validation));
  } catch (error) {
    next(error);
  }
};

const getPlayerLeagueHistory = async (req, res, next) => {
  try {
    const { includeInactive } = req.query;
    
    let queryText = `
      SELECT DISTINCT l.id as league_id, l.name as league_name, l.league_type,
             t.id as team_id, t.name as team_name, tp.role, tp.joined_date, tp.left_date,
             tournament.id as tournament_id, tournament.name as tournament_name,
             tournament.status as tournament_status, tournament.year, tournament.season
      FROM team_players tp
      JOIN teams t ON tp.team_id = t.id
      JOIN tournaments tournament ON tp.tournament_id = tournament.id
      JOIN leagues l ON tournament.league_id = l.id
      WHERE tp.player_id = $1`;

    const queryParams = [req.params.playerId];

    if (!includeInactive || includeInactive === 'false') {
      queryText += ' AND tp.is_active = true';
    }

    queryText += ' ORDER BY tournament.year DESC, tp.joined_date DESC';
    
    const result = await query(queryText, queryParams);
    res.json(toCamelCase(result.rows));
  } catch (error) {
    next(error);
  }
};

// A league's violations with team, league and player names; newest first.
const VIOLATIONS_SQL = `
      SELECT tlv.*, t.name as team_name, l.name as league_name,
             p.name as player_name
      FROM team_league_violations tlv
      JOIN teams t ON tlv.team_id = t.id
      JOIN leagues l ON tlv.league_id = l.id
      LEFT JOIN players p ON tlv.player_id = p.id
      WHERE tlv.league_id = $1`;

const getLeagueViolations = async (req, res, next) => {
  try {
    const { status, violationType } = req.query;
    
    let queryText = VIOLATIONS_SQL;
    
    const queryParams = [req.params.leagueId];
    let paramCounter = 2;
    
    if (status) {
      queryText += ` AND tlv.status = $${paramCounter++}`;
      queryParams.push(status);
    }
    
    if (violationType) {
      queryText += ` AND tlv.violation_type = $${paramCounter++}`;
      queryParams.push(violationType);
    }
    
    queryText += ' ORDER BY tlv.detected_at DESC';
    
    const result = await query(queryText, queryParams);
    res.json(toCamelCase(result.rows));
  } catch (error) {
    next(error);
  }
};

// KAN-46: close an open violation as resolved or dismissed, recording who and why.
// A closed violation stays closed.
const updateLeagueViolation = async (req, res, next) => {
  try {
    const { leagueId, violationId } = req.params;
    const { status } = req.body;
    const note = typeof req.body.note === 'string' ? req.body.note.trim() : '';

    if (!['resolved', 'dismissed'].includes(status)) {
      throw new ValidationError('status must be one of resolved, dismissed');
    }
    if (!note) {
      throw new ValidationError('note is required');
    }

    const current = await query(
      'SELECT status FROM team_league_violations WHERE id = $1 AND league_id = $2',
      [violationId, leagueId]
    );
    if (current.rows.length === 0) {
      throw notFound('Violation');
    }

    const updated = await query(
      `UPDATE team_league_violations
       SET status = $1, resolution_note = $2, resolved_by = $3, resolved_at = CURRENT_TIMESTAMP
       WHERE id = $4 AND status = 'open'`,
      [status, note, req.access?.playerId ?? null, violationId]
    );
    if (updated.rowCount === 0) {
      throw new ConflictError(`The violation is already ${current.rows[0].status}`, 'VIOLATION_CLOSED');
    }

    const result = await query(`${VIOLATIONS_SQL} AND tlv.id = $2`, [leagueId, violationId]);
    res.json(toCamelCase(result.rows[0]));
  } catch (error) {
    next(error);
  }
};

module.exports = {
  // League management
  createLeague,
  getLeagues,
  getLeagueById,
  updateLeague,
  // Validation and eligibility
  validatePlayerTeamAssignment,
  getPlayerLeagueHistory,
  getLeagueViolations,
  updateLeagueViolation
};