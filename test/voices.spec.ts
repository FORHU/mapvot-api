/**
 * Voice clips: payload validation runs anywhere. The endpoint tests need a *_test database
 * and a Redis whose voice keys they may delete (use a spare db number):
 *   TEST_DATABASE_URL=postgresql://mapvot:mapvot_dev_password@localhost:5433/mapvot_test \
 *   TEST_REDIS_URL=redis://localhost:6379/15 yarn test:voices
 */
import { expect } from "chai";
import { after, before, beforeEach, describe, it } from "mocha";
import { randomUUID } from "crypto";
import { MAX_AUDIO_BYTES, looksLikeAudio, voiceUploadSchema } from "../src/lib/voices.schema";

/**
 * A header followed by `pad` filler bytes. Built from a plain array rather than Buffer.concat,
 * which newer TypeScript (generic Uint8Array) rejects against @types/node 20's Buffer.
 */
const bytes = (head: (number | string)[], pad = 60): Buffer =>
  Buffer.from([...head.flatMap((h) => (typeof h === "string" ? [...h].map((c) => c.charCodeAt(0)) : [h])), ...new Array<number>(pad).fill(1)]);

/** Smallest byte strings that pass each container's magic-byte check. */
const WEBM = bytes([0x1a, 0x45, 0xdf, 0xa3]);
const OGG = bytes(["OggS"]);
const MP4 = bytes([0, 0, 0, 0x20, "ftypisom"]);
const PNG = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const body = (over: Record<string, unknown> = {}) => ({
  mime: "audio/webm;codecs=opus",
  audio_base64: WEBM.toString("base64"),
  duration_ms: 12_000,
  emotion: "Hopeful",
  country_code: "ph",
  picks: ["acc", "trust"],
  ...over,
});

describe("voiceUploadSchema", () => {
  it("accepts a valid clip and normalises mime and country", () => {
    const r = voiceUploadSchema.safeParse(body());
    expect(r.success).to.equal(true);
    expect(r.data).to.include({ mime: "audio/webm", country_code: "PH" });
  });
  it("rejects types that aren't audio, unknown emotions and clips under half a second", () => {
    expect(voiceUploadSchema.safeParse(body({ mime: "video/webm" })).success).to.equal(false);
    expect(voiceUploadSchema.safeParse(body({ mime: "image/png" })).success).to.equal(false);
    expect(voiceUploadSchema.safeParse(body({ emotion: "Smug" })).success).to.equal(false);
    expect(voiceUploadSchema.safeParse(body({ duration_ms: 200 })).success).to.equal(false);
    expect(voiceUploadSchema.safeParse(body({ audio_base64: "not base64!" })).success).to.equal(false);
  });
  it("takes the six v3 feelings, and stores pre-v3 ones as their nearest", () => {
    for (const e of ["Angry", "Sad", "Frustrated", "Overwhelmed", "Hopeful", "Happy"]) {
      expect(voiceUploadSchema.safeParse(body({ emotion: e })).data?.emotion).to.equal(e);
    }
    expect(voiceUploadSchema.safeParse(body({ emotion: "Worried" })).data?.emotion).to.equal("Overwhelmed");
    expect(voiceUploadSchema.safeParse(body({ emotion: "Relieved" })).data?.emotion).to.equal("Happy");
  });
  it("takes an optional status from the six indicators, never Not related", () => {
    expect(voiceUploadSchema.safeParse(body({ status: "bias" })).data?.status).to.equal("bias");
    expect(voiceUploadSchema.safeParse(body()).data?.status).to.equal(undefined);
    expect(voiceUploadSchema.safeParse(body({ status: "unrel" })).success).to.equal(false);
    expect(voiceUploadSchema.safeParse(body({ status: "great" })).success).to.equal(false);
  });
});

describe("looksLikeAudio", () => {
  it("checks the bytes, not just the label", () => {
    expect(looksLikeAudio(WEBM, "audio/webm")).to.equal(true);
    expect(looksLikeAudio(OGG, "audio/ogg")).to.equal(true);
    expect(looksLikeAudio(MP4, "audio/mp4")).to.equal(true);
    expect(looksLikeAudio(PNG, "audio/webm")).to.equal(false);
    expect(looksLikeAudio(OGG, "audio/webm")).to.equal(false);
    expect(looksLikeAudio(Buffer.alloc(4), "audio/ogg")).to.equal(false);
  });
});

