import axios from "axios";
import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../database/client.js";
import {
  fetchEntryHistory,
  fetchLeagueStandingsPage,
  OVERALL_LEAGUE_ID,
} from "../managers/fetchManager.js";
import { fetchEntryEventPicks } from "../managers/fetchPicks.js";
import {
  fplBackoffRemaining,
  observeFplBackoff,
} from "../managers/fplBackoff.js";
import { netPointsForEvent } from "../managers/activityFilter.js";
import { rankedPopulationSql } from "../managers/rankedPopulation.js";
import { gameweekHistorySchema } from "../managers/sourceValidation.js";
import { delay } from "../utils.js";
import { calculateBenchmarkAsync } from "./calculate.js";
import {
  historicalPlayerPoints,
  loadComparisonTransfers,
} from "./comparisonInputs.js";
import { publishComparisonSnapshot } from "./comparisonSnapshots.js";
import {
  CALCULATION_VERSION,
  matchdayPlayerSchema,
  pointKey,
  populationSizes,
  sampleManagerSchema,
  strata,
  validSquad,
  type Benchmark,
  type MatchdayPlayer,
  type SampleManager,
  type Stratum,
} from "./model.js";
import { projectLineup } from "./matchdayScoring.js";
import { samplePages } from "./sampling.js";
import { seasonState, withBenchmarks } from "./store.js";

const base =
  process.env["FPL_API_BASE_URL"] ?? "https://fantasy.premierleague.com/api";
const client = axios.create({
  timeout: 8_000,
  headers: {
    "User-Agent": "fpl-trends/1.0 (+https://fpltrends.live)",
    Accept: "application/json",
  },
});
observeFplBackoff(client);

const playersPerPage = 50;
const picksPerPage = 4;
const pagesPerStratum = { 1: 16, 2: 16, 3: 32 } as const;

const feedSchema = z.object({
  elements: z
    .array(
      z.object({
        id: z.number().int().positive(),
        stats: matchdayPlayerSchema
          .omit({
            element: true,
            element_type: true,
            selected: true,
            goals: true,
          })
          .extend({ goals_scored: z.number().int().nonnegative() }),
      }),
    )
    .min(1)
    .max(2000),
});

const rosterSchema = z.array(sampleManagerSchema).max(256);
type Entry = { entry: number; stratum: Stratum; cluster?: number };
type Event = {
  id: number;
  population: number;
  data_checked: boolean;
  has_comparison: boolean;
};

const hash = (input: string) =>
  createHash("sha256").update(input).digest("hex");

const collect = async <T, R>(
  items: readonly T[],
  load: (item: T) => Promise<R | null>,
  stopping: () => boolean,
): Promise<R[]> => {
  const collected: R[] = [];
  for (let offset = 0; offset < items.length; offset += 4) {
    if (stopping() || fplBackoffRemaining() > 0) break;
    const batch = await Promise.allSettled(
      items.slice(offset, offset + 4).map(load),
    );
    for (const result of batch)
      if (result.status === "fulfilled" && result.value !== null)
        collected.push(result.value);
    if (offset + 4 < items.length) await delay(300);
  }
  return collected;
};

const standingsRoster = async (
  season: string,
  event: Event,
  stopping: () => boolean,
): Promise<Entry[]> => {
  const cutoffs = [0, 10_000, 100_000, event.population];
  const plan = strata
    .flatMap((stratum) =>
      samplePages(
        Math.floor(cutoffs[stratum - 1]! / playersPerPage) + 1,
        Math.ceil(
          Math.min(event.population, cutoffs[stratum]!) / playersPerPage,
        ),
        pagesPerStratum[stratum],
        [season, event.id, "matchday", stratum].join(":"),
      ).map((page, index) => ({ page, stratum, index })),
    )
    .sort((a, b) => a.index - b.index);
  const results = await collect(
    plan,
    async ({ page, stratum }) => {
      const { standings } = await fetchLeagueStandingsPage(
        OVERALL_LEAGUE_ID,
        page,
      );
      if (standings.page !== page || standings.results.length > playersPerPage)
        return null;
      return standings.results
        .filter((row) => Number.isInteger(row.entry) && row.entry > 0)
        .map(({ entry }) => ({ entry, stratum, cluster: page }))
        .sort((a, b) =>
          hash([season, event.id, a.entry].join(":")).localeCompare(
            hash([season, event.id, b.entry].join(":")),
          ),
        )
        .slice(0, picksPerPage);
    },
    stopping,
  );
  return [...new Map(results.flat().map((row) => [row.entry, row])).values()];
};

