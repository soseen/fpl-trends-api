import "dotenv/config";
import { z } from "zod";
import { prisma } from "../database/client.js";
import { RANK_BAND_MAXES } from "../managers/rankBands.js";
import { teamImpactExposure } from "../managers/teamImpactExposure.js";
import {
  CALCULATION_VERSION,
  exposureSchema,
  matchdayPlayerSchema,
  type Exposure,
} from "./model.js";
import { seasonState } from "./store.js";

const rates = z.array(exposureSchema);
const replaySchema = z.object({
  version: z.literal(1),
  population: z.number().positive(),
  players: z.array(matchdayPlayerSchema),
  baseline: rates,
  training: z.object({ exposures: rates }),
  holdout: z.object({ exposures: rates }),
});

const percentile = (sorted: number[], q: number) =>
  sorted.length ? sorted[Math.ceil(q * sorted.length) - 1] : null;
const average = (values: number[]) =>
  values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null;
type ErrorRow = { eo: number; excess: number; haul: boolean };
const summarize = (rows: ErrorRow[]) => {
  const gaps = rows.map((r) => Math.abs(r.eo)).sort((a, b) => a - b);
  return {
    evaluated: rows.length,
    mae_pp: average(gaps),
    p95_pp: percentile(gaps, 0.95),
    excess_mae: average(rows.map((r) => r.excess)),
    haul_bias_pp: average(rows.filter((r) => r.haul).map((r) => r.eo)),
  };
};

const compare = (
  gw: number,
  replay: z.infer<typeof replaySchema>,
  baseline: Exposure[],
  candidate: Exposure[],
  reference: Exposure[],
  directBands?: ReadonlySet<number>,
) => {
  const players = replay.players.filter(
    (p) => p.selected / replay.population >= 0.05,
  );
  return RANK_BAND_MAXES.map(({ band }) => {
    if (!reference.some((r) => r.band === band))
      return { band, reference_available: false };
    const measured = new Map(
      reference.filter((r) => r.band === band).map((r) => [r.element, r.eo]),
    );
    const previous = teamImpactExposure(gw, band, {
      exposures: baseline,
      finalized: false,
    });
    const trial = teamImpactExposure(gw, band, {
      exposures: candidate,
      finalized: false,
    });
    const direct = new Map(
      candidate.filter((r) => r.band === band).map((r) => [r.element, r.eo]),
    );
    const candidateEo = (id: number) =>
      directBands
        ? directBands.has(band)
          ? (direct.get(id) ?? 0)
          : undefined
        : trial.player(id)?.eo;
    const errors: [ErrorRow[], ErrorRow[]] = [[], []];
    let matched = 0;
    const available = [0, 0];
    for (const player of players) {
      const truth = measured.get(player.element) ?? 0;
      const eo = [
        previous.player(player.element)?.eo,
        candidateEo(player.element),
      ];
      for (const [index, value] of eo.entries())
        if (value !== undefined) available[index]!++;
      const [oldEstimate, newEstimate] = eo;
      if (oldEstimate === undefined || newEstimate === undefined) continue;
      matched++;
      errors[0].push({
        eo: 100 * (oldEstimate - truth),
        excess: Math.abs((oldEstimate - truth) * player.total_points),
        haul: player.total_points >= 10,
      });
      errors[1].push({
        eo: 100 * (newEstimate - truth),
        excess: Math.abs((newEstimate - truth) * player.total_points),
        haul: player.total_points >= 10,
      });
    }
    return {
      band,
      reference_available: true,
      cells: players.length,
      matched,
      baseline: { available: available[0], ...summarize(errors[0]) },
      trial: { available: available[1], ...summarize(errors[1]) },
    };
  });
};

try {
  const { season } = await seasonState();
  const snapshots = await prisma.$queryRaw<
    {
      gw: number;
      stage: string;
      captured_at: Date;
      replay: unknown;
      exposures: unknown;
      final_exposures: unknown;
    }[]
  >`
    SELECT t.gw,t.stage,t.captured_at,t.replay,t.exposures,b.payload->'exposures' AS final_exposures
    FROM analytics_eo_snapshots t
    LEFT JOIN analytics_publications p ON p.season=t.season AND p.gw=t.gw AND p.finalized
    LEFT JOIN analytics_benchmarks b ON b.id=p.benchmark_id AND b.calculation_version=${CALCULATION_VERSION}
    WHERE t.season=${season} ORDER BY t.gw,t.captured_at`;
  const report = snapshots.map((snapshot) => {
    const replay = replaySchema.parse(snapshot.replay);
    // Train and holdout are disjoint by sampled page. Compare the selected
    // cohort EO directly in eligible bands instead of claiming training
    // estimates from 13 pages met the full 16-page support criteria.
    const trainingBands = new Set(
      replay.training.exposures
        .filter((r) => r.effectiveSampleSize >= 25)
        .map((r) => r.band),
    );
    const withSampledBands = (sample: Exposure[]) => {
      const bands = new Set(sample.map((r) => r.band));
      return [...replay.baseline.filter((r) => !bands.has(r.band)), ...sample];
    };
    return {
      gw: snapshot.gw,
      stage: snapshot.stage,
      captured_at: snapshot.captured_at,
      // Compare only supported trial bands against complete held-out pages.
      held_out_pages: compare(
        snapshot.gw,
        replay,
        replay.baseline,
        replay.training.exposures,
        replay.holdout.exposures,
        trainingBands,
      ).map((row) => ({
        ...row,
        trial_band_supported: trainingBands.has(row.band),
      })),
      finalized_reference:
        snapshot.stage === "checked" && snapshot.final_exposures
          ? compare(
              snapshot.gw,
              replay,
              replay.baseline,
              withSampledBands(rates.parse(snapshot.exposures)),
              rates.parse(snapshot.final_exposures),
            )
          : null,
    };
  });
  process.stdout.write(
    JSON.stringify({ season, snapshots: report }, null, 2) + "\n",
  );
} finally {
  await prisma.$disconnect();
}
