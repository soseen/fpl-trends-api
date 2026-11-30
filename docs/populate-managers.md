# Manager benchmark collection

The manager collector runs from production cron every 15 minutes. It
refreshes the FPL manager data that My Trends uses for range ranks and
comparisons. Personal points and rank history have their own preparation
slot and can appear before a gameweek benchmark is ready.

## Live and finalized gameweeks

The collector follows the current gameweek. Until FPL marks the gameweek
finished and its scores checked, it collects up to 2,000 managers across
the three rank bands. The collector keeps the most recent publication
available while preparing a refresh. Live publications can provide
comparison values and range-rank estimates with lower confidence.

After FPL checks the scores, the collector starts the finalized draw.
The finalized roster targets up to 40,000 managers across the three bands.

| Rank band     | Live standings pages | Final standings pages | Final roster target |
| ------------- | -------------------- | --------------------- | ------------------- |
| 1–10,000      | 10                   | 200                   | 10,000              |
| 10,001–100,000 | 10                   | 200                   | 10,000              |
| 100,001 onward | 20                   | 400                   | 20,000              |

The seeded standings walk resumes across cron runs. `MANAGER_MAX_PER_RUN`,
`MANAGER_BUDGET_A` and `MANAGER_BUDGET_B` configure the final run budget.
History supplies scores, hits and bench points. Picks and transfer logs
provide additional metrics. Transfer logs use the validated source snapshot
and pick markers track freshness. The analytics worker publishes benchmarks
from these facts and keeps replay input for finalized generations.

See the [analytics rollout guide](analytics-rollout.md) for calculation,
coverage and retention rules.

## Running the collector

Production cron runs this wrapper from the API directory with the existing
timeout and log redirection.

```bash
node dist/database/populateManagersWithDiskGuard.js
```

It checks that the production root filesystem has at least 4 GiB available
and logs skips to `/home/deploy/populate-managers.log`. The worker also checks
available disk before building benchmarks. Wait for disk headroom and let
the scheduled run resume when the guard is active.

To run the collector locally with a populated `events` table and a local
`DATABASE_URL` in `.env`, use `npm run populate-managers`. This command
invokes the collector directly, bypassing the production wrapper.

## Checking progress

Use `npm run check-local-state` to check the latest publication, sample
completion, job status and disk headroom. The collector log records the
gameweek, standings walk progress, completion and rate-limit backoff.
Persistent cursors `manager_ingest_cursor_a`, `manager_ingest_cursor_b` and
`manager_ingest_cursor_c` track the current standings walk in `app_metadata`.
The `manager_sample_gw_finalized` value becomes `1` upon finalization.

A lockfile prevents overlapping collector runs. After the season closes,
cron runs through the configured grace period and final gameweek publication
before the collector stops for that season.

- [Collector](../src/database/populateManagers.ts)
- [Disk guard](../src/database/populateManagersWithDiskGuard.ts)
- [Rate-limit governor](../src/managers/rateLimitGovernor.ts)
- [Historical picks backfill](backfill-picks.md)
