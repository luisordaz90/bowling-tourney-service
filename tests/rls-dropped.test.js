// tests/rls-dropped.test.js
// KAN-73: no row-level security is left (migration 031). Access control lives in
// the service (tests/write-routes-authorized.test.js).
const { query, closePool } = require('../config/database');

afterAll(async () => {
  await closePool();
});

describe('Row-level security', () => {
  it('no policies remain', async () => {
    const result = await query("SELECT tablename, policyname FROM pg_policies WHERE schemaname = 'public'");
    expect(result.rows).toEqual([]);
  });

  it('no table has RLS enabled or forced', async () => {
    const result = await query(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND (c.relrowsecurity OR c.relforcerowsecurity)`);
    expect(result.rows).toEqual([]);
  });
});
