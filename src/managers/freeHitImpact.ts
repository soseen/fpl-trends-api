import { projectLineup } from "../analytics/matchdayScoring.js";
import { validSquad, type SquadPick } from "../analytics/model.js";
import type { PickRow } from "./resolvePicks.js";
import type { Appearance, PointsByRound } from "./transferImpactCalc.js";

type PlayerMeta = {
  code: number | null;
  web_name: string | null;
  team_code: number | null;
  element_type: number | null;
};

type LineupPlayer = {
  player_id: number;
  code: number;
  web_name: string;
  team_code: number;
  element_type: number;
  points: number;
  multiplier?: number;
};

type Lineup = { players: LineupPlayer[]; total: number };

export type FreeHitImpact = {
  regular: Lineup;
  actual: Lineup;
  promoted_ids: number[];
  regular_source?: "onside" | "previous";
};

type Week = {
  projections: ReadonlyMap<number, number>;
  appearances: ReadonlyMap<string, Appearance>;
  baselineGw: number;
  baselineSubs?: readonly { element_in: number; element_out: number }[];
  officialPoints?: number;
  finalized: boolean;
};

const toSquad = (picks: readonly PickRow[], gw: number): SquadPick[] =>
  picks
    .filter((p) => p.gw === gw)
    .sort((a, b) => a.position - b.position)
    .map((p) => ({
      element: p.element_id,
      position: p.position,
      multiplier: p.multiplier,
      captain: p.is_captain,
      vice: p.is_vice,
    }));

// Every candidate is a legal lineup from the permanent squad. Equal
// projections retain the prior selection and original ordering.
const formations = [
  [3, 4, 3],
  [3, 5, 2],
  [4, 3, 3],
  [4, 4, 2],
  [4, 5, 1],
  [5, 2, 3],
  [5, 3, 2],
  [5, 4, 1],
];

function forecastLineup(
  squad: readonly SquadPick[],
  type: (id: number) => number,
  projections: ReadonlyMap<number, number>,
): SquadPick[] {
  const xp = (id: number) => projections.get(id)!;
  const byForecast = (a: SquadPick, b: SquadPick) =>
    xp(b.element) - xp(a.element) || a.position - b.position;
  const ranked = [1, 2, 3, 4].map((pos) =>
    squad.filter((p) => type(p.element) === pos).sort(byForecast),
  );
  let best: SquadPick[] = [];
  let bestPoints = -Infinity;
  let previousStarters = 0;
  for (const formation of formations) {
    const quotas = [1, ...formation];
    if (quotas.some((quota, pos) => ranked[pos]!.length < quota)) continue;
    const xi = ranked
      .flatMap((group, pos) => group.slice(0, quotas[pos]))
      .sort(byForecast);
    const expected = xi.reduce(
      (points, p) => points + xp(p.element),
      xp(xi[0]!.element),
    );
    const retained = xi.filter((p) => p.position <= 11).length;
    if (
      expected > bestPoints + 1e-8 ||
      (Math.abs(expected - bestPoints) <= 1e-8 && retained > previousStarters)
    ) {
      best = xi;
      bestPoints = expected;
      previousStarters = retained;
    }
  }
  if (best.length !== 11) return [];
  const [captain, vice] = best;
  const starters = [...best].sort((a, b) => a.position - b.position);
  const reserves = squad
    .filter((p) => !best.includes(p))
    .sort(
      (a, b) =>
        Number(type(b.element) === 1) - Number(type(a.element) === 1) ||
        byForecast(a, b),
    );
  return [...starters, ...reserves].map((p, i) => ({
    ...p,
    position: i + 1,
    captain: p === captain,
    vice: p === vice,
  }));
}

