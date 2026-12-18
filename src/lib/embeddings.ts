import logger from "../utils/logger";
import "dotenv/config";
import { createHash } from "crypto";
import OpenAI from "openai";

export const EMBEDDING_MODEL = "text-embedding-3-small";
export const EMBEDDING_DIMENSIONS = 1536;

let client: OpenAI | null = null;
let warnedFallback = false;

/**
 * Real OpenAI keys start with "sk-". Anything else (unset, or a placeholder such as "test"
 * while the real key is pending) uses the fallback; otherwise every embedding call would
 * 401 and each article would retry its way into the DLQ.
 */
export function usingFallbackEmbeddings(): boolean {
  return !process.env.OPENAI_API_KEY?.startsWith("sk-");
}

/**
 * Embeds text with OpenAI text-embedding-3-small. Without OPENAI_API_KEY it falls back to a
 * deterministic lexical embedding so the pipeline can run locally.
 */
export async function embedText(text: string): Promise<number[]> {
  if (usingFallbackEmbeddings()) {
    if (!warnedFallback) {
      logger.warn(
        "OPENAI_API_KEY not set or not a real key (sk-...) — using deterministic lexical fallback embeddings",
        { scope: "embeddings" },
      );
      warnedFallback = true;
    }
    return fallbackEmbedding(text);
  }
  client ??= new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const res = await client.embeddings.create({ model: EMBEDDING_MODEL, input: text });
  return res.data[0].embedding;
}

const STOPWORDS = new Set(
  (
    "a an and are as at be been by for from has have in into is it its of on or that the this to was were will with " +
    "after amid over says said new its their his her than more about up out after before against during"
  ).split(" "),
);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
    .map((t) => (t.length > 4 && t.endsWith("s") ? t.slice(0, -1) : t)); // crude plural folding
}

/**
 * Feature-hashed bag-of-words (signed hashing trick), L2-normalised.
 * Cosine similarity reflects shared vocabulary, which is a usable stand-in for semantics in local tests —
 * NOT a substitute for real embeddings when tuning the 0.82 threshold.
 */
export function fallbackEmbedding(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const token of tokenize(text)) {
    const h = createHash("sha256").update(token).digest();
    const index = h.readUInt32BE(0) % EMBEDDING_DIMENSIONS;
    const sign = h[4] & 1 ? 1 : -1;
    vec[index] += sign;
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  if (norm === 0) {
    vec[0] = 1;
    return vec;
  }
  return vec.map((v) => v / norm);
}

/** pgvector text literal, e.g. "[0.1,0.2,...]". */
export function toVectorLiteral(vec: number[]): string {
  return `[${vec.join(",")}]`;
}
