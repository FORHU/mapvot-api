/**
 * Ratings: payload validation runs anywhere; the endpoint tests need a *_test database:
 *   TEST_DATABASE_URL=postgresql://mapvot:mapvot_dev_password@localhost:5433/mapvot_test yarn test:ratings
 */
import { expect } from "chai";
import { after, before, beforeEach, describe, it } from "mocha";
import { randomUUID } from "crypto";
import { hashRater, ratingSchema } from "../src/lib/ratings.schema";

describe("ratingSchema", () => {
  it("accepts two different picks", () => {
    expect(ratingSchema.safeParse({ picks: ["acc", "trust"] }).success).to.equal(true);
  });
  it("rejects one, three or duplicate picks", () => {
    expect(ratingSchema.safeParse({ picks: ["acc"] }).success).to.equal(false);
    expect(ratingSchema.safeParse({ picks: ["acc", "trust", "rec"] }).success).to.equal(false);
    expect(ratingSchema.safeParse({ picks: ["acc", "acc"] }).success).to.equal(false);
  });
  it("rejects unknown indicators", () => {
    expect(ratingSchema.safeParse({ picks: ["acc", "great"] }).success).to.equal(false);
  });
  it("requires an http(s) source for a lie pick", () => {
    expect(ratingSchema.safeParse({ picks: ["lie", "bias"] }).success).to.equal(false);
    expect(ratingSchema.safeParse({ picks: ["lie", "bias"], lie_source_url: "javascript:alert(1)" }).success).to.equal(false);
    expect(ratingSchema.safeParse({ picks: ["lie", "bias"], lie_source_url: "https://example.org/proof" }).success).to.equal(true);
  });
});

describe("hashRater", () => {
  it("is stable and never returns the raw id", () => {
    const id = randomUUID();
    expect(hashRater(id)).to.equal(hashRater(id)).and.to.have.length(64).and.not.include(id);
  });
});

const testUrl = process.env.TEST_DATABASE_URL;

(testUrl ? describe : describe.skip)("POST /api/clusters/:id/ratings", function () {
  this.timeout(20_000);

  let prisma: typeof import("../src/lib/db").prisma;
  let request: typeof import("supertest");
  let app: typeof import("../src/app").default;
  let clusterId: string;

  before(async () => {
    if (!/_test(\?|$)/.test(new URL(testUrl!).pathname + "?")) {
      throw new Error("TEST_DATABASE_URL must point at a database whose name ends in _test");
    }
    process.env.DATABASE_URL = testUrl;
    ({ prisma } = await import("../src/lib/db"));
    request = (await import("supertest")).default;
    app = (await import("../src/app")).default;
  });

  beforeEach(async () => {
    await prisma.cycle.deleteMany();
    const { getOrRotateActiveCycle } = await import("../src/lib/cycle");
    const cycle = await getOrRotateActiveCycle();
    clusterId = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO "ClusterNode" (id, "cycleId", "l1Theme", "l2Category", "aiSummary", city, "countryCode", lat, lng,
        "sentimentScore", "articleCount", embedding, "updatedAt")
      VALUES (${clusterId}, ${cycle.id}, 'Test story', 'Social', 'Summary', 'Manila', 'PH', 14.6, 121.0,
        0, 1, array_fill(0, ARRAY[1536])::vector, now())`;
  });

  after(async () => {
    await prisma?.$disconnect();
  });

  const rate = (body: object, rater = randomUUID(), id = clusterId) =>
    request(app).post(`/api/clusters/${id}/ratings`).set("x-mapvot-rater", rater).send(body);

  it("stores a rating and returns the story's totals", async () => {
    const res = await rate({ picks: ["acc", "trust"] });
    expect(res.status).to.equal(201);
    expect(res.body.ratings.total).to.equal(1);
    expect(res.body.ratings.counts).to.include({ acc: 1, trust: 1, lie: 0 });
  });

  it("replaces a reader's earlier picks instead of adding a second rating", async () => {
    const rater = randomUUID();
    await rate({ picks: ["acc", "trust"] }, rater);
    const res = await rate({ picks: ["bias", "mis"] }, rater);
    expect(res.body.ratings.total).to.equal(1);
    expect(res.body.ratings.counts).to.include({ acc: 0, trust: 0, bias: 1, mis: 1 });
  });

  it("counts different readers separately and shows up in GET /api/clusters", async () => {
    await rate({ picks: ["acc", "rec"] });
    await rate({ picks: ["acc", "trust"] });
    const res = await request(app).get("/api/clusters");
    const c = res.body.clusters.find((x: { id: string }) => x.id === clusterId);
    expect(c.ratings.total).to.equal(2);
    expect(c.ratings.counts.acc).to.equal(2);
  });

  it("rejects a missing rater id, a bad payload and an unknown story", async () => {
    expect((await request(app).post(`/api/clusters/${clusterId}/ratings`).send({ picks: ["acc", "rec"] })).status).to.equal(400);
    expect((await rate({ picks: ["lie", "bias"] })).status).to.equal(400);
    expect((await rate({ picks: ["acc", "rec"] }, randomUUID(), randomUUID())).status).to.equal(404);
  });

  it("refuses ratings for a story from an ended cycle", async () => {
    await prisma.cycle.updateMany({ data: { isActive: false, endsAt: new Date(Date.now() - 1000) } });
    expect((await rate({ picks: ["acc", "rec"] })).status).to.equal(409);
  });
});
