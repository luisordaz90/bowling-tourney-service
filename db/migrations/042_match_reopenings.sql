-- Migration 042: audit of reopened matches (KAN-60)
--
-- POST /api/matches/:matchId/reopen reverts a completed match to in_progress and
-- removes its points so a wrong score can be fixed. Each reopening is recorded here:
-- who did it, why, and the result it replaced.

CREATE TABLE match_reopenings (
  id                      UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id                UUID          NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  reopened_by             UUID          REFERENCES players(id) ON DELETE SET NULL,
  reason                  TEXT          NOT NULL CHECK (btrim(reason) <> ''),
  previous_winner_team_id UUID          REFERENCES teams(id) ON DELETE SET NULL,
  previous_home_points    NUMERIC(5,1),
  previous_away_points    NUMERIC(5,1),
  reopened_at             TIMESTAMPTZ   NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_match_reopenings_match ON match_reopenings (match_id, reopened_at);

COMMENT ON TABLE match_reopenings IS
  'Audit of completed matches reopened for correction (KAN-60). reopened_by is null '
  'when the caller has no player record (e.g. a superadmin token without one).';
