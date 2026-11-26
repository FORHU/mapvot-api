import { randomUUID } from "crypto";
import { onCycleRotated } from "./cycle";
import { VOICE_REPORT_SINK_AT } from "./links.schema";
import type { Indicator } from "./ratings.schema";
import { redis } from "./redis";
import { VOICE_TTL_SECONDS, type AudioMime } from "./voices.schema";

/**
 * Voice clips live only in Redis, under keys that expire after VOICE_TTL_SECONDS:
 *   mapvot:voice:<id>:audio          the clip bytes
 *   mapvot:voice:<id>:meta           JSON metadata (StoredVoice)
 *   mapvot:voice:<id>:reports        set of reader hashes who reported it
 *   mapvot:voices                    sorted set of every id, scored by expiry (ms)
 *   mapvot:voices:story:<clusterId>  sorted set of one story's ids, scored by expiry (ms)
 *   mapvot:voices:link:<linkId>      sorted set of one link's ids, scored by expiry (ms)
 *   mapvot:vlimit:<linkId>:<rater>   sorted set of one reader's recent posts on a link (ms)
 * No clip is written to Postgres or disk, so "deleted after 30 minutes" holds by construction.
 * (Only counts of what voices carried are kept, in VoiceTally: see links.ts.)
 * When the cycle ends, sweepVoices() deletes the old cycle's clips straight away.
 */
const INDEX = "mapvot:voices";
const storyIndex = (clusterId: string) => `mapvot:voices:story:${clusterId}`;
const linkIndex = (linkId: string) => `mapvot:voices:link:${linkId}`;
const audioKey = (id: string) => `mapvot:voice:${id}:audio`;
const metaKey = (id: string) => `mapvot:voice:${id}:meta`;
const reportsKey = (id: string) => `mapvot:voice:${id}:reports`;
const limitKey = (linkId: string, raterHash: string) => `mapvot:vlimit:${linkId}:${raterHash}`;
const LIST_LIMIT = 300;

/** Voices one reader may post on one claim per window; other claims count separately. */
export const VOICES_PER_LINK = 5;
export const VOICE_LIMIT_WINDOW_MS = 30 * 60 * 1000;

export interface PublicVoice {
  id: string;
  clusterId: string;
  /** The link the clip speaks to (MapVot v2), or null for a clip on the whole story. */
  linkId: string | null;
  cycleId: string;
  countryCode: string;
  emotion: string;
  picks: string[];
  /** The status its speaker gave the claim before recording (v3), or null. */
  status: Indicator | null;
  durationMs: number;
  createdAt: number;
  expiresAt: number;
  /** Readers who reported it. At VOICE_REPORT_SINK_AT it drops to the bottom of lists. */
  reports: number;
  /** With a reader id: whether it's theirs and whether they reported it. */
  mine?: { own: boolean; reported: boolean };
}

interface StoredVoice extends Omit<PublicVoice, "reports" | "mine"> {
  mime: AudioMime;
  /** Salted hash of the uploader's anonymous id: kept for moderation, never returned. */
  raterHash: string;
}

export async function saveVoice(
  v: Omit<StoredVoice, "id" | "createdAt" | "expiresAt">,
  audio: Buffer,
): Promise<PublicVoice> {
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
    const lim = limitKey(stored.linkId, stored.raterHash);
    tx.zadd(link, stored.expiresAt, stored.id)
      .zremrangebyscore(link, "-inf", now)
      .pexpireat(link, stored.expiresAt + 60_000)
      .zadd(lim, now, stored.id)
      .zremrangebyscore(lim, "-inf", now - VOICE_LIMIT_WINDOW_MS)
      .pexpire(lim, VOICE_LIMIT_WINDOW_MS);
  }
  await tx.exec();
  return toPublic(stored, 0, stored.raterHash);
}

/**
 * How many more voices a reader may post on a claim now, and when the next slot frees up
 * (null while they have slots left).
 */
export async function voiceQuota(linkId: string, raterHash: string, now = Date.now()): Promise<{ left: number; nextAt: number | null }> {
  const key = limitKey(linkId, raterHash);
  await redis.zremrangebyscore(key, "-inf", now - VOICE_LIMIT_WINDOW_MS);
  const posts = await redis.zrange(key, "0", "-1", "WITHSCORES");
  const times = posts.filter((_, i) => i % 2 === 1).map(Number);
  const left = Math.max(0, VOICES_PER_LINK - times.length);
  return { left, nextAt: left > 0 ? null : Math.min(...times) + VOICE_LIMIT_WINDOW_MS };
}

