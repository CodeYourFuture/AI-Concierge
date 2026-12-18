import "dotenv/config";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";
import { createRequestHandler } from "./app.js";
import { loadConfig } from "./config.js";
import { createProxyDiagnostics, createTrustedProxies, msUntilNextUtcMidnight, rotateSalt } from "./security/clientKey.js";
import { RateLimiter } from "./security/rateLimiter.js";
import { ConciergeService } from "./services/concierge.js";
import { LiveWebsiteContext } from "./services/liveWebsite.js";
import { FileSpendStore, MemorySpendStore, SpendTracker } from "./services/spendTracker.js";
import { extractApprovedEmails } from "./utils/piiScanner.js";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const SWEEP_INTERVAL_MS = 60_000;

const config = loadConfig();
const geminiClient = config.GEMINI_API_KEY === undefined
  ? undefined
  : new GoogleGenAI({ apiKey: config.GEMINI_API_KEY });
const [traineeFaq, volunteerFaq] = await Promise.all([
  readFile(join(projectRoot, "Trainee FAQ.md"), "utf8"),
  readFile(join(projectRoot, "Volunteer FAQ.md"), "utf8"),
]);

const trustedProxies = createTrustedProxies(config.TRUSTED_PROXIES);
const rateLimiter = new RateLimiter({
  perMinute: config.RATE_LIMIT_PER_MIN,
  perDay: config.RATE_LIMIT_PER_DAY,
});

if (config.SPEND_STATE_FILE === undefined) {
  console.warn("SPEND_STATE_FILE is not set. The daily spend total is kept in memory and will reset on restart.");
}
const spendTracker = new SpendTracker({
  capUsd: config.DAILY_SPEND_CAP_USD,
  prices: {
    inputUsdPerMTok: config.GEMINI_INPUT_USD_PER_MTOK,
    outputUsdPerMTok: config.GEMINI_OUTPUT_USD_PER_MTOK,
  },
  store: config.SPEND_STATE_FILE === undefined
    ? new MemorySpendStore()
    : new FileSpendStore(config.SPEND_STATE_FILE),
});

const service = geminiClient === undefined
  ? undefined
  : new ConciergeService(
    geminiClient,
    traineeFaq,
    volunteerFaq,
    config.GEMINI_MODEL,
    // Only codeyourfuture.io is ever fetched, whatever LIVE_WEBSITE_URLS says.
    new LiveWebsiteContext({ urls: config.LIVE_WEBSITE_URLS }),
    spendTracker,
  );

if (service === undefined) {
  console.warn("GEMINI_API_KEY is not set. Greetings will work, but model-based answers will use the human-support fallback.");
}

// Remove idle rate-limit entries every minute.
setInterval(() => rateLimiter.sweep(), SWEEP_INTERVAL_MS).unref();

// At each UTC midnight, replace the client-key salt and forget every client together.
// Rescheduled after each run (rather than a 24-hour interval) so it never drifts.
function scheduleMidnightRotation(): void {
  setTimeout(() => {
    rotateSalt();
    rateLimiter.reset();
    scheduleMidnightRotation();
  }, msUntilNextUtcMidnight()).unref();
}
scheduleMidnightRotation();

const server = createServer(createRequestHandler({
  service,
  rateLimiter,
  trustedProxyHops: config.TRUSTED_PROXY_HOPS,
  trustedProxies,
  spendTracker,
  approvedFaqEmails: extractApprovedEmails(`${traineeFaq}\n${volunteerFaq}`),
  publicRoot: join(projectRoot, "public"),
  proxyDiagnostics: createProxyDiagnostics({ enabled: config.PROXY_DIAGNOSTICS, trustedProxies }),
}));

server.listen(config.PORT, "0.0.0.0");
