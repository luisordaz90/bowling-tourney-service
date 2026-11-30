// utils/asyncErrors.js
// Express 4 doesn't catch rejected promises from async handlers, so an error
// thrown in an async controller would never reach errorHandler. This wraps
// every route and middleware layer so a rejection is passed to next(err).
// Require it once, before any router is created. Express 5 does this natively;
// remove this file when upgrading.

const Layer = require('express/lib/router/layer');

const originalHandle = Layer.prototype.handle_request;

if (!originalHandle.asyncAware) {
  Layer.prototype.handle_request = function handleRequest(req, res, next) {
    // Error-handling middleware (4 args) keeps Express's own handling.
    if (this.handle.length > 3) return originalHandle.call(this, req, res, next);
    try {
      const result = this.handle(req, res, next);
      if (result && typeof result.catch === 'function') result.catch(next);
    } catch (error) {
      next(error);
    }
  };
  Layer.prototype.handle_request.asyncAware = true;
}
