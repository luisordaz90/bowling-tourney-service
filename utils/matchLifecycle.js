// utils/matchLifecycle.js
// Reusable functions for match and session status transitions.
// Called from both submitScore (auto) and calculateTeamScoreInMatch (manual).

const logger = require('../config/logger');

/**
 * Sets match status to 'in_progress' if currently 'scheduled' or 'postponed' (a
 * postponed match being played on its new date, KAN-59).
 */
async function tryStartMatch(client, matchId) {
  await client.query(
    `UPDATE matches SET status = 'in_progress', updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND status IN ('scheduled', 'postponed')`,
    [matchId]
  );
}

/**
 * Checks if both teams have all active roster players' scores submitted.
 * If complete: calculates match points, updates match status to 'completed',
 * sets winner, and upserts team_statistics for both teams.
 *
 * @returns {{ matchCompleted: boolean }}
 */
async function tryCompleteMatch(client, matchId, tournamentId, gamesPerSession, lineupSize) {
  // Skip if already completed
  const matchStatus = await client.query(
    'SELECT status FROM matches WHERE id = $1',
    [matchId]
  );
  if (matchStatus.rows.length === 0 || matchStatus.rows[0].status === 'completed') {
    return { matchCompleted: matchStatus.rows[0]?.status === 'completed' };
  }

  // If lineupSize not provided, fetch from tournament
  if (!lineupSize) {
    const tournResult = await client.query(
      "SELECT (config #>> '{sessions,lineup_size}')::int AS lineup_size FROM tournaments WHERE id = $1",
      [tournamentId]
    );
    lineupSize = tournResult.rows[0]?.lineup_size || 3;
  }

  // Completion check: each team must have lineup_size * games_per_session score rows.
  // Uses lineup_size instead of roster count so substitutions don't block completion
  // (a sub adds a distinct player but the total score rows stay the same).
  const completionResult = await client.query(
    `SELECT COUNT(DISTINCT sub.team_id) AS complete_teams
     FROM (
       SELECT s.team_id
       FROM scores s
       WHERE s.match_id = $1
       GROUP BY s.team_id
       HAVING COUNT(*) >= $2::INTEGER * $3::INTEGER
     ) sub`,
    [matchId, lineupSize, gamesPerSession]
  );

  const bothComplete = parseInt(completionResult.rows[0].complete_teams) === 2;
  if (!bothComplete) return { matchCompleted: false };

  // Calculate match points
  const pointsResult = await client.query(
    'SELECT * FROM calculate_match_points($1)',
    [matchId]
  );

  if (pointsResult.rows.length === 0) return { matchCompleted: false };
  const points = pointsResult.rows[0];

  // Upsert match_points
  await client.query(
    `INSERT INTO match_points (
       match_id, home_team_id, away_team_id,
       home_game_points, home_series_points, home_total_points,
       away_game_points, away_series_points, away_total_points
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (match_id) DO UPDATE SET
       home_game_points   = EXCLUDED.home_game_points,
       home_series_points = EXCLUDED.home_series_points,
       home_total_points  = EXCLUDED.home_total_points,
       away_game_points   = EXCLUDED.away_game_points,
       away_series_points = EXCLUDED.away_series_points,
       away_total_points  = EXCLUDED.away_total_points,
       calculated_at      = CURRENT_TIMESTAMP`,
    [
      matchId,
      points.home_team_id, points.away_team_id,
      JSON.stringify(points.home_game_pts), points.home_series_pts, points.home_total_pts,
      JSON.stringify(points.away_game_pts), points.away_series_pts, points.away_total_pts
    ]
  );

  // Determine winner
  let winnerTeamId = null;
  if (points.home_total_pts > points.away_total_pts) {
    winnerTeamId = points.home_team_id;
  } else if (points.away_total_pts > points.home_total_pts) {
    winnerTeamId = points.away_team_id;
  }

  // Complete the match
  await client.query(
    `UPDATE matches SET winner_team_id = $1, status = 'completed', updated_at = CURRENT_TIMESTAMP
     WHERE id = $2`,
    [winnerTeamId, matchId]
  );

  const maxPtsPerMatch = gamesPerSession + 1;
  const homeIsWinner = winnerTeamId === points.home_team_id;
  const awayIsWinner = winnerTeamId === points.away_team_id;

  // Get team scores for statistics
  const homeScoreResult = await client.query(
    `SELECT SUM(score) AS total, ROUND(SUM(score)::DECIMAL / COUNT(*), 2) AS avg
     FROM scores WHERE match_id = $1 AND team_id = $2`,
    [matchId, points.home_team_id]
  );
  const awayScoreResult = await client.query(
    `SELECT SUM(score) AS total, ROUND(SUM(score)::DECIMAL / COUNT(*), 2) AS avg
     FROM scores WHERE match_id = $1 AND team_id = $2`,
    [matchId, points.away_team_id]
  );

  // Upsert home team statistics
  await upsertTeamStats(client, points.home_team_id, tournamentId, {
    won: homeIsWinner ? 1 : 0,
    lost: awayIsWinner ? 1 : 0,
    totalScore: parseInt(homeScoreResult.rows[0].total),
    avgScore: parseFloat(homeScoreResult.rows[0].avg),
    points: points.home_total_pts,
    maxPtsPerMatch,
  });

  // Upsert away team statistics
  await upsertTeamStats(client, points.away_team_id, tournamentId, {
    won: awayIsWinner ? 1 : 0,
    lost: homeIsWinner ? 1 : 0,
    totalScore: parseInt(awayScoreResult.rows[0].total),
    avgScore: parseFloat(awayScoreResult.rows[0].avg),
    points: points.away_total_pts,
    maxPtsPerMatch,
  });

  return { matchCompleted: true, winnerTeamId };
}

