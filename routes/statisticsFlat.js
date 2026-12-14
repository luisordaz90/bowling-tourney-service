const express = require('express');
const router = express.Router();
const authorize = require('../middleware/authorize');
const {
  getStatistics,
  getAllPlayerStats,
  getPlayerStats,
  getPlayerHandicapHistory,
  getPlayerHistory,
  getAllTeamStats,
  getTeamStats,
  updatePlayerStats,
  updateTeamStats,
} = require('../controllers/statisticsFlatController');

const deprecate = (replacement) => (req, res, next) => {
  const logger = require('../config/logger');
  logger.warn({ deprecated: req.originalUrl, replacement }, 'Deprecated endpoint called.');
  res.set('Deprecation', 'true');
  res.set('Link', `</api${replacement}>; rel="successor-version"`);
  next();
};

// Public — aggregate stats
router.get('/', getStatistics);

// Authenticated — detailed stats
router.get('/players', getAllPlayerStats);
router.get('/players/:playerId', getPlayerStats);
router.get('/players/:playerId/handicap-history', getPlayerHandicapHistory);
router.get('/players/:playerId/history', getPlayerHistory);
router.get('/teams', getAllTeamStats);
router.get('/teams/:teamId', getTeamStats);

// Admin only — manual overwrites, deprecated (KAN-64): statistics are derived from
// scores, so the next match completion overwrites them. Correct a result by
// reopening the match and fixing its scores.
router.put('/players/:playerId', deprecate('/matches/:matchId/reopen'), authorize('statistics:update'), updatePlayerStats);
router.put('/teams/:teamId', deprecate('/matches/:matchId/reopen'), authorize('statistics:update'), updateTeamStats);

module.exports = router;
