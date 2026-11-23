import { createHash } from "crypto";
import { z } from "zod";

export const INDICATORS = ["mis", "bias", "lie", "trust", "acc", "rec"] as const;
export type Indicator = (typeof INDICATORS)[number];

/** Header carrying the reader's random, browser-kept id. Sent by mapvot-app's server proxy. */
export const RATER_HEADER = "x-mapvot-rater";

/** Body of POST /api/clusters/:id/ratings. */
export const ratingSchema = z
  .object({
    picks: z
      .array(z.enum(INDICATORS))
      .length(2)
      .refine((p) => p[0] !== p[1], "picks must be two different indicators"),
    lie_source_url: z.url({ protocol: /^https?$/ }).max(2048).nullish(),
  })
  .refine((r) => !r.picks.includes("lie") || !!r.lie_source_url, {
    message: "a lie pick needs a source link",
    path: ["lie_source_url"],
  });

export const raterIdSchema = z.uuid();

/** Raw rater ids never reach the database: store a salted hash instead. */
export function hashRater(raterId: string): string {
  const salt = process.env.RATER_HASH_SECRET ?? "";
  return createHash("sha256").update(`${salt}:${raterId}`).digest("hex");
}
