// middleware/errorHandler.js
// Central error handler: every error becomes `{ error, code, details? }`
// (API Response Convention 3). Unknown errors are logged and answered with a
// generic 500, so internal messages never reach the client.

const { UnauthorizedError: JwtError } = require('express-oauth2-jwt-bearer');
const logger = require('../config/logger');
const { AppError } = require('../utils/errors');

// PostgreSQL errors that are caused by the request, not by the server.
function fromPostgres(err) {
  switch (err.code) {
    case '22P02': // invalid_text_representation, e.g. a malformed UUID
    case '22007': // invalid_datetime_format
    case '22008': // datetime_field_overflow
      return { status: 400, code: 'INVALID_INPUT', error: 'Invalid input value' };
    case '23514': // check_violation
      return { status: 400, code: 'VALIDATION_ERROR', error: 'Value violates a constraint' };
    case '23505': // unique_violation
      return { status: 409, code: 'ALREADY_EXISTS', error: 'Resource already exists' };
    case '23503': // foreign_key_violation
      return /still referenced/.test(err.detail || '')
        ? { status: 409, code: 'RESOURCE_IN_USE', error: 'Resource is still referenced by other records' }
        : { status: 400, code: 'INVALID_REFERENCE', error: 'Referenced resource does not exist' };
    case 'P0001': // raise_exception from a trigger: a business rule
      return { status: 409, code: 'RULE_VIOLATION', error: err.message };
    case 'BT001': // write to a completed or cancelled tournament (migration 046)
      return { status: 409, code: 'TOURNAMENT_CLOSED', error: err.message };
    default:
      return null;
  }
}

function toResponse(err) {
  if (err instanceof AppError) {
    return { status: err.status, code: err.code, error: err.message, details: err.details };
  }
  if (err instanceof JwtError) {
    return err.status === 403
      ? { status: 403, code: 'FORBIDDEN', error: 'Forbidden' }
      : { status: 401, code: 'UNAUTHORIZED', error: 'Authentication required' };
  }
  if (err.type === 'entity.parse.failed') {
    return { status: 400, code: 'INVALID_JSON', error: 'Request body is not valid JSON' };
  }
  if (err.type === 'entity.too.large') {
    return { status: 413, code: 'PAYLOAD_TOO_LARGE', error: 'Request body is too large' };
  }
  return fromPostgres(err);
}

// eslint-disable-next-line no-unused-vars
const errorHandler = (err, req, res, next) => {
  const known = toResponse(err);
  if (!known) {
    logger.error({ err, url: req.originalUrl, method: req.method }, err.message);
    return res.status(500).json({ error: 'Internal server error', code: 'INTERNAL' });
  }
  if (known.status >= 500) logger.error({ err, url: req.originalUrl, method: req.method }, err.message);
  const body = { error: known.error, code: known.code };
  if (known.details !== undefined) body.details = known.details;
  res.status(known.status).json(body);
};

const notFoundHandler = (req, res) => {
  res.status(404).json({ error: 'Route not found', code: 'ROUTE_NOT_FOUND' });
};

module.exports = {
  errorHandler,
  notFoundHandler,
};
