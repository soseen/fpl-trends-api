import type { Benchmark, Exposure } from "../analytics/model.js";
import { RANK_BAND_MAXES, type RankBand } from "./rankBands.js";

export type ExposureReference = {
  gw: number;
  method: "direct" | "pooled" | "overall" | "unavailable";
  min_rank: number | null;
  max_rank: number | null;
  publication: "live" | "checked" | "final" | "missing";
};

type Rates = Pick<Exposure, "eo" | "ownership">;
type Comparison = {
  reference: ExposureReference;
  player: (id: number) => Rates | null;
};

const DIRECT_SIZE = 50;
const ZERO: Rates = { ownership: 0, eo: 0 };

// The source weights have already been applied within each band. Decide
// how much to borrow once per GW, independently of player selection or score.
// See docs/my-trends-eo-plan.md for the backtest and parameter choices.
const chooseBands = (
  sizes: ReadonlyMap<number, number>,
  target: RankBand | null,
): { method: ExposureReference["method"]; weights: Map<number, number> } => {
  if (target !== null) {
    const n = sizes.get(target) ?? 0;
    if (n >= DIRECT_SIZE)
      return { method: "direct", weights: new Map([[target, 1]]) };

    const weights = new Map<number, number>();
    let nearest = Infinity,
      support = 0,
      total = 0;
    for (const [band, size] of sizes) {
      const distance = Math.abs(band - target);
      if (band === 0 || distance > 3) continue;
      nearest = Math.min(nearest, distance);
      // A narrow window checks for actual nearby observations. A wider
      // window limits the influence of a single heavily sampled neighbor.
      support += size * Math.exp(-0.5 * distance ** 2);
      const weight = Math.sqrt(size) * Math.exp(-0.5 * (distance / 1.5) ** 2);
      weights.set(band, weight);
      total += weight;
    }
    if (weights.size >= 2 && nearest <= 1 && support >= 10) {
      const direct = Math.max(0, (n - 25) / (DIRECT_SIZE - 25));
      for (const [band, weight] of weights)
        weights.set(
          band,
          ((1 - direct) * weight) / total + (band === target ? direct : 0),
        );
      return { method: "pooled", weights };
    }
  }
  return (sizes.get(0) ?? 0) >= DIRECT_SIZE
    ? { method: "overall", weights: new Map([[0, 1]]) }
    : { method: "unavailable", weights: new Map() };
};

export const teamImpactExposure = (
  gw: number,
  target: RankBand | null,
  snapshot: Pick<Benchmark, "exposures" | "finalized" | "matchday"> | undefined,
): Comparison => {
  const rows = snapshot?.exposures ?? [];
  const sizes = new Map<number, number>();
  for (const row of rows) sizes.set(row.band, row.effectiveSampleSize);
  const band = gw === 1 ? null : target;
  const { method, weights } = chooseBands(sizes, band);
  const rates = new Map<number, Rates>();
  // An absent player in an observed band contributes zero. Keep that
  // band's weight in the denominator even when the player has no row.
  for (const row of rows) {
    const weight = weights.get(row.band);
    if (!weight) continue;
    const value = rates.get(row.element) ?? { ownership: 0, eo: 0 };
    value.ownership += weight * row.ownership;
    value.eo += weight * row.eo;
    rates.set(row.element, value);
  }
  return {
    reference: {
      gw,
      method,
      min_rank:
        band === null ? null : (RANK_BAND_MAXES[band - 2]?.maxRank ?? 0) + 1,
      max_rank:
        band === null || band === RANK_BAND_MAXES.length
          ? null
          : RANK_BAND_MAXES[band - 1]!.maxRank,
      publication: !snapshot
        ? "missing"
        : snapshot.finalized
          ? "final"
          : snapshot.matchday?.checked
            ? "checked"
            : "live",
    },
    player: (id) => (method === "unavailable" ? null : (rates.get(id) ?? ZERO)),
  };
};
