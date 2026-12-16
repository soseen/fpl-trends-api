import { randomUUID } from "node:crypto";
import { statfsSync } from "node:fs";
import { z } from "zod";
import { prisma } from "../database/client.js";
import {
  fetchLeagueStandingsPage,
  OVERALL_LEAGUE_ID,
} from "../managers/fetchManager.js";
import { fetchEntryEventPicks } from "../managers/fetchPicks.js";
import { fplBackoffRemaining } from "../managers/fplBackoff.js";
import { RateLimitGovernor } from "../managers/rateLimitGovernor.js";
import { delay } from "../utils.js";
import {
  drawSchema,
  eoPages,
  sampleEoPage,
  scoreEoDraw,
  squadsSchema,
  type ObservedSquad,
} from "./eoSampling.js";
import { benchmarkSchema, CALCULATION_VERSION, validSquad } from "./model.js";
import { seasonState } from "./store.js";

type Stop = () => boolean;
type Event = {
  id: number;
  data_checked: boolean;
  ranked_count: number;
  deadline_time_epoch: number;
};

export const eoSamplingEnabled = () =>
  ["shadow", "serve"].includes(process.env["EO_SAMPLING_MODE"] ?? "");

// Separate worker lane. No extra entry-history or transfer requests and no
// upstream work on live score changes. Never block the matchday poll.
const collect = async <T, R>(
  items: readonly T[],
  fetch: (item: T) => Promise<R | null>,
  stop: Stop,
) => {
  const governor = new RateLimitGovernor();
  const results: R[] = [];
  for (let i = 0; i < items.length; i += 4) {
    if (stop() || governor.shouldAbort || fplBackoffRemaining()) break;
    const batch = await Promise.allSettled(items.slice(i, i + 4).map(fetch));
    for (const result of batch) {
      if (result.status === "fulfilled") {
        governor.noteSuccess();
        if (result.value !== null) results.push(result.value);
      } else if (!fplBackoffRemaining() && !governor.shouldAbort) {
        await governor.noteError(result.reason);
      }
    }
    if (i + 4 < items.length) await delay(governor.interBatchDelayMs);
  }
  return results;
};

export const freezeEoDraw = async (
  season: string,
  event: Event,
  stop: Stop,
) => {
  if (!event.data_checked || event.id >= 38 || event.ranked_count <= 0) return;
  const gw = event.id + 1;
  const [window] = await prisma.$queryRaw<{ value: string }[]>`
    SELECT value FROM app_metadata WHERE key='analytics_next_deadline'
    AND NOT EXISTS (SELECT 1 FROM analytics_eo_rosters WHERE season=${season} AND gw=${gw})`;
  if (!window) return;
  const [prior, deadline] = window.value.split(":").map(Number);
  if (
    !deadline ||
    !Number.isSafeInteger(deadline) ||
    prior !== event.deadline_time_epoch ||
    deadline * 1000 <= Date.now()
  )
    return;
  const plan = eoPages(season, gw, event.ranked_count);
  const closed = () => stop() || Date.now() >= deadline * 1000;
  const pages = await collect(
    plan,
    async (p) =>
      sampleEoPage(
        season,
        gw,
        p,
        await fetchLeagueStandingsPage(OVERALL_LEAGUE_ID, p.page),
      ),
    closed,
  );
  const members = pages.flat();
  if (closed() || !members.length) return;
  const draw = drawSchema.parse({
    version: 1,
    population: event.ranked_count,
    pages: plan.map((p) => p.page),
    members,
  });
  const inserted = await prisma.$executeRaw`
    INSERT INTO analytics_eo_rosters(season,gw,deadline,draw,revision)
    SELECT ${season},${gw},to_timestamp(${deadline}),${JSON.stringify(draw)}::jsonb,${randomUUID()}::uuid
    WHERE now()<to_timestamp(${deadline}) AND (SELECT value FROM app_metadata WHERE key='current_season')=${season}
      AND (SELECT value FROM app_metadata WHERE key='analytics_next_deadline')=${window.value}
      AND EXISTS(SELECT 1 FROM events WHERE id=${event.id} AND is_current AND data_checked)
    ON CONFLICT DO NOTHING`;
  if (inserted)
    console.info(
      JSON.stringify({
        event: "eo_frozen",
        gw,
        pages: plan.length,
        received: pages.filter((p) => p.length > 0).length,
        entries: members.length,
      }),
    );
};

