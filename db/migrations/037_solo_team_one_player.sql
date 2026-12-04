-- Migration 037: a solo team has one player, not one roster row (KAN-75)
--
-- enforce_solo_team_size (migration 011) counted every team_players row for the
-- team, across tournaments, so a solo team could never enter a second tournament,
-- even with the same player. The rule is one *player*: the same player may appear
-- on the team in any number of tournaments; a different player may not.

CREATE OR REPLACE FUNCTION enforce_solo_team_size()
RETURNS TRIGGER AS $$
BEGIN
  IF (SELECT team_type FROM teams WHERE id = NEW.team_id) = 'solo' THEN
    IF EXISTS (
      SELECT 1 FROM team_players WHERE team_id = NEW.team_id AND player_id <> NEW.player_id
    ) THEN
      RAISE EXCEPTION
        'Solo team (id=%) cannot have more than one player', NEW.team_id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
