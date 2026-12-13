// controllers/matchesFlatController.js
// Flat match endpoints.
const { query } = require('../config/database');
const { ValidationError } = require('../utils/errors');
const { toCamelCase } = require('../utils/helpers');
const matchesController = require('./matchesController');
const scheduleController = require('./scheduleController');

const listMatches = async (req, res, next) => {
  const { tournamentId, sessionNumber } = req.query;
  if (!tournamentId) {
    throw new ValidationError('tournamentId query param is required');
  }

  // If sessionNumber provided, use getRoundMatches; otherwise getAllMatchesForTournament
  req.params = { ...req.params, tournamentId };
  if (sessionNumber) {
    req.params.sessionNumber = sessionNumber;
    return scheduleController.getRoundMatches(req, res, next);
  }
  return scheduleController.getAllMatchesForTournament(req, res, next);
};

const createMatch = async (req, res, next) => {
  const { tournamentId } = req.body;
  if (!tournamentId) {
    throw new ValidationError('tournamentId is required in body');
  }
  req.params = { ...req.params, tournamentId };
  req.tournamentIdFromBody = true;
  return matchesController.createMatch(req, res, next);
};

module.exports = {
  listMatches,
  createMatch,
  // These are already flat (use :matchId param)
  getMatchById: matchesController.getMatchById,
  updateMatchStatus: matchesController.updateMatchStatus,
  reopenMatch: matchesController.reopenMatch,
  forfeitMatch: matchesController.forfeitMatch,
  postponeMatch: matchesController.postponeMatch,
};
