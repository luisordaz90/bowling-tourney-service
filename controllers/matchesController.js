// controllers/matchesController.js
const { query, withTransaction } = require('../config/database');
const { ConflictError, ValidationError, missingReference, notFound } = require('../utils/errors');
const { toDateOnly } = require('../utils/dates');

const getMatchById = async (req, res, next) => {
  try {
    const result = await query(
      `SELECT m.*, ht.name as home_team_name, at.name as away_team_name, wt.name as winner_team_name,
              ls.session_name, t.name as tournament_name,
              mp.home_total_points, mp.away_total_points,
              mp.home_game_points, mp.away_game_points,
              mp.home_series_points, mp.away_series_points
       FROM matches m
       JOIN teams ht ON m.home_team_id = ht.id
       JOIN teams at ON m.away_team_id = at.id
       LEFT JOIN teams wt ON m.winner_team_id = wt.id
       LEFT JOIN tournament_sessions ls ON m.session_id = ls.id
       LEFT JOIN match_points mp ON m.id = mp.match_id
       JOIN tournaments t ON m.tournament_id = t.id
       WHERE m.id = $1`,
      [req.params.matchId]
    );

    if (result.rows.length === 0) {
      throw notFound('Match');
    }

    const match = result.rows[0];
    res.json({
      ...match,
      homeTeamName: match.home_team_name,
      awayTeamName: match.away_team_name,
      winnerTeamName: match.winner_team_name,
      sessionName: match.session_name,
      tournamentName: match.tournament_name,
      pointsBreakdown: match.home_total_points !== null ? {
        homeTeam: {
          gamePoints: match.home_game_points,
          seriesPoints: match.home_series_points,
          totalPoints: match.home_total_points
        },
        awayTeam: {
          gamePoints: match.away_game_points,
          seriesPoints: match.away_series_points,
          totalPoints: match.away_total_points
        }
      } : null
    });
  } catch (error) {
    next(error);
  }
};

const updateMatchStatus = async (req, res, next) => {
  try {
    const { status } = req.body;

    if (!['scheduled', 'in_progress', 'completed', 'cancelled', 'postponed'].includes(status)) {
      throw new ValidationError('Invalid status');
    }

    const result = await query(
      `UPDATE matches SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *`,
      [status, req.params.matchId]
    );

    if (result.rows.length === 0) {
      throw notFound('Match');
    }

    res.json(result.rows[0]);
  } catch (error) {
    next(error);
  }
};

// Returns per-player aggregated scores for a match (one object per player).
const getPlayersMatchScore = async (req, res, next) => {
  try {
    const result = await query(
      `SELECT
         s.player_id,
         s.team_id,
         p.name                                               AS player_name,
         t.name                                               AS team_name,
         JSON_AGG(JSON_BUILD_OBJECT('gameNumber', s.game_number, 'score', s.score) ORDER BY s.game_number) AS scores,
         MAX(s.handicap_applied)                              AS handicap_applied,
         MIN(s.recorded_at)                                   AS created_at
       FROM scores s
       JOIN players p ON s.player_id = p.id
       JOIN teams   t ON s.team_id   = t.id
       WHERE s.match_id = $1
       GROUP BY s.player_id, s.team_id, p.name, t.name
       ORDER BY t.name, p.name`,
      [req.params.matchId]
    );
    res.json(result.rows);
  } catch (error) {
    next(error);
  }
};

