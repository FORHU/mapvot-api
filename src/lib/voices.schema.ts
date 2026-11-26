import { z } from "zod";
import { INDICATORS } from "./ratings.schema";

/** Clips are public for 30 minutes, then Redis deletes them. */
export const VOICE_TTL_SECONDS = 30 * 60;
/** 20 s of Opus/AAC is ~50-200 KB; this leaves headroom without inviting big uploads. */
export const MAX_AUDIO_BYTES = 400_000;
/** Base64 length of MAX_AUDIO_BYTES: anything longer decodes to more than the limit. */
export const MAX_AUDIO_BASE64 = Math.ceil(MAX_AUDIO_BYTES / 3) * 4;
export const MAX_DURATION_MS = 20_000;

/** The six feelings a voice carries (MapVot v3). */
export const EMOTIONS = ["Angry", "Sad", "Frustrated", "Overwhelmed", "Hopeful", "Happy"] as const;
export type Emotion = (typeof EMOTIONS)[number];
/** Feelings from before v3, still sent by older clients: stored as their nearest v3 feeling. */
export const LEGACY_EMOTIONS = { Worried: "Overwhelmed", Relieved: "Happy" } as const satisfies Record<string, Emotion>;
/** The status a speaker can tag their voice with: any of the six indicators (not "Not related"). */
export const VOICE_STATUSES = INDICATORS;
export const AUDIO_MIMES = ["audio/webm", "audio/ogg", "audio/mp4"] as const;
export type AudioMime = (typeof AUDIO_MIMES)[number];

/** Body of POST /api/clusters/:id/voices (JSON, audio as base64). */
export const voiceUploadSchema = z.object({
  /** MediaRecorder's mimeType, e.g. "audio/webm;codecs=opus". Parameters are dropped. */
  mime: z
    .string()
    .max(100)
    .transform((m) => m.split(";")[0].trim().toLowerCase())
    .pipe(z.enum(AUDIO_MIMES)),
  // Size is checked in the route, so an oversized clip gets a clear `too_large` error.
  audio_base64: z.base64().min(1),
  duration_ms: z.number().int().min(500),
  emotion: z
    .enum([...EMOTIONS, ...(Object.keys(LEGACY_EMOTIONS) as (keyof typeof LEGACY_EMOTIONS)[])])
    .transform((e): Emotion => (e in LEGACY_EMOTIONS ? LEGACY_EMOTIONS[e as keyof typeof LEGACY_EMOTIONS] : (e as Emotion))),
  country_code: z.string().trim().length(2).toUpperCase(),
  picks: z.array(z.enum(INDICATORS)).length(2).optional(),
  /** How the speaker marks the claim they speak to (voices on claims only). */
  status: z.enum(VOICE_STATUSES).nullish(),
});

/** Checks the file really is the container it claims to be (by magic bytes), not just its label. */
export function looksLikeAudio(buf: Buffer, mime: AudioMime): boolean {
  if (buf.length < 12) return false;
  switch (mime) {
    case "audio/webm":
      return buf.readUInt32BE(0) === 0x1a45dfa3; // EBML header
    case "audio/ogg":
      return buf.toString("latin1", 0, 4) === "OggS";
    case "audio/mp4":
      return buf.toString("latin1", 4, 8) === "ftyp";
  }
}

export type VoiceUpload = z.infer<typeof voiceUploadSchema>;

/** Validates an upload body: the parsed fields and decoded audio, or the 400 body to send. */
export function parseVoiceUpload(
  body: unknown,
): { ok: true; v: VoiceUpload; audio: Buffer } | { ok: false; error: Record<string, unknown> } {
  const parsed = voiceUploadSchema.safeParse(body);
  if (!parsed.success) return { ok: false, error: { error: "invalid_payload", issues: z.treeifyError(parsed.error) } };
  const v = parsed.data;
  if (v.duration_ms > MAX_DURATION_MS) return { ok: false, error: { error: "too_long", max_ms: MAX_DURATION_MS } };
  if (v.audio_base64.length > MAX_AUDIO_BASE64) return { ok: false, error: { error: "too_large", max_bytes: MAX_AUDIO_BYTES } };
  const audio = Buffer.from(v.audio_base64, "base64");
  if (audio.length > MAX_AUDIO_BYTES) return { ok: false, error: { error: "too_large", max_bytes: MAX_AUDIO_BYTES } };
  if (!looksLikeAudio(audio, v.mime)) return { ok: false, error: { error: "not_audio" } };
  return { ok: true, v, audio };
}
