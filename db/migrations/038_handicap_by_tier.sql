-- Migration 038: handicap by tier and origin (KAN-56, part 2)
--
-- Teaches the handicap calculation about tournament_players (migration 034):
--   category         caps the handicap at config.handicap.caps[category] instead
--                    of the global config.handicap.cap
--   carried_over     holds starting_handicap until the player reaches
--                    config.handicap.min_games games, then recalculates
--   new / null       recalculated from the cumulative average as before; a 'new'
--                    player's first series is handicapped from that same series
--                    (applied at submission time, see scoresController)
--
-- One SQL function, compute_player_handicap, is the single source of truth. The
-- scores trigger and utils/matchLifecycle.js (which recalculates for substitutes
-- the trigger skips) both call it, so they can't drift. Also switches the trigger
-- from the deprecated scoring_config column to config (KAN-77).


-- ─── 1. The handicap formula, by tier and origin ───────────────────────────────

CREATE OR REPLACE FUNCTION compute_player_handicap(
  p_config   JSONB,
  p_category TEXT,
  p_origin   TEXT,
  p_starting INTEGER,
  p_avg      NUMERIC,
  p_games    INTEGER
) RETURNS INTEGER
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v_base      INTEGER := COALESCE((p_config->'handicap'->>'base_score')::int, 220);
  v_pct       NUMERIC := COALESCE((p_config->'handicap'->>'percentage')::numeric / 100.0, 0.90);
  v_floor     INTEGER := COALESCE((p_config->'handicap'->>'floor')::int, 0);
  v_min_games INTEGER := COALESCE((p_config->'handicap'->>'min_games')::int, 0);
  v_cap       INTEGER;
  v_hdcp      INTEGER;
BEGIN
  -- The player's tier cap (config.handicap.caps[category]) overrides the global cap.
  v_cap := COALESCE(
    (p_config->'handicap'->'caps'->>p_category)::int,
    (p_config->'handicap'->>'cap')::int
  );

  -- A carried-over handicap stays put until the player has enough games of their own.
  IF p_origin = 'carried_over' AND p_starting IS NOT NULL AND p_games < v_min_games THEN
    RETURN p_starting;
  END IF;

  v_hdcp := GREATEST(v_floor, FLOOR((v_base - p_avg) * v_pct));
  IF v_cap IS NOT NULL THEN
    v_hdcp := LEAST(v_hdcp, v_cap);
  END IF;
  RETURN v_hdcp;
END;
$$;

COMMENT ON FUNCTION compute_player_handicap(JSONB, TEXT, TEXT, INTEGER, NUMERIC, INTEGER) IS
  'A player''s handicap from their tournament config, tier, handicap origin and average. '
  'Single source of truth for the scores trigger and utils/matchLifecycle.js.';


-- ─── 2. Trigger: use the tier/origin formula, read from config ─────────────────

CREATE OR REPLACE FUNCTION recalculate_player_hdcp()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
DECLARE
    v_player_id         UUID;
    v_tournament_id     UUID;
    v_team_id           UUID;
    v_session_id        UUID;
    v_schedule_type     TEXT;
    v_config            JSONB;
    v_games_per_session INTEGER;
    v_category          TEXT;
    v_origin            TEXT;
    v_starting          INTEGER;
    v_games_submitted   INTEGER;
    v_total_games       INTEGER;
    v_total_pins        INTEGER;
    v_sessions          INTEGER;
    v_new_average       DECIMAL(5,2);
    v_new_handicap      INTEGER;
    v_highest_game      INTEGER;
    v_highest_series    INTEGER;
    v_is_open           BOOLEAN;
