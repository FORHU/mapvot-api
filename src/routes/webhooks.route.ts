import express, { Request, Response } from "express";
import { timingSafeEqual } from "crypto";
import { z } from "zod";
import { claimArticleUrl, releaseArticleUrl } from "../lib/redis";
import { enqueueArticlesBatch } from "../lib/sqs";
import { newsWebhookSchema } from "../lib/news.schema";

const router = express.Router();

function isValidApiKey(provided: string | undefined): boolean {
  const expected = process.env.MAPVOT_WEBHOOK_SECRET;
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** POST /api/webhooks/news — Grok bot ingestion webhook. */
router.post("/news", async (req: Request, res: Response) => {
  if (!isValidApiKey(req.header("x-api-key"))) {
    return res.status(401).json({ error: "unauthorized" });
  }

  const parsed = newsWebhookSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "invalid_payload", issues: z.treeifyError(parsed.error) });
  }
  const { batch_id, source_agent, articles } = parsed.data;

  try {
    // Dedupe within the batch first, then across batches via Redis (24h window).
    const unique = [...new Map(articles.map((a) => [a.source_url, a])).values()];
    const claims = await Promise.all(unique.map((a) => claimArticleUrl(a.source_url)));
    const fresh = unique.filter((_, i) => claims[i]);

    const { queued, failed } = await enqueueArticlesBatch(batch_id, source_agent, fresh);

    // Un-claim anything SQS rejected so the bot can resend it.
    await Promise.all(failed.map((f) => releaseArticleUrl(f.item.source_url)));

    if (failed.length > 0 && queued.length === 0) {
      req.log.error(`[webhook] batch ${batch_id}: enqueue failed`, { err: failed[0].reason });
      return res.status(503).json({ error: "queue_unavailable", batch_id });
    }

    return res.status(202).json({
      status: "accepted",
      batch_id,
      queued: queued.length,
      skipped_duplicates: articles.length - fresh.length,
      ...(failed.length > 0 ? { failed: failed.map((f) => f.item.source_url) } : {}),
    });
  } catch (err) {
    req.log.error(`[webhook] batch ${batch_id} error`, { err });
    return res.status(500).json({ error: "internal_error", batch_id });
  }
});

export default router;
