import "dotenv/config";
import {
  DeleteMessageCommand,
  Message,
  ReceiveMessageCommand,
  SendMessageBatchCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import type { ArticlePayload, QueuedArticle } from "./news.schema";

/**
 * Locally SQS_ENDPOINT points at ElasticMQ; in production leave it unset and the
 * SDK's default credential/region chain (IAM role, env, profile) is used.
 */
export const sqs = new SQSClient({
  region: process.env.AWS_REGION ?? "us-east-1",
  ...(process.env.SQS_ENDPOINT ? { endpoint: process.env.SQS_ENDPOINT } : {}),
});

export function newsQueueUrl(): string {
  const url = process.env.SQS_NEWS_QUEUE_URL;
  if (!url) throw new Error("SQS_NEWS_QUEUE_URL is not set");
  return url;
}

const SQS_BATCH_LIMIT = 10;

export interface EnqueueResult {
  queued: ArticlePayload[];
  failed: { item: ArticlePayload; reason: string }[];
}

/**
 * Sends one SQS message per article (body = article + batch_id + source_agent),
 * 10 per SendMessageBatch call. Reports per-article failures instead of throwing.
 */
export async function enqueueArticlesBatch(
  batchId: string,
  sourceAgent: string,
  articles: ArticlePayload[],
  queueUrl = newsQueueUrl(),
): Promise<EnqueueResult> {
  const result: EnqueueResult = { queued: [], failed: [] };

  for (let start = 0; start < articles.length; start += SQS_BATCH_LIMIT) {
    const chunk = articles.slice(start, start + SQS_BATCH_LIMIT);
    try {
      const res = await sqs.send(
        new SendMessageBatchCommand({
          QueueUrl: queueUrl,
          Entries: chunk.map((article, i) => {
            const body: QueuedArticle = { ...article, batch_id: batchId, source_agent: sourceAgent };
            return { Id: String(i), MessageBody: JSON.stringify(body) };
          }),
        }),
      );
      for (const ok of res.Successful ?? []) result.queued.push(chunk[Number(ok.Id)]);
      for (const bad of res.Failed ?? []) {
        result.failed.push({ item: chunk[Number(bad.Id)], reason: bad.Message ?? bad.Code ?? "unknown" });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      for (const item of chunk) result.failed.push({ item, reason });
    }
  }

  return result;
}

/** Long-polls the news queue (up to 10 messages, 20s wait). */
export async function pollNewsQueue(abortSignal?: AbortSignal, queueUrl = newsQueueUrl()): Promise<Message[]> {
  const res = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: SQS_BATCH_LIMIT,
      WaitTimeSeconds: 20,
      MessageSystemAttributeNames: ["ApproximateReceiveCount"],
    }),
    { abortSignal },
  );
  return res.Messages ?? [];
}

export async function deleteNewsMessage(receiptHandle: string, queueUrl = newsQueueUrl()): Promise<void> {
  await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: receiptHandle }));
}
