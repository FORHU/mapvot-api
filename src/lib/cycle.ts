import logger from "../utils/logger";
import { prisma } from "./db";
import type { Cycle } from "../generated/prisma/client";

const HOUR_MS = 60 * 60 * 1000;
export const CYCLE_DURATION_MS = 12 * HOUR_MS;
export const SHOCK_PHASE_MS = 6 * HOUR_MS;

// Arbitrary constant key so concurrent API/worker processes serialise cycle rotation.
const CYCLE_LOCK_KEY = 7_362_001;

type RotationListener = (newCycleId: string) => unknown;
const rotationListeners: RotationListener[] = [];

/**
 * Runs `fn` after this process starts a new cycle (e.g. to clear data that must not outlive
 * the old one). Listeners register themselves, so cycle.ts stays free of their dependencies.
 * Failures are logged, never thrown into the request that rotated the cycle.
 */
export function onCycleRotated(fn: RotationListener): void {
  rotationListeners.push(fn);
}

/**
 * Returns the active 12h cycle, creating or rotating it as needed:
 * - no active cycle            -> create one starting now
 * - active cycle past endsAt   -> deactivate it, create a fresh one
 * - active cycle past 6h mark  -> move phase SHOCK_0_6H -> MATURITY_6_12H
 */
export async function getOrRotateActiveCycle(now: Date = new Date()): Promise<Cycle> {
  let created = false;
  const cycle = await rotate(now, () => (created = true));
  if (created) {
    await Promise.all(
      rotationListeners.map(async (fn) => {
        try {
          await fn(cycle.id);
        } catch (err) {
          logger.error("rotation listener failed", { scope: "cycle", cycleId: cycle.id, err });
        }
      }),
    );
  }
  return cycle;
}

function rotate(now: Date, onCreate: () => void): Promise<Cycle> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CYCLE_LOCK_KEY})`;

    const active = await tx.cycle.findFirst({ where: { isActive: true } });

    if (active && now < active.endsAt) {
      const elapsed = now.getTime() - active.startsAt.getTime();
      if (elapsed >= SHOCK_PHASE_MS && active.phase === "SHOCK_0_6H") {
        return tx.cycle.update({ where: { id: active.id }, data: { phase: "MATURITY_6_12H" } });
      }
      return active;
    }

    if (active) {
      await tx.cycle.update({ where: { id: active.id }, data: { isActive: false } });
    }

    onCreate();
    return tx.cycle.create({
      data: {
        startsAt: now,
        endsAt: new Date(now.getTime() + CYCLE_DURATION_MS),
        phase: "SHOCK_0_6H",
        isActive: true,
      },
    });
  });
}
