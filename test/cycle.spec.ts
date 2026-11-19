/**
 * Integration test for 12h cycle rotation. Runs against a dedicated *_test database:
 *   TEST_DATABASE_URL=postgresql://mapvot:mapvot_dev_password@localhost:5433/mapvot_test yarn test:cycle
 * Skipped when TEST_DATABASE_URL is unset.
 */
import { expect } from "chai";
import { after, before, beforeEach, describe, it } from "mocha";

const testUrl = process.env.TEST_DATABASE_URL;
const HOUR = 60 * 60 * 1000;

(testUrl ? describe : describe.skip)("getOrRotateActiveCycle", function () {
  this.timeout(20_000);

  // Loaded lazily so DATABASE_URL points at the test DB before the Prisma singleton is created.
  let prisma: typeof import("../src/lib/db").prisma;
  let getOrRotateActiveCycle: typeof import("../src/lib/cycle").getOrRotateActiveCycle;

  before(async () => {
    if (!/_test(\?|$)/.test(new URL(testUrl!).pathname + "?")) {
      throw new Error("TEST_DATABASE_URL must point at a database whose name ends in _test");
    }
    process.env.DATABASE_URL = testUrl;
    ({ prisma } = await import("../src/lib/db"));
    ({ getOrRotateActiveCycle } = await import("../src/lib/cycle"));
  });

  beforeEach(async () => {
    await prisma.cycle.deleteMany();
  });

  after(async () => {
    await prisma?.$disconnect();
  });

  const t0 = new Date("2026-11-16T00:00:00Z");
  const at = (hours: number) => new Date(t0.getTime() + hours * HOUR);

  it("creates a 12h SHOCK cycle when none is active", async () => {
    const c = await getOrRotateActiveCycle(t0);
    expect(c.phase).to.equal("SHOCK_0_6H");
    expect(c.isActive).to.equal(true);
    expect(c.endsAt.getTime() - c.startsAt.getTime()).to.equal(12 * HOUR);
  });

  it("returns the same cycle within the first 6h", async () => {
    const a = await getOrRotateActiveCycle(t0);
    const b = await getOrRotateActiveCycle(at(5.99));
    expect(b.id).to.equal(a.id);
    expect(b.phase).to.equal("SHOCK_0_6H");
  });

  it("moves to MATURITY_6_12H at the 6h mark without rotating", async () => {
    const a = await getOrRotateActiveCycle(t0);
    const b = await getOrRotateActiveCycle(at(6));
    expect(b.id).to.equal(a.id);
    expect(b.phase).to.equal("MATURITY_6_12H");
  });

  it("rotates to a fresh cycle at 12h and deactivates the old one", async () => {
    const a = await getOrRotateActiveCycle(t0);
    await getOrRotateActiveCycle(at(7));
    const b = await getOrRotateActiveCycle(at(12));

    expect(b.id).to.not.equal(a.id);
    expect(b.phase).to.equal("SHOCK_0_6H");
    expect(b.startsAt.getTime()).to.equal(at(12).getTime());

    const old = await prisma.cycle.findUniqueOrThrow({ where: { id: a.id } });
    expect(old.isActive).to.equal(false);
    expect(old.phase).to.equal("MATURITY_6_12H");
  });

  it("keeps exactly one active cycle under concurrent calls", async () => {
    await Promise.all(Array.from({ length: 10 }, () => getOrRotateActiveCycle(t0)));
    expect(await prisma.cycle.count({ where: { isActive: true } })).to.equal(1);
    expect(await prisma.cycle.count()).to.equal(1);
  });
});
