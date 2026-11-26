/**
 * Links (MapVot v2): URL and payload validation run anywhere; the endpoint tests need a *_test database:
 *   TEST_DATABASE_URL=postgresql://mapvot:mapvot_dev_password@localhost:5433/mapvot_test yarn test:links
 */
import { expect } from "chai";
import { after, before, beforeEach, describe, it } from "mocha";
import { randomUUID } from "crypto";
import { linkCreateSchema, markSchema, normalizeUrl, topMark, zeroMarks } from "../src/lib/links.schema";

describe("normalizeUrl", () => {
  it("collapses the same source to one form", () => {
    const a = normalizeUrl("http://WWW.Example.com:80/news/story/?utm_source=x&b=2&a=1#top");
    const b = normalizeUrl("https://www.example.com/news/story?a=1&b=2&fbclid=abc");
    expect(a).to.deep.equal(b);
    expect(a).to.deep.equal({ url: "https://example.com/news/story?a=1&b=2", host: "example.com" });
  });
  it("keeps meaningful query parameters", () => {
    expect(normalizeUrl("https://example.com/?s=flood")?.url).to.equal("https://example.com/?s=flood");
  });
  it("drops credentials and the root slash", () => {
    expect(normalizeUrl("https://user:pw@example.com/")).to.deep.equal({ url: "https://example.com", host: "example.com" });
  });
  it("refuses non-web and hostless URLs", () => {
    expect(normalizeUrl("javascript:alert(1)")).to.equal(null);
    expect(normalizeUrl("ftp://example.com/file")).to.equal(null);
    expect(normalizeUrl("http://localhost/x")).to.equal(null);
    expect(normalizeUrl("not a url")).to.equal(null);
  });
});

describe("topMark", () => {
  it("is the status with most marks, or null with none", () => {
    expect(topMark(zeroMarks())).to.equal(null);
    expect(topMark({ ...zeroMarks(), trust: 2, unrel: 5 })).to.equal("unrel");
    expect(topMark({ ...zeroMarks(), bias: 3, lie: 3 })).to.equal("bias");
  });
});

describe("link payloads", () => {
  it("needs a stance and accepts an optional parent", () => {
    expect(linkCreateSchema.safeParse({ url: "https://a.com" }).success).to.equal(false);
    expect(linkCreateSchema.safeParse({ url: "https://a.com", stance: "support" }).success).to.equal(true);
    expect(linkCreateSchema.safeParse({ url: "https://a.com", stance: "against", parent_id: randomUUID() }).success).to.equal(true);
    expect(linkCreateSchema.safeParse({ url: "https://a.com", stance: "against", parent_id: "x" }).success).to.equal(false);
  });
  it("takes exactly one known mark, and a lie needs a source", () => {
    expect(markSchema.safeParse({ mark: "trust" }).success).to.equal(true);
    expect(markSchema.safeParse({ mark: "great" }).success).to.equal(false);
    expect(markSchema.safeParse({ mark: "lie" }).success).to.equal(false);
    expect(markSchema.safeParse({ mark: "lie", lie_source_url: "https://example.org/proof" }).success).to.equal(true);
  });
  it("takes Not related as a seventh status, and a reader's country", () => {
    expect(markSchema.safeParse({ mark: "unrel" }).success).to.equal(true);
    expect(markSchema.safeParse({ mark: "trust", country_code: "ph" }).data?.country_code).to.equal("PH");
    expect(markSchema.safeParse({ mark: "trust", country_code: "PHL" }).success).to.equal(false);
    expect(linkCreateSchema.safeParse({ url: "https://a.com", stance: "support", country_code: "jp" }).data?.country_code).to.equal("JP");
  });
});

const testUrl = process.env.TEST_DATABASE_URL;

