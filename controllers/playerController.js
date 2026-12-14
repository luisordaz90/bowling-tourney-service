// controllers/playerController.js
const { randomUUID } = require('crypto');
const { query, withTransaction } = require('../config/database');
const { AppError, ConflictError, ValidationError, notFound } = require('../utils/errors');
const { toCamelCase } = require('../utils/helpers');
const management = require('../config/auth0-management');

const createPlayer = async (req, res, next) => {
  try {
    const { name, email, phone } = req.body;

    if (!name) {
      throw new ValidationError('Player name is required');
    }

    if (!email) {
      throw new ValidationError('Player email is required for invitation');
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      throw new ValidationError('Invalid email format');
    }

    // KAN-68: idempotent against Auth0. An Auth0 user left behind by a failed insert is
    // reused (same player_id), so a retry succeeds; anything else that already exists
    // is a conflict, before any Auth0 user is created.
    const existing = await query('SELECT id FROM players WHERE email = $1', [email]);
    if (existing.rows.length > 0) {
      throw new ConflictError('Email already exists', 'EMAIL_TAKEN');
    }

    const found = (await management.usersByEmail.getByEmail({ email })).data
      .find(user => user.identities?.some(identity => identity.connection === management.connection()));

    let playerId;
    let auth0UserId;
    if (found) {
      playerId = found.app_metadata?.player_id;
      if (!playerId) {
        // They signed up on their own; the login Action gives them a player_id.
        throw new ConflictError('An account with this email already exists; the player record is created when they log in', 'AUTH0_USER_EXISTS');
      }
      const row = await query('SELECT id FROM players WHERE id = $1', [playerId]);
      if (row.rows.length > 0) {
        throw new ConflictError('Player already exists', 'PLAYER_EXISTS');
      }
      auth0UserId = found.user_id;
    } else {
      playerId = randomUUID();
      // Create the Auth0 user with player_id in app_metadata
      const auth0User = await management.users.create({
        connection: management.connection(),
        email,
        name,
        password: randomUUID() + 'Aa1!', // random throwaway, meets complexity reqs
        email_verified: true,
        verify_email: false,
        app_metadata: { player_id: playerId },
      });
      auth0UserId = auth0User.data.user_id;
    }

    // Password reset email (acts as the invitation); fails the request when Auth0
    // rejects it, before any player row exists.
    await management.sendInviteEmail(email);

    // Insert the player record with invited status
    const result = await query(
      `INSERT INTO players (id, name, email, phone, status, auth0_user_id)
       VALUES ($1, $2, $3, $4, 'invited', $5)
       RETURNING *`,
      [playerId, name, email, phone || null, auth0UserId]
    );

    res.status(201).json(toCamelCase(result.rows[0]));
  } catch (error) {
    if (error.code === '23505') {
      if (error.constraint === 'players_email_key') {
        return next(new ConflictError('Email already exists', 'EMAIL_TAKEN'));
      }
    }

    next(error);
  }
};

// POST /players/:id/invite-link (KAN-68): when the invite email doesn't arrive, a
// one-off password-setup link for an invited player that the admin shares by any
// channel. No email is sent. It sets the password of the same Auth0 user, so the
// player lands on the same player_id.
const inviteLinkTtl = () => parseInt(process.env.INVITE_LINK_TTL_SEC || '86400');

const createInviteLink = async (req, res, next) => {
  try {
    const result = await query('SELECT id, status, auth0_user_id FROM players WHERE id = $1', [req.params.id]);
    if (result.rows.length === 0) throw notFound('Player');
    const player = result.rows[0];
    if (player.status !== 'invited' || !player.auth0_user_id) {
      throw new ConflictError('Only an invited player can get an invite link', 'PLAYER_NOT_INVITED');
    }

    const ttl = inviteLinkTtl();
    let ticket;
    try {
      ticket = (await management.tickets.changePassword({
        user_id: player.auth0_user_id,
        ttl_sec: ttl,
        ...(process.env.AUTH0_INVITE_RESULT_URL && { result_url: process.env.AUTH0_INVITE_RESULT_URL }),
      })).data.ticket;
    } catch (err) {
      throw new AppError(502, 'INVITE_LINK_FAILED', 'Auth0 could not create the invite link', { message: err.message });
    }

    res.status(201).json({ url: ticket, expiresAt: new Date(Date.now() + ttl * 1000).toISOString() });
  } catch (error) {
    next(error);
  }
};

