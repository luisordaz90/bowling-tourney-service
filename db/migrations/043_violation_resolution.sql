-- Migration 043: resolving and dismissing league violations (KAN-46)
--
-- PUT /api/leagues/:leagueId/violations/:id closes an open violation as resolved or
-- dismissed. resolved_at already exists; this records who closed it and why.

ALTER TABLE team_league_violations
  ADD COLUMN resolved_by     UUID REFERENCES players(id) ON DELETE SET NULL,
  ADD COLUMN resolution_note TEXT;

COMMENT ON COLUMN team_league_violations.resolved_by IS
  'Player who resolved or dismissed the violation; null while open, or when the caller had no player record';
COMMENT ON COLUMN team_league_violations.resolution_note IS
  'Why the violation was resolved or dismissed (KAN-46)';
