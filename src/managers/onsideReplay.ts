import { projectLineup } from "../analytics/matchdayScoring.js";
import {
  validSquad,
  type MatchdayPlayer,
  type SquadPick,
} from "../analytics/model.js";

export type Forecast = {
  gw: number;
  player_id: number;
  captured_at: string;
  deadline_utc: string;
  onside_xp: number | null;
};

export function forecastsForDeadline(
  rows: readonly Forecast[],
  gw: number,
  deadline: number,
) {
  const values = new Map<number, number>();
  const captured = new Map<number, number>();
  const conflicts = new Set<number>();
  for (const row of rows) {
    const timestamp = Date.parse(row.captured_at);
    if (
      row.gw !== gw ||
      Date.parse(row.deadline_utc) !== deadline ||
      !(timestamp < deadline) ||
      row.onside_xp === null ||
      !Number.isFinite(row.onside_xp)
    )
      continue;
    const last = captured.get(row.player_id);
    if (last === timestamp && values.get(row.player_id) !== row.onside_xp)
      conflicts.add(row.player_id);
    if (last === undefined || last < timestamp) {
      conflicts.delete(row.player_id);
      values.set(row.player_id, row.onside_xp);
      captured.set(row.player_id, timestamp);
    }
  }
  if (conflicts.size)
    throw new Error("Conflicting forecasts at the latest capture time");
  return values;
}

export type ReplayPlayer = Pick<
  MatchdayPlayer,
  | "minutes"
  | "element_type"
  | "can_auto_sub_in"
  | "can_auto_sub_out"
  | "total_points"
>;
export type ReplayWeek = {
  picks: readonly SquadPick[];
  automaticSubs: readonly { element_in: number; element_out: number }[];
  chip: string | null;
  players: ReadonlyMap<number, ReplayPlayer>;
  projections: ReadonlyMap<number, number>;
};

// A single decision, conditional on the other transfers that went through.
// A null result means the comparison cannot be supported for this week.
export function replayTransferWeek(
  week: ReplayWeek,
  bought: number,
  sold: number,
) {
  if (
    [...week.picks.map((p) => p.element), sold].some(
      (id) => !Number.isFinite(week.projections.get(id)),
    )
  )
    return null;
  return replayLineups(week, new Map([[bought, sold]]));
}

