import { validSquad } from "../analytics/model.js";
import { automaticSubsSchema } from "./sourceValidation.js";
import { currentBenchmarks } from "../analytics/store.js";
import { projectLineup } from "../analytics/matchdayScoring.js";
import { ZodError } from "zod";
import { fetchLiveManagerHistory } from "./liveManagerHistory.js";
import { errorInfo } from "../analytics/errors.js";
import { prisma } from "../database/client.js";
import { fetchEntryEventPicks } from "./fetchPicks.js";
import { persistPickElements } from "./persistPickElements.js";
import { delay } from "../utils.js";

// Shared picks resolver for getTeamImpact and getManagerComparison.
//
// Reads what's already persisted in `manager_squads` for the entry
// and (start, end) range, then fetches any missing GWs from the FPL API in
// parallel batches and persists the results. Both endpoints fire in
// parallel from the My Trends frontend on every slider move, so this
// module also keeps an in-flight de-dup map: when comparison and
// team-impact arrive within ~10ms of each other, the second caller awaits
// the first's promise rather than re-issuing 26 FPL fetches.

// Match the batching used by the previous in-place resolvers so we don't
// burst the FPL API harder than the previous comparison/team-impact paths.
const PICKS_BATCH_SIZE = 6;
const INTER_BATCH_DELAY_MS = 60;

export type PickRow = {
  entry_id: number;
  gw: number;
  element_id: number;
  position: number;
  multiplier: number;
  is_captain: boolean;
  is_vice: boolean;
};

export type ResolvedPicks = {
  substitutions?: Map<number, { element_in: number; element_out: number }[]>;
  picks: PickRow[];
  // True if at least one GW in the requested range failed to resolve
  // (FPL fetch error / 404 etc.). Callers surface this as a "best-effort"
  // partial-data flag in the response.
  incomplete: boolean;
};

export const readPersistedPicks = async (
  entryId: number,
  startGw: number,
  endGw: number,
): Promise<PickRow[]> => {
  return prisma.$queryRaw<PickRow[]>`
    SELECT entry_id, gw, element_id, position, multiplier, is_captain, is_vice
    FROM manager_squad_picks
    WHERE entry_id = ${entryId} AND gw BETWEEN ${startGw} AND ${endGw}
    ORDER BY gw, position, element_id
  `;
};

// In-flight de-dup. Keyed on (entryId, startGw, endGw) — the natural cache
// granularity for the My Trends panel where comparison and team-impact
// always request the exact same range simultaneously. A lookup that
// matches an existing key returns the same promise, so the FPL fetches
// happen exactly once per range even if both endpoints arrive together.
//
// Entries are deleted on completion (success or failure) so subsequent
// requests with the same key go through normally; the underlying
// `manager_squads` cache is what gives the warm-cache speedup.
const inflight = new Map<string, Promise<ResolvedPicks>>();
const inflightKey = (entryId: number, startGw: number, endGw: number): string =>
  `${entryId}:${startGw}:${endGw}`;

const resolvePicksImpl = async (
  entryId: number,
  finishedGws: number[],
): Promise<ResolvedPicks> => {
  if (finishedGws.length === 0) return { picks: [], incomplete: false };

  const startGw = Math.min(...finishedGws);
  const endGw = Math.max(...finishedGws);
  const persisted = await readPersistedPicks(entryId, startGw, endGw);

  const events = await prisma.events.findMany({
    where: { id: { in: finishedGws } },
    select: { id: true, data_checked: true },
  });
  const finalized = new Map(events.map((e) => [e.id, e.data_checked]));
  const season = await prisma.app_metadata.findUnique({
    where: { key: "current_season" },
  });
  const markers = season
    ? await prisma.$queryRaw<
        Array<{
          kind: string;
          finalized: boolean;
          fetched_at: Date;
          payload: unknown;
        }>
      >`SELECT kind,finalized,fetched_at,payload FROM analytics_manager_sources WHERE season=${season.value} AND entry_id=${entryId} AND kind LIKE 'picks:%'`
    : [];
  const substitutions = new Map<
    number,
    { element_in: number; element_out: number }[]
  >();
  const legacy = new Set<number>();
  const cachedGws = new Set(
    finishedGws.filter((gw) => {
      const marker = markers.find((m) => m.kind === `picks:${gw}`);
      const rows = persisted.filter((p) => p.gw === gw);
      const subs = automaticSubsSchema.safeParse(marker?.payload);
      const usable =
        marker &&
        (finalized.get(gw)
          ? marker.finalized
          : Date.now() - marker.fetched_at.getTime() < 60_000) &&
        validSquad(
          rows.map((p) => ({
            element: p.element_id,
            position: p.position,
            multiplier: p.multiplier,
            captain: p.is_captain,
            vice: p.is_vice,
          })),
        );
      if (usable && !subs.success) legacy.add(gw);
      if (usable && subs.success) substitutions.set(gw, subs.data);
      return usable && subs.success;
    }),
  );
  const missingGws = finishedGws.filter((g) => !cachedGws.has(g));

  let incomplete = false;
  const fetched: PickRow[] = [];

  for (let i = 0; i < missingGws.length; i += PICKS_BATCH_SIZE) {
    const batch = missingGws.slice(i, i + PICKS_BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (gw) => {
        try {
          const payload = await fetchEntryEventPicks(entryId, gw);
          return { gw, picks: payload.picks, subs: payload.automatic_subs };
        } catch (error) {
          console.error(
            JSON.stringify({
              event: "analytics_pick_fetch_failed",
              gw,
              ...errorInfo(error),
            }),
          );
          if (error instanceof ZodError) throw error;
          if (legacy.has(gw)) cachedGws.add(gw);
          return { gw, picks: null };
        }
      }),
    );
    for (const r of results) {
      if (!r.picks) {
        if (!legacy.has(r.gw)) incomplete = true;
        continue;
      }
      if (r.subs) substitutions.set(r.gw, r.subs);
      await persistPickElements(entryId, r.gw, r.picks, r.subs);
      for (const p of r.picks) {
        fetched.push({
          entry_id: entryId,
          gw: r.gw,
          element_id: p.element,
          position: p.position,
          multiplier: p.multiplier,
          is_captain: p.is_captain,
          is_vice: p.is_vice_captain,
        });
      }
    }
    if (i + PICKS_BATCH_SIZE < missingGws.length)
      await delay(INTER_BATCH_DELAY_MS);
  }

  return {
    picks: [...persisted.filter((p) => cachedGws.has(p.gw)), ...fetched],
    substitutions,
    incomplete,
  };
};

