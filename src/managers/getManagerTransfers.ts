import { describeWeek, type TransferWeek } from "./transferBreakdown.js";
import { projectionsByWeek } from "./onsideForecasts.js";
import type { ReplayPlayer } from "./onsideReplay.js";
import { freeHitImpact, type FreeHitImpact } from "./freeHitImpact.js";
import { prisma } from "../database/client.js";
import { resolveTransfers, type TransferRow } from "./resolveTransfers.js";
import { fetchLiveManagerHistory } from "./liveManagerHistory.js";
import {
  readPersistedPicks,
  resolvePicks,
  type PickRow,
} from "./resolvePicks.js";
import {
  fetchHistoryPointsByRound,
  type Appearance,
} from "./transferImpactCalc.js";
import {
  fetchPlayerGwRankStats,
  ownershipPct,
  playerGwKey,
  rankImpactForPoints,
  resolveRankImpactContext,
  type PlayerGwRankStat,
} from "./rankImpact.js";

// ----------------------------------------------------------------------------
// Public response types. Mirrored on the frontend in
// fpl-trends-app/src/queries/getManagerTransfers.ts.
// ----------------------------------------------------------------------------

// Active chip names from the FPL API. `null` for a regular GW with no chip.
export type ActiveChip =
  | "wildcard"
  | "freehit"
  | "bboost"
  | "3xc"
  | "manager"
  | null;

export type TransferImpactPlayer = {
  player_id: number;
  web_name: string;
  // FPL CDN photo code — same convention as TileSlot in getTeamImpact.ts.
  code: number;
  team_code: number;
  element_type: number; // 1=GK, 2=DEF, 3=MID, 4=FWD
  // Total for this side including substitutions and changes in captaincy.
  points_in_window: number;
  bench_role: boolean;
  points_approximated: boolean;
  rank_impact: number | null;
  // Average selected-by percentage across scored fixture GWs in the window.
  avg_ownership_pct: number | null;
};

export type TransferImpactPair = {
  weeks: TransferWeek[];
  player_in: TransferImpactPlayer;
  player_out: TransferImpactPlayer;
  net_points: number; // in.points_in_window - out.points_in_window
  // net_points translated through the manager's rank-density sample,
  // before hit cost.
  net_rank_impact: number | null;
  // GW the IN player was later transferred out of the user's squad
  // (i.e. lastOwnedGw + 1). Null if there is no later sale.
  in_sold_gw: number | null;
};

// Free Hits compare two complete lineups and have no transfer pairs.
export type TransferImpactEvent = {
  gw: number;
  pairs: TransferImpactPair[];
  free_hit: FreeHitImpact | null;
  // Sum of pair differences or the difference between XI totals.
  gross_net_points: number;
  // Hits cost in raw points (e.g., 4 = one -4 hit, 8 = two). Subtracted
  // from gross to get combined.
  hits_cost: number;
  // gross_net_points - hits_cost. Headline for the event card.
  combined_net_points: number;
  gross_rank_impact: number | null;
  hits_rank_impact: number | null;
  combined_rank_impact: number | null;
  chip: ActiveChip;
  // Set only when chip === "bboost". Display-only — not included in
  // any total or differential. null otherwise.
  bench_boost_points: number | null;
};

// Per-GW free-transfer state. One entry per GW in [start_gw, end_gw],
// regardless of whether the manager made any transfers — rolled GWs
// still get a row, with `used = 0` and `available` carried forward.
//
// Used to render the "X/Y" header chip on each card: X = transfers
// used this GW (FPL's `event_transfers` field; 0 for FH/WC/rolled),
// Y = FTs the manager had banked at the start of the GW.
//
// FT logic: starts at 1 for GW 1, increases by 1 each GW (capped at
// FT_CAP, currently 5 per the 2024-25+ FPL rules), and is decreased
// only by transfers that came out of the FT pool (transfers minus
// hits). FH/WC GWs don't consume FTs (the chip pays for those
// transfers), so the FT count rolls forward unchanged.
export type FreeTransferState = {
  gw: number;
  used: number;
  available: number | null;
};

