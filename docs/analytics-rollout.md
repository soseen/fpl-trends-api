# Published My Trends analytics

Deployed to production on 22 October 2026. The API and SPA must be deployed in
the same release window: the former seven manager routes are replaced by
`GET /api/manager/:id/analysis?start=N&end=M`. There is no compatibility layer.

## Production acceptance record

- Progressive My Trends deployed 30 November 2026 with API `433c700`, SPA
  `2748eeb` and migration `20261130110000_personal_analytics`. A cold GW8–12
  request showed personal points and rank history through GW12 on the first
  poll, after 2.2 seconds. Changing to GW6–12 returned HTTP 200 in 42 ms. The
  historical GW3–7 request returned all seven sections. These timings came
  from a smoke test over HTTPS through production nginx.
- Chrome at 390 px rendered the slider, a gray Accuracy meter for GW8–12,
  and a green meter and comparisons for GW3–7. The test recorded zero
  runtime exceptions and zero horizontal overflow. Liveness returned HTTP 200. Readiness remained HTTP 503 with 11 of 12 publications. Disk headroom
  was 3.90 GiB, below the 4 GiB cutoff for collection and benchmark builds.

- Top 10k follow-up deployed 28 October 2026 with calculation version 2 and
  migration `20261028150000_benchmark_followup_input`. All GW1–8 publications
  were rebuilt; readiness returned HTTP 200. A fixed sample of 300 GW3 Top 10k
  managers populated GW4–8, GW4–7 and GW4–6. GW4–8 replay matched exactly,
  and the production browser displayed its populated column without a table
  caption or runtime exceptions. Ten sequential prepared HTTPS reads from the
  deployment workstation had 50 ms median and 52 ms maximum (reported as p95
  of this small sample); this is not a cold-job or load-test guarantee.
- A routine current-GW rebuild reached the PM2 worker's memory restart limit
  during rollout. The source-preservation path now reads a small materialized
  follow-up payload, idle finalized passes skip redundant rebuilds, and the
  collector waits for queued work and memory capacity. The scheduled ingest
  path subsequently completed a follow-up with the redundant rebuild skipped.
  Sparse historical anchors and incomplete future anchor archives still cannot
  be treated as a verified census and may continue to yield dashes.

- Architecture cutover: API `313d582`, SPA `eb89422`; both PM2 processes are
  running in fork mode and saved. Both additive migrations are applied.
- All seven GW publications have compressed replay input and reproduce their
  published calculations. An independent full source audit reconciled every
  selected squad with its GW score: 276,958 squads across GW1–7.
- GW6 initially had 12,743 mismatches among 40,000 sources. The entire bounded
  roster was refreshed from official history and picks using
  `node dist/database/repairBenchmarkSources.js --gw=6 --apply`, then rebuilt
  once with `ANALYTICS_REBUILD_HISTORICAL_FROM_FACTS=true`. The repaired
  generation is `3a2217a2-8ac8-4114-969e-d3b8f9feba3b`, with zero mismatches.
  Rebuilds now reject even a minority of known finalized score mismatches.
- Public HTTPS, fresh GW3–7 bundle, two waves of 20 concurrent requests:
  40 requests, median 269.84 ms, p95 359.76 ms, max 366.56 ms. All seven sections
  passed runtime validation. This is a prepared response check, not a cold-job
  or browser-render SLO. A separate canary read check during repair measured
  244 ms p95. Observed cold preparation jobs took about 0.7–1.1 seconds in the
  checked examples; upstream delays can be much longer.
- Production browser verification rendered My Trends and its comparison table
  without runtime exceptions, failed responses or horizontal overflow. Actual
  manager checks included a late entrant and all four chips. Full-season ranks
  matched official history in the checked examples.
- The 1,241,414,366-byte predeployment export was streamed off the server to
  the deployment workstation. SHA-256:
  `dfbd26c99d7f0bf1619f6c0d8c5f8647bb9261934eeb339ef4f7c82ff795d910`.
  PostgreSQL restored it successfully into `codex_fpl_production_restore_test`;
  verification found 5,210,282 managers, GW1–7 and no unvalidated foreign keys.
  This is a verified **one-time** export. Recurring off-server backups and
  backups of private deployment configuration remain unconfigured.
