import assert from "node:assert/strict";
import { test } from "node:test";
import { projectLineup } from "./matchdayScoring.js";
import type { MatchdayPlayer, SquadPick } from "./model.js";

const types = [1, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 1, 3, 2, 2];
const picks: SquadPick[] = types.map((_, index) => ({
  element: index + 1,
  position: index + 1,
  multiplier: index === 1 ? 2 : index < 11 ? 1 : 0,
  captain: index === 1,
  vice: index === 5,
}));

const playerFeed = (missing: readonly number[]): Map<number, MatchdayPlayer> =>
  new Map(
    types.map((type, index) => {
      const element = index + 1;
      const absent = missing.includes(element);
      return [
        element,
        {
          element,
          element_type: type,
          total_points: absent ? 0 : 2,
          selected: 0,
          goals: 0,
          assists: 0,
          clean_sheets: 0,
          goals_conceded: 0,
          defensive_contribution: 0,
          saves: 0,
          bonus: 0,
          minutes: absent ? 0 : 90,
          can_auto_sub_out: absent,
          can_auto_sub_in: !absent,
        },
      ];
    }),
  );

void test("projects eligible substitutes in bench order and promotes the vice-captain", () => {
  const results = projectLineup(picks, playerFeed([2, 5]), "3xc");
  assert.equal(results.find((row) => row.element === 2)?.multiplier, 0);
  assert.equal(results.find((row) => row.element === 5)?.multiplier, 0);
  assert.equal(results.find((row) => row.element === 6)?.multiplier, 3);
  assert.equal(results.find((row) => row.element === 13)?.multiplier, 1);
  assert.equal(results.find((row) => row.element === 14)?.multiplier, 1);
  assert.equal(results.find((row) => row.element === 15)?.multiplier, 0);
});

void test("retains a captain whose fixtures are still pending and scores bench boost", () => {
  const players = playerFeed([2]);
  players.get(2)!.can_auto_sub_out = false;
  const result = projectLineup(picks, players, "bboost");
  assert.equal(result.find((row) => row.element === 2)?.multiplier, 2);
  assert.equal(result.filter((row) => row.multiplier > 0).length, 15);
});
