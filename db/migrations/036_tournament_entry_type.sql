-- Migration 036: tournament entry type (KAN-76, decision KAN-32 i)
--
-- A tournament takes either teams or individual entrants, never a mix. Individual
-- entrants are one-player teams (teams.team_type = 'solo', migrations 011/012), so a
-- solo tournament fields one player per entry: lineup, roster minimum and roster
-- maximum are all 1. Existing tournaments are team tournaments.

ALTER TABLE tournaments
  ADD COLUMN entry_type VARCHAR(10) NOT NULL DEFAULT 'team'
    CHECK (entry_type IN ('team', 'solo'));

ALTER TABLE tournaments ADD CONSTRAINT chk_solo_one_player CHECK (
  entry_type <> 'solo' OR (
    (config #>> '{sessions,lineup_size}')::int = 1
    AND (config #>> '{registration,roster_min}')::int = 1
    AND (config #>> '{registration,roster_max}')::int = 1
  )
);

COMMENT ON COLUMN tournaments.entry_type IS
  'team = registered teams compete; solo = individual entrants, each as a one-player (solo) team';
