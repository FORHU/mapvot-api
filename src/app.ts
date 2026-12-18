// src/app.ts
import express from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import router from "./routes";
import { isDev } from "./config";
import cors from "cors";
import { isTrustedApp } from "./middleware/trusted-app";
import { createServer } from "http";
import { requestLogger } from "./middleware/request-logger.middleware";
import logger from "./utils/logger";
import { Server } from "socket.io";

const app = express();

app.set("trust proxy", 1);

app.use(requestLogger);

app.use(
  cors({
    origin: "*",
    credentials: true,
  }),
);

app.use(express.json({ limit: "1mb" }));

// Set up rate limiting middleware
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // limit each IP to 100 requests per windowMs
  // mapvot-app's server proxies every user through one IP; its routes limit per real user instead.
  skip: isTrustedApp,
});

if (!isDev) app.use(limiter);

// Set up security headers
app.use(helmet());
app.disable("x-powered-by");

// Use router for routing
app.use("/api", router);

// Bodies over the JSON limit fail in express.json() before any route runs. Answer in JSON;
// a voice upload that big is just an oversized clip (400), like any other over the limit.
app.use((err: { type?: string }, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err?.type === "entity.too.large") {
    const voice = req.method === "POST" && /\/api\/(clusters|links)\/[^/]+\/voices\/?$/.test(req.path);
    return res.status(voice ? 400 : 413).json({ error: "too_large" });
  }
  if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "invalid_json" });
  return next(err);
});

// Anything a route threw or passed to next(err) without answering ends here.
app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
  (req.log ?? logger).error(`unhandled error on ${req.method} ${req.originalUrl}`, { err });
  if (res.headersSent) return next(err);
  return res.status(500).json({ error: "internal_error", requestId: req.id });
});

const server = createServer(app);

export const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
    credentials: true,
  },
});

import events from "./events";

events(io);

// No MongoDB connection here: MapVot's data lives in Postgres (Prisma, src/lib/db.ts) and Redis
// (src/lib/redis.ts). The old template's connectToMongo() and setup() are only used by the
// unmounted todo routes, and in the deployed container they just failed against localhost:27017.

export default server;
