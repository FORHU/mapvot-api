import { z } from "zod";
import { INDICATORS } from "./ratings.schema";

export const STANCES = ["against", "support"] as const;
export type Stance = (typeof STANCES)[number];

/** A claim's statuses: the six story indicators plus "unrel" (Not related, off-topic). */
export const MARKS = [...INDICATORS, "unrel"] as const;
export type Mark = (typeof MARKS)[number];

export const zeroMarks = () => Object.fromEntries(MARKS.map((k) => [k, 0])) as Record<Mark, number>;

/** The status with the most marks, or null with none (ties go to the first in MARKS). */
export function topMark(marks: Record<Mark, number>): Mark | null {
  let best: Mark | null = null;
  for (const k of MARKS) if (marks[k] > 0 && (best === null || marks[k] > marks[best])) best = k;
  return best;
}

/** At this many reports a claim moves below the others; a voice moves down at VOICE_REPORT_SINK_AT. */
export const REPORT_SINK_AT = 10;
export const VOICE_REPORT_SINK_AT = 3;

/** The reader's home country, two letters. Optional everywhere: it feeds "Who joined". */
export const countryCodeSchema = z
  .string()
  .trim()
  .length(2)
  .regex(/^[a-z]{2}$/i)
  .transform((c) => c.toUpperCase());

/** Links can nest (a link's own links); deeper than this is refused to keep the map readable. */
export const MAX_LINK_DEPTH = 4;
/** Hard cap per story, so one story's map can't grow without bound. */
export const MAX_LINKS_PER_STORY = 600;

/** Query parameters that only track the click and would split one source into many links. */
const TRACKING = /^(utm_[a-z]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|ref_src|si|cmpid)$/i;

/**
 * One canonical form per source: https, lowercase host, no credentials, default port, fragment
 * or tracking parameters, and no trailing slash. Returns null for anything that isn't http(s).
 */
export function normalizeUrl(raw: string): { url: string; host: string } | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (!u.hostname.includes(".")) return null;
  u.protocol = "https:";
  u.username = "";
  u.password = "";
  u.hash = "";
  if (u.port === "443" || u.port === "80") u.port = "";
  for (const key of [...u.searchParams.keys()]) if (TRACKING.test(key)) u.searchParams.delete(key);
  u.searchParams.sort();
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  u.hostname = host;
  if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "");
  let url = u.toString();
  if (u.pathname === "/" && !u.search) url = url.replace(/\/$/, "");
  return { url, host };
}

/** Body of POST /api/clusters/:id/links. */
export const linkCreateSchema = z.object({
  url: z.string().trim().min(1).max(2048),
  stance: z.enum(STANCES),
  /** The link this one answers; omit or null to attach to the headline. */
  parent_id: z.uuid().nullish(),
  title: z.string().trim().min(1).max(200).nullish(),
  country_code: countryCodeSchema.nullish(),
});

/** Body of POST /api/links/:id/marks: exactly one of the seven statuses. */
export const markSchema = z
  .object({
    mark: z.enum(MARKS),
    lie_source_url: z.url({ protocol: /^https?$/ }).max(2048).nullish(),
    country_code: countryCodeSchema.nullish(),
  })
  .refine((m) => m.mark !== "lie" || !!m.lie_source_url, {
    message: "a lie mark needs a source link",
    path: ["lie_source_url"],
  });

/** Body of POST /api/links/:id/reports and /api/voices/:id/reports (all optional). */
export const reportSchema = z.object({ country_code: countryCodeSchema.nullish() });
