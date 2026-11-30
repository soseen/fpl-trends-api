import { getManagerSummary } from "../managers/getManagerSummary.js";
import { getManagerTrajectory } from "../managers/getManagerTrajectory.js";
import { getRangeRank } from "../managers/getRangeRank.js";
import { getManagerComparison } from "../managers/getManagerComparison.js";
import { getTeamImpact } from "../managers/getTeamImpact.js";
import { getManagerTransfers } from "../managers/getManagerTransfers.js";
import { getCaptainImpact } from "../managers/getCaptainImpact.js";
import { rankedCountForGw } from "../managers/rangeStats.js";
import { prisma } from "../database/client.js";
import {
  assertJobLease,
  loadBenchmarks,
  withBenchmarks,
  seasonState,
  type Job,
} from "./store.js";
import { errorInfo, AnalyticsError } from "./errors.js";
import {
  ReadyAnalysisSchema,
  ManagerRangeRankSchema,
  ManagerComparisonSchema,
  TeamImpactSchema,
  ManagerTransfersSchema,
  CaptainImpactSchema,
  type ReadyAnalysis,
} from "./contracts.generated.js";
import {
  managerProfileSchema,
  personalAnalysis,
  type ManagerProfile,
} from "./personalAnalysis.js";

const section = async <T>(
  loader: () => Promise<T>,
  validate: (value: T) => T,
) => {
  try {
    return { status: "ready" as const, data: validate(await loader()) };
  } catch (error) {
    const info = errorInfo(error);
    console.error(
      JSON.stringify({
        event: "analytics_section_failed",
        ...info,
        cause: error instanceof Error ? error.message : String(error),
      }),
    );
    return { status: "error" as const, error: info };
  }
};

const completePicks = <T extends { notes: { incomplete_picks: boolean } }>(
  value: T,
): T => {
  if (value.notes.incomplete_picks)
    throw new AnalyticsError(
      "incomplete_picks",
      "Some gameweek squads could not be loaded. Saved results remain available.",
    );
  return value;
};

const fetchProfile = async (entry: number): Promise<ManagerProfile> => {
  const [summary, trajectory] = await Promise.all([
    getManagerSummary(entry),
    getManagerTrajectory(entry),
  ]);
  if (summary.entry_id !== entry)
    throw new AnalyticsError(
      "identity_mismatch",
      "FPL returned a different manager.",
      false,
    );
  return managerProfileSchema.parse({ summary, trajectory });
};

const managerEntry = (job: Job): number => {
  if (job.entry_id === null)
    throw new AnalyticsError(
      "invalid_job",
      "Manager job has no entry ID.",
      false,
    );
  return job.entry_id;
};

export const prepareManagerProfile = async (job: Job): Promise<void> => {
  const entry = managerEntry(job);
  const state = await seasonState({ allowBulkRefresh: true });
  if (state.season !== job.season)
    throw new AnalyticsError("season_changed", "The season changed.", false);

  const profile = await withBenchmarks(
    { ...state, revision: "", snapshots: new Map() },
    () => fetchProfile(entry),
  );
  await prisma.$transaction(async (tx) => {
    await assertJobLease(tx, job);
    await tx.$executeRaw`INSERT INTO analytics_manager_profiles(season,entry_id,payload)
      VALUES (${job.season},${entry},${JSON.stringify(profile)}::jsonb)
      ON CONFLICT(season,entry_id) DO UPDATE SET payload=excluded.payload,generated_at=now()`;
  });
};

const saveResult = async (
  job: Job,
  result: ReadyAnalysis,
  expiresInSeconds: number,
  checkpoint = false,
): Promise<void> => {
  const payload = JSON.stringify(ReadyAnalysisSchema.parse(result));
  await prisma.$transaction(async (tx) => {
    await assertJobLease(tx, job);
    await tx.$executeRaw`INSERT INTO analytics_manager_results(season,entry_id,start_gw,end_gw,revision,payload,expires_at)
      VALUES (${result.season},${result.entryId},${result.startGw},${result.endGw},${result.revision},${payload}::jsonb,now()+${expiresInSeconds}*interval '1 second')
      ON CONFLICT(season,entry_id,start_gw,end_gw) DO UPDATE SET revision=excluded.revision,
        payload=excluded.payload,created_at=now(),expires_at=excluded.expires_at
      WHERE NOT ${checkpoint}`;
  });
};

