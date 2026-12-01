# fpl-trends-api - Codex Context

Node.js backend for FPL Trends. It fetches Fantasy Premier League data
from the official FPL API, stores it in PostgreSQL through Prisma, and
serves REST endpoints consumed by `fpl-trends-app`.

This app is pre-stable. Schema changes, endpoint changes, DB wipes, and
season resets are acceptable when they simplify the product. Do not add
legacy compatibility shims unless explicitly asked.

## Stack And Tooling

- Node 22+, TypeScript 5.7, Express 4, Prisma 6.2, PostgreSQL, Axios
- ESM project (`"type": "module"`), compiled output in `dist/`
- Strict TypeScript with `noUncheckedIndexedAccess`,
  `noPropertyAccessFromIndexSignature`, `noImplicitOverride`
- ESLint 9 flat config with type-checked TypeScript rules and Prettier
- Prettier style: 2 spaces, semicolons, double quotes

Common commands:

```bash
npm run dev
npm run build
npm run typecheck
npm run lint
npm run lint:fix
npm run format
npm run format:check
npm run check
npm run migrate
npm run populate
npm run populate-managers
npm run reset-season
npm run check-local-state
```

`npm run build` runs `prisma generate && tsc`. First setup uses
`npm run bootstrap`, which also migrates and populates.

Every tsx/node entrypoint that reads env vars must import
`dotenv/config` at the top. Prisma CLI loads `.env`; `tsx` and compiled
`node` do not.

## Code Quality Workflow

Before finishing changes, format and lint the files you touched:

```bash
npx prettier --write --ignore-unknown <changed files>
npx eslint --fix <changed files>
```

Use `npm run lint` for a whole-API lint pass, `npm run typecheck` for a
plain TypeScript check, and `npm run check` when you need the full local
quality gate. ESLint is for code quality/import correctness; Prettier is
the formatter.

Type-only imports are required, but mixed value/type imports should stay
clean with inline type specifiers when possible:

```ts
import express, { type Request, type Response } from "express";
```

## Main Structure

- `src/server.ts`: Express bootstrap, middleware, CORS, all API routes
- `src/cache/responseCache.ts`: global response cache and manager range
  cache with ETags, LRU cap, TTL, and in-flight de-duping
- `src/fetch.ts`: FPL API helper functions
- `src/bootstrapStatic/`: bootstrap-static fetching and types
- `src/footballers/`: player summary fetching and player API handler
- `src/teams/`: team API handler
- `src/events/`: gameweek event ingestion and API handler
- `src/database/`: Prisma client, populate orchestration, backfills,
  season reset, manager sample ingestion
- `src/managers/`: FPL manager fetchers, pick/transfer resolvers, range
  rank, comparison, team impact, transfer impact, rate-limit governor
- `prisma/schema.prisma`: database schema
- `prisma/migrations/`: Prisma migrations
- `src/data/`: cached raw FPL responses, gitignored

## API Surface

Bulk endpoints are cached globally until `populate` invalidates them:

- `GET /api/footballersData`: all footballers with `teams`,
  `history`, and `footballer_fixtures`
- `GET /api/teamsData`: all teams with `team_history`
- `GET /api/totalPlayersCount`: total global FPL manager count
- `GET /api/eventsData`: gameweek events
- `GET /api/populate`: runs season-aware populate and clears response
  cache

My Trends uses one prepared-analysis endpoint:

- GET /api/manager/:id/analysis?start=N&end=M
- 200 returns personal results with optional sections pending, or a saved
  full analysis while it refreshes
- 202 means the first personal result is queued or running
- 404/503: explicit typed failure

The former seven manager routes are retired. All seven calculations remain in
worker-prepared sections. See docs/analytics-rollout.md for release sequencing,
math definitions, bounded retention, calibration and recovery.

Use cachedJson for bulk responses. Manager HTTP handlers read prepared profiles,
results, and publication IDs and enqueue jobs. The worker calls FPL and runs
population calculations.
The worker entry point is src/analytics/worker.ts (analytics:worker); production
PM2 config runs fpl-trends-api and fpl-trends-analytics separately.
The analytics worker has separate slots for personal profiles, manager ranges,
and full benchmarks, plus an independent matchday feed loop. HTTP handlers resolve
published revisions through analytics_serving_benchmarks.

## Data And Season Model

The app fetches:

