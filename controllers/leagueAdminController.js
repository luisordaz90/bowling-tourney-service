// controllers/leagueAdminController.js
const { query } = require('../config/database');
const { ConflictError, ValidationError, notFound } = require('../utils/errors');
const { currentPlayerId } = require('../utils/authMode');

const assignLeagueAdmin = async (req, res, next) => {
  try {
    const { leagueId } = req.params;
    const { playerId } = req.body;
    const assignedBy = currentPlayerId(req);

    if (!playerId) {
      throw new ValidationError('playerId is required');
    }

    const result = await query(
      `INSERT INTO league_admins (player_id, league_id, assigned_by)
       VALUES ($1, $2, $3)
       RETURNING player_id, league_id, assigned_at`,
      [playerId, leagueId, assignedBy]
    );

    res.status(201).json(result.rows[0]);
  } catch (error) {
    if (error.code === '23505') {
      return next(new ConflictError('Player is already an admin for this league', 'ALREADY_LEAGUE_ADMIN'));
    }
    next(error);
  }
};

const removeLeagueAdmin = async (req, res, next) => {
  try {
    const { leagueId, playerId } = req.params;

    const result = await query(
      'DELETE FROM league_admins WHERE player_id = $1 AND league_id = $2 RETURNING *',
      [playerId, leagueId]
    );

    if (result.rows.length === 0) {
      throw notFound('League admin assignment');
    }

    res.status(200).json({ message: 'League admin removed' });
  } catch (error) {
    next(error);
  }
};

module.exports = { assignLeagueAdmin, removeLeagueAdmin };
