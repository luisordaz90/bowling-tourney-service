const express = require('express');
const router = express.Router();
const authorize = require('../middleware/authorize');
const { getTeamById, updateTeam, getTeams, createTeam, deleteTeam } = require('../controllers/teamController');

router.get('/', getTeams);
router.post('/', authorize('team:create'), createTeam);
router.get('/:teamId', getTeamById);
router.put('/:teamId', authorize('team:update'), updateTeam);
router.delete('/:teamId', authorize('team:delete'), deleteTeam);

module.exports = router;