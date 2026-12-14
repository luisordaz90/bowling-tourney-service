// utils/scope.js
// KAN-19: what the caller manages or plays in, for the league and tournament lists.
// Reads are open: without `scope` a list returns everything. `scope=managed` narrows to
// leagues the caller administers (all of them for a superadmin), `scope=playing` to
// those where they have any roster row, active or not; both together give the union.
// Every item says whether the caller manages it and how they take part, whatever the scope.

const { ValidationError } = require('./errors');

const SCOPES = ['managed', 'playing'];

// ?scope=managed&scope=playing (or comma-separated) → ['managed', 'playing']
function parseScope(value) {
  if (value === undefined) return [];
  const scopes = [...new Set([].concat(value).flatMap(v => String(v).split(',')).map(v => v.trim()))];
  if (scopes.some(s => !SCOPES.includes(s))) {
    throw new ValidationError(`scope must be one or more of ${SCOPES.join(', ')}`);
  }
  return scopes;
}

// SQL for the caller's participation in the leagues or tournaments matched by
// `memberFilter` (a condition on `t`, the membership's tournament). Adds `$n`
// parameters to `params`; select `mp.*` from the LATERAL it returns.
function participationJoin(params, playerId, memberFilter) {
  params.push(playerId ?? null);
  const p = `$${params.length}::uuid`;
  return `LEFT JOIN LATERAL (
    SELECT array_agg(DISTINCT m.role) FILTER (WHERE m.role IS NOT NULL) AS my_roles,
           bool_or(m.is_active)                                         AS my_is_current,
           (SELECT MAX(ts.session_date)::text
            FROM scores s
            JOIN tournament_sessions ts ON ts.id = s.session_id
            JOIN tournaments t ON t.id = s.tournament_id
            WHERE s.player_id = ${p} AND ${memberFilter})              AS my_last_played_on
    FROM player_memberships m
    JOIN tournaments t ON t.id = m.tournament_id
    WHERE m.player_id = ${p} AND ${memberFilter}
  ) mp ON true`;
}

// SQL boolean for "the caller manages this row's league". Adds `$n` parameters.
function managedExpr(params, access, leagueIdColumn) {
  params.push(!!access?.superadmin, access?.adminOfLeagues ?? []);
  return `($${params.length - 1}::boolean OR ${leagueIdColumn} = ANY($${params.length}::uuid[]))`;
}

// WHERE condition for the requested scopes, or null for all items.
function scopeCondition(scopes, managed) {
  const parts = [];
  if (scopes.includes('managed')) parts.push(managed);
  if (scopes.includes('playing')) parts.push('mp.my_is_current IS NOT NULL');
  return parts.length ? `(${parts.join(' OR ')})` : null;
}

// The list item fields for a row selected with `managed` and `mp.*`; strips the raw columns.
function withScopeFields(row, toResponse) {
  const { managed, my_roles: roles, my_is_current: isCurrent, my_last_played_on: lastPlayedOn, ...rest } = row;
  return {
    ...toResponse(rest),
    managed,
    myParticipation: isCurrent === null ? null : { roles: roles ?? [], isCurrent, lastPlayedOn },
  };
}

module.exports = { parseScope, participationJoin, managedExpr, scopeCondition, withScopeFields };
