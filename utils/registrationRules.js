// utils/registrationRules.js
// Registration rules (KAN-76), shared by the flat and nested registration routes.
// Run inside withTransaction(): the tournament row (capacity) and the team's
// registration row (roster size) are locked, so concurrent requests can't both take
// the last place.
//
//   team registration  tournament is draft · team type matches the entry type ·
//                      capacity counts non-withdrawn teams
//   roster add         tournament not completed/cancelled (substitutes join during
//                      play) · roster below rosterMax · a removed player is
//                      reactivated · one active team per player per league · player
//                      not suspended or banned in the league (KAN-45)

const { ConflictError, missingReference } = require('./errors');
const { assertEligible } = require('./eligibility');

const TEAM_TYPE_FOR_ENTRY = { team: 'standard', solo: 'solo' };
const CLOSED = ['completed', 'cancelled'];

// How a missing referenced row is reported: missingReference (400, ID in the body)
// by default, or notFound (404) when the ID is the URL's resource.
const missing = (options, resource) => (options[`missing${resource}`] || missingReference)(resource);

async function lockTournament(client, tournamentId, options) {
  const result = await client.query('SELECT * FROM tournaments WHERE id = $1 FOR UPDATE', [tournamentId]);
  if (result.rows.length === 0) throw missing(options, 'Tournament');
  return result.rows[0];
}

async function registerTeam(client, { tournamentId, teamId, seedNumber }, options = {}) {
  const tournament = await lockTournament(client, tournamentId, options);

  const teamResult = await client.query('SELECT id, team_type FROM teams WHERE id = $1', [teamId]);
  if (teamResult.rows.length === 0) throw missing(options, 'Team');
  const team = teamResult.rows[0];

  if (tournament.status !== 'draft') {
    throw new ConflictError('Teams can only register while the tournament is a draft', 'TOURNAMENT_NOT_DRAFT');
  }
  if (team.team_type !== TEAM_TYPE_FOR_ENTRY[tournament.entry_type]) {
    throw new ConflictError(
      tournament.entry_type === 'solo'
        ? 'This tournament takes individual entrants (solo teams) only'
        : 'Solo teams can only enter solo tournaments',
      'ENTRY_TYPE_MISMATCH',
      { entryType: tournament.entry_type, teamType: team.team_type },
    );
  }

  const existing = await client.query(
    'SELECT id, status FROM tournament_teams WHERE tournament_id = $1 AND team_id = $2', [tournamentId, teamId]
  );
  if (existing.rows.length > 0 && existing.rows[0].status !== 'withdrawn') {
    throw new ConflictError('Team is already registered for this tournament', 'TEAM_ALREADY_REGISTERED');
  }

  const maxTeams = tournament.config.registration.max_teams;
  const registered = await client.query(
    "SELECT COUNT(*) AS n FROM tournament_teams WHERE tournament_id = $1 AND status <> 'withdrawn'", [tournamentId]
  );
  if (registered.rows[0].n >= maxTeams) {
    throw new ConflictError('Tournament is full', 'TOURNAMENT_FULL', { maxTeams });
  }

  // A withdrawn team that registers again gets its registration back.
  const result = existing.rows.length > 0
    ? await client.query(
      `UPDATE tournament_teams SET status = 'registered', seed_number = $2, registration_date = CURRENT_TIMESTAMP
       WHERE id = $1 RETURNING *`,
      [existing.rows[0].id, seedNumber || null]
    )
    : await client.query(
      'INSERT INTO tournament_teams (tournament_id, team_id, seed_number) VALUES ($1, $2, $3) RETURNING *',
      [tournamentId, teamId, seedNumber || null]
    );
  return result.rows[0];
}

async function addRosterPlayer(client, { tournamentId, teamId, playerId, role }, options = {}) {
  const tournament = await lockTournament(client, tournamentId, options);

  const teamResult = await client.query('SELECT id FROM teams WHERE id = $1', [teamId]);
  if (teamResult.rows.length === 0) throw missing(options, 'Team');
  const playerResult = await client.query('SELECT id FROM players WHERE id = $1', [playerId]);
  if (playerResult.rows.length === 0) throw missing(options, 'Player');

  if (CLOSED.includes(tournament.status)) {
    throw new ConflictError(`Rosters can't change once the tournament is ${tournament.status}`, 'TOURNAMENT_CLOSED');
  }
  await assertEligible(client, playerId, tournament.league_id);

  const registration = await client.query(
    'SELECT id, status FROM tournament_teams WHERE tournament_id = $1 AND team_id = $2 FOR UPDATE',
    [tournamentId, teamId]
  );
  if (registration.rows.length === 0 || registration.rows[0].status === 'withdrawn') {
    throw new ConflictError('Team is not registered in this tournament', 'TEAM_NOT_REGISTERED');
  }

  const existing = await client.query(
    'SELECT id, is_active FROM team_players WHERE tournament_id = $1 AND team_id = $2 AND player_id = $3',
    [tournamentId, teamId, playerId]
  );
  if (existing.rows.length > 0 && existing.rows[0].is_active) {
    throw new ConflictError('Player is already assigned to this team in this tournament', 'PLAYER_ALREADY_ON_ROSTER');
  }

  const rosterMax = tournament.config.registration.roster_max;
  if (rosterMax !== null && rosterMax !== undefined) {
    const active = await client.query(
      'SELECT COUNT(*) AS n FROM team_players WHERE tournament_id = $1 AND team_id = $2 AND is_active',
      [tournamentId, teamId]
    );
    if (active.rows[0].n >= rosterMax) {
      throw new ConflictError('The team roster is full', 'ROSTER_FULL', { rosterMax });
    }
  }

  try {
    // A removed player rejoins on the same row, keeping their history.
    const result = existing.rows.length > 0
      ? await client.query(
        `UPDATE team_players SET is_active = true, left_date = NULL, role = COALESCE($2, role)
         WHERE id = $1 RETURNING *`,
        [existing.rows[0].id, role || null]
      )
      : await client.query(
        'INSERT INTO team_players (team_id, player_id, tournament_id, role) VALUES ($1, $2, $3, $4) RETURNING *',
        [teamId, playerId, tournamentId, role || 'regular']
      );
    // Every rostered player has a per-edition registration row (KAN-56); its tier and
    // handicap origin start NULL and are set by an admin. Keep any existing row as-is.
    await client.query(
      `INSERT INTO tournament_players (tournament_id, player_id) VALUES ($1, $2)
       ON CONFLICT (tournament_id, player_id) DO NOTHING`,
      [tournamentId, playerId]
    );
    return result.rows[0];
  } catch (error) {
    // validate_player_team_assignment (migration 008): one active team per player per league
    if (error.code === 'P0001' && /another team in this league/.test(error.message)) {
      throw new ConflictError(error.message, 'PLAYER_IN_OTHER_TEAM');
    }
    throw error;
  }
}

