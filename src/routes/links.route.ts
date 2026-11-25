import express, { Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { getLink, linkStory, markLink, unmarkLink } from "../lib/links";
import { markSchema } from "../lib/links.schema";
import { liveStory } from "../lib/live-story";
import { RATER_HEADER, hashRater, raterIdSchema } from "../lib/ratings.schema";
import { listLinkVoices, saveVoice } from "../lib/voices";
import { parseVoiceUpload } from "../lib/voices.schema";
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

/** GET /api/links/:id — one link with its adds and marks (and this reader's, with x-mapvot-rater). */
router.get("/:id", async (req: Request, res: Response) => {
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) return res.status(404).json({ error: "not_found" });
  try {
    const r = rater(req);
    const link = await getLink(id.data, r.success ? hashRater(r.data) : undefined);
    if (!link) return res.status(404).json({ error: "not_found" });
    res.set("Cache-Control", "no-store");
    return res.json({ link });
  } catch (err) {
    console.error(`[links] get ${req.params.id} error`, err);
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
 * POST /api/links/:id/marks — the reader's one mark on a link: trust, acc, rec, mis, bias or lie
 * (a lie needs lie_source_url). Marking again replaces it. Header x-mapvot-rater.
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
    const link = await markLink(live.linkId, hashRater(r.data), parsed.data.mark, parsed.data.lie_source_url ?? null);
    return res.status(201).json({ link });
  } catch (err) {
    console.error(`[links] mark ${req.params.id} error`, err);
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
    console.error(`[links] unmark ${req.params.id} error`, err);
    return res.status(500).json({ error: "internal_error" });
  }
});

/** GET /api/links/:id/voices — the link's live clips (under 30 minutes old), newest first. */
router.get("/:id/voices", async (req: Request, res: Response) => {
  try {
    const live = await liveLink(req, res);
    if (!live) return;
    const voices = await listLinkVoices(live.linkId, live.cycle.id);
    res.set("Cache-Control", "no-store");
    return res.json({ linkId: live.linkId, cycleId: live.cycle.id, count: voices.length, voices });
  } catch (err) {
    console.error(`[voices] list for link ${req.params.id} error`, err);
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
 * POST /api/links/:id/voices — a 20-second voice on a link. Same body and limits as
 * POST /api/clusters/:id/voices; the clip is listed on the link and on its story for 30 minutes.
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
    const voice = await saveVoice(
      {
        clusterId: live.clusterId,
        linkId: live.linkId,
        cycleId: live.cycle.id,
        countryCode: v.country_code,
        emotion: v.emotion,
        picks: v.picks ?? [],
        durationMs: v.duration_ms,
        mime: v.mime,
        raterHash: hashRater(r.data),
      },
      audio,
    );
    return res.status(201).json({ voice });
  } catch (err) {
    console.error(`[voices] upload for link ${req.params.id} error`, err);
    return res.status(500).json({ error: "internal_error" });
  }
});

export default router;
