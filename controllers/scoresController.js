// controllers/scoresController.js
// Unified score CRUD for both 'open' and 'paired' tournament formats.
// All endpoints are session-scoped: /tournaments/:tournamentId/sessions/:sessionNumber/scores
// For paired format, the match is resolved internally from teamId + session.
const { query, withTransaction } = require('../config/database');
const { ConflictError, NotFoundError, ValidationError, missingReference, notFound } = require('../utils/errors');
const { validateScore } = require('../utils/helpers');
const { tryStartMatch, tryCompleteMatch, tryTransitionSession } = require('../utils/matchLifecycle');
const { assertEligible } = require('../utils/eligibility');

// ── Shared helpers ────────────────────────────────────────────────────────────

// fromBody: the flat routes take tournamentId/sessionNumber from the body (shimmed into
// req.params). An unknown one there is an invalid reference (400); on the nested routes
// and in query strings it is the URL's resource (404).
async function lookupTournamentAndSession(tournamentId, sessionNumber, fromBody = false) {
  const missing = resource => (fromBody ? missingReference(resource) : notFound(resource));
  const tournamentResult = await query(
    `SELECT id, league_id, schedule_type,
            (config #>> '{sessions,games_per_session}')::int AS games_per_session,
            (config #>> '{sessions,lineup_size}')::int AS lineup_size
     FROM tournaments WHERE id = $1`,
    [tournamentId]
  );
  if (tournamentResult.rows.length === 0) throw missing('Tournament');
  const tournament = tournamentResult.rows[0];

  const sessionResult = await query(
    'SELECT id FROM tournament_sessions WHERE tournament_id = $1 AND session_number = $2',
    [tournamentId, sessionNumber]
  );
  if (sessionResult.rows.length === 0) throw missing('Session');

  return { tournament, sessionId: sessionResult.rows[0].id };
}

async function resolveMatch(client, sessionId, teamId) {
  const result = await client.query(
    `SELECT id, home_team_id, away_team_id
     FROM matches
     WHERE session_id = $1 AND (home_team_id = $2 OR away_team_id = $2)`,
    [sessionId, teamId]
  );
  if (result.rows.length === 0) {
    throw new ConflictError('No match found for this team in the specified session', 'NO_MATCH_FOR_TEAM');
  }
  return result.rows[0];
}

// The handicap to apply to a player's games this session. Once the player has a
// current_handicap it's used as-is (the trigger keeps it in step with their tier and
// origin). For their first series it depends on their handicap origin (KAN-56):
// carried_over starts at starting_handicap; new is handicapped from this very series
// (so the first series isn't scratch); anything else starts at scratch (0).
// `db` is a pool or a transaction client.
async function handicapForSubmission(db, { tournamentId, playerId, seriesScores }) {
  const stats = await db.query(
    'SELECT current_handicap FROM player_statistics WHERE player_id = $1 AND tournament_id = $2',
    [playerId, tournamentId]
  );
  if (stats.rows.length > 0) return stats.rows[0].current_handicap;

  const tp = await db.query(
    'SELECT category, handicap_origin, starting_handicap FROM tournament_players WHERE tournament_id = $1 AND player_id = $2',
    [tournamentId, playerId]
  );
  const row = tp.rows[0];
  if (!row) return 0;
  if (row.handicap_origin === 'carried_over' && row.starting_handicap !== null) {
    return row.starting_handicap;
  }
  if (row.handicap_origin === 'new') {
    const avg = seriesScores.reduce((sum, g) => sum + g, 0) / seriesScores.length;
    const res = await db.query(
      'SELECT compute_player_handicap((SELECT config FROM tournaments WHERE id = $1), $2, $3, NULL, $4, $5) AS hdcp',
      [tournamentId, row.category, 'new', avg, seriesScores.length]
    );
    return res.rows[0].hdcp;
  }
  return 0;
}

// A completed match's points are frozen: its scores change only after it is reopened
// (KAN-63, reopen in KAN-60).
function assertMatchOpen(match) {
  if (match.status === 'completed') {
    throw new ConflictError(
      `The match is completed; reopen it with POST /api/matches/${match.id}/reopen to correct its scores`,
      'MATCH_COMPLETED',
      { matchId: match.id }
    );
  }
}

