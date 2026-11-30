// utils/errors.js
// Typed errors for API Response Convention 3: the error handler turns them into
// `{ error, code, details? }` with the matching status.
//
//   400 ValidationError   invalid input, including IDs in the body that don't exist
//   401 UnauthorizedError missing or invalid credentials
//   403 ForbiddenError    authenticated but not allowed
//   404 NotFoundError     the resource identified by the URL (path or query) doesn't exist
//   409 ConflictError     the request conflicts with the current state or a rule

class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = this.constructor.name;
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

class ValidationError extends AppError {
  constructor(message, code = 'VALIDATION_ERROR', details) {
    super(400, code, message, details);
  }
}

class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required', code = 'UNAUTHORIZED', details) {
    super(401, code, message, details);
  }
}

class ForbiddenError extends AppError {
  constructor(message = 'Forbidden', code = 'FORBIDDEN', details) {
    super(403, code, message, details);
  }
}

class NotFoundError extends AppError {
  constructor(message, code, details) {
    super(404, code, message, details);
  }
}

class ConflictError extends AppError {
  constructor(message, code = 'CONFLICT', details) {
    super(409, code, message, details);
  }
}

// 'Tournament' → 'TOURNAMENT_NOT_FOUND'; 'League session' → 'LEAGUE_SESSION_NOT_FOUND'
const notFoundCode = resource => `${resource.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_NOT_FOUND`;

// The resource in the URL doesn't exist → 404.
const notFound = resource => new NotFoundError(`${resource} not found`, notFoundCode(resource));

// An ID sent in the body doesn't exist → 400.
const missingReference = resource => new ValidationError(`${resource} not found`, notFoundCode(resource));

module.exports = {
  AppError, ValidationError, UnauthorizedError, ForbiddenError, NotFoundError, ConflictError,
  notFound, missingReference,
};
