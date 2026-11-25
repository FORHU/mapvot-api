import type { Response } from "express";
import { prisma } from "./db";
import { getOrRotateActiveCycle } from "./cycle";

/**
 * The active cycle if the story is in it, or null after sending the 404 (unknown story) or
 * 409 (story from an ended cycle: its slate is closed) instead.
 */
export async function liveStory(clusterId: string, res: Response) {
  const [cycle, cluster] = await Promise.all([
    getOrRotateActiveCycle(),
    prisma.clusterNode.findUnique({ where: { id: clusterId }, select: { cycleId: true } }),
  ]);
  if (!cluster) {
    res.status(404).json({ error: "not_found" });
    return null;
  }
  if (cluster.cycleId !== cycle.id) {
    res.status(409).json({ error: "cycle_closed" });
    return null;
  }
  return cycle;
}
