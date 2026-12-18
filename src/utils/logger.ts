import path from "path";
import winston from "winston";
import { isDev, MONGO_DB, MONGO_URI } from "../config";

/**
 * App-wide logger.
 *
 * - Dev: one coloured, readable line per entry. Production: one JSON object per line (stdout),
 *   ready for any log collector.
 * - LOG_LEVEL: error | warn | info | http | debug | silent. Defaults to debug in dev, http in prod.
 * - LOG_DIR: also write error.log and combined.log (JSON) to that folder.
 * - LOG_MONGO=true: also write to the capped `logs` collection in MONGO_URI/MONGO_DB.
 *
 * Use `logger.child({ scope: "worker" })` for a module, and `req.log` inside a route: it carries
 * the request id. Pass errors as `{ err }` so the stack is kept:  log.error("failed", { err }).
 */

const LEVEL = (process.env.LOG_LEVEL || (isDev ? "debug" : "http")).toLowerCase();

const SECRET_KEYS = /pass(word)?|secret|token|authorization|cookie|api[-_]?key/i;

function serializeError(err: Error): Record<string, unknown> {
  const out: Record<string, unknown> = { name: err.name, message: err.message, stack: err.stack };
  for (const [k, v] of Object.entries(err)) out[k] = v;
  const cause = (err as { cause?: unknown }).cause;
  if (cause instanceof Error) out.cause = serializeError(cause);
  return out;
}

/** Turns Error values into plain objects (JSON.stringify drops them) and masks secrets. */
const clean = winston.format((info) => {
  for (const key of Object.keys(info)) {
    const value = info[key];
    if (value instanceof Error) info[key] = serializeError(value);
    else if (SECRET_KEYS.test(key) && value != null && value !== "") info[key] = "[redacted]";
  }
  return info;
});

const devLine = winston.format.printf(({ timestamp, level, message, scope, reqId, err, ...meta }) => {
  const tag = [scope, reqId && `#${String(reqId).slice(0, 8)}`].filter(Boolean).join(" ");
  const rest = scope !== "http" && Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : "";
  const stack = err && typeof err === "object" ? `\n${(err as { stack?: string }).stack ?? JSON.stringify(err)}` : "";
  return `${timestamp} ${level} ${tag ? `[${tag}] ` : ""}${message}${rest}${stack}`;
});

const json = winston.format.combine(winston.format.timestamp(), clean(), winston.format.json());

const transports: winston.transport[] = [
  new winston.transports.Console({
    format: isDev
      ? winston.format.combine(
          winston.format.timestamp({ format: "HH:mm:ss.SSS" }),
          clean(),
          winston.format.colorize(),
          devLine,
        )
      : json,
  }),
];

if (process.env.LOG_DIR) {
  transports.push(
    new winston.transports.File({ filename: path.join(process.env.LOG_DIR, "error.log"), level: "error", format: json }),
    new winston.transports.File({ filename: path.join(process.env.LOG_DIR, "combined.log"), format: json }),
  );
}

if (process.env.LOG_MONGO === "true") {
  // Loaded only when asked for, so the API never opens a Mongo connection just to log.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  require("winston-mongodb");
  transports.push(
    new (winston.transports as unknown as { MongoDB: new (o: object) => winston.transport }).MongoDB({
      db: `${MONGO_URI}/${MONGO_DB}`,
      collection: "logs",
      capped: true,
      cappedMax: 10000,
      cappedSize: 10000000,
      level: "info",
      format: json,
    }),
  );
}

const logger = winston.createLogger({
  level: LEVEL === "silent" ? "error" : LEVEL,
  silent: LEVEL === "silent",
  transports,
});

export type Logger = winston.Logger;
export default logger;
