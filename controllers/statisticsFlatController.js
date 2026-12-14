// controllers/statisticsFlatController.js
// Flat statistics endpoints — tournamentId from query/body, shimmed to existing controller.
const statisticsController = require('./statisticsController');
const { ValidationError } = require('../utils/errors');

function shim(handler) {
  return async (req, res, next) => {
    const tournamentId = req.query?.tournamentId || req.body?.tournamentId;
    if (!tournamentId) {
      throw new ValidationError('tournamentId is required');
    }
    req.params = { ...req.params, tournamentId };
    return handler(req, res, next);
  };
}

module.exports = {
  getStandings: shim(statisticsController.getStandings),
  getStatistics: shim(statisticsController.getStatistics),
  getPlayerStats: (req, res, next) => {
    const tournamentId = req.query?.tournamentId;
    if (!tournamentId) throw new ValidationError('tournamentId is required');
    req.params = { ...req.params, tournamentId };
    return statisticsController.getPlayerTournamentStatistics(req, res, next);
  },
  getPlayerHandicapHistory: (req, res, next) => {
    const tournamentId = req.query?.tournamentId;
    if (!tournamentId) throw new ValidationError('tournamentId is required');
    req.params = { ...req.params, tournamentId };
    return statisticsController.getPlayerHandicapHistory(req, res, next);
  },
  // Across tournaments (KAN-66): no tournamentId.
  getPlayerHistory: statisticsController.getPlayerHistory,
  getAllPlayerStats: (req, res, next) => {
    const tournamentId = req.query?.tournamentId;
    if (!tournamentId) throw new ValidationError('tournamentId is required');
    req.params = { ...req.params, tournamentId };
    return statisticsController.getTournamentPlayersStatistics(req, res, next);
  },
  getTeamStats: (req, res, next) => {
    const tournamentId = req.query?.tournamentId;
    if (!tournamentId) throw new ValidationError('tournamentId is required');
    req.params = { ...req.params, tournamentId };
    return statisticsController.getTeamTournamentStatistics(req, res, next);
  },
  getAllTeamStats: (req, res, next) => {
    const tournamentId = req.query?.tournamentId;
    if (!tournamentId) throw new ValidationError('tournamentId is required');
    req.params = { ...req.params, tournamentId };
    return statisticsController.getTournamentTeamsStatistics(req, res, next);
  },
  updatePlayerStats: (req, res, next) => {
    const tournamentId = req.body?.tournamentId;
    if (!tournamentId) throw new ValidationError('tournamentId is required in body');
    req.params = { ...req.params, tournamentId };
    req.tournamentIdFromBody = true;
    return statisticsController.updatePlayerStatistics(req, res, next);
  },
  updateTeamStats: (req, res, next) => {
    const tournamentId = req.body?.tournamentId;
    if (!tournamentId) throw new ValidationError('tournamentId is required in body');
    req.params = { ...req.params, tournamentId };
    req.tournamentIdFromBody = true;
    return statisticsController.updateTeamStatistics(req, res, next);
  },
};
