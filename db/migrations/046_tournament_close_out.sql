-- Migration 046: tournament close-out (KAN-50)
--
-- Completing a tournament freezes it:
--   1. Its final standings are stored as they were at completion, and the standings
--      endpoint returns them from then on (the live view would change with any
--      later data fix).
--   2. Its scores, matches, sessions, registrations and rosters can't change. A trigger
--      enforces it for every write path; SQLSTATE BT001 becomes 409 TOURNAMENT_CLOSED.
--      Cancelled tournaments are closed the same way.
-- Deleting a whole tournament still works: its row is gone before the cascade reaches
-- these tables, so the guard finds no status.


-- ─── 1. Final standings ────────────────────────────────────────────────────────

CREATE TABLE tournament_final_standings (
  tournament_id  UUID        PRIMARY KEY REFERENCES tournaments(id) ON DELETE CASCADE,
  ranking_method VARCHAR(20) NOT NULL,
  standings      JSONB       NOT NULL,
  frozen_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE tournament_final_standings IS
  'Standings as they were when the tournament completed (KAN-50), in the GET /api/standings response shape.';


-- ─── 2. No writes to a closed tournament ──────────────────────────────────────

CREATE OR REPLACE FUNCTION reject_closed_tournament_writes()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_status TEXT;
BEGIN
  SELECT status INTO v_status
  FROM   tournaments
  WHERE  id IN (
    CASE WHEN TG_OP <> 'INSERT' THEN OLD.tournament_id END,
    CASE WHEN TG_OP <> 'DELETE' THEN NEW.tournament_id END
  )
    AND  status IN ('completed', 'cancelled')
  LIMIT  1;

  IF FOUND THEN
    RAISE EXCEPTION 'The tournament is %: its scores, matches, sessions and rosters can''t change', v_status
      USING ERRCODE = 'BT001';
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;

COMMENT ON FUNCTION reject_closed_tournament_writes() IS
  'Rejects writes to a completed or cancelled tournament''s rows (KAN-50). SQLSTATE BT001.';

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['scores', 'matches', 'tournament_sessions', 'tournament_teams', 'team_players', 'tournament_players']
  LOOP
    EXECUTE format(
      'CREATE TRIGGER trg_closed_tournament_guard BEFORE INSERT OR UPDATE OR DELETE ON %I
         FOR EACH ROW EXECUTE FUNCTION reject_closed_tournament_writes()', t);
  END LOOP;
END $$;
