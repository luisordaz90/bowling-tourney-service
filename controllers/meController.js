// controllers/meController.js
// Endpoints that resolve the player from req.player (set by requirePlayer middleware).
// With JWT auth off (tests, SKIP_AUTH=true), the X-Player-Id header stands in for it.
const { query } = require('../config/database');
const { UnauthorizedError, ValidationError, notFound } = require('../utils/errors');
const { playerHandicapHistory, playerHistory } = require('./statisticsController');
const { toCamelCase } = require('../utils/helpers');
const { parsePage, pageOf } = require('../utils/pagination');
const { currentPlayerId: resolvePlayerId } = require('../utils/authMode');

// KAN-19: who I am and what I manage. `managedLeagues` are my league_admins rows; a
// superadmin manages every league whether or not it's listed.
const getMe = async (req, res, next) => {
  try {
    const playerId = resolvePlayerId(req);
    if (!playerId) throw new UnauthorizedError('Player identity required');

    const playerResult = await query('SELECT id, name, email, status FROM players WHERE id = $1', [playerId]);
    if (playerResult.rows.length === 0) throw notFound('Player');

    const leagues = await query(
      `SELECT l.id, l.name FROM league_admins la JOIN leagues l ON l.id = la.league_id
       WHERE la.player_id = $1 ORDER BY l.name`,
      [playerId]
    );

    res.json({
      player: toCamelCase(playerResult.rows[0]),
      superadmin: !!req.access?.superadmin,
      managedLeagues: leagues.rows,
    });
  } catch (error) {
    next(error);
  }
};

// ?includeInactive=true adds rosters I was removed from (isActive false), so a
// substitute who left still sees the teams they played for (KAN-19).
const getMyTeams = async (req, res, next) => {
  try {
    const playerId = resolvePlayerId(req);
    if (!playerId) throw new UnauthorizedError('Player identity required');
    const includeInactive = req.query.includeInactive === 'true';

    const result = await query(
      `SELECT t.id, t.name, t.captain_name, t.status AS team_status,
              tp.role, tp.is_active, tp.joined_date, tp.left_date,
              tournament.id AS tournament_id, tournament.name AS tournament_name,
              tournament.status AS tournament_status, tournament.start_date, tournament.end_date,
              l.id AS league_id, l.name AS league_name
       FROM teams t
       JOIN team_players tp ON t.id = tp.team_id
       JOIN tournaments tournament ON tp.tournament_id = tournament.id
       JOIN leagues l ON tournament.league_id = l.id
       WHERE tp.player_id = $1 AND (tp.is_active = true OR $2)
       ORDER BY tournament.start_date DESC, tp.joined_date DESC`,
      [playerId, includeInactive]
    );

    res.json(toCamelCase(result.rows));
  } catch (error) {
    next(error);
  }
};

const getMyLeagues = async (req, res, next) => {
  try {
    const playerId = resolvePlayerId(req);
    if (!playerId) throw new UnauthorizedError('Player identity required');

    const result = await query(
      `SELECT DISTINCT l.id, l.name, l.league_type, l.status
       FROM leagues l
       JOIN tournaments t ON t.league_id = l.id
       JOIN team_players tp ON tp.tournament_id = t.id
       WHERE tp.player_id = $1 AND tp.is_active = true
       ORDER BY l.name`,
      [playerId]
    );

    res.json(toCamelCase(result.rows));
  } catch (error) {
    next(error);
  }
};