// `forfeit` (0 or 1): a forfeited match counts as played, won or lost, with points, but
// adds no pins, so the team average is over the matches actually bowled (KAN-61).
async function upsertTeamStats(client, teamId, tournamentId, { won, lost, totalScore, avgScore, points, maxPtsPerMatch, forfeit = 0 }) {
  await client.query(
    `INSERT INTO team_statistics (team_id, tournament_id, total_matches_played, matches_won, matches_lost,
       total_team_score, team_average, total_points, forfeit_matches)
     VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $9)
     ON CONFLICT (team_id, tournament_id) DO UPDATE SET
       total_matches_played = team_statistics.total_matches_played + 1,
       matches_won          = team_statistics.matches_won + $3,
       matches_lost         = team_statistics.matches_lost + $4,
       total_team_score     = team_statistics.total_team_score + $5,
       total_points         = team_statistics.total_points + $7,
       forfeit_matches      = team_statistics.forfeit_matches + $9,
       team_average         = CASE
         WHEN (team_statistics.total_matches_played + 1 - team_statistics.forfeit_matches - $9) > 0
         THEN ROUND((team_statistics.total_team_score + $5)::DECIMAL
                    / (team_statistics.total_matches_played + 1 - team_statistics.forfeit_matches - $9), 2)
         ELSE 0 END,
       points_percentage    = CASE
         WHEN (team_statistics.total_matches_played + 1) > 0
         THEN ROUND(((team_statistics.total_points + $7)::DECIMAL / ((team_statistics.total_matches_played + 1) * $8)) * 100, 2)
         ELSE 0 END,
       last_updated         = CURRENT_TIMESTAMP`,
    [teamId, tournamentId, won, lost, totalScore, avgScore, points, maxPtsPerMatch, forfeit]
  );
}

/**
 * Completes a match by forfeit (KAN-61): the team that showed up gets
 * config.points.forfeit_win points, or a full match (every game and the series) when
 * that's unset; the forfeiting team gets none. Both teams' statistics count the match
 * as played with no pins. Scores already entered stay on the players' records but
 * don't decide the match.
 *
 * @returns {{ winnerTeamId: string }}
 */
