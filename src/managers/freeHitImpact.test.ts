import assert from "node:assert/strict";
import { test } from "node:test";
import type { PickRow } from "./resolvePicks.js";
import { freeHitImpact } from "./freeHitImpact.js";

// GW13 and GW14 public picks in position order. GW14 had a different
// captain, four shared starters and high-scoring defenders on the bench.
const regular = [
  1, 112, 356, 362, 40, 68, 480, 368, 346, 411, 166, 497, 124, 115, 504,
];
const actual = [
  385, 449, 60, 566, 330, 453, 68, 426, 166, 411, 346, 567, 4, 53, 212,
];
const squad = (ids: number[], gw: number): PickRow[] =>
  ids.map((element_id, i) => {
    const is_captain = element_id === (gw === 13 ? 411 : 346);
    return {
      entry_id: 18885,
      gw,
      element_id,
      position: i + 1,
      multiplier: i >= 11 ? 0 : is_captain ? 2 : 1,
      is_captain,
      is_vice: i === 3,
    };
  });
const picks = [...squad(regular, 13), ...squad(actual, 14)];
const meta = new Map<
  number,
  { code: number; web_name: string; element_type: number; team_code: number }
>();
const points = new Map<string, number>();
const record = (ids: number[], types: string, scores: number[]) =>
  ids.forEach((id, i) => {
    meta.set(id, {
      code: id + 1000,
      web_name: String(id),
      element_type: Number(types[i]),
      team_code: 1,
    });
    points.set(`${id}:14`, scores[i]!);
  });
record(
  regular,
  "122233334441322",
  [3, 2, 1, 1, 3, 2, 3, 2, 13, 6, 1, 0, 3, 6, 9],
);
record(
  actual,
  "122223334441233",
  [2, 2, 1, 1, 2, 2, 2, 16, 1, 6, 13, 2, 10, 1, 0],
);

void test("GW14 compares only the two scoring XIs at base points", () => {
  const result = freeHitImpact(
    14,
    picks,
    meta,
    new Map([...points, ["1:13", 99]]),
  );
  assert.ok(result);
  assert.deepEqual(
    result.regular.players.map((p) => p.player_id),
    regular.slice(0, 11),
  );
  assert.deepEqual(
    result.actual.players.map((p) => p.player_id),
    actual.slice(0, 11),
  );
  assert.deepEqual(result.promoted_ids, []);
  assert.equal(result.actual.players[0]?.code, 1385);
  assert.equal(result.regular.total, 37);
  assert.equal(result.actual.total, 48);
});

void test("promotes a shared forward over the lowest eligible scorer, protecting shared players and three defenders", () => {
  const prior = regular.map((id) => (id === 346 ? 124 : id === 124 ? 346 : id));
  const scores = new Map(points);
  scores.set("124:14", 8);
  const result = freeHitImpact(
    14,
    [...squad(prior, 13), ...squad(actual, 14)],
    meta,
    scores,
  );
  assert.ok(result);
  assert.deepEqual(result.promoted_ids, [346]);
  const ids = result.regular.players.map((p) => p.player_id);
  assert.equal(ids.length, 11);
  assert.ok(ids.includes(346) && ids.includes(166) && ids.includes(356));
  assert.ok(!ids.includes(368));
  assert.equal(result.regular.total, 43);
});

void test("promotions can include a goalkeeper and a defender after a Bench Boost", () => {
  const prior = squad(regular, 13).map((p) => ({ ...p, multiplier: 1 }));
  const current = actual.map((id) => (id === 385 ? 497 : id === 60 ? 504 : id));
  const result = freeHitImpact(
    14,
    [...prior, ...squad(current, 14)],
    meta,
    points,
  );
  assert.ok(result);
  assert.deepEqual(result.promoted_ids, [497, 504]);
  assert.equal(result.regular.players[0]?.player_id, 497);
  assert.equal(result.regular.total, 42);
});

void test("respects auto-subs and rejects incomplete squads or invalid formations", () => {
  const subs = picks.map((p) =>
    p.gw !== 14
      ? p
      : p.element_id === 60
        ? { ...p, multiplier: 0 }
        : p.element_id === 4
          ? { ...p, multiplier: 1 }
          : p,
  );
  assert.equal(freeHitImpact(14, subs, meta, points)?.actual.total, 57);
  assert.equal(freeHitImpact(14, picks.slice(1), meta, points), null);
  const invalid = picks.map((p) =>
    p.element_id === 1 ? { ...p, element_id: 4 } : p,
  );
  assert.equal(freeHitImpact(14, invalid, meta, points), null);
});
