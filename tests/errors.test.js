// tests/errors.test.js
// Error framework (KAN-79): typed errors, the central handler, and async errors
// reaching it.
const express = require('express');
const request = require('supertest');
const { InvalidTokenError, InsufficientScopeError } = require('express-oauth2-jwt-bearer');
const app = require('../server');
const { closePool } = require('../config/database');
const { errorHandler, notFoundHandler } = require('../middleware/errorHandler');
const {
  ValidationError, ForbiddenError, ConflictError, notFound, missingReference,
} = require('../utils/errors');

afterAll(async () => {
  await closePool();
});

// A tiny app whose single route fails with `error`, thrown from an async handler.
function failingApp(error) {
  const fake = express();
  fake.use(express.json());
  fake.get('/boom', async () => { throw error; });
  fake.use(errorHandler);
  fake.use(notFoundHandler);
  return fake;
}

const pgError = (code, extra = {}) => Object.assign(new Error('pg says no'), { code, ...extra });

describe('errorHandler', () => {
  it.each([
    ['ValidationError', new ValidationError('Name is required'), 400, { error: 'Name is required', code: 'VALIDATION_ERROR' }],
    ['ForbiddenError', new ForbiddenError(), 403, { error: 'Forbidden', code: 'FORBIDDEN' }],
    ['notFound', notFound('Tournament'), 404, { error: 'Tournament not found', code: 'TOURNAMENT_NOT_FOUND' }],
    ['missingReference', missingReference('Team'), 400, { error: 'Team not found', code: 'TEAM_NOT_FOUND' }],
    ['ConflictError with details', new ConflictError('Tournament is full', 'TOURNAMENT_FULL', { maxTeams: 4 }), 409,
      { error: 'Tournament is full', code: 'TOURNAMENT_FULL', details: { maxTeams: 4 } }],
    ['invalid JWT', new InvalidTokenError('bad signature'), 401, { error: 'Authentication required', code: 'UNAUTHORIZED' }],
    ['insufficient scope', new InsufficientScopeError(), 403, { error: 'Forbidden', code: 'FORBIDDEN' }],
    ['malformed UUID', pgError('22P02'), 400, { error: 'Invalid input value', code: 'INVALID_INPUT' }],
    ['unique violation', pgError('23505'), 409, { error: 'Resource already exists', code: 'ALREADY_EXISTS' }],
    ['FK on insert', pgError('23503', { detail: 'Key (team_id)=(x) is not present in table "teams".' }), 400,
      { error: 'Referenced resource does not exist', code: 'INVALID_REFERENCE' }],
    ['FK on delete', pgError('23503', { detail: 'Key (id)=(x) is still referenced from table "scores".' }), 409,
      { error: 'Resource is still referenced by other records', code: 'RESOURCE_IN_USE' }],
    ['trigger rule', pgError('P0001', { message: 'Player is already assigned to another team in this league' }), 409,
      { error: 'Player is already assigned to another team in this league', code: 'RULE_VIOLATION' }],
  ])('maps %s', async (_, error, status, body) => {
    const res = await request(failingApp(error)).get('/boom');
    expect(res.status).toBe(status);
    expect(res.body).toEqual(body);
  });

  it('hides the message of unknown errors behind a generic 500', async () => {
    const res = await request(failingApp(new Error('relation "secret_table" does not exist'))).get('/boom');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal server error', code: 'INTERNAL' });
  });

  it('catches errors thrown synchronously in a handler', async () => {
    const fake = express();
    fake.get('/sync', () => { throw new ValidationError('sync'); });
    fake.use(errorHandler);
    const res = await request(fake).get('/sync');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });
});

describe('Errors from the real app', () => {
  it('unknown route → 404 ROUTE_NOT_FOUND', async () => {
    const res = await request(app).get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Route not found', code: 'ROUTE_NOT_FOUND' });
  });

  it('malformed JSON body → 400 INVALID_JSON', async () => {
    const res = await request(app).post('/api/leagues').set('Content-Type', 'application/json').send('{"name":');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_JSON');
  });

  it('permission denied → 403 FORBIDDEN', async () => {
    const res = await request(app).post('/api/leagues').set('X-User-Role', 'player').send({ name: 'Nope' });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Forbidden', code: 'FORBIDDEN' });
  });
});
