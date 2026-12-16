import { createHash } from "node:crypto";
import { z } from "zod";
import { pickRankBand, RANK_BAND_MAXES } from "../managers/rankBands.js";
import type { LeagueStandingsResponse } from "../managers/types.js";
import { bandExposures, effectiveSampleSize } from "./calculate.js";
import { samplePages } from "./sampling.js";
import { projectLineup } from "./matchdayScoring.js";
import {
  validSquad,
  type Exposure,
  type MatchdayPlayer,
  type SquadPick,
} from "./model.js";

const positive = z.number().int().positive();
const memberSchema = z.object({
  entry: positive,
  rank: positive,
  page: positive,
  source: positive.max(9),
  inclusion: z.number().positive().max(1),
  holdout: z.boolean(),
});
export const drawSchema = z
  .object({
    version: z.literal(1),
    population: positive,
    pages: z.array(positive).max(144),
    members: z.array(memberSchema).max(576),
  })
  .refine(
    ({ members }) =>
      new Set(members.map((m) => m.entry)).size === members.length,
    "Duplicate EO entry",
  );
type Member = z.infer<typeof memberSchema>;
export type Draw = z.infer<typeof drawSchema>;
type Page = {
  page: number;
  source: number;
  probability: number;
  size: number;
  holdout: boolean;
};

export const eoPages = (
  season: string,
  gw: number,
  population: number,
): Page[] => {
  const pages = RANK_BAND_MAXES.flatMap(({ band, maxRank }) => {
    const first = (RANK_BAND_MAXES[band - 2]?.maxRank ?? 0) / 50 + 1;
    const last = Math.ceil(Math.min(population, maxRank) / 50);
    const plan = samplePages(
      first,
      last,
      16,
      [season, gw, "eo-v1", band].join(":"),
    );
    return plan.map((page, i) => ({
      page,
      source: band,
      probability: plan.length / (last - first + 1),
      size: Math.min(50, population - (page - 1) * 50),
      holdout: i >= 13,
      index: i,
    }));
  });
  return pages.sort((a, b) => a.index - b.index);
};

export const sampleEoPage = (
  season: string,
  gw: number,
  plan: Page,
  { standings }: LeagueStandingsResponse,
): Member[] => {
  const rows = standings.results;
  if (
    standings.page !== plan.page ||
    rows.length !== plan.size ||
    new Set(rows.map((r) => r.entry)).size !== rows.length ||
    rows.some(
      (r, i) =>
        !Number.isSafeInteger(r.entry) ||
        r.entry < 1 ||
        !Number.isSafeInteger(r.rank) ||
        r.rank < 1 ||
        r.rank > (plan.page - 1) * 50 + i + 1 ||
        (i > 0 && r.rank < rows[i - 1]!.rank),
    )
  )
    return [];
  const count = Math.min(4, rows.length);
  return rows
    .map(({ entry, rank }) => ({
      entry,
      rank,
      key: createHash("sha256")
        .update([season, gw, "eo-entry-v1", entry].join(":"))
        .digest("hex"),
    }))
    .sort((a, b) => a.key.localeCompare(b.key))
    .slice(0, count)
    .map(({ entry, rank }) => ({
      entry,
      rank,
      page: plan.page,
      source: plan.source,
      holdout: plan.holdout,
      inclusion: (plan.probability * count) / rows.length,
    }));
};

export type ObservedSquad = {
  entry: number;
  chip: string | null;
  points: number;
  picks: SquadPick[];
};
export const squadsSchema = z
  .array(
    z.object({
      entry: positive,
      chip: z.string().nullable(),
      points: z.number().int(),
      picks: z
        .array(
          z.object({
            element: positive,
            position: positive.max(15),
            multiplier: z.number().int().min(0).max(3),
            captain: z.boolean(),
            vice: z.boolean(),
          }),
        )
        .refine(validSquad),
    }),
  )
  .max(576)
  .refine((rows) => new Set(rows.map((r) => r.entry)).size === rows.length);

type Scored = Member & { manager: { picks: SquadPick[] }; weight: number };
const score = (
  draw: Draw,
  squads: ObservedSquad[],
  players: readonly MatchdayPlayer[],
  checked: boolean,
): Scored[] => {
  const byEntry = new Map(squads.map((s) => [s.entry, s]));
  const feed = new Map(players.map((p) => [p.element, p]));
  return draw.members.flatMap((member) => {
    const squad = byEntry.get(member.entry);
    if (
      !squad ||
      !validSquad(squad.picks) ||
      squad.picks.some((p) => !feed.get(p.element)?.element_type)
    )
      return [];
    const picks = checked
      ? squad.picks
      : projectLineup(squad.picks, feed, squad.chip);
    // entry_history.points is gross, before any transfer deductions.
    if (
      checked &&
      picks.reduce(
        (total, p) => total + feed.get(p.element)!.total_points * p.multiplier,
        0,
      ) !== squad.points
    )
      return [];
    return [{ ...member, manager: { picks }, weight: 1 / member.inclusion }];
  });
};

// Adjust response weights within the page-selection stratum, then group
// by official prior rank. Ties can cross a page or stratum boundary.
const estimates = (members: Member[], rows: Scored[]) => {
  const weighted: Scored[] = [];
  for (const { band } of RANK_BAND_MAXES) {
    const planned = members.filter((m) => m.source === band);
    const observed = rows.filter((m) => m.source === band);
    if (!observed.length || observed.length < planned.length * 0.75) continue;
    const adjustment =
      planned.reduce((s, m) => s + 1 / m.inclusion, 0) /
      observed.reduce((s, m) => s + m.weight, 0);
    for (const row of observed)
      weighted.push({ ...row, weight: row.weight * adjustment });
  }
  const exposures: Exposure[] = [];
  const coverage = RANK_BAND_MAXES.map(({ band }) => {
    const group = weighted.filter((r) => pickRankBand(r.rank) === band);
    const pages = new Set(group.map((r) => r.page)).size;
    const total = group.reduce((sum, r) => sum + r.weight, 0);
    const largest = total ? Math.max(...group.map((r) => r.weight)) / total : 0;
    const n = effectiveSampleSize(group);
    if (group.length) exposures.push(...bandExposures(band, group));
    return { band, pages, respondents: group.length, effective: n, largest };
  });
  return { exposures, coverage };
};

export const scoreEoDraw = (
  draw: Draw,
  squads: ObservedSquad[],
  players: readonly MatchdayPlayer[],
  checked: boolean,
) => {
  const rows = score(draw, squads, players, checked);
  const all = estimates(draw.members, rows);
  const eligible = new Set<number>(
    all.coverage
      .filter((c) => c.pages >= 13 && c.effective >= 50 && c.largest <= 0.05)
      .map((c) => c.band),
  );
  return {
    coverage: all.coverage,
    exposures: all.exposures.filter((r) => eligible.has(r.band)),
    training: estimates(
      draw.members.filter((m) => !m.holdout),
      rows.filter((m) => !m.holdout),
    ),
    holdout: estimates(
      draw.members.filter((m) => m.holdout),
      rows.filter((m) => m.holdout),
    ),
  };
};
