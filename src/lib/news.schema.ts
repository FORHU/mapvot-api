import { z } from "zod";
import { toHttpsImageUrl } from "./image-check";

export const newsCategorySchema = z.enum(["Economic", "Political", "Social"]);

export const articleSchema = z.object({
  title: z.string().trim().min(3).max(300),
  summary: z.string().trim().min(5).max(1000),
  publisher: z.string().trim().min(1).max(120),
  source_url: z.url(),
  /**
   * Lead image of the article (og:image). Optional; null/omitted when the bot has none.
   * http links are accepted but upgraded to https, so only https is ever stored.
   */
  image_url: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .nullish()
    .transform((u) => toHttpsImageUrl(u)),
  published_at: z.iso.datetime({ offset: true }),
  location: z.object({
    city: z.string().trim().min(1),
    country_code: z.string().trim().length(2).toUpperCase(),
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  initial_sentiment: z.number().min(-1).max(1),
  suggested_category: newsCategorySchema,
});

/** Contract for POST /api/webhooks/news (Grok bot). */
export const newsWebhookSchema = z.object({
  batch_id: z.string().trim().min(1),
  source_agent: z.string().trim().min(1),
  articles: z.array(articleSchema).min(1).max(100),
});

export type ArticlePayload = z.infer<typeof articleSchema>;
export type NewsWebhookPayload = z.infer<typeof newsWebhookSchema>;

/** What travels through SQS: one article plus its batch provenance. */
export const queuedArticleSchema = articleSchema.extend({
  batch_id: z.string(),
  source_agent: z.string(),
});
export type QueuedArticle = z.infer<typeof queuedArticleSchema>;