async function forfeitMatch(client, matchId, forfeitingTeamId) {
  const matchResult = await client.query(
    `SELECT m.home_team_id, m.away_team_id, m.tournament_id, t.config
     FROM matches m JOIN tournaments t ON t.id = m.tournament_id
     WHERE m.id = $1`,
    [matchId]
  );
  const { home_team_id: homeTeamId, away_team_id: awayTeamId, tournament_id: tournamentId, config } = matchResult.rows[0];
  const winnerTeamId = forfeitingTeamId === homeTeamId ? awayTeamId : homeTeamId;

  const gamesPerSession = config.sessions?.games_per_session ?? 3;
  const points = config.points ?? {};
  // A configured forfeit_win isn't split into games and series.
  const fullMatch = points.forfeit_win === undefined || points.forfeit_win === null;
  const perGame = fullMatch ? (points.per_game_win ?? 1) : 0;
  const series = fullMatch ? (points.per_series_win ?? 1) : 0;
  const winnerTotal = fullMatch ? perGame * gamesPerSession + series : points.forfeit_win;
  const sides = {
    [winnerTeamId]: { gamePoints: Array(gamesPerSession).fill(perGame), series, total: winnerTotal },
    [forfeitingTeamId]: { gamePoints: Array(gamesPerSession).fill(0), series: 0, total: 0 },
  };
  const home = sides[homeTeamId];
  const away = sides[awayTeamId];

  await client.query(
    `INSERT INTO match_points (
       match_id, home_team_id, away_team_id,
       home_game_points, home_series_points, home_total_points,
       away_game_points, away_series_points, away_total_points
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (match_id) DO UPDATE SET
       home_game_points   = EXCLUDED.home_game_points,
       home_series_points = EXCLUDED.home_series_points,
       home_total_points  = EXCLUDED.home_total_points,
       away_game_points   = EXCLUDED.away_game_points,
       away_series_points = EXCLUDED.away_series_points,
       away_total_points  = EXCLUDED.away_total_points,
       calculated_at      = CURRENT_TIMESTAMP`,
    [
      matchId, homeTeamId, awayTeamId,
      JSON.stringify(home.gamePoints), home.series, home.total,
      JSON.stringify(away.gamePoints), away.series, away.total,
    ]
  );

  await client.query(
    `UPDATE matches SET status = 'completed', winner_team_id = $1, forfeited_by_team_id = $2,
       updated_at = CURRENT_TIMESTAMP
     WHERE id = $3`,
    [winnerTeamId, forfeitingTeamId, matchId]
  );

  const maxPtsPerMatch = gamesPerSession + 1;
  for (const teamId of [winnerTeamId, forfeitingTeamId]) {
    const won = teamId === winnerTeamId;
    await upsertTeamStats(client, teamId, tournamentId, {
      won: won ? 1 : 0,
      lost: won ? 0 : 1,
      totalScore: 0,
      avgScore: 0,
      points: sides[teamId].total,
      maxPtsPerMatch,
      forfeit: 1,
    });
  }

  return { winnerTeamId };
}

/**
 * Undoes a match's completion: takes its points and score totals back out of both
 * teams' team_statistics, deletes match_points and returns the match to in_progress
 * with no winner. Used when a score of a completed match is deleted and when a match
 * is reopened (KAN-60).
 *
 * @returns the match_points row that was removed, or null when the match had none
 */
