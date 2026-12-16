import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TeamImpactSchema } from "../analytics/contracts.generated.js";
import type { Exposure } from "../analytics/model.js";
import { averageExposure } from "./getTeamImpact.js";
import { pickRankBand } from "./rankBands.js";
import { effectivePointExcess } from "./teamImpactCalc.js";
import { teamImpactExposure } from "./teamImpactExposure.js";

const row = (
  band: number,
  n: number,
  eo: number,
  ownership = eo,
  element = 166,
): Exposure => ({
  band,
  element,
  effectiveSampleSize: n,
  eo,
  ownership,
  captainRate: 0,
  tripleCaptainRate: 0,
  intendedCaptainRate: 0,
});
const snapshot = (exposures: Exposure[]) => ({ finalized: true, exposures });
const close = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);

void describe("Team Impact comparison", () => {
  void it("replays GW15 Jackson using nearby full squads when the target band is empty", () => {
    const data = {
      finalized: false,
      matchday: { checked: false, players: [] },
      exposures: [
        row(0, 130.2683, 0.292751, 0.277264),
        row(1, 64, 39 / 64),
        row(2, 24, 17 / 24),
        row(3, 40, 29 / 40),
        row(6, 16, 9 / 16),
        row(8, 28, 12 / 28, 11 / 28),
        row(9, 84, 16 / 84, 15 / 84),
      ],
    };
    const result = teamImpactExposure(15, pickRankBand(115000), data);
    assert.deepEqual(result.reference, {
      gw: 15,
      method: "pooled",
      min_rank: 100001,
      max_rank: 250000,
      publication: "live",
    });
    const eo = result.player(166)!.eo;
    close(eo, 0.6815573808);
    close(effectivePointExcess(1, eo, 20), 6.368852384);
    close(effectivePointExcess(0, eo, 20), -13.631147616);
    assert.equal(teamImpactExposure(15, 1, data).player(166)?.eo, 39 / 64);
    assert.equal(
      teamImpactExposure(15, 4, {
        ...data,
        matchday: { checked: true, players: [] },
      }).reference.publication,
      "checked",
    );
  });

  void it("retains a supported band's actual multipliers, including bench and captain bonuses", () => {
    const comparison = teamImpactExposure(
      2,
      9,
      snapshot([row(0, 500, 0.2), row(9, 50, 1.3, 0.7), row(9, 50, 0, 0.4, 7)]),
    );
    assert.deepEqual(comparison.reference, {
      gw: 2,
      method: "direct",
      min_rank: 4000001,
      max_rank: null,
      publication: "final",
    });
    assert.deepEqual(comparison.player(166), { eo: 1.3, ownership: 0.7 });
    assert.deepEqual(comparison.player(7), { eo: 0, ownership: 0.4 });
    assert.deepEqual(comparison.player(99), { eo: 0, ownership: 0 });
  });

  void it("weights each observed band once even if multiple players or no owners are present", () => {
    const comparison = teamImpactExposure(
      4,
      4,
      snapshot([
        row(3, 25, 1.5, 0.8),
        row(3, 25, 1, 1, 7),
        row(5, 25, 0.1, 0.2, 7),
        row(0, 999, 1.8, 0.9),
        row(8, 500, 0.9),
      ]),
    );
    close(comparison.player(166)!.eo, 0.75);
    close(comparison.player(166)!.ownership, 0.4);
    close(comparison.player(7)!.eo, 0.55);
  });

  void it("gradually approaches direct EO without switching to global at 49", () => {
    const estimate = (n: number) =>
      teamImpactExposure(
        3,
        2,
        snapshot([row(1, 35, 0.2), row(2, n, 0.9), row(0, 100, 0.01)]),
      ).player(166)!.eo;
    assert.ok(estimate(25) < estimate(35) && estimate(35) < estimate(49));
    close(estimate(50), 0.9);
    close(estimate(49.9999999), estimate(50));
    close(estimate(24.9999999), estimate(25));
  });

  void it("uses the full global sample for GW1, unranked entries or inadequate nearby coverage", () => {
    const global = row(0, 100, 0.4, 0.6);
    for (const [gw, band] of [
      [1, 1],
      [2, null],
    ] as const) {
      const result = teamImpactExposure(
        gw,
        band,
        snapshot([global, row(1, 100, 2, 1)]),
      );
      assert.equal(result.reference.method, "overall");
      assert.equal(result.reference.min_rank, null);
      assert.equal(result.player(166)?.eo, 0.4);
    }
    for (const rows of [
      [row(4, 3, 1)],
      [row(2, 500, 1), row(6, 500, 1)],
      [row(3, 1, 1), row(5, 1, 1)],
    ]) {
      const result = teamImpactExposure(2, 4, snapshot([global, ...rows]));
      assert.equal(result.reference.method, "overall");
      assert.deepEqual(result.player(166), { eo: 0.4, ownership: 0.6 });
    }
  });

  void it("withholds missing estimates, including aggregates, while preserving observed zeroes", () => {
    for (const data of [undefined, snapshot([]), snapshot([row(0, 49, 0.9)])]) {
      const comparison = teamImpactExposure(2, 3, data);
      assert.equal(comparison.reference.method, "unavailable");
      assert.equal(comparison.player(166), null);
    }
    const scored = { eo: 1.1, ownership_pct: 0.8 };
    assert.deepEqual(averageExposure([scored, { eo: 0, ownership_pct: 0 }]), {
      avg_eo: 0.55,
      avg_ownership_pct: 0.4,
    });
    assert.deepEqual(
      averageExposure([scored, { eo: null, ownership_pct: null }]),
      { avg_eo: null, avg_ownership_pct: null },
    );
  });

  void it("rejects prior EO versions before saved sections can be reused", () => {
    assert.equal(
      TeamImpactSchema.shape.eo_version.safeParse(undefined).success,
      false,
    );
    assert.equal(TeamImpactSchema.shape.eo_version.safeParse(0).success, false);
  });
});