// Handicap recalculation is handled entirely by the DB trigger trg_recalculate_hdcp
// (migration 015). It fires AFTER INSERT, UPDATE, and DELETE on scores for open-format rows.

// ── POST /tournaments/:tournamentId/sessions/:sessionNumber/scores ──────────

const submitScore = async (req, res, next) => {
  const { tournamentId, sessionNumber } = req.params;
  const { playerId, teamId, scores } = req.body;

  if (!playerId || !Array.isArray(scores) || scores.length === 0) {
    throw new ValidationError('playerId and scores[] are required');
  }

  if (scores.some(s => !validateScore(s))) {
    throw new ValidationError('Scores must be between 0 and 300');
  }

  try {
    const { tournament, sessionId } = await lookupTournamentAndSession(tournamentId, sessionNumber, req.scopeFromBody);
    const { schedule_type, games_per_session, lineup_size } = tournament;

    if (scores.length !== games_per_session) {
      throw new ValidationError(`Expected ${games_per_session} scores, got ${scores.length}`);
    }

    // A suspended or banned player can't bowl in the league (KAN-45).
    await assertEligible({ query }, playerId, tournament.league_id);

    // ── Open format ──────────────────────────────────────────────────────────
    if (schedule_type === 'open') {
      const playerResult = await query('SELECT id FROM players WHERE id = $1', [playerId]);
      if (playerResult.rows.length === 0) {
        throw missingReference('Player');
      }
      // Every score has a team and a roster row (KAN-75); individuals enter as solo teams.
      if (!teamId) {
        throw new ValidationError('teamId is required (individual entrants are registered as solo teams)');
      }
      const onRoster = await query(
        `SELECT 1 FROM team_players
         WHERE player_id = $1 AND team_id = $2 AND tournament_id = $3 AND is_active = true LIMIT 1`,
        [playerId, teamId, tournamentId]
      );
      if (onRoster.rows.length === 0) {
        throw new ConflictError('Player is not an active member of this team in this tournament', 'PLAYER_NOT_ON_ROSTER');
      }

      const existingResult = await query(
        'SELECT id FROM scores WHERE session_id = $1 AND player_id = $2 AND match_id IS NULL LIMIT 1',
        [sessionId, playerId]
      );
      if (existingResult.rows.length > 0) {
        throw new ConflictError('Score already recorded for this player in this session', 'SCORE_ALREADY_RECORDED');
      }

      const handicapApplied = await handicapForSubmission({ query }, { tournamentId, playerId, seriesScores: scores });

      let firstRow;
      await withTransaction(async (client) => {
        for (let i = 0; i < games_per_session; i++) {
          const r = await client.query(
            `INSERT INTO scores
               (session_id, tournament_id, player_id, team_id, match_id,
                game_number, score, handicap_applied)
             VALUES ($1, $2, $3, $4, NULL, $5, $6, $7)
             RETURNING *`,
            [sessionId, tournamentId, playerId, teamId,
             i + 1, scores[i], handicapApplied]
          );
          if (i === 0) firstRow = r.rows[0];
        }
      });

      const rawTotal = scores.reduce((s, g) => s + g, 0);
      const totalPins = rawTotal + handicapApplied * games_per_session;

      return res.status(201).json({
        id: firstRow.id,
        tournamentId,
        sessionId,
        sessionNumber: parseInt(sessionNumber),
        matchId: null,
        playerId,
        teamId: teamId || null,
        scores,
        handicapApplied,
        totalPins,
        sessionAverage: rawTotal / games_per_session,
        recordedAt: firstRow.recorded_at
      });
    }

    // ── Paired format ────────────────────────────────────────────────────────
    if (!teamId) {
      throw new ValidationError('teamId is required for paired format tournaments');
    }

    let responsePayload;


    await withTransaction(async (client) => {
      const match = await resolveMatch(client, sessionId, teamId);

      const playerResult = await client.query('SELECT id FROM players WHERE id = $1', [playerId]);
      if (playerResult.rows.length === 0) {
        throw missingReference('Player');
      }

      // Validate that the scored player is an active member of this team
      const rosterCheck = await client.query(
        `SELECT 1 FROM team_players
         WHERE player_id = $1 AND team_id = $2 AND tournament_id = $3 AND is_active = true
         LIMIT 1`,
        [playerId, teamId, tournamentId]
      );
      if (rosterCheck.rows.length === 0) {
        throw new ConflictError('Player is not an active member of this team in this tournament', 'PLAYER_NOT_ON_ROSTER');
      }

      const existing = await client.query(
        'SELECT id FROM scores WHERE match_id = $1 AND player_id = $2 LIMIT 1',
        [match.id, playerId]
      );
      if (existing.rows.length > 0) {
        throw new ConflictError('Score already recorded for this player in this session', 'SCORE_ALREADY_RECORDED');
      }

      const handicapApplied = await handicapForSubmission(client, { tournamentId, playerId, seriesScores: scores });

      let firstRow;
      for (let i = 0; i < games_per_session; i++) {
        const r = await client.query(
          `INSERT INTO scores
             (session_id, tournament_id, player_id, team_id, match_id,
              game_number, score, handicap_applied)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING *`,
          [sessionId, tournamentId, playerId, teamId, match.id,
           i + 1, scores[i], handicapApplied]
        );
        if (i === 0) firstRow = r.rows[0];
      }

      // Player statistics (games, pins, average) handled by DB trigger (trg_recalculate_hdcp)

      // Auto-transition match and session status
      await tryStartMatch(client, match.id);
      const { matchCompleted } = await tryCompleteMatch(client, match.id, tournamentId, games_per_session, lineup_size);
      await tryTransitionSession(client, sessionId);

      const rawTotal = scores.reduce((s, g) => s + g, 0);
      const totalPins = rawTotal + handicapApplied * games_per_session;
      responsePayload = {
        id: firstRow.id,
        tournamentId,
        sessionId,
        sessionNumber: parseInt(sessionNumber),
        matchId: match.id,
        playerId,
        teamId,
        scores,
        handicapApplied,
        totalPins,
        sessionAverage: rawTotal / games_per_session,
        matchCompleted,
        recordedAt: firstRow.recorded_at
      };
    });

    return res.status(201).json(responsePayload);
  } catch (error) {
    if (error.code === '23505') return next(new ConflictError('Score already recorded for this player in this session', 'SCORE_ALREADY_RECORDED'));
    next(error);
  }
};

