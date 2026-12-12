-- Migration 044: who changed a player's league eligibility (KAN-45)
--
-- PUT /api/leagues/:leagueId/eligibility/:playerId sets a player's status in a league
-- (eligible, suspended, banned). Record the admin who made the latest change.

ALTER TABLE player_league_eligibility
  ADD COLUMN updated_by UUID REFERENCES players(id) ON DELETE SET NULL;

COMMENT ON COLUMN player_league_eligibility.updated_by IS
  'Player (admin) who made the latest change; null when the caller had no player record';