const hydrateRoster = async (
  entries: readonly Entry[],
  gw: number,
  stopping: () => boolean,
): Promise<SampleManager[]> =>
  collect(
    entries,
    async (sample) => {
      const [history, squad] = await Promise.all([
        fetchEntryHistory(sample.entry),
        fetchEntryEventPicks(sample.entry, gw),
      ]);
      const historyRows = history.current.filter((row) => row.event <= gw);
      if (!historyRows.some((row) => row.event === gw)) {
        const latest = gameweekHistorySchema.safeParse(squad.entry_history);
        if (!latest.success || latest.data.event !== gw) return null;
        historyRows.push(latest.data);
      }
      const picks = squad.picks.map((p) => ({
        element: p.element,
        position: p.position,
        multiplier: p.multiplier,
        captain: p.is_captain,
        vice: p.is_vice_captain,
      }));
      if (!validSquad(picks)) return null;
      const chips = new Map(
        history.chips.map((chip) => [chip.event, chip.name]),
      );
      return {
        entry: sample.entry,
        stratum: sample.stratum,
        cluster: sample.cluster,
        facts: historyRows
          .sort((a, b) => a.event - b.event)
          .map((row) => ({
            gw: row.event,
            points: netPointsForEvent(row),
            rank: row.overall_rank > 0 ? row.overall_rank : null,
            transfers: row.event_transfers,
            hits: row.event_transfers_cost,
            bench: row.points_on_bench,
            chip:
              row.event === gw
                ? (squad.active_chip ?? chips.get(gw) ?? null)
                : (chips.get(row.event) ?? null),
            captain:
              row.event === gw
                ? (picks.find((p) => p.captain)?.element ?? null)
                : null,
          })),
        picks,
        transfers: [],
        transfersComplete: false,
        chipsComplete: true,
      };
    },
    stopping,
  );

const fetchPlayerFeed = async (event: Event): Promise<MatchdayPlayer[]> => {
  const [{ data }, footballers] = await Promise.all([
    client.get<unknown>(base + "/event/" + event.id + "/live/"),
    prisma.footballers.findMany({
      select: { id: true, element_type: true, selected_by_percent: true },
    }),
  ]);
  const records = new Map(footballers.map((player) => [player.id, player]));
  const parsed = feedSchema.parse(data);
  if (
    new Set(parsed.elements.map((row) => row.id)).size !==
    parsed.elements.length
  )
    throw new Error("FPL live feed contains duplicate players");
  return parsed.elements
    .map(({ id, stats: { goals_scored: goals, ...stats } }) => {
      const player = records.get(id);
      const selected = Number(player?.selected_by_percent);
      return {
        ...stats,
        element: id,
        goals,
        element_type: player?.element_type ?? null,
        selected: Number.isFinite(selected)
          ? Math.max(0, Math.round((selected * event.population) / 100))
          : 0,
      };
    })
    .sort((a, b) => a.element - b.element);
};