- After cutover and the restore drill, `ops/retire-legacy-aggregates.sql`
  reclaimed roughly 3.1 GiB by truncating only retired derived tables. Disk
  headroom increased from about 5.7 to 8.8 GiB. Original facts and the verified
  predeployment export remain available; legacy rollback requires restoring
  or rebuilding its aggregates.
- The v5 seeded sampler successfully collected its initial 1,000 managers with
  no fetch failures. Its replacement GW7 draw continues through the resumed
  15-minute cron. Until that draw is complete, the previous usable GW7 publication
  is retained. `sample_finalized=false` is expected during that transition.
  Production runs are tuned to 10,000 managers (2,500 / 2,500 / 5,000 budgets)
  so the three upstream fetches per manager fit the 30-minute cron watchdog.
  Lock cleanup checks the owning PID before removing a replacement run's lock.
  Enqueueing benchmarks remains allowed during a bulk refresh; only their
  calculation waits. This prevents successful sample collection from being
  reported as failed merely because bulk publication is in progress.
- `ANALYTICS_PRUNE_WORKING_FACTS=true` is configured after the archive/export
  audit. Its guard defers cleanup until the latest replacement sample and all
  finalized replay archives are complete, then removes at most 500 obsolete
  managers per maintenance pass. Do not bypass that guard.
- Bulk and rank-curve cron are restored. The bulk helper refreshes hourly when
  idle and every five minutes during live matches; its cron wrapper uses flock
  and a 15-minute timeout. Readiness/disk probes run every minute;
  unprivileged log rotation runs hourly for PM2 and collector logs. Probe results
  are in `/home/deploy/analytics-monitor.log`. External alert delivery is still
  unconfigured. Readiness returned HTTP 200 after cutover.
- The owner role has 60-second statements, two-second locks and 8 MiB work_mem
  defaults. Read-pool deadlines remain stricter. The Prisma pool is capped at
  four connections. Creating a restricted read role and setting temp_file_limit
  still require a database administrator; the deploy account has no sudo or
  PostgreSQL superuser access.
- A full bulk-refresh smoke test exposed an unbounded fixture upsert queue
  against the new four-connection Prisma pool. Fixture publishing now uses
  atomic 500-row batches, removes stale natural player/fixture keys correctly,
  and preserves postponed schedules as NULL. A session advisory lock serializes
  HTTP and cron refreshes before they touch shared raw files. Integration tests
  verify stable IDs, idempotency, rollback after a later batch fails and lock
  release after errors.
  The corrected production refresh completed at 16:33:48 UTC with 20,708
  fixtures, cleared the bulk guard, advanced the refresh revision and restored
  HTTP 200 readiness. A competing admin refresh returns 202 without invalidating
  the previously served bulk cache.
- Initial cutover validation passed 84 tests with no skips, backend lint and
  contract drift checks, both type checks and production builds. Source-buffer
  copies are released before calculation to reduce late-season worker memory.
  The full 38-GW SQL path still needs capacity testing beyond the synthetic
  CPU/heap check; do not interpret the current rollout as that load test.

`check-local-state` now inspects publications, replay sizes, jobs, sampling state
and PostgreSQL limits without scanning the legacy population or asking operators
to rebuild retired cumulative tables. Manager resets retire current-season jobs,
publication pointers and caches atomically, preserving immutable replay archives.

## Serving and preparation

My Trends prepares a small personal snapshot per season and manager. Every
range can reuse that snapshot for points and rank history while comparisons
load. The worker reserves a slot for personal snapshots alongside a single
slot for benchmark and detailed analysis jobs. A cold manager ID needs a
successful FPL summary and history read. Cached personal results and completed
range results remain available during a refresh.

