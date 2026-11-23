import express, { Request, Response } from "express";
import { z } from "zod";
import { getOrRotateActiveCycle } from "../lib/cycle";
import { getVoiceAudio, listVoices } from "../lib/voices";

const router = express.Router();

/** GET /api/voices — every live (under 30 min old) clip in the active cycle, newest first. */
router.get("/", async (_req: Request, res: Response) => {
  try {
    const cycle = await getOrRotateActiveCycle();
    const voices = await listVoices(cycle.id);
    return res.json({ cycleId: cycle.id, count: voices.length, voices });
  } catch (err) {
    console.error("[voices] list error", err);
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
    console.error(`[voices] audio ${req.params.id} error`, err);
    return res.status(500).json({ error: "internal_error" });
  }
});

export default router;
