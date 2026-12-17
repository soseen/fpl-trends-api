import { prisma } from "../database/client.js";
import type { EntryEventPick } from "./fetchPicks.js";
import { validSquad } from "../analytics/model.js";
import { AnalyticsError } from "../analytics/errors.js";

type PersistablePick = Pick<
  EntryEventPick,
  "element" | "position" | "multiplier" | "is_captain" | "is_vice_captain"
>;

export const persistPickElements = async (
  entryId: number,
  gw: number,
  picks: ReadonlyArray<PersistablePick>,
  automaticSubs?: readonly { element_in: number; element_out: number }[],
): Promise<void> => {
  if (
    !validSquad(
      picks.map((p) => ({
        element: p.element,
        position: p.position,
        multiplier: p.multiplier,
        captain: p.is_captain,
        vice: p.is_vice_captain,
      })),
    )
  )
    throw new AnalyticsError(
      "invalid_picks",
      "FPL returned an incomplete or invalid squad.",
    );

  const ordered = [...picks].sort((a, b) => a.position - b.position);
  const squad = {
    element_ids: ordered.map((p) => p.element),
    positions: ordered.map((p) => p.position),
    multipliers: ordered.map((p) => p.multiplier),
    captains: ordered.map((p) => p.is_captain),
    vice_captains: ordered.map((p) => p.is_vice_captain),
    fetched_at: new Date(),
    pick_fetched_at: [],
  };

  await prisma.$transaction(async (tx) => {
    await tx.manager_squads.upsert({
      where: { entry_id_gw: { entry_id: entryId, gw } },
      create: { entry_id: entryId, gw, ...squad },
      update: squad,
    });
    const [season, event] = await Promise.all([
      tx.app_metadata.findUnique({ where: { key: "current_season" } }),
      tx.events.findUnique({
        where: { id: gw },
        select: { data_checked: true },
      }),
    ]);
    if (season)
      await tx.$executeRaw`INSERT INTO analytics_manager_sources(season,entry_id,kind,payload,finalized) VALUES (${season.value},${entryId},${`picks:${gw}`},${JSON.stringify(automaticSubs ?? null)}::jsonb,${event?.data_checked ?? false}) ON CONFLICT(season,entry_id,kind) DO UPDATE SET payload=excluded.payload,finalized=excluded.finalized,fetched_at=now()`;
  });
};
