// utils/dates.js
// Calendar dates travel as 'YYYY-MM-DD' strings end to end (API Response
// Convention 6, KAN-81). Never turn them into JS Dates before writing:
// node-postgres would serialize them in the server's local time.

const { ValidationError } = require('./errors');

const DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})/;

// 'YYYY-MM-DD' (or the date part of an ISO date-time) → 'YYYY-MM-DD'; null when empty.
function toDateOnly(value, field) {
  if (value === undefined || value === null || value === '') return null;
  const match = typeof value === 'string' && value.match(DATE_PREFIX);
  const date = match && new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]));
  if (!date || date.getUTCDate() !== +match[3] || date.getUTCMonth() !== +match[2] - 1) {
    throw new ValidationError(`${field} must be a date (YYYY-MM-DD)`);
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

// 'YYYY-MM-DD' plus a number of days, in UTC so the server's time zone can't shift it.
function addDays(dateOnly, days) {
  const date = new Date(`${dateOnly}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

module.exports = { toDateOnly, addDays };
