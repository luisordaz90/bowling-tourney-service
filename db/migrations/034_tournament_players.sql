-- Migration 034: Per-edition player registration (tier + handicap origin)
--
-- Originally drafted as 029; renumbered so it runs after 030-033 everywhere (the
-- runner applies unapplied files in filename order, so a late 029 would run after
-- 033 on databases that already have it).
--
-- A bowler's tier and starting handicap belong to a tournament edition, not to
-- the player: tiers change between editions (never during one), and a returning
-- bowler carries a handicap from the previous edition.
--
-- One row per player per tournament, independent of team_players, so a player
-- who changes teams mid-edition keeps a single tier/handicap record.
--
--   category           oro | plata | bronce | women — selects the handicap cap
--                      from config.handicap.caps (NULL = not yet assigned)
--   handicap_origin    new          — first series is handicapped retroactively
--                                     from that same series, then recalculated
--                                     after every session
--                      carried_over — starting_handicap is kept until the player
--                                     completes config.handicap.min_games, then
--                                     recalculated
--                      (NULL = not yet known)
--   starting_handicap  handicap carried from the previous edition (carried_over only)


-- ─── 1. Create table ───────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS tournament_players (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tournament_id     UUID NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  player_id         UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  category          VARCHAR(10) CHECK (category IN ('oro', 'plata', 'bronce', 'women')),
  handicap_origin   VARCHAR(12) CHECK (handicap_origin IN ('new', 'carried_over')),
  starting_handicap INTEGER CHECK (starting_handicap >= 0),
  created_at        TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  updated_at        TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tournament_id, player_id),
  CONSTRAINT tournament_players_starting_hdcp_origin CHECK (
    starting_handicap IS NULL OR handicap_origin = 'carried_over'
  )
);

CREATE INDEX IF NOT EXISTS idx_tournament_players_player ON tournament_players (player_id);

COMMENT ON TABLE tournament_players IS
  'Per-edition player registration: tier (category) and handicap origin. Tiers do not change within an edition.';
