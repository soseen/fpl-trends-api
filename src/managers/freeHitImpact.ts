import type { PickRow } from "./resolvePicks.js";
import type { PointsByRound } from "./transferImpactCalc.js";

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
};

type Lineup = { players: LineupPlayer[]; total: number };

export type FreeHitImpact = {
  regular: Lineup;
  actual: Lineup;
  promoted_ids: number[];
};

const minimum = [0, 1, 3, 2, 1];
const maximum = [0, 1, 5, 5, 3];

const validXI = (players: LineupPlayer[]): boolean =>
  players.length === 11 &&
  [1, 2, 3, 4].every((type) => {
    const count = players.filter((p) => p.element_type === type).length;
    return count >= minimum[type]! && count <= maximum[type]!;
  });

const lineup = (players: LineupPlayer[]): Lineup => ({
  players: players.sort((a, b) => a.element_type - b.element_type),
  total: players.reduce((sum, player) => sum + player.points, 0),
});

// Use the scoring XI after substitutions. Bench Boost scores all 15, so
// only its first eleven slots represent the manager's regular lineup.
const starters = (squad: PickRow[]): PickRow[] => {
  const scoring = squad.filter((p) => p.multiplier > 0);
  return scoring.length === 15 ? squad.slice(0, 11) : scoring;
};

export const freeHitImpact = (
  gw: number,
  picks: readonly PickRow[],
  meta: ReadonlyMap<number, PlayerMeta>,
  points: PointsByRound,
): FreeHitImpact | null => {
  const squad = (week: number) =>
    picks.filter((p) => p.gw === week).sort((a, b) => a.position - b.position);
  const previous = squad(gw - 1);
  const current = squad(gw);
  for (const team of [previous, current]) {
    if (
      team.length !== 15 ||
      new Set(team.map((p) => p.element_id)).size !== 15
    )
      return null;
  }

  // Both XIs use the chip week's base points. Captaincy is separate.
  const score = ({ element_id: id }: PickRow): LineupPlayer => {
    const player = meta.get(id);
    return {
      player_id: id,
      code: player?.code ?? 0,
      web_name: player?.web_name ?? `#${id}`,
      team_code: player?.team_code ?? 0,
      element_type: player?.element_type ?? 0,
      points: points.get(`${id}:${gw}`) ?? 0,
    };
  };
  const regular = starters(previous).map(score);
  const actual = starters(current).map(score);
  if (!validXI(regular) || !validXI(actual)) return null;

  // Keep all starters common to both squads, including players promoted
  // from the previous bench. For each promotion, drop the lowest scorer
  // whose removal preserves a legal XI. Break ties in previous pick order.
  const locked = new Set(actual.map((p) => p.player_id));
  const promoted: number[] = [];
  for (const pick of previous) {
    if (
      !locked.has(pick.element_id) ||
      regular.some((p) => p.player_id === pick.element_id)
    )
      continue;
    const incoming = score(pick);
    let weakest = -1;
    for (const [i, player] of regular.entries()) {
      if (locked.has(player.player_id)) continue;
      const candidate = [...regular];
      candidate[i] = incoming;
      if (
        validXI(candidate) &&
        (weakest === -1 || player.points < regular[weakest]!.points)
      )
        weakest = i;
    }
    if (weakest === -1) return null;
    regular[weakest] = incoming;
    promoted.push(incoming.player_id);
  }
  return {
    regular: lineup(regular),
    actual: lineup(actual),
    promoted_ids: promoted,
  };
};