async function reverseMatchCompletion(client, matchId) {
  const mpResult = await client.query(
    `SELECT mp.*, m.tournament_id, m.winner_team_id, m.forfeited_by_team_id,
            (t.config #>> '{sessions,games_per_session}')::int AS games_per_session
     FROM match_points mp
     JOIN matches m ON m.id = mp.match_id
     JOIN tournaments t ON t.id = m.tournament_id
     WHERE mp.match_id = $1`,
    [matchId]
  );
  if (mpResult.rows.length === 0) return null;

  const mp = mpResult.rows[0];
  const maxPtsPerMatch = mp.games_per_session + 1;
  const sides = [
    [mp.home_team_id, mp.home_total_points, mp.winner_team_id === mp.home_team_id, mp.winner_team_id === mp.away_team_id],
    [mp.away_team_id, mp.away_total_points, mp.winner_team_id === mp.away_team_id, mp.winner_team_id === mp.home_team_id],
  ];

  // A forfeit added no pins (KAN-61), whatever scores the match holds.
  const forfeit = mp.forfeited_by_team_id ? 1 : 0;

  for (const [teamId, points, won, lost] of sides) {
    const scoreResult = await client.query(
      'SELECT COALESCE(SUM(score), 0)::INTEGER AS total FROM scores WHERE match_id = $1 AND team_id = $2',
      [matchId, teamId]
    );
    const pins = forfeit ? 0 : scoreResult.rows[0].total;
    // Average and points percentage are recomputed over the remaining matches; the
    // average only over those actually bowled.
    await client.query(
      `UPDATE team_statistics
       SET total_matches_played = GREATEST(0, total_matches_played - 1),
           matches_won      = GREATEST(0, matches_won - $3),
           matches_lost     = GREATEST(0, matches_lost - $4),
           total_team_score = GREATEST(0, total_team_score - $5),
           total_points     = GREATEST(0, total_points - $6),
           forfeit_matches  = GREATEST(0, forfeit_matches - $8),
           team_average     = CASE WHEN (total_matches_played - 1 - (forfeit_matches - $8)) > 0
             THEN ROUND((total_team_score - $5)::DECIMAL / (total_matches_played - 1 - (forfeit_matches - $8)), 2)
             ELSE 0 END,
           points_percentage = CASE WHEN total_matches_played > 1
             THEN ROUND(((total_points - $6)::DECIMAL / ((total_matches_played - 1) * $7)) * 100, 2)
             ELSE 0 END,
           last_updated     = CURRENT_TIMESTAMP
       WHERE team_id = $1 AND tournament_id = $2`,
      [teamId, mp.tournament_id, won ? 1 : 0, lost ? 1 : 0,
       pins, points, maxPtsPerMatch, forfeit]
    );
  }

  await client.query('DELETE FROM match_points WHERE match_id = $1', [matchId]);
  await client.query(
    `UPDATE matches SET status = 'in_progress', winner_team_id = NULL, forfeited_by_team_id = NULL,
       updated_at = CURRENT_TIMESTAMP
     WHERE id = $1`,
    [matchId]
  );

  return mp;
}

/**
 * Auto-transitions session status based on its matches.
 * Only moves forward: scheduled → active → completed.
 * Never overrides 'cancelled'. Postponed and cancelled matches don't hold the session
 * open (KAN-59): it completes once every other match is completed, if at least one is.
 * A postponed match played later completes on its own and counts from then on.
 */
async function tryTransitionSession(client, sessionId) {
  const statusResult = await client.query(
    'SELECT status FROM tournament_sessions WHERE id = $1',
    [sessionId]
  );
  if (statusResult.rows.length === 0) return;

  const currentStatus = statusResult.rows[0].status;
  if (currentStatus === 'cancelled' || currentStatus === 'completed') return;

  const matchStats = await client.query(
    `SELECT
       COUNT(*) FILTER (WHERE status IN ('scheduled', 'in_progress')) AS pending,
       COUNT(*) FILTER (WHERE status = 'completed') AS completed,
       COUNT(*) FILTER (WHERE status = 'in_progress') AS in_progress
     FROM matches
     WHERE session_id = $1`,
    [sessionId]
  );

  const { pending, completed, in_progress } = matchStats.rows[0];
  const pendingNum = parseInt(pending);
  const completedNum = parseInt(completed);
  const inProgressNum = parseInt(in_progress);

  if (completedNum > 0 && pendingNum === 0) {
    await client.query(
      "UPDATE tournament_sessions SET status = 'completed' WHERE id = $1",
      [sessionId]
    );

    // Recalculate handicaps for all players who scored in this session,
    // including subs who didn't play all games_per_session games.
    // The trigger only fires for players with a full set of games,
    // so partial-session players would otherwise be missed.
    // Wrapped in a savepoint so a failure doesn't abort the outer transaction.
    try {
      await client.query('SAVEPOINT recalc_hdcp');
      await recalculateSessionHandicaps(client, sessionId);
      await client.query('RELEASE SAVEPOINT recalc_hdcp');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT recalc_hdcp');
      logger.error({ err, sessionId }, 'Failed to recalculate session handicaps');
    }
  } else if (currentStatus === 'scheduled' && inProgressNum > 0) {
    await client.query(
      "UPDATE tournament_sessions SET status = 'active' WHERE id = $1",
      [sessionId]
    );
  }
}

/**
 * Recalculates handicaps for every player who scored in a session,
 * regardless of how many games they played. This catches substitutes
 * who the trigger skips because they have fewer than games_per_session scores.
 */
