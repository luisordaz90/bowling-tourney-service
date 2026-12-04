// controllers/tournamentController.js
// Tournament CRUD operations only.
const { query, withTransaction } = require('../config/database');
const { ConflictError, ValidationError, missingReference, notFound } = require('../utils/errors');
const { fromApi, deepMerge, resolve, assertValid } = require('../config/tournamentConfig');
const { toDateOnly } = require('../utils/dates');
const { toCamelCase } = require('../utils/helpers');

// Settings sent the pre-KAN-77 way: top-level fields and a snake_case scoringConfig.
// Still accepted (deprecated); mapped into the config shape.
function legacyConfig(body) {
  const { maxTeams, totalSessions, sessionType, lineupSize, gamesPerSession, hdcpBase, hdcpPercentage, scoringConfig } = body;
  const legacy = scoringConfig || {};
  const toInt = v => (v === undefined || v === null || v === '' ? undefined : parseInt(v, 10));
  const prune = obj => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
  return {
    sessions: prune({
      total: toInt(totalSessions),
      frequency: sessionType,
      games_per_session: toInt(legacy.games_per_session ?? gamesPerSession),
      lineup_size: toInt(lineupSize),
    }),
    registration: prune({ max_teams: toInt(maxTeams) }),
    handicap: prune({
      ...(legacy.handicap || {}),
      base_score: legacy.handicap?.base_score ?? toInt(hdcpBase),
      // The old hdcpPercentage was a fraction (0.9); whole percents (90) were stored
      // ×100 by mistake. Accept both.
      percentage: legacy.handicap?.percentage ?? (hdcpPercentage != null
        ? (parseFloat(hdcpPercentage) <= 1 ? Math.round(parseFloat(hdcpPercentage) * 100) : parseFloat(hdcpPercentage))
        : undefined),
    }),
    points: legacy.points || {},
  };
}

// The request's config: deprecated fields first, then `config` (camelCase) on top.
const requestConfig = body => deepMerge(legacyConfig(body), fromApi(body.config));

