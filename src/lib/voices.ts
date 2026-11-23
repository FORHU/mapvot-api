import { randomUUID } from "crypto";
import { redis } from "./redis";
import { VOICE_TTL_SECONDS, type AudioMime } from "./voices.schema";

/**
 * Voice clips live only in Redis, under keys that expire after VOICE_TTL_SECONDS:
 *   mapvot:voice:<id>:audio   the clip bytes
 *   mapvot:voice:<id>:meta    JSON metadata (StoredVoice)
 *   mapvot:voices             sorted set of ids, scored by expiry (ms), for listing
 * Nothing is written to Postgres or disk, so "deleted after 30 minutes" holds by construction.
 */
const INDEX = "mapvot:voices";
const audioKey = (id: string) => `mapvot:voice:${id}:audio`;
const metaKey = (id: string) => `mapvot:voice:${id}:meta`;
const LIST_LIMIT = 300;

export interface PublicVoice {
  id: string;
  clusterId: string;
  cycleId: string;
  countryCode: string;
  emotion: string;
  picks: string[];
  durationMs: number;
  createdAt: number;
  expiresAt: number;
}

interface StoredVoice extends PublicVoice {
  mime: AudioMime;
  /** Salted hash of the uploader's anonymous id: kept for moderation, never returned. */
  raterHash: string;
}

export async function saveVoice(v: Omit<StoredVoice, "id" | "createdAt" | "expiresAt">, audio: Buffer): Promise<PublicVoice> {
  const now = Date.now();
  const stored: StoredVoice = { ...v, id: randomUUID(), createdAt: now, expiresAt: now + VOICE_TTL_SECONDS * 1000 };
  await redis
    .multi()
    .set(audioKey(stored.id), audio, "EX", VOICE_TTL_SECONDS)
    .set(metaKey(stored.id), JSON.stringify(stored), "EX", VOICE_TTL_SECONDS)
    .zadd(INDEX, stored.expiresAt, stored.id)
    .zremrangebyscore(INDEX, "-inf", now)
    .exec();
  return toPublic(stored);
}

/** Live clips for one cycle, newest first. */
export async function listVoices(cycleId: string): Promise<PublicVoice[]> {
  const now = Date.now();
  await redis.zremrangebyscore(INDEX, "-inf", now);
  const ids = await redis.zrevrangebyscore(INDEX, "+inf", now, "LIMIT", 0, LIST_LIMIT);
  if (ids.length === 0) return [];
  const metas = await redis.mget(ids.map(metaKey));
  const out: PublicVoice[] = [];
  for (const m of metas) {
    if (!m) continue;
    const v = JSON.parse(m) as StoredVoice;
    if (v.cycleId === cycleId) out.push(toPublic(v));
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

/** The clip's bytes and type, or null once it has expired. */
export async function getVoiceAudio(id: string): Promise<{ audio: Buffer; mime: AudioMime } | null> {
  const [audio, meta] = await Promise.all([redis.getBuffer(audioKey(id)), redis.get(metaKey(id))]);
  if (!audio || !meta) return null;
  return { audio, mime: (JSON.parse(meta) as StoredVoice).mime };
}

function toPublic(v: StoredVoice): PublicVoice {
  const { id, clusterId, cycleId, countryCode, emotion, picks, durationMs, createdAt, expiresAt } = v;
  return { id, clusterId, cycleId, countryCode, emotion, picks, durationMs, createdAt, expiresAt };
}