The live collector uses up to 2,000 managers across the three existing strata.
It continues refreshing provisional benchmarks until FPL marks the scores
checked, then collects the full final sample. Only finalized publications
write a new replay archive. New transfer fetches use the validated source
snapshot and new pick markers store freshness metadata. Existing transfer
rows still support historical fallback. Collection and benchmark builds
require at least 4 GiB free on the production filesystem.

### Matchday updates

The matchday loop runs inside the analytics worker and has its own schedule.
It reads FPL's gameweek player feed once per minute while scores are changing.
Official entry ranks come from FPL's entry summary during live play. Player
points, captaincy, transfers and impact use the same player-feed revision
within each prepared analysis.

For custom ranges and comparison, the loop hydrates a seeded draw of at most
256 managers across three standings bands. The saved squad and history inputs
are reused as scores change. FPL's substitute eligibility flags guide live
lineup estimates. After FPL checks the gameweek, the worker refreshes the
draw's official scores and picks once and drops the reusable roster.

`analytics_matchday_benchmarks` holds one mutable result per season and
gameweek. The loop skips writes for identical feeds. It writes no population
facts or replay archives and can serve below the 4 GiB full-collector cutoff.
The matchday roster also provides validated transfer logs and keeps those
inputs in the live roster while scores are changing. The saved comparison
contains aggregate points, transfer, hit, bench and chip figures. If a
historical cohort lacks coverage, these figures can use managers sampled from
the standings at the selected end gameweek. Existing published figures take
precedence. Raw points per transfer require observed ordinary transfers in the
range.

`npm run analytics:backfill-comparisons` builds the compact reference rows for
checked gameweeks using the retained standings cohorts. Each run skips
existing finalized reference rows. The warm API reads only the reference
generation ID until an analysis refresh is due.

The `analytics_serving_benchmarks` view selects the matchday estimate until a
full finalized benchmark is available. The selected generation participates in
the existing range-cache revision. Readiness reports `matchday_gws` separately
from full publications and continues to track the full collector's health.

```mermaid
flowchart LR
  FPL[Official FPL] --> Collector[Bounded manager collector]
  Collector --> Facts[Working facts]
  Facts --> Worker[Analytics worker]
  Worker --> Benchmarks[Immutable GW benchmarks + compressed replay sources]
  Benchmarks --> Worker
  Worker --> Results[Prepared manager/range results]
  FPL --> Profiles[Personal profile worker slot]
  Profiles --> Personal[One personal snapshot per manager and season]
  Browser --> API[Bounded API reads + queue admission]
  API --> Results
  API --> Personal
  API --> Jobs[Durable PostgreSQL jobs]
  Jobs --> Profiles
  Jobs --> Worker
```

The HTTP handler reads publication IDs, the saved range or personal snapshot,
and job status. A first lookup without saved personal data returns HTTP 202
while the worker fetches FPL summary and history. A saved snapshot returns
HTTP 200 for any eligible range, with optional sections pending until the
worker has the required benchmarks. A first lookup still depends on FPL
availability and latency. The client follows the server retry interval while
work is pending and refreshes live results once per minute.

Personal snapshots are fresh for one minute for an unchecked end GW and five
minutes for a checked end GW. Prepared range results refresh after one minute
with a provisional benchmark, five minutes with a finalized benchmark, or
30 seconds after a partial failure. Saved results remain available during
refreshes. Failed refreshes slow polling and expose a manual retry. Each
section records its last successful timestamp.

The separate read pool has four connections, a 1.5-second acquisition limit and
a two-second PostgreSQL statement deadline. Queue admission limits pending work
to roughly 2,000 total jobs and three detail jobs per manager, with a single
deduplicated profile job per manager and season. Concurrent admissions can
slightly exceed the soft limits. Existing IP limits remain in force. The
worker claims jobs with `FOR UPDATE SKIP LOCKED`, renewable leases, token-fenced
publication and bounded retries. Dependency waits leave the retry budget intact.
CPU work yields between range calculations so lease renewal remains responsive.
Manager fetch clients share a Retry-After cooldown after an FPL 429; the worker
continues DB-only benchmark jobs while postponing new manager hydration.

