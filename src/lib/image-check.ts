import { isIP } from "net";

/** How long one image check may take before the image counts as broken. */
export const IMAGE_CHECK_TIMEOUT_MS = Number(process.env.IMAGE_CHECK_TIMEOUT_MS ?? 2500);

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 5000;
const cache = new Map<string, { ok: boolean; at: number }>();

/**
 * Upgrades http:// to https:// and returns the URL. Anything that is not
 * http(s), or does not parse, becomes null.
 */
export function toHttpsImageUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol === "http:") url.protocol = "https:";
  else if (url.protocol !== "https:") return null;
  return url.toString();
}

/** Hosts we never fetch from the worker: localhost and raw IP addresses (no real CDN serves og:images that way). */
function isBlockedHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host.endsWith(".localhost") || isIP(host) !== 0;
}

type FetchFn = typeof fetch;

/**
 * True when the https URL answers 2xx with an image (or unspecified) content type
 * within the timeout. 404/403/5xx, timeouts, network errors and non-https
 * redirects all count as broken. Results are cached for 10 minutes.
 */
export async function isImageReachable(
  url: string,
  opts: { timeoutMs?: number; fetchFn?: FetchFn } = {},
): Promise<boolean> {
  const { timeoutMs = IMAGE_CHECK_TIMEOUT_MS, fetchFn = fetch } = opts;

  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.ok;

  const ok = await check(url, timeoutMs, fetchFn);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(url, { ok, at: Date.now() });
  return ok;
}

async function check(url: string, timeoutMs: number, fetchFn: FetchFn): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || isBlockedHost(parsed.hostname)) return false;

  const signal = AbortSignal.timeout(timeoutMs);
  const headers = { "user-agent": "mapvot-image-check/1.0", accept: "image/*" };
  try {
    let res = await fetchFn(url, { method: "HEAD", redirect: "follow", signal, headers });
    // Some CDNs refuse HEAD; retry with a 1-byte ranged GET.
    if (res.status === 405 || res.status === 501 || res.status === 400) {
      res = await fetchFn(url, {
        method: "GET",
        redirect: "follow",
        signal,
        headers: { ...headers, range: "bytes=0-0" },
      });
      void res.body?.cancel().catch(() => {});
    }
    if (!res.ok) return false;
    if (res.url && !res.url.startsWith("https:")) return false;
    const type = res.headers.get("content-type");
    return !type || type.toLowerCase().startsWith("image/") || type.toLowerCase().startsWith("application/octet-stream");
  } catch {
    return false;
  }
}

/** Test hook. */
export function clearImageCheckCache(): void {
  cache.clear();
}
