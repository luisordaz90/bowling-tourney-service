-- Migration 031: drop row-level security (KAN-73, decision KAN-32 e)
--
-- The policies only checked team_id = app.current_team_id, which the service set
-- from the request itself, so they added no independent check. They silently
-- dropped legitimate system writes (opponent stats, open-format scores, roster
-- removals) and were bypassed entirely by superuser connections. Access control
-- now lives in the service: every write route has an authorize() guard
-- (tests/write-routes-authorized.test.js) that checks the caller's grants
-- against the resource's owner.
--
-- Drops every policy and disables RLS on every table in the public schema that
-- has it, whatever earlier migrations or manual changes left behind (the dev DB
-- had four tables, not the two migration 020 describes).

DO $$
DECLARE
  pol record;
  tbl record;
BEGIN
  FOR pol IN SELECT schemaname, tablename, policyname FROM pg_policies WHERE schemaname = 'public' LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', pol.policyname, pol.schemaname, pol.tablename);
  END LOOP;

  FOR tbl IN
    SELECT n.nspname AS schemaname, c.relname AS tablename
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND (c.relrowsecurity OR c.relforcerowsecurity)
  LOOP
    EXECUTE format('ALTER TABLE %I.%I NO FORCE ROW LEVEL SECURITY', tbl.schemaname, tbl.tablename);
    EXECUTE format('ALTER TABLE %I.%I DISABLE ROW LEVEL SECURITY', tbl.schemaname, tbl.tablename);
  END LOOP;
END $$;