- `bootstrap-static/`: teams, events, player list, total player count
- `element-summary/{id}/`: individual player history and fixtures
- `entry/{id}/`, `entry/{id}/history/`, `entry/{id}/event/{gw}/picks/`,
  and `entry/{id}/transfers/`: manager analytics

Populate is designed to be idempotent. Inserts should generally be
upserts keyed by FPL IDs or composite natural keys.

Season detection lives in `src/database/seasonManager.ts`. On populate,
the app derives the FPL season from bootstrap event deadlines and compares
it to `app_metadata.current_season`. A season change truncates game data,
clears cached raw JSON, stores the new season, and repopulates. Manual
reset is `npm run reset-season` followed by `npm run populate`.

## Prisma Models To Know

Core FPL data:

- `footballers`: player table with FPL bootstrap fields, xG/xA/xGI/xGC,
  per-90 stats, ICT fields, status, costs, ownership, defensive
  contribution
- `history`: per-player per-fixture GW history, PK
  `(footballer_id, fixture_id)`
- `footballer_fixtures`: upcoming and completed fixture data per player,
  unique `(footballer_id, fixture_id)`
- `teams`: club metadata and strength ratings
- `team_history`: per-team per-round aggregate xGS/xGC/goals, unique
  `(team_id, round)`
- `events`: gameweek metadata
- `app_metadata`: key/value app state

Manager analytics:

- `manager_summary`: sampled manager identity/rank/stratum and transfer
  coverage flag
- `manager_history`: per-manager per-GW points, transfers, hits, bench
  points
- `manager_picks`: per-manager per-GW captain/vice/chip summary
- `manager_squads`: compact ordered squad per manager and GW
  with `manager_squad_picks` for per-player reads
- `manager_cumulative`: running manager totals by GW, used for fast range
  subtraction
- `manager_pick_elements` and `manager_transfers`: empty targets for restoring
  pre-compaction data. See the compact storage rollout and rollback in
  `docs/analytics-rollout.md`.
- `analytics_manager_profiles`: shared personal results across a manager's ranges
- `analytics_manager_sources`: validated transfer snapshots and pick freshness records
- `analytics_comparison_snapshots`: small reference values for every range at
  a published end gameweek
- `stratum_captain_picks_gw`: pre-aggregated captain rates
- `stratum_gw_running_stats`: per-stratum running aggregate snapshots

Legacy cumulative/stratum builders are offline recovery tools. Recurring ingest
enqueues immutable benchmarks instead. The new analytics\_\* tables hold published
benchmarks, compressed replay input, durable jobs and prepared manager results.

## Production Notes

- pm2 processes: `fpl-trends-api` and `fpl-trends-analytics` (fork mode)
- Port: `3000`
- CORS comes from `ALLOWED_ORIGINS`, with production defaults
  `https://fpltrends.live` and `https://www.fpltrends.live`
- In non-production, `http://localhost:5000` is also allowed
- `npm run deploy` on production runs pull, install, build, migrate, and
  pm2 restart
- Cron, not the server process, triggers recurring populate jobs
- Published analytics deployed on 22 October 2026. See the production acceptance
  record in `docs/analytics-rollout.md` before any recovery or source cleanup.
- Minute readiness/disk probes log to `/home/deploy/analytics-monitor.log`;
  hourly unprivileged log rotation covers PM2 and collector logs.
- Legacy aggregate tables have been retired and emptied. `check-local-state`
  inspects publication/job state; do not rebuild cumulative tables for serving.
- Working-fact pruning is enabled with strict final-sample/archive guards.
- The live collector samples up to 2,000 managers and collects the full sample
  after FPL confirms the GW. Collection and benchmark builds require 4 GiB
  free. The separate matchday loop stores up to one small fallback benchmark
  per gameweek. It updates scores from the official live feed once a minute
  and yields to a finalized full publication when available.

## Known Risks

- Analytics endpoints are public; the population admin endpoint requires a token
- Public API limit is 60 requests/minute/IP, alongside FPL fetch governance
- Server `.env` is private (0600); keep it out of frontend builds and logs
- A one-time off-server export passed a full restore drill; recurring off-server
  backups and external alert delivery are not configured
- Restricted read-role creation and a role-level temp_file_limit need DBA access
- Schema and manager analytics are evolving; prefer clear invariants in
  comments when touching cumulative/range logic
