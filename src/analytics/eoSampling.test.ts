import assert from "node:assert/strict";
import { test } from "node:test";
import { eoPages, sampleEoPage, scoreEoDraw, type Draw } from "./eoSampling.js";
import { squad } from "./testing/fixtures.js";

const season = "2026-27",
  gw = 15;
const plan = eoPages(season, gw, 1_000_001);
const members = plan.flatMap((page) =>
  sampleEoPage(season, gw, page, {
    standings: {
      page: page.page,
      has_next: true,
      results: Array.from({ length: page.size }, (_, i) => {
        const position = (page.page - 1) * 50 + i + 1;
        return {
          entry: position,
          rank: page.page === 201 ? 9999 : position,
          total: 80,
          player_name: "",
          entry_name: "",
        };
      }),
    },
  }),
);
const draw: Draw = {
  version: 1,
  population: 1_000_001,
  pages: plan.map((p) => p.page),
  members,
};

void test("samples without replacement in every populated band with known inclusion probabilities", () => {
  assert.deepEqual(plan, eoPages(season, gw, draw.population));
  assert.equal(new Set(draw.pages).size, draw.pages.length);
  assert.equal(new Set(members.map((m) => m.entry)).size, members.length);
  const band = members.filter((m) => m.source === 4);
  assert.equal(band.length, 64);
  assert.equal(band.filter((m) => m.holdout).length, 12);
  assert.equal(band[0]?.inclusion, ((16 / 3000) * 4) / 50);
  assert.equal(members.find((m) => m.source === 7)?.inclusion, 1);
  const [untrusted] = plan;
  assert.ok(untrusted);
  assert.deepEqual(
    sampleEoPage(season, gw, untrusted, {
      standings: { page: untrusted.page, has_next: true, results: [] },
    }),
    [],
  );
});

void test("scores official multipliers, holds out pages and rejects thin or unreconciled squads", () => {
  const squads = members.map(({ entry }) => ({
    entry,
    chip: "3xc",
    points: 13,
    picks: squad(3),
  }));
  const players = Array.from({ length: 15 }, (_, i) => ({
    element: i + 1,
    total_points: 1,
    goals: 0,
    assists: 0,
    clean_sheets: 0,
    goals_conceded: 0,
    defensive_contribution: 0,
    saves: 0,
    bonus: 0,
    minutes: 90,
    selected: 1,
    element_type: i === 0 || i === 11 ? 1 : i < 5 ? 2 : i < 9 ? 3 : 4,
  }));
  const outcome = scoreEoDraw(draw, squads, players, true);
  assert.equal(
    outcome.exposures.find((r) => r.band === 4 && r.element === 1)?.eo,
    3,
  );
  assert.equal(
    outcome.exposures.find((r) => r.band === 4 && r.element === 12)?.eo,
    0,
  );
  assert.equal(outcome.training.coverage[3]?.pages, 13);
  assert.equal(outcome.holdout.coverage[3]?.pages, 3);
  assert.equal(
    outcome.exposures.some((r) => r.band === 7),
    false,
  );
  const partial = scoreEoDraw(
    draw,
    squads.map((s) =>
      s.entry > 100000 && s.entry <= 250000 ? { ...s, points: 0 } : s,
    ),
    players,
    true,
  );
  assert.equal(
    partial.exposures.some((r) => r.band === 4),
    false,
  );
  const live = scoreEoDraw(
    draw,
    squads.map((s) => ({ ...s, points: 0 })),
    players,
    false,
  );
  assert.equal(
    live.exposures.find((r) => r.band === 4 && r.element === 1)?.eo,
    3,
  );
});
