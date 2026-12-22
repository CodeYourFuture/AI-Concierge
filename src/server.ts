import "dotenv/config";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";
import { createRequestHandler } from "./app.js";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { createTrustedProxies } from "./security/clientKey.js";
import { RateLimiter } from "./security/rateLimiter.js";
import { ConciergeService } from "./services/concierge.js";
import { LiveWebsiteContext } from "./services/liveWebsite.js";
import { PostgresSpendLedger } from "./services/spendLedger.js";
import { extractApprovedEmails } from "./utils/piiScanner.js";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));

const config = loadConfig();
const geminiClient = config.GEMINI_API_KEY === undefined
  ? undefined
  : new GoogleGenAI({ apiKey: config.GEMINI_API_KEY });
const [traineeFaq, volunteerFaq] = await Promise.all([
  readFile(join(projectRoot, "Trainee FAQ.md"), "utf8"),
  readFile(join(projectRoot, "Volunteer FAQ.md"), "utf8"),
]);
const approvedFaqEmails = extractApprovedEmails(`${traineeFaq}\n${volunteerFaq}`);
// Model answers need the daily spend cap, and the cap needs Postgres: without DATABASE_URL they stay off.
const ledger = geminiClient === undefined || config.DATABASE_URL === undefined
  ? undefined
  : new PostgresSpendLedger({
    pool: createPool(config.DATABASE_URL),
    capMicros: Math.round(config.DAILY_SPEND_CAP_USD * 1_000_000),
  });
const service = geminiClient === undefined || ledger === undefined
  ? undefined
  : new ConciergeService(
    geminiClient,
    traineeFaq,
    volunteerFaq,
    config.GEMINI_MODEL,
    // Only codeyourfuture.io is ever fetched, whatever LIVE_WEBSITE_URLS says.
    new LiveWebsiteContext({ urls: config.LIVE_WEBSITE_URLS }),
    {
      ledger,
      prices: { inputUsdPerMTok: config.GEMINI_INPUT_USD_PER_MTOK, outputUsdPerMTok: config.GEMINI_OUTPUT_USD_PER_MTOK },
    },
  );

if (geminiClient === undefined) {
  console.warn("GEMINI_API_KEY is not set. Greetings will work, but model-based answers will use the human-support fallback.");
} else if (ledger === undefined) {
  console.warn("DATABASE_URL is not set, so the daily spend cap can't be enforced and model answers are turned off.");
}

const rateLimiter = new RateLimiter({ perMinute: config.RATE_LIMIT_PER_MIN, perDay: config.RATE_LIMIT_PER_DAY });
// Forget clients whose limits have fully refilled. unref() stops this timer keeping the process alive.
setInterval(() => rateLimiter.sweep(), 60_000).unref();

if (config.TRUSTED_PROXIES.length === 0) {
  console.warn("TRUSTED_PROXIES is not set, so X-Forwarded-For is ignored. Behind a proxy, every client shares one rate limit.");
}

const server = createServer(createRequestHandler({
  service,
  approvedFaqEmails,
  rateLimiter,
  trustedProxies: createTrustedProxies(config.TRUSTED_PROXIES),
}));

server.listen(config.PORT, "0.0.0.0");
