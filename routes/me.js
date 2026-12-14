const express = require('express');
const router = express.Router();
const {
  getMe,
  getMyTeams,
  getMyLeagues,
  getMyDashboard,
  getMyStatistics,
  getMyHandicapHistory,
  getMyHistory,
  getMyMatches,
  getMyLeagueHistory,
} = require('../controllers/meController');

// Deprecated (KAN-19): use /leagues?scope=playing.
const deprecate = (replacement) => (req, res, next) => {
  const logger = require('../config/logger');
  logger.warn({ deprecated: req.originalUrl, replacement }, 'Deprecated endpoint called.');
  res.set('Deprecation', 'true');
  res.set('Link', `</api${replacement}>; rel="successor-version"`);
  next();
};

router.get('/', getMe);
router.get('/teams', getMyTeams);
router.get('/leagues', deprecate('/leagues?scope=playing'), getMyLeagues);
router.get('/dashboard', getMyDashboard);
router.get('/statistics', getMyStatistics);
router.get('/statistics/handicap-history', getMyHandicapHistory);
router.get('/history', getMyHistory);
router.get('/matches', getMyMatches);
router.get('/league-history', getMyLeagueHistory);

module.exports = router;
