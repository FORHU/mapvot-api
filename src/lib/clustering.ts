import { randomUUID } from "crypto";
import { prisma } from "./db";
import { getOrRotateActiveCycle } from "./cycle";
import { embedText, toVectorLiteral } from "./embeddings";
import { isImageReachable, toHttpsImageUrl } from "./image-check";
import type { QueuedArticle } from "./news.schema";

export const SIMILARITY_THRESHOLD = Number(process.env.CLUSTER_SIMILARITY_THRESHOLD ?? 0.82);

export type ClusterOutcome =
  | { kind: "attached"; clusterId: string; similarity: number }
  | { kind: "created"; clusterId: string }
  | { kind: "already_ingested"; clusterId: string };

/**
 * Persists one article: attaches it to the most similar cluster in the active cycle
 * (cosine similarity >= threshold) or creates a new cluster for it.
 * Idempotent on source_url, so SQS redeliveries are safe.
 */
export async function ingestArticle(article: QueuedArticle): Promise<ClusterOutcome> {
  const existing = await prisma.articleLink.findUnique({
    where: { sourceUrl: article.source_url },
    select: { clusterId: true },
  });
  if (existing) return { kind: "already_ingested", clusterId: existing.clusterId };

  // The image check runs alongside embedding (not inside the transaction), so it adds
  // little or no time to ingestion. A broken image is stored as null, which lets the
  // next article in the story supply the cover via COALESCE below.
  const candidateImage = toHttpsImageUrl(article.image_url);
  const [cycle, embedding, imageUrl] = await Promise.all([
    getOrRotateActiveCycle(),
    embedText(`${article.title}. ${article.summary}`),
    candidateImage ? isImageReachable(candidateImage).then((ok) => (ok ? candidateImage : null)) : null,
  ]);
  const vector = toVectorLiteral(embedding);

  const articleData = {
    title: article.title,
    summary: article.summary,
    publisher: article.publisher,
    sourceUrl: article.source_url,
    imageUrl,
    publishedAt: new Date(article.published_at),
    city: article.location.city,
    countryCode: article.location.country_code,
    lat: article.location.lat,
    lng: article.location.lng,
    initialSentiment: article.initial_sentiment,
    category: article.suggested_category,
    batchId: article.batch_id,
    sourceAgent: article.source_agent,
  };

  return prisma.$transaction(async (tx) => {
    // Nearest cluster in this cycle; lock it so concurrent workers can't race the rolling average.
    const [match] = await tx.$queryRaw<{ id: string; similarity: number }[]>`
      SELECT id, 1 - (embedding <=> ${vector}::vector) AS similarity
      FROM "ClusterNode"
      WHERE "cycleId" = ${cycle.id}
      ORDER BY embedding <=> ${vector}::vector
      LIMIT 1
      FOR UPDATE`;

    if (match && match.similarity >= SIMILARITY_THRESHOLD) {
      await tx.$executeRaw`
        UPDATE "ClusterNode"
        SET "sentimentScore" = ("sentimentScore" * "articleCount" + ${article.initial_sentiment}) / ("articleCount" + 1),
            "articleCount"   = "articleCount" + 1,
            "imageUrl"       = COALESCE("imageUrl", ${articleData.imageUrl}),
            "updatedAt"      = now()
        WHERE id = ${match.id}`;
      await tx.articleLink.create({ data: { ...articleData, clusterId: match.id, similarity: match.similarity } });
      return { kind: "attached", clusterId: match.id, similarity: match.similarity };
    }

    const clusterId = randomUUID();
    await tx.$executeRaw`
      INSERT INTO "ClusterNode"
        (id, "cycleId", "l1Theme", "l2Category", "aiSummary", city, "countryCode", lat, lng,
         "sentimentScore", "articleCount", "imageUrl", embedding, "createdAt", "updatedAt")
      VALUES
        (${clusterId}, ${cycle.id}, ${article.title}, ${article.suggested_category}::"NewsCategory",
         ${article.summary}, ${article.location.city}, ${article.location.country_code},
         ${article.location.lat}, ${article.location.lng}, ${article.initial_sentiment}, 1,
         ${articleData.imageUrl}, ${vector}::vector, now(), now())`;
    await tx.articleLink.create({ data: { ...articleData, clusterId, similarity: 1 } });
    return { kind: "created", clusterId };
  });
}