const scoreRoster = (
  roster: readonly SampleManager[],
  event: Event,
  players: ReadonlyMap<number, MatchdayPlayer>,
): SampleManager[] =>
  roster.map((manager) => {
    const fact = manager.facts.find((row) => row.gw === event.id)!;
    const picks = event.data_checked
      ? manager.picks
      : projectLineup(manager.picks, players, fact.chip);
    if (!picks.every((pick) => players.has(pick.element)))
      return { ...manager, picks: [] };
    const pointsFor = (id: number) => players.get(id)!.total_points;
    const total =
      picks.reduce(
        (sum, pick) => sum + pointsFor(pick.element) * pick.multiplier,
        0,
      ) - (fact.hits ?? 0);
    if (event.data_checked)
      return total === fact.points ? manager : { ...manager, picks: [] };
    const bench = picks.reduce(
      (sum, pick) =>
        sum + (pick.multiplier === 0 ? pointsFor(pick.element) : 0),
      0,
    );
    return {
      ...manager,
      picks,
      facts: manager.facts.map((row) =>
        row.gw === event.id ? { ...row, points: total, bench } : row,
      ),
    };
  });

const rankCurve = (
  managers: readonly SampleManager[],
  event: Event,
): NonNullable<Benchmark["curve"]>["points"] => {
  const rows = managers.map((manager) => ({
    score: manager.facts.reduce((total, fact) => total + fact.points, 0),
    rank: manager.facts.find((fact) => fact.gw === event.id)?.rank ?? null,
    stratum: manager.stratum,
  }));
  if (event.data_checked)
    return rows.flatMap((row) =>
      row.rank === null ? [] : [{ score: row.score, rank: row.rank }],
    );

  const sizes = populationSizes(event.population);
  const counts = strata.map(
    (stratum) => rows.filter((row) => row.stratum === stratum).length,
  );
  const byScore = new Map<number, number>();
  for (const row of rows)
    byScore.set(
      row.score,
      (byScore.get(row.score) ?? 0) +
        sizes[row.stratum] / counts[row.stratum - 1]!,
    );
  let ahead = 0;
  return [...byScore.entries()]
    .sort(([a], [b]) => b - a)
    .map(([score, weight]) => {
      const rank = Math.max(
        1,
        Math.min(event.population, Math.round(ahead + weight / 2)),
      );
      ahead += weight;
      return { score, rank };
    });
};