Benchmarks are keyed by season/GW/calculation version. Publishing inserts an
immutable generation and changes its pointer in one transaction. A manager job
pins every required GW generation. The response revision also includes the bulk
refresh version. Bulk writes block benchmark and detailed range calculations
until they complete. A failed bulk write leaves that guard active until a
successful populate rerun. The personal snapshot slot remains available.
If PostgreSQL can still read but rejects refresh writes (for example, disk
exhaustion), the API serves the saved bundle with a refresh error; a cold lookup
returns a typed failure. Two benchmark generations per GW are retained.
Maintenance targets 5,000 personal snapshots and 5,000 prepared range
results across seasons, with up to 20 ranges per manager and season. The size
limits allow a ten-minute grace period. Unused results age out after seven
days. Increment `CALCULATION_VERSION` when changing published mathematics,
then republish all GWs and regenerate manager results.

## Definitions and accuracy

### Fixed Top 10k follow-up cohorts

When the end-of-range sample is too thin, an idle finalized manager-ingest
pass can follow a deterministic sample of 300 managers from the archived
Top 10k at the start of a range. It only selects from an archive containing
10,000 distinct stratum-1 managers with valid Top 10k ranks. This is a strict
availability gate, not proof that legacy collection had no selection bias;
ties at the cutoff and historical source provenance remain limitations.
The selection is fixed before looking at subsequent results. At least 297 of
the 300 selected entries must be available; only FPL 404s count as permanent
nonresponse. Other upstream errors defer the job. History must cover the range
and ordinary transfers are reconciled within the selected range. Score and
chip estimates remain available if some transfer logs are incomplete, but the
transfer value requires at least 297 reconciled logs. Successful fetches are cached for
seven days so interrupted work can resume. The selected IDs and observations
are saved in the immutable compressed benchmark replay input.
Each benchmark also stores a small materialized copy of the follow-up input,
so refreshing the current GW does not decompress its complete replay archive.

One missing range is prepared per idle collector pass, prioritizing the latest
finalized end GW. The collector waits up to three minutes for queued work to
finish and requires at least 1.2 GiB of available memory before starting.
Idle passes do not enqueue another finalized benchmark when an up-to-date
version is already published; changed samples and bulk refreshes still enqueue
the appropriate rebuilds.
`MANAGER_TOP10K_FOLLOWUP=false` disables automatic collection.
An operator can also run `npm run analytics:follow-top10k -- --start=4 --end=8`
for a specific finalized range; coordinate this manual command with manager
ingestion to avoid extra upstream load. Collection makes two FPL requests per
uncached entry and uses a 100 ms pause after each. Benchmark calculation and
publication happen in the background; the public handler still reads prepared
results. Compare prepared-read and cold-job latency under production load
before claiming there is no operational impact.

Calculation version 2 must be rebuilt for every published GW using
`npm run analytics:benchmarks`; the existing worker processes the queue. Set
`MANAGER_TOP10K_FOLLOWUP=false` before rollout and restore it after the checks
below. During
the version transition older saved analyses can be served stale while missing
benchmarks are rebuilt. Verify the queue, every GW publication, replay, source
coverage and API latency before enabling the follow-up collector. Historical
ranges whose anchor archive does not pass the census gate remain unavailable;
the system does not fabricate a sample for them. The new path does not capture
future standings independently, so incomplete future anchor archives will also
remain unavailable until a separately verified capture mechanism is added.

- Stored manager GW points are **net of transfer hits**. All comparison score
  means use that definition. The old rounded official gross GW average is no
  longer mixed with a manager's net total.
- Source sampling weights are `stratum population / observed source managers`:
  top 10k, next 90k, and the remaining ranked population. Top 10k/100k range
  cohorts use rank immediately before the range; ranges starting at GW1 use
  end-of-range rank. A missing previous rank does not imply elite membership.
- Range rank uses a weighted score histogram, including negative scores and
  tied-score midranks. Full-season ranges prefer the official FPL rank. A missing
  populated source stratum makes a sample estimate unavailable. Late entrants
  contribute their played GWs; missing internal history does not become zero.
