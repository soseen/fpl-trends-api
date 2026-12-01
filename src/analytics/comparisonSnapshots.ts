import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../database/client.js";
import {
  comparisonRangesSchema,
  type Benchmark,
  type ComparisonRange,
} from "./model.js";

export type ComparisonSnapshot = {
  gw: number;
  ranges: ComparisonRange[];
};

export const publishComparisonSnapshot = async (
  benchmark: Benchmark,
  finalized: boolean,
  db: Pick<Prisma.TransactionClient, "$executeRaw"> = prisma,
): Promise<void> => {
  const ranges = comparisonRangesSchema.parse(benchmark.ranges);
  await db.$executeRaw`
    INSERT INTO analytics_comparison_snapshots(season,gw,id,payload,finalized,updated_at)
    SELECT ${benchmark.season},${benchmark.gw},${randomUUID()}::uuid,${JSON.stringify(ranges)}::jsonb,
      ${finalized},${benchmark.generatedAt}::timestamptz
    WHERE (SELECT value FROM app_metadata WHERE key='current_season')=${benchmark.season}
    ON CONFLICT(season,gw) DO UPDATE SET id=excluded.id,payload=excluded.payload,
      finalized=excluded.finalized,updated_at=excluded.updated_at
    WHERE analytics_comparison_snapshots.updated_at<excluded.updated_at
      AND (excluded.finalized OR NOT analytics_comparison_snapshots.finalized)
      AND (analytics_comparison_snapshots.payload IS DISTINCT FROM excluded.payload
           OR analytics_comparison_snapshots.finalized IS DISTINCT FROM excluded.finalized)`;
};