export const refreshMatchday = async (
  stopping: () => boolean,
): Promise<void> => {
  if (stopping() || fplBackoffRemaining() > 0) return;
  const state = await seasonState({ allowBulkRefresh: true });
  const [event] = await prisma.$queryRaw<Event[]>(Prisma.sql`
    SELECT e.id,e.data_checked,${Prisma.raw(rankedPopulationSql("e"))} AS population,c.id IS NOT NULL AS has_comparison
    FROM events e
    LEFT JOIN analytics_publications p ON p.season=${state.season} AND p.gw=e.id
    LEFT JOIN analytics_benchmarks b ON b.id=p.benchmark_id AND b.calculation_version=${CALCULATION_VERSION}
    LEFT JOIN analytics_matchday_benchmarks m ON m.season=${state.season} AND m.gw=e.id AND m.calculation_version=${CALCULATION_VERSION}
    LEFT JOIN analytics_comparison_snapshots c ON c.season=${state.season} AND c.gw=e.id
    WHERE (e.is_current OR e.id=(SELECT MAX(id) FROM events) OR (e.finished AND b.id IS NULL))
      AND (b.id IS NULL OR NOT p.finalized)
      AND (NOT e.data_checked OR m.data_checked IS DISTINCT FROM true OR c.id IS NULL)
    ORDER BY e.id DESC LIMIT 1`);
  if (!event || event.population <= 0) return;
  const saved = await prisma.analytics_matchday_benchmarks.findUnique({
    where: { season_gw: { season: state.season, gw: event.id } },
    select: { roster: true, feed_hash: true, calculation_version: true },
  });
  const players = await fetchPlayerFeed(event);
  const feedHash = hash(
    JSON.stringify([event.data_checked, event.population, players]),
  );
  if (
    event.has_comparison &&
    saved?.calculation_version === CALCULATION_VERSION &&
    saved.feed_hash === feedHash
  )
    return;

  const cached = rosterSchema.safeParse(saved?.roster);
  const deadline = Date.now() + 120_000;
  const pauseCollection = () => stopping() || Date.now() >= deadline;
  const roster = await withBenchmarks(
    { ...state, revision: "", snapshots: new Map() },
    async () => {
      if (!event.data_checked && cached.success) {
        return event.has_comparison
          ? cached.data
          : loadComparisonTransfers(
              state.season,
              event.id,
              cached.data,
              pauseCollection,
            );
      }
      const entries = cached.success
        ? cached.data
        : await standingsRoster(state.season, event, pauseCollection);
      const observed = await hydrateRoster(entries, event.id, pauseCollection);
      return loadComparisonTransfers(
        state.season,
        event.id,
        observed,
        pauseCollection,
      );
    },
  );
  if (stopping()) return;
  const sizes = populationSizes(event.population);
  if (
    strata.some(
      (stratum) =>
        roster.filter((row) => row.stratum === stratum).length <
        Math.min(12, sizes[stratum]),
    )
  )
    throw new Error("Insufficient matchday coverage for GW" + event.id);

  const generatedAt = new Date().toISOString();
  const managers = scoreRoster(
    roster,
    event,
    new Map(players.map((player) => [player.element, player])),
  );
  const points = await historicalPlayerPoints(event.id - 1);
  for (const player of players)
    points.set(pointKey(player.element, event.id), player.total_points);
  const benchmark = await calculateBenchmarkAsync({
    ...state,
    gw: event.id,
    population: event.population,
    generatedAt,
    sourceRevision: feedHash,
    finalized: false,
    managers,
    points,
    minimumCohort: 24,
    minimumTransferCohort: 12,
    comparisonAtEnd: true,
  });
  benchmark.curve = {
    capturedAt: generatedAt,
    points: rankCurve(managers, event),
  };
  benchmark.matchday = { checked: event.data_checked, players };
  const savedRows = await prisma.$transaction(async (tx) => {
    const updated = await tx.$executeRaw`
    INSERT INTO analytics_matchday_benchmarks(season,gw,id,calculation_version,data_checked,feed_hash,payload,roster,updated_at)
    SELECT ${state.season},${event.id},${randomUUID()}::uuid,${CALCULATION_VERSION},${event.data_checked},${feedHash},
      ${JSON.stringify(benchmark)}::jsonb,${event.data_checked ? null : JSON.stringify(roster)}::jsonb,${generatedAt}::timestamptz
    WHERE (SELECT value FROM app_metadata WHERE key='current_season')=${state.season}
    ON CONFLICT(season,gw) DO UPDATE SET id=excluded.id,calculation_version=excluded.calculation_version,
      data_checked=excluded.data_checked,feed_hash=excluded.feed_hash,payload=excluded.payload,
      roster=CASE WHEN excluded.data_checked OR NOT ${event.has_comparison} OR analytics_matchday_benchmarks.calculation_version<>excluded.calculation_version
        THEN excluded.roster ELSE COALESCE(analytics_matchday_benchmarks.roster,excluded.roster) END,
      updated_at=excluded.updated_at
    WHERE analytics_matchday_benchmarks.calculation_version<>excluded.calculation_version OR
      ((NOT analytics_matchday_benchmarks.data_checked OR NOT ${event.has_comparison})
      AND (analytics_matchday_benchmarks.feed_hash<>excluded.feed_hash OR NOT ${event.has_comparison})
      AND analytics_matchday_benchmarks.updated_at<excluded.updated_at)`;
    if (updated)
      await publishComparisonSnapshot(benchmark, event.data_checked, tx);
    return updated;
  });
  if (savedRows)
    console.info(
      JSON.stringify({
        event: "analytics_matchday_published",
        season: state.season,
        gw: event.id,
        checked: event.data_checked,
        counts: benchmark.sampleCounts,
      }),
    );
};