export type ManagerTransfersResponse = {
  entry_id: number;
  start_gw: number;
  end_gw: number;
  events: TransferImpactEvent[]; // sorted by gw desc
  // Number of "real" transfers in range (after ghost filter).
  total_transfers: number;
  // Sum of combined_net_points across events (so hits are included).
  // The frontend's headline number.
  total_net_points: number;
  // Sum of combined_rank_impact across events. Null when rank density is
  // unavailable for the manager/range.
  total_rank_impact: number | null;
  // null when total_transfers === 0.
  avg_net_per_transfer: number | null;
  // Per-GW free-transfer state for the queried range.
  free_transfers: FreeTransferState[];
  incomplete: boolean;
  notes: {
    rank_per_point: number | null;
    stratum_avg_range_points: number | null;
    fallback_used: boolean;
    incomplete_picks: boolean;
  };
};

type ManagerTransfersOptions = {
  includeRank?: boolean;
};

// ----------------------------------------------------------------------------
// Internal helpers.
// ----------------------------------------------------------------------------

type FootballerMeta = {
  id: number;
  web_name: string | null;
  code: number | null;
  team_code: number | null;
  element_type: number | null;
  // Current FPL price (in 0.1m units, e.g. 100 = £10.0m). Used to pair
  // OUT/IN within a position by value tier so the per-pair labels read
  // "premium ↔ premium, mid ↔ mid, fodder ↔ fodder" rather than relying
  // on arbitrary FPL transfer-log order.
  now_cost: number | null;
};

const fetchFootballerMeta = async (
  ids: ReadonlyArray<number>,
): Promise<Map<number, FootballerMeta>> => {
  if (ids.length === 0) return new Map();
  const rows = await prisma.footballers.findMany({
    where: { id: { in: [...ids] } },
    select: {
      id: true,
      web_name: true,
      code: true,
      team_code: true,
      element_type: true,
      now_cost: true,
    },
  });
  return new Map(rows.map((r) => [r.id, r]));
};

const toPlayer = (
  id: number,
  meta: FootballerMeta | undefined,
  points: number,
  benchRole: boolean,
  pointsApproximated: boolean,
  rankImpact: number | null,
  avgOwnershipPct: number | null,
): TransferImpactPlayer => ({
  player_id: id,
  web_name: meta?.web_name ?? `#${id}`,
  code: meta?.code ?? 0,
  team_code: meta?.team_code ?? 0,
  element_type: meta?.element_type ?? 0,
  points_in_window: points,
  bench_role: benchRole,
  points_approximated: pointsApproximated,
  rank_impact: rankImpact,
  avg_ownership_pct: avgOwnershipPct,
});

// Set of element_ids in the user's final XV (15-man squad) for that GW.
// Used to filter "ghost" transfers — players that were transferred IN
// during the GW but reversed out before the deadline. Their final-XV
// presence is the source of truth for "did this swap actually stick".
type FinalXvMap = Map<number, Set<number>>;

const buildFinalXvMap = (picks: ReadonlyArray<PickRow>): FinalXvMap => {
  const m: FinalXvMap = new Map();
  for (const p of picks) {
    let inner = m.get(p.gw);
    if (!inner) {
      inner = new Set();
      m.set(p.gw, inner);
    }
    inner.add(p.element_id);
  }
  return m;
};

// Average picked percentage for context/tooltips. It is deliberately
// separate from transfer rank math: transfer rank uses the same direct
// counterfactual as transfer points, then converts that point swing via
// rank density. Mixing EO attribution into this number made positive
// point transfers appear as rank losses.
const avgOwnershipPctInWindow = (
  stats: Map<string, PlayerGwRankStat>,
  playerId: number,
  fromGw: number,
  windowEnd: number,
  fhGws: ReadonlySet<number>,
): number | null => {
  let ownershipSum = 0;
  let ownershipCount = 0;
  for (let gw = fromGw; gw <= windowEnd; gw += 1) {
    if (fhGws.has(gw)) continue;
    const stat = stats.get(playerGwKey(playerId, gw));
    if (!stat) continue;
    const ownership = ownershipPct(stat);
    ownershipSum += ownership;
    ownershipCount += 1;
  }
  return ownershipCount > 0 ? ownershipSum / ownershipCount : null;
};