const createTournament = async (req, res, next) => {
  try {
    const { name, description, startDate, endDate, leagueId, scheduleType, rankingMethod, season, year } = req.body;

    if (!name || !startDate || !endDate || !leagueId) {
      throw new ValidationError('Name, start date, end date and league ID are required');
    }

    const leagueResult = await query('SELECT default_config FROM leagues WHERE id = $1', [leagueId]);
    if (leagueResult.rows.length === 0) {
      throw missingReference('League');
    }

    // System defaults ← league defaults ← request; stored fully resolved, so later
    // changes to the league's defaults never alter this tournament.
    const config = resolve(leagueResult.rows[0].default_config, requestConfig(req.body));

    const result = await query(
      `INSERT INTO tournaments (name, description, start_date, end_date, league_id,
                               schedule_type, ranking_method, config, season, year)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [name, description, toDateOnly(startDate, 'startDate'), toDateOnly(endDate, 'endDate'), leagueId,
       scheduleType || 'paired', rankingMethod || 'points',
       JSON.stringify(config),
       season || null, year != null ? parseInt(year) : null]
    );

    res.status(201).json(toCamelCase(result.rows[0]));
  } catch (error) {
    next(error);
  }
};

const getAllTournaments = async (req, res, next) => {
  try {
    const { leagueId } = req.query;
    let sql = `SELECT t.*,
              (SELECT COUNT(*) FROM tournament_sessions ts
               WHERE ts.tournament_id = t.id AND ts.status = 'completed')::int AS sessions_completed
       FROM tournaments t`;
    const params = [];
    if (leagueId) {
      params.push(leagueId);
      sql += ` WHERE t.league_id = $1`;
    }
    sql += ` ORDER BY t.created_at DESC`;
    const result = await query(sql, params);
    res.json(toCamelCase(result.rows));
  } catch (error) {
    next(error);
  }
};

const getTournamentById = async (req, res, next) => {
  try {
    const result = await query(
      `SELECT t.*,
              (SELECT COUNT(*) FROM tournament_sessions ts
               WHERE ts.tournament_id = t.id AND ts.status = 'completed')::int AS sessions_completed
       FROM tournaments t WHERE t.id = $1`,
      [req.params.id]
    );

    if (result.rows.length === 0) {
      throw notFound('Tournament');
    }

    res.json(toCamelCase(result.rows[0]));
  } catch (error) {
    next(error);
  }
};

const updateTournament = async (req, res, next) => {
  try {
    const { name, description, startDate, endDate, status, sessionsCompleted } = req.body;

    // Validate status if provided
    if (status && !['draft', 'active', 'completed', 'cancelled'].includes(status)) {
      throw new ValidationError('Invalid tournament status');
    }

    const updateFields = [];
    const updateValues = [];
    let paramCounter = 1;

    if (name !== undefined) {
      updateFields.push(`name = $${paramCounter++}`);
      updateValues.push(name);
    }
    if (description !== undefined) {
      updateFields.push(`description = $${paramCounter++}`);
      updateValues.push(description);
    }
    if (startDate !== undefined) {
      updateFields.push(`start_date = $${paramCounter++}`);
      updateValues.push(toDateOnly(startDate, 'startDate'));
    }
    if (endDate !== undefined) {
      updateFields.push(`end_date = $${paramCounter++}`);
      updateValues.push(toDateOnly(endDate, 'endDate'));
    }
    // Settings live in config. They can only change while the tournament is a draft;
    // resending the current values (as edit forms do) is not a change.
    const patch = requestConfig(req.body);
    const hasConfigInput = Object.values(patch).some(area => Object.keys(area).length > 0);
    if (hasConfigInput) {
      const current = await query('SELECT status, config FROM tournaments WHERE id = $1', [req.params.id]);
      if (current.rows.length === 0) throw notFound('Tournament');
      const merged = deepMerge(current.rows[0].config, patch);
      if (JSON.stringify(merged) !== JSON.stringify(deepMerge(current.rows[0].config))) {
        if (current.rows[0].status !== 'draft') {
          throw new ConflictError('Tournament settings can only be changed while the tournament is a draft', 'TOURNAMENT_NOT_DRAFT');
        }
        assertValid(merged);
        updateFields.push(`config = $${paramCounter++}`);
        updateValues.push(JSON.stringify(merged));
      }
    }
    if (status !== undefined) {
      updateFields.push(`status = $${paramCounter++}`);
      updateValues.push(status);
    }
    if (sessionsCompleted !== undefined) {
      updateFields.push(`sessions_completed = $${paramCounter++}`);
      updateValues.push(parseInt(sessionsCompleted));
    }

    if (updateFields.length === 0 && hasConfigInput) {
      // Only unchanged settings were sent: nothing to do
      const unchanged = await query('SELECT * FROM tournaments WHERE id = $1', [req.params.id]);
      return res.json(toCamelCase(unchanged.rows[0]));
    }
    if (updateFields.length === 0) {
      throw new ValidationError('No fields to update');
    }

    updateFields.push(`updated_at = CURRENT_TIMESTAMP`);
    updateValues.push(req.params.id);

    const result = await query(
      `UPDATE tournaments SET ${updateFields.join(', ')} WHERE id = $${paramCounter} RETURNING *`,
      updateValues
    );

    if (result.rows.length === 0) {
      throw notFound('Tournament');
    }

    res.json(toCamelCase(result.rows[0]));
  } catch (error) {
    next(error);
  }
};

const deleteTournament = async (req, res, next) => {
  try {
    await withTransaction(async (client) => {
      // Check if tournament exists
      const tournamentResult = await client.query('SELECT id FROM tournaments WHERE id = $1', [req.params.id]);

      if (tournamentResult.rows.length === 0) {
        throw notFound('Tournament');
      }

      // Delete tournament (cascade will handle related records)
      await client.query('DELETE FROM tournaments WHERE id = $1', [req.params.id]);
    });

    res.status(204).send();
  } catch (error) {
    next(error);
  }
};

module.exports = {
  createTournament,
  getAllTournaments,
  getTournamentById,
  updateTournament,
  deleteTournament
};
