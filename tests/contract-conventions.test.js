// tests/contract-conventions.test.js
// API response conventions (KAN-82), checked against bowling_api_oas.yaml.
// The contract tests already guarantee the spec matches real responses, so a
// rule on the spec is a rule on the API.
//
// Operations that don't follow a rule yet are listed in KNOWN_VIOLATIONS with the
// ticket that migrates them. A new violation fails, and so does a listed
// operation that no longer violates the rule: remove it from the list in the PR
// that fixes it. Deprecated operations are exempt; they keep their shape until
// they are removed.
const { loadSpec, deref, specOperations, usesSchema, nonCamelKeys } = require('./contract/oas');

const spec = loadSpec();
const operations = Object.entries(specOperations(spec)).filter(([, o]) => !o.deprecated);

const KNOWN_VIOLATIONS = {
  // 1. Numbers are numbers: KAN-29
  numbers: [
    'GET /api/me/dashboard',
    'GET /api/me/statistics',
    'GET /api/matches/{matchId}',
    'GET /api/matches/{matchId}/team-scores',
    'PUT /api/statistics/players/{playerId}',
    'PUT /api/statistics/teams/{teamId}',
  ],
  // 2. One response shape per endpoint: KAN-27
  oneShape: [
    'GET /api/matches',
    'GET /api/scores',
    'GET /api/standings',
  ],
  // 4. DELETE returns 204: KAN-80
  delete204: [
    'DELETE /api/leagues/{leagueId}/admins/{playerId}',
    'DELETE /api/registrations/players/{playerId}',
    'DELETE /api/schedule',
    'DELETE /api/scores/{playerId}',
  ],
  // 5. camelCase request keys: KAN-77
  camelCase: [
    'POST /api/tournaments',
  ],
  // 7. Collections use { items, pagination }: KAN-26
  collections: [
    'GET /api/leagues',
    'GET /api/leagues/{leagueId}/violations',
    'GET /api/tournaments',
    'GET /api/teams',
    'GET /api/players',
    'GET /api/players/{playerId}/teams',
    'GET /api/me/teams',
    'GET /api/me/leagues',
    'GET /api/me/statistics',
    'GET /api/me/league-history',
    'GET /api/registrations/teams',
    'GET /api/registrations/players',
    'GET /api/sessions',
    'GET /api/matches/{matchId}/player-scores',
    'GET /api/matches/{matchId}/team-scores',
    'GET /api/statistics/players',
    'GET /api/statistics/teams',
    'GET /api/tournaments/{tournamentId}/matches',
  ],
};

const successResponses = o => Object.entries(o.op.responses)
  .filter(([status]) => status.startsWith('2'))
  .map(([status, response]) => [status, deref(spec, response)]);

const bodySchema = response => deref(spec, response?.content?.['application/json']?.schema);

const RULES = {
  numbers: o => successResponses(o).some(([, r]) => usesSchema(spec, r, 'DecimalString')),
  oneShape: o => successResponses(o).some(([, r]) => {
    const schema = bodySchema(r);
    return !!(schema?.oneOf || schema?.anyOf) && !schema.discriminator;
  }),
  delete204: o => o.method === 'delete'
    && successResponses(o).some(([status]) => status !== '204'),
  camelCase: o => nonCamelKeys(spec, deref(spec, o.op.requestBody)?.content?.['application/json']?.schema).length > 0,
  collections: o => o.method === 'get' && bodySchema(deref(spec, o.op.responses['200']))?.type === 'array',
};

describe('API response conventions', () => {
  for (const [rule, violates] of Object.entries(RULES)) {
    describe(rule, () => {
      const actual = operations.filter(([, o]) => violates(o)).map(([key]) => key).sort();
      const known = [...KNOWN_VIOLATIONS[rule]].sort();

      it('has no new violations', () => {
        expect(actual.filter(key => !known.includes(key))).toEqual([]);
      });

      it('has no stale entries in KNOWN_VIOLATIONS', () => {
        expect(known.filter(key => !actual.includes(key))).toEqual([]);
      });
    });
  }

  describe('errors', () => {
    it('the Error schema requires error and code', () => {
      expect(spec.components.schemas.Error.required).toEqual(expect.arrayContaining(['error', 'code']));
    });

    it('every 4xx/5xx response uses the Error schema', () => {
      const offenders = operations.flatMap(([key, o]) => Object.entries(o.op.responses)
        .filter(([status]) => /^[45]/.test(status))
        .filter(([, response]) => deref(spec, response)?.content?.['application/json']?.schema?.$ref
          !== '#/components/schemas/Error')
        .map(([status]) => `${key} ${status}`));
      expect(offenders).toEqual([]);
    });
  });

  it.todo('6. date-time values are UTC with Z, date values are YYYY-MM-DD (KAN-81)');
});
