import axios from "axios";
import { forecastsForDeadline, type Forecast } from "./onsideReplay.js";

// Onside Arena (CC BY 4.0), https://onsidearena.com/data.
// Keep only pre-deadline selection inputs. The graded results are never used.
const url = "https://onsidearena.com/data/graded-predictions.csv";
type Archive = Map<number, Forecast[]>;

export function parseArchive(csv: string): Archive {
  const [header, ...lines] = csv
    .trim()
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/);
  const fields = header?.split(",") ?? [];
  const columns = [
    "gw",
    "deadline_utc",
    "captured_at",
    "player_id",
    "onside_xp",
  ].map((name) => fields.indexOf(name));
  if (columns.includes(-1)) throw new Error("Onside forecast columns missing");
  const archive: Archive = new Map();
  for (const line of lines) {
    // Names may contain commas and escaped quotes.
    const cells = line
      .match(/(?:"(?:[^"]|"")*"|[^",]*)(?:,|$)/g)
      ?.map((v) => v.replace(/,$/, "").replace(/^"|"$/g, ""));
    if (!cells) continue;
    const [round, deadline, capture, id, xp] = columns.map((i) =>
      cells[i]?.trim(),
    );
    const gw = Number(round),
      player_id = Number(id);
    if (
      !deadline ||
      !capture ||
      !xp ||
      !Number.isInteger(gw) ||
      gw < 1 ||
      gw > 38 ||
      !Number.isInteger(player_id) ||
      player_id <= 0 ||
      !Number.isFinite(Number(xp)) ||
      !(Date.parse(capture) < Date.parse(deadline))
    )
      continue;
    const rows = archive.get(gw) ?? [];
    rows.push({
      gw,
      deadline_utc: deadline,
      captured_at: capture,
      player_id,
      onside_xp: Number(xp),
    });
    archive.set(gw, rows);
  }
  if (!archive.size) throw new Error("No usable Onside forecasts");
  return archive;
}

const cache: Archive = new Map();
let refreshAt = 0;
let loading: Promise<void> | undefined;
async function refresh() {
  try {
    const { data } = await axios.get<string>(url, {
      responseType: "text",
      timeout: 6000,
      maxContentLength: 8_000_000,
    });
    const archive = parseArchive(data);
    for (const [gw, rows] of archive) {
      const previous = cache.get(gw) ?? [];
      const deadline = Date.parse(rows[0]!.deadline_utc);
      forecastsForDeadline(rows, gw, deadline);
      if (
        !previous.length ||
        Date.parse(previous[0]!.deadline_utc) !== deadline ||
        rows.length >= previous.length
      )
        cache.set(gw, rows);
    }
    refreshAt = Date.now() + 60 * 60_000;
  } catch {
    refreshAt = Date.now() + 5 * 60_000;
    console.warn("Onside forecast refresh failed, using available snapshots");
  } finally {
    loading = undefined;
  }
}
export async function projectionsByWeek(
  events: readonly { id: number; deadline_time_epoch: number }[],
) {
  if (Date.now() >= refreshAt) await (loading ??= refresh());
  return new Map(
    events.map((e) => [
      e.id,
      forecastsForDeadline(
        cache.get(e.id) ?? [],
        e.id,
        e.deadline_time_epoch * 1000,
      ),
    ]),
  );
}
