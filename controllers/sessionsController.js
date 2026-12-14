// controllers/sessionsController.js
// Flat session endpoints — tournamentId comes from body/query instead of URL params.
const { query, withTransaction } = require('../config/database');
const { ConflictError, ValidationError, missingReference, notFound } = require('../utils/errors');
const { toDateOnly } = require('../utils/dates');
const { toCamelCase } = require('../utils/helpers');
const { recalculateSessionHandicaps } = require('../utils/matchLifecycle');
const logger = require('../config/logger');

// A session moves scheduled → active → completed, and may be cancelled while not yet
// completed (KAN-57). Any other change (e.g. completed → scheduled) is rejected.
const ALLOWED_SESSION_TRANSITIONS = {
  scheduled: ['active', 'cancelled'],
  active: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

const createSession = async (req, res, next) => {
  try {
    const { tournamentId, sessionNumber, sessionName, sessionDate, notes } = req.body;

    if (!tournamentId || !sessionNumber || !sessionDate) {
      throw new ValidationError('tournamentId, sessionNumber, and sessionDate are required');
    }

    const payload = await withTransaction(async (client) => {
      const tournamentResult = await client.query('SELECT id FROM tournaments WHERE id = $1', [tournamentId]);
      if (tournamentResult.rows.length === 0) throw missingReference('Tournament');

      const existingResult = await client.query(
        'SELECT id FROM tournament_sessions WHERE tournament_id = $1 AND session_number = $2',
        [tournamentId, parseInt(sessionNumber)]
      );
      if (existingResult.rows.length > 0) throw new ConflictError('Session number already exists for this tournament', 'SESSION_NUMBER_TAKEN');

      const result = await client.query(
        `INSERT INTO tournament_sessions (tournament_id, session_number, session_name, session_date, notes)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [tournamentId, parseInt(sessionNumber), sessionName || `Session ${sessionNumber}`, toDateOnly(sessionDate, 'sessionDate'), notes || null]
      );

      return toCamelCase(result.rows[0]);
    });
    res.status(201).json(payload);
  } catch (error) {
    next(error);
  }
};

const getSessions = async (req, res, next) => {
  try {
    const { tournamentId } = req.query;
    if (!tournamentId) throw new ValidationError('tournamentId query param is required');

    const tournamentResult = await query('SELECT id FROM tournaments WHERE id = $1', [tournamentId]);
    if (tournamentResult.rows.length === 0) throw notFound('Tournament');

    const sessionsResult = await query(
      `SELECT ls.*,
              COUNT(m.id) as match_count,
              COUNT(CASE WHEN m.status = 'completed' THEN 1 END) as completed_matches,
              COUNT(CASE WHEN m.status = 'scheduled' THEN 1 END) as scheduled_matches,
              COUNT(CASE WHEN m.status = 'in_progress' THEN 1 END) as in_progress_matches
       FROM tournament_sessions ls
       LEFT JOIN matches m ON ls.id = m.session_id
       WHERE ls.tournament_id = $1
       GROUP BY ls.id
       ORDER BY ls.session_number`,
      [tournamentId]
    );

    const enriched = sessionsResult.rows.map(session => ({
      ...toCamelCase(session),
      matchCount: parseInt(session.match_count),
      completedMatches: parseInt(session.completed_matches),
      scheduledMatches: parseInt(session.scheduled_matches),
      inProgressMatches: parseInt(session.in_progress_matches),
      isComplete: parseInt(session.match_count) > 0 && parseInt(session.completed_matches) === parseInt(session.match_count)
    }));

    res.json(enriched);
  } catch (error) {
    next(error);
  }
};

const updateSessionStatus = async (req, res, next) => {
  try {
    const { status } = req.body;

    if (!['scheduled', 'active', 'completed', 'cancelled'].includes(status)) {
      throw new ValidationError('Invalid status');
    }

    const payload = await withTransaction(async (client) => {
      const current = await client.query(
        'SELECT status FROM tournament_sessions WHERE id = $1 FOR UPDATE',
        [req.params.id]
      );
      if (current.rows.length === 0) throw notFound('Session');

      const from = current.rows[0].status;
      if (!ALLOWED_SESSION_TRANSITIONS[from].includes(status)) {
        throw new ConflictError(
          `A ${from} session can't be changed to ${status}`,
          'INVALID_SESSION_TRANSITION',
          { from, to: status }
        );
      }

      const result = await client.query(
        'UPDATE tournament_sessions SET status = $1 WHERE id = $2 RETURNING *',
        [status, req.params.id]
      );

      // Completing a session recalculates handicaps for everyone who scored in it,
      // the same as auto-completion (matchLifecycle.tryTransitionSession). A SAVEPOINT
      // keeps a recalc failure from aborting the status change.
      if (status === 'completed') {
        try {
          await client.query('SAVEPOINT recalc_hdcp');
          await recalculateSessionHandicaps(client, req.params.id);
          await client.query('RELEASE SAVEPOINT recalc_hdcp');
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT recalc_hdcp');
          logger.error({ err, sessionId: req.params.id }, 'Failed to recalculate session handicaps on manual completion');
        }
      }

      return toCamelCase(result.rows[0]);
    });

    res.json(payload);
  } catch (error) {
    next(error);
  }
};

