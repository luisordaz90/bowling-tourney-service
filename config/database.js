// config/database.js
//
// Two credential tiers:
//   DB_APP_USER / DB_APP_PASSWORD  — low-privilege bowling_app role (used by the server)
//   DB_USER     / DB_PASSWORD      — admin role (used by run-migrations.js and the setup
//                                    scripts directly, never by the server)
//
// Outside tests the server requires the app credentials: there is no fallback to the
// admin user, and server.js refuses to start if the connected role is a superuser
// or can bypass RLS (KAN-74). Tests connect as the admin user unless a suite sets
// PGOPTIONS='-c role=bowling_app'.

const { Pool, types } = require('pg');

// Numbers are numbers (API Response Convention 1, KAN-29): pg returns NUMERIC and
// BIGINT (including COUNT(*) and SUM of integers) as strings by default.
types.setTypeParser(types.builtins.NUMERIC, value => parseFloat(value));
types.setTypeParser(types.builtins.INT8, value => parseInt(value, 10));
// Calendar dates stay 'YYYY-MM-DD' strings (Convention 6, KAN-81); the default parser
// makes a JS Date at local midnight, which shifts the day once serialized as UTC.
types.setTypeParser(types.builtins.DATE, value => value);

const isTest = process.env.NODE_ENV === 'test';
if (!isTest && (!process.env.DB_APP_USER || !process.env.DB_APP_PASSWORD)) {
  throw new Error('DB_APP_USER and DB_APP_PASSWORD must be set: the server connects as the '
    + 'low-privilege app role (create it with `npm run db:setup-user`)');
}

const dbConfig = {
  user:     process.env.DB_APP_USER      || (isTest ? process.env.DB_USER || 'postgres' : undefined),
  host:     process.env.DB_HOST          || 'localhost',
  database: process.env.DB_NAME          || 'bowling-tournament',
  password: process.env.DB_APP_PASSWORD  || (isTest ? process.env.DB_PASSWORD || 'password' : undefined),
  port:     process.env.DB_PORT          || 5432,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
};

const pool = new Pool(dbConfig);

pool.on('error', (err) => {
  console.error('Unexpected error on idle client', err);
  process.exit(-1);
});

// Basic query helper — no team context (use for public/admin reads).
const query = async (text, params) => {
  const start = Date.now();
  try {
    const result = await pool.query(text, params);
    const duration = Date.now() - start;
    console.log('Executed query', { text, duration, rows: result.rowCount });
    return result;
  } catch (error) {
    console.error('Database query error:', { text, params, error: error.message });
    throw error;
  }
};

// Transaction helper.
//
// Always creates a fresh client + transaction with proper COMMIT/ROLLBACK.
const withTransaction = async (callback) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
};

// Throws if the connected role could get around the service's access control.
async function assertLeastPrivilege() {
  const result = await pool.query(
    'SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
  );
  const { role, rolsuper, rolbypassrls } = result.rows[0];
  if (rolsuper || rolbypassrls) {
    throw new Error(`Connected as "${role}", which is a superuser or can bypass RLS. `
      + 'The server must connect as the low-privilege app role (DB_APP_USER).');
  }
  return role;
}

const closePool = async () => {
  try {
    await pool.end();
    console.log('Database pool closed');
  } catch (error) {
    console.error('Error closing database pool:', error);
  }
};

module.exports = {
  query,
  withTransaction,
  assertLeastPrivilege,
  pool,
  closePool,
};