// Computes team-level totals from scores, triggers point calculation when both
// teams have submitted all games, and updates match/team statistics.
const calculateTeamScoreInMatch = async (req, res, next) => {
  try {
    const { teamId } = req.body;

    if (!teamId) {
      throw new ValidationError('Team ID is required');
    }

    const { tryCompleteMatch } = require('../utils/matchLifecycle');

    const payload = await withTransaction(async (client) => {
      const matchResult = await client.query(
        `SELECT m.*, (t.config #>> '{sessions,games_per_session}')::int AS games_per_session,
                (t.config #>> '{sessions,lineup_size}')::int AS lineup_size
         FROM matches m
         JOIN tournaments t ON m.tournament_id = t.id
         WHERE m.id = $1`,
        [req.params.matchId]
      );
      if (matchResult.rows.length === 0) {
        throw notFound('Match');
      }
      const match = matchResult.rows[0];
      const gamesPerSession = match.games_per_session;

      if (teamId !== match.home_team_id && teamId !== match.away_team_id) {
        throw new ValidationError('Team is not part of this match', 'TEAM_NOT_IN_MATCH');
      }

      // Compute team totals from scores
      const teamScoreResult = await client.query(
        `SELECT
           SUM(s.score)                              AS total_team_score,
           SUM(s.handicap_applied)                   AS total_handicap,
           ROUND(SUM(s.score)::DECIMAL / COUNT(*), 2) AS team_average,
           COUNT(*)                                   AS games_played
         FROM scores s
         WHERE s.match_id = $1 AND s.team_id = $2`,
        [req.params.matchId, teamId]
      );

      if (!teamScoreResult.rows[0].games_played || parseInt(teamScoreResult.rows[0].games_played) === 0) {
        throw new ConflictError('No player scores found for this team in this match', 'NO_SCORES_FOR_TEAM');
      }

      const teamScore = teamScoreResult.rows[0];
      const { matchCompleted } = await tryCompleteMatch(client, req.params.matchId, match.tournament_id, gamesPerSession, match.lineup_size);

      return {
        matchId: match.id,
        teamId,
        totalTeamScore: parseInt(teamScore.total_team_score),
        totalHandicap: parseInt(teamScore.total_handicap),
        teamAverage: parseFloat(teamScore.team_average),
        gamesPlayed: parseInt(teamScore.games_played),
        matchCompleted,
        message: matchCompleted ? 'Match completed and points calculated' : 'Team score recorded'
      };
    });
    res.status(201).json(payload);
  } catch (error) {
    next(error);
  }
};

// Returns computed team totals for a match (derived from scores, not stored).
const getTeamsScoreInMatch = async (req, res, next) => {
  try {
    const result = await query(
      `SELECT
         s.team_id,
         t.name                                                AS team_name,
         SUM(s.score)                                         AS total_team_score,
         SUM(s.handicap_applied)                              AS total_handicap,
         ROUND(SUM(s.score)::DECIMAL / COUNT(*), 2)           AS team_average,
         COUNT(*)                                             AS games_played,
         MIN(s.recorded_at)                                   AS recorded_at
       FROM scores s
       JOIN teams t ON s.team_id = t.id
       WHERE s.match_id = $1
       GROUP BY s.team_id, t.name
       ORDER BY t.name`,
      [req.params.matchId]
    );
    res.json(result.rows);
  } catch (error) {
    next(error);
  }
};

const createMatch = async (req, res, next) => {
  try {
    const { homeTeamId, awayTeamId, sessionId, sessionNumber, matchDate, matchName } = req.body;

    if (!homeTeamId || !awayTeamId) {
      throw new ValidationError('Home team ID and away team ID are required');
    }

    if (homeTeamId === awayTeamId) {
      throw new ValidationError('Home team and away team cannot be the same');
    }

    const payload = await withTransaction(async (client) => {
      const tournamentResult = await client.query('SELECT id FROM tournaments WHERE id = $1', [req.params.tournamentId]);
      if (tournamentResult.rows.length === 0) {
        throw req.tournamentIdFromBody ? missingReference('Tournament') : notFound('Tournament');
      }

      const homeTeamResult = await client.query(
        'SELECT id FROM tournament_teams WHERE tournament_id = $1 AND team_id = $2',
        [req.params.tournamentId, homeTeamId]
      );
      const awayTeamResult = await client.query(
        'SELECT id FROM tournament_teams WHERE tournament_id = $1 AND team_id = $2',
        [req.params.tournamentId, awayTeamId]
      );

      if (homeTeamResult.rows.length === 0 || awayTeamResult.rows.length === 0) {
        throw new ConflictError('Both teams must be registered in the tournament', 'TEAM_NOT_REGISTERED');
      }

      const matchResult = await client.query(
        `INSERT INTO matches (tournament_id, home_team_id, away_team_id, session_id, session_number, match_date, match_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [req.params.tournamentId, homeTeamId, awayTeamId,
         sessionId || null, sessionNumber || null,
         toDateOnly(matchDate, 'matchDate'), matchName || null]
      );

      return matchResult.rows[0];
    });
    res.status(201).json(payload);
  } catch (error) {
    next(error);
  }
};


// Legacy alias
const addTeamScoreInMatch = (req, res, next) => calculateTeamScoreInMatch(req, res, next);

module.exports = {
  getMatchById,
  updateMatchStatus,
  getPlayersMatchScore,
  addTeamScoreInMatch,
  getTeamsScoreInMatch,
  calculateTeamScoreInMatch,
  createMatch
};
