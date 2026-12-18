import { randomUUID } from "crypto";
import type { NextFunction, Request, Response } from "express";
import logger, { type Logger } from "../utils/logger";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Request id: the caller's X-Request-Id if it sent a sane one, else a new UUID. */
      id: string;
      /** Logger that tags every entry with this request's id. */
      log: Logger;
    }
  }
}

const SANE_ID = /^[\w.:-]{1,128}$/;

/**
 * Gives each request an id (echoed in X-Request-Id) and a `req.log`, and logs one line when the
 * response ends: info for 2xx/3xx, warn for 4xx, error for 5xx, and warn if the client hung up.
 */
export function requestLogger(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.get("x-request-id");
  req.id = incoming && SANE_ID.test(incoming) ? incoming : randomUUID();
  req.log = logger.child({ scope: "http", reqId: req.id });
  res.setHeader("X-Request-Id", req.id);

  const start = process.hrtime.bigint();
  let done = false;

  const write = (aborted: boolean) => {
    if (done) return;
    done = true;
    const ms = Math.round(Number(process.hrtime.bigint() - start) / 1e5) / 10;
    const status = res.statusCode;
    const level = aborted ? "warn" : status >= 500 ? "error" : status >= 400 ? "warn" : "http";
    req.log.log(level, `${req.method} ${req.originalUrl} ${aborted ? "aborted" : status} ${ms}ms`, {
      method: req.method,
      url: req.originalUrl,
      status: aborted ? undefined : status,
      ms,
      ip: req.ip,
      ua: req.get("user-agent"),
      length: res.get("content-length"),
    });
  };

  res.on("finish", () => write(false));
  res.on("close", () => write(!res.writableFinished));
  next();
}