BEGIN
    -- Use OLD for DELETE, NEW for INSERT/UPDATE
    IF TG_OP = 'DELETE' THEN
        v_player_id     := OLD.player_id;
        v_tournament_id := OLD.tournament_id;
        v_team_id       := OLD.team_id;
        v_session_id    := OLD.session_id;
    ELSE
        v_player_id     := NEW.player_id;
        v_tournament_id := NEW.tournament_id;
        v_team_id       := NEW.team_id;
        v_session_id    := NEW.session_id;
    END IF;

    -- Pull tournament config
    SELECT schedule_type, config
    INTO   v_schedule_type, v_config
    FROM   tournaments
    WHERE  id = v_tournament_id;

    v_games_per_session := COALESCE((v_config #>> '{sessions,games_per_session}')::int, 3);

    -- The player's per-edition tier and handicap origin (migration 034); NULL if none.
    SELECT category, handicap_origin, starting_handicap
    INTO   v_category, v_origin, v_starting
    FROM   tournament_players
    WHERE  tournament_id = v_tournament_id AND player_id = v_player_id;

    v_is_open := (v_schedule_type = 'open');

    -- For INSERT/UPDATE: wait until all games for this session are recorded
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
        IF v_is_open THEN
            SELECT COUNT(*)
            INTO   v_games_submitted
            FROM   scores
            WHERE  session_id = v_session_id
              AND  player_id  = v_player_id
              AND  match_id IS NULL;
        ELSE
            SELECT COUNT(*)
            INTO   v_games_submitted
            FROM   scores
            WHERE  session_id = v_session_id
              AND  player_id  = v_player_id
              AND  match_id IS NOT NULL;
        END IF;

        IF v_games_submitted < v_games_per_session THEN
            IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
        END IF;
    END IF;

    -- Aggregate all scores for this player in this tournament
    IF v_is_open THEN
        SELECT COUNT(DISTINCT session_id),
               COALESCE(SUM(score), 0),
               COUNT(*)
        INTO   v_sessions, v_total_pins, v_total_games
        FROM   scores
        WHERE  tournament_id = v_tournament_id
          AND  player_id     = v_player_id
          AND  match_id IS NULL;
    ELSE
        SELECT COUNT(DISTINCT session_id),
               COALESCE(SUM(score), 0),
               COUNT(*)
        INTO   v_sessions, v_total_pins, v_total_games
        FROM   scores
        WHERE  tournament_id = v_tournament_id
          AND  player_id     = v_player_id
          AND  match_id IS NOT NULL;
    END IF;

    -- If no scores remain, remove the statistics row
    IF v_total_games = 0 THEN
        DELETE FROM player_statistics
        WHERE player_id = v_player_id AND tournament_id = v_tournament_id;
        IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
    END IF;

    -- Calculate average
    v_new_average := ROUND(v_total_pins::DECIMAL / v_total_games, 2);

    -- Handicap by tier and origin
    v_new_handicap := compute_player_handicap(
        v_config, v_category, v_origin, v_starting, v_new_average, v_total_games);

    -- Highest single game
    IF v_is_open THEN
        SELECT COALESCE(MAX(score), 0)
        INTO   v_highest_game
        FROM   scores
        WHERE  tournament_id = v_tournament_id
          AND  player_id     = v_player_id
          AND  match_id IS NULL;
    ELSE
        SELECT COALESCE(MAX(score), 0)
        INTO   v_highest_game
        FROM   scores
        WHERE  tournament_id = v_tournament_id
          AND  player_id     = v_player_id
          AND  match_id IS NOT NULL;
    END IF;

    -- Highest series (sum of scores in a single session)
    IF v_is_open THEN
        SELECT COALESCE(MAX(session_total), 0)
        INTO   v_highest_series
        FROM (
            SELECT session_id, SUM(score) AS session_total
            FROM   scores
            WHERE  tournament_id = v_tournament_id
              AND  player_id     = v_player_id
              AND  match_id IS NULL
            GROUP BY session_id
        ) sub;
    ELSE
        SELECT COALESCE(MAX(session_total), 0)
        INTO   v_highest_series
        FROM (
            SELECT session_id, SUM(score) AS session_total
            FROM   scores
            WHERE  tournament_id = v_tournament_id
              AND  player_id     = v_player_id
              AND  match_id IS NOT NULL
            GROUP BY session_id
        ) sub;
    END IF;

    -- Upsert player_statistics
    INSERT INTO player_statistics (
        player_id, tournament_id, team_id,
        games_played, total_pins, current_average,
        highest_game, highest_series,
        matches_played, current_handicap, last_updated
    ) VALUES (
        v_player_id, v_tournament_id, v_team_id,
        v_total_games, v_total_pins, v_new_average,
        v_highest_game, v_highest_series,
        v_sessions, v_new_handicap, CURRENT_TIMESTAMP
    )
    ON CONFLICT (player_id, tournament_id, team_id) DO UPDATE SET
        games_played     = v_total_games,
        total_pins       = v_total_pins,
        current_average  = v_new_average,
        highest_game     = v_highest_game,
        highest_series   = v_highest_series,
        matches_played   = v_sessions,
        current_handicap = v_new_handicap,
        last_updated     = CURRENT_TIMESTAMP;

    IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$function$;

COMMENT ON FUNCTION recalculate_player_hdcp() IS
  'Fired AFTER INSERT, UPDATE, or DELETE on scores. Reads config (games_per_session, '
  'handicap) and the player''s tournament_players row (tier, handicap origin), and sets '
  'the handicap via compute_player_handicap. Waits until all games are present.';