- EO uses the full XV and actual FPL multipliers, including promoted vice,
  Triple Captain, Bench Boost, autosubs and bench zeroes. Ratios retain floating
  precision; Kish effective sample size is a coverage gate, never a surrogate
  population denominator. Thin band samples use explicit, flagged fallbacks.
- Captain bonus is raw player points times `max(multiplier - 1, 0)`. Intended
  captain choice is a separate statistic. Captain benchmarks and most-captained
  frequencies combine independent per-GW source cohorts; they do not require a
  manager to appear in every historical sample. Other range comparison rows use
  the fixed range cohort described above. A representative TC multiplier is
  `2 + TC share / (ordinary captain share + TC share)`.
- **Raw pts / transfer** is the mean per manager of IN-minus-OUT player points
  from each transfer GW through range end, excluding Wildcard/Free Hit
  transfers, lineup/captain assumptions and hit costs. The user and sample use
  this same formula. Detailed Transfer Impact retains its distinct, labelled
  counterfactual lineup/holding-window model.
- Rank-place effects retain the nonlinear score-to-rank curve. Per-GW values
  are contributions to the selected range's ending-rank counterfactual, not
  independently observed daily rank changes. Finalized squad points are checked
  against the official net range score. Finalized sampled squads are independently
  reconciled before they contribute to EO/captain benchmarks; insufficient valid
  coverage prevents final publication. A mismatch fails the personal section rather
  than publishing a plausible wrong total.

Zod validates FPL payloads and the complete API response. `contracts:generate`
derives both repositories' schemas from exported backend response types;
`contracts:check` detects drift. Missing metrics remain nullable and the UI
displays unavailable/error states. Schema changes fail explicitly. Good sections
from an earlier result survive a partial refresh failure, with earlier timestamps.

The sample is capped at 40k per GW: 10k/10k/20k managers. New collection uses a
seeded, resumable permutation of standings pages, with a frozen population frame
for that GW. This is **page-cluster sampling**, not independent Bernoulli draws.
Historical legacy samples have churn/provenance limitations; capping and weighting
them cannot retrospectively eliminate selection bias. Historical nonresponses,
live population changes and a light rank band remain limits on estimates.

`analytics:calibrate -- <generation UUID>` performs a deterministic 80/20 cluster-held-out
full-season rank audit and reports median/mean/p95 absolute rank error. New
samples retain their source standings page. Legacy rows without that provenance
use inferred rank blocks, reported explicitly as inferredClusters; their reports
need extra caution. It does
not certify arbitrary-range accuracy or provide cluster-aware confidence
intervals. Arbitrary-range ranks remain estimates. The UI shows an **Accuracy**
meter whose color reflects sample coverage and freshness. It conveys a
qualitative level. Run and retain calibration reports on representative
production snapshots before rollout.

## Validation and release sequence

### Matchday estimates release

1. Apply `20261130160000_matchday_benchmarks` before starting the API and
   analytics worker. If configured, update the restricted read role using
   `ops/postgresql-roles.sql`. The manager response contract is unchanged.
2. Check liveness and look for `analytics_matchday_published` when the latest
   gameweek has no finalized benchmark. A new lookup should progress from
   personal results to comparison and impact with the same range.
3. Compare a live scoring change with FPL. Verify that the benchmark generation
   advances for the new player feed and stays stable when the feed is unchanged.
   Confirm that a full finalized publication takes precedence.

### Transfer storage release

1. Apply `20261201120000_comparison_snapshots` and update the optional
   restricted read role. Deploy before retiring the legacy transfer access
   paths on the database.
2. Verify fresh personal transfers and comparison cells for the last five
   weeks and a historical custom range. Backfill reference comparisons for
   checked weeks with `npm run analytics:backfill-comparisons`.
3. Apply `20261201130000_retire_transfer_gw_index` after these checks. It drops
   the legacy gameweek-only transfer index concurrently.
