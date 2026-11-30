// server.js
require('dotenv').config({
  path: './.env.local'
});
const express = require('express');
require('./utils/asyncErrors');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const fs = require('fs');
const yaml = require('yaml');
const swaggerUi = require('swagger-ui-express');
const { auth } = require('express-oauth2-jwt-bearer');

// Import database configuration
const { pool, closePool } = require('./config/database');
const { toCamelCase } = require('./utils/helpers');


// Import routes
const tournamentRoutes = require('./routes/tournaments');
const registrationRoutes = require('./routes/registration');
const registrationsRoutes = require('./routes/registrations');
const scheduleRoutes = require('./routes/schedule');
const scoringRoutes = require('./routes/scoring');
const standingsRoutes = require('./routes/standings');
const teamRoutes = require('./routes/teams');
const playerRoutes = require('./routes/players');
const sessionsFlatRoutes = require('./routes/sessionsFlat');
const scheduleFlatRoutes = require('./routes/scheduleFlat');
const matchRoutes = require('./routes/matches');
const scoresFlatRoutes = require('./routes/scoresFlat');
const matchesFlatRoutes = require('./routes/matchesFlat');
const standingsFlatRoutes = require('./routes/standingsFlat');
const statisticsFlatRoutes = require('./routes/statisticsFlat');
const playerStatisticsRoutes = require('./routes/playerStatistics');
const teamStatisticsRoutes = require('./routes/teamStatistics');
const leagueRoutes = require('./routes/leagues');
const meRoutes = require('./routes/me');

// Import middleware
const { errorHandler, notFoundHandler } = require('./middleware/errorHandler');
const requestLogger = require('./middleware/requestLogger');
const requirePlayer = require('./middleware/requirePlayer');
const requireTeamContext = require('./middleware/requireTeamContext');
const loadAccessContext = require('./middleware/loadAccessContext');
const logger = require('./config/logger');
const { authDisabled, assertSafeAuthConfig } = require('./utils/authMode');

const app = express();
const PORT = process.env.PORT || 3000;

// JWT Authentication middleware (optional)
const jwtCheck = auth({
  audience: process.env.AUTH0_AUDIENCE || 'https://bowling-tournament-api.com',
  issuerBaseURL: process.env.AUTH0_ISSUER_BASE_URL || 'https://dev-kz81v58cw0fx3buw.us.auth0.com/',
  tokenSigningAlg: 'RS256'
});

// Basic middleware
app.use(express.json({ limit: '1mb' }));

try {
  assertSafeAuthConfig();
} catch (error) {
  logger.error(error.message);
  process.exit(1);
}

const corsOrigin = process.env.CORS_ORIGIN;
if (!corsOrigin && process.env.NODE_ENV === 'production') {
  logger.error('CORS_ORIGIN must be set in production');
  process.exit(1);
}
app.use(cors({
  origin: corsOrigin || '*',
  credentials: true
}));

// Rate limiting (disabled in test environment)
if (process.env.NODE_ENV !== 'test') {
  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 200,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later' }
  });
  app.use('/api', apiLimiter);
}

// Request logging middleware
app.use(requestLogger);

// Swagger documentation
try {
  const file = fs.readFileSync('./bowling_api_oas.yaml', 'utf8');
  const swaggerDocument = yaml.parse(file);
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
  logger.info('Swagger documentation available at /api-docs');
} catch (error) {
  logger.warn('Could not load Swagger documentation:', error.message);
}



// Middleware to modify the response body
const outputFormatter = (req, res, next) => {
    const originalJson = res.json;
    res.json = function (body) {
        originalJson.call(this, toCamelCase(body));
    }
    next();
};

// Health check endpoint (unauthenticated)
app.get('/api/health', async (req, res) => {
  try {
    // Test database connection
    const result = await pool.query('SELECT NOW() as server_time, version() as postgres_version');
    const dbStatus = result.rows[0];

    res.json({
      status: 'OK',
      timestamp: new Date(),
      message: 'Bowling Tournament API is running',
      database: {
        connected: true,
        server_time: dbStatus.server_time,
        postgres_version: dbStatus.postgres_version.split(' ')[0]
      },
      environment: process.env.NODE_ENV || 'development',
      version: process.env.npm_package_version || '1.0.0'
    });
  } catch (error) {
    logger.error('Health check failed:', error);
    res.status(503).json({
      status: 'ERROR',
      timestamp: new Date(),
      message: 'Database connection failed',
      error: error.message
    });
  }
});

// JWT authentication + player resolution + team RLS context
// SKIP_AUTH=true bypasses JWT for local development; refused in production (see above)
if (!authDisabled()) {
  app.use('/api', jwtCheck);
  app.use('/api', requirePlayer);
}
// Grants run in all environments (test headers stand in for the token while JWT auth is off)
app.use('/api', loadAccessContext);
if (!authDisabled()) {
  app.use('/api', requireTeamContext);
}

// API Routes
app.use('/api/tournaments', outputFormatter, tournamentRoutes);
app.use('/api/registrations', outputFormatter, registrationsRoutes);
app.use('/api/tournaments', outputFormatter, registrationRoutes);
app.use('/api/tournaments', outputFormatter, scheduleRoutes);
app.use('/api/tournaments', outputFormatter, scoringRoutes);
app.use('/api/tournaments', outputFormatter, standingsRoutes);
app.use('/api/me', outputFormatter, meRoutes);
app.use('/api/teams', outputFormatter, teamRoutes);
app.use('/api/players', outputFormatter, playerRoutes);
app.use('/api/sessions', outputFormatter, sessionsFlatRoutes);
app.use('/api/schedule', outputFormatter, scheduleFlatRoutes);
app.use('/api/scores', outputFormatter, scoresFlatRoutes);
app.use('/api/matches', outputFormatter, matchesFlatRoutes);
app.use('/api/standings', outputFormatter, standingsFlatRoutes);
app.use('/api/statistics', outputFormatter, statisticsFlatRoutes);
app.use('/api/matches', outputFormatter, matchRoutes); // legacy match routes
app.use('/api/player-statistics', outputFormatter, playerStatisticsRoutes);
app.use('/api/team-statistics', outputFormatter, teamStatisticsRoutes);
app.use('/api/leagues', outputFormatter, leagueRoutes);



// Error handling middleware
app.use(errorHandler);
app.use(notFoundHandler);

// Graceful shutdown
const gracefulShutdown = async () => {
  logger.info('Received shutdown signal, closing HTTP server...');
  
  try {
    await closePool();
    logger.info('Database connections closed.');
  } catch (error) {
    logger.error('Error during shutdown:', error);
  }
  
  process.exit(0);
};

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);

// Start server
const server = app.listen(PORT, () => {
  logger.info({
    port: PORT,
    environment: process.env.NODE_ENV || 'development',
    apiDocs: `http://localhost:${PORT}/api-docs`,
    healthCheck: `http://localhost:${PORT}/api/health`
  }, `🎳 Bowling Tournament API running on port ${PORT}`);
  
  // Test database connection on startup
  pool.query('SELECT NOW() as connection_time')
    .then(result => {
      logger.info(`🗄️  Database connected at: ${result.rows[0].connection_time}`);
    })
    .catch(error => {
      logger.error('❌ Database connection failed:', error.message);
      logger.error('Please check your database configuration in .env file');
    });
});

module.exports = app;