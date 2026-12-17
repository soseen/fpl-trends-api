import assert from "node:assert/strict";
import { test } from "node:test";
import type { MatchdayPlayer, SquadPick } from "../analytics/model.js";
import { forecastsForDeadline, replayTransferWeek } from "./onsideReplay.js";
import { describeWeek } from "./transferBreakdown.js";
import { parseArchive } from "./onsideForecasts.js";

const types = [1, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 1, 3, 2, 2, 2];
const week = () => {
  const players = new Map<number, MatchdayPlayer>();
  types.forEach((element_type, index) => {
    const element = index + 1;
    players.set(element, {
      element,
      element_type,
      total_points: 2,
      minutes: 90,
      can_auto_sub_in: true,
      can_auto_sub_out: false,
      goals: 0,
      assists: 0,
      clean_sheets: 0,
      goals_conceded: 0,
      defensive_contribution: 0,
      saves: 0,
      bonus: 0,
      selected: 0,
    });
  });
  const picks: SquadPick[] = types.slice(0, 15).map((_, i) => ({
    element: i + 1,
    position: i + 1,
    multiplier: i === 9 ? 2 : i < 11 ? 1 : 0,
    captain: i === 9,
    vice: i === 2,
  }));
  const projections = new Map(types.map((_, i) => [i + 1, 3]));
  return { players, projections, picks, automaticSubs: [], chip: null };
};

void test("a benched haul contributes nothing and the strongest eligible replacement counts", () => {
  const data = week();
  data.players.get(16)!.total_points = 8;
  data.players.get(14)!.total_points = 5;
  data.players.get(2)!.total_points = 0;
  data.projections.set(13, 6); // Cannot leave just two defenders.
  data.projections.set(14, 3.15);
  data.projections.set(16, 2.1);
  const out = replayTransferWeek(data, 2, 16);
  assert.equal(out?.delta, -5);
  assert.equal(out?.estimated.find((p) => p.element === 16)?.multiplier, 0);
  assert.equal(out?.estimated.find((p) => p.element === 14)?.multiplier, 1);
  data.players.get(16)!.total_points = 20;
  assert.equal(replayTransferWeek(data, 2, 16)?.delta, -5);
});

void test("retains a benched slot for a weaker projection and handles missing forecasts explicitly", () => {
  const data = week();
  data.projections.set(2, 1);
  data.projections.set(16, 2);
  assert.equal(replayTransferWeek(data, 14, 16)?.delta, 0);
  assert.equal(replayTransferWeek(data, 14, 16)?.intended[13]?.element, 16);
  data.projections.delete(16);
  assert.equal(replayTransferWeek(data, 14, 16), null);
});

void test("uses deadline projections to replace a transferred captain and separates the bonus", () => {
  const data = week();
  data.picks[9]!.captain = false;
  data.picks[9]!.multiplier = 1;
  data.picks[1]!.captain = true;
  data.picks[1]!.multiplier = 2;
  data.players.get(2)!.total_points = 7;
  data.players.get(16)!.total_points = 9;
  data.projections.set(7, 6);
  const out = replayTransferWeek(data, 2, 16);
  assert.equal(out?.captainEstimated, true);
  assert.equal(out?.estimated.find((p) => p.element === 7)?.multiplier, 2);
  assert.equal(out?.baseDelta, -2);
  assert.equal(out?.captainDelta, 5);
  assert.equal(out?.delta, 3);
});

void test("replays bench order for an absent retained starter, and skips Free Hit", () => {
  const data = week();
  data.players.get(16)!.can_auto_sub_out = true;
  data.players.get(16)!.can_auto_sub_in = false;
  data.players.get(16)!.total_points = 0;
  data.players.get(14)!.total_points = 5;
  const out = replayTransferWeek(data, 2, 16);
  assert.equal(out?.intended[1]?.element, 16);
  assert.equal(out?.delta, -3);
  assert.equal(replayTransferWeek({ ...data, chip: "freehit" }, 2, 16), null);
});

