// tests/contract/oas.js
// Helpers for the contract tests: load bowling_api_oas.yaml, list the routes the
// Express app actually mounts, and validate response bodies against spec schemas.

const fs = require('fs');
const path = require('path');
const YAML = require('yaml');

const SPEC_PATH = path.join(__dirname, '../../bowling_api_oas.yaml');
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

function loadSpec() {
  return YAML.parse(fs.readFileSync(SPEC_PATH, 'utf8'));
}

// Resolves a local '#/components/...' reference; throws if it doesn't exist.
function resolveRef(spec, ref) {
  if (!ref.startsWith('#/')) throw new Error(`Unsupported $ref: ${ref}`);
  const target = ref.slice(2).split('/').reduce((node, key) => (node == null ? node : node[key]), spec);
  if (target === undefined) throw new Error(`Unresolved $ref: ${ref}`);
  return target;
}

function deref(spec, node) {
  return node && node.$ref ? resolveRef(spec, node.$ref) : node;
}

// Every $ref string anywhere in the spec.
function collectRefs(node, out = []) {
  if (Array.isArray(node)) node.forEach(n => collectRefs(n, out));
  else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string') out.push(value);
      else collectRefs(value, out);
    }
  }
  return out;
}

// { 'GET /api/players/{id}': { deprecated: bool, params: [...] }, ... }
function specOperations(spec) {
  const ops = {};
  for (const [p, item] of Object.entries(spec.paths)) {
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      const params = [...(item.parameters || []), ...(op.parameters || [])].map(x => deref(spec, x));
      ops[`${method.toUpperCase()} ${p}`] = { path: p, method, op, params, deprecated: !!op.deprecated };
    }
  }
  return ops;
}

// Express 4 stores the mount path only as a regexp, e.g. /^\/api\/teams\/?(?=\/|$)/i
function mountPath(layer) {
  return layer.regexp.source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\\\//g, '/');
}

function toOasPath(expressPath) {
  return expressPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}').replace(/(.)\/$/, '$1');
}

// Deprecated routes carry the `deprecate(successor)` middleware, which sets the
// Deprecation header.
function isDeprecateMiddleware(fn) {
  return fn.toString().includes("'Deprecation'");
}

// { 'GET /api/players/{id}': { deprecated: bool }, ... } for every route the app mounts.
// When a method + path is registered twice, the first registration handles requests.
function mountedRoutes(app) {
  const routes = {};
  const add = (method, fullPath, stack) => {
    const key = `${method.toUpperCase()} ${toOasPath(fullPath)}`;
    if (!routes[key]) {
      routes[key] = { deprecated: stack.some(l => isDeprecateMiddleware(l.handle)) };
      // Non-enumerable so route-parity comparisons stay { deprecated } only.
      Object.defineProperty(routes[key], 'permission', {
        value: stack.find(l => l.handle.permission)?.handle.permission ?? null,
      });
    }
  };
  for (const layer of app._router.stack) {
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods)) add(method, layer.route.path, layer.route.stack);
    } else if (layer.name === 'router') {
      const base = mountPath(layer);
      for (const inner of layer.handle.stack) {
        if (!inner.route) continue;
        for (const method of Object.keys(inner.route.methods)) {
          add(method, base + (inner.route.path === '/' ? '' : inner.route.path), inner.route.stack);
        }
      }
    }
  }
  return routes;
}

// Merges allOf branches into one schema so property checks see every field.
function flatten(spec, schema) {
  schema = deref(spec, schema) || {};
  if (!schema.allOf) return schema;
  const merged = { ...schema, properties: { ...(schema.properties || {}) }, required: [...(schema.required || [])] };
  delete merged.allOf;
  for (const part of schema.allOf.map(s => flatten(spec, s))) {
    Object.assign(merged.properties, part.properties || {});
    merged.required.push(...(part.required || []));
    if (part.type && !merged.type) merged.type = part.type;
    if (part.additionalProperties !== undefined && merged.additionalProperties === undefined) {
      merged.additionalProperties = part.additionalProperties;
    }
  }
  return merged;
}

const FORMATS = {
  date: /^\d{4}-\d{2}-\d{2}$/,
  'date-time': /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/,
};

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

