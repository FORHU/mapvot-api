// src/server.ts
import app from "./app";
import logger from "./utils/logger";

import { PORT } from "./config";

process.on("unhandledRejection", (err) => logger.error("unhandled promise rejection", { scope: "process", err }));
process.on("uncaughtException", (err) => {
  logger.error("uncaught exception, exiting", { scope: "process", err });
  // Give the transports a moment to flush before the process dies.
  setTimeout(() => process.exit(1), 200).unref();
});

app.listen(PORT, () => {
  logger.info(`Server is running on http://localhost:${PORT}`, { scope: "server", port: PORT });
});
