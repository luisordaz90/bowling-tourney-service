const express = require('express');
const router = express.Router();
const authorize = require('../middleware/authorize');
const {
  registerTeam,
  getRegisteredTeams,
  unregisterTeam,
  registerPlayer,
  getRegisteredPlayers,
  removePlayer,
  registerSolo,
} = require('../controllers/registrationsController');

// Team registration
router.post('/teams', authorize('registration:team:manage'), registerTeam);
router.get('/teams', getRegisteredTeams);
router.delete('/teams/:teamId', authorize('registration:team:manage'), unregisterTeam);

// Individual entrants (solo tournaments)
router.post('/solo', authorize('registration:team:manage'), registerSolo);

// Player roster
router.post('/players', authorize('registration:player:manage'), registerPlayer);
router.get('/players', getRegisteredPlayers);
router.delete('/players/:playerId', authorize('registration:player:manage'), removePlayer);

module.exports = router;
