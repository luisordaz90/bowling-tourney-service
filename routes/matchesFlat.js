const express = require('express');
const router = express.Router();
const authorize = require('../middleware/authorize');
const { listMatches, createMatch, getMatchById, updateMatchStatus, reopenMatch, forfeitMatch, postponeMatch } = require('../controllers/matchesFlatController');

router.get('/', listMatches);
router.post('/', authorize('match:create'), createMatch);
router.get('/:matchId', getMatchById);
router.put('/:matchId/status', authorize('match:update'), updateMatchStatus);
router.post('/:matchId/reopen', authorize('match:update'), reopenMatch);
router.put('/:matchId/forfeit', authorize('match:update'), forfeitMatch);
router.put('/:matchId/postpone', authorize('match:update'), postponeMatch);

module.exports = router;
