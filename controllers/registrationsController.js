// controllers/registrationsController.js
// Flat registration endpoints — IDs come from body/query instead of nested URL params.
const { query, withTransaction } = require('../config/database');
const { NotFoundError, ValidationError, missingReference } = require('../utils/errors');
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

// PUT /registrations/players/:playerId: change an active roster player's role (KAN-54),
// keeping their row and history. Promoting to captain demotes the current captain to
// regular, so a team has at most one captain per tournament.
const updatePlayerRole = async (req, res, next) => {
  try {
    const { playerId } = req.params;
    const { tournamentId, teamId, role } = req.body;
    if (!tournamentId || !teamId) throw new ValidationError('tournamentId and teamId are required');
    if (!['captain', 'regular', 'substitute'].includes(role)) throw new ValidationError('Invalid player role');

    const payload = await withTransaction(async (client) => {
      const existing = await client.query(
        `SELECT id FROM team_players
         WHERE tournament_id = $1 AND team_id = $2 AND player_id = $3 AND is_active = true FOR UPDATE`,
        [tournamentId, teamId, playerId]
      );
      if (existing.rows.length === 0) {
        throw new NotFoundError('Player is not on this team roster', 'ROSTER_ENTRY_NOT_FOUND');
      }
      if (role === 'captain') {
        await client.query(
          `UPDATE team_players SET role = 'regular'
           WHERE tournament_id = $1 AND team_id = $2 AND role = 'captain' AND is_active = true AND player_id <> $3`,
          [tournamentId, teamId, playerId]
        );
      }
      const result = await client.query(
        'UPDATE team_players SET role = $1 WHERE id = $2 RETURNING *',
        [role, existing.rows[0].id]
      );
      return toCamelCase(result.rows[0]);
    });
    res.json(payload);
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

// Per-edition player registration (KAN-56): tier (category) and handicap origin, kept in
// tournament_players, one row per player per tournament, independent of their team.
const CATEGORIES = ['oro', 'plata', 'bronce', 'women'];
const HANDICAP_ORIGINS = ['new', 'carried_over'];

const toTournamentPlayer = (row, withDetails) => ({
  id: row.id,
  tournamentId: row.tournament_id,
  playerId: row.player_id,
  category: row.category,
  handicapOrigin: row.handicap_origin,
  startingHandicap: row.starting_handicap,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  ...(withDetails && { playerDetails: { id: row.player_id, name: row.name, email: row.email } }),
});

// GET /registrations/tournament-players?tournamentId=[&playerId=]
const getTournamentPlayers = async (req, res, next) => {
  try {
    const { tournamentId, playerId } = req.query;
    if (!tournamentId) throw new ValidationError('tournamentId query param is required');
    const result = await query(
      `SELECT tpl.*, p.name, p.email
       FROM tournament_players tpl
       JOIN players p ON p.id = tpl.player_id
       WHERE tpl.tournament_id = $1 ${playerId ? 'AND tpl.player_id = $2' : ''}
       ORDER BY p.name`,
      playerId ? [tournamentId, playerId] : [tournamentId]
    );
    res.json(result.rows.map(row => toTournamentPlayer(row, true)));
  } catch (error) {
    next(error);
  }
};

// PUT /registrations/tournament-players: set a player's tier and handicap origin for an
// edition. Replaces the editable fields; omitted ones reset to null.
const setTournamentPlayer = async (req, res, next) => {
  try {
    const { tournamentId, playerId, category = null, handicapOrigin = null, startingHandicap = null } = req.body;
    if (!tournamentId || !playerId) throw new ValidationError('tournamentId and playerId are required');
    if (category !== null && !CATEGORIES.includes(category)) {
      throw new ValidationError(`category must be one of ${CATEGORIES.join(', ')} or null`);
    }
    if (handicapOrigin !== null && !HANDICAP_ORIGINS.includes(handicapOrigin)) {
      throw new ValidationError(`handicapOrigin must be one of ${HANDICAP_ORIGINS.join(', ')} or null`);
    }
    if (startingHandicap !== null) {
      if (!Number.isInteger(startingHandicap) || startingHandicap < 0) {
        throw new ValidationError('startingHandicap must be a non-negative integer');
      }
      if (handicapOrigin !== 'carried_over') {
        throw new ValidationError('startingHandicap is only allowed when handicapOrigin is carried_over');
      }
    }
    const row = await withTransaction(async (client) => {
      if ((await client.query('SELECT id FROM tournaments WHERE id = $1', [tournamentId])).rows.length === 0) {
        throw missingReference('Tournament');
      }
      if ((await client.query('SELECT id FROM players WHERE id = $1', [playerId])).rows.length === 0) {
        throw missingReference('Player');
      }
      const result = await client.query(
        `INSERT INTO tournament_players (tournament_id, player_id, category, handicap_origin, starting_handicap)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tournament_id, player_id) DO UPDATE SET
           category          = EXCLUDED.category,
           handicap_origin   = EXCLUDED.handicap_origin,
           starting_handicap = EXCLUDED.starting_handicap,
           updated_at        = CURRENT_TIMESTAMP
         RETURNING *`,
        [tournamentId, playerId, category, handicapOrigin, startingHandicap]
      );
      return result.rows[0];
    });
    res.json(toTournamentPlayer(row, false));
  } catch (error) {
    next(error);
  }
};

module.exports = {
  registerSolo,
  updatePlayerRole,
  getTournamentPlayers,
  setTournamentPlayer,
  registerTeam,
  getRegisteredTeams,
  unregisterTeam,
  registerPlayer,
  getRegisteredPlayers,
  removePlayer
};