// For each transfer (player B in at GW X), find the GW B was next
// transferred OUT (in a non-FH GW). Returns the OUT GW itself, NOT the
// last-owned GW — callers derive `lastOwnedGw = nextOutGw - 1` if they
// need it. Returns undefined when B was never permanently transferred
// out (still on the squad at end of season).
//
// Scans the FULL FPL transfer log (across the whole season, not just
// the queried range) so the "sold in GW X" badge can show sales that
// happened beyond the user's selected end GW.
//
// Skipping FH GWs is critical: FH transfers are ephemeral (squad reverts
// next GW), so they don't count as real OUT events for ownership
// purposes. `fhGws` MUST be the full-season FH set, not just the
// in-range one — otherwise out-of-range FH OUT events would falsely
// register as sales.
const buildNextOutGwMap = (
  fullTransfers: ReadonlyArray<TransferRow>,
  fhGws: ReadonlySet<number>,
): Map<string, number> => {
  const result = new Map<string, number>();
  const sorted = [...fullTransfers].sort((a, b) => a.gw - b.gw);
  for (const t of sorted) {
    const key = `${t.in_element}:${t.gw}`;
    if (fhGws.has(t.gw)) continue;
    if (result.has(key)) continue;
    for (const t2 of sorted) {
      if (t2.gw <= t.gw) continue;
      if (fhGws.has(t2.gw)) continue;
      if (t2.out_element !== t.in_element) continue;
      result.set(key, t2.gw);
      break;
    }
  }
  return result;
};

// Follow same-deadline moves through intermediate purchases and discard round trips.
function netTransfers(rows: readonly TransferRow[]) {
  const chains = new Map<string, TransferRow>();
  for (const t of rows) {
    const key = t.gw + ":" + t.out_element;
    const previous = chains.get(key);
    chains.delete(key);
    const out = previous?.out_element ?? t.out_element;
    if (out !== t.in_element)
      chains.set(t.gw + ":" + t.in_element, { ...t, out_element: out });
  }
  return [...chains.values()];
}

const collapseChainTransfers = (
  realTransfers: ReadonlyArray<TransferRow>,
  rawInRange: ReadonlyArray<TransferRow>,
  finalXv: FinalXvMap,
  meta: Map<number, FootballerMeta>,
  wcGws: ReadonlySet<number>,
): TransferRow[] => {
  if (wcGws.size === 0) return [...realTransfers];

  const byGwReal = new Map<number, TransferRow[]>();
  for (const t of realTransfers) {
    const arr = byGwReal.get(t.gw) ?? [];
    arr.push(t);
    byGwReal.set(t.gw, arr);
  }
  const byGwRaw = new Map<number, TransferRow[]>();
  for (const t of rawInRange) {
    const arr = byGwRaw.get(t.gw) ?? [];
    arr.push(t);
    byGwRaw.set(t.gw, arr);
  }

  const result: TransferRow[] = [];
  // Iterate every GW that has transfers (real OR raw, since collapse
  // GWs may have raw chain steps even when the ghost filter dropped
  // every "real" transfer).
  const allGws = new Set<number>([...byGwReal.keys(), ...byGwRaw.keys()]);
  for (const gw of allGws) {
    const realForGw = byGwReal.get(gw) ?? [];
    if (!wcGws.has(gw)) {
      result.push(...realForGw);
      continue;
    }
    const prev = finalXv.get(gw - 1);
    const curr = finalXv.get(gw);
    if (!prev || !curr) {
      // No prev XV (e.g. range starts at the chip GW) — fall back to
      // ghost-filtered transfers rather than producing misleading
      // collapsed pairs.
      result.push(...realForGw);
      continue;
    }

    // Canonical removed/added from the XV diff. Independent of the
    // transfer log, so it can't be tripped up by ghost-filtering.
    const removed = new Set<number>();
    for (const id of prev) if (!curr.has(id)) removed.add(id);
    const added = new Set<number>();
    for (const id of curr) if (!prev.has(id)) added.add(id);

    // Group by position so we pair like-for-like (DEF→DEF, MID→MID, etc.)
    const removedByPos = new Map<number, number[]>();
    const addedByPos = new Map<number, number[]>();
    for (const id of removed) {
      const pos = meta.get(id)?.element_type ?? 0;
      const arr = removedByPos.get(pos) ?? [];
      arr.push(id);
      removedByPos.set(pos, arr);
    }
    for (const id of added) {
      const pos = meta.get(id)?.element_type ?? 0;
      const arr = addedByPos.get(pos) ?? [];
      arr.push(id);
      addedByPos.set(pos, arr);
    }
    // Within each position, sort both sides by FPL price descending and
    // pair index-by-index. So the most expensive OUT is paired with the
    // most expensive IN, the cheapest OUT with the cheapest IN, etc.
    // This makes the per-pair labels read intuitively as value-tier
    // swaps (premium ↔ premium, fodder ↔ fodder) rather than arbitrary
    // FPL transfer-log order, which is especially important on WC where
    // bench-fodder swaps (e.g. Marshall) shouldn't get visually paired
    // with premium starters (e.g. Watkins). The TOTAL is invariant under
    // any pairing — this only affects per-pair labels and tooltips.
    const byPriceDesc = (a: number, b: number): number =>
      (meta.get(b)?.now_cost ?? 0) - (meta.get(a)?.now_cost ?? 0);
    const baseEntry =
      realForGw[0]?.entry_id ?? byGwRaw.get(gw)?.[0]?.entry_id ?? 0;
    for (const [pos, outs] of removedByPos) {
      const ins = addedByPos.get(pos) ?? [];
      outs.sort(byPriceDesc);
      ins.sort(byPriceDesc);
      const len = Math.min(outs.length, ins.length);
      for (let i = 0; i < len; i += 1) {
        result.push({
          entry_id: baseEntry,
          gw,
          in_element: ins[i] as number,
          out_element: outs[i] as number,
          in_cost: 0,
          out_cost: 0,
        });
      }
    }
  }
  return result.sort((a, b) => a.gw - b.gw);
};