async function recalculateSessionHandicaps(client, sessionId) {
  // Get tournament info for this session
  const sessResult = await client.query(
    `SELECT ts.tournament_id, t.schedule_type, t.config
     FROM tournament_sessions ts
     JOIN tournaments t ON ts.tournament_id = t.id
     WHERE ts.id = $1`,
    [sessionId]
  );
  if (sessResult.rows.length === 0) return;

  const { tournament_id: tournamentId, schedule_type: scheduleType, config } = sessResult.rows[0];
  const isOpen = scheduleType === 'open';
  const matchFilter = isOpen ? 'AND match_id IS NULL' : 'AND match_id IS NOT NULL';

  // Every player who scored in this session, with their tier and handicap origin (KAN-56).
  const playersResult = await client.query(
    `SELECT DISTINCT s.player_id, s.team_id, tp.category, tp.handicap_origin, tp.starting_handicap
     FROM scores s
     LEFT JOIN tournament_players tp
       ON tp.tournament_id = s.tournament_id AND tp.player_id = s.player_id
     WHERE s.session_id = $1 ${matchFilter}`,
    [sessionId]
  );

  if (playersResult.rows.length === 0) return;

  for (const { player_id: playerId, team_id: teamId,
               category, handicap_origin: origin, starting_handicap: starting } of playersResult.rows) {
    // Aggregate all tournament scores for this player
    const agg = await client.query(
      `SELECT COUNT(DISTINCT session_id) AS sessions,
              COALESCE(SUM(score), 0)     AS total_pins,
              COUNT(*)                     AS total_games
       FROM scores
       WHERE tournament_id = $1
         AND player_id = $2
         ${matchFilter}`,
      [tournamentId, playerId]
    );

    const { sessions, total_pins: totalPins, total_games: totalGames } = agg.rows[0];
    const gamesNum = parseInt(totalGames);
    if (gamesNum === 0) continue;

    const pinsNum = parseInt(totalPins);
    const sessionsNum = parseInt(sessions);
    const avg = Math.round((pinsNum / gamesNum) * 100) / 100;

    // Handicap by tier and origin, from the same SQL function the trigger uses (KAN-56).
    const hdcpResult = await client.query(
      'SELECT compute_player_handicap($1::jsonb, $2, $3, $4, $5, $6) AS hdcp',
      [config, category, origin, starting, avg, gamesNum]
    );
    const hdcp = hdcpResult.rows[0].hdcp;

    // Highest game
    const hgResult = await client.query(
      `SELECT COALESCE(MAX(score), 0) AS highest_game
       FROM scores
       WHERE tournament_id = $1 AND player_id = $2 ${matchFilter}`,
      [tournamentId, playerId]
    );

    // Highest series (sum per session)
    const hsResult = await client.query(
      `SELECT COALESCE(MAX(session_total), 0) AS highest_series
       FROM (
         SELECT session_id, SUM(score) AS session_total
         FROM scores
         WHERE tournament_id = $1 AND player_id = $2 ${matchFilter}
         GROUP BY session_id
       ) sub`,
      [tournamentId, playerId]
    );

    await client.query(
      `INSERT INTO player_statistics (
         player_id, tournament_id, team_id,
         games_played, total_pins, current_average,
         highest_game, highest_series,
         matches_played, current_handicap, last_updated
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP)
       ON CONFLICT (player_id, tournament_id, team_id) DO UPDATE SET
         games_played     = $4,
         total_pins       = $5,
         current_average  = $6,
         highest_game     = $7,
         highest_series   = $8,
         matches_played   = $9,
         current_handicap = $10,
         last_updated     = CURRENT_TIMESTAMP`,
      [
        playerId, tournamentId, teamId,
        gamesNum, pinsNum, avg,
        parseInt(hgResult.rows[0].highest_game),
        parseInt(hsResult.rows[0].highest_series),
        sessionsNum, hdcp,
      ]
    );
  }

  logger.info({ sessionId, playerCount: playersResult.rows.length }, 'Recalculated session handicaps');
}

module.exports = {
  tryStartMatch,
  tryCompleteMatch,
  forfeitMatch,
  reverseMatchCompletion,
  tryTransitionSession,
  recalculateSessionHandicaps,
};
