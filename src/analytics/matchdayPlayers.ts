import { currentBenchmarks } from "./store.js";
import type { MatchdayPlayer } from "./model.js";

export const matchdayPlayers = (
  start: number,
  end: number,
  ids?: readonly number[],
): Array<MatchdayPlayer & { gw: number; ranked_count: number }> => {
  const snapshots = currentBenchmarks()?.snapshots;
  if (!snapshots) return [];
  const wanted = ids && new Set(ids);
  return [...snapshots.values()].flatMap((snapshot) =>
    snapshot.gw < start || snapshot.gw > end
      ? []
      : (snapshot.matchday?.players ?? [])
          .filter((player) => !wanted || wanted.has(player.element))
          .map((player) => ({
            ...player,
            gw: snapshot.gw,
            ranked_count: snapshot.population,
          })),
  );
};
