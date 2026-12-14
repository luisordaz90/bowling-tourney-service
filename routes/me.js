const express = require('express');
const router = express.Router();
const {
  getMyTeams,
  getMyLeagues,
  getMyDashboard,
  getMyStatistics,
  getMyHandicapHistory,
  getMyHistory,
  getMyMatches,
  getMyLeagueHistory,
} = require('../controllers/meController');

router.get('/teams', getMyTeams);
router.get('/leagues', getMyLeagues);
router.get('/dashboard', getMyDashboard);
router.get('/statistics', getMyStatistics);
router.get('/statistics/handicap-history', getMyHandicapHistory);
router.get('/history', getMyHistory);
router.get('/matches', getMyMatches);
router.get('/league-history', getMyLeagueHistory);

module.exports = router;
