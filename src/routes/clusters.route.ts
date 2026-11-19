import express, { Request, Response } from "express";
import { prisma } from "../lib/db";
import { getOrRotateActiveCycle } from "../lib/cycle";

const router = express.Router();

/** GET /api/clusters?limit=50 — active cycle plus its top clusters by article count. */
router.get("/", async (req: Request, res: Response) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  try {
    const cycle = await getOrRotateActiveCycle();
    const clusters = await prisma.clusterNode.findMany({
      where: { cycleId: cycle.id },
      orderBy: [{ articleCount: "desc" }, { updatedAt: "desc" }],
      take: limit,
      include: { articles: { orderBy: { publishedAt: "desc" } } },
    });
    return res.json({
      cycle: {
        id: cycle.id,
        phase: cycle.phase,
        startsAt: cycle.startsAt,
        endsAt: cycle.endsAt,
      },
      count: clusters.length,
      clusters,
    });
  } catch (err) {
    console.error("[clusters] error", err);
    return res.status(500).json({ error: "internal_error" });
  }
});

export default router;
