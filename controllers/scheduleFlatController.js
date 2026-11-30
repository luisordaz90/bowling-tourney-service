// controllers/scheduleFlatController.js
// Flat schedule endpoints — tournamentId comes from body/query instead of URL params.
// Delegates to existing scheduleController logic by shimming req.params.tournamentId.
const scheduleController = require('./scheduleController');
const { ValidationError } = require('../utils/errors');

// Helper: shim req.params.tournamentId from body or query, then delegate
function shim(handler) {
  return async (req, res, next) => {
    const tournamentId = req.body?.tournamentId || req.query?.tournamentId;
    if (!tournamentId) {
      throw new ValidationError('tournamentId is required');
    }
    req.params = { ...req.params, tournamentId };
    req.tournamentIdFromBody = !!req.body?.tournamentId;
    return handler(req, res, next);
  };
}

module.exports = {
  previewSchedule: shim(scheduleController.previewMatchMaking),
  generateSchedule: shim(scheduleController.generateMatches),
  getScheduleSummary: shim(scheduleController.getTournamentSchedule),
  deleteSchedule: shim(scheduleController.deleteTournamentSchedule),
  validateSchedule: shim(scheduleController.validateTournamentSchedule),
};
