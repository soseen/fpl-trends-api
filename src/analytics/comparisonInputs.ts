import { prisma } from "../database/client.js";
import { fetchEntryTransfers } from "../managers/fetchTransfers.js";
import { fplBackoffRemaining } from "../managers/fplBackoff.js";
import { transfersSchema } from "../managers/sourceValidation.js";
import { delay } from "../utils.js";
import {
  hasCompleteTransferWindow,
  pointKey,
  type SampleManager,
} from "./model.js";

export const historicalPlayerPoints = async (
  through: number,
): Promise<Map<string, number>> => {
  const rows = await prisma.$queryRaw<
    Array<{ footballer_id: number; round: number; points: number }>
  >`
    SELECT footballer_id,round,SUM(total_points)::int AS points
    FROM history WHERE round<=${through} GROUP BY footballer_id,round`;
  return new Map(
    rows.map((row) => [pointKey(row.footballer_id, row.round), row.points]),
  );
};

const completeLog = (
  manager: SampleManager,
  source: unknown,
  end: number,
): SampleManager | null => {
  const parsed = transfersSchema.safeParse(source);
  if (!parsed.success || parsed.data.some((row) => row.entry !== manager.entry))
    return null;
  const transfers = parsed.data
    .filter((row) => row.event <= end)
    .map((row) => ({
      gw: row.event,
      in: row.element_in,
      out: row.element_out,
    }));
  const candidate = { ...manager, transfers, transfersComplete: true };
  return hasCompleteTransferWindow(candidate, 1, end) ? candidate : null;
};

export const loadComparisonTransfers = async (
  season: string,
  gw: number,
  roster: readonly SampleManager[],
  stop: () => boolean,
): Promise<SampleManager[]> => {
  if (roster.length === 0) return [];
  const existing = await prisma.$queryRaw<
    Array<{ entry_id: number; payload: unknown }>
  >`
    SELECT entry_id,payload FROM analytics_manager_sources WHERE season=${season}
      AND kind='transfers' AND entry_id=ANY(${roster.map((manager) => manager.entry)}::int[])`;
  const saved = new Map(
    existing.map((source) => [source.entry_id, source.payload]),
  );
  const result = roster.map((manager) =>
    manager.transfersComplete
      ? manager
      : (completeLog(manager, saved.get(manager.entry), gw) ??
        completeLog(manager, [], gw) ??
        manager),
  );
  const missing = result.flatMap((manager, index) =>
    manager.transfersComplete ? [] : [{ manager, index }],
  );
  for (let offset = 0; offset < missing.length; offset += 4) {
    if (stop() || fplBackoffRemaining() > 0) break;
    await Promise.all(
      missing.slice(offset, offset + 4).map(async ({ manager, index }) => {
        const source = await fetchEntryTransfers(manager.entry).catch(
          () => null,
        );
        const decoded = completeLog(manager, source, gw);
        if (decoded) result[index] = decoded;
      }),
    );
    if (offset + 4 < missing.length) await delay(300);
  }
  return result;
};
