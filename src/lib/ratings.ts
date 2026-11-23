import { prisma } from "./db";
import { Prisma } from "../generated/prisma/client";
import { INDICATORS, type Indicator } from "./ratings.schema";

export interface RatingSummary {
  /** Number of readers who rated the story. */
  total: number;
  /** Readers who picked each indicator (each reader picks two, so these sum to 2 × total). */
  counts: Record<Indicator, number>;
}

export const emptySummary = (): RatingSummary => ({
  total: 0,
  counts: Object.fromEntries(INDICATORS.map((k) => [k, 0])) as Record<Indicator, number>,
});

/** Rating totals for many clusters in one query. Clusters nobody rated get an all-zero summary. */
export async function getRatingSummaries(clusterIds: string[]): Promise<Map<string, RatingSummary>> {
  const out = new Map<string, RatingSummary>(clusterIds.map((id) => [id, emptySummary()]));
  if (clusterIds.length === 0) return out;

  const rows = await prisma.$queryRaw<{ clusterId: string; pick: Indicator; n: number }[]>`
    SELECT "clusterId", pick::text AS pick, COUNT(*)::int AS n
    FROM "StoryRating", unnest(picks) AS pick
    WHERE "clusterId" IN (${Prisma.join(clusterIds)})
    GROUP BY "clusterId", pick`;

  for (const r of rows) out.get(r.clusterId)!.counts[r.pick] = r.n;
  // Every rating has exactly two picks (enforced by a CHECK constraint).
  for (const s of out.values()) s.total = Object.values(s.counts).reduce((a, b) => a + b, 0) / 2;
  return out;
}
