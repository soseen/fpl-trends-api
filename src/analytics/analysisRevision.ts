import { createHash } from "node:crypto";
import { CALCULATION_VERSION } from "./model.js";

// Change the prepared result without invalidating archived benchmarks.
// TeamImpactResponse also requires this literal to reject obsolete stale sections.
export const EO_VERSION = 1;

export const serveTrialEo = () => process.env["EO_SAMPLING_MODE"] === "serve";

export const LIVE_CURVE_MAX_AGE_MS = 45 * 60_000;

export const analysisRevision = (
  season: string,
  bulkRevision: string,
  ids: readonly string[],
  comparisonId: string | null | undefined,
  curveAt: number | null | undefined,
  finalCurve: boolean | null | undefined,
  eoIds: readonly string[],
): string =>
  createHash("sha256")
    .update(
      `${CALCULATION_VERSION}:eo${EO_VERSION}:${season}:${bulkRevision}:${ids.join(":")}:${comparisonId ?? ""}`,
    )
    .update(
      `:${curveAt ?? ""}:${finalCurve ? "final" : curveAt && Date.now() - curveAt > LIVE_CURVE_MAX_AGE_MS ? "stale" : "live"}`,
    )
    .update(`:transfer-lineups-v3:${eoIds.join(":")}`)
    .digest("hex");
