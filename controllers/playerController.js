// controllers/playerController.js
const { randomUUID } = require('crypto');
const { query, withTransaction } = require('../config/database');
const { toCamelCase } = require('../utils/helpers');
const management = require('../config/auth0-management');
const logger = require('../config/logger');

const createPlayer = async (req, res) => {
  try {
    const { name, email, phone } = req.body;

    if (!name) {
      return res.status(400).json({ error: 'Player name is required' });
    }

    if (!email) {
      return res.status(400).json({ error: 'Player email is required for invitation' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }

    const playerId = randomUUID();

    // Step 1: Create Auth0 user with player_id in app_metadata
    const auth0User = await management.users.create({
      connection: process.env.AUTH0_DB_CONNECTION || 'Username-Password-Authentication',
      email,
      name,
      password: randomUUID() + 'Aa1!', // random throwaway, meets complexity reqs
      email_verified: true,
      verify_email: false,
      app_metadata: { player_id: playerId },
    });

    const auth0UserId = auth0User.data.user_id;

    // Step 2: Trigger password reset email (acts as invitation)
    const auth0Domain = process.env.AUTH0_DOMAIN;
    await fetch(`https://${auth0Domain}/dbconnections/change_password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: process.env.AUTH0_CLIENT_ID,
        email,
        connection: process.env.AUTH0_DB_CONNECTION || 'Username-Password-Authentication',
      }),
    });

    // Step 3: Insert player record with invited status
    const result = await query(
      `INSERT INTO players (id, name, email, phone, status, auth0_user_id)
       VALUES ($1, $2, $3, $4, 'invited', $5)
       RETURNING *`,
      [playerId, name, email, phone || null, auth0UserId]
    );

    res.status(201).json(toCamelCase(result.rows[0]));
  } catch (error) {
    logger.error({ err: error, message: error.message }, 'Error creating player');

    if (error.code === '23505') {
      if (error.constraint === 'players_email_key') {
        return res.status(400).json({ error: 'Email already exists' });
      }
    }

    res.status(500).json({ error: 'Failed to create player' });
  }
};

const getPlayers = async (req, res) => {
  try {
    const result = await query('SELECT * FROM players ORDER BY name');
    res.json((result.rows));
  } catch (error) {
    console.error('Error fetching players:', error);
    res.status(500).json({ error: 'Failed to fetch players' });
  }
};

const getPlayerById = async (req, res) => {
  try {
    const result = await query('SELECT * FROM players WHERE id = $1', [req.params.id]);
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Player not found' });
    }
    
    res.json((result.rows[0]));
  } catch (error) {
    console.error('Error fetching player:', error);
    res.status(500).json({ error: 'Failed to fetch player' });
  }
};

const updatePlayer = async (req, res) => {
  try {
    const { name, email, phone } = req.body;

    // Validate email format if provided
    if (email) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        return res.status(400).json({ error: 'Invalid email format' });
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
      return res.status(400).json({ error: 'No fields to update' });
    }

    updateFields.push(`updated_at = CURRENT_TIMESTAMP`);
    updateValues.push(req.params.id);

    const result = await query(
      `UPDATE players SET ${updateFields.join(', ')} WHERE id = $${paramCounter} RETURNING *`,
      updateValues
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Player not found' });
    }

    res.json((result.rows[0]));
  } catch (error) {
    console.error('Error updating player:', error);
    
    // Handle unique constraint violations
    if (error.code === '23505') {
      if (error.constraint === 'players_email_key') {
        return res.status(400).json({ error: 'Email already exists' });
      }
    }
    
    res.status(500).json({ error: 'Failed to update player' });
  }
};

const deletePlayer = async (req, res) => {
  try {
    await withTransaction(async (client) => {
      // Check if player exists
      const playerResult = await client.query('SELECT id FROM players WHERE id = $1', [req.params.id]);
      if (playerResult.rows.length === 0) {
        throw new Error('Player not found');
      }

      // Check if player has recorded scores
      const scoresResult = await client.query(
        'SELECT COUNT(*) FROM scores WHERE player_id = $1',
        [req.params.id]
      );

      if (parseInt(scoresResult.rows[0].count) > 0) {
        throw new Error('Cannot delete player with recorded scores. Player data is needed for historical records.');
      }

      // Delete the player (cascade will handle related records)
      await client.query('DELETE FROM players WHERE id = $1', [req.params.id]);
    });

    res.status(204).send();
  } catch (error) {
    console.error('Error deleting player:', error);
    
    if (error.message === 'Player not found') {
      return res.status(404).json({ error: error.message });
    }
    
    if (error.message.includes('Cannot delete player with recorded scores')) {
      return res.status(400).json({ error: error.message });
    }
    
    res.status(500).json({ error: 'Failed to delete player' });
  }
};

// Player-centric endpoints

const getPlayerDashboard = async (req, res) => {
  try {
    const playerId = req.params.playerId;
    
    // Check if player exists
    const playerResult = await query('SELECT * FROM players WHERE id = $1', [playerId]);
    if (playerResult.rows.length === 0) {
      return res.status(404).json({ error: 'Player not found' });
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
    console.error('Error fetching player dashboard:', error);
    res.status(500).json({ error: 'Failed to fetch player dashboard' });
  }
};

const getPlayerTeams = async (req, res) => {
  try {
    const playerId = req.params.playerId;
    const { tournamentId, status, includeInactive } = req.query;
    
    // Check if player exists
    const playerResult = await query('SELECT id FROM players WHERE id = $1', [playerId]);
    if (playerResult.rows.length === 0) {
      return res.status(404).json({ error: 'Player not found' });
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
    console.error('Error fetching player teams:', error);
    res.status(500).json({ error: 'Failed to fetch player teams' });
  }
};

const getPlayerStatistics = async (req, res) => {
  try {
    const playerId = req.params.playerId;
    const { tournamentId, status } = req.query;
    
    // Check if player exists
    const playerResult = await query('SELECT id FROM players WHERE id = $1', [playerId]);
    if (playerResult.rows.length === 0) {
      return res.status(404).json({ error: 'Player not found' });
    }
    
    let queryText = `
      SELECT ps.*, t.name as tournament_name, t.status as tournament_status,
             t.start_date, t.end_date, t.session_type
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
    console.error('Error fetching player statistics:', error);
    res.status(500).json({ error: 'Failed to fetch player statistics' });
  }
};

module.exports = {
  createPlayer,
  getPlayers,
  getPlayerById,
  updatePlayer,
  deletePlayer,
  getPlayerDashboard,
  getPlayerTeams,
  getPlayerStatistics
};