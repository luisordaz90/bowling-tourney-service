-- Migration 030: player_memberships view
--
-- The single definition of what a player belongs to (KAN-71). Per decisions
-- KAN-32 (c)/(d), membership is the roster only: every score requires an
-- active roster row, and individual entrants are solo teams. Removed players
-- keep their row with is_active = false, so history still counts.
--
-- Plain view, not materialized: it is expanded into each query that uses it, so
-- it always reads current rows. Filters on player_id / tournament_id are pushed
-- into it and use the composite index below.

CREATE OR REPLACE VIEW player_memberships AS
  SELECT tp.player_id, tp.tournament_id, tp.team_id, tp.role, tp.is_active
  FROM   team_players tp;

CREATE INDEX IF NOT EXISTS idx_team_players_player_tournament
  ON team_players (player_id, tournament_id);
