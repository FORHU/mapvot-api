import express, { Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { getLink, joinStory, linkStory, markLink, reportLink, tallyVoice, unmarkLink } from "../lib/links";
import { MARKS, markSchema, reportSchema } from "../lib/links.schema";
import { liveStory } from "../lib/live-story";
import { RATER_HEADER, hashRater, raterIdSchema } from "../lib/ratings.schema";
import { VOICES_PER_LINK, listLinkVoices, saveVoice, voiceQuota } from "../lib/voices";
import { EMOTIONS, parseVoiceUpload } from "../lib/voices.schema";
import { clientIp } from "../middleware/trusted-app";

const router = express.Router();

/** The link's story if the link exists and its story is in the active cycle; otherwise sends 404/409. */
async function liveLink(req: Request, res: Response) {
  const id = z.uuid().safeParse(req.params.id);
  const clusterId = id.success ? await linkStory(id.data) : null;
  if (!id.success || !clusterId) {
    res.status(404).json({ error: "not_found" });
    return null;
  }
  const cycle = await liveStory(clusterId, res);
  return cycle ? { linkId: id.data, clusterId, cycle } : null;
}

const rater = (req: Request) => raterIdSchema.safeParse(req.header(RATER_HEADER));

/**
 * GET /api/links/:id — one link with its adds, marks, reports and kept voice tallies. With
 * x-mapvot-rater, also this reader's own add, mark and report, and how many more voices they
 * may post on it now (`voiceQuota`: left of VOICES_PER_LINK, and when the next slot frees).
 */
router.get("/:id", async (req: Request, res: Response) => {
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) return res.status(404).json({ error: "not_found" });
  try {
    const r = rater(req);
    const hash = r.success ? hashRater(r.data) : undefined;
    const link = await getLink(id.data, hash);
    if (!link) return res.status(404).json({ error: "not_found" });
    res.set("Cache-Control", "no-store");
    if (!hash) return res.json({ link });
    const q = await voiceQuota(link.id, hash);
    return res.json({ link, voiceQuota: { limit: VOICES_PER_LINK, left: q.left, nextAt: q.nextAt } });
  } catch (err) {
    req.log.error(`[links] get ${req.params.id} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

// Re-marking only overwrites the reader's own row; this caps fresh-id spam per user.
const markLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  keyGenerator: clientIp,
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * POST /api/links/:id/marks — the reader's one mark on a link: trust, acc, rec, mis, bias, lie
 * (needs lie_source_url) or unrel (Not related). Marking again replaces it. Optional
 * country_code (the reader's home country) feeds Who joined. Header x-mapvot-rater.
 */
router.post("/:id/marks", markLimiter, async (req: Request, res: Response) => {
  const r = rater(req);
  if (!r.success) return res.status(400).json({ error: "missing_rater" });
  const parsed = markSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "invalid_payload", issues: z.treeifyError(parsed.error) });
  }
  try {
    const live = await liveLink(req, res);
    if (!live) return;
    const link = await markLink(live.linkId, hashRater(r.data), parsed.data.mark, parsed.data.lie_source_url ?? null, {
      clusterId: live.clusterId,
      countryCode: parsed.data.country_code ?? null,
    });
    return res.status(201).json({ link });
  } catch (err) {
    req.log.error(`[links] mark ${req.params.id} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

/** DELETE /api/links/:id/marks — take back the reader's mark. */
router.delete("/:id/marks", markLimiter, async (req: Request, res: Response) => {
  const r = rater(req);
  if (!r.success) return res.status(400).json({ error: "missing_rater" });
  try {
    const live = await liveLink(req, res);
    if (!live) return;
    return res.json({ link: await unmarkLink(live.linkId, hashRater(r.data)) });
  } catch (err) {
    req.log.error(`[links] unmark ${req.params.id} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

// Reports only toggle the reader's own row; this caps fresh-id spam per user.
const reportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: clientIp,
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * POST /api/links/:id/reports — report a claim (once per reader). Nothing is deleted: at 10
 * reports it lists below the other claims. DELETE takes the report back. Header x-mapvot-rater.
 */
router.post("/:id/reports", reportLimiter, async (req: Request, res: Response) => {
  const r = rater(req);
  if (!r.success) return res.status(400).json({ error: "missing_rater" });
  const parsed = reportSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "invalid_payload", issues: z.treeifyError(parsed.error) });
  try {
    const live = await liveLink(req, res);
    if (!live) return;
    const link = await reportLink(live.linkId, live.clusterId, hashRater(r.data), true, parsed.data.country_code ?? null);
    return res.status(201).json({ link });
  } catch (err) {
    req.log.error(`[links] report ${req.params.id} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

router.delete("/:id/reports", reportLimiter, async (req: Request, res: Response) => {
  const r = rater(req);
  if (!r.success) return res.status(400).json({ error: "missing_rater" });
  try {
    const live = await liveLink(req, res);
    if (!live) return;
    return res.json({ link: await reportLink(live.linkId, live.clusterId, hashRater(r.data), false, null) });
  } catch (err) {
    req.log.error(`[links] unreport ${req.params.id} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

/** Filters for a voice list: ?emotion=Angry and/or ?status=bias. */
const voiceFilter = z.object({ emotion: z.enum(EMOTIONS).optional(), status: z.enum(MARKS).optional() });

/**
 * GET /api/links/:id/voices — the link's live clips (under 30 minutes old), newest first, with
 * reported ones (3+ reports) at the bottom. Filter with ?emotion= and ?status=. With
 * x-mapvot-rater each clip says whether it's the reader's own and whether they reported it.
 */
router.get("/:id/voices", async (req: Request, res: Response) => {
  const f = voiceFilter.safeParse(req.query);
  if (!f.success) return res.status(400).json({ error: "invalid_filter", issues: z.treeifyError(f.error) });
  try {
    const live = await liveLink(req, res);
    if (!live) return;
    const r = rater(req);
    const voices = (await listLinkVoices(live.linkId, live.cycle.id, r.success ? hashRater(r.data) : undefined)).filter(
      (v) => (!f.data.emotion || v.emotion === f.data.emotion) && (!f.data.status || v.status === f.data.status),
    );
    res.set("Cache-Control", "no-store");
    return res.json({ linkId: live.linkId, cycleId: live.cycle.id, count: voices.length, voices });
  } catch (err) {
    req.log.error(`[voices] list for link ${req.params.id} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

// Clips are public and anonymous: keep uploads per user low (shared budget with story clips is not needed).
const voiceLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 6,
  keyGenerator: clientIp,
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * POST /api/links/:id/voices — a 20-second voice on a link. Same body as
 * POST /api/clusters/:id/voices, plus an optional `status` (how the speaker marks the claim).
 * Each reader may post VOICES_PER_LINK voices per claim every 30 minutes (429 voice_limit,
 * with next_at). The clip is listed on the link and on its story for 30 minutes; its feeling,
 * status and country stay counted on the claim after that.
 */
router.post("/:id/voices", voiceLimiter, async (req: Request, res: Response) => {
  const r = rater(req);
  if (!r.success) return res.status(400).json({ error: "missing_rater" });
  const upload = parseVoiceUpload(req.body);
  if (!upload.ok) return res.status(400).json(upload.error);
  const { v, audio } = upload;
  try {
    const live = await liveLink(req, res);
    if (!live) return;
    const raterHash = hashRater(r.data);
    const quota = await voiceQuota(live.linkId, raterHash);
    if (quota.left === 0) return res.status(429).json({ error: "voice_limit", limit: VOICES_PER_LINK, next_at: quota.nextAt });
    const voice = await saveVoice(
      {
        clusterId: live.clusterId,
        linkId: live.linkId,
        cycleId: live.cycle.id,
        countryCode: v.country_code,
        emotion: v.emotion,
        picks: v.picks ?? [],
        status: v.status ?? null,
        durationMs: v.duration_ms,
        mime: v.mime,
        raterHash,
      },
      audio,
    );
    await Promise.all([
      tallyVoice({ linkId: live.linkId, emotion: v.emotion, status: v.status ?? null, countryCode: v.country_code, at: new Date(voice.createdAt) }),
      joinStory(live.clusterId, raterHash, v.country_code),
    ]);
    return res.status(201).json({ voice, voiceQuota: { limit: VOICES_PER_LINK, left: quota.left - 1 } });
  } catch (err) {
    req.log.error(`[voices] upload for link ${req.params.id} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

export default router;
