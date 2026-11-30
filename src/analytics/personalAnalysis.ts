import { z } from "zod";
import { personalRangeRank } from "../managers/getRangeRank.js";
import {
  ManagerSummarySchema,
  ManagerTrajectorySchema,
  type ReadyAnalysis,
} from "./contracts.generated.js";

export const managerProfileSchema = z.object({
  summary: ManagerSummarySchema,
  trajectory: ManagerTrajectorySchema,
});
export type ManagerProfile = z.infer<typeof managerProfileSchema>;

export const personalAnalysis = (
  profile: ManagerProfile,
  range: {
    season: string;
    start: number;
    end: number;
    population: number | null;
    revision: string;
  },
  generatedAt: string,
  pendingMessage: string,
): ReadyAnalysis => {
  const pending = { status: "pending", message: pendingMessage } as const;
  return {
    state: "ready",
    season: range.season,
    entryId: profile.summary.entry_id,
    startGw: range.start,
    endGw: range.end,
    revision: range.revision,
    generatedAt,
    stale: false,
    sectionGeneratedAt: {
      summary: generatedAt,
      trajectory: generatedAt,
      rangeRank: generatedAt,
    },
    sectionErrors: {},
    sections: {
      summary: { status: "ready", data: profile.summary },
      trajectory: { status: "ready", data: profile.trajectory },
      rangeRank: {
        status: "ready",
        data: personalRangeRank(
          profile.summary,
          profile.trajectory,
          range.start,
          range.end,
          range.population,
        ),
      },
      comparison: pending,
      teamImpact: pending,
      transfers: pending,
      captainImpact: pending,
    },
  };
};