// ----------------------------------------------------------------------------
// Public entry point.
// ----------------------------------------------------------------------------

export const getManagerTransfers = async (
  entryId: number,
  startGw: number,
  endGw: number,
  options: ManagerTransfersOptions = {},
): Promise<ManagerTransfersResponse> => {
  const includeRank = options.includeRank ?? true;
  // Three parallel data sources:
  //   1. resolveTransfers — FPL transfers log, persisted + cached.
  //   2. fetchEntryHistory — chips played per GW + per-GW hits cost +
  //      points_on_bench. Single HTTP call (also dedup'd via the
  //      cachedManagerJson 5-min TTL upstream).
  //   3. resolvePicks — full XV per GW. Shared in-flight with the
  //      comparison & team-impact endpoints, so the picks fetches
  //      happen once across the My Trends panel.
  // Keep the main picks request identical across sections for de-duplication.
  const requiredPicksStart = startGw;
  const requiredPicksRange: number[] = [];
  for (let g = requiredPicksStart; g <= endGw; g += 1) {
    requiredPicksRange.push(g);
  }

  const [resolved, history, resolvedRequiredPicks, historicalPicks] =
    await Promise.all([
      resolveTransfers(entryId),
      fetchLiveManagerHistory(entryId),
      resolvePicks(entryId, requiredPicksRange),
      startGw > 1
        ? readPersistedPicks(entryId, 1, startGw - 1)
        : Promise.resolve([]),
    ]);
  const allFhGws = new Set(
    history.chips.filter((c) => c.name === "freehit").map((c) => c.event),
  );
  const baselineByGw = new Map<number, number>();
  for (const gw of allFhGws) {
    if (gw < startGw || gw > endGw) continue;
    let baseline = gw - 1;
    while (allFhGws.has(baseline)) baseline--;
    if (baseline >= 1) baselineByGw.set(gw, baseline);
  }
  // Resolve the permanent squad even when the displayed range begins
  // on the Free Hit, or follows another Free Hit in the previous GW.
  const baselineGws = [...new Set(baselineByGw.values())].filter(
    (gw) => gw < startGw,
  );
  const baseline = baselineGws.length
    ? await resolvePicks(entryId, baselineGws)
    : null;
  const baselineSubs = new Map([
    ...(baseline?.substitutions ?? []),
    ...(resolvedRequiredPicks.substitutions ?? []),
  ]);
  const resolvedPicks = {
    picks: [
      ...historicalPicks.filter((p) => !baselineGws.includes(p.gw)),
      ...(baseline?.picks ?? []),
      ...resolvedRequiredPicks.picks,
    ],
    incomplete: resolvedRequiredPicks.incomplete || !!baseline?.incomplete,
  };

  const inRange = resolved.rows.filter(
    (t: TransferRow) => t.gw >= startGw && t.gw <= endGw && !allFhGws.has(t.gw),
  );

  // Build per-GW chip + hits lookup from the FPL history payload.
  // `history.chips` lists every chip played; `history.current` has per-GW
  // event_transfers_cost. NOTE: we do NOT use history.points_on_bench
  // for Bench Boost — FPL zeroes that field when BB is active because
  // the bench has been "activated" into the score. We compute the BB
  // bonus ourselves below from the picks + per-round points.
  type GwMeta = { chip: ActiveChip; hits_cost: number; bench_points: number };
  const gwMeta = new Map<number, GwMeta>();
  for (const ev of history.current ?? []) {
    if (ev.event >= startGw && ev.event <= endGw) {
      gwMeta.set(ev.event, {
        chip: null,
        hits_cost: ev.event_transfers_cost ?? 0,
        bench_points: 0, // filled in for BB GWs after perRound is fetched
      });
    }
  }
  for (const c of history.chips ?? []) {
    const existing = gwMeta.get(c.event);
    if (existing) existing.chip = c.name as ActiveChip;
  }

  const finalXv = buildFinalXvMap(resolvedPicks.picks);

  // Exclude intermediate transfers reversed before the deadline.
  const realTransfers = netTransfers(inRange).filter((t) => {
    const xv = finalXv.get(t.gw);
    return xv ? xv.has(t.in_element) : false;
  });

  const fhGws = new Set<number>();
  const wcGws = new Set<number>();
  for (const [gw, m] of gwMeta) {
    if (m.chip === "freehit") fhGws.add(gw);
    if (m.chip === "wildcard") wcGws.add(gw);
  }
  const eventByGw = new Map<number, TransferImpactEvent>();

  // Pre-fetch metadata for every player that could appear in display.
  // Includes both transfer-IN/OUT players and prev/curr XV members of
  // FH/WC GWs (initial-squad players never transferred IN otherwise).
  // Per-round points only need the displayed set, but we widen it here
  // to keep the two fetches parallel; the cost of a few extra rows is
  // negligible.
  // Identify Bench Boost GWs so we can include the bench players in
  // the player-data widening — needed to compute the BB bonus.
  const bbGws = new Set<number>();
  for (const [gw, m] of gwMeta) if (m.chip === "bboost") bbGws.add(gw);

  const widenedIds = new Set<number>();
  for (const p of resolvedRequiredPicks.picks) widenedIds.add(p.element_id);
  for (const t of realTransfers) {
    widenedIds.add(t.in_element);
    widenedIds.add(t.out_element);
  }
  for (const gw of [...fhGws, ...wcGws]) {
    for (const id of finalXv.get(gw - 1) ?? []) widenedIds.add(id);
    for (const id of finalXv.get(gw) ?? []) widenedIds.add(id);
  }
  for (const baseline of baselineByGw.values()) {
    for (const id of finalXv.get(baseline) ?? []) widenedIds.add(id);
  }
  for (const gw of bbGws) {
    for (const id of finalXv.get(gw) ?? []) widenedIds.add(id);
  }

  // Include chips that have no permanent transfers, even before the first sale.
  const minTransferGw = Math.min(
    endGw,
    ...realTransfers.map((t) => t.gw),
    ...fhGws,
    ...bbGws,
  );

  const emptyRankContext = {
    user_range_points: 0,
    stratum: null,
    comparison_band_by_gw: new Map(),
    stratum_avg_range_points: null,
    rank_per_point: null,
    user_overall_total: null,
    estimator: null,
  };

  const appearances = new Map<string, Appearance>();
  const [meta, perRound, rankStats, rankContext, deadlines] = await Promise.all(
    [
      fetchFootballerMeta(Array.from(widenedIds)),
      fetchHistoryPointsByRound(
        Array.from(widenedIds),
        minTransferGw,
        endGw,
        appearances,
      ),
      includeRank
        ? fetchPlayerGwRankStats(Array.from(widenedIds), minTransferGw, endGw)
        : Promise.resolve(new Map<string, PlayerGwRankStat>()),
      includeRank
        ? resolveRankImpactContext(entryId, startGw, endGw, history)
        : Promise.resolve(emptyRankContext),
      prisma.events.findMany({
        where: { id: { gte: minTransferGw, lte: endGw } },
        select: { id: true, deadline_time_epoch: true, data_checked: true },
      }),
    ],
  );

  // Compute the actual Bench Boost bonus per GW: the sum of raw history
  // points scored by the user's bench (positions 12-15) in that GW.
  // This is what BB added to their score on top of the starting XI.
  // We can't read this from FPL's history.points_on_bench because it's
  // zeroed out when BB is active.
  for (const gw of bbGws) {
    const benchPicks = resolvedPicks.picks.filter(
      (p) => p.gw === gw && p.position >= 12 && p.position <= 15,
    );
    let benchPts = 0;
    for (const p of benchPicks) {
      benchPts += perRound.get(`${p.element_id}:${gw}`) ?? 0;
    }
    const m = gwMeta.get(gw);
    if (m) m.bench_points = benchPts;
  }

  // Collapse WC intra-GW chains using the prev/curr XV diff — this
  // is what we iterate to build pairs. Normal GWs pass through. The
  // `inRange` raw log (un-ghost-filtered) is consulted for ordering
  // hints so the canonical XV diff doesn't lose its visual order.
  const displayTransfers = collapseChainTransfers(
    realTransfers,
    inRange,
    finalXv,
    meta,
    wcGws,
  );

  // Build the next-OUT lookup from the FULL transfer log so we can
  // surface sales that happen past endGw on the "Sold in GW X" badge.
  // The window-end calc still caps at endGw; the badge does not.
  const permanent = netTransfers(
    resolved.rows.filter((t) => !allFhGws.has(t.gw)),
  );
  const nextOutGwMap = buildNextOutGwMap(permanent, allFhGws);
  const forecasts =
    displayTransfers.length || fhGws.size
      ? await projectionsByWeek(deadlines)
      : new Map<number, Map<number, number>>();
  const windows = displayTransfers.map((t) => {
    const sale = nextOutGwMap.get(t.in_element + ":" + t.gw);
    const repurchase = permanent.find(
      (move) => move.gw > t.gw && move.in_element === t.out_element,
    )?.gw;
    const end = Math.min(
      endGw,
      (sale ?? Infinity) - 1,
      (repurchase ?? Infinity) - 1,
    );
    return { t, sale, end, weeks: [] as TransferWeek[] };
  });
  for (let gw = minTransferGw; gw <= endGw; gw++) {
    const active = windows.filter((w) => w.t.gw <= gw && w.end >= gw);
    if (!active.length) continue;
    const moves = new Map(active.map(({ t }) => [t.in_element, t.out_element]));
    const picks = resolvedRequiredPicks.picks
      .filter((p) => p.gw === gw)
      .map((p) => ({
        element: p.element_id,
        position: p.position,
        multiplier: p.multiplier,
        captain: p.is_captain,
        vice: p.is_vice,
      }));
    const players = new Map<number, ReplayPlayer>();
    const checked = deadlines.find((e) => e.id === gw)?.data_checked ?? false;
    for (const id of [...picks.map((p) => p.element), ...moves.values()]) {
      const key = id + ":" + gw;
      const stats = appearances.get(key) ?? {
        minutes: 0,
        can_auto_sub_in: false,
        can_auto_sub_out: checked,
      };
      players.set(id, {
        ...stats,
        element_type: meta.get(id)?.element_type ?? null,
        total_points: perRound.get(key) ?? 0,
      });
    }
    const automaticSubs = resolvedRequiredPicks.substitutions?.get(gw);
    const actual = picks.reduce(
      (sum, p) => sum + p.multiplier * players.get(p.element)!.total_points,
      0,
    );
    const verified =
      !checked ||
      actual === history.current.find((h) => h.event === gw)?.points;
    const rows =
      verified && !allFhGws.has(gw) && automaticSubs
        ? describeWeek(
            gw,
            {
              players,
              picks,
              automaticSubs,
              projections: forecasts.get(gw) ?? new Map(),
              chip: gwMeta.get(gw)?.chip ?? null,
            },
            moves,
            meta,
          )
        : null;
    for (const w of active) {
      w.weeks.push(
        rows?.get(w.t.in_element) ?? {
          gw,
          status: allFhGws.has(gw) ? "freehit" : "unavailable",
          out: null,
          into: null,
          net: null,
        },
      );
    }
  }

  const ensureEvent = (gw: number): TransferImpactEvent => {
    let ev = eventByGw.get(gw);
    if (!ev) {
      const m = gwMeta.get(gw);
      ev = {
        gw,
        pairs: [],
        free_hit: null,
        gross_net_points: 0,
        hits_cost: m?.hits_cost ?? 0,
        combined_net_points: 0,
        gross_rank_impact: null,
        hits_rank_impact: rankImpactForPoints(
          rankContext,
          -(m?.hits_cost ?? 0),
        ),
        combined_rank_impact: null,
        chip: m?.chip ?? null,
        bench_boost_points: m?.chip === "bboost" ? (m.bench_points ?? 0) : null,
      };
      eventByGw.set(gw, ev);
    }
    return ev;
  };

  for (const gw of fhGws) {
    const baselineGw = baselineByGw.get(gw);
    const finalized = deadlines.find((e) => e.id === gw)?.data_checked ?? false;
    const impact =
      baselineGw === undefined
        ? null
        : freeHitImpact(gw, resolvedPicks.picks, meta, perRound, {
            baselineGw,
            baselineSubs: baselineSubs.get(baselineGw),
            appearances,
            projections: forecasts.get(gw) ?? new Map(),
            officialPoints: history.current.find((h) => h.event === gw)?.points,
            finalized,
          });
    if (!impact) {
      resolvedPicks.incomplete = true;
      continue;
    }
    const ev = ensureEvent(gw);
    ev.free_hit = impact;
    ev.gross_net_points = impact.actual.total - impact.regular.total;
  }

  for (const { t, sale: nextOutGw, end: windowEnd, weeks } of windows) {
    const scored = weeks.filter((w) => w.net !== null);
    const inPts = scored.reduce((sum, w) => sum + w.into!.total, 0);
    const outPts = scored.reduce((sum, w) => sum + w.out!.total, 0);
    const benchRole = (side: "out" | "into") =>
      scored.length >= 2 &&
      scored.filter((w) => w[side]!.reason === "bench").length >
        scored.length * 0.75;
    const inBenchRole = benchRole("into"),
      outBenchRole = benchRole("out");
    const outPointsApproximated = weeks.some(
      (w) =>
        w.status === "partial" ||
        w.status === "slots" ||
        w.status === "unavailable",
    );
    const inAvgOwnershipPct = avgOwnershipPctInWindow(
      rankStats,
      t.in_element,
      t.gw,
      windowEnd,
      allFhGws,
    );
    // Ownership averages are context only; transfer rank is point-based.
    const outAvgOwnershipPct = avgOwnershipPctInWindow(
      rankStats,
      t.out_element,
      t.gw,
      windowEnd,
      allFhGws,
    );
    const netPoints = inPts - outPts;
    const inTransferRankImpact = rankImpactForPoints(rankContext, inPts);
    const outTransferRankImpact = rankImpactForPoints(rankContext, -outPts);
    const pairRankImpact = rankImpactForPoints(rankContext, netPoints);
    const pair: TransferImpactPair = {
      weeks,
      player_in: toPlayer(
        t.in_element,
        meta.get(t.in_element),
        inPts,
        inBenchRole,
        weeks.some((w) => w.status === "unavailable"),
        inTransferRankImpact,
        inAvgOwnershipPct,
      ),
      player_out: toPlayer(
        t.out_element,
        meta.get(t.out_element),
        outPts,
        outBenchRole,
        outPointsApproximated,
        outTransferRankImpact,
        outAvgOwnershipPct,
      ),
      net_points: netPoints,
      net_rank_impact: pairRankImpact,
      in_sold_gw: nextOutGw ?? null,
    };
    const ev = ensureEvent(t.gw);
    ev.pairs.push(pair);
    ev.gross_net_points += pair.net_points;
  }

  for (const gw of bbGws) ensureEvent(gw);
  for (const ev of eventByGw.values()) {
    ev.combined_net_points = ev.gross_net_points - ev.hits_cost;
    ev.gross_rank_impact = rankImpactForPoints(
      rankContext,
      ev.gross_net_points,
    );
    ev.combined_rank_impact = rankImpactForPoints(
      rankContext,
      ev.combined_net_points,
    );
  }

  const events = Array.from(eventByGw.values()).sort((a, b) => b.gw - a.gw);

  // Allocate the non-linear range movement chronologically so the event
  // impacts add back to the headline total. Pair/gross/hit values remain
  // isolated counterfactuals; combined_rank_impact is the event's marginal
  // contribution after earlier GWs in the selected range.
  if (
    rankContext.estimator !== null &&
    rankContext.user_overall_total !== null
  ) {
    let cumulativePoints = 0;
    let previousImpact = 0;
    for (const event of [...events].sort((a, b) => a.gw - b.gw)) {
      cumulativePoints += event.combined_net_points;
      const cumulativeImpact = rankContext.estimator.impactForExcess(
        rankContext.user_overall_total,
        cumulativePoints,
      );
      event.combined_rank_impact = cumulativeImpact - previousImpact;
      previousImpact = cumulativeImpact;
    }
  }

  // Headline total INCLUDES Free Hit / Wildcard events. The points
  // they generated (or cost) are real and should be visible in the
  // overall figure — a successful WC that gained 80 pts shouldn't
  // be invisible in the headline. Total transfer COUNT, however, only
  // counts real transfers (FPL's `event_transfers` is 0 for chip
  // GWs by design, and the "How you compare" table uses that count).
  const totalNet = events.reduce((acc, ev) => acc + ev.combined_net_points, 0);
  const totalRank = rankImpactForPoints(rankContext, totalNet);
  const transferCount = displayTransfers.filter((t) => !wcGws.has(t.gw)).length;

  // FPL's public entry history exposes transfers made and hit cost, but
  // not the exact FT bank at the start of the GW. The authenticated
  // `/my-team` endpoint has live transfer state, but it is not public and
  // not historical. We therefore expose `used` only and leave `available`
  // null so the UI never invents a denominator.
  const fullChipByGw = new Map<number, ActiveChip>();
  for (const c of history.chips ?? []) {
    fullChipByGw.set(c.event, c.name as ActiveChip);
  }
  const sortedHistory = [...(history.current ?? [])].sort(
    (a, b) => a.event - b.event,
  );
  const freeTransfers: FreeTransferState[] = [];
  for (const ev of sortedHistory) {
    if (ev.event > endGw) break;
    const chipName = fullChipByGw.get(ev.event);
    const isChip = chipName === "wildcard" || chipName === "freehit";
    const used = isChip ? 0 : (ev.event_transfers ?? 0);
    if (ev.event >= startGw) {
      freeTransfers.push({ gw: ev.event, used, available: null });
    }
  }

  return {
    entry_id: entryId,
    start_gw: startGw,
    end_gw: endGw,
    events,
    total_transfers: transferCount,
    total_net_points: totalNet,
    total_rank_impact: totalRank,
    // Avg-per-transfer was always null; the totalNet now includes
    // chip-event gains/losses (which aren't "transfers" per se), so
    // dividing by transferCount would be a misleading mix. Kept the
    // field for response-shape compat but always reports null.
    avg_net_per_transfer: null,
    free_transfers: freeTransfers,
    incomplete: resolved.incomplete,
    notes: {
      rank_per_point: rankContext.rank_per_point,
      stratum_avg_range_points: rankContext.stratum_avg_range_points,
      fallback_used: rankContext.stratum === null,
      incomplete_picks: resolvedPicks.incomplete,
    },
  };
};

// Thin wrapper used by the comparison endpoint so the "Avg pts / transfer"
// row's user value matches the Transfer Impact section's headline. Both
// run through the same ghost-filter / multiplier-aware / hits-subtracted
// calculation in getManagerTransfers above. Kept as a separate exported
// function (rather than duplicating logic) so any future tweaks to the
// metric automatically reflect in both places.
export type UserTransferNet = {
  total_net: number;
  total_count: number;
  incomplete: boolean;
};

export const computeUserTransferNet = async (
  entryId: number,
  startGw: number,
  endGw: number,
): Promise<UserTransferNet> => {
  const resp = await getManagerTransfers(entryId, startGw, endGw, {
    includeRank: false,
  });
  return {
    total_net: resp.total_net_points,
    total_count: resp.total_transfers,
    incomplete: resp.incomplete,
  };
};
