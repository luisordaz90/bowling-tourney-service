-- Migration 033: instants become timestamptz, calendar dates become date (KAN-81)
--
-- Every timestamp column was `timestamp without time zone`, and the existing values
-- were written on two different clocks:
--   * DB defaults and NOW()/CURRENT_TIMESTAMP: the database's TimeZone setting
--   * dates sent by the API: node-postgres serializes JS Dates in the Node process's
--     local time and the column drops the offset, so '2026-03-01' arrived as
--     '2026-02-28 18:00:00' from a server in UTC-6
--
-- Calendar dates (tournament start/end, session date, match date) only ever carry a
-- day, so they are rounded to the nearest day, which recovers the intended date
-- whatever the writer's offset (anything within ±12h). Instants are written only by
-- DB defaults and NOW(), so they are interpreted in the database's current TimeZone.
--
-- Loops over the columns that exist, so it also covers tables added outside the
-- committed migrations.

DO $$
DECLARE
  col record;
  db_tz text := current_setting('TimeZone');
BEGIN
  FOR col IN
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
      AND c.data_type = 'timestamp without time zone'
  LOOP
    IF (col.table_name, col.column_name) IN (
      ('tournaments', 'start_date'), ('tournaments', 'end_date'),
      ('tournament_sessions', 'session_date'), ('matches', 'match_date')
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I ALTER COLUMN %I TYPE date USING (%I + interval ''12 hours'')::date',
        col.table_name, col.column_name, col.column_name);
    ELSE
      EXECUTE format(
        'ALTER TABLE %I ALTER COLUMN %I TYPE timestamptz USING %I AT TIME ZONE %L',
        col.table_name, col.column_name, col.column_name, db_tz);
    END IF;
  END LOOP;
END $$;
