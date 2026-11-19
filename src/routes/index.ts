import express from "express";
import webhooksRouter from "./webhooks.route";
import clustersRouter from "./clusters.route";

const router = express.Router();

router.get("/v1", (_, res) => {
  res.json({
    message: "Welcome to my API",
  });
});

router.use("/webhooks", webhooksRouter);
router.use("/clusters", clustersRouter);

export default router;