// Individual entrants are one-player (solo) teams (KAN-75, decision KAN-32 d). A player
// keeps one solo team across tournaments; it's created on their first solo entry.
// Registering the same player twice is a no-op: { created: false }.
async function registerSoloEntrant(client, { tournamentId, playerId }, options = {}) {
  const tournament = await lockTournament(client, tournamentId, options);
  const playerResult = await client.query('SELECT id, name, email FROM players WHERE id = $1', [playerId]);
  if (playerResult.rows.length === 0) throw missing(options, 'Player');
  const player = playerResult.rows[0];

  if (tournament.entry_type !== 'solo') {
    throw new ConflictError('Individual entrants can only enter solo tournaments', 'ENTRY_TYPE_MISMATCH',
      { entryType: tournament.entry_type, teamType: 'solo' });
  }

  const soloTeam = await client.query(
    `SELECT t.id, t.name FROM teams t JOIN team_players tp ON tp.team_id = t.id
     WHERE t.team_type = 'solo' AND tp.player_id = $1 LIMIT 1`,
    [playerId]
  );
  let team = soloTeam.rows[0];

  if (team) {
    const entered = await client.query(
      `SELECT 1 FROM tournament_teams tt JOIN team_players tp
         ON tp.team_id = tt.team_id AND tp.tournament_id = tt.tournament_id
       WHERE tt.tournament_id = $1 AND tt.team_id = $2 AND tt.status <> 'withdrawn'
         AND tp.player_id = $3 AND tp.is_active`,
      [tournamentId, team.id, playerId]
    );
    if (entered.rows.length > 0) return { team, created: false };
  } else {
    // Team names are unique; another team (or player) may already use this name.
    const taken = await client.query('SELECT 1 FROM teams WHERE name = $1', [player.name]);
    const name = taken.rows.length > 0 ? `${player.name} (${player.id.slice(0, 8)})` : player.name;
    const created = await client.query(
      `INSERT INTO teams (name, captain_name, captain_email, team_type)
       VALUES ($1, $2, $3, 'solo') RETURNING id, name`,
      [name, player.name, player.email]
    );
    team = created.rows[0];
  }

  await registerTeam(client, { tournamentId, teamId: team.id }, options);
  await addRosterPlayer(client, { tournamentId, teamId: team.id, playerId, role: 'captain' }, options);
  return { team, created: true };
}

// Roster readiness (KAN-55) for every non-withdrawn team in a tournament: at least
// config.registration.roster_min active players and an active captain.
// Returns Map(teamId → { ready, reasons, name }). `db` is anything with .query().
async function rosterReadiness(db, tournamentId) {
  const result = await db.query(
    `SELECT tt.team_id, t.name,
            (tour.config #>> '{registration,roster_min}')::int AS roster_min,
            COUNT(tp.id) FILTER (WHERE tp.is_active)::int AS active_players,
            bool_or(tp.is_active AND tp.role = 'captain') AS has_captain
     FROM tournament_teams tt
     JOIN teams t ON t.id = tt.team_id
     JOIN tournaments tour ON tour.id = tt.tournament_id
     LEFT JOIN team_players tp ON tp.team_id = tt.team_id AND tp.tournament_id = tt.tournament_id
     WHERE tt.tournament_id = $1 AND tt.status <> 'withdrawn'
     GROUP BY tt.team_id, t.name, tour.config`,
    [tournamentId]
  );
  return new Map(result.rows.map(row => {
    const reasons = [];
    if (row.active_players < row.roster_min) {
      reasons.push(`needs at least ${row.roster_min} active player${row.roster_min > 1 ? 's' : ''} (has ${row.active_players})`);
    }
    if (!row.has_captain) reasons.push('has no captain');
    return [row.team_id, { ready: reasons.length === 0, reasons, name: row.name }];
  }));
}

module.exports = { registerTeam, addRosterPlayer, registerSoloEntrant, rosterReadiness };
