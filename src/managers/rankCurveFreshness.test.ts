import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { prisma } from "../database/client.js";
import { overallRankMovementCurve } from "./rangeStats.js";

const replaceMethod = (
  t: TestContext,
  target: object,
  name: string,
  replacement: (...args: never[]) => unknown,
): void => {
  const original: unknown = Reflect.get(target, name);
  Reflect.set(target, name, replacement);
  t.after(() => {
    Reflect.set(target, name, original);
  });
};

void it("rejects a top-100k-only live snapshot without scanning the manager population", async (t) => {
  replaceMethod(t, prisma.events, "findUnique", () => ({
    finished: false,
    is_current: true,
  }));
  replaceMethod(t, prisma.overall_rank_curve_snapshots, "findUnique", () => ({
    max_rank: 99474,
    captured_at: new Date(),
    is_final: false,
    points: [
      { score: 294, rank: 99474 },
      { score: 385, rank: 1 },
    ],
  }));
  replaceMethod(t, prisma.manager_summary, "aggregate", () => ({
    _max: { last_updated: new Date() },
  }));
  replaceMethod(t, prisma, "$queryRawUnsafe", (query: string) =>
    query.includes("AS population")
      ? [{ population: 10408519 }]
      : Array.from({ length: 5 }, (_, i) => ({
          score: 240 + i,
          rank: 3000000 - i * 100000,
          sample_size: 100,
        })),
  );

  replaceMethod(t, prisma, "$queryRaw", () => []);
  const curve = await overallRankMovementCurve(4);
  assert.equal(curve.source, null);
  assert.equal(curve.status, "unavailable");
  assert.equal(curve.estimator, null);
});

void it("reports unavailable when neither a complete curve nor a recent sample exists", async (t) => {
  replaceMethod(t, prisma.events, "findUnique", () => ({
    finished: false,
    is_current: true,
  }));
  replaceMethod(t, prisma.overall_rank_curve_snapshots, "findUnique", () => ({
    max_rank: 99474,
  }));
  replaceMethod(t, prisma.manager_summary, "aggregate", () => ({
    _max: { last_updated: null },
  }));
  replaceMethod(t, prisma, "$queryRawUnsafe", (query: string) =>
    query.includes("AS population") ? [{ population: 10408519 }] : [],
  );
  // The benchmark fallback must also be empty on a populated local database.
  replaceMethod(t, prisma, "$queryRaw", () => []);

  const curve = await overallRankMovementCurve(4);
  assert.equal(curve.estimator, null);
  assert.equal(curve.status, "unavailable");
});

void it("prefers adequately covered standings at normal refresh intervals", async (t) => {
  replaceMethod(t, prisma.events, "findUnique", () => ({ finished: false }));
  replaceMethod(t, prisma, "$queryRawUnsafe", () => [
    { population: 11_350_000 },
  ]);
  const { withBenchmarks } = await import("../analytics/store.js");
  const baseline = [
    { score: 949, rank: 178253 },
    { score: 954, rank: 144321 },
    { score: 958, rank: 119921 },
    { score: 959, rank: 114508 },
    { score: 960, rank: 109470 },
    { score: 964, rank: 91566 },
    { score: 969, rank: 71747 },
  ];
  const standings = {
    gw: 15,
    snapshot: {
      captured_at: new Date(Date.now() - 14 * 60_000),
      is_final: false,
      max_rank: 11_350_000,
      points: baseline,
    },
  };
  const curve = await withBenchmarks(
    {
      season: "2026-27",
      bulkRevision: "1",
      revision: "test",
      snapshots: new Map(),
      standings,
    },
    () => overallRankMovementCurve(15),
  );
  assert.equal(curve.source, "standings_snapshot");
  assert.equal(curve.status, "live");
  assert.ok(curve.estimator);
  assert.deepEqual(
    [1, 5, 10].map((delta) => curve.estimator!.impactForExcess(959, delta)),
    [5413, 29813, 63745],
  );
  assert.deepEqual(
    [-1, -5, -10].map((delta) => curve.estimator!.impactForExcess(959, delta)),
    [-5038, -22942, -42761],
  );
});
