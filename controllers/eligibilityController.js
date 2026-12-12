// controllers/eligibilityController.js
// Player eligibility per league (KAN-45): league admins suspend, ban and reinstate
// players. Enforcement on roster adds and score submission is in utils/eligibility.js.
const { query } = require('../config/database');
const { ValidationError, notFound } = require('../utils/errors');
const { IN_EFFECT } = require('../utils/eligibility');
const { parsePage, pageOf } = require('../utils/pagination');

const STATUSES = ['eligible', 'suspended', 'banned'];

const ELIGIBILITY_SQL = `
  SELECT e.player_id, p.name AS player_name, e.league_id, e.status, e.reason,
         e.effective_date, e.expiry_date, e.updated_at, e.updated_by,
         ${IN_EFFECT} AS in_effect
  FROM player_league_eligibility e
  JOIN players p ON p.id = e.player_id`;

const toEligibility = row => ({
  playerId: row.player_id,
  playerName: row.player_name,
  leagueId: row.league_id,
  status: row.status,
  reason: row.reason,
  effectiveAt: row.effective_date,
  expiresAt: row.expiry_date,
  inEffect: row.in_effect,
  updatedAt: row.updated_at,
  updatedBy: row.updated_by,
});

// GET /api/leagues/:leagueId/eligibility?status=&limit=&cursor=
// Players with an eligibility record in the league, by name.
const getLeagueEligibility = async (req, res, next) => {
  try {
    const { leagueId } = req.params;
    const { status } = req.query;
    if (status !== undefined && !STATUSES.includes(status)) {
      throw new ValidationError(`status must be one of ${STATUSES.join(', ')}`);
    }

    const league = await query('SELECT id FROM leagues WHERE id = $1', [leagueId]);
    if (league.rows.length === 0) throw notFound('League');

    const filters = { status };
    const { limit, after } = parsePage(req.query, filters);
    const params = [leagueId];
    let sql = `${ELIGIBILITY_SQL} WHERE e.league_id = $1`;
    if (status) {
      params.push(status);
      sql += ` AND e.status = $${params.length}`;
    }
    if (after) {
      params.push(after[0], after[1]);
      sql += ` AND (p.name, e.player_id) > ($${params.length - 1}, $${params.length}::uuid)`;
    }
    params.push(limit + 1);
    sql += ` ORDER BY p.name, e.player_id LIMIT $${params.length}`;

    const result = await query(sql, params);
    const page = pageOf(result.rows, limit, row => [row.player_name, row.player_id], filters);
    res.json({ ...page, items: page.items.map(toEligibility) });
  } catch (error) {
    next(error);
  }
};

// PUT /api/leagues/:leagueId/eligibility/:playerId
// { status, reason, expiresAt? }: reason is required to suspend or ban; expiresAt
// (optional, future) ends a suspension or ban. Reinstating clears both.
const setPlayerEligibility = async (req, res, next) => {
  try {
    const { leagueId, playerId } = req.params;
    const { status } = req.body;
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';

    if (!STATUSES.includes(status)) {
      throw new ValidationError(`status must be one of ${STATUSES.join(', ')}`);
    }
    if (status !== 'eligible' && !reason) {
      throw new ValidationError('reason is required to suspend or ban a player');
    }
    let expiresAt = null;
    if (req.body.expiresAt !== undefined && req.body.expiresAt !== null) {
      if (status === 'eligible') {
        throw new ValidationError('expiresAt only applies to a suspension or ban');
      }
      expiresAt = new Date(req.body.expiresAt);
      if (typeof req.body.expiresAt !== 'string' || Number.isNaN(expiresAt.getTime()) || expiresAt <= new Date()) {
        throw new ValidationError('expiresAt must be a future ISO 8601 date-time');
      }
    }

    const [league, player] = await Promise.all([
      query('SELECT id FROM leagues WHERE id = $1', [leagueId]),
      query('SELECT id FROM players WHERE id = $1', [playerId]),
    ]);
    if (league.rows.length === 0) throw notFound('League');
    if (player.rows.length === 0) throw notFound('Player');

    await query(
      `INSERT INTO player_league_eligibility (player_id, league_id, status, reason, expiry_date, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (player_id, league_id) DO UPDATE SET
         status         = EXCLUDED.status,
         reason         = EXCLUDED.reason,
         expiry_date    = EXCLUDED.expiry_date,
         updated_by     = EXCLUDED.updated_by,
         effective_date = CURRENT_TIMESTAMP,
         updated_at     = CURRENT_TIMESTAMP`,
      [playerId, leagueId, status, reason || null, expiresAt, req.access?.playerId ?? null]
    );

    const result = await query(`${ELIGIBILITY_SQL} WHERE e.league_id = $1 AND e.player_id = $2`, [leagueId, playerId]);
    res.json(toEligibility(result.rows[0]));
  } catch (error) {
    next(error);
  }
};

module.exports = { getLeagueEligibility, setPlayerEligibility };
