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
const captainOnFreeHit = (id: number) =>
  picks.map((p) =>
    p.gw !== 14
      ? p
      : {
          ...p,
          is_captain: p.element_id === id,
          multiplier: p.position > 11 ? 0 : p.element_id === id ? 2 : 1,
        },
  );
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

const projections = new Map(
  regular.map((id, i) => [
    id,
    [
      2.83, 3.15, 3.53, 3.54, 4.6, 5.68, 4.89, 4.62, 5.06, 5.56, 4.78, 0.03,
      4.37, 3.34, 0.94,
    ][i]!,
  ]),
);
const week = {
  baselineGw: 13,
  projections,
  appearances: new Map<
    string,
    { minutes: number; can_auto_sub_in: boolean; can_auto_sub_out: boolean }
  >(),
  finalized: false,
};

void test("GW14 keeps Calvert-Lewin as captain on both sides", () => {
  const result = freeHitImpact(14, picks, meta, points, {
    ...week,
    officialPoints: 61,
    finalized: true,
    appearances: new Map(
      regular.map((id) => [
        id + ":14",
        { minutes: 90, can_auto_sub_in: true, can_auto_sub_out: false },
      ]),
    ),
  });
  assert.ok(result);
  assert.equal(result.regular_source, "onside");
  assert.deepEqual(result.promoted_ids, [115]);
  const ids = result.regular.players.map((p) => p.player_id);
  assert.equal(ids.length, 11);
  assert.ok(ids.includes(356) && ids.includes(362) && ids.includes(115));
  assert.ok(!ids.includes(112) && !ids.includes(504));
  assert.equal(
    result.regular.players.find((p) => p.player_id === 346)?.multiplier,
    2,
  );
  assert.equal(
    result.actual.players.find((p) => p.player_id === 346)?.points,
    26,
  );
  assert.equal(result.regular.total, 54);
  assert.equal(result.actual.total, 61);
});

void test("the model selects a captain when the Free Hit captain is not in the permanent squad", () => {
  const result = freeHitImpact(14, captainOnFreeHit(426), meta, points, week);
  assert.ok(result);
  assert.equal(
    result.regular.players.find((p) => p.multiplier === 2)?.player_id,
    68,
  );
  assert.equal(
    result.actual.players.find((p) => p.multiplier === 2)?.player_id,
    426,
  );
});

void test("an owned captain is selected even if the forecast would bench him", () => {
  const lowForecast = new Map(projections).set(346, 0.1);
  const result = freeHitImpact(14, picks, meta, points, {
    ...week,
    projections: lowForecast,
  });
  const modelOnly = freeHitImpact(14, captainOnFreeHit(426), meta, points, {
    ...week,
    projections: lowForecast,
  });
  assert.ok(result && modelOnly);
  assert.equal(
    result.regular.players.find((p) => p.multiplier === 2)?.player_id,
    346,
  );
  assert.ok(!modelOnly.regular.players.some((p) => p.player_id === 346));
});

void test("incomplete forecasts preserve the prior captain when the Free Hit captain is not owned", () => {
  const partial = new Map(projections);
  partial.delete(1);
  const result = freeHitImpact(14, captainOnFreeHit(426), meta, points, {
    ...week,
    projections: partial,
  });
  assert.ok(result);
  assert.equal(result.regular_source, "previous");
  assert.deepEqual(result.promoted_ids, []);
  assert.ok(!result.regular.players.some((p) => p.player_id === 426));
  assert.equal(
    result.regular.players.find((p) => p.player_id === 411)?.points,
    12,
  );
  assert.equal(result.actual.total, 64);
});

void test("if the retained captain does not play, the model vice scores double after an auto-sub", () => {
  const appearances = new Map(
    regular.map((id) => [
      id + ":14",
      {
        minutes: id === 346 ? 0 : 90,
        can_auto_sub_in: id !== 346,
        can_auto_sub_out: id === 346,
      },
    ]),
  );
  const result = freeHitImpact(14, picks, meta, points, {
    ...week,
    appearances,
  });
  assert.ok(result);
  assert.equal(
    result.regular.players.find((p) => p.player_id === 68)?.points,
    4,
  );
  assert.equal(
    result.regular.players.some((p) => p.player_id === 346),
    false,
  );
  assert.equal(
    result.regular.players.some((p) => p.player_id === 124),
    true,
  );
});

void test("FPL scoring multipliers include a real vice captain and handle an unfilled slot", () => {
  const actualDnp = picks.map((p) =>
    p.gw !== 14
      ? p
      : p.element_id === 346
        ? { ...p, multiplier: 0 }
        : p.is_vice
          ? { ...p, multiplier: 2 }
          : p,
  );
  const result = freeHitImpact(14, actualDnp, meta, points, week);
  assert.ok(result);
  assert.equal(result.actual.players.length, 11);
  assert.equal(
    result.actual.players.find((p) => p.player_id === 346)?.points,
    0,
  );
  assert.equal(
    result.actual.players.find((p) => p.player_id === 566)?.multiplier,
    2,
  );
  assert.equal(result.actual.total, 36);
  assert.equal(
    freeHitImpact(14, actualDnp, meta, points, {
      ...week,
      officialPoints: 61,
      finalized: true,
    }),
    null,
  );
  assert.equal(freeHitImpact(14, picks.slice(1), meta, points, week), null);
});

void test("the previous fallback restores an official substitution before applying the chip week's points", () => {
  const prior = squad(regular, 13).map((p) =>
    p.element_id === 112
      ? { ...p, position: 14, multiplier: 0 }
      : p.element_id === 115
        ? { ...p, position: 2, multiplier: 1 }
        : p,
  );
  const result = freeHitImpact(
    14,
    [...prior, ...squad(actual, 14)],
    meta,
    points,
    {
      ...week,
      projections: new Map(),
      baselineSubs: [{ element_in: 115, element_out: 112 }],
    },
  );
  assert.ok(result);
  assert.equal(result.regular_source, "previous");
  assert.ok(result.regular.players.some((p) => p.player_id === 112));
  assert.equal(result.regular.total, 50);
});