// Resolve the user's full XV per GW for every finished GW in the range,
// preferring the `manager_squads` DB cache and falling back to
// FPL for any uncached GWs. Concurrent callers asking for the exact same
// (entryId, startGw, endGw) share a single in-flight promise, so
// comparison and team-impact firing in parallel never double the FPL load.
export const resolvePicks = async (
  entryId: number,
  finishedGws: number[],
): Promise<ResolvedPicks> => {
  if (finishedGws.length === 0) return { picks: [], incomplete: false };
  const history = await fetchLiveManagerHistory(entryId);
  const participated = new Set(history.current.map((f) => f.event));
  finishedGws = finishedGws.filter((gw) => participated.has(gw));
  if (finishedGws.length === 0) return { picks: [], incomplete: false };
  const key = inflightKey(
    entryId,
    Math.min(...finishedGws),
    Math.max(...finishedGws),
  );

  let promise = inflight.get(key);
  if (!promise) {
    promise = resolvePicksImpl(entryId, finishedGws).finally(() => {
      inflight.delete(key);
    });
    inflight.set(key, promise);
  }
  const resolved = await promise;
  const snapshots = currentBenchmarks()?.snapshots;
  if (!snapshots) return resolved;
  const byGw = new Map<number, PickRow[]>();
  for (const pick of resolved.picks) {
    const picks = byGw.get(pick.gw) ?? [];
    picks.push(pick);
    byGw.set(pick.gw, picks);
  }
  return {
    ...resolved,
    picks: [...byGw.entries()].flatMap(([gw, picks]) => {
      const matchday = snapshots.get(gw)?.matchday;
      if (!matchday || matchday.checked) return picks;
      const chip =
        history.chips.find((value) => value.event === gw)?.name ??
        (picks.every((pick) => pick.multiplier > 0)
          ? "bboost"
          : picks.some((pick) => pick.multiplier === 3)
            ? "3xc"
            : null);
      return projectLineup(
        picks.map((p) => ({
          element: p.element_id,
          position: p.position,
          multiplier: p.multiplier,
          captain: p.is_captain,
          vice: p.is_vice,
        })),
        new Map(matchday.players.map((player) => [player.element, player])),
        chip,
      ).map((pick) => ({
        entry_id: entryId,
        gw,
        element_id: pick.element,
        position: pick.position,
        multiplier: pick.multiplier,
        is_captain: pick.captain,
        is_vice: pick.vice,
      }));
    }),
  };
};

// Captain element + final multiplier per GW, derived from the resolved
// picks. The original is_captain row carries the post-autosub multiplier
// (0/2/3); summarizePicks() in fetchPicks.ts uses the same convention on
// the FPL payload. Returns null entries for GWs that didn't resolve.
export type CaptainPick = {
  gw: number;
  captain_element: number | null;
  captain_multiplier: number | null;
};

export const captainPicksFromResolved = (
  resolved: ResolvedPicks,
  finishedGws: number[],
): CaptainPick[] => {
  const byGw = new Map<number, CaptainPick>();
  for (const gw of finishedGws) {
    byGw.set(gw, { gw, captain_element: null, captain_multiplier: null });
  }
  for (const pick of resolved.picks) {
    if (pick.multiplier < 2 && !pick.is_captain) continue;
    const entry = byGw.get(pick.gw);
    if (!entry) continue;
    if (
      entry.captain_element === null ||
      pick.multiplier > (entry.captain_multiplier ?? 0)
    ) {
      entry.captain_element = pick.element_id;
      entry.captain_multiplier = pick.multiplier;
    }
  }
  return Array.from(byGw.values()).sort((a, b) => a.gw - b.gw);
};