4. Keep `MANAGER_INGEST_SAMPLE_TRANSFERS` disabled for the full sampler when
   the bounded capture provides comparison coverage. The legacy transfer
   table can be archived independently of the prepared results. Restore a
   verified archive before rolling back to code that reads the legacy rows.

### Progressive My Trends release

1. Stage both builds and keep the previous artifacts available for rollback.
   Build the SPA with `API_BASE_URL=/api`. Apply the additive migration
   `20261130110000_personal_analytics` with `npm run migrate`. If
   `ANALYTICS_READ_DATABASE_URL` uses a restricted role, grant that role
   `SELECT` on `analytics_manager_profiles` with `ops/postgresql-roles.sql`.
2. Activate the API, analytics worker and SPA in the same release window. Check
   `/api/health/live` and record `/api/health/ready`. Readiness can report
   missing benchmarks while the API serves personal results. Check available
   disk before running any collector or rebuild.
3. Test a new manager ID on a range ending in the latest GW, then change the
   range for the same ID and verify that HTTP 200 includes personal results.
   Check a settled range with an existing publication for detailed sections.
   Use the browser to verify the slider and Accuracy meter.

### Initial publication cutover

1. Review both repository diffs together. Run `npm ci`, backend `build`, `lint`,
   `contracts:check`, `test`, and frontend `typecheck`, `lint`, `build`. Release validation passed all 84 tests with no skips, both builds and type
   checks, backend lint and frontend lint (which retains pre-existing warnings).
   The new CI
   job provisions PostgreSQL 16 and executes the migration/integration tests.
   Locally, integration tests require `ANALYTICS_TEST_DATABASE_URL` naming a
   dedicated database ending in `_test`, with the existing schema migrated.
2. Acquire a restorable database export before destructive cleanup. The release
   export passed a workstation restore drill; **recurring off-server backups are
   not active**. Ongoing protection against complete disk/host loss is pending.
3. Pause manager cron for the initial publication window. Apply the two new
   migrations (`npm run migrate`); neither rewrites or deletes existing facts.
   Build the backend, then run `npm run analytics:benchmarks` to enqueue every
   played GW. Run a single analytics worker, observe memory, disk headroom, query
   temp files and leases, then validate every publication.
4. Replay a generation for every GW with `analytics:replay -- <UUID>`. Run held-out
   audits and compare known manager IDs/ranges against official score history,
   prior trusted results and manual examples. Historical data defects can require
   targeted backfill. Do not interpret the synthetic test as a production pilot.
5. Configure the optional restricted read role from `ops/postgresql-roles.sql`
   and `ANALYTICS_READ_DATABASE_URL`. Apply role limits with an administrator;
   migrations must continue using an owner role. Limit the worker Prisma pool
   using the URL parameters shown in `ops/analytics.env.example`.
6. Start/reload `ops/ecosystem.config.cjs` from the API repository root, deploy
   the SPA built with `API_BASE_URL=/api`, resume cron with the bounded sampler,
   and watch readiness and request/job timings. Both PM2 process names must be
   saved with `pm2 save`. The worker has a separate heap/restart limit; tune only
   after measuring the full SQL-to-publication path on the 4 GiB host.
7. Roll back both application releases together if needed. New tables are
   additive. After retiring legacy aggregates, rebuild or restore them before any
   legacy rollback. After source pruning, rollback needs replay/FPL hydration or a
   restored export; do not switch back to the old population-scanning endpoints.

`analytics:benchmark` is an isolated CPU/memory smoke test for 40k managers × 38
GWs; it includes all 38 start-range keys. It is not a production SQL load test.
Local integration prepared reads measured roughly 90–180 ms p95 with 20 concurrent
requests; the budget asserted by the test is 2 seconds. These figures do not
predict Hetzner latency. The production acceptance record above distinguishes
prepared public HTTPS timings from cold jobs and the original endpoint trace.

## Retention, failures and recovery

