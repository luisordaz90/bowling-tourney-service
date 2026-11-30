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
- `SKIP_AUTH=true` bypasses JWT validation locally (only the exact value `true`; the server refuses to start with it when `NODE_ENV=production`)
- While JWT auth is off (tests or `SKIP_AUTH=true`), `X-User-Role` and `X-Player-Id` headers stand in for the token. They are never read for a request with a verified JWT
- Requires PostgreSQL running (Docker via `compose.yaml` or native)

## Architecture

### API Routes
- **Nested routes** (legacy): `/api/leagues/:leagueId/tournaments/:tournamentId/...`
- **Flat routes** (preferred): `/api/registrations`, `/api/scores`, `/api/matches`, `/api/sessions`
- New endpoints should use flat routes

### RBAC
- `resolveRoles` middleware resolves user roles from DB (super_admin, league_admin, team_captain, player)
- `authorize(roles[])` middleware gates access
- Team-scoped queries use `requireTeamContext` with RLS via `bowling_app` role

### Database
- Migrations are sequential SQL files in `db/migrations/` (001–028+)
- Use `query()` from `config/database.js` for simple queries
- Use AsyncLocalStorage client for transaction/RLS-scoped work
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
- The spec documents real responses: raw bodies (no `{ data }` envelope), errors as `{ error: string }`, `204` with no body
- Contract changes that affect the frontend must be called out in the PR description

### Testing
- Vitest with test DB (same schema, separate data)
- Tests create their own fixtures; no shared mutable state
- Run specific file: `npx vitest run tests/scores-matches-flat.test.js`

## Conventions
- Controllers export named functions, one per route handler
- camelCase in JS, snake_case in SQL — `toCamelCase()` utility converts DB rows
- Error responses: `{ error: "message" }` with appropriate HTTP status

## PR Rules
- **Before starting feature work, ask the user for a branch name**
- **A single PR must not contain more than 10 committed files** — split into smaller PRs if needed
- Always present a plan and wait for approval before coding
- Include tests as part of any feature plan