// ── GET /tournaments/:tournamentId/sessions/:sessionNumber/scores ───────────

const getScores = async (req, res, next) => {
  const { tournamentId, sessionNumber } = req.params;

  try {
    const tournamentResult = await query(
      'SELECT id, schedule_type FROM tournaments WHERE id = $1',
      [tournamentId]
    );
    if (tournamentResult.rows.length === 0) {
      throw notFound('Tournament');
    }
    const { schedule_type } = tournamentResult.rows[0];

    if (schedule_type === 'open') {
      const result = await query(
        `SELECT
           s.player_id,
           p.name                                               AS player_name,
           s.team_id,
           t.name                                               AS team_name,
           MAX(s.handicap_applied)                             AS handicap_applied,
           SUM(s.pins_with_hdcp)                               AS total_pins,
           ROUND(SUM(s.score)::DECIMAL / COUNT(*), 2)          AS session_average,
           MIN(s.recorded_at)                                  AS recorded_at,
           ARRAY_AGG(s.score ORDER BY s.game_number)           AS scores
         FROM   scores s
         JOIN   tournament_sessions ls ON s.session_id  = ls.id
         JOIN   players          p  ON s.player_id  = p.id
         LEFT JOIN teams         t  ON s.team_id    = t.id
         WHERE  s.tournament_id  = $1
           AND  ls.session_number = $2
           AND  s.match_id IS NULL
         GROUP BY s.player_id, p.name, s.team_id, t.name
         ORDER BY total_pins DESC`,
        [tournamentId, sessionNumber]
      );

      return res.json(result.rows.map(row => ({
        tournamentId,
        sessionNumber: parseInt(sessionNumber),
        playerId: row.player_id,
        playerName: row.player_name,
        teamId: row.team_id,
        teamName: row.team_name,
        scores: row.scores.map(Number),
        handicapApplied: row.handicap_applied,
        totalPins: parseInt(row.total_pins),
        sessionAverage: parseFloat(row.session_average),
        recordedAt: row.recorded_at
      })));
    }

    // Paired format
    const result = await query(
      `SELECT
         s.player_id,
         p.name                                               AS player_name,
         s.team_id,
         t.name                                               AS team_name,
         s.match_id,
         MAX(s.handicap_applied)                             AS handicap_applied,
         MIN(s.recorded_at)                                  AS recorded_at,
         ARRAY_AGG(s.score ORDER BY s.game_number)           AS scores
       FROM   scores s
       JOIN   tournament_sessions ls ON s.session_id  = ls.id
       JOIN   players          p  ON s.player_id  = p.id
       JOIN   teams             t  ON s.team_id   = t.id
       WHERE  s.tournament_id   = $1
         AND  ls.session_number = $2
         AND  s.match_id IS NOT NULL
       GROUP BY s.player_id, p.name, s.team_id, t.name, s.match_id
       ORDER BY t.name, p.name`,
      [tournamentId, sessionNumber]
    );

    return res.json(result.rows.map(row => ({
      tournamentId,
      sessionNumber: parseInt(sessionNumber),
      matchId: row.match_id,
      playerId: row.player_id,
      playerName: row.player_name,
      teamId: row.team_id,
      teamName: row.team_name,
      scores: row.scores.map(Number),
      handicapApplied: row.handicap_applied,
      recordedAt: row.recorded_at
    })));
  } catch (error) {
    next(error);
  }
};