Normalized replay input is gzipped in `analytics_benchmarks.source_payload` and
checksum-verified during replay. Finalized historical rebuilds replay this frozen
source instead of using a fragment of a retired roster. Rebuilding historical
source facts requires explicit ANALYTICS_REBUILD_HISTORICAL_FROM_FACTS=true and
a complete restored/backfilled roster; never use that switch after pruning only
a subset of managers. It preserves repeated transfer operations that
the legacy relational PK could merge. Storage scales with the bounded sample,
not millions of refreshed accounts. It is **inside PostgreSQL**, so it is replay
input and not an independent backup.

`analytics:prune` defaults to a dry run. `--apply` removes at most 500 obsolete
working managers, preserving the current finalized sample and recently prepared
users. It refuses to run unless every played GW has a finalized generation with
retained source input. Enable recurring batches with
`ANALYTICS_PRUNE_WORKING_FACTS=true` only after the release audit and a verified
recoverable archive. Initial legacy cleanup can take many batches; monitor WAL
and autovacuum. DELETE does not shrink files immediately. Do not run VACUUM FULL
on the nearly full production disk; arrange headroom for any rewrite separately.
Offline legacy builders remain in source for recovery; their derived tables
were emptied after cutover. Cron and the manager API no longer use those tables.

Structured logs include request IDs, normalized routes, status, duration, job
kind, retries and section failures. `/api/health/live` checks the process;
`/api/health/ready` checks the DB, publications, heartbeat, queue delay and recent
unexpected job failures. Collector success age is included for monitoring.
Install `ops/pm2-logrotate.conf` with the appropriate production log path. Run
`bash ops/monitor.sh` from an OS monitor and configure an **external uptime monitor**
for host-down alerts; recent partial results also degrade readiness. Local probes
and rotation are installed; external alert delivery is not configured.

Once an SSH-accessible off-server destination exists, configure
`ops/backup-offsite.sh` with libpq credentials, a restricted SSH user and an
existing destination directory. It streams a consistent compressed `pg_dump`
directly to that host, checks the transfer and records completion; no dump is
staged on the production root disk. Schedule daily, retain multiple dated copies
on the destination, and enable `REQUIRE_OFFSITE_BACKUP=true`. Daily dumps imply
up to a day of data loss; use WAL archiving/physical backups if a smaller RPO is
required. PostgreSQL's [SQL dump documentation](https://www.postgresql.org/docs/16/backup-dump.html)
describes the consistency guarantee and the separate need to preserve roles.

