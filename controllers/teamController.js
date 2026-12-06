// controllers/teamController.js
const { query, withTransaction } = require('../config/database');
const { ConflictError, ValidationError, notFound } = require('../utils/errors');

const createTeam = async (req, res, next) => {
  try {
    const { name, captainName, captainEmail, captainPhone } = req.body;
    
    if (!name || !captainName || !captainEmail) {
      throw new ValidationError('Team name, captain name, and captain email are required');
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(captainEmail)) {
      throw new ValidationError('Invalid email format');
    }

    const result = await query(
      `INSERT INTO teams (name, captain_name, captain_email, captain_phone)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [name, captainName, captainEmail, captainPhone || null]
    );

    res.status(201).json((result.rows[0]));
  } catch (error) {
    // Handle unique constraint violations
    if (error.code === '23505') {
      if (error.constraint === 'teams_name_key') {
        return next(new ConflictError('Team name already exists', 'TEAM_NAME_TAKEN'));
      }
    }

    next(error);
  }
};

const getTeams = async (req, res, next) => {
  try {
    // Solo teams (individual entrants, KAN-75) are hidden unless asked for
    const type = req.query.type ?? 'standard';
    if (!['standard', 'solo', 'all'].includes(type)) {
      throw new ValidationError('type must be one of standard, solo, all');
    }
    const result = type === 'all'
      ? await query('SELECT * FROM teams ORDER BY name')
      : await query('SELECT * FROM teams WHERE team_type = $1 ORDER BY name', [type]);
    res.json(result.rows);
  } catch (error) {
    next(error);
  }
};

const getTeamById = async (req, res, next) => {
  try {
    const teamId = req.params.teamId;
    const result = await query('SELECT * FROM teams WHERE id = $1', [teamId]);

    if (result.rows.length === 0) {
      throw notFound('Team');
    }

    const team = result.rows[0];

    // Roster: active players across all tournaments
    const rosterResult = await query(
      `SELECT DISTINCT ON (p.id) p.id AS player_id, p.name, p.email,
              tp.role, tp.is_active, tp.joined_date
       FROM team_players tp
       JOIN players p ON tp.player_id = p.id
       WHERE tp.team_id = $1 AND tp.is_active = true
       ORDER BY p.id, tp.joined_date DESC`,
      [teamId]
    );

    // Tournament/league enrollments
    const tournamentsResult = await query(
      `SELECT t.id AS tournament_id, t.name AS tournament_name, t.status AS tournament_status,
              t.start_date, t.end_date,
              l.id AS league_id, l.name AS league_name
       FROM tournament_teams tt
       JOIN tournaments t ON tt.tournament_id = t.id
       JOIN leagues l ON t.league_id = l.id
       WHERE tt.team_id = $1
       ORDER BY t.start_date DESC`,
      [teamId]
    );

    res.json({
      ...team,
      roster: rosterResult.rows.map(r => ({
        playerId: r.player_id,
        name: r.name,
        email: r.email,
        role: r.role,
        isActive: r.is_active,
        joinedDate: r.joined_date,
      })),
      tournaments: tournamentsResult.rows.map(r => ({
        tournamentId: r.tournament_id,
        tournamentName: r.tournament_name,
        tournamentStatus: r.tournament_status,
        startDate: r.start_date,
        endDate: r.end_date,
        leagueId: r.league_id,
        leagueName: r.league_name,
      })),
    });
  } catch (error) {
    next(error);
  }
};

const updateTeam = async (req, res, next) => {
  try {
    const { name, captainName, captainEmail, captainPhone, status } = req.body;

    // Validate email format if provided
    if (captainEmail) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(captainEmail)) {
        throw new ValidationError('Invalid email format');
      }
    }

    // Validate status if provided
    if (status && !['active', 'inactive', 'suspended'].includes(status)) {
      throw new ValidationError('Invalid team status');
    }

    const updateFields = [];
    const updateValues = [];
    let paramCounter = 1;

    if (name !== undefined) {
      updateFields.push(`name = $${paramCounter++}`);
      updateValues.push(name);
    }
    if (captainName !== undefined) {
      updateFields.push(`captain_name = $${paramCounter++}`);
      updateValues.push(captainName);
    }
    if (captainEmail !== undefined) {
      updateFields.push(`captain_email = $${paramCounter++}`);
      updateValues.push(captainEmail);
    }
    if (captainPhone !== undefined) {
      updateFields.push(`captain_phone = $${paramCounter++}`);
      updateValues.push(captainPhone);
    }
    if (status !== undefined) {
      updateFields.push(`status = $${paramCounter++}`);
      updateValues.push(status);
    }

    if (updateFields.length === 0) {
      throw new ValidationError('No fields to update');
    }

    updateFields.push(`updated_at = CURRENT_TIMESTAMP`);
    updateValues.push(req.params.teamId);

    const result = await query(
      `UPDATE teams SET ${updateFields.join(', ')} WHERE id = $${paramCounter} RETURNING *`,
      updateValues
    );

    if (result.rows.length === 0) {
      throw notFound('Team');
    }

    res.json((result.rows[0]));
  } catch (error) {
    // Handle unique constraint violations
    if (error.code === '23505') {
      if (error.constraint === 'teams_name_key') {
        return next(new ConflictError('Team name already exists', 'TEAM_NAME_TAKEN'));
      }
    }

    next(error);
  }
};

const deleteTeam = async (req, res, next) => {
  try {
    await withTransaction(async (client) => {
      // Check if team exists
      const teamResult = await client.query('SELECT id FROM teams WHERE id = $1', [req.params.teamId]);
      if (teamResult.rows.length === 0) {
        throw notFound('Team');
      }

      // Check if team is registered in any tournaments
      const tournamentResult = await client.query(
        'SELECT COUNT(*) FROM tournament_teams WHERE team_id = $1',
        [req.params.teamId]
      );
      
      if (parseInt(tournamentResult.rows[0].count) > 0) {
        throw new ConflictError('Cannot delete team that is registered in tournaments. Please withdraw from tournaments first.', 'TEAM_REGISTERED');
      }

      // Delete the team (cascade will handle related records)
      await client.query('DELETE FROM teams WHERE id = $1', [req.params.teamId]);
    });

    res.status(204).send();
  } catch (error) {
    next(error);
  }
};

module.exports = {
  createTeam,
  getTeams,
  getTeamById,
  updateTeam,
  deleteTeam
};