// ── PUT /tournaments/:tournamentId/sessions/:sessionNumber/scores/:playerId ─

const updateScore = async (req, res, next) => {
  const { tournamentId, sessionNumber, playerId } = req.params;
  const { teamId, scores } = req.body;

  if (!Array.isArray(scores) || scores.length === 0) {
    throw new ValidationError('scores[] is required');
  }

  if (scores.some(s => !validateScore(s))) {
    throw new ValidationError('Scores must be between 0 and 300');
  }

  try {
    const { tournament, sessionId } = await lookupTournamentAndSession(tournamentId, sessionNumber, req.scopeFromBody);
    const { schedule_type, games_per_session, lineup_size } = tournament;

    if (scores.length !== games_per_session) {
      throw new ValidationError(`Expected ${games_per_session} scores, got ${scores.length}`);
    }

    let responsePayload;

    await withTransaction(async (client) => {
      if (schedule_type === 'open') {
        // ── Open format ────────────────────────────────────────────────────
        const existing = await client.query(
          'SELECT id, team_id FROM scores WHERE session_id = $1 AND player_id = $2 AND match_id IS NULL LIMIT 1',
          [sessionId, playerId]
        );
        if (existing.rows.length === 0) {
          throw new NotFoundError('No scores found for this player in this session', 'SCORE_NOT_FOUND');
        }
        const resolvedTeamId = existing.rows[0].team_id;
        // A correction made for a team only touches that team's scores.
        if (teamId && resolvedTeamId !== teamId) {
          throw new NotFoundError('No scores found for this player in this session', 'SCORE_NOT_FOUND');
        }

        let updatedRow;
        for (let i = 0; i < games_per_session; i++) {
          const r = await client.query(
            `UPDATE scores SET score = $1, recorded_at = CURRENT_TIMESTAMP
             WHERE session_id = $2 AND player_id = $3 AND game_number = $4 AND match_id IS NULL
             RETURNING *`,
            [scores[i], sessionId, playerId, i + 1]
          );
          if (i === 0) updatedRow = r.rows[0];
        }

        // Handicap recalculation handled by DB trigger (trg_recalculate_hdcp)

        const rawTotal = scores.reduce((s, g) => s + g, 0);
        responsePayload = {
          tournamentId,
          sessionId,
          sessionNumber: parseInt(sessionNumber),
          matchId: null,
          playerId,
          scores,
          totalPins: rawTotal,
          sessionAverage: rawTotal / games_per_session,
          recordedAt: updatedRow.recorded_at
        };
      } else {
        // ── Paired format ──────────────────────────────────────────────────
        if (!teamId) {
          throw new ValidationError('teamId is required for paired format tournaments');
        }

        const matchResult = await client.query(
          `SELECT m.*, (t.config #>> '{sessions,games_per_session}')::int AS games_per_session
           FROM matches m
           JOIN tournaments t ON m.tournament_id = t.id
           WHERE m.session_id = $1 AND (m.home_team_id = $2 OR m.away_team_id = $2)`,
          [sessionId, teamId]
        );
        if (matchResult.rows.length === 0) {
          throw new ConflictError('No match found for this team in the specified session', 'NO_MATCH_FOR_TEAM');
        }
        const match = matchResult.rows[0];

        const oldResult = await client.query(
          'SELECT game_number, score, team_id FROM scores WHERE match_id = $1 AND player_id = $2 AND team_id = $3 ORDER BY game_number',
          [match.id, playerId, teamId]
        );
        if (oldResult.rows.length === 0) {
          throw new NotFoundError('No scores found for this player in this match', 'SCORE_NOT_FOUND');
        }
        assertMatchOpen(match);

        const newTotal = scores.reduce((s, g) => s + g, 0);

        for (let i = 0; i < games_per_session; i++) {
          await client.query(
            `UPDATE scores SET score = $1, recorded_at = CURRENT_TIMESTAMP
             WHERE match_id = $2 AND player_id = $3 AND team_id = $4 AND game_number = $5`,
            [scores[i], match.id, playerId, teamId, i + 1]
          );
        }

        // Player statistics handled by DB trigger (trg_recalculate_hdcp)

        // A full score set (e.g. after a reopen, KAN-60) completes the match as usual.
        await tryCompleteMatch(client, match.id, tournamentId, games_per_session, lineup_size);
        await tryTransitionSession(client, sessionId);

        responsePayload = {
          tournamentId,
          sessionId,
          sessionNumber: parseInt(sessionNumber),
          matchId: match.id,
          playerId,
          teamId,
          scores,
          totalPins: newTotal,
          sessionAverage: newTotal / games_per_session,
        };
      }
    });

    return res.json(responsePayload);
  } catch (error) {
    next(error);
  }
};