const fetchSquad = async (
  entry: number,
  gw: number,
): Promise<ObservedSquad | null> => {
  const squad = await fetchEntryEventPicks(entry, gw);
  const history = z
    .object({ event: z.literal(gw), points: z.number().int() })
    .safeParse(squad.entry_history);
  const picks = squad.picks.map((p) => ({
    element: p.element,
    position: p.position,
    multiplier: p.multiplier,
    captain: p.is_captain,
    vice: p.is_vice_captain,
  }));
  if (!history.success || !validSquad(picks)) return null;
  return { entry, chip: squad.active_chip, points: history.data.points, picks };
};

export const hydrateEoDraw = async (
  season: string,
  event: Event,
  stop: Stop,
) => {
  const gw = event.id,
    checked = event.data_checked;
  const phase = checked ? "checked" : "live";
  // A short durable lease bounds retries across restarts. Only missing
  // entries are requested again. Every official check starts with fresh picks.
  const [job] = await prisma.$queryRaw<
    { draw: unknown; previous: unknown; revision: string; attempts: number }[]
  >`
    UPDATE analytics_eo_rosters r SET phase=${phase},attempts=CASE WHEN phase=${phase} THEN attempts+1 ELSE 1 END,
      retry_at=now()+interval '5 minutes'
    WHERE season=${season} AND gw=${gw} AND deadline<=now() AND frozen_at<to_timestamp(${event.deadline_time_epoch})
      AND (phase<>${phase} OR (attempts<3 AND retry_at<=now()))
      AND (phase<>'checked' OR ${checked})
      AND EXISTS(SELECT 1 FROM events WHERE id=r.gw AND data_checked=${checked})
      AND coalesce(jsonb_array_length(CASE WHEN ${checked} THEN checked ELSE live END),0)<jsonb_array_length(draw->'members')
    RETURNING draw,CASE WHEN ${checked} THEN checked ELSE live END AS previous,revision,attempts`;
  if (!job) return;
  const draw = drawSchema.parse(job.draw);
  const previous = squadsSchema.parse(job.previous ?? []);
  const done = new Set(previous.map((p) => p.entry));
  const pending = draw.members.filter((m) => !done.has(m.entry));
  const until = Date.now() + 120000;
  const fresh = await collect(
    pending,
    (m) => fetchSquad(m.entry, gw),
    () => stop() || Date.now() >= until,
  );
  if (fresh.length) {
    const value = JSON.stringify([...previous, ...fresh]);
    await prisma.$executeRaw`UPDATE analytics_eo_rosters SET
      checked=CASE WHEN ${checked} THEN ${value}::jsonb ELSE checked END,
      live=CASE WHEN ${checked} THEN live ELSE ${value}::jsonb END,revision=${randomUUID()}::uuid
      WHERE season=${season} AND gw=${gw} AND revision=${job.revision}::uuid AND phase=${phase} AND attempts=${job.attempts}`;
  }
  console.info(
    JSON.stringify({
      event: "eo_picks",
      gw,
      phase,
      attempt: job.attempts,
      received: previous.length + fresh.length,
      selected: draw.members.length,
    }),
  );
};