/** Reads ids (already filtered to unexpired) into public clips of the given cycle; reported ones last. */
async function load(ids: string[], cycleId: string, raterHash?: string): Promise<PublicVoice[]> {
  if (ids.length === 0) return [];
  const p = redis.pipeline();
  p.mget(ids.map(metaKey));
  for (const id of ids) p.scard(reportsKey(id));
  if (raterHash) for (const id of ids) p.sismember(reportsKey(id), raterHash);
  const res = (await p.exec()) ?? [];
  const metas = res[0]?.[1] as (string | null)[];
  const out: PublicVoice[] = [];
  metas.forEach((m, i) => {
    if (!m) return;
    const v = JSON.parse(m) as StoredVoice;
    if (v.cycleId !== cycleId) return;
    const reports = Number(res[1 + i]?.[1] ?? 0);
    const reported = raterHash ? Number(res[1 + ids.length + i]?.[1] ?? 0) === 1 : false;
    out.push(toPublic(v, reports, raterHash, reported));
  });
  const sunk = (v: PublicVoice) => (v.reports >= VOICE_REPORT_SINK_AT ? 1 : 0);
  return out.sort((a, b) => sunk(a) - sunk(b) || b.createdAt - a.createdAt);
}

/** Live clips for one cycle, newest first. Also deletes any clips left over from an older cycle. */
export async function listVoices(cycleId: string, raterHash?: string): Promise<PublicVoice[]> {
  const now = Date.now();
  await redis.zremrangebyscore(INDEX, "-inf", now);
  await sweepVoices(cycleId);
  const ids = await redis.zrevrangebyscore(INDEX, "+inf", now, "LIMIT", 0, LIST_LIMIT);
  return load(ids, cycleId, raterHash);
}

/** One story's live clips, newest first. */
export async function listStoryVoices(clusterId: string, cycleId: string, raterHash?: string): Promise<PublicVoice[]> {
  const now = Date.now();
  const story = storyIndex(clusterId);
  await redis.zremrangebyscore(story, "-inf", now);
  const ids = await redis.zrevrangebyscore(story, "+inf", now, "LIMIT", 0, LIST_LIMIT);
  return load(ids, cycleId, raterHash);
}

/** One link's live clips, newest first; reported ones drop to the bottom. */
export async function listLinkVoices(linkId: string, cycleId: string, raterHash?: string): Promise<PublicVoice[]> {
  const now = Date.now();
  const link = linkIndex(linkId);
  await redis.zremrangebyscore(link, "-inf", now);
  const ids = await redis.zrevrangebyscore(link, "+inf", now, "LIMIT", 0, LIST_LIMIT);
  return load(ids, cycleId, raterHash);
}

/** The clip's metadata, or null once it has expired. */
async function getMeta(id: string): Promise<StoredVoice | null> {
  const m = await redis.get(metaKey(id));
  return m ? (JSON.parse(m) as StoredVoice) : null;
}

/**
 * A reader reports a live clip (`on`) or takes their report back. The reports expire with the
 * clip. Returns the clip as it lists now, or null if it's gone.
 */
export async function reportVoice(id: string, raterHash: string, on: boolean): Promise<PublicVoice | null> {
  const v = await getMeta(id);
  if (!v || v.expiresAt <= Date.now()) return null;
  const key = reportsKey(id);
  if (on) await redis.multi().sadd(key, raterHash).pexpireat(key, v.expiresAt).exec();
  else await redis.srem(key, raterHash);
  const reports = await redis.scard(key);
  return toPublic(v, reports, raterHash, on);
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
    tx.del(audioKey(id), metaKey(id), reportsKey(id)).zrem(INDEX, id);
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

function toPublic(v: StoredVoice, reports: number, raterHash?: string, reported = false): PublicVoice {
  const { id, clusterId, cycleId, countryCode, emotion, picks, durationMs, createdAt, expiresAt } = v;
  return {
    id,
    clusterId,
    // Clips stored before links (v2) or statuses (v3) existed have neither.
    linkId: v.linkId ?? null,
    cycleId,
    countryCode,
    emotion,
    picks,
    status: v.status ?? null,
    durationMs,
    createdAt,
    expiresAt,
    reports,
    ...(raterHash ? { mine: { own: v.raterHash === raterHash, reported } } : {}),
  };
}
