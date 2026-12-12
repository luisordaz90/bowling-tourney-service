// utils/pagination.js
// Cursor pagination for collections (API Response Convention 7, KAN-26):
// `?limit=&cursor=` in, `{ items, pagination: { cursor, limit } }` out.
//
// Each list sorts on a stable key ending in a unique id and pages with a keyset
// clause; the cursor carries the last item's sort values plus a hash of the filters,
// so a cursor from one filter set can't be replayed against another.

const crypto = require('crypto');
const { ValidationError } = require('./errors');

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const filtersHash = filters => crypto.createHash('sha256')
  .update(JSON.stringify(Object.keys(filters).sort().map(k => [k, filters[k] ?? null])))
  .digest('base64url')
  .slice(0, 16);

const invalidCursor = () => new ValidationError('cursor is invalid for this request', 'INVALID_CURSOR');

// → { limit, after }: `after` is the previous page's last sort values, or null for the
// first page.
function parsePage(queryParams, filters = {}) {
  let limit = DEFAULT_LIMIT;
  if (queryParams.limit !== undefined) {
    limit = Number(queryParams.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new ValidationError('limit must be a positive integer');
    }
    limit = Math.min(limit, MAX_LIMIT);
  }

  if (queryParams.cursor === undefined || queryParams.cursor === '') return { limit, after: null };

  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(String(queryParams.cursor), 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  if (!decoded || !Array.isArray(decoded.k) || decoded.f !== filtersHash(filters)) throw invalidCursor();
  return { limit, after: decoded.k };
}

// Rows fetched with LIMIT limit + 1 → the page. The extra row only tells whether
// there is a next page. `sortValues(row)` returns the row's keyset values.
function pageOf(rows, limit, sortValues, filters = {}) {
  const items = rows.slice(0, limit);
  const cursor = rows.length > limit
    ? Buffer.from(JSON.stringify({ k: sortValues(items[items.length - 1]), f: filtersHash(filters) })).toString('base64url')
    : null;
  return { items, pagination: { cursor, limit } };
}

module.exports = { parsePage, pageOf };