void test("restores the original XI before deciding what to do with an auto-sub", () => {
  const data = week();
  const starter = data.picks[1]!;
  const reserve = data.picks[13]!;
  starter.position = 14;
  starter.multiplier = 0;
  reserve.position = 2;
  reserve.multiplier = 1;
  data.players.get(2)!.can_auto_sub_out = true;
  data.players.get(2)!.can_auto_sub_in = false;
  data.players.get(2)!.total_points = 0;
  data.players.get(14)!.total_points = 5;
  data.projections.set(16, 5);
  const out = replayTransferWeek(
    { ...data, automaticSubs: [{ element_in: 14, element_out: 2 }] },
    2,
    16,
  );
  assert.equal(out?.original[1], 2);
  assert.equal(out?.intended[1]?.element, 16);
  assert.equal(out?.delta, 3);
});

void test("a retained captain keeps the triple captain bonus", () => {
  const data = week();
  data.picks[9]!.multiplier = 3;
  const out = replayTransferWeek({ ...data, chip: "3xc" }, 2, 16);
  assert.equal(out?.captainEstimated, false);
  assert.equal(out?.estimatedScore.bonus, 4);
  assert.equal(out?.captainDelta, 0);
});

void test("one bench option cannot replace two sold defenders", () => {
  const data = week();
  data.players.set(17, { ...data.players.get(16)!, element: 17 });
  data.projections.set(17, 2);
  data.projections.set(16, 1);
  data.projections.set(14, 5);
  data.projections.set(15, 0);
  data.players.get(14)!.total_points = 9;
  const rows = describeWeek(
    9,
    data,
    new Map([
      [2, 16],
      [3, 17],
    ]),
    new Map(),
  );
  assert.equal(rows.get(2)?.out?.extra[0]?.id, 14);
  assert.equal(rows.get(3)?.out?.extra.length, 0);
  assert.equal(rows.get(2)?.net, -7);
  assert.equal(rows.get(3)?.net, 0);
});

void test("an actual auto-sub who was also bought is credited exactly once", () => {
  const data = week();
  data.players.set(17, { ...data.players.get(16)!, element: 17 });
  data.projections.set(17, 3);
  data.picks[1]!.position = 14;
  data.picks[1]!.multiplier = 0;
  data.picks[13]!.position = 2;
  data.picks[13]!.multiplier = 1;
  data.players.get(14)!.total_points = 7;
  const rows = describeWeek(
    13,
    { ...data, automaticSubs: [{ element_out: 2, element_in: 14 }] },
    new Map([
      [2, 16],
      [14, 17],
    ]),
    new Map(),
  );
  assert.equal(rows.get(2)?.into?.extra[0]?.points, 7);
  assert.equal(rows.get(14)?.into?.credited_to, "#2");
  assert.equal(rows.get(14)?.into?.total, 0);
  assert.equal(rows.get(2)?.net, 5);
});

void test("read pre-deadline points through quoted names and blank forecasts", () => {
  const csv = [
    "gw,deadline_utc,captured_at,player_name,player_id,onside_xp",
    '3,2026-09-10T12:00Z,2026-09-10T09:30Z,"Player, A",2,0',
    "3,2026-09-10T12:00Z,2026-09-10T09:30Z,Missing,3,",
  ].join("\n");
  assert.deepEqual(
    parseArchive(csv)
      .get(3)
      ?.map((r) => [r.player_id, r.onside_xp]),
    [[2, 0]],
  );
});

void test("selects only matching pre-deadline Onside rows and preserves a zero forecast", () => {
  const row = {
    gw: 13,
    deadline_utc: "2026-12-01T18:30:00Z",
    captured_at: "2026-12-01T17:30:00Z",
    player_id: 1,
    onside_xp: 0,
  };
  const rows = [
    row,
    { ...row, onside_xp: 5, captured_at: row.deadline_utc },
    { ...row, player_id: 2, gw: 12 },
    { ...row, player_id: 3, onside_xp: null },
  ];
  assert.deepEqual(
    [...forecastsForDeadline(rows, 13, Date.parse(row.deadline_utc))],
    [[1, 0]],
  );
  const conflicting = { ...row, onside_xp: 3 };
  const latest = { ...row, captured_at: "2026-12-01T18:00:00Z", onside_xp: 4 };
  const deadline = Date.parse(row.deadline_utc);
  assert.throws(() => forecastsForDeadline([row, conflicting], 13, deadline));
  for (const data of [
    [row, conflicting, latest],
    [latest, row, conflicting],
  ]) {
    assert.equal(forecastsForDeadline(data, 13, deadline).get(1), 4);
  }
});
