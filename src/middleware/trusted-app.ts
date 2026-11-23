import type { Request } from "express";
import { timingSafeEqual } from "crypto";

/** Shared secret mapvot-app's server sends on every proxied request. */
export const APP_KEY_HEADER = "x-mapvot-app-key";
/** The end user's IP as seen by mapvot-app. Only believed on requests carrying a valid app key. */
export const CLIENT_IP_HEADER = "x-mapvot-client-ip";

/**
 * True when the request comes from mapvot-app's server (MAPVOT_APP_KEY matches).
 * All app traffic shares that server's IP, so per-IP limits must use the forwarded
 * client IP instead of req.ip for these requests.
 */
export function isTrustedApp(req: Request): boolean {
  const expected = process.env.MAPVOT_APP_KEY;
  const provided = req.header(APP_KEY_HEADER);
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The end user's IP: forwarded by the trusted app, otherwise the connecting address. */
export function clientIp(req: Request): string {
  const forwarded = isTrustedApp(req) ? req.header(CLIENT_IP_HEADER)?.trim() : undefined;
  return forwarded || req.ip || "unknown";
}
