// tests/setup.js
// Runs in each test worker before test files are loaded.
// Sets env vars BEFORE dotenv.config() in server.js can override them.
process.env.DB_NAME = 'bowling-tourney-test';
process.env.DB_HOST = process.env.DB_HOST || 'localhost';
process.env.DB_PORT = process.env.DB_PORT || '5435';
process.env.NODE_ENV = 'test';
// Silence pino logs during tests
process.env.LOG_LEVEL = 'silent';

// Tests connect as the admin user (postgres), which global-setup also uses to
// recreate and migrate the test DB. tests/app-role.test.js runs app flows as the
// low-privilege bowling_app role via PGOPTIONS. There is no RLS (KAN-73).
process.env.DB_APP_USER     = process.env.DB_USER     || 'postgres';
process.env.DB_APP_PASSWORD = process.env.DB_PASSWORD || 'example';
