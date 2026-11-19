import "dotenv/config";
import type { Message } from "@aws-sdk/client-sqs";
import { deleteNewsMessage, newsQueueUrl, pollNewsQueue } from "../lib/sqs";
import { ingestArticle, SIMILARITY_THRESHOLD } from "../lib/clustering";
import { queuedArticleSchema } from "../lib/news.schema";
import { usingFallbackEmbeddings } from "../lib/embeddings";
import { prisma } from "../lib/db";
import { redis } from "../lib/redis";

const controller = new AbortController();
let stopping = false;

/**
 * Handles one message. Deletes it only after the DB write succeeds; on error the message
 * becomes visible again after the visibility timeout and, after 3 receives, ElasticMQ/SQS
 * moves it to mapvot-news-ingestion-dlq (redrive policy on the queue).
 */
async function handleMessage(msg: Message): Promise<void> {
  const attempt = msg.Attributes?.ApproximateReceiveCount ?? "?";
  try {
    const article = queuedArticleSchema.parse(JSON.parse(msg.Body ?? ""));
    const outcome = await ingestArticle(article);
    await deleteNewsMessage(msg.ReceiptHandle!);

    const detail =
      outcome.kind === "attached" ? `sim=${outcome.similarity.toFixed(3)}` : "";
    console.log(`[worker] ${outcome.kind.padEnd(16)} cluster=${outcome.clusterId} ${detail} :: ${article.title}`);
  } catch (err) {
    console.error(`[worker] failed message ${msg.MessageId} (attempt ${attempt}); leaving for retry`, err);
  }
}

async function run(): Promise<void> {
  console.log(
    `[worker] polling ${newsQueueUrl()} (threshold=${SIMILARITY_THRESHOLD}, ` +
      `embeddings=${usingFallbackEmbeddings() ? "lexical-fallback" : "openai"})`,
  );

  while (!stopping) {
    let messages: Message[];
    try {
      messages = await pollNewsQueue(controller.signal);
    } catch (err) {
      if (stopping) break;
      console.error("[worker] poll error, retrying in 5s", err);
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    // Sequential on purpose: two similar articles in one poll must see each other's cluster.
    for (const msg of messages) await handleMessage(msg);
  }
}

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`[worker] ${signal} received, shutting down`);
  controller.abort();
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

run()
  .catch((err) => {
    console.error("[worker] fatal", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
  });
