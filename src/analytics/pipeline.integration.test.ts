import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import http from "node:http";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import pg from "pg";
import express from "express";
import { manager, squad } from "./testing/fixtures.js";
import { calculateBenchmark } from "./calculate.js";

const databaseUrl = process.env["ANALYTICS_TEST_DATABASE_URL"];
void test(
  "published analytics pipeline against PostgreSQL",
  { skip: !databaseUrl, timeout: 120_000 },
  async (t) => {
    assert.ok(databaseUrl);
    const url = new URL(databaseUrl);
    assert.match(
      url.pathname,
      /_test(?:$|\/)/,
      "Integration tests require a dedicated *_test database",
    );
    const admin = new pg.Client({ connectionString: databaseUrl });
    await admin.connect();
    const schema = `analytics_test_${process.pid}_${Date.now()}`;
    await admin.query(
      `CREATE SCHEMA "${schema}"; SET search_path TO "${schema}"`,
    );
    // Exercise the actual new migration rather than a hand-maintained imitation.
    for (const table of [
      "app_metadata",
      "events",
      "manager_summary",
      "manager_history",
      "manager_picks",
      "manager_pick_elements",
      "manager_transfers",
      "manager_cumulative",
      "manager_range_score_buckets",
      "stratum_captain_picks_gw",
      "stratum_gw_running_stats",
      "stratum_range_xfer_avg",
      "rank_band_player_exposure_gw",
      "history",
      "footballers",
      "footballer_fixtures",
      "teams",
      "overall_rank_curve_snapshots",
      "overall_rank_curve_points",
    ]) {
      await admin.query(
        `CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING ALL)`,
      );
    }
    await admin.query(
      "ALTER TABLE manager_picks DROP COLUMN IF EXISTS sample_page",
    );
    await admin.query(
      await fs.readFile(
        new URL(
          "../../prisma/migrations/20261022140000_published_analytics/migration.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    await admin.query(
      await fs.readFile(
        new URL(
          "../../prisma/migrations/20261028150000_benchmark_followup_input/migration.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    await admin.query(
      await fs.readFile(
        new URL(
          "../../prisma/migrations/20261022141000_analytics_source_replay/migration.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    await admin.query(
      await fs.readFile(
        new URL(
          "../../prisma/migrations/20261130110000_personal_analytics/migration.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    url.searchParams.set("schema", schema);
    await admin.query(
      await fs.readFile(
        new URL(
          "../../prisma/migrations/20261130160000_matchday_benchmarks/migration.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    await admin.query(
      await fs.readFile(
        new URL(
          "../../prisma/migrations/20261201120000_comparison_snapshots/migration.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    await admin.query(
      await fs.readFile(
        new URL(
          "../../prisma/migrations/20261201140000_compact_manager_squads/migration.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    await admin.query(
      await fs.readFile(
        new URL(
          "../../prisma/migrations/20261215140000_eo_sampling/migration.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    url.searchParams.set("options", `-c search_path=${schema}`);
    process.env["DATABASE_URL"] = url.toString();
    process.env["ANALYTICS_READ_DATABASE_URL"] = url.toString();
    let transferUnavailable = false;
    let followupFailureEntry = 0;
    let followupRequests = 0;
    let liveExtra = 0;
    let matchdaySquadReads = 0;
    let checkedTrialPicks = false;
    let matchdayTransferReads = 0;
    const fpl = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      const path = new URL(req.url ?? "/", "http://localhost");
      if (path.pathname === "/api/event/3/live/") {
        res.end(
          JSON.stringify({
            elements: Array.from({ length: 15 }, (_, index) => ({
              id: index + 1,
              stats: {
                total_points: index === 1 ? 1 + liveExtra : 1,
                goals_scored: index === 1 && liveExtra ? 1 : 0,
                assists: 0,
                clean_sheets: 0,
                goals_conceded: 0,
                defensive_contribution: 0,
                saves: 0,
                bonus: 0,
                minutes: 90,
                can_auto_sub_out: false,
                can_auto_sub_in: true,
              },
            })),
          }),
        );
        return;
      }
      if (path.pathname === "/api/leagues-classic/314/standings/") {
        const page = Number(path.searchParams.get("page_standings"));
        res.end(
          JSON.stringify({
            standings: {
              page,
              has_next: true,
              results: Array.from({ length: 50 }, (_, index) => ({
                entry: 1_000_000 + page * 50 + index,
                rank: (page - 1) * 50 + index + 1,
                total: 36,
              })),
            },
          }),
        );
        return;
      }
      const entry = Number(req.url?.match(/entry\/(\d+)/)?.[1] ?? 1);
      if (entry >= 1_000_000 && req.url?.includes("/picks/"))
        matchdaySquadReads++;
      if (entry >= 1_000_000 && req.url?.includes("/transfers/"))
        matchdayTransferReads++;
      if (
        entry >= 10000 &&
        (req.url?.includes("/history/") || req.url?.includes("/transfers/"))
      )
        followupRequests++;
      if (entry === followupFailureEntry) {
        res.statusCode = 503;
        res.end("{}");
        return;
      }
      if (entry === 404) {
        res.statusCode = 404;
        res.end("{}");
        return;
      }
      const scoreOffset = entry >= 1_000_000 ? entry % 17 : 0;
      const facts = [1, 2, 3].map((gw) => ({
        event: gw,
        points: 12 + (gw === 1 ? scoreOffset : 0),
        total_points: 12 * gw + scoreOffset,
        rank: 500,
        rank_sort: 500,
        overall_rank: 5000,
        percentile_rank: 1,
        bank: 0,
        value: 1000,
        event_transfers: entry >= 1_000_000 && gw === 3 ? 1 : 0,
        event_transfers_cost: 0,
        points_on_bench: 0,
      }));
      if (req.url?.includes("/history/"))
        res.end(JSON.stringify({ current: facts, past: [], chips: [] }));
      else if (req.url?.includes("/picks/"))
        res.end(
          JSON.stringify({
            active_chip: null,
            picks: squad().map((p) => ({
              element: p.element,
              position: p.position,
              multiplier: p.multiplier,
              is_captain: p.captain,
              is_vice_captain: p.vice,
            })),
            entry_history: {
              event: Number(
                path.pathname.match(/event\/(\d+)\/picks/)?.[1] ?? 3,
              ),
              points:
                entry >= 2_000_000 && checkedTrialPicks ? 12 + liveExtra : 12,
              total_points: 36,
              rank: 500,
              overall_rank: 5000,
            },
          }),
        );
      else if (req.url?.includes("/transfers/")) {
        if (transferUnavailable) {
          res.statusCode = 503;
          res.end("{}");
        } else if (entry >= 1_000_000) {
          res.end(
            JSON.stringify([
              {
                entry,
                event: 3,
                element_in: 2,
                element_out: 3,
                element_in_cost: 50,
                element_out_cost: 50,
              },
            ]),
          );
        } else res.end("[]");
      } else
        res.end(
          JSON.stringify({
            id: entry,
            name: "Fixture",
            player_first_name: "Test",
            player_last_name: "Manager",
            summary_overall_points: 36,
            summary_overall_rank: 5000,
            summary_event_points: 12,
            summary_event_rank: 500,
            current_event: 3,
          }),
        );
    });
    fpl.listen(0, "127.0.0.1");
    await once(fpl, "listening");
    const address = fpl.address();
    assert.ok(address && typeof address !== "string");
    process.env["FPL_API_BASE_URL"] = `http://127.0.0.1:${address.port}/api`;
    const { prisma } = await import("../database/client.js");
    const {
      publishBenchmark,
      enqueue,
      claimJob,
      finishJob,
      loadBenchmarks,
      withBenchmarks,
    } = await import("./store.js");
    const { analyticsRouter, analyticsErrorHandler } = await import(
      "./http.js"
    );
    const { closeReadDatabase } = await import("./readDatabase.js");
    const { prepareManager, prepareManagerProfile } = await import(
      "./managerAnalysis.js"
    );
    const { buildBenchmark } = await import("./buildBenchmark.js");
    const { readComparison, readTeamExposure } = await import("./readers.js");
    const app = express();
    app.use("/api/manager", analyticsRouter);
    app.use(analyticsErrorHandler);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const endpoint = server.address();
    assert.ok(endpoint && typeof endpoint !== "string");
    const base = `http://127.0.0.1:${endpoint.port}/api/manager`;
    try {
      await admin.query(
        `INSERT INTO app_metadata VALUES ('current_season','2026-27'),('bulk_data_refresh_version','fixture'),('manager_sample_gw','3'),('manager_sample_gw_finalized','1')`,
      );
      const historyColumns = (
        await admin.query<{ column_name: string; data_type: string }>(
          `SELECT column_name,data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name='history' AND is_nullable='NO' AND column_default IS NULL`,
          [schema],
        )
      ).rows;
      for (let player = 1; player <= 15; player++) {
        const elementType =
          player === 1 || player === 12
            ? 1
            : player <= 5 || player === 13
              ? 2
              : player <= 9 || player === 14
                ? 3
                : 4;
        await admin.query(
          `INSERT INTO footballers(id,web_name,code,element_type,team_code) VALUES ($1,$2,$1,$3,1)`,
          [player, `Player ${player}`, elementType],
        );
        for (let gw = 1; gw <= 3; gw++) {
          const special: Record<string, number> = {
            footballer_id: player,
            fixture_id: gw * 100 + player,
            round: gw,
            total_points: 1,
            minutes: 90,
            selected: 1000,
            opponent_team: 1,
          };
          const values = historyColumns.map(
            (c) =>
              special[c.column_name] ??
              (c.data_type === "boolean"
                ? false
                : c.data_type.includes("timestamp")
                  ? new Date()
                  : c.data_type === "text"
                    ? "0"
                    : 0),
          );
          await admin.query(
            `INSERT INTO history(${historyColumns.map((c) => `"${c.column_name}"`).join(",")}) VALUES (${values.map((_, i) => `$${i + 1}`).join(",")})`,
            values,
          );
        }
      }
      const required = await admin.query<{
        column_name: string;
        data_type: string;
      }>(
        `SELECT column_name,data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name='events' AND is_nullable='NO' AND column_default IS NULL`,
        [schema],
      );
      for (let gw = 1; gw <= 3; gw++) {
        const values = required.rows.map((c) =>
          c.column_name === "id"
            ? gw
            : c.column_name === "ranked_count"
              ? 1_000_000
              : c.column_name === "finished" || c.column_name === "data_checked"
                ? true
                : c.data_type === "boolean"
                  ? false
                  : c.data_type === "character varying"
                    ? `GW${gw}`
                    : 0,
        );
        await admin.query(
          `INSERT INTO events(${required.rows.map((c) => `"${c.column_name}"`).join(",")}) VALUES (${values.map((_, i) => `$${i + 1}`).join(",")})`,
          values,
        );
        await admin.query(
          `INSERT INTO overall_rank_curve_snapshots(gw,captured_at,is_final,pages_requested,pages_sampled,managers_sampled,min_rank,max_rank) VALUES ($1,now(),true,3,3,150,1,1000000)`,
          [gw],
        );
        await admin.query(
          `INSERT INTO overall_rank_curve_points(gw,score,rank) VALUES ($1,0,1000000),($1,36,5000),($1,60,1)`,
          [gw],
        );
        const snapshot = calculateBenchmark({
          season: "2026-27",
          gw,
          population: 1_000_000,
          generatedAt: new Date().toISOString(),
          sourceRevision: `source-${gw}`,
          finalized: true,
          managers: [manager(1, 1), manager(2, 2), manager(3, 3)],
          points: new Map(),
          minimumCohort: 1,
        });
        await publishBenchmark(snapshot);
      }
      await t.test(
        "atomic publication retains the previous generation after validation fails",
        async () => {
          const before = await loadBenchmarks(1, 3),
            snapshot = before.snapshots.get(3)!;
          await assert.rejects(publishBenchmark({ ...snapshot, ranges: [] }));
          const after = await loadBenchmarks(1, 3);
          assert.equal(after.revision, before.revision);
          await withBenchmarks(before, async () => {
            const comparison = await readComparison(2, 3);
            assert.equal(comparison.top10k.avg_total_points, 25);
            const exposure = await readTeamExposure(new Map([[3, 1]]), 3, 3);
            assert.equal(
              snapshot.exposures.find((r) => r.band === 1 && r.element === 1)
                ?.eo,
              2,
            );
            // Three managers cannot support a local or overall comparison.
            assert.equal(exposure.get(3)?.reference.method, "unavailable");
            assert.equal(exposure.get(3)?.player(1), null);
          });
        },
      );
      await t.test(
        "job claims are exclusive and an obsolete lease cannot acknowledge another worker",
        async () => {
          await enqueue({
            key: "claim-a",
            kind: "benchmark",
            season: "2026-27",
            start: 1,
            end: 1,
          });
          await enqueue({
            key: "claim-b",
            kind: "benchmark",
            season: "2026-27",
            start: 2,
            end: 2,
          });
          await enqueue({
            key: "claim-manager",
            kind: "manager",
            season: "2026-27",
            entry: 1,
            start: 1,
            end: 2,
          });
          const [a, b] = await Promise.all([
            claimJob(false, "benchmark"),
            claimJob(false, "benchmark"),
          ]);
          const detail = await claimJob(false, "manager");
          assert.equal(detail?.kind, "manager");
          assert.ok(detail);
          await finishJob(detail);
          assert.ok(a && b);
          assert.notEqual(a.id, b.id);
          await finishJob({ ...a, lease_token: b.lease_token });
          const pinned = await loadBenchmarks(1, 3);
          await assert.rejects(
            publishBenchmark(pinned.snapshots.get(3)!, undefined, {
              ...a,
              lease_token: b.lease_token,
            }),
          );
          assert.equal((await loadBenchmarks(1, 3)).revision, pinned.revision);
          assert.equal(
            (
              await admin.query<{ status: string }>(
                `SELECT status FROM analytics_jobs WHERE id=$1`,
                [a.id],
              )
            ).rows[0]?.status,
            "running",
          );
          await finishJob(a);
          await finishJob(b);
        },
      );
      await t.test(
        "a missing end benchmark never blocks personal points, and a provisional sample upgrades the same range",
        async () => {
          const { ReadyAnalysisSchema } = await import(
            "./contracts.generated.js"
          );
          const publication = (
            await admin.query<{ benchmark_id: string }>(
              "DELETE FROM analytics_publications WHERE season='2026-27' AND gw=3 RETURNING benchmark_id",
            )
          ).rows[0]!;
          try {
            await admin.query(
              "INSERT INTO app_metadata VALUES ('analytics_bulk_refresh_in_progress','1')",
            );
            const partialRange = `${base}/2/analysis?start=2&end=3`;
            const allGameweeks = `${base}/2/analysis?start=1&end=3`;
            const initial = await fetch(partialRange);
            assert.equal(initial.status, 202);
            assert.equal((await fetch(allGameweeks)).status, 202);
            const job = await claimJob(false, "profile");
            assert.ok(job);
            assert.equal(job.entry_id, 2);
            await prepareManagerProfile(job);
            await finishJob(job);
            assert.equal(await claimJob(false, "profile"), null);
            for (const [url, points, official] of [
              [partialRange, 24, null],
              [allGameweeks, 36, 5000],
            ] as const) {
              const response = await fetch(url);
              assert.equal(response.status, 200);
              const ready = ReadyAnalysisSchema.parse(await response.json());
              assert.equal(ready.sections.summary.status, "ready");
              assert.equal(ready.sections.trajectory.status, "ready");
              assert.equal(ready.sections.comparison.status, "pending");
              assert.ok(ready.sections.rangeRank.status === "ready");
              assert.equal(ready.sections.rangeRank.data.range_total, points);
              assert.equal(ready.sections.rangeRank.data.range_rank, official);
              assert.equal(
                ready.sections.rangeRank.data.sample_status,
                "unavailable",
              );
              assert.equal(ready.retryAfter, 20);
            }
            assert.equal(await claimJob(false, "manager"), null);

            await admin.query(
              "UPDATE app_metadata SET value='0' WHERE key='analytics_bulk_refresh_in_progress'",
            );
            const provisional = (
              await admin.query<{ payload: unknown }>(
                "SELECT payload FROM analytics_benchmarks WHERE id=$1",
                [publication.benchmark_id],
              )
            ).rows[0]!.payload;
            const { benchmarkSchema } = await import("./model.js");
            await publishBenchmark({
              ...benchmarkSchema.parse(provisional),
              finalized: false,
            });
            assert.equal((await fetch(partialRange)).status, 200);
            const upgrade = await claimJob(false, "manager");
            assert.ok(upgrade);
            assert.equal(upgrade.kind, "manager");
            await prepareManager(upgrade);
            await finishJob(upgrade);
            const updated = ReadyAnalysisSchema.parse(
              await (await fetch(partialRange)).json(),
            );
            assert.ok(updated.sections.rangeRank.status === "ready");
            assert.equal(
              updated.sections.rangeRank.data.sample_status,
              "refreshing",
            );
            assert.ok(updated.sections.rangeRank.data.range_rank !== null);
            assert.equal(updated.sections.rangeRank.data.range_total, 24);
          } finally {
            await admin.query(
              "DELETE FROM app_metadata WHERE key='analytics_bulk_refresh_in_progress'",
            );
            await admin.query(
              "INSERT INTO analytics_publications(season,gw,benchmark_id) VALUES ('2026-27',3,$1) ON CONFLICT(season,gw) DO UPDATE SET benchmark_id=excluded.benchmark_id",
              [publication.benchmark_id],
            );
          }
        },
      );
      await t.test(
        "API queues work, worker hydrates it, and subsequent reads return a validated complete bundle",
        async () => {
          const initial = await fetch(`${base}/1/analysis?start=1&end=3`);
          assert.equal(initial.status, 202);
          const profileJob = await claimJob(false, "profile");
          assert.ok(profileJob);
          await prepareManagerProfile(profileJob);
          await finishJob(profileJob);
          const personal = await fetch(`${base}/1/analysis?start=1&end=3`);
          assert.equal(personal.status, 200);

          const job = await claimJob(false, "manager");
          assert.ok(job);
          await prepareManager(job);
          await finishJob(job);
          const response = await fetch(`${base}/1/analysis?start=1&end=3`);
          assert.equal(response.status, 200);
          const { ReadyAnalysisSchema } = await import(
            "./contracts.generated.js"
          );
          const result = ReadyAnalysisSchema.parse(await response.json());
          assert.equal(result.stale, false);
          for (const [key, section] of Object.entries(result.sections))
            assert.equal(
              section.status,
              "ready",
              `${key}: ${JSON.stringify(section)}`,
            );
          assert.equal(
            result.sections.summary.status === "ready" &&
              result.sections.summary.data.entry_id,
            1,
          );
          assert.ok(result.sections.teamImpact.status === "ready");
          const impact = result.sections.teamImpact.data;
          assert.deepEqual(
            impact.notes.eo_by_gw.map(({ gw, method }) => [gw, method]),
            [
              [1, "unavailable"],
              [2, "unavailable"],
              [3, "unavailable"],
            ],
          );
          assert.equal(impact.totals.attributed_excess, null);
          assert.deepEqual(impact.rank_killers, []);
          assert.ok(
            impact.players.every(
              (player) => player.avg_eo === null && player.rank_impact === null,
            ),
          );
          assert.equal(
            result.sections.teamImpact.data.players.reduce(
              (s, p) => s + p.points_for_user,
              0,
            ),
            36,
          );
          assert.ok(
            result.sections.teamImpact.data.totals.rank_per_point !== null,
          );
          const times = await Promise.all(
            Array.from({ length: 20 }, async () => {
              const start = performance.now();
              const read = await fetch(`${base}/1/analysis?start=1&end=3`);
              assert.equal(read.status, 200);
              await read.arrayBuffer();
              return performance.now() - start;
            }),
          );
          times.sort((a, b) => a - b);
          console.info(
            JSON.stringify({
              benchmark: "20 concurrent prepared reads",
              p95Ms: Math.round(times[18] ?? 0),
            }),
          );
          assert.ok(
            (times[18] ?? Infinity) < 2000,
            "Prepared reads exceeded the integration-test latency budget",
          );
          assert.equal(
            (await fetch(`${base}/nope/analysis?start=1&end=3`)).status,
            400,
          );
          assert.equal(
            (await fetch(`${base}/1/analysis?start=1&end=38`)).status,
            400,
          );
        },
      );
      await t.test(
        "benchmark builder reads actual SQL facts and publishes all historical range keys",
        async () => {
          for (const [entry, stratum] of [
            [1, 1],
            [2, 2],
            [3, 3],
          ]) {
            await admin.query(
              `INSERT INTO manager_summary(entry_id,stratum,last_updated,has_transfer_history,has_chip_history) VALUES ($1,$2,now(),true,true)`,
              [entry, stratum],
            );
            for (let gw = 1; gw <= 3; gw++) {
              await admin.query(
                `INSERT INTO manager_history(entry_id,gw,points,overall_rank,event_transfers,event_transfers_cost,points_on_bench) VALUES ($1,$2,12,$3,0,0,0)`,
                [
                  entry,
                  gw,
                  stratum === 1 ? 5000 : stratum === 2 ? 50000 : 500000,
                ],
              );
              await admin.query(
                `INSERT INTO manager_picks(entry_id,gw,captain_element,captain_multiplier,sample_stratum,sampled_at_gw) VALUES ($1,$2,1,2,$3,$2)`,
                [entry, gw, stratum],
              );
            }
            const { persistPickElements } = await import(
              "../managers/persistPickElements.js"
            );
            assert.ok(entry);
            await persistPickElements(
              entry,
              3,
              squad().map((p) => ({
                element: p.element,
                position: p.position,
                multiplier: p.multiplier,
                is_captain: p.captain,
                is_vice_captain: p.vice,
              })),
            );
          }
          await buildBenchmark("2026-27", 3);
          const snapshot = (await loadBenchmarks(1, 3)).snapshots.get(3)!;
          assert.deepEqual(snapshot.sampleCounts, [1, 1, 1]);
          assert.deepEqual(
            snapshot.ranges.map((r) => r.startGw),
            [1, 2, 3],
          );
          assert.equal(
            snapshot.ranges[1]?.buckets.reduce((s, b) => s + b.managers, 0),
            3,
          );
          const { replayBenchmark } = await import("./replay.js");
          const archived = await admin.query<{
            payload: unknown;
            source_payload: Buffer;
          }>(
            `SELECT b.payload,b.source_payload FROM analytics_publications p JOIN analytics_benchmarks b ON p.benchmark_id=b.id WHERE p.gw=3`,
          );
          assert.ok(archived.rows[0]);
          const replay = await replayBenchmark(
            archived.rows[0].payload,
            archived.rows[0].source_payload,
          );
          assert.deepEqual(replay, snapshot);
          const revision = (await loadBenchmarks(1, 3)).revision;
          await buildBenchmark("2026-27", 3);
          assert.equal(
            (await loadBenchmarks(1, 3)).revision,
            revision,
            "Unchanged facts must not republish",
          );
          await admin.query(`UPDATE manager_history SET points=13 WHERE gw=3`);
          await admin.query(
            "UPDATE history SET total_points=2 WHERE footballer_id=2 AND round=3",
          );
          await buildBenchmark("2026-27", 3);
          assert.notEqual(
            (await loadBenchmarks(1, 3)).revision,
            revision,
            "Corrected facts must invalidate the generation",
          );
          const good = (await loadBenchmarks(1, 3)).revision;
          await admin.query(
            `INSERT INTO manager_summary(entry_id,stratum,last_updated,has_chip_history,has_transfer_history) VALUES (4,1,now(),true,true)`,
          );
          await admin.query(
            `INSERT INTO manager_history(entry_id,gw,points,overall_rank,event_transfers,event_transfers_cost,points_on_bench) VALUES (4,3,999,6000,0,0,0)`,
          );
          await admin.query(
            `INSERT INTO manager_picks(entry_id,gw,captain_element,captain_multiplier,sample_stratum,sampled_at_gw) VALUES (4,3,1,2,1,3)`,
          );
          await admin.query(
            `INSERT INTO manager_squads(entry_id,gw,element_ids,positions,multipliers,captains,vice_captains) SELECT 4,gw,element_ids,positions,multipliers,captains,vice_captains FROM manager_squads WHERE entry_id=1 AND gw=3`,
          );
          await assert.rejects(
            buildBenchmark("2026-27", 3),
            /do not reconcile/,
            "One corrupt score must not enter rank buckets even when enough other squads support EO",
          );
          assert.equal((await loadBenchmarks(1, 3)).revision, good);
          await admin.query(
            "DELETE FROM manager_squads WHERE entry_id=4; DELETE FROM manager_summary WHERE entry_id=4",
          );
          await admin.query("UPDATE manager_history SET points=999 WHERE gw=3");
          await admin.query(
            "UPDATE app_metadata SET value='2' WHERE key='manager_sample_gw_finalized'",
          );
          await buildBenchmark("2026-27", 3);
          assert.equal(
            (await loadBenchmarks(1, 3)).revision,
            good,
            "An incomplete replacement draw must retain the previous usable generation",
          );
          await admin.query(
            "UPDATE app_metadata SET value='1' WHERE key='manager_sample_gw_finalized'",
          );
          await assert.rejects(
            buildBenchmark("2026-27", 3),
            /do not reconcile/,
          );
          assert.equal((await loadBenchmarks(1, 3)).revision, good);
          await admin.query("UPDATE manager_history SET points=13 WHERE gw=3");
        },
      );
      await t.test(
        "expired results remain visible and polling creates one refresh job",
        async () => {
          await admin.query(
            `UPDATE analytics_manager_results SET expires_at=now()-interval '1 minute'`,
          );
          const responses = await Promise.all([
            fetch(`${base}/1/analysis?start=1&end=3`),
            fetch(`${base}/1/analysis?start=1&end=3`),
          ]);
          for (const response of responses) {
            assert.equal(response.status, 200);
            assert.equal(
              ((await response.json()) as { stale: boolean }).stale,
              true,
            );
          }
          assert.equal(
            (
              await admin.query<{ n: number }>(
                `SELECT COUNT(*)::int AS n FROM analytics_jobs WHERE kind='manager' AND status='queued' AND entry_id=1`,
              )
            ).rows[0]?.n,
            1,
          );
          const job = await claimJob();
          assert.ok(job);
          await finishJob(job);
        },
      );
      await t.test(
        "permanent upstream failures surface with a typed error",
        async () => {
          assert.equal(
            (await fetch(`${base}/404/analysis?start=1&end=3`)).status,
            202,
          );
          const job = await claimJob();
          assert.ok(job);
          const { errorInfo } = await import("./errors.js");
          try {
            await prepareManagerProfile(job);
            assert.fail("A missing manager must not publish a result");
          } catch (error) {
            const info = errorInfo(error);
            assert.equal(info.code, "manager_not_found");
            assert.equal(info.retryable, false);
            await finishJob(job, info);
          }
          const failed = await fetch(`${base}/404/analysis?start=1&end=3`);
          assert.equal(failed.status, 404);
        },
      );
      await t.test(
        "database deadlines cancel a slow serving query and the pool recovers",
        async () => {
          const { readDatabase } = await import("./readDatabase.js");
          const started = performance.now();
          await assert.rejects(
            readDatabase().query("SELECT pg_sleep(3)"),
            (error: unknown) =>
              typeof error === "object" &&
              error !== null &&
              "code" in error &&
              error.code === "57014",
          );
          assert.ok(performance.now() - started < 2900);
          assert.equal(
            (await readDatabase().query<{ n: number }>("SELECT 1 AS n")).rows[0]
              ?.n,
            1,
          );
        },
      );
      await t.test(
        "partial refresh preserves the last successful transfer section",
        async () => {
          const { ReadyAnalysisSchema } = await import(
            "./contracts.generated.js"
          );
          const before = ReadyAnalysisSchema.parse(
            (
              await admin.query<{ payload: unknown }>(
                "SELECT payload FROM analytics_manager_results WHERE entry_id=1",
              )
            ).rows[0]?.payload,
          );
          await admin.query(
            "UPDATE analytics_manager_sources SET fetched_at=now()-interval '2 minutes' WHERE entry_id=1 AND kind='transfers'",
          );
          transferUnavailable = true;
          try {
            await enqueue({
              key: "partial-refresh",
              kind: "manager",
              season: "2026-27",
              entry: 1,
              start: 1,
              end: 3,
            });
            const job = await claimJob();
            assert.ok(job);
            await prepareManager(job);
            await finishJob(job);
            const after = ReadyAnalysisSchema.parse(
              (
                await admin.query<{ payload: unknown }>(
                  "SELECT payload FROM analytics_manager_results WHERE entry_id=1",
                )
              ).rows[0]?.payload,
            );
            assert.equal(
              after.sectionErrors["transfers"]?.code,
              "incomplete_transfers",
            );
            assert.deepEqual(
              after.sections.transfers,
              before.sections.transfers,
            );
            assert.equal(
              after.sectionGeneratedAt["transfers"],
              before.sectionGeneratedAt["transfers"],
            );
            assert.equal(after.sections.summary.status, "ready");
          } finally {
            transferUnavailable = false;
          }
        },
      );
      await t.test(
        "working-fact pruning refuses incomplete replay coverage",
        async () => {
          const { pruneWorkingFacts } = await import("./retention.js");
          await assert.rejects(
            pruneWorkingFacts(true),
            /all gameweeks must have finalized replay archives/,
          );
          assert.equal(
            (
              await admin.query<{ n: number }>(
                "SELECT COUNT(*)::int AS n FROM manager_summary",
              )
            ).rows[0]?.n,
            3,
          );
        },
      );
      await t.test(
        "saved analysis survives a simulated storage-write failure",
        async () => {
          await admin.query(`CREATE FUNCTION fail_analytics_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated storage exhaustion' USING ERRCODE='53100'; END $$;
          CREATE TRIGGER fail_enqueue BEFORE INSERT OR UPDATE ON analytics_jobs FOR EACH STATEMENT EXECUTE FUNCTION fail_analytics_enqueue()`);
          try {
            const saved = await fetch(
              `${base}/1/analysis?start=1&end=3&refresh=true`,
            );
            assert.equal(saved.status, 200);
            const { ReadyAnalysisSchema } = await import(
              "./contracts.generated.js"
            );
            const data = ReadyAnalysisSchema.parse(await saved.json());
            assert.equal(data.stale, true);
            assert.equal(
              data.sectionErrors["refresh"]?.code,
              "database_unavailable",
            );
            assert.equal(data.sections.summary.status, "ready");
            assert.equal(
              (await fetch(`${base}/222/analysis?start=1&end=3`)).status,
              503,
            );
          } finally {
            await admin.query(
              "DROP TRIGGER fail_enqueue ON analytics_jobs; DROP FUNCTION fail_analytics_enqueue()",
            );
          }
        },
      );
      await t.test(
        "fixture replacement uses natural keys, handles postponed games and rolls back failed batches",
        async () => {
          const { replaceFootballersFixtures } = await import(
            "../database/insertFootballersFixtures.js"
          );
          await admin.query(
            "ALTER TABLE footballer_fixtures ADD FOREIGN KEY(footballer_id) REFERENCES footballers(id)",
          );
          await admin.query(
            "INSERT INTO footballer_fixtures(id,footballer_id,fixture_id,difficulty) VALUES (10,1,900,1),(900,2,901,1)",
          );
          const fixture = {
            id: 900,
            is_home: true,
            difficulty: 3,
            team_h: 1,
            team_h_score: null,
            team_a: 2,
            team_a_score: null,
            event: 4,
            finished: false,
            minutes: 0,
            provisional_start_time: false,
            kickoff_time: "2026-10-24T14:00:00Z",
            event_name: "Gameweek 4",
          };
          const snapshot = {
            "1": { fixtures: [fixture] },
            "2": {
              fixtures: [
                {
                  ...fixture,
                  is_home: false,
                  event: null,
                  kickoff_time: null,
                  event_name: null,
                },
              ],
            },
          };
          await replaceFootballersFixtures(snapshot);
          const before = (
            await admin.query(
              "SELECT * FROM footballer_fixtures ORDER BY footballer_id,fixture_id",
            )
          ).rows;
          assert.equal(before.length, 2);
          assert.equal(
            before[0]["id"],
            10,
            "Existing player/fixture IDs must remain stable",
          );
          assert.equal(
            before[1]["fixture_id"],
            900,
            "Stale membership must be removed even when its serial ID equals a wanted FPL ID",
          );
          assert.equal(before[1]["kickoff_time"], null);
          await replaceFootballersFixtures(snapshot);
          assert.deepEqual(
            (
              await admin.query(
                "SELECT * FROM footballer_fixtures ORDER BY footballer_id,fixture_id",
              )
            ).rows,
            before,
          );
          const invalid = {
            "1": {
              fixtures: [
                { ...fixture, difficulty: 5 },
                ...Array.from({ length: 499 }, (_, i) => ({
                  ...fixture,
                  id: 1000 + i,
                })),
              ],
            },
            "999999": { fixtures: [fixture] },
          };
          await assert.rejects(replaceFootballersFixtures(invalid));
          assert.deepEqual(
            (
              await admin.query(
                "SELECT * FROM footballer_fixtures ORDER BY footballer_id,fixture_id",
              )
            ).rows,
            before,
            "A later batch failure must roll back updates, inserts and deletions",
          );
          await assert.rejects(
            replaceFootballersFixtures({}),
            /Empty player snapshot/,
          );
          await assert.rejects(
            replaceFootballersFixtures({
              "1": { fixtures: [fixture, fixture] },
            }),
            /Duplicate player fixture/,
          );
        },
      );
      await t.test(
        "bulk refresh locks exclude competing callers and release after failure",
        async () => {
          const { withBulkRefreshLock } = await import(
            "../database/bulkRefreshLock.js"
          );
          let release = () => {};
          const hold = new Promise<void>((resolve) => {
            release = resolve;
          });
          let started = () => {};
          const ready = new Promise<void>((resolve) => {
            started = resolve;
          });
          const first = withBulkRefreshLock(async () => {
            started();
            await hold;
          });
          try {
            await ready;
            assert.equal(
              await withBulkRefreshLock(() => {
                throw new Error("Competing refresh must not execute");
              }),
              false,
            );
          } finally {
            release();
            await first;
          }
          await assert.rejects(
            withBulkRefreshLock(() => {
              throw new Error("Failed refresh");
            }),
            /Failed refresh/,
          );
          assert.equal(await withBulkRefreshLock(async () => {}), true);
          await admin.query(
            "INSERT INTO app_metadata(key,value) VALUES ('analytics_bulk_refresh_in_progress','1') ON CONFLICT(key) DO UPDATE SET value='1'",
          );
          try {
            const { seasonState } = await import("./store.js");
            await assert.rejects(seasonState(), /being refreshed/);
            const { rebuildManagerReadModels } = await import(
              "../database/populateManagers.js"
            );
            await rebuildManagerReadModels({
              rangeBuckets: "latest",
              exposureGw: 3,
            });
            const queued = await admin.query<{ n: number }>(
              "SELECT count(*)::int n FROM analytics_jobs WHERE kind='benchmark' AND status='queued' AND end_gw=3",
            );
            assert.equal(
              queued.rows[0]?.n,
              1,
              "Collection can queue dependent work while calculations remain blocked by the bulk guard",
            );
          } finally {
            await admin.query(
              "UPDATE app_metadata SET value='0' WHERE key='analytics_bulk_refresh_in_progress'",
            );
          }
        },
      );
      await t.test(
        "follows an archived elite cohort and publishes a replayable prepared comparison",
        async () => {
          const { benchmarkSourceSchema, pointKey } = await import(
            "./model.js"
          );
          const { followTop10k, followOneMissingTop10k, selectFollowup } =
            await import("./followTop10k.js");
          const { replayBenchmark } = await import("./replay.js");
          const elite = Array.from({ length: 10000 }, (_, i) => {
            const m = manager(10000 + i, 1);
            m.facts[0]!.rank = i + 1;
            return m;
          });
          const sourceFor = (gw: number, managers: typeof elite) =>
            benchmarkSourceSchema.parse({
              format: 1,
              checkSquadScores: true,
              season: "2026-27",
              gw,
              population: 1000000,
              managers,
              points: [],
            });
          const save = async (gw: number, managers: typeof elite) => {
            const source = sourceFor(gw, managers);
            const sourceRevision = createHash("sha256")
              .update(JSON.stringify(source))
              .digest("hex");
            const result = calculateBenchmark({
              ...source,
              sourceRevision,
              generatedAt: new Date().toISOString(),
              finalized: true,
              points: new Map(
                source.points.map((p) => [
                  pointKey(p.footballer_id, p.round),
                  p.points,
                ]),
              ),
            });
            return publishBenchmark(result, source);
          };
          await save(1, [...elite, manager(2, 2), manager(3, 3)]);
          await save(3, [manager(1, 1), manager(2, 2), manager(3, 3)]);
          const { benchmarkAvailable } = await import(
            "../database/populateManagers.js"
          );
          assert.equal(await benchmarkAvailable("2026-27", 3), true);
          assert.equal(await benchmarkAvailable("2026-27", 4), false);
          await admin.query(
            "INSERT INTO analytics_jobs(id,key,kind,season,start_gw,end_gw,status) VALUES ('00000000-0000-4000-8000-000000000099','benchmark:2026-27:3','benchmark','2026-27',3,3,'failed') ON CONFLICT(key) DO UPDATE SET status='failed'",
          );
          assert.equal(await benchmarkAvailable("2026-27", 3), false);
          await admin.query(
            "DELETE FROM analytics_jobs WHERE key='benchmark:2026-27:3'",
          );
          followupFailureEntry = selectFollowup(sourceFor(1, elite)).at(
            -1,
          )!.entry;
          await assert.rejects(followTop10k(2, 3, async () => {}));
          const afterFailure = await loadBenchmarks(1, 3);
          assert.notEqual(
            afterFailure.snapshots.get(3)?.ranges[1]?.cohorts.top10k
              .avg_total_points,
            24,
          );
          followupFailureEntry = 0;
          const beforeResume = followupRequests;
          assert.equal(await followOneMissingTop10k(async () => {}), true);
          const id = (
            await admin.query<{ benchmark_id: string }>(
              "SELECT benchmark_id FROM analytics_publications WHERE season='2026-27' AND gw=3",
            )
          ).rows[0]!.benchmark_id;
          assert.equal(followupRequests - beforeResume, 2);
          const published = await admin.query<{
            payload: unknown;
            source_payload: Buffer;
            followup_payload: unknown;
          }>(
            "SELECT payload,source_payload,followup_payload FROM analytics_benchmarks WHERE id=$1",
            [id],
          );
          assert.equal(
            Array.isArray(published.rows[0]!.followup_payload),
            true,
          );
          const replayed = await replayBenchmark(
            published.rows[0]!.payload,
            published.rows[0]!.source_payload,
          );
          assert.deepEqual(replayed, published.rows[0]!.payload);
          assert.equal(replayed.ranges[1]?.cohorts.top10k.avg_total_points, 24);
          assert.equal(replayed.ranges[1]?.cohorts.top10k.sample_size, 300);
          await withBenchmarks(await loadBenchmarks(1, 3), async () => {
            assert.equal(
              (await readComparison(2, 3)).top10k.avg_total_points,
              24,
            );
          });
          await buildBenchmark("2026-27", 3);
          await withBenchmarks(await loadBenchmarks(1, 3), async () => {
            assert.equal(
              (await readComparison(2, 3)).top10k.avg_total_points,
              24,
            );
          });
        },
      );
      await t.test(
        "rescoring a saved matchday roster updates the API and a full publication takes precedence",
        async () => {
          const { refreshMatchday } = await import("./matchday.js");
          const { fetchHistoryPointsByRound } = await import(
            "../managers/transferImpactCalc.js"
          );
          const full = (await loadBenchmarks(3, 3)).snapshots.get(3)!;
          await admin.query(
            `
            DELETE FROM analytics_publications WHERE gw=3;
            DELETE FROM analytics_jobs;
            UPDATE events SET data_checked=false,finished=false,is_current=true WHERE id=3`,
          );
          await refreshMatchday(() => false);
          const initial = await loadBenchmarks(2, 3);
          const start = initial.snapshots.get(3)!;
          assert.deepEqual(start.sampleCounts, [64, 64, 128]);
          assert.ok(start.matchday);
          const reads = matchdaySquadReads;
          const transferReads = matchdayTransferReads;
          assert.equal(transferReads, 256);
          const first = await fetch(base + "/77/analysis?start=2&end=3");
          assert.equal(first.status, 202);
          await first.json();
          const profileJob = await claimJob(false, "profile");
          assert.ok(profileJob);
          await prepareManagerProfile(profileJob);
          await finishJob(profileJob);
          const personal = await fetch(base + "/77/analysis?start=2&end=3");
          assert.equal(personal.status, 200);
          await personal.json();
          const detailJob = await claimJob(false, "manager");
          assert.ok(detailJob);
          await prepareManager(detailJob);
          await finishJob(detailJob);
          const response = await fetch(base + "/77/analysis?start=2&end=3");
          const result = await response.json();
          assert.equal(response.status, 200);
          assert.equal(result.sections.teamImpact.status, "ready");
          assert.ok(
            result.sections.teamImpact.data.totals.rank_per_point !== null,
          );
          assert.equal(
            Math.round(result.sections.comparison.data.total_points.average),
            24,
          );

          liveExtra = 5;
          await refreshMatchday(() => false);
          const scored = await loadBenchmarks(2, 3);
          assert.notEqual(scored.revision, initial.revision);
          assert.equal(matchdaySquadReads, reads);
          assert.equal(matchdayTransferReads, transferReads);
          const average =
            scored.snapshots.get(3)?.ranges[1]?.cohorts.average
              .avg_total_points;
          assert.ok(average && Math.round(average) === 29);
          await withBenchmarks(scored, async () => {
            assert.equal(
              (await fetchHistoryPointsByRound([2], 2, 3)).get("2:3"),
              6,
            );
          });
          const stale = await fetch(base + "/77/analysis?start=2&end=3");
          assert.equal(stale.status, 200);
          assert.equal((await stale.json()).stale, true);
          const refreshJob = await claimJob(false, "manager");
          assert.ok(refreshJob);
          await prepareManager(refreshJob);
          await finishJob(refreshJob);
          const refreshed = await fetch(base + "/77/analysis?start=2&end=3");
          assert.equal(refreshed.status, 200);
          const changed = await refreshed.json();
          for (const side of ["average", "top100k_average", "top10k_average"]) {
            assert.equal(
              Math.round(changed.sections.comparison.data.total_points[side]),
              29,
            );
            assert.equal(
              Math.round(
                changed.sections.comparison.data.avg_pts_per_transfer[side],
              ),
              5,
            );
          }
          assert.equal(
            Math.round(changed.sections.comparison.data.total_points.average),
            29,
          );
          const scorer = changed.sections.teamImpact.data.players.find(
            (player: { player_id: number }) => player.player_id === 2,
          );
          assert.equal(scorer?.raw_points, 7);
          await refreshMatchday(() => false);
          assert.equal((await loadBenchmarks(2, 3)).revision, scored.revision);
          assert.equal(matchdaySquadReads, reads);

          const { hydrateEoDraw, publishEoTrial } = await import(
            "./eoCollector.js"
          );
          const { readTeamExposure } = await import("./readers.js");
          const { randomUUID } = await import("node:crypto");
          const members = Array.from({ length: 64 }, (_, i) => ({
            entry: 2_000_000 + i,
            rank: 120001 + i,
            page: 2401 + Math.floor(i / 4),
            source: 4,
            inclusion: 0.01,
            holdout: i >= 52,
          }));
          const draw = {
            version: 1,
            population: 1_000_000,
            pages: [...new Set(members.map((m) => m.page))],
            members,
          };
          await admin.query(
            "UPDATE events SET deadline_time_epoch = extract(epoch from now())::int - 600 WHERE id=3",
          );
          const testEvent = {
            id: 3,
            data_checked: false,
            ranked_count: 1_000_000,
            deadline_time_epoch: Math.floor(Date.now() / 1000) - 599,
          };
          await admin.query(
            `INSERT INTO analytics_eo_rosters(season,gw,deadline,frozen_at,draw,revision)
            VALUES ('2026-27',3,now()-interval '10 minutes',now()-interval '20 minutes',$1,$2)`,
            [JSON.stringify(draw), randomUUID()],
          );
          const beforeTrial = (await loadBenchmarks(2, 3)).revision;
          await hydrateEoDraw("2026-27", testEvent, () => false);
          const hydrated = matchdaySquadReads;
          assert.equal(hydrated - reads, 64);
          await hydrateEoDraw("2026-27", testEvent, () => false);
          assert.equal(matchdaySquadReads, hydrated);
          await publishEoTrial("2026-27", 3);
          assert.equal((await loadBenchmarks(2, 3)).revision, beforeTrial);
          const mode = process.env["EO_SAMPLING_MODE"];
          try {
            process.env["EO_SAMPLING_MODE"] = "serve";
            const trial = await loadBenchmarks(2, 3);
            assert.notEqual(trial.revision, beforeTrial);
            const comparison = await withBenchmarks(trial, () =>
              readTeamExposure(new Map([[3, 4]]), 2, 3),
            );
            assert.equal(comparison.get(3)?.reference.method, "direct");
            assert.equal(comparison.get(3)?.player(1)?.eo, 2);
            const outdated = await fetch(base + "/77/analysis?start=2&end=3");
            assert.equal((await outdated.json()).stale, true);
            const newJob = await claimJob(false, "manager");
            assert.ok(newJob);
            await prepareManager(newJob);
            await finishJob(newJob);
            const current = await fetch(base + "/77/analysis?start=2&end=3");
            assert.equal((await current.json()).stale, false);
          } finally {
            if (mode === undefined) delete process.env["EO_SAMPLING_MODE"];
            else process.env["EO_SAMPLING_MODE"] = mode;
          }

          await admin.query(
            "UPDATE overall_rank_curve_snapshots SET captured_at=captured_at+interval '1 second' WHERE gw=3",
          );
          assert.notEqual((await loadBenchmarks(2, 3)).revision, beforeTrial);
          const curveUpdate = await fetch(base + "/77/analysis?start=2&end=3");
          assert.equal((await curveUpdate.json()).stale, true);
          const curveJob = await claimJob(false, "manager");
          assert.ok(curveJob);
          await prepareManager(curveJob);
          await finishJob(curveJob);
          const newCurve = await fetch(base + "/77/analysis?start=2&end=3");
          assert.equal((await newCurve.json()).stale, false);

          checkedTrialPicks = true;
          await admin.query("UPDATE events SET data_checked=true WHERE id=3");
          await admin.query(
            `UPDATE analytics_matchday_benchmarks SET id=$1,data_checked=true,
            payload=jsonb_set(payload,'{matchday,checked}','true') WHERE season='2026-27' AND gw=3`,
            [randomUUID()],
          );
          await hydrateEoDraw(
            "2026-27",
            { ...testEvent, data_checked: true },
            () => false,
          );
          assert.equal(matchdaySquadReads, hydrated + 64);
          await publishEoTrial("2026-27", 3);
          const checked = await admin.query<{
            stage: string;
            coverage: number;
          }>(`
            SELECT stage,jsonb_array_length(exposures) AS coverage
            FROM analytics_eo_snapshots WHERE season='2026-27' AND gw=3 ORDER BY stage`);
          assert.deepEqual(checked.rows, [
            { stage: "checked", coverage: 15 },
            { stage: "first", coverage: 15 },
            { stage: "live", coverage: 15 },
          ]);
          full.ranges[1]!.cohorts.top10k.avg_total_points = null;
          await publishBenchmark(full);
          assert.equal(
            (await loadBenchmarks(2, 3)).snapshots.get(3)?.matchday,
            undefined,
          );
          const fromFinal = await readComparison(2, 3);
          assert.equal(Math.round(fromFinal.top10k.avg_total_points ?? -1), 29);
        },
      );
      await t.test(
        "freezes a checked prior standings page before the deadline",
        async () => {
          const { freezeEoDraw } = await import("./eoCollector.js");
          await admin.query(
            "UPDATE events SET data_checked=true,ranked_count=50 WHERE id=3",
          );
          const priorDeadline = Math.floor(Date.now() / 1000) - 600;
          const window = [priorDeadline, priorDeadline + 3600].join(":");
          await admin.query(
            `INSERT INTO app_metadata(key,value) VALUES ('analytics_next_deadline',$1)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
            [window],
          );
          const event = {
            id: 3,
            data_checked: true,
            ranked_count: 50,
            deadline_time_epoch: priorDeadline,
          };
          await freezeEoDraw("2026-27", event, () => false);
          const first = await admin.query<{
            revision: string;
            draw: { members: unknown[] };
          }>("SELECT revision,draw FROM analytics_eo_rosters WHERE gw=4");
          assert.equal(first.rows.length, 1);
          assert.equal(first.rows[0]!.draw.members.length, 4);
          await freezeEoDraw("2026-27", event, () => false);
          assert.deepEqual(
            (
              await admin.query(
                "SELECT revision,draw FROM analytics_eo_rosters WHERE gw=4",
              )
            ).rows,
            first.rows,
          );
        },
      );
      await t.test(
        "manager reset retires jobs and cached results while retaining replay archives",
        async () => {
          const { resetManagerAnalytics } = await import(
            "../database/resetManagerAnalytics.js"
          );
          const before = (
            await admin.query<{ n: number }>(
              "SELECT count(*)::int n FROM analytics_benchmarks",
            )
          ).rows[0]!.n;
          assert.ok(before > 0);
          await resetManagerAnalytics();
          for (const table of [
            "analytics_jobs",
            "analytics_manager_results",
            "analytics_manager_profiles",
            "analytics_manager_sources",
            "analytics_publications",
            "analytics_matchday_benchmarks",
            "analytics_eo_rosters",
            "analytics_eo_snapshots",
            "analytics_comparison_snapshots",
            "manager_summary",
          ])
            assert.equal(
              (
                await admin.query<{ n: number }>(
                  `SELECT count(*)::int n FROM ${table}`,
                )
              ).rows[0]!.n,
              0,
              table,
            );
          assert.equal(
            (
              await admin.query<{ n: number }>(
                "SELECT count(*)::int n FROM analytics_benchmarks",
              )
            ).rows[0]!.n,
            before,
          );
        },
      );
    } finally {
      await closeReadDatabase();
      await prisma.$disconnect();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => fpl.close(() => resolve()));
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    }
  },
);