const getMyDashboard = async (req, res, next) => {
  try {
    const playerId = resolvePlayerId(req);
    if (!playerId) throw new UnauthorizedError('Player identity required');

    // Player info
    const playerResult = await query('SELECT * FROM players WHERE id = $1', [playerId]);
    if (playerResult.rows.length === 0) {
      throw notFound('Player');
    }

    // Current active teams
    const currentTeamsResult = await query(
      `SELECT DISTINCT t.id, t.name, t.captain_name, tournament.name AS tournament_name,
              tournament.id AS tournament_id, tournament.status AS tournament_status,
              tp.role, tp.joined_date, tournament.start_date
       FROM teams t
       JOIN team_players tp ON t.id = tp.team_id
       JOIN tournaments tournament ON tp.tournament_id = tournament.id
       WHERE tp.player_id = $1 AND tp.is_active = true
       ORDER BY tournament.start_date DESC`,
      [playerId]
    );

    // Overall statistics
    const overallStatsResult = await query(
      `SELECT
         COUNT(DISTINCT ps.tournament_id) AS tournaments_played,
         COALESCE(SUM(ps.games_played), 0) AS total_games,
         COALESCE(SUM(ps.total_pins), 0) AS total_pins,
         COALESCE(AVG(ps.current_average), 0) AS overall_average,
         COALESCE(MAX(ps.highest_game), 0) AS career_high_game,
         COALESCE(MAX(ps.highest_series), 0) AS career_high_series,
         COALESCE(SUM(ps.matches_played), 0) AS total_matches
       FROM player_statistics ps
       WHERE ps.player_id = $1`,
      [playerId]
    );

    // Recent scores
    const recentScoresResult = await query(
      `SELECT s.session_id, s.tournament_id, s.team_id, s.match_id,
              ls.session_name, ls.session_date,
              t.name AS tournament_name,
              ARRAY_AGG(s.score ORDER BY s.game_number) AS scores,
              SUM(s.score) AS total_pins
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

    res.json({
      player: toCamelCase(playerResult.rows[0]),
      currentTeams: toCamelCase(currentTeamsResult.rows),
      overallStatistics: toCamelCase(overallStatsResult.rows[0] || {}),
      recentScores: toCamelCase(recentScoresResult.rows),
    });
  } catch (error) {
    next(error);
  }
};

const getMyStatistics = async (req, res, next) => {
  try {
    const playerId = resolvePlayerId(req);
    if (!playerId) throw new UnauthorizedError('Player identity required');

    const { tournamentId, status } = req.query;

    let queryText = `
      SELECT ps.*, t.name AS tournament_name, t.status AS tournament_status,
             t.start_date, t.end_date, t.config #>> '{sessions,frequency}' AS session_type
      FROM player_statistics ps
      JOIN tournaments t ON ps.tournament_id = t.id
      WHERE ps.player_id = $1`;

    const queryParams = [playerId];
    let paramCounter = 2;

    if (tournamentId) {
      queryText += ` AND t.id = $${paramCounter++}`;
      queryParams.push(tournamentId);
    }
    if (status) {
      queryText += ` AND t.status = $${paramCounter++}`;
      queryParams.push(status);
    }

    queryText += ' ORDER BY t.start_date DESC';

    const result = await query(queryText, queryParams);
    res.json(toCamelCase(result.rows));
  } catch (error) {
    next(error);
  }
};

// KAN-44: my handicap history in one tournament (see playerHandicapHistory).
const getMyHandicapHistory = async (req, res, next) => {
  try {
    const playerId = resolvePlayerId(req);
    if (!playerId) throw new UnauthorizedError('Player identity required');

    const { tournamentId } = req.query;
    if (!tournamentId) throw new ValidationError('tournamentId is required');

    res.json(await playerHandicapHistory(tournamentId, playerId));
  } catch (error) {
    next(error);
  }
};

// KAN-66: my record in every tournament I've been on a roster for (see playerHistory).
const getMyHistory = async (req, res, next) => {
  try {
    const playerId = resolvePlayerId(req);
    if (!playerId) throw new UnauthorizedError('Player identity required');
    res.json(await playerHistory(playerId, req.query));
  } catch (error) {
    next(error);
  }
};

const MATCH_PHASES = {
  upcoming: { match: ['scheduled', 'in_progress', 'postponed'], session: ['scheduled', 'active'] },
  past: { match: ['completed', 'cancelled'], session: ['completed', 'cancelled'] },
};

// KAN-43: my schedule across every roster I'm on. Paired tournaments list my teams'
// matches (opponent, result and points once completed); open ones list their sessions,
// which have no opponent. Upcoming: soonest first, only from rosters I'm still active
// on and tournaments that aren't cancelled. Past: most recent first. `pins` is my own
// scratch total in that match or session.
const getMyMatches = async (req, res, next) => {
  try {
    const playerId = resolvePlayerId(req);
    if (!playerId) throw new UnauthorizedError('Player identity required');

    const { status = 'upcoming', tournamentId } = req.query;
    if (!MATCH_PHASES[status]) throw new ValidationError('status must be upcoming or past');

    const filters = { status, tournamentId };
    const { limit, after } = parsePage(req.query, filters);
    const upcoming = status === 'upcoming';
    // Undated items sort last either way.
    const sortDate = `COALESCE(i.date, ${upcoming ? "'infinity'" : "'-infinity'"}::date)`;
    const params = [playerId, MATCH_PHASES[status].match, MATCH_PHASES[status].session];
    const where = [
      `((i.kind = 'match' AND i.status = ANY($2)) OR (i.kind = 'session' AND i.status = ANY($3)))`,
    ];
    if (upcoming) where.push("i.active AND t.status <> 'cancelled'");
    if (tournamentId) {
      params.push(tournamentId);
      where.push(`i.tournament_id = $${params.length}::uuid`);
    }
    if (after) {
      params.push(after[0], after[1]);
      where.push(`(${sortDate}, i.id) ${upcoming ? '>' : '<'} ($${params.length - 1}::date, $${params.length}::uuid)`);
    }
    params.push(limit + 1);
    const order = upcoming ? 'ASC' : 'DESC';

    const result = await query(
      `WITH my_teams AS (
         SELECT tournament_id, team_id, bool_or(is_active) AS active
         FROM player_memberships WHERE player_id = $1
         GROUP BY tournament_id, team_id
       ),
       items AS (
         SELECT 'match' AS kind, m.id, m.tournament_id, m.session_id, m.session_number,
                COALESCE(m.match_date, s.session_date) AS date, m.status, mt.team_id, mt.active,
                CASE WHEN m.home_team_id = mt.team_id THEN m.away_team_id ELSE m.home_team_id END AS opponent_id,
                m.winner_team_id,
                CASE WHEN m.home_team_id = mt.team_id THEN mp.home_total_points ELSE mp.away_total_points END AS points,
                CASE WHEN m.home_team_id = mt.team_id THEN mp.away_total_points ELSE mp.home_total_points END AS opponent_points
         FROM my_teams mt
         JOIN matches m ON m.tournament_id = mt.tournament_id AND mt.team_id IN (m.home_team_id, m.away_team_id)
         LEFT JOIN tournament_sessions s ON s.id = m.session_id
         LEFT JOIN match_points mp ON mp.match_id = m.id
         UNION ALL
         SELECT 'session', s.id, s.tournament_id, s.id, s.session_number,
                s.session_date, s.status, mt.team_id, mt.active,
                NULL, NULL, NULL, NULL
         FROM my_teams mt
         JOIN tournaments ot ON ot.id = mt.tournament_id AND ot.schedule_type = 'open'
         JOIN tournament_sessions s ON s.tournament_id = ot.id
       )
       SELECT i.*, ${sortDate}::text AS sort_date, i.date::text AS date_text,
              t.name AS tournament_name, tm.name AS team_name, opp.name AS opponent_name,
              (SELECT SUM(sc.score) FROM scores sc
               WHERE sc.player_id = $1
                 AND (CASE WHEN i.kind = 'match' THEN sc.match_id = i.id ELSE sc.session_id = i.id AND sc.match_id IS NULL END)
              ) AS pins
       FROM items i
       JOIN tournaments t ON t.id = i.tournament_id
       JOIN teams tm ON tm.id = i.team_id
       LEFT JOIN teams opp ON opp.id = i.opponent_id
       WHERE ${where.join(' AND ')}
       ORDER BY ${sortDate} ${order}, i.id ${order}
       LIMIT $${params.length}`,
      params
    );

    const page = pageOf(result.rows, limit, row => [row.sort_date, row.id], filters);
    res.json({
      ...page,
      items: page.items.map(r => {
        const completed = r.status === 'completed';
        let outcome = null;
        if (r.kind === 'match' && completed) {
          outcome = r.winner_team_id === null ? 'tied' : r.winner_team_id === r.team_id ? 'won' : 'lost';
        }
        return {
          kind: r.kind,
          id: r.id,
          tournamentId: r.tournament_id,
          tournamentName: r.tournament_name,
          sessionId: r.session_id,
          sessionNumber: r.session_number,
          date: r.date_text,
          status: r.status,
          team: { id: r.team_id, name: r.team_name },
          opponent: r.opponent_id ? { id: r.opponent_id, name: r.opponent_name } : null,
          result: completed ? {
            outcome,
            points: r.points === null ? null : parseFloat(r.points),
            opponentPoints: r.opponent_points === null ? null : parseFloat(r.opponent_points),
            pins: r.pins === null ? null : parseInt(r.pins),
          } : null,
        };
      }),
    });
  } catch (error) {
    next(error);
  }
};

const getMyLeagueHistory = async (req, res, next) => {
  try {
    const playerId = resolvePlayerId(req);
    if (!playerId) throw new UnauthorizedError('Player identity required');

    const { includeInactive } = req.query;

    let queryText = `
      SELECT DISTINCT l.id AS league_id, l.name AS league_name, l.league_type,
             t.id AS team_id, t.name AS team_name, tp.role, tp.joined_date, tp.left_date,
             tournament.id AS tournament_id, tournament.name AS tournament_name,
             tournament.status AS tournament_status, tournament.year, tournament.season
      FROM team_players tp
      JOIN teams t ON tp.team_id = t.id
      JOIN tournaments tournament ON tp.tournament_id = tournament.id
      JOIN leagues l ON tournament.league_id = l.id
      WHERE tp.player_id = $1`;

    const queryParams = [playerId];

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

module.exports = {
  getMe,
  getMyTeams,
  getMyLeagues,
  getMyDashboard,
  getMyStatistics,
  getMyHandicapHistory,
  getMyHistory,
  getMyMatches,
  getMyLeagueHistory,
};
