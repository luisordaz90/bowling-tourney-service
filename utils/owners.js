// utils/owners.js
// Resolve a resource to its owner chain from stored rows, never from the request
// body. Permission checks compare the caller's grants against these owners.

const { query } = require('../config/database');

// { tournamentId, leagueId } or null when the tournament doesn't exist.
async function tournament(tournamentId) {
  if (!tournamentId) return null;
  const result = await query('SELECT id, league_id FROM tournaments WHERE id = $1', [tournamentId]);
  return result.rows[0] ? { tournamentId: result.rows[0].id, leagueId: result.rows[0].league_id } : null;
}

// { matchId, tournamentId, leagueId } or null when the match doesn't exist.
async function match(matchId) {
  if (!matchId) return null;
  const result = await query(
    `SELECT m.id, m.tournament_id, t.league_id
     FROM matches m JOIN tournaments t ON t.id = m.tournament_id
     WHERE m.id = $1`,
    [matchId]
  );
  const row = result.rows[0];
  return row ? { matchId: row.id, tournamentId: row.tournament_id, leagueId: row.league_id } : null;
}

module.exports = { tournament, match };
