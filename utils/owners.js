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

// { sessionId, tournamentId, leagueId } or null when the session doesn't exist.
async function session(sessionId) {
  if (!sessionId) return null;
  const result = await query(
    `SELECT s.id, s.tournament_id, t.league_id
     FROM tournament_sessions s JOIN tournaments t ON t.id = s.tournament_id
     WHERE s.id = $1`,
    [sessionId]
  );
  const row = result.rows[0];
  return row ? { sessionId: row.id, tournamentId: row.tournament_id, leagueId: row.league_id } : null;
}

// Leagues where the player has any roster row (active or not).
async function playerLeagues(playerId) {
  const result = await query(
    `SELECT DISTINCT t.league_id
     FROM player_memberships m JOIN tournaments t ON t.id = m.tournament_id
     WHERE m.player_id = $1`,
    [playerId]
  );
  return result.rows.map(r => r.league_id);
}

// Leagues where the team has a tournament registration (teams are global; their
// league ownership is derived from registrations, KAN-52).
async function teamLeagues(teamId) {
  const result = await query(
    `SELECT DISTINCT t.league_id
     FROM tournament_teams tt JOIN tournaments t ON t.id = tt.tournament_id
     WHERE tt.team_id = $1`,
    [teamId]
  );
  return result.rows.map(r => r.league_id);
}

// Which of these tournaments are still open (not completed or cancelled).
async function openTournaments(tournamentIds) {
  if (tournamentIds.length === 0) return [];
  const result = await query(
    `SELECT id FROM tournaments WHERE id = ANY($1) AND status NOT IN ('completed', 'cancelled')`,
    [tournamentIds]
  );
  return result.rows.map(r => r.id);
}

// Status of the team's match in a session ('scheduled' | 'in_progress' | 'completed'),
// or null when there is none (open format).
async function teamMatchStatus(tournamentId, sessionNumber, teamId) {
  if (!tournamentId || !sessionNumber || !teamId) return null;
  const result = await query(
    `SELECT m.status
     FROM matches m JOIN tournament_sessions s ON s.id = m.session_id
     WHERE s.tournament_id = $1 AND s.session_number = $2
       AND (m.home_team_id = $3 OR m.away_team_id = $3)`,
    [tournamentId, sessionNumber, teamId]
  );
  return result.rows[0]?.status ?? null;
}

module.exports = { tournament, match, session, playerLeagues, teamLeagues, openTournaments, teamMatchStatus };
