import { randomUUID } from "node:crypto";
import { analysisRevision, serveTrialEo } from "./analysisRevision.js";
import {
  Router,
  type Request,
  type Response,
  type NextFunction,
} from "express";
import { z } from "zod";
import { rankedPopulationSql } from "../managers/rankedPopulation.js";
import { readDatabase } from "./readDatabase.js";
import { errorInfo } from "./errors.js";
import {
  ReadyAnalysisSchema,
  type AnalysisResponse,
} from "./contracts.generated.js";
import { CALCULATION_VERSION } from "./model.js";
import { managerProfileSchema, personalAnalysis } from "./personalAnalysis.js";

const rangeSchema = z
  .object({
    entry: z.coerce.number().int().min(1).max(20_000_000),
    start: z.coerce.number().int().min(1).max(38),
    end: z.coerce.number().int().min(1).max(38),
  })
  .refine((r) => r.start <= r.end);

const router = Router();
const serve = async (req: Request, res: Response): Promise<void> => {
  const parsed = rangeSchema.safeParse({
    entry: req.params["id"],
    start: req.query["start"] ?? 1,
    end: req.query["end"],
  });
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid manager ID or gameweek range." });
    return;
  }
  const { entry, start, end } = parsed.data;
  const db = readDatabase();
  const [state] = (
    await db.query<{
      season: string | null;
      bulk_revision: string | null;
      latest_gw: number | null;
      population: number | null;
      provisional: boolean;
      versions: string[];
      eo_ids: string[];
      comparison_id: string | null;
      curve_at: number | null;
      final_curve: boolean | null;
      has_end: boolean;
      payload: unknown;
      revision: string | null;
      fresh: boolean | null;
      profile: unknown;
      profile_at: Date | null;
      profile_fresh: boolean | null;
    }>(
      `WITH current AS (
         SELECT (SELECT value FROM app_metadata WHERE key='current_season') AS season,
                (SELECT value FROM app_metadata WHERE key='bulk_data_refresh_version') AS bulk_revision
       )
       SELECT c.*, (SELECT MAX(id) FROM events) AS latest_gw,
         ${rankedPopulationSql("e")} AS population, v.versions, v.eo_ids, v.has_end, comparison.id AS comparison_id,
         EXISTS(SELECT 1 FROM events WHERE id BETWEEN $2 AND $3 AND NOT data_checked) AS provisional,
         (extract(epoch from rc.captured_at)*1000)::float8 AS curve_at, rc.is_final AS final_curve,
         r.payload, r.revision, r.expires_at>now() AS fresh,
         p.payload AS profile, p.generated_at AS profile_at,
         p.generated_at >= to_timestamp(e.deadline_time_epoch) AND
         p.generated_at>now()-(CASE WHEN e.data_checked THEN interval '5 minutes' ELSE interval '1 minute' END) AS profile_fresh
       FROM current c
       LEFT JOIN events e ON e.id=$3
       LEFT JOIN overall_rank_curve_snapshots rc ON rc.gw=$3
       LEFT JOIN analytics_comparison_snapshots comparison ON comparison.season=c.season AND comparison.gw=$3
       LEFT JOIN analytics_manager_results r ON r.season=c.season AND r.entry_id=$1 AND r.start_gw=$2 AND r.end_gw=$3
       CROSS JOIN LATERAL (
         SELECT ARRAY_AGG(b.id::text ORDER BY b.gw) AS versions,
                ARRAY_AGG(eo.id::text ORDER BY b.gw) FILTER (WHERE eo.id IS NOT NULL) AS eo_ids, COALESCE(MAX(b.gw)=$3,false) AS has_end
         FROM analytics_serving_benchmarks b
         LEFT JOIN analytics_eo_snapshots eo ON $5::bool AND eo.season=b.season AND eo.gw=b.gw AND eo.benchmark_id=b.id AND eo.stage IN ('live','checked') AND jsonb_array_length(eo.exposures)>0
         WHERE b.season=c.season AND b.gw BETWEEN $2 AND $3 AND b.calculation_version=$4
       ) v
       LEFT JOIN analytics_manager_profiles p ON (r.payload IS NULL OR NOT v.has_end) AND p.season=c.season AND p.entry_id=$1`,
      [entry, start, end, CALCULATION_VERSION, serveTrialEo()],
    )
  ).rows;
  if (!state?.season) {
    res.status(503).json({
      state: "failed",
      error: {
        code: "season_unavailable",
        message: "Season data is not available yet.",
        retryable: true,
      },
    } satisfies AnalysisResponse);
    return;
  }
  if (end > (state.latest_gw ?? 0)) {
    res
      .status(400)
      .json({ error: "The selected range includes an unplayed gameweek." });
    return;
  }

  const revision = analysisRevision(
    state.season,
    state.bulk_revision ?? "unknown",
    state.versions ?? [],
    state.comparison_id,
    state.curve_at,
    state.final_curve,
    state.eo_ids ?? [],
  );
  // A stored result can predate the current section contracts. Rebuild
  // incompatible ranges instead of serving stale scores or returning a 500.
  const saved = state.payload
    ? ReadyAnalysisSchema.safeParse(state.payload).data
    : null;
  if (saved) saved.provisional = state.provisional;
  const refresh = req.query["refresh"] === "true";
  res.setHeader("Cache-Control", "no-store");
  if (saved && state.fresh && state.revision === revision && !refresh) {
    res.status(200).json(saved);
    return;
  }

  const profile = state.profile_at
    ? managerProfileSchema.safeParse(state.profile)
    : null;
  const ready =
    saved ??
    (state.profile_at && profile?.success
      ? personalAnalysis(
          profile.data,
          {
            season: state.season,
            start,
            end,
            population: state.population,
            revision,
          },
          state.profile_at.toISOString(),
          state.has_end
            ? "Preparing detailed analysis."
            : "Collecting gameweek benchmarks.",
        )
      : null);
  if (ready) ready.provisional = state.provisional;
  const kind =
    !saved &&
    !(state.payload && state.has_end) &&
    (!ready || !state.profile_fresh || refresh)
      ? "profile"
      : state.has_end
        ? "manager"
        : null;
  if (kind === null) {
    res
      .status(200)
      .json({ ...ready, ...(saved ? { stale: true } : {}), retryAfter: 20 });
    return;
  }

  const key =
    kind === "profile"
      ? `profile:${state.season}:${entry}`
      : `manager:${state.season}:${entry}:${start}:${end}`;
  const readJob = async () =>
    (
      await db.query<{
        status: string;
        error_code: string | null;
        error_message: string | null;
        retry_due: boolean;
        stalled: boolean;
      }>(
        `SELECT status,error_code,error_message,available_at<=now() AS retry_due,
           (status='queued' AND available_at<now()-interval '3 minutes')
           OR (status='running' AND lease_until<now()) AS stalled
         FROM analytics_jobs WHERE key=$1`,
        [key],
      )
    ).rows[0];

  let job;
  try {
    job = await readJob();
    if (
      !job ||
      job.status === "succeeded" ||
      (job.status === "failed" &&
        job.retry_due &&
        (job.error_code !== "manager_not_found" || refresh))
    ) {
      await db.query(
        `INSERT INTO analytics_jobs(id,key,kind,season,entry_id,start_gw,end_gw)
         SELECT $1::uuid,$2::text,$3::text,$4::text,$5::int,$6::int,$7::int
         WHERE NOT EXISTS(SELECT 1 FROM analytics_jobs WHERE status IN ('queued','running') OFFSET 1999 LIMIT 1)
           AND ($3='profile' OR (SELECT COUNT(*) FROM analytics_jobs WHERE season=$4 AND entry_id=$5 AND kind='manager' AND status IN ('queued','running'))<3)
         ON CONFLICT(key) DO UPDATE
           SET status='queued',attempts=0,error_code=null,error_message=null,available_at=now(),updated_at=now()
         WHERE analytics_jobs.status IN ('succeeded','failed') AND analytics_jobs.available_at<=now()`,
        [randomUUID(), key, kind, state.season, entry, start, end],
      );
      job = await readJob();
    }
  } catch (error) {
    if (!ready) throw error;
    const info = errorInfo(error);
    console.error(
      JSON.stringify({ event: "analytics_refresh_enqueue_failed", ...info }),
    );
    res.status(200).json({
      ...ready,
      stale: true,
      retryAfter: 30,
      sectionErrors: { ...ready.sectionErrors, refresh: info },
    } satisfies AnalysisResponse);
    return;
  }

  const stalled = !job || job.stalled;
  const failed = job?.status === "failed";
  if (ready) {
    res.status(200).json({
      ...ready,
      stale: Boolean(saved || kind === "profile"),
      retryAfter: stalled || failed ? 30 : 2,
      sectionErrors:
        stalled || failed
          ? {
              ...ready.sectionErrors,
              refresh: {
                code: job?.error_code ?? "refresh_delayed",
                message:
                  job?.error_message ??
                  "The refresh is delayed. Saved results are still available.",
                retryable: true,
              },
            }
          : ready.sectionErrors,
    } satisfies AnalysisResponse);
    return;
  }
  if (stalled || failed) {
    const invalid = job?.error_code === "manager_not_found";
    res.status(invalid ? 404 : 503).json({
      state: "failed",
      error: {
        code: job?.error_code ?? (job ? "preparation_delayed" : "queue_busy"),
        message:
          job?.error_message ??
          "Analysis preparation is delayed. Please retry shortly.",
        retryable: !invalid,
      },
    } satisfies AnalysisResponse);
    return;
  }

  res.setHeader("Retry-After", "2");
  res.status(202).json({
    state: "preparing",
    message: "Loading your FPL points and rank history.",
    retryAfter: 2,
    jobStatus: job?.status === "running" ? "running" : "queued",
  } satisfies AnalysisResponse);
};
router.get(
  "/:id/analysis",
  (req: Request, res: Response, next: NextFunction) => {
    void serve(req, res).catch(next);
  },
);
export const analyticsRouter = router;
export const analyticsErrorHandler = (
  error: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void => {
  if (res.headersSent) {
    _next(error);
    return;
  }
  const info = errorInfo(error);
  console.error(
    JSON.stringify({
      event: "analytics_http_failed",
      ...info,
      cause: error instanceof Error ? error.message : String(error),
    }),
  );
  res
    .status(info.status)
    .json({ state: "failed", error: info } satisfies AnalysisResponse);
};