// ── DELETE /tournaments/:tournamentId/sessions/:sessionNumber/scores/:playerId

const deleteScore = async (req, res, next) => {
  const { tournamentId, sessionNumber, playerId } = req.params;
  const { teamId } = req.body;

  try {
    const { tournament, sessionId } = await lookupTournamentAndSession(tournamentId, sessionNumber, req.scopeFromBody);
    const { schedule_type, games_per_session, lineup_size } = tournament;

    await withTransaction(async (client) => {
      if (schedule_type === 'open') {
        // ── Open format ────────────────────────────────────────────────────
        const existing = await client.query(
          'SELECT id, team_id FROM scores WHERE session_id = $1 AND player_id = $2 AND match_id IS NULL LIMIT 1',
          [sessionId, playerId]
        );
        if (existing.rows.length === 0) {
          throw new NotFoundError('No scores found for this player in this session', 'SCORE_NOT_FOUND');
        }
        const resolvedTeamId = existing.rows[0].team_id;
        // A correction made for a team only touches that team's scores.
        if (teamId && resolvedTeamId !== teamId) {
          throw new NotFoundError('No scores found for this player in this session', 'SCORE_NOT_FOUND');
        }

        await client.query(
          'DELETE FROM scores WHERE session_id = $1 AND player_id = $2 AND match_id IS NULL',
          [sessionId, playerId]
        );

        // Handicap recalculation handled by DB trigger (trg_recalculate_hdcp)
      } else {
        // ── Paired format ──────────────────────────────────────────────────
        if (!teamId) {
          throw new ValidationError('teamId is required for paired format tournaments');
        }

        const matchResult = await client.query(
          `SELECT m.*
           FROM matches m
           WHERE m.session_id = $1 AND (m.home_team_id = $2 OR m.away_team_id = $2)`,
          [sessionId, teamId]
        );
        if (matchResult.rows.length === 0) {
          throw new ConflictError('No match found for this team in the specified session', 'NO_MATCH_FOR_TEAM');
        }
        const match = matchResult.rows[0];

        const oldResult = await client.query(
          'SELECT COUNT(*)::int AS games FROM scores WHERE match_id = $1 AND player_id = $2 AND team_id = $3',
          [match.id, playerId, teamId]
        );
        if (oldResult.rows[0].games === 0) {
          throw new NotFoundError('No scores found for this player in this match', 'SCORE_NOT_FOUND');
        }
        assertMatchOpen(match);

        // Player statistics handled by DB trigger (trg_recalculate_hdcp)

        await client.query(
          'DELETE FROM scores WHERE match_id = $1 AND player_id = $2 AND team_id = $3',
          [match.id, playerId, teamId]
        );
      }
    });

    return res.status(204).send();
  } catch (error) {
    next(error);
  }
};

module.exports = { submitScore, getScores, updateScore, deleteScore };
