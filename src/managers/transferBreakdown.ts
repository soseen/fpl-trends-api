import type { SquadPick } from "../analytics/model.js";
import { projectLineup } from "../analytics/matchdayScoring.js";
import { replayLineups, type ReplayWeek } from "./onsideReplay.js";

type Meta = {
  web_name: string | null;
  code: number | null;
  team_code: number | null;
};
type Card = {
  id: number;
  name: string;
  code: number;
  team_code: number;
  points: number;
  multiplier: number;
  bonus_only: boolean;
};
type Side = {
  player: Card;
  reason: "bench" | "absent" | "auto" | "lineup" | "started";
  extra: Card[];
  total: number;
  credited_to: string | null;
};
export type TransferWeek = {
  gw: number;
  status: "onside" | "partial" | "slots" | "freehit" | "unavailable";
  out: Side | null;
  into: Side | null;
  net: number | null;
};

export function describeWeek(
  gw: number,
  week: ReplayWeek,
  moves: ReadonlyMap<number, number>,
  meta: ReadonlyMap<number, Meta>,
): Map<number, TransferWeek> {
  const results = new Map<number, TransferWeek>();
  const replay = replayLineups(week, moves);
  if (!replay) return results;
  const { original, intended, estimated, estimatedSubs } = replay;
  const actualSubs = new Map(
    week.automaticSubs.map((s) => [s.element_out, s.element_in]),
  );
  // A provisional matchday can project substitutions without reordering picks.
  if (
    week.picks.some((p) => p.position > 11 && p.multiplier > 0) &&
    week.chip !== "bboost"
  ) {
    projectLineup(week.picks, week.players, week.chip, (out, into) =>
      actualSubs.set(out, into),
    );
  }
  const card = (id: number, multiplier: number, bonusOnly = false): Card => {
    const player = meta.get(id);
    return {
      id,
      name: player?.web_name ?? "#" + id,
      code: player?.code ?? 0,
      team_code: player?.team_code ?? 0,
      multiplier,
      bonus_only: bonusOnly,
      points: week.players.get(id)!.total_points * Math.max(1, multiplier),
    };
  };
  const covered = [...original, ...moves.values()].filter((id) =>
    week.projections.has(id),
  ).length;
  const status =
    covered === 0
      ? "slots"
      : covered === original.length + moves.size
        ? "onside"
        : "partial";
  const actualStarters = new Set(original.slice(0, 11));
  const modelStarters = new Set(
    intended.filter((p) => p.position <= 11).map((p) => p.element),
  );
  function side(
    id: number,
    picks: readonly SquadPick[],
    starters: Set<number>,
  ): Side {
    const multiplier = picks.find((p) => p.element === id)!.multiplier;
    const started = starters.has(id);
    const reason = multiplier
      ? !started && week.chip !== "bboost"
        ? "auto"
        : "started"
      : started
        ? "absent"
        : "bench";
    const player = card(id, multiplier);
    return { player, reason, extra: [], total: 0, credited_to: null };
  }
  for (const [bought, sold] of moves) {
    results.set(bought, {
      gw,
      status,
      into: side(bought, week.picks, actualStarters),
      out: side(sold, estimated, modelStarters),
      net: 0,
    });
  }
  // Match by deadline slot first. A substitute may also be another transfer's
  // main player. Give the starter's slot priority so the two never both score.
  const soldFor = new Map([...moves].map(([buy, sell]) => [sell, buy]));
  const slots = original
    .slice(0, week.chip === "bboost" ? 15 : 11)
    .map((actual, index) => {
      const modeled = intended[index]!.element;
      const into = actualSubs.get(actual) ?? actual;
      const out = estimatedSubs.get(modeled) ?? modeled;
      const bought = moves.has(actual)
        ? actual
        : (soldFor.get(modeled) ?? (moves.has(into) ? into : soldFor.get(out)));
      return { into, out, bought };
    });
  const armband = week.picks.find((p) => p.captain)!.element;
  const captainOwner = results.has(armband)
    ? armband
    : slots.find((slot) => slot.into === armband)?.bought;
  const shared = new Set(
    week.picks
      .filter(
        (p) =>
          p.multiplier > 0 &&
          estimated.some((e) => e.element === p.element && e.multiplier > 0),
      )
      .map((p) => p.element),
  );
  const affected = slots.filter((slot) => slot.bought !== undefined);
  const defaultOwner = affected[0]?.bought ?? moves.keys().next().value!;
  function assign(
    key: "into" | "out",
    team: readonly SquadPick[],
    other: readonly SquadPick[],
  ) {
    const otherKey = key === "into" ? "out" : "into";
    const owner = new Map<number, number>();
    for (const slot of slots) {
      const id = slot[key];
      const pick = team.find((p) => p.element === id)!;
      if (!pick.multiplier) continue;
      const common = shared.has(id);
      const bonus = common
        ? pick.multiplier -
          (other.find((p) => p.element === id)?.multiplier ?? 0)
        : 0;
      // A shared starter contributes only a changed armband. If the identical
      // substitute filled this very slot on both sides, show both equal scores.
      const identical = slot.bought !== undefined && id === slot[otherKey];
      if (common && !identical && bonus <= 0) continue;
      const bonusOnly = common && !identical;
      const bought =
        (bonusOnly ? captainOwner : slot.bought) ?? slot.bought ?? defaultOwner;
      const target = results.get(bought)![key]!;
      const contribution = card(
        id,
        bonusOnly ? bonus : pick.multiplier,
        bonusOnly,
      );
      if (id !== target.player.id) {
        target.extra.push(contribution);
        if (!bonusOnly && slot.bought === undefined) target.reason = "lineup";
      }
      owner.set(id, bought);
      target.total += contribution.points;
    }
    for (const [bought, row] of results) {
      const target = row[key]!;
      const credit = owner.get(target.player.id);
      if (credit !== undefined && credit !== bought) {
        target.credited_to = results.get(credit)![key]!.player.name;
        if (target.extra.some((p) => !p.bonus_only)) target.reason = "bench";
      }
    }
  }
  assign("into", week.picks, estimated);
  assign("out", estimated, week.picks);
  let net = 0;
  for (const row of results.values()) {
    row.net = row.into!.total - row.out!.total;
    net += row.net;
  }
  if (net !== replay.delta)
    throw new Error("Transfer rows do not reconcile with the scoring lineups");
  return results;
}
