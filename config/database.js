// config/database.js
//
// Two credential tiers:
//   DB_APP_USER / DB_APP_PASSWORD  — low-privilege bowling_app role (used by the server)
//   DB_USER     / DB_PASSWORD      — superuser fallback (used by run-migrations.js directly)
//
// The app pool connects as bowling_app. The migration runner creates its own pool
// using the admin credentials so that it can execute DDL.

const { Pool } = require('pg');

const dbConfig = {
  user:     process.env.DB_APP_USER      || process.env.DB_USER     || 'postgres',
  host:     process.env.DB_HOST          || 'localhost',
  database: process.env.DB_NAME          || 'bowling-tournament',
  password: process.env.DB_APP_PASSWORD  || process.env.DB_PASSWORD || 'password',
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
  pool,
  closePool,
};