(testUrl ? describe : describe.skip)("links endpoints", function () {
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
        -0.2, 1, array_fill(0.01, ARRAY[1536])::vector, now())`;
  });

  after(async () => {
    await prisma?.$disconnect();
  });

  const add = (body: object, rater = randomUUID(), id = clusterId) =>
    request(app).post(`/api/clusters/${id}/links`).set("x-mapvot-rater", rater).send(body);
  const mark = (linkId: string, body: object, rater = randomUUID()) =>
    request(app).post(`/api/links/${linkId}/marks`).set("x-mapvot-rater", rater).send(body);

  it("adds a link, and re-linking the same source counts +1 once per reader", async () => {
    const reader = randomUUID();
    const first = await add({ url: "https://news.example.com/a?utm_source=x", stance: "against" }, reader);
    expect(first.status).to.equal(201);
    expect(first.body.link).to.include({ stance: "against", host: "news.example.com", adds: 1, parentId: null });

    const again = await add({ url: "http://news.example.com/a", stance: "against" }, reader);
    expect(again.status).to.equal(200);
    expect(again.body.link.id).to.equal(first.body.link.id);
    expect(again.body.link.adds).to.equal(1);

    const other = await add({ url: "https://news.example.com/a", stance: "against" });
    expect(other.body.link.adds).to.equal(2);

    // Same source on the other side is a different link.
    const support = await add({ url: "https://news.example.com/a", stance: "support" });
    expect(support.status).to.equal(201);
    expect(support.body.link.id).to.not.equal(first.body.link.id);
  });

  it("nests links under links, lists the map and counts them on the story", async () => {
    const root = (await add({ url: "https://a.example.com", stance: "support" })).body.link;
    const child = await add({ url: "https://b.example.com", stance: "against", parent_id: root.id });
    expect(child.status).to.equal(201);
    expect(child.body.link.parentId).to.equal(root.id);

    const list = await request(app).get(`/api/clusters/${clusterId}/links`);
    expect(list.body.count).to.equal(2);
    expect(list.body.links.find((l: { id: string }) => l.id === root.id).childCount).to.equal(1);

    const stories = await request(app).get("/api/clusters");
    expect(stories.body.clusters.find((c: { id: string }) => c.id === clusterId).linkCount).to.equal(2);
  });

  it("refuses a parent from another story and maps deeper than four levels", async () => {
    expect((await add({ url: "https://a.example.com", stance: "support", parent_id: randomUUID() })).status).to.equal(404);
    let parent: string | undefined;
    for (let depth = 0; depth < 4; depth++) {
      const res = await add({ url: `https://d${depth}.example.com`, stance: "support", parent_id: parent });
      expect(res.status).to.equal(201);
      parent = res.body.link.id;
    }
    expect((await add({ url: "https://d4.example.com", stance: "support", parent_id: parent })).status).to.equal(422);
  });

  it("keeps one mark per reader per link and reports the reader's own", async () => {
    const link = (await add({ url: "https://a.example.com", stance: "support" })).body.link;
    const reader = randomUUID();
    await mark(link.id, { mark: "trust" }, reader);
    const res = await mark(link.id, { mark: "bias" }, reader);
    expect(res.status).to.equal(201);
    expect(res.body.link.marks).to.include({ trust: 0, bias: 1 });
    expect(res.body.link.mine).to.deep.equal({ added: false, mark: "bias", reported: false });

    await mark(link.id, { mark: "acc" });
    const del = await request(app).delete(`/api/links/${link.id}/marks`).set("x-mapvot-rater", reader);
    expect(del.body.link.marks).to.include({ bias: 0, acc: 1 });
  });

  it("rejects bad marks, unknown links and closed cycles", async () => {
    const link = (await add({ url: "https://a.example.com", stance: "support" })).body.link;
    expect((await mark(link.id, { mark: "lie" })).status).to.equal(400);
    expect((await mark(randomUUID(), { mark: "acc" })).status).to.equal(404);
    expect((await request(app).post(`/api/links/${link.id}/marks`).send({ mark: "acc" })).status).to.equal(400);
    await prisma.cycle.updateMany({ data: { isActive: false, endsAt: new Date(Date.now() - 1000) } });
    expect((await mark(link.id, { mark: "acc" })).status).to.equal(409);
    expect((await add({ url: "https://z.example.com", stance: "support" })).status).to.equal(409);
  });

  const report = (linkId: string, rater = randomUUID()) =>
    request(app).post(`/api/links/${linkId}/reports`).set("x-mapvot-rater", rater).send({});

  it("sinks claims marked Not related most, and claims with 10 reports, without deleting them", async () => {
    const off = (await add({ url: "https://off.example.com", stance: "support" })).body.link;
    const ok = (await add({ url: "https://ok.example.com", stance: "support" })).body.link;
    const res = await mark(off.id, { mark: "unrel" });
    expect(res.body.link).to.include({ sunk: true });
    expect(res.body.link.marks.unrel).to.equal(1);

    const reader = randomUUID();
    const first = await report(ok.id, reader);
    expect(first.status).to.equal(201);
    expect(first.body.link).to.deep.include({ reports: 1, sunk: false });
    expect(first.body.link.mine.reported).to.equal(true);
    expect((await report(ok.id, reader)).body.link.reports).to.equal(1); // once per reader
    for (let i = 0; i < 9; i++) await report(ok.id);
    const list = (await request(app).get(`/api/clusters/${clusterId}/links`)).body.links;
    expect(list).to.have.length(2);
    expect(list.every((l: { sunk: boolean }) => l.sunk)).to.equal(true);
    const back = await request(app).delete(`/api/links/${ok.id}/reports`).set("x-mapvot-rater", reader);
    expect(back.body.link).to.deep.include({ reports: 9, sunk: false });
    const after = (await request(app).get(`/api/clusters/${clusterId}/links`)).body.links;
    expect(after[0].id).to.equal(ok.id); // sunk claims list last
  });

  it("counts who joined by home country", async () => {
    const link = (await add({ url: "https://a.example.com", stance: "support", country_code: "ph" })).body.link;
    await mark(link.id, { mark: "trust", country_code: "PH" });
    await mark(link.id, { mark: "bias", country_code: "US" });
    await mark(link.id, { mark: "acc" });
    const res = await request(app).get(`/api/clusters/${clusterId}/participants`);
    expect(res.status).to.equal(200);
    expect(res.body).to.include({ total: 4, unknown: 1 });
    expect(res.body.countries[0]).to.deep.equal({ countryCode: "PH", count: 2, share: 2 / 3 });
    expect((await request(app).get(`/api/clusters/${randomUUID()}/participants`)).status).to.equal(404);
  });

  it("ranks what's trending by the last hour's votes and claims", async () => {
    const hot = (await add({ url: "https://hot.example.com", stance: "against" })).body.link;
    const calm = (await add({ url: "https://calm.example.com", stance: "support" })).body.link;
    for (let i = 0; i < 3; i++) await mark(hot.id, { mark: "bias" });
    await add({ url: "https://reply.example.com", stance: "support", parent_id: hot.id });
    await mark(calm.id, { mark: "trust" });
    const res = await request(app).get(`/api/clusters/${clusterId}/trending`);
    expect(res.status).to.equal(200);
    expect(res.body.activity).to.deep.equal({ votes: 4, voices: 0, links: 3 });
    expect(res.body.links[0].link.id).to.equal(hot.id);
    expect(res.body.links[0]).to.deep.include({ hour: { votes: 3, voices: 0, links: 1 }, hot: 11, rising: true });
    expect(res.body.links.map((t: { link: { id: string } }) => t.link.id)).to.include(calm.id);
  });

  it("returns the issue per 12-hour cycle, in total and by country", async () => {
    const link = (await add({ url: "https://a.example.com", stance: "against", country_code: "PH" })).body.link;
    await mark(link.id, { mark: "lie", lie_source_url: "https://proof.example.org", country_code: "PH" });
    await mark(link.id, { mark: "trust", country_code: "JP" });
    const res = await request(app).get(`/api/clusters/${clusterId}/cycles?days=7`);
    expect(res.status).to.equal(200);
    expect(res.body.cycles).to.have.length(1);
    const c = res.body.cycles[0];
    expect(c).to.include({ clusterId, title: "Test story" });
    expect(c.marks).to.include({ lie: 1, trust: 1 });
    expect(c.claims).to.deep.equal({ against: 1, support: 0 });
    expect(c.byCountry.marks.PH.lie).to.equal(1);
    expect(c.byCountry.marks.JP.trust).to.equal(1);
    expect(c.byCountry.claims.PH).to.deep.equal({ against: 1, support: 0 });
    expect((await request(app).get(`/api/clusters/${randomUUID()}/cycles`)).status).to.equal(404);
  });

  it("lists a country's issues this month, live ones flagged", async () => {
    const link = (await add({ url: "https://a.example.com", stance: "support" })).body.link;
    await mark(link.id, { mark: "rec" });
    const res = await request(app).get("/api/countries/ph/month?days=30");
    expect(res.status).to.equal(200);
    const row = res.body.issues.find((i: { clusterId: string }) => i.clusterId === clusterId);
    expect(row).to.include({ title: "Test story", live: true, days: 1, cycles: 1, joined: 2 });
    expect(row.marks.rec).to.equal(1);
    expect((await request(app).get("/api/countries/philippines/month")).status).to.equal(404);
  });

  it("returns the story's daily mood history with its link marks", async () => {
    const link = (await add({ url: "https://a.example.com", stance: "support" })).body.link;
    await mark(link.id, { mark: "rec" });
    const res = await request(app).get(`/api/clusters/${clusterId}/history?days=7`);
    expect(res.status).to.equal(200);
    expect(res.body.history).to.have.length(1);
    expect(res.body.history[0]).to.include({ stories: 1, articles: 1, open: -0.2, close: -0.2 });
    expect(res.body.history[0].marks.rec).to.equal(1);
    expect((await request(app).get(`/api/clusters/${randomUUID()}/history`)).status).to.equal(404);
  });
});