export const publishEoTrial = async (season: string, gw: number) => {
  const [source] = await prisma.$queryRaw<
    {
      draw: unknown;
      squads: unknown;
      payload: unknown;
      revision: string;
      id: string;
    }[]
  >`
    SELECT r.draw,CASE WHEN m.data_checked THEN r.checked ELSE r.live END AS squads,
      m.payload,r.revision,m.id
    FROM analytics_eo_rosters r JOIN analytics_matchday_benchmarks m USING(season,gw)
    WHERE r.season=${season} AND r.gw=${gw} AND m.calculation_version=${CALCULATION_VERSION}
      AND (SELECT value FROM app_metadata WHERE key='current_season')=${season}
      AND (CASE WHEN m.data_checked THEN r.checked ELSE r.live END) IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM analytics_eo_snapshots t WHERE t.season=r.season AND t.gw=r.gw
        AND t.stage IN ('live','checked') AND t.roster_revision=r.revision AND t.benchmark_id=m.id)`;
  if (!source) return;
  const benchmark = benchmarkSchema.parse(source.payload);
  const feed = benchmark.matchday;
  if (!feed || benchmark.season !== season || benchmark.gw !== gw) return;
  const draw = drawSchema.parse(source.draw);
  const squads = squadsSchema.parse(source.squads);
  const { exposures, ...validation } = scoreEoDraw(
    draw,
    squads,
    feed.players,
    feed.checked,
  );
  const stage = feed.checked ? "checked" : "live";
  const replay = JSON.stringify({
    version: 1,
    players: feed.players,
    population: benchmark.population,
    baseline: benchmark.exposures,
    entries: squads.map((s) => s.entry),
    ...validation,
  });
  const inserted = await prisma.$executeRaw`
    INSERT INTO analytics_eo_snapshots(season,gw,stage,id,benchmark_id,roster_revision,exposures,replay)
    SELECT r.season,r.gw,s.stage,${randomUUID()}::uuid,m.id,r.revision,${JSON.stringify(exposures)}::jsonb,${replay}::jsonb
    FROM analytics_eo_rosters r JOIN analytics_matchday_benchmarks m USING(season,gw)
    CROSS JOIN (VALUES (${stage}::text),('first')) s(stage)
    WHERE r.season=${season} AND r.gw=${gw} AND m.id=${source.id}::uuid AND r.revision=${source.revision}::uuid
      AND (s.stage<>'first' OR (NOT m.data_checked AND ${exposures.length}>0))
    FOR SHARE OF r,m
    ON CONFLICT(season,gw,stage) DO UPDATE SET id=excluded.id,benchmark_id=excluded.benchmark_id,roster_revision=excluded.roster_revision,
      captured_at=now(),exposures=excluded.exposures,replay=excluded.replay
    WHERE excluded.stage<>'first' AND (analytics_eo_snapshots.benchmark_id,analytics_eo_snapshots.roster_revision)
      IS DISTINCT FROM (excluded.benchmark_id,excluded.roster_revision)`;
  if (inserted)
    console.info(
      JSON.stringify({
        event: "eo_scored",
        gw,
        stage,
        coverage: validation.coverage,
      }),
    );
};

export const refreshEoSampling = async (stop: Stop) => {
  if (!eoSamplingEnabled() || stop() || fplBackoffRemaining()) return;
  const disk = statfsSync(process.cwd());
  if (disk.bavail * disk.bsize < 4 * 1024 ** 3) return;
  const { season } = await seasonState();
  const event = await prisma.events.findFirst({
    where: { is_current: true },
    orderBy: { id: "desc" },
  });
  if (!event) return;
  await freezeEoDraw(season, event, stop);
  // A checked GW should still be reconciled if the new deadline already passed.
  const events = await prisma.$queryRaw<Event[]>`
    SELECT e.id,e.data_checked,e.ranked_count,e.deadline_time_epoch
    FROM analytics_eo_rosters r JOIN events e ON e.id=r.gw
    WHERE r.season=${season} AND (e.id=${event.id} OR (e.id=${event.id - 1} AND e.data_checked))
    ORDER BY e.data_checked DESC,e.id`;
  for (const week of events) {
    if (stop() || fplBackoffRemaining()) break;
    await hydrateEoDraw(season, week, stop);
    if (!stop()) await publishEoTrial(season, week.id);
  }
};