// Filters (KAN-20): tournamentId and teamId (on that roster, active; both together
// narrow to one tournament's team), status, and q (name contains, case-insensitive).
const getPlayers = async (req, res, next) => {
  try {
    const { tournamentId, teamId, status, q } = req.query;
    const params = [];
    const where = [];
    if (tournamentId || teamId) {
      const conditions = [];
      if (tournamentId) { params.push(tournamentId); conditions.push(`m.tournament_id = $${params.length}::uuid`); }
      if (teamId) { params.push(teamId); conditions.push(`m.team_id = $${params.length}::uuid`); }
      where.push(`EXISTS (SELECT 1 FROM player_memberships m
                          WHERE m.player_id = p.id AND m.is_active AND ${conditions.join(' AND ')})`);
    }
    if (status) {
      params.push(status);
      where.push(`p.status = $${params.length}`);
    }
    if (q !== undefined && typeof q !== 'string') throw new ValidationError('q must be a single value');
    if (q) {
      params.push(`%${q.replace(/[\\%_]/g, '\\$&')}%`);
      where.push(`p.name ILIKE $${params.length}`);
    }
    const result = await query(
      `SELECT p.* FROM players p ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY p.name`,
      params
    );
    res.json((result.rows));
  } catch (error) {
    next(error);
  }
};

const getPlayerById = async (req, res, next) => {
  try {
    const result = await query('SELECT * FROM players WHERE id = $1', [req.params.id]);
    
    if (result.rows.length === 0) {
      throw notFound('Player');
    }
    
    res.json((result.rows[0]));
  } catch (error) {
    next(error);
  }
};

const updatePlayer = async (req, res, next) => {
  try {
    const { name, email, phone } = req.body;

    // Validate email format if provided
    if (email) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        throw new ValidationError('Invalid email format');
      }
    }

    const updateFields = [];
    const updateValues = [];
    let paramCounter = 1;

    if (name !== undefined) {
      updateFields.push(`name = $${paramCounter++}`);
      updateValues.push(name);
    }
    if (email !== undefined) {
      updateFields.push(`email = $${paramCounter++}`);
      updateValues.push(email);
    }
    if (phone !== undefined) {
      updateFields.push(`phone = $${paramCounter++}`);
      updateValues.push(phone);
    }

    if (updateFields.length === 0) {
      throw new ValidationError('No fields to update');
    }

    updateFields.push(`updated_at = CURRENT_TIMESTAMP`);
    updateValues.push(req.params.id);

    const result = await query(
      `UPDATE players SET ${updateFields.join(', ')} WHERE id = $${paramCounter} RETURNING *`,
      updateValues
    );

    if (result.rows.length === 0) {
      throw notFound('Player');
    }

    res.json((result.rows[0]));
  } catch (error) {
    // Handle unique constraint violations
    if (error.code === '23505') {
      if (error.constraint === 'players_email_key') {
        return next(new ConflictError('Email already exists', 'EMAIL_TAKEN'));
      }
    }

    next(error);
  }
};

const deletePlayer = async (req, res, next) => {
  try {
    await withTransaction(async (client) => {
      // Check if player exists
      const playerResult = await client.query('SELECT id FROM players WHERE id = $1', [req.params.id]);
      if (playerResult.rows.length === 0) {
        throw notFound('Player');
      }

      // Check if player has recorded scores
      const scoresResult = await client.query(
        'SELECT COUNT(*) FROM scores WHERE player_id = $1',
        [req.params.id]
      );

      if (parseInt(scoresResult.rows[0].count) > 0) {
        throw new ConflictError('Cannot delete player with recorded scores. Player data is needed for historical records.', 'PLAYER_HAS_SCORES');
      }

      // Delete the player (cascade will handle related records)
      await client.query('DELETE FROM players WHERE id = $1', [req.params.id]);
    });

    res.status(204).send();
  } catch (error) {
    next(error);
  }
};

// Player-centric endpoints