`ops/restore-drill.sh` verifies the remote checksum and restores into a **new**
`*_restore_test` database; it never drops an existing database. Run replay,
calibration and API smoke checks against the restored database before calling a
backup verified. Preserve role definitions, configuration and private credentials
separately. [pg_restore](https://www.postgresql.org/docs/16/app-pgrestore.html)
provides `--exit-on-error`; the drill uses it. Backup/restore scripts need Linux
operational testing with the eventual storage host; that cannot be validated
without a destination. PostgreSQL [resource limits](https://www.postgresql.org/docs/16/runtime-config-resource.html)
complement the application timeouts and disk preflight, but do not replace a
backup or prevent every PostgreSQL failure.

## Compact manager storage release

The range slider and all comparison columns use the same published results.
Manager range jobs, personal profile jobs and benchmark jobs each have one
worker slot. A long benchmark build can continue while a manager's results
are prepared. The target for an uncommon range is usable results in 15
seconds under normal FPL and server load. A cold manager may need to fetch
their squad and transfer history from FPL. Saved sections remain visible
during a refresh.

One `manager_squads` row stores each manager's ordered squad for a gameweek,
including positions, multipliers, captain and vice-captain flags. The
`manager_squad_picks` view expands those arrays. The migration preserves
individual pick timestamps when they differ and retains incomplete legacy
squads so existing validation can refresh them from FPL. Comparison and
replay data formats are unchanged.

### Rollout

1. Tag the current production commits in both repositories. Check free disk,
   worker and cron status, then use a known public canary on Last 5, Last 10,
   All and a custom range. Record the time to the first data and all seven
   sections.
2. Apply the additive squad migration and the concurrent removal of the
   redundant legacy transfer index. On the database host, run
   `node scripts/archive-manager-transfers.mjs /absolute/private/directory --retire`.
   Stage the archive under the deploy user's private directory. The script
   writes a PostgreSQL archive from a single snapshot, reads back every record,
   checks the count and saves a SHA-256 manifest before it truncates the retired
   transfer table. The validated transfer snapshots and benchmark archives
   remain in PostgreSQL.
3. Run `node scripts/compact-manager-storage.mjs prepare` with the old release
   serving. This copies in bounded batches and checks that every pick can be
   reconstructed. It compacts an old squad JSON payload only if every field
   matches the corresponding squad. It copies other payloads and all freshness
   metadata. Temporary triggers record managers whose source rows change during
   the copy.
4. Run `node scripts/compact-manager-storage.mjs sync` to catch up with those
   writes. Build the new API in a staging directory. Coordinate the short
   cutover with the bulk refresh and manager collector locks, then drain the old
   analytics worker. Run `node scripts/compact-manager-storage.mjs cutover`.
   This applies the final changes and swaps the source cache in one transaction
   with bounded lock waits. Start the new worker and API, then resume scheduled
   ingestion.
5. Check API readiness, re-run the preset and custom-range canaries, and verify
   the rank, all applicable comparison cells and impact sections. Check that
   the production frontend renders the Accuracy meter and the comparison table.
   Then run `node scripts/compact-manager-storage.mjs reclaim` and record the
   available bytes with `df -B1 /`. This releases the old squad rows and the
   original source cache's relation files. Check PostgreSQL's relation sizes
   after reclamation. The older serving results, comparisons and replay
   archives remain available. [PostgreSQL disk-space recovery](https://www.postgresql.org/docs/16/routine-vacuuming.html#VACUUM-FOR-SPACE-RECOVERY)
6. Tag the verified release in both repositories. Check the next collector pass
   and benchmark queue. Preserve the release tags and private transfer archive
   together with the recovery instructions.

### Production verification on 1 December 2026

- Available disk increased from 4.28 GiB to 19.18 GiB. The compact table
  holds 32.26 million picks in 0.87 GiB. The source cache shrank from
  3.18 GiB to 0.89 GiB after 1.09 million verified duplicate payloads
  were reduced to freshness records.
- A 287 MiB private archive and its SHA-256 manifest are under
  `/home/deploy/fpl-rollback/2026-12-01/`. The archive passed a complete
  readback of its 37,630,882 transfer rows.
- The latest benchmark job completed. Production verification found
  reference values for all 78 played ranges and all 48 comparison cells
  on mobile and desktop. The three presets returned prepared bundles
  in 60–123 ms, with a 352 ms p95 over 12 concurrent requests. A first
  lookup for a new manager reached a full analysis in 2.5 seconds.
  Two uncached ranges completed in 1.3 and 2.6 seconds.
- The collector retry on GW12 standings page 9 was traced to an FPL
  history with an unavailable past-season rank represented as zero.
  Zero is now accepted for this field.

### Rollback

A rollback to `my-trends-storage-2026-12-01.1` uses the compact schema and the
tagged frontend release. Run the usual build, compatibility check and PM2
cutover. The pre-change tag is `my-trends-storage-before-2026-12-01`.

Before starting code from the pre-change tag, stop the worker and coordinate
the collector and bulk refresh locks. On the compact release, run
`node scripts/compact-manager-storage.mjs restore-squads`. It repopulates the
old per-player table from the compact squads. Leave room for both stores and
their indexes and wait for the command to complete before starting the old
worker. The compact source cache already has the marker format that this
release reads.

Historical offline transfer builders also need the transfer archive. Verify
its SHA-256 against the saved manifest, then restore it with
`pg_restore --data-only --exit-on-error` using the local PostgreSQL connection
and the empty `manager_transfers` table. The archive is on the production disk
and supports a storage rollback on that host. Complete host or disk loss still
requires a rebuild or an independent backup.
