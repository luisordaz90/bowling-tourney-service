// controllers/registrationsController.js
// Flat registration endpoints — IDs come from body/query instead of nested URL params.
const { query, withTransaction } = require('../config/database');
const { NotFoundError, ValidationError } = require('../utils/errors');
const { toCamelCase } = require('../utils/helpers');
const { registerTeam: registerTeamRule, addRosterPlayer, registerSoloEntrant, rosterReadiness } = require('../utils/registrationRules');

const registerTeam = async (req, res, next) => {
  try {
    const { tournamentId, teamId, seedNumber } = req.body;

    if (!tournamentId || !teamId) {
      throw new ValidationError('tournamentId and teamId are required');
    }

    const payload = await withTransaction(async (client) =>
      toCamelCase(await registerTeamRule(client, { tournamentId, teamId, seedNumber })));
    res.status(201).json(payload);
  } catch (error) {
    next(error);
  }
};

const getRegisteredTeams = async (req, res, next) => {
  try {
    const { tournamentId } = req.query;
    if (!tournamentId) throw new ValidationError('tournamentId query param is required');

    const result = await query(
      `SELECT tt.*, t.name, t.captain_name, t.captain_email, t.captain_phone, t.status as team_status
       FROM tournament_teams tt
       JOIN teams t ON tt.team_id = t.id
       WHERE tt.tournament_id = $1
       ORDER BY tt.seed_number NULLS LAST, t.name`,
      [tournamentId]
    );

    const readiness = await rosterReadiness({ query }, tournamentId);
    const teams = result.rows.map(row => ({
      id: row.id,
      tournamentId: row.tournament_id,
      teamId: row.team_id,
      seedNumber: row.seed_number,
      totalTournamentScore: row.total_tournament_score,
      gamesPlayedInTournament: row.games_played_in_tournament,
      sessionsPlayedInTournament: row.sessions_played_in_tournament,
      registrationDate: row.registration_date,
      status: row.status,
      // Withdrawn teams have no readiness (null)
      rosterReady: readiness.get(row.team_id)?.ready ?? null,
      rosterReasons: readiness.get(row.team_id)?.reasons ?? [],
      teamDetails: {
        id: row.team_id,
        name: row.name,
        captainName: row.captain_name,
        captainEmail: row.captain_email,
        captainPhone: row.captain_phone,
        status: row.team_status
      }
    }));

    res.json(teams);
  } catch (error) {
    next(error);
  }
};

const unregisterTeam = async (req, res, next) => {
  try {
    const { teamId } = req.params;
    const { tournamentId } = req.query;
    if (!tournamentId) throw new ValidationError('tournamentId query param is required');

    const existing = await query(
      'SELECT id FROM tournament_teams WHERE tournament_id = $1 AND team_id = $2',
      [tournamentId, teamId]
    );
    if (existing.rows.length === 0) throw new NotFoundError('Team is not registered in this tournament', 'REGISTRATION_NOT_FOUND');

    await query('DELETE FROM tournament_teams WHERE tournament_id = $1 AND team_id = $2', [tournamentId, teamId]);
    res.status(204).send();
  } catch (error) {
    next(error);
  }
};

const registerPlayer = async (req, res, next) => {
  try {
    const { tournamentId, teamId, playerId, role } = req.body;

    if (!tournamentId || !teamId || !playerId) {
      throw new ValidationError('tournamentId, teamId, and playerId are required');
    }

    const validRoles = ['captain', 'regular', 'substitute'];
    if (role && !validRoles.includes(role)) {
      throw new ValidationError('Invalid player role');
    }

    const payload = await withTransaction(async (client) =>
      toCamelCase(await addRosterPlayer(client, { tournamentId, teamId, playerId, role })));
    res.status(201).json(payload);
  } catch (error) {
    next(error);
  }
};

const getRegisteredPlayers = async (req, res, next) => {
  try {
    const { tournamentId, teamId } = req.query;
    if (!tournamentId || !teamId) throw new ValidationError('tournamentId and teamId query params are required');

    const result = await query(
      `SELECT tp.*, p.name, p.email, p.phone
       FROM team_players tp
       JOIN players p ON tp.player_id = p.id
       WHERE tp.tournament_id = $1 AND tp.team_id = $2 AND tp.is_active = true
       ORDER BY tp.role, p.name`,
      [tournamentId, teamId]
    );

    const players = result.rows.map(row => ({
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

    res.json(players);
  } catch (error) {
    next(error);
  }
};

const removePlayer = async (req, res, next) => {
  try {
    const { playerId } = req.params;
    const { tournamentId, teamId } = req.query;
    if (!tournamentId || !teamId) throw new ValidationError('tournamentId and teamId query params are required');

    const existing = await query(
      'SELECT id FROM team_players WHERE tournament_id = $1 AND team_id = $2 AND player_id = $3 AND is_active = true',
      [tournamentId, teamId, playerId]
    );
    if (existing.rows.length === 0) throw new NotFoundError('Player is not on this team roster', 'ROSTER_ENTRY_NOT_FOUND');

    await query(
      'UPDATE team_players SET is_active = false, left_date = NOW() WHERE tournament_id = $1 AND team_id = $2 AND player_id = $3',
      [tournamentId, teamId, playerId]
    );

    res.status(204).send();
  } catch (error) {
    next(error);
  }
};

// POST /registrations/solo: enter an individual into a solo tournament (KAN-75)
const registerSolo = async (req, res, next) => {
  try {
    const { tournamentId, playerId } = req.body;
    if (!tournamentId || !playerId) {
      throw new ValidationError('tournamentId and playerId are required');
    }
    const { team, created } = await withTransaction(client => registerSoloEntrant(client, { tournamentId, playerId }));
    res.status(created ? 201 : 200).json({ tournamentId, playerId, teamId: team.id, teamName: team.name });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  registerSolo,
  registerTeam,
  getRegisteredTeams,
  unregisterTeam,
  registerPlayer,
  getRegisteredPlayers,
  removePlayer
};
