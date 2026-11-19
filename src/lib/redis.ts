import "dotenv/config";
import { createHash } from "crypto";
import Redis from "ioredis";

const globalForRedis = globalThis as unknown as { redis?: Redis };

export const redis: Redis =
  globalForRedis.redis ??
  new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
    maxRetriesPerRequest: 3,
  });

if (process.env.NODE_ENV !== "production") globalForRedis.redis = redis;

const DEDUP_TTL_SECONDS = 60 * 60 * 24;

function urlKey(sourceUrl: string): string {
  const hash = createHash("sha256").update(sourceUrl.trim()).digest("hex");
  return `mapvot:seen_url:${hash}`;
}

/**
 * Atomically claims a source URL for 24h.
 * Returns true if this caller is the first to see it, false if it's a duplicate.
 */
export async function claimArticleUrl(sourceUrl: string): Promise<boolean> {
  const result = await redis.set(urlKey(sourceUrl), "1", "EX", DEDUP_TTL_SECONDS, "NX");
  return result === "OK";
}

/** Releases a claim, e.g. when the article could not be enqueued and should be accepted on retry. */
export async function releaseArticleUrl(sourceUrl: string): Promise<void> {
  await redis.del(urlKey(sourceUrl));
}
