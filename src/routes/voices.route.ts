import express, { Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { getOrRotateActiveCycle } from "../lib/cycle";
import { RATER_HEADER, hashRater, raterIdSchema } from "../lib/ratings.schema";
import { getVoiceAudio, listVoices, reportVoice } from "../lib/voices";
import { clientIp } from "../middleware/trusted-app";

const router = express.Router();

const rater = (req: Request) => raterIdSchema.safeParse(req.header(RATER_HEADER));

/** GET /api/voices — every live (under 30 min old) clip in the active cycle, newest first. */
router.get("/", async (req: Request, res: Response) => {
  try {
    const cycle = await getOrRotateActiveCycle();
    const r = rater(req);
    const voices = await listVoices(cycle.id, r.success ? hashRater(r.data) : undefined);
    return res.json({ cycleId: cycle.id, count: voices.length, voices });
  } catch (err) {
    req.log.error("[voices] list error", { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

/** GET /api/voices/:id/audio — the clip itself. 404 once it has expired. */
router.get("/:id/audio", async (req: Request, res: Response) => {
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) return res.status(404).json({ error: "not_found" });
  try {
    const clip = await getVoiceAudio(id.data);
    if (!clip) return res.status(404).json({ error: "not_found" });
    res.set({
      "Content-Type": clip.mime,
      "Content-Length": String(clip.audio.length),
      // Short: the clip disappears after 30 minutes and must not outlive that in caches.
      "Cache-Control": "public, max-age=60",
      "Content-Disposition": "inline",
    });
    return res.send(clip.audio);
  } catch (err) {
    req.log.error(`[voices] audio ${req.params.id} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

const reportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: clientIp,
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * POST /api/voices/:id/reports — report a live clip (once per reader); DELETE takes it back.
 * Nothing is deleted early: at 3 reports a clip drops to the bottom of its lists. The reports go
 * when the clip does. 404 once it has expired. Header x-mapvot-rater.
 */
for (const [method, on] of [["post", true], ["delete", false]] as const) {
  router[method]("/:id/reports", reportLimiter, async (req: Request, res: Response) => {
    const r = rater(req);
    if (!r.success) return res.status(400).json({ error: "missing_rater" });
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) return res.status(404).json({ error: "not_found" });
    try {
      const voice = await reportVoice(id.data, hashRater(r.data), on);
      if (!voice) return res.status(404).json({ error: "not_found" });
      return res.status(on ? 201 : 200).json({ voice });
    } catch (err) {
      req.log.error(`[voices] report ${req.params.id} error`, { err });
      return res.status(500).json({ error: "internal_error" });
    }
  });
}

export default router;
