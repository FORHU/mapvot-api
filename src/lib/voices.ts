import { randomUUID } from "crypto";
import { onCycleRotated } from "./cycle";
import { redis } from "./redis";
import { VOICE_TTL_SECONDS, type AudioMime } from "./voices.schema";

/**
 * Voice clips live only in Redis, under keys that expire after VOICE_TTL_SECONDS:
 *   mapvot:voice:<id>:audio          the clip bytes
 *   mapvot:voice:<id>:meta           JSON metadata (StoredVoice)
 *   mapvot:voices                    sorted set of every id, scored by expiry (ms)
 *   mapvot:voices:story:<clusterId>  sorted set of one story's ids, scored by expiry (ms)
 *   mapvot:voices:link:<linkId>      sorted set of one link's ids, scored by expiry (ms)
 * Nothing is written to Postgres or disk, so "deleted after 30 minutes" holds by construction.
 * When the cycle ends, sweepVoices() deletes the old cycle's clips straight away.
 */
const INDEX = "mapvot:voices";
const storyIndex = (clusterId: string) => `mapvot:voices:story:${clusterId}`;
const linkIndex = (linkId: string) => `mapvot:voices:link:${linkId}`;
const audioKey = (id: string) => `mapvot:voice:${id}:audio`;
const metaKey = (id: string) => `mapvot:voice:${id}:meta`;
const LIST_LIMIT = 300;

export interface PublicVoice {
  id: string;
  clusterId: string;
  /** The link the clip speaks to (MapVot v2), or null for a clip on the whole story. */
  linkId: string | null;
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
  const story = storyIndex(stored.clusterId);
  const tx = redis
    .multi()
    .set(audioKey(stored.id), audio, "EX", VOICE_TTL_SECONDS)
    .set(metaKey(stored.id), JSON.stringify(stored), "EX", VOICE_TTL_SECONDS)
    .zadd(INDEX, stored.expiresAt, stored.id)
    .zremrangebyscore(INDEX, "-inf", now)
    .zadd(story, stored.expiresAt, stored.id)
    .zremrangebyscore(story, "-inf", now)
    // The story's index outlives its newest clip by a minute, then goes too.
    .pexpireat(story, stored.expiresAt + 60_000);
  if (stored.linkId) {
    const link = linkIndex(stored.linkId);
    tx.zadd(link, stored.expiresAt, stored.id).zremrangebyscore(link, "-inf", now).pexpireat(link, stored.expiresAt + 60_000);
  }
  await tx.exec();
  return toPublic(stored);
}

/** Reads ids (already filtered to unexpired) into public clips of the given cycle, newest first. */
async function load(ids: string[], cycleId: string): Promise<PublicVoice[]> {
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

/** Live clips for one cycle, newest first. Also deletes any clips left over from an older cycle. */
export async function listVoices(cycleId: string): Promise<PublicVoice[]> {
  const now = Date.now();
  await redis.zremrangebyscore(INDEX, "-inf", now);
  await sweepVoices(cycleId);
  const ids = await redis.zrevrangebyscore(INDEX, "+inf", now, "LIMIT", 0, LIST_LIMIT);
  return load(ids, cycleId);
}

/** One story's live clips, newest first. */
export async function listStoryVoices(clusterId: string, cycleId: string): Promise<PublicVoice[]> {
  const now = Date.now();
  const story = storyIndex(clusterId);
  await redis.zremrangebyscore(story, "-inf", now);
  const ids = await redis.zrevrangebyscore(story, "+inf", now, "LIMIT", 0, LIST_LIMIT);
  return load(ids, cycleId);
}

/** One link's live clips, newest first. */
export async function listLinkVoices(linkId: string, cycleId: string): Promise<PublicVoice[]> {
  const now = Date.now();
  const link = linkIndex(linkId);
  await redis.zremrangebyscore(link, "-inf", now);
  const ids = await redis.zrevrangebyscore(link, "+inf", now, "LIMIT", 0, LIST_LIMIT);
  return load(ids, cycleId);
}

/** The clip's bytes and type, or null once it has expired or been swept. */
export async function getVoiceAudio(id: string): Promise<{ audio: Buffer; mime: AudioMime } | null> {
  const [audio, meta] = await Promise.all([redis.getBuffer(audioKey(id)), redis.get(metaKey(id))]);
  if (!audio || !meta) return null;
  return { audio, mime: (JSON.parse(meta) as StoredVoice).mime };
}

/**
 * Deletes every stored clip that doesn't belong to `activeCycleId`: called when a cycle ends,
 * and on each list as a backstop (the worker can rotate the cycle without this hook running).
 */
export async function sweepVoices(activeCycleId: string): Promise<number> {
  const ids = await redis.zrange(INDEX, "0", "-1");
  if (ids.length === 0) return 0;
  const metas = await redis.mget(ids.map(metaKey));
  const tx = redis.multi();
  let removed = 0;
  metas.forEach((m, i) => {
    const v = m ? (JSON.parse(m) as StoredVoice) : null;
    if (v && v.cycleId === activeCycleId) return;
    const id = ids[i];
    tx.del(audioKey(id), metaKey(id)).zrem(INDEX, id);
    if (v) tx.zrem(storyIndex(v.clusterId), id);
    if (v?.linkId) tx.zrem(linkIndex(v.linkId), id);
    removed++;
  });
  if (removed) await tx.exec();
  else tx.discard();
  return removed;
}

// Clear the old cycle's clips the moment this process rotates the cycle.
onCycleRotated((cycleId) => sweepVoices(cycleId));

function toPublic(v: StoredVoice): PublicVoice {
  const { id, clusterId, cycleId, countryCode, emotion, picks, durationMs, createdAt, expiresAt } = v;
  // Clips stored before links existed have no linkId.
  return { id, clusterId, linkId: v.linkId ?? null, cycleId, countryCode, emotion, picks, durationMs, createdAt, expiresAt };
}
