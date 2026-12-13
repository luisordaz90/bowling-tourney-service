-- Migration 045: forfeits and no-shows (KAN-61)
--
-- PUT /api/matches/:matchId/forfeit completes a match for the team that showed up.
-- The match records who forfeited. A forfeit counts as a played match (won or lost,
-- with points) but adds no pins, so team_statistics counts forfeits separately to
-- keep them out of the team average.

ALTER TABLE matches
  ADD COLUMN forfeited_by_team_id UUID REFERENCES teams(id) ON DELETE SET NULL;

ALTER TABLE team_statistics
  ADD COLUMN forfeit_matches INTEGER NOT NULL DEFAULT 0;

COMMENT ON COLUMN matches.forfeited_by_team_id IS
  'Team that forfeited the match (KAN-61); null for a match decided by its scores';
COMMENT ON COLUMN team_statistics.forfeit_matches IS
  'Forfeited matches (either side) among total_matches_played; excluded from team_average';