const getPlayerDashboard = async (req, res, next) => {
  try {
    const playerId = req.params.playerId;
    
    // Check if player exists
    const playerResult = await query('SELECT * FROM players WHERE id = $1', [playerId]);
    if (playerResult.rows.length === 0) {
      throw notFound('Player');
    }
    
    const player = playerResult.rows[0];
    
    // Get current active teams
    const currentTeamsResult = await query(
      `SELECT DISTINCT t.id, t.name, t.captain_name, tournament.name as tournament_name, 
              tournament.id as tournament_id, tournament.status as tournament_status,
              tp.role, tp.joined_date, tournament.start_date
       FROM teams t
       JOIN team_players tp ON t.id = tp.team_id
       JOIN tournaments tournament ON tp.tournament_id = tournament.id
       WHERE tp.player_id = $1 AND tp.is_active = true
       ORDER BY tournament.start_date DESC`,
      [playerId]
    );
    
    // Get overall statistics across all tournaments
    const overallStatsResult = await query(
      `SELECT 
         COUNT(DISTINCT ps.tournament_id) as tournaments_played,
         COALESCE(SUM(ps.games_played), 0) as total_games,
         COALESCE(SUM(ps.total_pins), 0) as total_pins,
         COALESCE(AVG(ps.current_average), 0) as overall_average,
         COALESCE(MAX(ps.highest_game), 0) as career_high_game,
         COALESCE(MAX(ps.highest_series), 0) as career_high_series,
         COALESCE(SUM(ps.matches_played), 0) as total_matches
       FROM player_statistics ps
       WHERE ps.player_id = $1`,
      [playerId]
    );
    
    // Get recent tournament statistics
    const recentStatsResult = await query(
      `SELECT ps.*, t.name as tournament_name, t.status as tournament_status,
              t.start_date, t.end_date
       FROM player_statistics ps
       JOIN tournaments t ON ps.tournament_id = t.id
       WHERE ps.player_id = $1
       ORDER BY t.start_date DESC
       LIMIT 5`,
      [playerId]
    );
    
    // Get recent scores (grouped by session)
    const recentScoresResult = await query(
      `SELECT s.session_id, s.tournament_id, s.team_id, s.match_id,
              ls.session_name, ls.session_date,
              t.name as tournament_name,
              ARRAY_AGG(s.score ORDER BY s.game_number) as scores,
              SUM(s.score) as total_pins
       FROM scores s
       JOIN tournament_sessions ls ON s.session_id = ls.id
       JOIN tournaments t ON s.tournament_id = t.id
       WHERE s.player_id = $1
       GROUP BY s.session_id, s.tournament_id, s.team_id, s.match_id,
                ls.session_name, ls.session_date, t.name
       ORDER BY ls.session_date DESC
       LIMIT 10`,
      [playerId]
    );
    
    const dashboard = {
      player: toCamelCase(player),
      currentTeams: toCamelCase(currentTeamsResult.rows),
      overallStatistics: toCamelCase(overallStatsResult.rows[0] || {}),
      recentTournamentStats: toCamelCase(recentStatsResult.rows),
      recentScores: toCamelCase(recentScoresResult.rows)
    };
    
    res.json(dashboard);
  } catch (error) {
    next(error);
  }
};

const getPlayerTeams = async (req, res, next) => {
  try {
    const playerId = req.params.playerId;
    const { tournamentId, status, includeInactive } = req.query;
    
    // Check if player exists
    const playerResult = await query('SELECT id FROM players WHERE id = $1', [playerId]);
    if (playerResult.rows.length === 0) {
      throw notFound('Player');
    }
    
    let queryText = `
      SELECT t.id, t.name, t.captain_name, t.captain_email, t.status as team_status,
             tp.role, tp.is_active, tp.joined_date, tp.left_date,
             tournament.id as tournament_id, tournament.name as tournament_name,
             tournament.status as tournament_status, tournament.start_date, tournament.end_date
      FROM teams t
      JOIN team_players tp ON t.id = tp.team_id
      JOIN tournaments tournament ON tp.tournament_id = tournament.id
      WHERE tp.player_id = $1`;
    
    const queryParams = [playerId];
    let paramCounter = 2;
    
    // Add filters
    if (tournamentId) {
      queryText += ` AND tournament.id = $${paramCounter++}`;
      queryParams.push(tournamentId);
    }
    
    if (status) {
      queryText += ` AND tournament.status = $${paramCounter++}`;
      queryParams.push(status);
    }
    
    if (!includeInactive || includeInactive === 'false') {
      queryText += ` AND tp.is_active = true`;
    }
    
    queryText += ` ORDER BY tournament.start_date DESC, tp.joined_date DESC`;
    
    const result = await query(queryText, queryParams);
    res.json(toCamelCase(result.rows));
  } catch (error) {
    next(error);
  }
};

const getPlayerStatistics = async (req, res, next) => {
  try {
    const playerId = req.params.playerId;
    const { tournamentId, status } = req.query;
    
    // Check if player exists
    const playerResult = await query('SELECT id FROM players WHERE id = $1', [playerId]);
    if (playerResult.rows.length === 0) {
      throw notFound('Player');
    }
    
    let queryText = `
      SELECT ps.*, t.name as tournament_name, t.status as tournament_status,
             t.start_date, t.end_date, t.config #>> '{sessions,frequency}' AS session_type
      FROM player_statistics ps
      JOIN tournaments t ON ps.tournament_id = t.id
      WHERE ps.player_id = $1`;
    
    const queryParams = [playerId];
    let paramCounter = 2;
    
    // Add filters
    if (tournamentId) {
      queryText += ` AND t.id = $${paramCounter++}`;
      queryParams.push(tournamentId);
    }
    
    if (status) {
      queryText += ` AND t.status = $${paramCounter++}`;
      queryParams.push(status);
    }
    
    queryText += ` ORDER BY t.start_date DESC`;
    
    const result = await query(queryText, queryParams);
    res.json(toCamelCase(result.rows));
  } catch (error) {
    next(error);
  }
};

module.exports = {
  createPlayer,
  createInviteLink,
  getPlayers,
  getPlayerById,
  updatePlayer,
  deletePlayer,
  getPlayerDashboard,
  getPlayerTeams,
  getPlayerStatistics
};