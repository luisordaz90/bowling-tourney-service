// utils/eligibility.js
// Player eligibility per league (KAN-45). A suspended or banned player can't join a
// roster or have scores submitted in that league's tournaments while the status is in
// effect: no expiry, or an expiry still in the future.

const { ConflictError } = require('./errors');

// SQL condition: the player_league_eligibility row `e` keeps the player out right now.
const IN_EFFECT = `(e.status <> 'eligible' AND (e.expiry_date IS NULL OR e.expiry_date > CURRENT_TIMESTAMP))`;

// Throws 409 PLAYER_INELIGIBLE when the player is suspended or banned in the league.
// `db` is a pool or a transaction client.
async function assertEligible(db, playerId, leagueId) {
  const result = await db.query(
    `SELECT e.status, e.reason, e.expiry_date FROM player_league_eligibility e
     WHERE e.player_id = $1 AND e.league_id = $2 AND ${IN_EFFECT}`,
    [playerId, leagueId]
  );
  const row = result.rows[0];
  if (row) {
    throw new ConflictError(`Player is ${row.status} in this league`, 'PLAYER_INELIGIBLE',
      { playerId, status: row.status, reason: row.reason, expiresAt: row.expiry_date });
  }
}

module.exports = { IN_EFFECT, assertEligible };
