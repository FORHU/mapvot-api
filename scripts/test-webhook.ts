/**
 * Quick check for POST /api/webhooks/news with a 2-article payload.
 *   yarn test:webhook   (run twice: 1st -> queued 2, 2nd -> skipped_duplicates 2)
 * Override the target with WEBHOOK_URL. URLs are fixed so re-runs within 24h are duplicates.
 */
import "dotenv/config";
import type { NewsWebhookPayload } from "../src/lib/news.schema";

const url = process.env.WEBHOOK_URL ?? "http://localhost:3000/api/webhooks/news";
const apiKey = process.env.MAPVOT_WEBHOOK_SECRET;
if (!apiKey) {
  console.error("MAPVOT_WEBHOOK_SECRET is not set");
  process.exit(1);
}

const payload: NewsWebhookPayload = {
  batch_id: `grok-${new Date().toISOString()}`,
  source_agent: "grok-scheduler-v1",
  articles: [
    {
      title: "MRT-3 suspends operations after power fault during morning rush",
      summary:
        "The Metro Rail Transit Line 3 halted all trips for two hours after a power supply fault, " +
        "stranding thousands of commuters along EDSA.",
      publisher: "GMA News",
      source_url: "https://www.gmanetwork.com/news/metro/2026/11/16/mrt3-power-fault-suspension",
      image_url: "https://images.gmanetwork.com/news/2026/11/16/mrt3-power-fault.jpg",
      published_at: "2026-11-16T00:45:00Z",
      location: { city: "Quezon City", country_code: "PH", lat: 14.676, lng: 121.0437 },
      initial_sentiment: -0.6,
      suggested_category: "Social",
    },
    {
      title: "Japan and Philippines sign reciprocal access agreement expansion",
      summary:
        "Tokyo and Manila expanded their reciprocal access agreement to cover joint disaster response " +
        "drills and maritime patrols in the West Philippine Sea.",
      publisher: "Nikkei Asia",
      source_url: "https://asia.nikkei.com/politics/2026/11/16/japan-philippines-raa-expansion",
      image_url: null, // optional: omit or send null when there is no image
      published_at: "2026-11-16T01:15:00Z",
      location: { city: "Tokyo", country_code: "JP", lat: 35.6762, lng: 139.6503 },
      initial_sentiment: 0.4,
      suggested_category: "Political",
    },
  ],
};

async function main(): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey! },
    body: JSON.stringify(payload),
  });
  console.log(`POST ${url} -> ${res.status} ${res.statusText}`);
  console.log(await res.text());
  if (res.status !== 202) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
