import express from "express";
import webhooksRouter from "./webhooks.route";
import clustersRouter from "./clusters.route";
import voicesRouter from "./voices.route";
import linksRouter from "./links.route";
import countriesRouter from "./countries.route";

const router = express.Router();

router.get("/v1", (_, res) => {
  res.json({
    message: "Welcome to my API",
  });
});

router.use("/webhooks", webhooksRouter);
router.use("/clusters", clustersRouter);
router.use("/voices", voicesRouter);
router.use("/links", linksRouter);
router.use("/countries", countriesRouter);

export default router;
