// config/tournamentConfig.js
// The tournament config schema (KAN-77): one place for each setting's type,
// range and default, used by tournament create/update and league defaults.
//
// Stored with snake_case keys (tournaments.config, leagues.default_config); the API
// uses camelCase (convention 5): fromApi() converts input, and responses are
// converted by the output formatter like every other body.

const { ValidationError } = require('../utils/errors');

const int = (min, { nullable = false, max } = {}) => ({ kind: 'int', min, max, nullable });
const num = (min, max) => ({ kind: 'number', min, max });

// Settings, by area. `caps` maps a player category to its handicap cap.
const SCHEMA = {
  sessions: {
    total: int(1),
    frequency: { kind: 'string' },
    games_per_session: int(1, { max: 10 }),
    lineup_size: int(1),
  },
  registration: {
    max_teams: int(1),
    roster_min: int(1),
    roster_max: int(1, { nullable: true }),
  },
  handicap: {
    base_score: int(0, { max: 300 }),
    percentage: num(0, 100),
    floor: int(0),
    cap: int(0, { nullable: true }),
    caps: { kind: 'map', value: int(0) },
    min_games: int(0),
  },
  points: {
    per_game_win: num(0),
    per_game_tie: num(0),
    per_series_win: num(0),
    per_series_tie: num(0),
    bonus_categories: { kind: 'strings' },
    per_bonus: num(0),
    // Points for the team that showed up when the other forfeits (KAN-61). No default:
    // when unset, a full match (every game and the series).
    forfeit_win: num(0),
  },
};

// Applied under league defaults and the request. roster_min defaults to lineup_size.
const SYSTEM_DEFAULTS = {
  sessions: { games_per_session: 3, lineup_size: 3 },
  registration: { roster_max: null },
  handicap: { base_score: 220, percentage: 90, floor: 0, cap: null },
  points: {
    per_game_win: 1, per_game_tie: 0.5, per_series_win: 1, per_series_tie: 0.5,
    bonus_categories: [], per_bonus: 1,
  },
};

// Solo tournaments (entry_type = 'solo') field one player per entry.
const SOLO = { sessions: { lineup_size: 1 }, registration: { roster_min: 1, roster_max: 1 } };

// Settings with no default: they must come from the league or the request.
const REQUIRED = [['sessions', 'total'], ['sessions', 'frequency'], ['registration', 'max_teams']];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const snake = key => key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`);

// camelCase API keys → snake_case storage keys. Category names inside
// handicap.caps are data, not field names, so they are kept as given.
function fromApi(config, path = []) {
  if (!isObject(config)) return config;
  return Object.fromEntries(Object.entries(config).map(([key, value]) => {
    const storedKey = path.join('.') === 'handicap.caps' ? key : snake(key);
    return [storedKey, fromApi(value, [...path, storedKey])];
  }));
}

// Objects merge recursively; anything else (arrays, null, scalars) replaces.
function deepMerge(...layers) {
  const result = {};
  for (const layer of layers.filter(isObject)) {
    for (const [key, value] of Object.entries(layer)) {
      result[key] = isObject(value) && isObject(result[key]) ? deepMerge(result[key], value) : value;
    }
  }
  return result;
}

function checkValue(rule, value, where, errors) {
  if (value === null) {
    if (!rule.nullable) errors.push(`${where} can't be null`);
    return;
  }
  switch (rule.kind) {
    case 'int':
    case 'number':
      if (typeof value !== 'number' || Number.isNaN(value) || (rule.kind === 'int' && !Number.isInteger(value))) {
        errors.push(`${where} must be ${rule.kind === 'int' ? 'an integer' : 'a number'}`);
      } else if ((rule.min !== undefined && value < rule.min) || (rule.max !== undefined && value > rule.max)) {
        errors.push(`${where} must be between ${rule.min ?? '-∞'} and ${rule.max ?? '∞'}`);
      }
      break;
    case 'string':
      if (typeof value !== 'string' || !value.trim()) errors.push(`${where} must be a non-empty string`);
      break;
    case 'strings':
      if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) errors.push(`${where} must be a list of strings`);
      break;
    case 'map':
      if (!isObject(value)) errors.push(`${where} must be an object`);
      else for (const [key, v] of Object.entries(value)) checkValue(rule.value, v, `${where}.${key}`, errors);
      break;
    default:
      throw new Error(`Unknown rule kind ${rule.kind}`);
  }
}

// Messages for everything wrong with a config. `partial` skips required settings
// (league defaults); cross-field rules apply whenever both sides are present.
// `entryType` adds the solo rule.
function problems(config, { partial = false, entryType } = {}) {
  const errors = [];
  if (!isObject(config)) return ['config must be an object'];

  for (const [area, value] of Object.entries(config)) {
    if (!SCHEMA[area]) { errors.push(`config.${area} is not a known setting`); continue; }
    if (!isObject(value)) { errors.push(`config.${area} must be an object`); continue; }
    for (const [key, v] of Object.entries(value)) {
      const rule = SCHEMA[area][key];
      if (!rule) errors.push(`config.${area}.${key} is not a known setting`);
      else checkValue(rule, v, `config.${area}.${key}`, errors);
    }
  }

  if (!partial) {
    for (const [area, key] of REQUIRED) {
      if (config[area]?.[key] === undefined) errors.push(`config.${area}.${key} is required`);
    }
  }

  const lineup = config.sessions?.lineup_size;
  const { roster_min: min, roster_max: max } = config.registration || {};
  if (Number.isInteger(lineup) && Number.isInteger(min) && lineup > min) {
    errors.push('config.registration.roster_min must be at least config.sessions.lineup_size');
  }
  if (Number.isInteger(min) && Number.isInteger(max) && min > max) {
    errors.push('config.registration.roster_max must be at least config.registration.roster_min');
  }
  if (entryType === 'solo' && (lineup !== 1 || min !== 1 || max !== 1)) {
    errors.push('solo tournaments need config.sessions.lineup_size, config.registration.roster_min and config.registration.roster_max set to 1');
  }
  return errors;
}

// Throws a 400 listing every problem (camelCase paths, as the client sent them).
function assertValid(config, options) {
  const errors = problems(config, options);
  if (errors.length > 0) {
    const toApiPath = message => message.replace(/config(\.[a-z_.]+)/g, m => m.replace(/_([a-z])/g, (_, c) => c.toUpperCase()));
    throw new ValidationError('Invalid tournament config', 'INVALID_CONFIG', { errors: errors.map(toApiPath) });
  }
}

// Full config for a new tournament: system defaults ← league defaults ← (solo
// settings) ← request.
function resolve(leagueDefaults, requestConfig, { entryType = 'team' } = {}) {
  const config = deepMerge(SYSTEM_DEFAULTS, leagueDefaults, entryType === 'solo' ? SOLO : {}, requestConfig);
  config.registration = config.registration || {};
  if (config.registration.roster_min === undefined) config.registration.roster_min = config.sessions?.lineup_size;
  assertValid(config, { entryType });
  return config;
}

module.exports = { SYSTEM_DEFAULTS, SOLO, fromApi, deepMerge, problems, assertValid, resolve };
