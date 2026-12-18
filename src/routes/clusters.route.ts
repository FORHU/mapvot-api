import express, { Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { prisma } from "../lib/db";
import { getOrRotateActiveCycle } from "../lib/cycle";
import { getRatingSummaries } from "../lib/ratings";
import { RATER_HEADER, hashRater, raterIdSchema, ratingSchema } from "../lib/ratings.schema";
import { clientIp } from "../middleware/trusted-app";
import { listStoryVoices, saveVoice } from "../lib/voices";
import { parseVoiceUpload } from "../lib/voices.schema";
import { liveStory } from "../lib/live-story";
import { addLink, getStoryHistory, listLinks } from "../lib/links";
import { getCycleHistory, getParticipants, getTrending } from "../lib/insights";
import { linkCreateSchema, normalizeUrl } from "../lib/links.schema";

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
    const ids = clusters.map((c) => c.id);
    const [ratings, linkCounts] = await Promise.all([
      getRatingSummaries(ids),
      prisma.sourceLink.groupBy({ by: ["clusterId"], where: { clusterId: { in: ids } }, _count: { _all: true } }),
    ]);
    const links = new Map(linkCounts.map((l) => [l.clusterId, l._count._all]));
    return res.json({
      cycle: {
        id: cycle.id,
        phase: cycle.phase,
        startsAt: cycle.startsAt,
        endsAt: cycle.endsAt,
      },
      count: clusters.length,
      clusters: clusters.map((c) => ({ ...c, ratings: ratings.get(c.id), linkCount: links.get(c.id) ?? 0 })),
    });
  } catch (err) {
    req.log.error("[clusters] error", { err });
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
    req.log.error(`[ratings] cluster ${clusterId} error`, { err });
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
    req.log.error(`[voices] list for cluster ${clusterId} error`, { err });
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

  const upload = parseVoiceUpload(req.body);
  if (!upload.ok) return res.status(400).json(upload.error);
  const { v, audio } = upload;

  const clusterId = req.params.id;
  try {
    const cycle = await liveStory(clusterId, res);
    if (!cycle) return;

    const voice = await saveVoice(
      {
        clusterId,
        linkId: null,
        cycleId: cycle.id,
        countryCode: v.country_code,
        emotion: v.emotion,
        picks: v.picks ?? [],
        status: null,
        durationMs: v.duration_ms,
        mime: v.mime,
        raterHash: hashRater(rater.data),
      },
      audio,
    );
    return res.status(201).json({ voice });
  } catch (err) {
    req.log.error(`[voices] upload for cluster ${clusterId} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

// Adding a link is cheap to repeat; this caps a user flooding one map.
const linkLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  keyGenerator: clientIp,
  standardHeaders: true,
  legacyHeaders: false,
});

/** The reader's hashed id when the request carries a valid one (it's optional on reads). */
const optionalRater = (req: Request) => {
  const r = raterIdSchema.safeParse(req.header(RATER_HEADER));
  return r.success ? hashRater(r.data) : undefined;
};

/**
 * GET /api/clusters/:id/links — the story's whole mind map, flat (parentId builds the tree),
 * most-added first. With x-mapvot-rater, each link also says whether this reader added or marked it.
 */
router.get("/:id/links", async (req: Request, res: Response) => {
  const clusterId = req.params.id;
  try {
    const exists = await prisma.clusterNode.findUnique({ where: { id: clusterId }, select: { id: true } });
    if (!exists) return res.status(404).json({ error: "not_found" });
    const links = await listLinks(clusterId, optionalRater(req));
    res.set("Cache-Control", "no-store");
    return res.json({ clusterId, count: links.length, links });
  } catch (err) {
    req.log.error(`[links] list for cluster ${clusterId} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

/**
 * POST /api/clusters/:id/links — add a source against or in support of the headline
 * (no parent_id) or of one of its links. Re-linking the same source adds +1 (once per reader).
 * 201 when the link is new, 200 when it already existed.
 */
router.post("/:id/links", linkLimiter, async (req: Request, res: Response) => {
  const rater = raterIdSchema.safeParse(req.header(RATER_HEADER));
  if (!rater.success) return res.status(400).json({ error: "missing_rater" });

  const parsed = linkCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "invalid_payload", issues: z.treeifyError(parsed.error) });
  }
  const norm = normalizeUrl(parsed.data.url);
  if (!norm) return res.status(400).json({ error: "invalid_url" });

  const clusterId = req.params.id;
  try {
    const cycle = await liveStory(clusterId, res);
    if (!cycle) return;
    const result = await addLink(
      {
        clusterId,
        parentId: parsed.data.parent_id ?? null,
        stance: parsed.data.stance,
        url: norm.url,
        host: norm.host,
        title: parsed.data.title ?? null,
      },
      hashRater(rater.data),
      parsed.data.country_code ?? null,
    );
    switch (result.kind) {
      case "parent_not_found":
        return res.status(404).json({ error: "parent_not_found" });
      case "too_deep":
        return res.status(422).json({ error: "too_deep" });
      case "story_full":
        return res.status(422).json({ error: "story_full" });
      case "ok":
        return res.status(result.created ? 201 : 200).json({ link: result.link, created: result.created });
    }
  } catch (err) {
    req.log.error(`[links] add to cluster ${clusterId} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

/**
 * GET /api/clusters/:id/participants — Who joined: everyone who added, marked, reported or spoke
 * on a claim, by home country (as their client sent it), to expose campaigns and foreign influence.
 */
router.get("/:id/participants", async (req: Request, res: Response) => {
  const clusterId = req.params.id;
  try {
    const exists = await prisma.clusterNode.findUnique({ where: { id: clusterId }, select: { id: true } });
    if (!exists) return res.status(404).json({ error: "not_found" });
    return res.json({ clusterId, ...(await getParticipants(clusterId)) });
  } catch (err) {
    req.log.error(`[participants] cluster ${clusterId} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

/**
 * GET /api/clusters/:id/trending?limit=5 — the story's hottest claims by votes, voices and new
 * claims in the last hour (votes + voices×3 + claims×8), each saying whether it's rising, and the
 * whole story's activity in that hour.
 */
router.get("/:id/trending", async (req: Request, res: Response) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 5, 1), 20);
  const clusterId = req.params.id;
  try {
    const exists = await prisma.clusterNode.findUnique({ where: { id: clusterId }, select: { id: true } });
    if (!exists) return res.status(404).json({ error: "not_found" });
    res.set("Cache-Control", "no-store");
    return res.json({ clusterId, ...(await getTrending(clusterId, limit)) });
  } catch (err) {
    req.log.error(`[trending] cluster ${clusterId} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

/**
 * GET /api/clusters/:id/cycles?days=7 — the issue one 12-hour cycle at a time (each cycle's map
 * starts empty; these numbers carry over): marks, claims by side and voice feelings, in total and
 * by country. Works for stories from ended cycles too.
 */
router.get("/:id/cycles", async (req: Request, res: Response) => {
  const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 30);
  const clusterId = req.params.id;
  try {
    const cycles = await getCycleHistory(clusterId, days);
    if (!cycles) return res.status(404).json({ error: "not_found" });
    return res.json({ clusterId, days, cycles });
  } catch (err) {
    req.log.error(`[cycles] cluster ${clusterId} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

/**
 * GET /api/clusters/:id/history?days=30 — the issue's mood per day while it keeps recurring
 * across cycles (open / high / low / close sentiment, like a stock chart) and its link marks.
 * Works for stories from ended cycles too.
 */
router.get("/:id/history", async (req: Request, res: Response) => {
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 90);
  const clusterId = req.params.id;
  try {
    const history = await getStoryHistory(clusterId, days);
    if (!history) return res.status(404).json({ error: "not_found" });
    return res.json({ clusterId, days, history });
  } catch (err) {
    req.log.error(`[history] cluster ${clusterId} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

export default router;