export function replayLineups(
  week: ReplayWeek,
  moves: ReadonlyMap<number, number>,
) {
  const { picks, players, chip, projections } = week;
  const retained = new Set(moves.values());
  if (
    chip === "freehit" ||
    !validSquad(picks) ||
    retained.size !== moves.size ||
    picks.some((p) => retained.has(p.element))
  )
    return null;
  const type = (id: number) => players.get(id)?.element_type;
  for (const [bought, sold] of moves)
    if (
      !type(sold) ||
      type(bought) !== type(sold) ||
      !picks.some((p) => p.element === bought)
    )
      return null;
  const original = [...picks]
    .sort((a, b) => a.position - b.position)
    .map((p) => p.element);
  // Reverse FPL's post-match swaps before making any selection decisions.
  for (const sub of week.automaticSubs) {
    const starter = original.indexOf(sub.element_in);
    const reserve = original.indexOf(sub.element_out);
    if (starter < 0 || starter >= 11 || reserve < 11) return null;
    [original[starter], original[reserve]] = [sub.element_out, sub.element_in];
  }

  if (
    [...original, ...retained].some(
      (id) =>
        !type(id) ||
        !Number.isFinite(players.get(id)?.total_points) ||
        players.get(id)?.can_auto_sub_out === undefined ||
        players.get(id)?.can_auto_sub_in === undefined,
    )
  )
    return null;
  const captain = picks.find((p) => p.captain)!.element;
  const vice = picks.find((p) => p.vice)!.element;
  const squad = original.map((id) => moves.get(id) ?? id);
  const xp = (id: number) => projections.get(id) ?? Number.NEGATIVE_INFINITY;
  const allowed = (eleven: number[]) => {
    const count = (position: number) =>
      eleven.filter((id) => type(id) === position).length;
    return count(1) === 1 && count(2) >= 3 && count(3) >= 2 && count(4) >= 1;
  };
  if (!allowed(original.slice(0, 11))) return null;
  // Reverse all open transfers together. Each bench option can take only
  // one spot. Leave choices with missing forecasts in their observed slots.
  // Evaluate the final formation, since two legal changes together may be
  // impossible one at a time. Ties preserve the manager's original choices.
  let bestGain = 0;
  let bestCost = 0;
  let best = [...squad];
  const changed = new Set<number>();
  const choose = (bench: number, gain: number, cost: number) => {
    if (bench === 15) {
      if (
        (gain > bestGain || (gain === bestGain && cost < bestCost)) &&
        allowed(squad.slice(0, 11))
      ) {
        bestGain = gain;
        bestCost = cost;
        best = [...squad];
      }
      return;
    }
    const candidate = squad[bench]!;
    const bought = original[bench]!;
    const eligible =
      projections.has(candidate) &&
      (candidate === bought ||
        (projections.has(bought) && xp(candidate) > xp(bought)));
    if (eligible) {
      for (let i = 0; i < 11; i++) {
        const starter = squad[i]!;
        if (changed.has(i) || starter === captain || !projections.has(starter))
          continue;
        if (!retained.has(starter) && !retained.has(candidate)) continue;
        if ((type(starter) === 1) !== (type(candidate) === 1)) continue;
        const improvement = xp(candidate) - xp(starter);
        if (improvement <= 0) continue;
        changed.add(i);
        squad[i] = candidate;
        squad[bench] = starter;
        // Attribute equal-scoring lineups to the fewest swaps, then prefer
        // like-for-like replacements and the original bench order.
        const penalty =
          100 + (type(starter) === type(candidate) ? 0 : 20) + bench - 11;
        choose(
          bench + 1,
          gain + Math.round(improvement * 10000),
          cost + penalty,
        );
        squad[bench] = candidate;
        squad[i] = starter;
        changed.delete(i);
      }
    }
    choose(bench + 1, gain, cost);
  };
  if (chip !== "bboost") choose(11, 0, 0);
  const starters = best.slice(0, 11);
  const ranked = [...starters].sort((a, b) => xp(b) - xp(a) || a - b);
  const armband = starters.includes(captain)
    ? captain
    : !starters.some((id) => projections.has(id)) && starters.includes(vice)
      ? vice
      : ranked[0]!;
  const deputy =
    starters.includes(vice) && vice !== armband
      ? vice
      : ranked.find((id) => id !== armband)!;
  const intended = best.map((element, index) => ({
    element,
    position: index + 1,
    captain: element === armband,
    vice: element === deputy,
    multiplier: index < 11 ? 1 : 0,
  }));
  const estimatedSubs = new Map<number, number>();
  const estimated = projectLineup(intended, players, chip, (out, into) =>
    estimatedSubs.set(out, into),
  );
  const score = (team: readonly SquadPick[]) => {
    let base = 0;
    let bonus = 0;
    for (const p of team) {
      if (p.multiplier <= 0) continue;
      const points = players.get(p.element)!.total_points;
      base += points;
      bonus += points * (p.multiplier - 1);
    }
    return { base, bonus, total: base + bonus };
  };
  const actualScore = score(picks);
  const estimatedScore = score(estimated);
  return {
    original,
    estimatedSubs,
    intended,
    estimated,
    actualScore,
    estimatedScore,
    baseDelta: actualScore.base - estimatedScore.base,
    captainDelta: actualScore.bonus - estimatedScore.bonus,
    delta: actualScore.total - estimatedScore.total,
    captainEstimated: armband !== captain,
  };
}