// Returns a list of mismatches ("<path>: <problem>"). Objects with declared
// `properties` are treated as closed: undocumented keys are reported, because
// the spec must describe real responses. `additionalProperties` opens them.
function validate(spec, schema, value, where = '$') {
  schema = flatten(spec, schema);
  const errors = [];

  if (value === null) {
    if (!schema.nullable && schema.type) errors.push(`${where}: null but not nullable`);
    return errors;
  }

  if (schema.oneOf || schema.anyOf) {
    const branches = schema.oneOf || schema.anyOf;
    const results = branches.map(b => validate(spec, b, value, where));
    if (!results.some(r => r.length === 0)) {
      errors.push(`${where}: matches none of ${branches.length} alternatives (first: ${results[0][0]})`);
    }
    return errors;
  }

  const actual = typeOf(value);
  if (schema.type) {
    const ok = schema.type === actual || (schema.type === 'number' && actual === 'integer');
    if (!ok) return [`${where}: expected ${schema.type}, got ${actual}`];
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${where}: ${JSON.stringify(value)} not in enum`);
  if (schema.pattern && typeof value === 'string' && !new RegExp(schema.pattern).test(value)) {
    errors.push(`${where}: "${value}" doesn't match ${schema.pattern}`);
  }
  // Convention 6: calendar dates are YYYY-MM-DD, instants are ISO 8601 in UTC.
  if (typeof value === 'string' && FORMATS[schema.format] && !FORMATS[schema.format].test(value)) {
    errors.push(`${where}: "${value}" is not a valid ${schema.format}`);
  }

  if (actual === 'array' && schema.items) {
    value.forEach((item, i) => errors.push(...validate(spec, schema.items, item, `${where}[${i}]`)));
  }

  if (actual === 'object') {
    const props = schema.properties || {};
    for (const key of schema.required || []) {
      if (!(key in value)) errors.push(`${where}.${key}: required but missing`);
    }
    for (const [key, v] of Object.entries(value)) {
      if (props[key]) errors.push(...validate(spec, props[key], v, `${where}.${key}`));
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        errors.push(...validate(spec, schema.additionalProperties, v, `${where}.${key}`));
      } else if (schema.properties && !schema.additionalProperties) {
        errors.push(`${where}.${key}: not documented in the spec`);
      }
    }
  }
  return errors;
}

// True if `node` references the named component schema anywhere, following $refs.
function usesSchema(spec, node, name, seen = new Set()) {
  if (!node || typeof node !== 'object') return false;
  if (node.$ref) {
    if (node.$ref === `#/components/schemas/${name}`) return true;
    if (seen.has(node.$ref)) return false;
    seen.add(node.$ref);
    return usesSchema(spec, resolveRef(spec, node.$ref), name, seen);
  }
  return Object.values(node).some(value => usesSchema(spec, value, name, seen));
}

// Property names in a schema (recursively) that aren't camelCase.
function nonCamelKeys(spec, node, seen = new Set()) {
  if (!node || typeof node !== 'object') return [];
  if (node.$ref) {
    if (seen.has(node.$ref)) return [];
    seen.add(node.$ref);
    return nonCamelKeys(spec, resolveRef(spec, node.$ref), seen);
  }
  const found = [];
  for (const [key, value] of Object.entries(node.properties || {})) {
    if (value.deprecated) continue; // kept for old clients; not subject to conventions
    if (!/^[a-z][a-zA-Z0-9]*$/.test(key)) found.push(key);
    found.push(...nonCamelKeys(spec, value, seen));
  }
  for (const key of ['items', 'allOf', 'oneOf', 'anyOf', 'additionalProperties']) {
    for (const child of [].concat(node[key] || [])) found.push(...nonCamelKeys(spec, child, seen));
  }
  return [...new Set(found)];
}

// Schema for an operation's response, or undefined when the status isn't documented.
function responseSchema(spec, op, status) {
  const response = deref(spec, op.responses[String(status)] || op.responses.default);
  if (!response) return undefined;
  return response.content?.['application/json']?.schema ?? null;
}

module.exports = {
  loadSpec, resolveRef, deref, collectRefs, specOperations, mountedRoutes, validate, responseSchema,
  usesSchema, nonCamelKeys,
};
