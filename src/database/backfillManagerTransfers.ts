import "dotenv/config";
import { fileURLToPath } from "node:url";
import { prisma } from "./client.js";
import { resolveTransfers } from "../managers/resolveTransfers.js";
import { delay } from "../utils.js";

// Manual backfill writes the same validated snapshot as My Trends.

const readEnvInt = (key: string, fallback: number, min = 1): number => {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min) return fallback;
  return parsed;
};

const BATCH_SIZE = readEnvInt("MANAGER_TRANSFER_BACKFILL_BATCH", 8, 1);
const INTER_BATCH_DELAY_MS = readEnvInt(
  "MANAGER_TRANSFER_BACKFILL_DELAY_MS",
  60,
  0,
);
// Cap per run so a single invocation can't exhaust the FPL goodwill or
// hold the connection pool indefinitely. Re-run until the underlying
// query returns zero managers.
const MAX_PER_RUN = readEnvInt("MANAGER_TRANSFER_BACKFILL_MAX", 100_000, 1);

const fetchPendingEntryIds = async (): Promise<number[]> => {
  const rows = await prisma.$queryRawUnsafe<Array<{ entry_id: number }>>(
    `
    SELECT entry_id
    FROM manager_summary ms
    WHERE NOT EXISTS (
      SELECT 1 FROM analytics_manager_sources s
      WHERE s.season=(SELECT value FROM app_metadata WHERE key='current_season')
        AND s.entry_id=ms.entry_id AND s.kind='transfers'
    )
    ORDER BY md5(entry_id::text)
    LIMIT $1
    `,
    MAX_PER_RUN,
  );
  return rows.map((r) => r.entry_id);
};

const backfill = async (): Promise<void> => {
  const ids = await fetchPendingEntryIds();
  if (ids.length === 0) {
    console.info(
      "[backfillManagerTransfers] No managers pending — nothing to do.",
    );
    return;
  }

  console.info(
    `[backfillManagerTransfers] ${ids.length} managers pending (max per run ${MAX_PER_RUN}, batch ${BATCH_SIZE}, ${INTER_BATCH_DELAY_MS}ms inter-batch).`,
  );

  const startedAt = Date.now();
  let succeeded = 0;
  let failed = 0;

  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const batch = ids.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (id) => {
        try {
          return !(await resolveTransfers(id)).incomplete;
        } catch {
          return false;
        }
      }),
    );
    for (const ok of results) {
      if (ok) succeeded += 1;
      else failed += 1;
    }
    if ((i / BATCH_SIZE) % 25 === 0) {
      const elapsed = Math.round((Date.now() - startedAt) / 1000);
      console.info(
        `[backfillManagerTransfers] ${succeeded + failed}/${ids.length} processed (${succeeded} ok, ${failed} failed, ${elapsed}s elapsed)`,
      );
    }
    if (i + BATCH_SIZE < ids.length) await delay(INTER_BATCH_DELAY_MS);
  }

  const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
  console.info(
    `[backfillManagerTransfers] Done. ${succeeded} succeeded, ${failed} failed, ${elapsedSec}s elapsed.`,
  );
};

if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await backfill();
  } catch (err) {
    console.error("[backfillManagerTransfers] Failed:", (err as Error).message);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}
