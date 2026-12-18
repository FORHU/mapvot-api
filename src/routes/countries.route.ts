import express, { Request, Response } from "express";
import { z } from "zod";
import { getCountryMonth } from "../lib/insights";

const router = express.Router();

/**
 * GET /api/countries/:cc/month?days=30 — every issue in a country over the last `days` days,
 * newest first: one row per issue however many 12-hour cycles it ran in, with when it started
 * and last ran, how many joined, its marks, and whether it's live in the current cycle.
 */
router.get("/:cc/month", async (req: Request, res: Response) => {
  const cc = z
    .string()
    .regex(/^[a-z]{2}$/i)
    .transform((c) => c.toUpperCase())
    .safeParse(req.params.cc);
  if (!cc.success) return res.status(404).json({ error: "not_found" });
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 90);
  try {
    const issues = await getCountryMonth(cc.data, days);
    return res.json({ countryCode: cc.data, days, count: issues.length, issues });
  } catch (err) {
    req.log.error(`[month] country ${cc.data} error`, { err });
    return res.status(500).json({ error: "internal_error" });
  }
});

export default router;
