-- Migration 032: least-privilege grants for the application role (KAN-74)
--
-- The server connects as bowling_app (created with its password by
-- `npm run db:setup-user`). This migration makes its privileges part of the schema
-- history, so every database built from migrations (including the test DB) gets
-- them, and strips any elevated attributes. Migrations themselves run as the admin
-- user (DB_USER), which keeps DDL and the migrations table to itself.
--
-- No-op when the role doesn't exist yet: run db:setup-user, then re-run this file
-- or create the role before migrating.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bowling_app') THEN
    RAISE NOTICE 'Role bowling_app does not exist; skipping grants (run npm run db:setup-user)';
    RETURN;
  END IF;

  -- No superuser, no RLS bypass, no role or database creation.
  ALTER ROLE bowling_app NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

  EXECUTE format('GRANT CONNECT ON DATABASE %I TO bowling_app', current_database());
  GRANT USAGE ON SCHEMA public TO bowling_app;

  -- Data access only: no DDL (CREATE on the schema is not granted).
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO bowling_app;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO bowling_app;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO bowling_app;

  -- Tables and functions created by later migrations (run by this same admin user).
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO bowling_app;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO bowling_app;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO bowling_app;

  -- The migration history is not the application's business.
  IF to_regclass('public.migrations') IS NOT NULL THEN
    REVOKE ALL ON public.migrations FROM bowling_app;
  END IF;
END $$;
