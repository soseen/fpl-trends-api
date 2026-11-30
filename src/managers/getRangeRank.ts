import type { ManagerSummaryResponse } from "./getManagerSummary.js";
import type { ManagerTrajectoryResponse } from "./getManagerTrajectory.js";
import {
  estimateRangeRankFromBuckets,
  managerSampleFreshnessForEndGw,
  pickStratum,
  type ManagerSampleStatus,
} from "./rangeStats.js";

export type RangeRankResponse = {
  entry_id: number;
  overall_rank: number | null;
  total_points: number | null;
  range_rank: number | null;
  range_rank_official: number | null;
  ranked_count_at_end: number | null;
  range_total: number | null;
  points_through_gw?: number | null;
  overall_rank_before: number | null;
  overall_rank_after: number | null;
  start_gw: number;
  end_gw: number;
  stratum_used: 1 | 2 | 3 | null;
  confidence: "exact" | "estimated" | "approximate";
  sample_size: number;
  sample_status: ManagerSampleStatus;
  sample_finalized: boolean;
};

export const personalRangeRank = (
  summary: ManagerSummaryResponse,
  trajectory: ManagerTrajectoryResponse,
  startGw: number,
  endGw: number,
  rankedCountAtEnd: number | null,
): RangeRankResponse => {
  const events = new Map(trajectory.gws.map((event) => [event.gw, event]));
  const firstGw = Math.min(...events.keys(), endGw + 1);
  let throughGw: number | null = null;
  let points = 0;
  // A late entrant starts with their first recorded GW. Stop at an internal
  // gap so a partial score cannot be ranked against the full selected range.
  for (let gw = Math.max(startGw, firstGw); gw <= endGw; gw++) {
    const event = events.get(gw);
    if (!event) break;
    points += event.points;
    throughGw = gw;
  }
  const overallRankAfter = events.get(endGw)?.overall_rank ?? null;
  const officialRangeRank =
    startGw === 1
      ? overallRankAfter
      : startGw === endGw
        ? (events.get(endGw)?.gw_rank ?? null)
        : null;
  return {
    entry_id: summary.entry_id,
    overall_rank: summary.overall_rank,
    total_points: summary.total_points,
    range_rank: officialRangeRank,
    range_rank_official: officialRangeRank,
    ranked_count_at_end: rankedCountAtEnd,
    range_total: throughGw === null ? null : points,
    points_through_gw: throughGw,
    overall_rank_before: events.get(startGw - 1)?.overall_rank ?? null,
    overall_rank_after: overallRankAfter,
    start_gw: startGw,
    end_gw: endGw,
    stratum_used: pickStratum(overallRankAfter, rankedCountAtEnd ?? 15_000_000),
    confidence: officialRangeRank === null ? "approximate" : "exact",
    sample_size: 0,
    sample_status: "unavailable",
    sample_finalized: false,
  };
};

export const getRangeRank = async (
  personal: RangeRankResponse,
): Promise<RangeRankResponse> => {
  if (
    personal.range_total === null ||
    personal.points_through_gw !== personal.end_gw ||
    personal.overall_rank_after === null
  )
    return personal;

  const [estimate, freshness] = await Promise.all([
    estimateRangeRankFromBuckets(
      personal.start_gw,
      personal.end_gw,
      personal.range_total,
    ),
    managerSampleFreshnessForEndGw(personal.end_gw),
  ]);
  return {
    ...personal,
    range_rank: personal.range_rank_official ?? estimate.rangeRank,
    confidence:
      personal.range_rank_official !== null
        ? "exact"
        : freshness.finalized
          ? "estimated"
          : "approximate",
    sample_size:
      estimate.rangeRank !== null && personal.stratum_used !== null
        ? estimate.sampleSizeByStratum[personal.stratum_used]
        : 0,
    sample_status:
      estimate.rangeRank !== null ? freshness.status : "unavailable",
    sample_finalized: estimate.rangeRank !== null && freshness.finalized,
  };
};
