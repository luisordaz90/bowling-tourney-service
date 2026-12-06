const express = require('express');
const router = express.Router();
const authorize = require('../middleware/authorize');
const { createSession, getSessions, updateSessionStatus, updateSession, deleteSession } = require('../controllers/sessionsController');

router.post('/', authorize('session:create'), createSession);
router.get('/', getSessions);
router.put('/:id/status', authorize('session:update'), updateSessionStatus);
router.put('/:id', authorize('session:update'), updateSession);
router.delete('/:id', authorize('session:delete'), deleteSession);

module.exports = router;
