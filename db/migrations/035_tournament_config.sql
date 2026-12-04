-- Migration 035: one config JSONB per tournament, league defaults (KAN-77)
--
-- Rule: columns hold what identifies a tournament and defines its format (status,
-- league, dates, season, year, schedule_type, ranking_method) plus state
-- (sessions_completed). Every adjustable rule setting lives in tournaments.config,
-- grouped by area and stored with snake_case keys:
--
--   { "sessions":     { "total", "frequency", "games_per_session", "lineup_size" },
--     "registration": { "max_teams", "roster_min", "roster_max" },
--     "handicap":     { "base_score", "percentage", "floor", "cap", "caps"?, "min_games"? },
--     "points":       { "per_game_win", "per_game_tie", "per_series_win", "per_series_tie",
--                       "bonus_categories", "per_bonus" } }
--
-- leagues.default_config holds a partial config in the same shape, used as defaults
-- for new tournaments (replaces leagues.max_teams_per_tournament).
--
-- Compatibility (until KAN-78 switches the readers): the moved columns, and
-- scoring_config with its old shape, become generated columns computed from config.
-- Writers must write config; generated columns can't be written.

-- ─── 1. tournaments.config ──────────────────────────────────────────────────────

ALTER TABLE tournaments RENAME COLUMN scoring_config TO config;

UPDATE tournaments t
SET config = jsonb_build_object(
  'sessions', jsonb_build_object(
    'total',             t.total_sessions,
    'frequency',         t.session_type,
    'games_per_session', COALESCE((t.config->>'games_per_session')::int, 3),
    'lineup_size',       t.lineup_size
  ),
  'registration', jsonb_build_object(
    'max_teams',  t.max_teams,
    'roster_min', t.lineup_size,
    'roster_max', NULL
  ),
  'handicap',
    '{"base_score": 220, "percentage": 90, "floor": 0, "cap": null}'::jsonb
    || COALESCE(t.config->'handicap', '{}'::jsonb),
  'points',
    '{"per_game_win": 1, "per_game_tie": 0.5, "per_series_win": 1, "per_series_tie": 0.5,
      "bonus_categories": [], "per_bonus": 1}'::jsonb
    || COALESCE(t.config->'points', '{}'::jsonb)
);

ALTER TABLE tournaments
  DROP COLUMN max_teams,
  DROP COLUMN total_sessions,
  DROP COLUMN session_type,
  DROP COLUMN lineup_size;

-- jsonb_build_object is marked STABLE, so generated columns can't call it directly;
-- this wrapper only depends on its argument, so it's safe to declare IMMUTABLE.
CREATE FUNCTION tournament_scoring_config_compat(config jsonb) RETURNS jsonb
  LANGUAGE sql IMMUTABLE AS $$
    SELECT jsonb_build_object(
      'games_per_session', config #> '{sessions,games_per_session}',
      'handicap',          config -> 'handicap',
      'points',            config -> 'points'
    )
  $$;

ALTER TABLE tournaments
  ADD COLUMN max_teams      integer GENERATED ALWAYS AS ((config #>> '{registration,max_teams}')::int) STORED,
  ADD COLUMN total_sessions integer GENERATED ALWAYS AS ((config #>> '{sessions,total}')::int) STORED,
  ADD COLUMN session_type   text    GENERATED ALWAYS AS (config #>> '{sessions,frequency}') STORED,
  ADD COLUMN lineup_size    integer GENERATED ALWAYS AS ((config #>> '{sessions,lineup_size}')::int) STORED,
  ADD COLUMN scoring_config jsonb   GENERATED ALWAYS AS (tournament_scoring_config_compat(config)) STORED;

COMMENT ON COLUMN tournaments.config IS
  'Tournament rule settings (sessions, registration, handicap, points); see migration 035.';
COMMENT ON COLUMN tournaments.scoring_config IS
  'Deprecated: generated from config in the pre-035 shape. Removed in KAN-78.';

-- Backstop for the main cross-field rule; the service validates the full schema.
ALTER TABLE tournaments ADD CONSTRAINT chk_config_roster CHECK (
  (config #>> '{sessions,lineup_size}')::int <= (config #>> '{registration,roster_min}')::int
  AND (
    config #> '{registration,roster_max}' IS NULL
    OR jsonb_typeof(config #> '{registration,roster_max}') = 'null'
    OR (config #>> '{registration,roster_min}')::int <= (config #>> '{registration,roster_max}')::int
  )
);

-- ─── 2. leagues.default_config ──────────────────────────────────────────────────

ALTER TABLE leagues ADD COLUMN default_config jsonb NOT NULL DEFAULT '{}'::jsonb;

UPDATE leagues
SET default_config = jsonb_build_object('registration', jsonb_build_object('max_teams', max_teams_per_tournament))
WHERE max_teams_per_tournament IS NOT NULL;

ALTER TABLE leagues DROP COLUMN max_teams_per_tournament;
ALTER TABLE leagues
  ADD COLUMN max_teams_per_tournament integer
    GENERATED ALWAYS AS ((default_config #>> '{registration,max_teams}')::int) STORED;

COMMENT ON COLUMN leagues.default_config IS
  'Partial tournament config used as defaults for new tournaments in this league.';
COMMENT ON COLUMN leagues.max_teams_per_tournament IS
  'Deprecated: generated from default_config. Removed in KAN-78.';
