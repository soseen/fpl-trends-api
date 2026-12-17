import type { MatchdayPlayer, SquadPick } from "./model.js";

type LivePlayers = ReadonlyMap<
  number,
  Pick<
    MatchdayPlayer,
    "minutes" | "element_type" | "can_auto_sub_in" | "can_auto_sub_out"
  >
>;

// FPL reports whether a player's fixtures are settled enough to substitute
// them. An unplayed fixture must leave the starter and captain in place.
export const projectLineup = (
  picks: readonly SquadPick[],
  players: LivePlayers,
  chip: string | null,
  onSubstitution?: (out: number, into: number) => void,
): SquadPick[] => {
  const type = (pick: SquadPick) => players.get(pick.element)?.element_type;
  const ordered = [...picks].sort((a, b) => a.position - b.position);
  const starting = ordered.slice(0, 11);
  if (starting.length !== 11 || ordered.some((pick) => !type(pick)))
    return [...picks];

  const playing = new Set(
    (chip === "bboost" ? ordered : starting).map((pick) => pick.element),
  );
  if (chip !== "bboost") {
    const floor = new Map([
      [1, 1],
      [2, 3],
      [3, 2],
      [4, 1],
    ]);
    const counts = new Map<number, number>();
    for (const pick of starting) {
      const position = type(pick)!;
      counts.set(position, (counts.get(position) ?? 0) + 1);
    }
    for (const bench of ordered.slice(11)) {
      const stats = players.get(bench.element);
      if (!(stats?.can_auto_sub_in ?? Boolean(stats?.minutes))) continue;
      const incoming = type(bench)!;
      const outgoing = starting.find((pick) => {
        if (
          !playing.has(pick.element) ||
          !players.get(pick.element)?.can_auto_sub_out
        )
          return false;
        const position = type(pick)!;
        return (
          position === incoming ||
          (position !== 1 &&
            incoming !== 1 &&
            (counts.get(position) ?? 0) > (floor.get(position) ?? 0))
        );
      });
      if (!outgoing) continue;
      const position = type(outgoing)!;
      counts.set(position, (counts.get(position) ?? 0) - 1);
      counts.set(incoming, (counts.get(incoming) ?? 0) + 1);
      playing.delete(outgoing.element);
      playing.add(bench.element);
      onSubstitution?.(outgoing.element, bench.element);
    }
  }

  const intended = ordered.find((pick) => pick.captain);
  const vice = ordered.find((pick) => pick.vice);
  const replacement =
    intended && players.get(intended.element)?.can_auto_sub_out
      ? vice
      : intended;
  const captain =
    replacement && !players.get(replacement.element)?.can_auto_sub_out
      ? replacement
      : undefined;
  return ordered.map((pick) => ({
    ...pick,
    multiplier: !playing.has(pick.element)
      ? 0
      : captain?.element === pick.element
        ? chip === "3xc"
          ? 3
          : 2
        : 1,
  }));
};