// PUT /sessions/:id: fix a scheduled session's name, date or notes.
const updateSession = async (req, res, next) => {
  try {
    const { sessionName, sessionDate, notes } = req.body;
    if (sessionName === undefined && sessionDate === undefined && notes === undefined) {
      throw new ValidationError('Provide at least one of sessionName, sessionDate, notes');
    }

    const payload = await withTransaction(async (client) => {
      const current = await client.query('SELECT status FROM tournament_sessions WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (current.rows.length === 0) throw notFound('Session');
      if (current.rows[0].status !== 'scheduled') {
        throw new ConflictError('Only a scheduled session can be edited', 'SESSION_NOT_SCHEDULED');
      }

      const sets = [];
      const params = [];
      let i = 1;
      if (sessionName !== undefined) { sets.push(`session_name = $${i++}`); params.push(sessionName); }
      if (sessionDate !== undefined) { sets.push(`session_date = $${i++}`); params.push(toDateOnly(sessionDate, 'sessionDate')); }
      if (notes !== undefined) { sets.push(`notes = $${i++}`); params.push(notes); }
      params.push(req.params.id);

      const result = await client.query(
        `UPDATE tournament_sessions SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`,
        params
      );
      // Rescheduling a session moves its matches with it (KAN-59). A scheduled session's
      // matches haven't started; a postponed one keeps the date it was moved to.
      if (sessionDate !== undefined) {
        await client.query(
          `UPDATE matches SET match_date = $1, updated_at = CURRENT_TIMESTAMP
           WHERE session_id = $2 AND status = 'scheduled'`,
          [toDateOnly(sessionDate, 'sessionDate'), req.params.id]
        );
      }
      return toCamelCase(result.rows[0]);
    });
    res.json(payload);
  } catch (error) {
    next(error);
  }
};

// DELETE /sessions/:id: remove a session created by mistake. Refused once it has
// scores (they would cascade) or matches (they would be orphaned, FK SET NULL).
const deleteSession = async (req, res, next) => {
  try {
    await withTransaction(async (client) => {
      const current = await client.query('SELECT id FROM tournament_sessions WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (current.rows.length === 0) throw notFound('Session');

      const scores = await client.query('SELECT 1 FROM scores WHERE session_id = $1 LIMIT 1', [req.params.id]);
      if (scores.rows.length > 0) {
        throw new ConflictError("A session with recorded scores can't be deleted", 'SESSION_HAS_SCORES');
      }
      const matches = await client.query('SELECT 1 FROM matches WHERE session_id = $1 LIMIT 1', [req.params.id]);
      if (matches.rows.length > 0) {
        throw new ConflictError('Delete the schedule before removing a session with matches', 'SESSION_HAS_MATCHES');
      }

      await client.query('DELETE FROM tournament_sessions WHERE id = $1', [req.params.id]);
    });
    res.status(204).send();
  } catch (error) {
    next(error);
  }
};

module.exports = { createSession, getSessions, updateSessionStatus, updateSession, deleteSession };
