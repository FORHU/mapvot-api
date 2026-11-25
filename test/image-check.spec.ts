import { expect } from "chai";
import { beforeEach, describe, it } from "mocha";
import { clearImageCheckCache, isImageReachable, toHttpsImageUrl } from "../src/lib/image-check";
import { articleSchema } from "../src/lib/news.schema";

type Init = { method?: string; signal?: AbortSignal };

function fakeFetch(handler: (url: string, init: Init) => Response | Promise<Response>) {
  const calls: { url: string; method?: string }[] = [];
  const fn = (async (input: string, init: Init = {}) => {
    calls.push({ url: input, method: init.method });
    return handler(input, init);
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const img = (status = 200, type = "image/jpeg") => new Response(null, { status, headers: { "content-type": type } });

describe("toHttpsImageUrl", () => {
  it("upgrades http to https", () => {
    expect(toHttpsImageUrl("http://cdn.example.com/a.jpg")).to.equal("https://cdn.example.com/a.jpg");
  });
  it("keeps https and drops other protocols or junk", () => {
    expect(toHttpsImageUrl("https://cdn.example.com/a.jpg")).to.equal("https://cdn.example.com/a.jpg");
    expect(toHttpsImageUrl("ftp://cdn.example.com/a.jpg")).to.equal(null);
    expect(toHttpsImageUrl("not a url")).to.equal(null);
    expect(toHttpsImageUrl(null)).to.equal(null);
  });
});

describe("articleSchema image_url", () => {
  const base = {
    title: "Some title",
    summary: "Some summary",
    publisher: "Pub",
    source_url: "https://news.example.com/a",
    published_at: "2026-11-24T00:00:00Z",
    location: { city: "Manila", country_code: "PH", lat: 14.6, lng: 121 },
    initial_sentiment: 0,
    suggested_category: "Social",
  };
  it("stores http image links as https", () => {
    const out = articleSchema.parse({ ...base, image_url: "http://cdn.example.com/a.jpg" });
    expect(out.image_url).to.equal("https://cdn.example.com/a.jpg");
  });
  it("still allows a missing image", () => {
    expect(articleSchema.parse(base).image_url).to.equal(null);
  });
});

describe("isImageReachable", () => {
  beforeEach(() => clearImageCheckCache());

  it("accepts a 200 image", async () => {
    const { fn } = fakeFetch(() => img());
    expect(await isImageReachable("https://cdn.example.com/ok.jpg", { fetchFn: fn })).to.equal(true);
  });

  for (const status of [403, 404, 500]) {
    it(`rejects a ${status}`, async () => {
      const { fn } = fakeFetch(() => img(status));
      expect(await isImageReachable(`https://cdn.example.com/${status}.jpg`, { fetchFn: fn })).to.equal(false);
    });
  }

  it("rejects a non-image response (e.g. an HTML error page)", async () => {
    const { fn } = fakeFetch(() => img(200, "text/html"));
    expect(await isImageReachable("https://cdn.example.com/html.jpg", { fetchFn: fn })).to.equal(false);
  });

  it("rejects when the server does not answer within the timeout", async () => {
    const { fn } = fakeFetch(
      (_u, init) =>
        new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(init.signal!.reason))),
    );
    const started = Date.now();
    expect(await isImageReachable("https://cdn.example.com/slow.jpg", { fetchFn: fn, timeoutMs: 50 })).to.equal(false);
    expect(Date.now() - started).to.be.lessThan(1000);
  });

  it("falls back to a ranged GET when HEAD is not allowed", async () => {
    const { fn, calls } = fakeFetch((_u, init) => (init.method === "HEAD" ? img(405) : img(206)));
    expect(await isImageReachable("https://cdn.example.com/nohead.jpg", { fetchFn: fn })).to.equal(true);
    expect(calls.map((c) => c.method)).to.deep.equal(["HEAD", "GET"]);
  });

  it("never fetches http, localhost or IP-address hosts", async () => {
    const { fn, calls } = fakeFetch(() => img());
    for (const u of ["http://cdn.example.com/a.jpg", "https://localhost/a.jpg", "https://10.0.0.1/a.jpg", "https://[::1]/a.jpg"]) {
      expect(await isImageReachable(u, { fetchFn: fn })).to.equal(false);
    }
    expect(calls).to.have.length(0);
  });

  it("caches results so the same image is checked once", async () => {
    const { fn, calls } = fakeFetch(() => img());
    await isImageReachable("https://cdn.example.com/c.jpg", { fetchFn: fn });
    await isImageReachable("https://cdn.example.com/c.jpg", { fetchFn: fn });
    expect(calls).to.have.length(1);
  });
});
