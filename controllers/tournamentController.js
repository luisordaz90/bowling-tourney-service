// controllers/tournamentController.js
// Tournament CRUD operations only.
const { query, withTransaction } = require('../config/database');
const { parseScope, participationJoin, managedExpr, scopeCondition, withScopeFields } = require('../utils/scope');
const { freezeStandings } = require('./statisticsController');
const { ConflictError, ValidationError, missingReference, notFound } = require('../utils/errors');
const { SOLO, fromApi, deepMerge, resolve, assertValid } = require('../config/tournamentConfig');
const { rosterReadiness } = require('../utils/registrationRules');

const ENTRY_TYPES = ['team', 'solo'];
const SCHEDULE_TYPES = ['paired', 'open'];
const RANKING_METHODS = ['points', 'pins'];
const { toDateOnly } = require('../utils/dates');
const { toCamelCase, queryList } = require('../utils/helpers');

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

// A tournament row as the API returns it: camelCase, plus the deprecated top-level
// settings, read from config now that their columns are gone (KAN-78).
function tournamentResponse(row) {
  const { sessions = {}, registration = {}, handicap = null, points = null } = row.config || {};
  return toCamelCase({
    ...row,
    max_teams: registration.max_teams ?? null,
    total_sessions: sessions.total ?? null,
    session_type: sessions.frequency ?? null,
    lineup_size: sessions.lineup_size ?? null,
    scoring_config: { games_per_session: sessions.games_per_session ?? null, handicap, points },
  });
}

const createTournament = async (req, res, next) => {
  try {
    const { name, description, startDate, endDate, leagueId, scheduleType, rankingMethod, season, year } = req.body;
    const entryType = req.body.entryType ?? 'team';

    if (!name || !startDate || !endDate || !leagueId) {
      throw new ValidationError('Name, start date, end date and league ID are required');
    }
    if (!ENTRY_TYPES.includes(entryType)) {
      throw new ValidationError(`entryType must be one of ${ENTRY_TYPES.join(', ')}`);
    }

    const leagueResult = await query('SELECT default_config, status FROM leagues WHERE id = $1', [leagueId]);
    if (leagueResult.rows.length === 0) {
      throw missingReference('League');
    }
    if (leagueResult.rows[0].status === 'archived') {
      throw new ConflictError('An archived league cannot host new tournaments', 'LEAGUE_ARCHIVED');
    }

    // System defaults ← league defaults ← request; stored fully resolved, so later
    // changes to the league's defaults never alter this tournament.
    const config = resolve(leagueResult.rows[0].default_config, requestConfig(req.body), { entryType });

    const result = await query(
      `INSERT INTO tournaments (name, description, start_date, end_date, league_id,
                               schedule_type, ranking_method, entry_type, config, season, year)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [name, description, toDateOnly(startDate, 'startDate'), toDateOnly(endDate, 'endDate'), leagueId,
       scheduleType || 'paired', rankingMethod || 'points', entryType,
       JSON.stringify(config),
       season || null, year != null ? parseInt(year) : null]
    );

    res.status(201).json(tournamentResponse(result.rows[0]));
  } catch (error) {
    next(error);
  }
};

// ?scope=managed|playing narrows the list; every item says whether the caller manages
// the tournament's league and how they play in it (KAN-19, utils/scope.js).
const getAllTournaments = async (req, res, next) => {
  try {
    // Filters (KAN-20): leagueId and status take several values (repeat or comma-separate).
    const leagueIds = queryList(req.query.leagueId);
    const statuses = queryList(req.query.status);
    if (statuses.some(st => !TRANSITIONS[st])) {
      throw new ValidationError(`status must be one or more of ${Object.keys(TRANSITIONS).join(', ')}`);
    }
    const year = req.query.year === undefined ? undefined : Number(req.query.year);
    if (year !== undefined && !Number.isInteger(year)) throw new ValidationError('year must be an integer');
    const { season } = req.query;
    const scopes = parseScope(req.query.scope);

    const params = [];
    const managed = managedExpr(params, req.access, 'tour.league_id');
    const participation = participationJoin(params, req.access?.playerId, 't.id = tour.id');
    let sql = `SELECT tour.*,
              (SELECT COUNT(*) FROM tournament_sessions ts
               WHERE ts.tournament_id = tour.id AND ts.status = 'completed')::int AS sessions_completed,
              ${managed} AS managed, mp.*
       FROM tournaments tour ${participation}
       WHERE 1=1`;
    if (leagueIds.length) {
      params.push(leagueIds);
      sql += ` AND tour.league_id = ANY($${params.length}::uuid[])`;
    }
    if (statuses.length) {
      params.push(statuses);
      sql += ` AND tour.status = ANY($${params.length})`;
    }
    if (year !== undefined) {
      params.push(year);
      sql += ` AND tour.year = $${params.length}`;
    }
    if (season !== undefined) {
      params.push(season);
      sql += ` AND tour.season = $${params.length}`;
    }
    const inScope = scopeCondition(scopes, managed);
    if (inScope) sql += ` AND ${inScope}`;
    sql += ` ORDER BY tour.created_at DESC`;
    const result = await query(sql, params);
    res.json(result.rows.map(row => withScopeFields(row, tournamentResponse)));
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

    res.json(tournamentResponse(result.rows[0]));
  } catch (error) {
    next(error);
  }
};

// Allowed status changes (KAN-48). Completed and cancelled tournaments are final.
const TRANSITIONS = {
  draft: ['active', 'cancelled'],
  active: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

// Reasons a draft can't be activated yet; empty when it can.
async function activationProblems(tournament) {
  const [teams, sessions, otherActive] = await Promise.all([
    query("SELECT COUNT(*) AS n FROM tournament_teams WHERE tournament_id = $1 AND status <> 'withdrawn'", [tournament.id]),
    query('SELECT COUNT(*) AS n FROM tournament_sessions WHERE tournament_id = $1', [tournament.id]),
    query("SELECT id FROM tournaments WHERE league_id = $1 AND status = 'active' AND id <> $2", [tournament.league_id, tournament.id]),
  ]);
  const minTeams = tournament.schedule_type === 'paired' ? 2 : 1;
  const problems = [];
  if (teams.rows[0].n < minTeams) problems.push(`needs at least ${minTeams} registered team${minTeams > 1 ? 's' : ''}`);
  if (sessions.rows[0].n === 0) problems.push('needs at least one session (create sessions or generate the schedule)');
  if (otherActive.rows.length > 0) problems.push('the league already has an active tournament');
  // Every registered team needs a full roster with a captain (KAN-55)
  for (const { ready, reasons, name } of (await rosterReadiness({ query }, tournament.id)).values()) {
    if (!ready) problems.push(`team ${name} ${reasons.join(' and ')}`);
  }
  return problems;
}

// Reasons an active tournament can't be completed yet; empty when it can (KAN-50).
// Postponed matches don't hold a session open (KAN-59), so they're checked here too.
async function completionProblems(tournament) {
  const [sessions, matches] = await Promise.all([
    query(
      `SELECT session_number FROM tournament_sessions
       WHERE tournament_id = $1 AND status NOT IN ('completed', 'cancelled')
       ORDER BY session_number`,
      [tournament.id]
    ),
    query(
      `SELECT COUNT(*)::int AS n FROM matches m
       LEFT JOIN tournament_sessions s ON s.id = m.session_id
       WHERE m.tournament_id = $1 AND m.status IN ('scheduled', 'in_progress', 'postponed')
         AND (s.status IS NULL OR s.status <> 'cancelled')`,
      [tournament.id]
    ),
  ]);
  const problems = [];
  if (sessions.rows.length > 0) {
    const numbers = sessions.rows.map(r => r.session_number);
    problems.push(numbers.length > 1
      ? `sessions ${numbers.join(', ')} aren't completed or cancelled`
      : `session ${numbers[0]} isn't completed or cancelled`);
  }
  if (matches.rows[0].n > 0) {
    problems.push(`${matches.rows[0].n} match${matches.rows[0].n > 1 ? 'es aren\'t' : ' isn\'t'} played or cancelled`);
  }
  return problems;
}

