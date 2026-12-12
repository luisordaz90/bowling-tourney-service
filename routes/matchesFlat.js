const express = require('express');
const router = express.Router();
const authorize = require('../middleware/authorize');
const { listMatches, createMatch, getMatchById, updateMatchStatus, reopenMatch } = require('../controllers/matchesFlatController');

router.get('/', listMatches);
router.post('/', authorize('match:create'), createMatch);
router.get('/:matchId', getMatchById);
router.put('/:matchId/status', authorize('match:update'), updateMatchStatus);
router.post('/:matchId/reopen', authorize('match:update'), reopenMatch);

module.exports = router;
