import { prisma } from "../database/client.js";
import type { GameweekEvent, PlayerHistory } from "../types.js";
import { fetchEntryHistory, fetchEntrySummary } from "./fetchManager.js";
import { fetchEntryEventPicks } from "./fetchPicks.js";
import { gameweekHistorySchema } from "./sourceValidation.js";
import type { EntrySummary } from "./types.js";

// Entry history/picks can still contain yesterday's totals while the entry
// summary and Overall standings already include today's matches. Use the
// summary's coherent points/rank pair for this provisional GW only.
export const withLiveManagerSummary = (
  history: PlayerHistory,
  summary: EntrySummary,
  provisionalGw: number | null,
  latest?: GameweekEvent,
): PlayerHistory => {
  const points = summary.summary_event_points;
  const totalPoints = summary.summary_overall_points;
  if (
    provisionalGw === null ||
    summary.current_event !== provisionalGw ||
    totalPoints === null ||
    points === null
  )
    return history;

  const current =
    latest?.event === provisionalGw &&
    !history.current.some((row) => row.event === provisionalGw)
      ? [...history.current, latest]
      : history.current;
  return {
    ...history,
    current: current.map((event) =>
      event.event === provisionalGw
        ? {
            ...event,
            points,
            total_points: totalPoints,
            rank: summary.summary_event_rank ?? event.rank,
            overall_rank: summary.summary_overall_rank ?? event.overall_rank,
          }
        : event,
    ),
  };
};

export const fetchLiveManagerHistory = async (
  entryId: number,
): Promise<PlayerHistory> => {
  const [history, summary, event] = await Promise.all([
    fetchEntryHistory(entryId),
    fetchEntrySummary(entryId),
    prisma.events.findFirst({
      where: { is_current: true, data_checked: false },
      select: { id: true },
    }),
  ]);
  const gw = event?.id ?? null;
  if (
    gw === null ||
    summary.current_event !== gw ||
    history.current.some((row) => row.event === gw)
  )
    return withLiveManagerSummary(history, summary, gw);

  // Picks can expose the new GW before it appears in entry history.
  const picks = await fetchEntryEventPicks(entryId, gw).catch(() => null);
  const latest = gameweekHistorySchema.safeParse(picks?.entry_history);
  return withLiveManagerSummary(history, summary, gw, latest.data);
};