// Throws 409 unless the tournament may move from its current status to `to`.
async function assertTransition(tournament, to) {
  if (to === tournament.status) return;
  if (!TRANSITIONS[tournament.status].includes(to)) {
    throw new ConflictError(
      `A ${tournament.status} tournament can't become ${to}`, 'INVALID_STATUS_TRANSITION',
      { from: tournament.status, to, allowed: TRANSITIONS[tournament.status] },
    );
  }
  if (to === 'active') {
    const reasons = await activationProblems(tournament);
    if (reasons.length > 0) {
      throw new ConflictError(`Tournament can't be activated: ${reasons.join('; ')}`, 'TOURNAMENT_NOT_READY', { reasons });
    }
  }
  if (to === 'completed') {
    const reasons = await completionProblems(tournament);
    if (reasons.length > 0) {
      throw new ConflictError(`Tournament can't be completed: ${reasons.join('; ')}`, 'TOURNAMENT_NOT_FINISHED', { reasons });
    }
  }
}

const updateTournament = async (req, res, next) => {
  try {
    const { name, description, startDate, endDate, status, sessionsCompleted, entryType,
            scheduleType, rankingMethod, season, year } = req.body;

    // Validate status if provided
    if (status && !['draft', 'active', 'completed', 'cancelled'].includes(status)) {
      throw new ValidationError('Invalid tournament status');
    }

    const updateFields = [];
    const updateValues = [];
    let paramCounter = 1;

    const currentResult = await query('SELECT * FROM tournaments WHERE id = $1', [req.params.id]);
    if (currentResult.rows.length === 0) throw notFound('Tournament');
    const current = currentResult.rows[0];

    if (status !== undefined) {
      await assertTransition(current, status);
    }

    // Format columns (KAN-49): change only while draft.
    if (scheduleType !== undefined && !SCHEDULE_TYPES.includes(scheduleType)) {
      throw new ValidationError(`scheduleType must be one of ${SCHEDULE_TYPES.join(', ')}`);
    }
    if (rankingMethod !== undefined && !RANKING_METHODS.includes(rankingMethod)) {
      throw new ValidationError(`rankingMethod must be one of ${RANKING_METHODS.join(', ')}`);
    }
    const scheduleChanges = scheduleType !== undefined && scheduleType !== current.schedule_type;
    const rankingChanges = rankingMethod !== undefined && rankingMethod !== current.ranking_method;

    // Name, description, dates, season and year can change in any status but completed/cancelled.
    const editsIdentity = [name, description, startDate, endDate, season, year].some(v => v !== undefined);
    if (editsIdentity && ['completed', 'cancelled'].includes(current.status)) {
      throw new ConflictError(`A ${current.status} tournament's details can't be edited`, 'TOURNAMENT_CLOSED');
    }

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
    if (season !== undefined) {
      updateFields.push(`season = $${paramCounter++}`);
      updateValues.push(season);
    }
    if (year !== undefined) {
      updateFields.push(`year = $${paramCounter++}`);
      updateValues.push(year != null ? parseInt(year) : null);
    }
    // Settings and entry type can only change while the tournament is a draft;
    // resending the current values (as edit forms do) is not a change.
    if (entryType !== undefined && !ENTRY_TYPES.includes(entryType)) {
      throw new ValidationError(`entryType must be one of ${ENTRY_TYPES.join(', ')}`);
    }
    const entryTypeChanges = entryType !== undefined && entryType !== current.entry_type;
    const effectiveEntryType = entryTypeChanges ? entryType : current.entry_type;
    const patch = requestConfig(req.body);
    const hasConfigInput = Object.values(patch).some(area => Object.keys(area).length > 0);
    // Switching to solo sets lineup, roster minimum and maximum to 1, their only valid value.
    const merged = deepMerge(current.config, patch, entryTypeChanges && entryType === 'solo' ? SOLO : {});
    const configChanges = JSON.stringify(merged) !== JSON.stringify(deepMerge(current.config));

    if ((entryTypeChanges || configChanges || scheduleChanges || rankingChanges) && current.status !== 'draft') {
      throw new ConflictError('Tournament settings can only be changed while the tournament is a draft', 'TOURNAMENT_NOT_DRAFT');
    }
    // open tournaments rank by pins, not points (DB chk_open_requires_pins).
    const effectiveSchedule = scheduleChanges ? scheduleType : current.schedule_type;
    const effectiveRanking = rankingChanges ? rankingMethod : current.ranking_method;
    if (effectiveSchedule === 'open' && effectiveRanking === 'points') {
      throw new ValidationError('An open tournament must rank by pins, not points');
    }
    if (scheduleChanges) {
      updateFields.push(`schedule_type = $${paramCounter++}`);
      updateValues.push(scheduleType);
    }
    if (rankingChanges) {
      updateFields.push(`ranking_method = $${paramCounter++}`);
      updateValues.push(rankingMethod);
    }
    if (entryTypeChanges) {
      const registered = await query('SELECT COUNT(*) AS n FROM tournament_teams WHERE tournament_id = $1', [current.id]);
      if (registered.rows[0].n > 0) {
        throw new ConflictError('The entry type can only change before any team is registered', 'TOURNAMENT_HAS_REGISTRATIONS');
      }
      updateFields.push(`entry_type = $${paramCounter++}`);
      updateValues.push(entryType);
    }
    if (configChanges) {
      assertValid(merged, { entryType: effectiveEntryType });
      updateFields.push(`config = $${paramCounter++}`);
      updateValues.push(JSON.stringify(merged));
    }

    if (status !== undefined) {
      updateFields.push(`status = $${paramCounter++}`);
      updateValues.push(status);
    }
    if (sessionsCompleted !== undefined) {
      updateFields.push(`sessions_completed = $${paramCounter++}`);
      updateValues.push(parseInt(sessionsCompleted));
    }

    if (updateFields.length === 0 && (hasConfigInput || entryType !== undefined || scheduleType !== undefined || rankingMethod !== undefined)) {
      // Only unchanged settings were sent: nothing to do
      return res.json(toCamelCase(current));
    }
    if (updateFields.length === 0) {
      throw new ValidationError('No fields to update');
    }

    updateFields.push(`updated_at = CURRENT_TIMESTAMP`);
    updateValues.push(req.params.id);

    // Completing it freezes its final standings in the same transaction (KAN-50).
    const completes = status === 'completed' && current.status !== 'completed';
    const result = await withTransaction(async (client) => {
      const updated = await client.query(
        `UPDATE tournaments SET ${updateFields.join(', ')} WHERE id = $${paramCounter} RETURNING *`,
        updateValues
      );
      if (completes && updated.rows.length > 0) await freezeStandings(client, current.id);
      return updated;
    });

    if (result.rows.length === 0) {
      throw notFound('Tournament');
    }

    res.json(tournamentResponse(result.rows[0]));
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