export const freeHitImpact = (
  gw: number,
  picks: readonly PickRow[],
  meta: ReadonlyMap<number, PlayerMeta>,
  points: PointsByRound,
  week: Week,
): FreeHitImpact | null => {
  const prior = toSquad(picks, week.baselineGw);
  const actual = toSquad(picks, gw);
  if (!validSquad(prior) || !validSquad(actual)) return null;

  // Restore the selected XI and bench order from the last permanent squad.
  for (const sub of week.baselineSubs ?? []) {
    const incoming = prior.find((p) => p.element === sub.element_in);
    const outgoing = prior.find((p) => p.element === sub.element_out);
    if (
      !incoming ||
      !outgoing ||
      incoming.position > 11 ||
      outgoing.position <= 11
    )
      return null;
    [incoming.position, outgoing.position] = [
      outgoing.position,
      incoming.position,
    ];
  }
  prior.sort((a, b) => a.position - b.position);
  const type = (id: number) => meta.get(id)?.element_type ?? 0;
  if ([...prior, ...actual].some((p) => !type(p.element))) return null;

  const complete = prior.every((p) =>
    Number.isFinite(week.projections.get(p.element)),
  );
  const regular = complete
    ? forecastLineup(prior, type, week.projections)
    : prior;
  if (regular.length !== 15) return null;
  if (!complete) {
    // If forecasts are incomplete, keep the last selected XI and bench.
    // The previous captain and vice can only wear the armband from the XI.
    const starters = regular.slice(0, 11);
    const captain =
      starters.find((p) => p.captain) ??
      starters.find((p) => p.vice) ??
      starters[0]!;
    const vice =
      starters.find((p) => p.vice && p !== captain) ??
      starters.find((p) => p !== captain)!;
    for (const pick of regular) {
      pick.captain = pick === captain;
      pick.vice = pick === vice;
    }
  }
  const appearances = new Map(
    [...prior, ...actual].map((p) => [
      p.element,
      {
        element_type: type(p.element),
        ...(week.appearances.get(`${p.element}:${gw}`) ?? {
          minutes: 0,
          can_auto_sub_in: false,
          can_auto_sub_out: week.finalized,
        }),
      },
    ]),
  );
  const scoreXI = (xi: readonly SquadPick[]): Lineup => {
    const players = xi
      .map(({ element: id, multiplier }) => ({
        player_id: id,
        code: meta.get(id)?.code ?? 0,
        web_name: meta.get(id)?.web_name ?? `#${id}`,
        team_code: meta.get(id)?.team_code ?? 0,
        element_type: type(id),
        multiplier,
        points: (points.get(`${id}:${gw}`) ?? 0) * multiplier,
      }))
      .sort((a, b) => a.element_type - b.element_type);
    return {
      players,
      total: players.reduce((total, p) => total + p.points, 0),
    };
  };
  const regularSubs = new Map<number, number>();
  const scored = projectLineup(regular, appearances, null, (out, into) =>
    regularSubs.set(out, into),
  );
  const regularXI = scored
    .slice(0, 11)
    .map(
      (p) => scored.find((s) => s.element === regularSubs.get(p.element)) ?? p,
    );
  const actualSubs = new Map<number, number>();
  if (actual.some((p) => p.position > 11 && p.multiplier > 0)) {
    // During live scoring the resolver updates multipliers but preserves slots.
    projectLineup(actual, appearances, "freehit", (out, into) =>
      actualSubs.set(out, into),
    );
  }
  const actualXI = actual
    .slice(0, 11)
    .map(
      (p) => actual.find((s) => s.element === actualSubs.get(p.element)) ?? p,
    );
  if (actual.some((p) => p.multiplier > 0 && !actualXI.includes(p)))
    return null;
  const actualLineup = scoreXI(actualXI);
  if (
    week.finalized &&
    week.officialPoints !== undefined &&
    actualLineup.total !== week.officialPoints
  )
    return null;

  return {
    regular: scoreXI(regularXI),
    actual: actualLineup,
    promoted_ids: regular
      .slice(0, 11)
      .filter((p) => prior.find((q) => q.element === p.element)!.position > 11)
      .map((p) => p.element),
    regular_source: complete ? "onside" : "previous",
  };
};
