# CLAUDE.md — bowling-tourney-service

## Overview
Bowling tournament management REST API.
Stack: Node.js · Express 4 · PostgreSQL (pg pool + AsyncLocalStorage) · Pino logger · Auth0 JWT · Vitest

## Commands
- `npm run dev` — start with nodemon (port 3000)
- `npm test` — run Vitest test suite
- `npm run db:migrate` — apply pending SQL migrations from `db/migrations/`
- `npm run db:setup-user` — create the low-privilege `bowling_app` PostgreSQL role

## Local Setup
- Copy `.env.example` to `.env.local` and fill in secrets
- The server connects as `DB_APP_USER` (create it with `npm run db:setup-user`; grants come from migration 032). It won't start without those credentials, or if the role is a superuser or can bypass RLS. `DB_USER` is only for migrations and setup scripts
- Tests connect as the admin user; `tests/app-role.test.js` runs app flows as `bowling_app` via `PGOPTIONS='-c role=bowling_app'`
- `SKIP_AUTH=true` bypasses JWT validation locally (only the exact value `true`; the server refuses to start with it when `NODE_ENV=production`)
- While JWT auth is off (tests or `SKIP_AUTH=true`), `X-User-Role` and `X-Player-Id` headers stand in for the token. They are never read for a request with a verified JWT
- Requires PostgreSQL running (Docker via `compose.yaml` or native)

## Architecture

### API Routes
- **Nested routes** (legacy): `/api/leagues/:leagueId/tournaments/:tournamentId/...`
- **Flat routes** (preferred): `/api/registrations`, `/api/scores`, `/api/matches`, `/api/sessions`
- New endpoints should use flat routes

### RBAC
- `loadAccessContext` builds `req.access = { playerId, superadmin, adminOfLeagues, memberships }` per request (see Permissions below)
- `authorize(permission)` gates each write route against the resource's owner
- No row-level security: access control lives in the service (decision KAN-32 e)

### Database
- Migrations are sequential SQL files in `db/migrations/` (001–028+)
- Use `query()` from `config/database.js` for simple queries
- Use `withTransaction()` from `config/database.js` for multi-statement writes; respond only after it resolves
- Player lookup cached in-memory (5min TTL) in `requirePlayer`

### Scoring Domain
- Handicap formula: `FLOOR((base - avg) * percentage)`, clamped to `[floor, cap]`
- `scoring_config` JSONB on tournaments table holds point rules, bonus categories, handicap settings
- `recalculateSessionHandicaps` runs on session completion, wrapped in SAVEPOINT
- Match points are frozen once calculated — no retroactive recalculation

### API Contract (OAS)
- `bowling_api_oas.yaml` is the single source of truth for the HTTP contract — do not add other spec files
- **Changes cascade both ways, in the same PR:**
  - Implementation → spec: any route, param, request body, response shape, status code, or permission change must update the spec
  - Spec → implementation: any spec change must be implemented (or the spec change dropped) — no documented-but-unsupported endpoints
- **No dead code:** when an endpoint is removed or replaced, delete its route, any controller functions only it used, and its spec entry; migrate its tests to the replacement
- **Deprecation:** mark `deprecated: true` in the spec and add `deprecate(successor)` on the route. Remove it only once `bowling-tournament-app/src/lib/api.ts` no longer calls it
- The spec documents real responses, and the contract tests (`tests/contract-*.test.js`) enforce it
- Contract changes that affect the frontend must be called out in the PR description
- **Breaking changes ship as paired PRs:** this repo's PR (spec + code + tests) plus a `bowling-tournament-app` PR adapting `api.ts`, merged together (server first). Additive changes need no client PR

### Permissions
- Every `POST`/`PUT`/`PATCH`/`DELETE` route needs an `authorize(...)` guard; `tests/write-routes-authorized.test.js` fails otherwise. Known gaps are listed there with their ticket
- Grants come from `req.access` (`loadAccessContext`): `superadmin` from the token, league admin from `league_admins`, roster roles from `player_memberships`. Check them against the resource's owner (`utils/owners.js`), never against IDs claimed in the request body

### API Response Conventions
Full text in the spec's `info.description`; enforced by `tests/contract-conventions.test.js`. Operations not migrated yet are listed there with their ticket; remove an entry in the PR that fixes it. Deprecated operations are exempt.
1. Numbers are numbers (no numeric strings)
2. One response shape per endpoint; data-dependent variants use a discriminator
3. Errors: `{ error, code, details? }` — 400 invalid input · 401 · 403 · 404 only when the URL's resource doesn't exist · 409 state/rule conflict · 500
4. DELETE → `204`, no body
5. camelCase keys in requests and responses, including nested objects
6. Instants ISO 8601 UTC (`…Z`); calendar dates `YYYY-MM-DD`
7. Collections: `{ items, pagination: { cursor, limit } }` with `?limit=&cursor=`; `cursor` is `null` on the last page; no total

### Testing
- Vitest with test DB (same schema, separate data)
- Tests create their own fixtures; no shared mutable state
- Run specific file: `npx vitest run tests/scores-matches-flat.test.js`

## Conventions
- Controllers export named functions, one per route handler
- camelCase in JS, snake_case in SQL — `toCamelCase()` utility converts DB rows
- Error responses follow API Response Convention 3

## PR Rules
- **Before starting feature work, ask the user for a branch name**
- **A single PR must not contain more than 10 committed files** — split into smaller PRs if needed
- Always present a plan and wait for approval before coding
- Include tests as part of any feature plan
