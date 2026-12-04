// controllers/registrationController.js
// Team and player registration within tournaments.
const { query, withTransaction } = require('../config/database');
const { NotFoundError, ValidationError, notFound } = require('../utils/errors');
const { toCamelCase } = require('../utils/helpers');
const { registerTeam, addRosterPlayer } = require('../utils/registrationRules');

const registerTeamToTournament = async (req, res, next) => {
  try {
    const { teamId, seedNumber } = req.body;

    if (!teamId) {
      throw new ValidationError('Team ID is required');
    }

    // Tournament in the URL (404 when unknown); team in the body (400)
    const payload = await withTransaction(async (client) => toCamelCase(await registerTeam(
      client, { tournamentId: req.params.tournamentId, teamId, seedNumber }, { missingTournament: notFound },
    )));
    res.status(201).json(payload);
  } catch (error) {
    next(error);
  }
};

const getRegisteredTeamsInTournament = async (req, res, next) => {
  try {
    const result = await query(
      `SELECT tt.*, t.name, t.captain_name, t.captain_email, t.captain_phone, t.status as team_status
       FROM tournament_teams tt
       JOIN teams t ON tt.team_id = t.id
       WHERE tt.tournament_id = $1
       ORDER BY tt.seed_number NULLS LAST, t.name`,
      [req.params.tournamentId]
    );

    const teamsWithDetails = result.rows.map(row => ({
      id: row.id,
      tournamentId: row.tournament_id,
      teamId: row.team_id,
      seedNumber: row.seed_number,
      totalTournamentScore: row.total_tournament_score,
      gamesPlayedInTournament: row.games_played_in_tournament,
      sessionsPlayedInTournament: row.sessions_played_in_tournament,
      registrationDate: row.registration_date,
      status: row.status,
      teamDetails: {
        id: row.team_id,
        name: row.name,
        captainName: row.captain_name,
        captainEmail: row.captain_email,
        captainPhone: row.captain_phone,
        status: row.team_status
      }
    }));

    res.json(teamsWithDetails);
  } catch (error) {
    next(error);
  }
};

const removeTeamFromTournament = async (req, res, next) => {
  try {
    const { tournamentId, teamId } = req.params;

    const existing = await query(
      'SELECT id FROM tournament_teams WHERE tournament_id = $1 AND team_id = $2',
      [tournamentId, teamId]
    );

    if (existing.rows.length === 0) {
      throw new NotFoundError('Team is not registered in this tournament', 'REGISTRATION_NOT_FOUND');
    }

    await query(
      'DELETE FROM tournament_teams WHERE tournament_id = $1 AND team_id = $2',
      [tournamentId, teamId]
    );

    res.status(204).send();
  } catch (error) {
    next(error);
  }
};

const registerPlayerToTeamInTournament = async (req, res, next) => {
  try {
    const { playerId, role } = req.body;

    if (!playerId) {
      throw new ValidationError('Player ID is required');
    }

    // Validate role
    const validRoles = ['captain', 'regular', 'substitute'];
    if (role && !validRoles.includes(role)) {
      throw new ValidationError('Invalid player role');
    }

    // Tournament and team in the URL (404 when unknown); player in the body (400)
    const payload = await withTransaction(async (client) => toCamelCase(await addRosterPlayer(
      client,
      { tournamentId: req.params.tournamentId, teamId: req.params.teamId, playerId, role },
      { missingTournament: notFound, missingTeam: notFound },
    )));
    res.status(201).json(payload);
  } catch (error) {
    next(error);
  }
};

const getRegisteredPlayersInRegisteredTeamInTournament = async (req, res, next) => {
  try {
    const result = await query(
      `SELECT tp.*, p.name, p.email, p.phone
       FROM team_players tp
       JOIN players p ON tp.player_id = p.id
       WHERE tp.tournament_id = $1 AND tp.team_id = $2 AND tp.is_active = true
       ORDER BY tp.role, p.name`,
      [req.params.tournamentId, req.params.teamId]
    );

    const playersWithDetails = result.rows.map(row => ({
      id: row.id,
      teamId: row.team_id,
      playerId: row.player_id,
      tournamentId: row.tournament_id,
      role: row.role,
      isActive: row.is_active,
      joinedDate: row.joined_date,
      leftDate: row.left_date,
      playerDetails: {
        id: row.player_id,
        name: row.name,
        email: row.email,
        phone: row.phone,
      }
    }));

    res.json(playersWithDetails);
  } catch (error) {
    next(error);
  }
};

const removePlayerFromTournamentRoster = async (req, res, next) => {
  try {
    const { tournamentId, teamId, playerId } = req.params;

    const existing = await query(
      'SELECT id FROM team_players WHERE tournament_id = $1 AND team_id = $2 AND player_id = $3 AND is_active = true',
      [tournamentId, teamId, playerId]
    );

    if (existing.rows.length === 0) {
      throw new NotFoundError('Player is not on this team roster in this tournament', 'ROSTER_ENTRY_NOT_FOUND');
    }

    await query(
      'UPDATE team_players SET is_active = false, left_date = NOW() WHERE tournament_id = $1 AND team_id = $2 AND player_id = $3',
      [tournamentId, teamId, playerId]
    );

    res.status(204).send();
  } catch (error) {
    next(error);
  }
};

module.exports = {
  registerTeamToTournament,
  getRegisteredTeamsInTournament,
  removeTeamFromTournament,
  registerPlayerToTeamInTournament,
  getRegisteredPlayersInRegisteredTeamInTournament,
  removePlayerFromTournamentRoster
};
