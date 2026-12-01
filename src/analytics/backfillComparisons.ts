import "dotenv/config";
import { fileURLToPath } from "node:url";
import { prisma } from "../database/client.js";
import { rankedCountForGw } from "../managers/rangeStats.js";
import { calculateBenchmarkAsync } from "./calculate.js";
import {
  historicalPlayerPoints,
  loadComparisonTransfers,
} from "./comparisonInputs.js";
import { publishComparisonSnapshot } from "./comparisonSnapshots.js";
import {
  populationSizes,
  strata,
  type SampleManager,
  type Stratum,
} from "./model.js";
import { seasonState } from "./store.js";

export const buildHistoricalComparison = async (
  season: string,
  gw: number,
): Promise<boolean> => {
  const population = await rankedCountForGw(gw);
  if (!population || population <= 0) return false;

  // This is a bounded draw from the standings cohort captured in that GW.
  const entries = await prisma.$queryRaw<
    Array<{ entry_id: number; stratum: Stratum; has_chip_history: boolean }>
  >`
    SELECT sampled.entry_id,band.stratum,ms.has_chip_history
    FROM (VALUES(1,96),(2,96),(3,192)) band(stratum,budget)
    CROSS JOIN LATERAL (
      SELECT p.entry_id FROM manager_picks p
      WHERE p.gw=${gw} AND p.sampled_at_gw=${gw} AND p.sample_stratum=band.stratum
      ORDER BY md5(p.entry_id::text || ':' || ${season} || ':' || ${gw}::text)
      LIMIT band.budget
    ) sampled JOIN manager_summary ms USING(entry_id)`;
  const history = await prisma.manager_history.findMany({
    where: {
      entry_id: { in: entries.map((entry) => entry.entry_id) },
      gw: { lte: gw },
    },
    orderBy: { gw: "asc" },
  });
  const roster = new Map<number, SampleManager>(
    entries.map((entry) => [
      entry.entry_id,
      {
        entry: entry.entry_id,
        stratum: entry.stratum,
        facts: [],
        picks: [],
        transfers: [],
        chipsComplete: entry.has_chip_history,
        transfersComplete: false,
      },
    ]),
  );
  for (const row of history)
    roster.get(row.entry_id)?.facts.push({
      gw: row.gw,
      points: row.points,
      rank: row.overall_rank,
      transfers: row.event_transfers,
      hits: row.event_transfers_cost,
      bench: row.points_on_bench,
      chip: row.active_chip,
      captain: null,
    });
  const eligible = [...roster.values()].filter(
    (manager) => manager.facts.at(-1)?.gw === gw,
  );
  const sizes = populationSizes(population);
  if (
    strata.some(
      (band) =>
        eligible.filter((manager) => manager.stratum === band).length <
        Math.min(24, sizes[band]),
    )
  ) {
    console.warn(
      JSON.stringify({
        event: "analytics_comparison_history_insufficient",
        gw,
      }),
    );
    return false;
  }
  const deadline = Date.now() + 90_000;
  const [managers, points] = await Promise.all([
    loadComparisonTransfers(season, gw, eligible, () => Date.now() >= deadline),
    historicalPlayerPoints(gw),
  ]);
  const projection = await calculateBenchmarkAsync({
    season,
    gw,
    population,
    managers,
    points,
    generatedAt: new Date().toISOString(),
    sourceRevision: "historical-comparison",
    finalized: false,
    comparisonAtEnd: true,
    minimumCohort: 24,
    minimumTransferCohort: 12,
  });
  await publishComparisonSnapshot(projection, true);
  console.info(
    JSON.stringify({
      event: "analytics_historical_comparison_published",
      gw,
      counts: projection.sampleCounts,
    }),
  );
  return true;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { season } = await seasonState({ allowBulkRefresh: true });
    const weeks = await prisma.events.findMany({
      where: { data_checked: true },
      orderBy: { id: "desc" },
      select: { id: true },
    });
    const existing = new Set(
      (
        await prisma.analytics_comparison_snapshots.findMany({
          where: { season, finalized: true },
          select: { gw: true },
        })
      ).map((row) => row.gw),
    );
    for (const week of weeks)
      if (!existing.has(week.id))
        await buildHistoricalComparison(season, week.id);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}