const testUrl = process.env.TEST_DATABASE_URL;
const testRedis = process.env.TEST_REDIS_URL;

(testUrl && testRedis ? describe : describe.skip)("voice endpoints", function () {
  this.timeout(20_000);

  let prisma: typeof import("../src/lib/db").prisma;
  let redis: typeof import("../src/lib/redis").redis;
  let voices: typeof import("../src/lib/voices");
  let request: typeof import("supertest");
  let app: typeof import("../src/app").default;
  let clusterId: string;
  let ip: string;

  before(async () => {
    if (!/_test(\?|$)/.test(new URL(testUrl!).pathname + "?")) {
      throw new Error("TEST_DATABASE_URL must point at a database whose name ends in _test");
    }
    process.env.DATABASE_URL = testUrl;
    process.env.REDIS_URL = testRedis;
    // Lets each test send its own client IP, so the upload rate limit doesn't leak between tests.
    process.env.MAPVOT_APP_KEY = "test-app-key";
    ({ prisma } = await import("../src/lib/db"));
    ({ redis } = await import("../src/lib/redis"));
    voices = await import("../src/lib/voices");
    request = (await import("supertest")).default;
    app = (await import("../src/app")).default;
  });

  beforeEach(async () => {
    const keys = [...(await redis.keys("mapvot:voice*")), ...(await redis.keys("mapvot:vlimit:*"))];
    if (keys.length) await redis.del(...keys);
    await prisma.cycle.deleteMany();
    const { getOrRotateActiveCycle } = await import("../src/lib/cycle");
    const cycle = await getOrRotateActiveCycle();
    clusterId = await insertStory(cycle.id);
    ip = `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
  });

  after(async () => {
    await prisma?.$disconnect();
    redis?.disconnect();
  });

  async function insertStory(cycleId: string): Promise<string> {
    const id = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO "ClusterNode" (id, "cycleId", "l1Theme", "l2Category", "aiSummary", city, "countryCode", lat, lng,
        "sentimentScore", "articleCount", embedding, "updatedAt")
      VALUES (${id}, ${cycleId}, 'Test story', 'Social', 'Summary', 'Manila', 'PH', 14.6, 121.0,
        0, 1, array_fill(0, ARRAY[1536])::vector, now())`;
    return id;
  }

  const upload = (b: object = body(), rater = randomUUID(), id = clusterId) =>
    request(app)
      .post(`/api/clusters/${id}/voices`)
      .set("x-mapvot-rater", rater)
      .set("x-mapvot-app-key", "test-app-key")
      .set("x-mapvot-client-ip", ip)
      .send(b);

  it("uploads a clip linked to the story; anyone can list and play it", async () => {
    const res = await upload();
    expect(res.status).to.equal(201);
    expect(res.body.voice).to.include({ clusterId, emotion: "Hopeful", countryCode: "PH", durationMs: 12_000 });

    const list = await request(app).get(`/api/clusters/${clusterId}/voices`);
    expect(list.status).to.equal(200);
    expect(list.body.voices.map((v: { id: string }) => v.id)).to.deep.equal([res.body.voice.id]);

    const audio = await request(app).get(`/api/voices/${res.body.voice.id}/audio`).buffer(true);
    expect(audio.status).to.equal(200);
    expect(audio.headers["content-type"]).to.equal("audio/webm");
    expect((audio.body as Buffer).toString("base64")).to.equal(WEBM.toString("base64"));
  });

  it("lists only that story's clips", async () => {
    const other = await insertStory((await prisma.cycle.findFirstOrThrow({ where: { isActive: true } })).id);
    await upload();
    await upload(body(), randomUUID(), other);
    const list = await request(app).get(`/api/clusters/${clusterId}/voices`);
    expect(list.body.count).to.equal(1);
  });

  it("rejects clips over 20 seconds or the size limit, and files that aren't audio (400)", async () => {
    expect((await upload(body({ duration_ms: 20_001 }))).body).to.include({ error: "too_long" });
    const big = bytes([0x1a, 0x45, 0xdf, 0xa3], MAX_AUDIO_BYTES);
    const tooBig = await upload(body({ audio_base64: big.toString("base64") }));
    expect(tooBig.status).to.equal(400);
    expect(tooBig.body).to.include({ error: "too_large" });
    const png = await upload(body({ audio_base64: PNG.toString("base64") }));
    expect(png.status).to.equal(400);
    expect(png.body).to.include({ error: "not_audio" });
    expect((await upload(body({ mime: "image/png" }))).status).to.equal(400);
  });

  it("answers 400 too_large, in JSON, for a body over the 1 MB parser limit", async () => {
    const huge = Buffer.alloc(1_200_000, 1).toString("base64");
    const res = await upload(body({ audio_base64: huge }));
    expect(res.status).to.equal(400);
    expect(res.body).to.include({ error: "too_large" });
  });

  it("404s an unknown story and 409s a story from an ended cycle, for upload and list", async () => {
    const unknown = randomUUID();
    expect((await upload(body(), randomUUID(), unknown)).status).to.equal(404);
    expect((await request(app).get(`/api/clusters/${unknown}/voices`)).status).to.equal(404);

    await prisma.cycle.updateMany({ data: { isActive: false, endsAt: new Date(Date.now() - 1000) } });
    const closed = await upload();
    expect(closed.status).to.equal(409);
    expect(closed.body).to.include({ error: "cycle_closed" });
    expect((await request(app).get(`/api/clusters/${clusterId}/voices`)).status).to.equal(409);
  });

  it("deletes every clip when the cycle ends", async () => {
    const id = (await upload()).body.voice.id as string;
    await prisma.cycle.updateMany({ data: { endsAt: new Date(Date.now() - 1000) } });
    // Any request that rotates the cycle triggers the sweep.
    await request(app).get("/api/voices");
    expect(await redis.exists(`mapvot:voice:${id}:audio`, `mapvot:voice:${id}:meta`)).to.equal(0);
    expect((await request(app).get(`/api/voices/${id}/audio`)).status).to.equal(404);
  });

  it("expires clips after 30 minutes: unlisted and gone from storage", async () => {
    const id = (await upload()).body.voice.id as string;
    expect(await redis.ttl(`mapvot:voice:${id}:audio`)).to.be.within(29 * 60, 30 * 60);
    // Simulate the 30 minutes passing: Redis drops the keys, the index score is in the past.
    await redis.del(`mapvot:voice:${id}:audio`, `mapvot:voice:${id}:meta`);
    await redis.zadd("mapvot:voices", Date.now() - 1, id);
    await redis.zadd(`mapvot:voices:story:${clusterId}`, Date.now() - 1, id);
    expect((await request(app).get(`/api/clusters/${clusterId}/voices`)).body.count).to.equal(0);
    expect((await request(app).get("/api/voices")).body.count).to.equal(0);
    expect(await redis.zscore(`mapvot:voices:story:${clusterId}`, id)).to.equal(null);
  });

  it("stores no name or raw reader id", async () => {
    const rater = randomUUID();
    const id = (await upload(body(), rater)).body.voice.id as string;
    const meta = (await redis.get(`mapvot:voice:${id}:meta`))!;
    expect(meta).not.to.include(rater);
    expect(JSON.parse(meta).raterHash).to.have.length(64);
    const list = await request(app).get(`/api/clusters/${clusterId}/voices`);
    expect(JSON.stringify(list.body)).not.to.include(rater).and.not.to.include("raterHash");
  });

  it("rate-limits uploads from one user (429)", async () => {
    for (let i = 0; i < 6; i++) expect((await upload()).status).to.equal(201);
    expect((await upload()).status).to.equal(429);
  });

  /** A claim on the test story, and an upload to it. */
  const claim = async () =>
    (
      await request(app)
        .post(`/api/clusters/${clusterId}/links`)
        .set("x-mapvot-rater", randomUUID())
        .send({ url: `https://news.example.com/${randomUUID()}`, stance: "against" })
    ).body.link.id as string;
  const uploadTo = (linkId: string, b: object = body(), rater = randomUUID()) =>
    request(app)
      .post(`/api/links/${linkId}/voices`)
      .set("x-mapvot-rater", rater)
      .set("x-mapvot-app-key", "test-app-key")
      .set("x-mapvot-client-ip", `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`)
      .send(b);

  it("keeps a voice's status, and its feeling after the clip is deleted", async () => {
    const linkId = await claim();
    const res = await uploadTo(linkId, body({ emotion: "Sad", status: "bias", country_code: "us" }));
    expect(res.status).to.equal(201);
    expect(res.body.voice).to.include({ linkId, emotion: "Sad", status: "bias", reports: 0 });
    expect(res.body.voiceQuota).to.include({ limit: 5, left: 4 });

    await redis.del(`mapvot:voice:${res.body.voice.id}:audio`, `mapvot:voice:${res.body.voice.id}:meta`);
    const link = (await request(app).get(`/api/links/${linkId}`)).body.link;
    expect(link.feelings.Sad).to.equal(1);
    expect(link.voiceMarks.bias).to.equal(1);
    const joined = (await request(app).get(`/api/clusters/${clusterId}/participants`)).body;
    expect(joined.countries.map((c: { countryCode: string }) => c.countryCode)).to.include("US");
  });

  it("allows five voices per reader per claim every 30 minutes; other claims count apart", async () => {
    const [a, b] = [await claim(), await claim()];
    const reader = randomUUID();
    for (let i = 0; i < 5; i++) expect((await uploadTo(a, body(), reader)).status).to.equal(201);
    const sixth = await uploadTo(a, body(), reader);
    expect(sixth.status).to.equal(429);
    expect(sixth.body).to.include({ error: "voice_limit", limit: 5 });
    expect(sixth.body.next_at).to.be.greaterThan(Date.now() + 29 * 60 * 1000);
    expect((await uploadTo(b, body(), reader)).status).to.equal(201);
    expect((await uploadTo(a, body(), randomUUID())).status).to.equal(201);
    const quota = (await request(app).get(`/api/links/${a}`).set("x-mapvot-rater", reader)).body.voiceQuota;
    expect(quota).to.include({ limit: 5, left: 0 });
  });

  it("filters a claim's voices by feeling and status, and sinks reported ones", async () => {
    const linkId = await claim();
    const angry = (await uploadTo(linkId, body({ emotion: "Angry", status: "lie" }))).body.voice.id as string;
    await uploadTo(linkId, body({ emotion: "Hopeful", status: "trust" }));
    const only = await request(app).get(`/api/links/${linkId}/voices?emotion=Angry`);
    expect(only.body.voices.map((v: { id: string }) => v.id)).to.deep.equal([angry]);
    expect((await request(app).get(`/api/links/${linkId}/voices?status=trust`)).body.count).to.equal(1);
    expect((await request(app).get(`/api/links/${linkId}/voices?emotion=Smug`)).status).to.equal(400);

    const reporter = randomUUID();
    for (const r of [reporter, randomUUID(), randomUUID()]) {
      const rep = await request(app).post(`/api/voices/${angry}/reports`).set("x-mapvot-rater", r);
      expect(rep.status).to.equal(201);
    }
    const list = (await request(app).get(`/api/links/${linkId}/voices`).set("x-mapvot-rater", reporter)).body.voices;
    expect(list[list.length - 1]).to.deep.include({ id: angry, reports: 3, mine: { own: false, reported: true } });
    const back = await request(app).delete(`/api/voices/${angry}/reports`).set("x-mapvot-rater", reporter);
    expect(back.body.voice.reports).to.equal(2);
    expect(await redis.ttl(`mapvot:voice:${angry}:reports`)).to.be.within(29 * 60, 30 * 60);
    expect((await request(app).post(`/api/voices/${randomUUID()}/reports`).set("x-mapvot-rater", reporter)).status).to.equal(404);
  });

  it("sweepVoices keeps the active cycle's clips", async () => {
    const id = (await upload()).body.voice.id as string;
    const cycle = await prisma.cycle.findFirstOrThrow({ where: { isActive: true } });
    expect(await voices.sweepVoices(cycle.id)).to.equal(0);
    expect(await redis.exists(`mapvot:voice:${id}:audio`)).to.equal(1);
  });
});