export const prepareManager = async (job: Job): Promise<void> => {
  const entry = managerEntry(job);
  const start = job.start_gw,
    end = job.end_gw;
  const context = await loadBenchmarks(start, end);
  if (context.season !== job.season)
    throw new AnalyticsError("season_changed", "The season changed.", false);
  const endBenchmark = context.snapshots.get(end);
  if (!endBenchmark) return;
  const hasEveryWeek = context.snapshots.size === end - start + 1;
  const result = await withBenchmarks(context, async () => {
    const [profile, population, previous] = await Promise.all([
      fetchProfile(entry),
      rankedCountForGw(end),
      prisma.analytics_manager_results.findUnique({
        where: {
          season_entry_id_start_gw_end_gw: {
            season: job.season,
            entry_id: entry,
            start_gw: start,
            end_gw: end,
          },
        },
        select: { payload: true },
      }),
    ]);
    const prior = ReadyAnalysisSchema.safeParse(previous?.payload);
    const generatedAt = new Date().toISOString();
    const analysis = personalAnalysis(
      profile,
      {
        season: job.season,
        start,
        end,
        population,
        revision: context.revision,
      },
      generatedAt,
      hasEveryWeek
        ? "Preparing detailed analysis."
        : "Waiting for gameweek benchmarks.",
    );

    if (analysis.sections.rangeRank.status === "ready") {
      const personal = analysis.sections.rangeRank.data;
      const rank = await section(
        () => getRangeRank(personal),
        (value) => ManagerRangeRankSchema.parse(value),
      );
      if (rank.status === "ready") analysis.sections.rangeRank = rank;
      else analysis.sectionErrors["rangeRank"] = rank.error;
    }

    // A cold request can display its sampled rank while squad/transfer inputs
    // are still loading. Preserve a previous full bundle during refresh.
    if (!prior.success && hasEveryWeek) {
      await saveResult(job, { ...analysis, retryAfter: 2 }, 20, true);
    }

    const comparison = section(
      () => getManagerComparison(entry, start, end),
      (value) => ManagerComparisonSchema.parse(value),
    );
    const [teamImpact, transfers, captainImpact] = await Promise.all([
      section(
        async () => completePicks(await getTeamImpact(entry, start, end)),
        (value) => TeamImpactSchema.parse(value),
      ),
      section(
        async () => {
          const value = completePicks(
            await getManagerTransfers(entry, start, end),
          );
          if (value.incomplete)
            throw new AnalyticsError(
              "incomplete_transfers",
              "Transfer history could not be refreshed.",
            );
          return value;
        },
        (value) => ManagerTransfersSchema.parse(value),
      ),
      section(
        async () => completePicks(await getCaptainImpact(entry, start, end)),
        (value) => CaptainImpactSchema.parse(value),
      ),
    ]);
    Object.assign(analysis.sections, { teamImpact, transfers, captainImpact });
    if (
      !hasEveryWeek ||
      (!endBenchmark.finalized && !endBenchmark.matchday?.checked)
    )
      analysis.retryAfter = 20;
    else if (endBenchmark.matchday) analysis.retryAfter = 120;
    analysis.sections.comparison = await comparison;

    const checked = await prisma.events.count({
      where: { id: { gte: start, lte: end }, data_checked: true },
    });
    if (
      checked === end - start + 1 &&
      analysis.sections.teamImpact.status === "ready"
    ) {
      const hitCost = profile.trajectory.gws
        .filter((gameweek) => gameweek.gw >= start && gameweek.gw <= end)
        .reduce((sum, gameweek) => sum + gameweek.event_transfers_cost, 0);
      const teamImpact = analysis.sections.teamImpact.data;
      const scored =
        teamImpact.players.reduce(
          (sum, player) => sum + player.points_for_user,
          0,
        ) - hitCost;
      if (scored !== teamImpact.totals.user_range_points)
        analysis.sections.teamImpact = {
          status: "error",
          error: {
            code: "score_reconciliation_failed",
            message:
              "The finalized squad and official points do not reconcile yet.",
            retryable: true,
          },
        };
    }

    for (const key of [
      "comparison",
      "teamImpact",
      "transfers",
      "captainImpact",
    ] as const) {
      const value = analysis.sections[key];
      if (value.status === "ready")
        analysis.sectionGeneratedAt[key] = generatedAt;
      if (value.status === "error") analysis.sectionErrors[key] = value.error;
      if (value.status !== "ready" && prior.success) {
        const saved = prior.data.sections[key];
        if (saved.status === "ready") {
          Object.assign(analysis.sections, { [key]: saved });
          analysis.sectionGeneratedAt[key] =
            prior.data.sectionGeneratedAt[key] ?? prior.data.generatedAt;
        }
      }
    }
    return analysis;
  });
  const state = await seasonState();
  if (
    state.season !== job.season ||
    state.bulkRevision !== context.bulkRevision
  )
    throw new AnalyticsError(
      "bulk_refresh_in_progress",
      "Player data changed while analysis was preparing; it will be retried.",
    );
  await saveResult(
    job,
    result,
    Object.keys(result.sectionErrors).length > 0
      ? 30
      : endBenchmark.finalized || endBenchmark.matchday?.checked
        ? 300
        : 60,
  );
};
