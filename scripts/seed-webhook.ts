/**
 * Sends a mock Grok-bot batch to POST /api/webhooks/news.
 *   yarn seed:webhook            (API_BASE_URL defaults to http://localhost:$PORT)
 * Expected: 4 articles -> 3 clusters (the two BSP rate-hike stories merge).
 */
import "dotenv/config";
import type { NewsWebhookPayload } from "../src/lib/news.schema";

const baseUrl = process.env.API_BASE_URL ?? `http://localhost:${process.env.PORT ?? 3001}`;
const apiKey = process.env.MAPVOT_WEBHOOK_SECRET;
if (!apiKey) {
  console.error("MAPVOT_WEBHOOK_SECRET is not set");
  process.exit(1);
}

const manila = { city: "Manila", country_code: "PH", lat: 14.5995, lng: 120.9842 };

const payload: NewsWebhookPayload = {
  batch_id: `seed-${new Date().toISOString()}`,
  source_agent: "grok-bot-seed",
  articles: [
    // --- Related pair: same event, two outlets -> should merge into ONE cluster ---
    {
      title: "BSP raises key policy rate by 25 basis points to curb inflation",
      summary:
        "The Bangko Sentral ng Pilipinas raised its key policy rate by 25 basis points to 6.75 percent, " +
        "citing persistent inflation pressures from rice and fuel prices and a weaker peso.",
      publisher: "BusinessWorld",
      source_url: "https://www.bworldonline.com/economy/2026/11/16/bsp-raises-policy-rate-25-bps",
      image_url: "https://www.bworldonline.com/wp-content/uploads/2026/11/bsp-rate-hike.jpg",
      published_at: "2026-11-16T01:30:00Z",
      location: manila,
      initial_sentiment: -0.4,
      suggested_category: "Economic",
    },
    {
      title: "Bangko Sentral raises policy rate 25 basis points as inflation persists",
      summary:
        "The Bangko Sentral ng Pilipinas raised the key policy rate by 25 basis points to 6.75 percent " +
        "to curb persistent inflation from rice and fuel prices, as the peso weakened.",
      publisher: "Philippine Daily Inquirer",
      source_url: "https://business.inquirer.net/2026/11/16/bangko-sentral-raises-policy-rate-25-basis-points",
      image_url: "https://business.inquirer.net/files/2026/11/bsp-building.jpg",
      published_at: "2026-11-16T02:05:00Z",
      location: manila,
      initial_sentiment: -0.2,
      suggested_category: "Economic",
    },
    // --- Distinct PH event ---
    {
      title: "Typhoon Ramil forces evacuation of 120,000 residents in Bicol",
      summary:
        "Disaster officials evacuated coastal villages in Albay and Camarines Sur as Typhoon Ramil " +
        "intensified, with classes suspended and ferry trips cancelled across the region.",
      publisher: "Rappler",
      source_url: "https://www.rappler.com/philippines/typhoon-ramil-bicol-evacuation-2026-11-16",
      image_url: "https://www.rappler.com/tachyon/2026/11/typhoon-ramil-bicol.jpg",
      published_at: "2026-11-16T03:10:00Z",
      location: { city: "Legazpi", country_code: "PH", lat: 13.1391, lng: 123.7438 },
      initial_sentiment: -0.7,
      suggested_category: "Social",
    },
    // --- Distinct global event ---
    {
      title: "EU leaders agree on joint defence procurement fund at Brussels summit",
      summary:
        "European Union heads of government backed a 150 billion euro fund for joint weapons purchases, " +
        "overcoming objections from Hungary after overnight negotiations.",
      publisher: "Reuters",
      source_url: "https://www.reuters.com/world/europe/eu-leaders-agree-joint-defence-fund-2026-11-16",
      image_url: "https://www.reuters.com/resizer/v2/eu-summit-brussels.jpg",
      published_at: "2026-11-16T04:45:00Z",
      location: { city: "Brussels", country_code: "BE", lat: 50.8503, lng: 4.3517 },
      initial_sentiment: 0.3,
      suggested_category: "Political",
    },
  ],
};

async function main(): Promise<void> {
  const res = await fetch(`${baseUrl}/api/webhooks/news`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey! },
    body: JSON.stringify(payload),
  });
  const body = await res.text();
  console.log(`POST /api/webhooks/news -> ${res.status} ${res.statusText}`);
  console.log(body);
  if (res.status !== 202) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
