// controllers/scoresFlatController.js
// Flat score endpoints — tournamentId/sessionNumber from body/query, shimmed to existing controller.
const scoresController = require('./scoresController');
const { ValidationError } = require('../utils/errors');

function shimScores(handler, { paramsFromBody = false } = {}) {
  return async (req, res, next) => {
    const tournamentId = paramsFromBody ? req.body?.tournamentId : (req.body?.tournamentId || req.query?.tournamentId);
    const sessionNumber = paramsFromBody ? req.body?.sessionNumber : (req.body?.sessionNumber || req.query?.sessionNumber);

    if (!tournamentId || !sessionNumber) {
      throw new ValidationError('tournamentId and sessionNumber are required');
    }

    req.params = { ...req.params, tournamentId, sessionNumber };
    req.scopeFromBody = !!req.body?.tournamentId;
    return handler(req, res, next);
  };
}

module.exports = {
  submitScore: shimScores(scoresController.submitScore, { paramsFromBody: true }),
  getScores: shimScores(scoresController.getScores),
  updateScore: shimScores(scoresController.updateScore),
  deleteScore: shimScores(scoresController.deleteScore),
};
