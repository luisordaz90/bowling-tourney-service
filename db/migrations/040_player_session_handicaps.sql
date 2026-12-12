-- Migration 040: per-session handicap history (KAN-44)
--
-- player_statistics.current_handicap only holds the latest value, so a player's
-- handicap after each earlier session is lost. This table keeps one row per player
-- per session: the average and handicap up to and including that session, as
-- computed when its scores were recorded. Later tier or config changes don't
-- rewrite past rows.
--
-- The handicap applied in a session is already stored on scores.handicap_applied;
-- this table only adds the "after" side.


-- ─── 1. Table ─────────────────────────────────────────────────────────────────

CREATE TABLE player_session_handicaps (
  player_id       UUID         NOT NULL REFERENCES players(id)             ON DELETE CASCADE,
  session_id      UUID         NOT NULL REFERENCES tournament_sessions(id) ON DELETE CASCADE,
  tournament_id   UUID         NOT NULL REFERENCES tournaments(id)         ON DELETE CASCADE,
  games_to_date   INTEGER      NOT NULL,
  average_to_date DECIMAL(5,2) NOT NULL,
  handicap_after  INTEGER      NOT NULL,
  recorded_at     TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (player_id, session_id)
);

CREATE INDEX idx_player_session_handicaps_tournament
  ON player_session_handicaps (tournament_id, player_id);

COMMENT ON TABLE player_session_handicaps IS
  'A player''s average and handicap after each session, recorded when the session''s '
  'scores change (KAN-44). Snapshot: not rewritten by later tier or config changes.';


-- ─── 2. Recording one player's session ────────────────────────────────────────

-- Recomputes the row for (player, session) from the player's scores in that session
-- and every earlier one, with the same format filter and compute_player_handicap as
-- the scores trigger. Removes the row when the player has no scores left in it.
CREATE OR REPLACE FUNCTION record_session_handicap(p_player_id UUID, p_session_id UUID)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_tournament_id  UUID;
  v_session_number INTEGER;
  v_is_open        BOOLEAN;
  v_config         JSONB;
  v_category       TEXT;
  v_origin         TEXT;
  v_starting       INTEGER;
  v_session_games  INTEGER;
  v_games          INTEGER;
  v_pins           INTEGER;
  v_average        DECIMAL(5,2);
BEGIN
  SELECT ts.tournament_id, ts.session_number, t.schedule_type = 'open', t.config
  INTO   v_tournament_id, v_session_number, v_is_open, v_config
  FROM   tournament_sessions ts
  JOIN   tournaments t ON t.id = ts.tournament_id
  WHERE  ts.id = p_session_id;

  -- Session already gone (cascade delete): its rows go with it.
  IF NOT FOUND THEN RETURN; END IF;

  SELECT COUNT(*) INTO v_session_games
  FROM   scores
  WHERE  session_id = p_session_id AND player_id = p_player_id
    AND  (match_id IS NULL) = v_is_open;

  IF v_session_games = 0 THEN
    DELETE FROM player_session_handicaps
    WHERE  player_id = p_player_id AND session_id = p_session_id;
    RETURN;
  END IF;

  SELECT COUNT(*), SUM(s.score)
  INTO   v_games, v_pins
  FROM   scores s
  JOIN   tournament_sessions ts ON ts.id = s.session_id
  WHERE  s.tournament_id = v_tournament_id AND s.player_id = p_player_id
    AND  ts.session_number <= v_session_number
    AND  (s.match_id IS NULL) = v_is_open;

  SELECT category, handicap_origin, starting_handicap
  INTO   v_category, v_origin, v_starting
  FROM   tournament_players
  WHERE  tournament_id = v_tournament_id AND player_id = p_player_id;

  v_average := ROUND(v_pins::DECIMAL / v_games, 2);

  INSERT INTO player_session_handicaps
    (player_id, session_id, tournament_id, games_to_date, average_to_date, handicap_after)
  VALUES
    (p_player_id, p_session_id, v_tournament_id, v_games, v_average,
     compute_player_handicap(v_config, v_category, v_origin, v_starting, v_average, v_games))
  ON CONFLICT (player_id, session_id) DO UPDATE SET
    games_to_date   = EXCLUDED.games_to_date,
    average_to_date = EXCLUDED.average_to_date,
    handicap_after  = EXCLUDED.handicap_after,
    recorded_at     = CURRENT_TIMESTAMP;
END;
$$;


-- ─── 3. Trigger: record on every score change ─────────────────────────────────

CREATE OR REPLACE FUNCTION trg_record_session_handicap()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM record_session_handicap(OLD.player_id, OLD.session_id);
  END IF;
  IF TG_OP = 'INSERT'
     OR (TG_OP = 'UPDATE' AND (NEW.player_id, NEW.session_id) IS DISTINCT FROM (OLD.player_id, OLD.session_id)) THEN
    PERFORM record_session_handicap(NEW.player_id, NEW.session_id);
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;

CREATE TRIGGER trg_record_session_handicap
  AFTER INSERT OR UPDATE OR DELETE ON scores
  FOR EACH ROW EXECUTE FUNCTION trg_record_session_handicap();


-- ─── 4. Backfill existing scores ──────────────────────────────────────────────
-- Past sessions are computed with today's tier and config: the best available.

DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN
    SELECT DISTINCT s.player_id, s.session_id, ts.session_number
    FROM   scores s
    JOIN   tournament_sessions ts ON ts.id = s.session_id
    ORDER  BY ts.session_number
  LOOP
    PERFORM record_session_handicap(r.player_id, r.session_id);
  END LOOP;
END $$;
