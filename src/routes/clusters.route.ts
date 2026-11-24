import express, { Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { prisma } from "../lib/db";
import { getOrRotateActiveCycle } from "../lib/cycle";
import { getRatingSummaries } from "../lib/ratings";
import { RATER_HEADER, hashRater, raterIdSchema, ratingSchema } from "../lib/ratings.schema";
import { clientIp } from "../middleware/trusted-app";
import { listStoryVoices, saveVoice } from "../lib/voices";
import { MAX_AUDIO_BASE64, MAX_AUDIO_BYTES, MAX_DURATION_MS, looksLikeAudio, voiceUploadSchema } from "../lib/voices.schema";

const router = express.Router();

/** GET /api/clusters?limit=50 — active cycle plus its top clusters by article count, with reader ratings. */
router.get("/", async (req: Request, res: Response) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  try {
    const cycle = await getOrRotateActiveCycle();
    const clusters = await prisma.clusterNode.findMany({
      where: { cycleId: cycle.id },
      orderBy: [{ articleCount: "desc" }, { updatedAt: "desc" }],
      take: limit,
      include: { articles: { orderBy: { publishedAt: "desc" } } },
    });
    const ratings = await getRatingSummaries(clusters.map((c) => c.id));
    return res.json({
      cycle: {
        id: cycle.id,
        phase: cycle.phase,
        startsAt: cycle.startsAt,
        endsAt: cycle.endsAt,
      },
      count: clusters.length,
      clusters: clusters.map((c) => ({ ...c, ratings: ratings.get(c.id) })),
    });
  } catch (err) {
    console.error("[clusters] error", err);
    return res.status(500).json({ error: "internal_error" });
  }
});

// Rating again only overwrites the reader's own row, so this mainly caps fresh-id spam per user.
const ratingLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: clientIp,
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * POST /api/clusters/:id/ratings — one reader's two picks for a story.
 * Header x-mapvot-rater: the reader's random id (UUID). Rating again replaces the earlier picks.
 * Only stories in the active cycle can be rated; the slate wipes when the cycle ends.
 */
router.post("/:id/ratings", ratingLimiter, async (req: Request, res: Response) => {
  const rater = raterIdSchema.safeParse(req.header(RATER_HEADER));
  if (!rater.success) return res.status(400).json({ error: "missing_rater" });

  const parsed = ratingSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "invalid_payload", issues: z.treeifyError(parsed.error) });
  }
  const { picks, lie_source_url } = parsed.data;
  const clusterId = req.params.id;

  try {
    const [cycle, cluster] = await Promise.all([
      getOrRotateActiveCycle(),
      prisma.clusterNode.findUnique({ where: { id: clusterId }, select: { cycleId: true } }),
    ]);
    if (!cluster) return res.status(404).json({ error: "not_found" });
    if (cluster.cycleId !== cycle.id) return res.status(409).json({ error: "cycle_closed" });

    const raterHash = hashRater(rater.data);
    const data = { picks, lieSourceUrl: picks.includes("lie") ? lie_source_url! : null };
    await prisma.storyRating.upsert({
      where: { clusterId_raterHash: { clusterId, raterHash } },
      create: { clusterId, raterHash, ...data },
      update: data,
    });

    const summary = (await getRatingSummaries([clusterId])).get(clusterId);
    return res.status(201).json({ clusterId, picks, ratings: summary });
  } catch (err) {
    console.error(`[ratings] cluster ${clusterId} error`, err);
    return res.status(500).json({ error: "internal_error" });
  }
});

// Clips are public and anonymous: keep uploads per user low.
const voiceLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 6,
  keyGenerator: clientIp,
  standardHeaders: true,
  legacyHeaders: false,
});

/** The story and the active cycle, or the 404 / 409 to send instead. */
async function liveStory(clusterId: string, res: Response) {
  const [cycle, cluster] = await Promise.all([
    getOrRotateActiveCycle(),
    prisma.clusterNode.findUnique({ where: { id: clusterId }, select: { cycleId: true } }),
  ]);
  if (!cluster) {
    res.status(404).json({ error: "not_found" });
    return null;
  }
  if (cluster.cycleId !== cycle.id) {
    res.status(409).json({ error: "cycle_closed" });
    return null;
  }
  return cycle;
}

/**
 * GET /api/clusters/:id/voices — the story's live clips (under 30 minutes old), newest first.
 * Public, no login. Play each one at GET /api/voices/:voiceId/audio.
 */
router.get("/:id/voices", async (req: Request, res: Response) => {
  const clusterId = req.params.id;
  try {
    const cycle = await liveStory(clusterId, res);
    if (!cycle) return;
    const voices = await listStoryVoices(clusterId, cycle.id);
    res.set("Cache-Control", "no-store");
    return res.json({ clusterId, cycleId: cycle.id, count: voices.length, voices });
  } catch (err) {
    console.error(`[voices] list for cluster ${clusterId} error`, err);
    return res.status(500).json({ error: "internal_error" });
  }
});

/**
 * POST /api/clusters/:id/voices — publish a voice reaction (max 20 s, max 400 KB) to a story.
 * JSON body (audio as base64), header x-mapvot-rater. Anyone can list and play it for
 * 30 minutes; then Redis deletes it, and it goes sooner if the cycle ends.
 */
router.post("/:id/voices", voiceLimiter, async (req: Request, res: Response) => {
  const rater = raterIdSchema.safeParse(req.header(RATER_HEADER));
  if (!rater.success) return res.status(400).json({ error: "missing_rater" });

  const parsed = voiceUploadSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "invalid_payload", issues: z.treeifyError(parsed.error) });
  }
  const v = parsed.data;
  if (v.duration_ms > MAX_DURATION_MS) return res.status(400).json({ error: "too_long", max_ms: MAX_DURATION_MS });
  if (v.audio_base64.length > MAX_AUDIO_BASE64) return res.status(400).json({ error: "too_large", max_bytes: MAX_AUDIO_BYTES });
  const audio = Buffer.from(v.audio_base64, "base64");
  if (audio.length > MAX_AUDIO_BYTES) return res.status(400).json({ error: "too_large", max_bytes: MAX_AUDIO_BYTES });
  if (!looksLikeAudio(audio, v.mime)) return res.status(400).json({ error: "not_audio" });

  const clusterId = req.params.id;
  try {
    const cycle = await liveStory(clusterId, res);
    if (!cycle) return;

    const voice = await saveVoice(
      {
        clusterId,
        cycleId: cycle.id,
        countryCode: v.country_code,
        emotion: v.emotion,
        picks: v.picks ?? [],
        durationMs: v.duration_ms,
        mime: v.mime,
        raterHash: hashRater(rater.data),
      },
      audio,
    );
    return res.status(201).json({ voice });
  } catch (err) {
    console.error(`[voices] upload for cluster ${clusterId} error`, err);
    return res.status(500).json({ error: "internal_error" });
  }
});

export default router;
