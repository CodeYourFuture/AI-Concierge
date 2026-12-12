import "dotenv/config";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";
import { z } from "zod";
import { loadConfig } from "./config.js";
import type {
  ChatApiRequest,
  ChatMessage,
  ConciergeReply,
} from "./types/concierge.js";
import { ConciergeService, sanitizeHistory, unavailableReply } from "./services/concierge.js";
import { getConversationalReply } from "./services/concierge.matchers.js";
import { LiveWebsiteContext } from "./services/liveWebsite.js";
import { extractApprovedEmails, redactPii } from "./utils/piiScanner.js";

const requestSchema = z.object({
  message: z.string().trim().min(1).max(4000),
  history: z.object({
    messages: z.array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().max(4000),
      }),
    ).max(50),
  }),
});

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const publicRoot = join(projectRoot, "public");
const MAX_BODY_BYTES = 24_000;
const staticFiles: Readonly<Record<string, string>> = {
  "/": "index.html",
  "/styles.css": "styles.css",
  "/app.js": "app.js",
  "/format.js": "format.js",
};

const mimeTypes: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

/** Sends JSON with the privacy and browser-security headers used by the API. */
function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  });
  response.end(JSON.stringify(body));
}

/** Reads and parses a bounded JSON request body. */
async function readRequestBody(request: IncomingMessage): Promise<unknown> {
  let body = "";
  for await (const chunk of request) {
    body += chunk.toString();
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
      throw new RangeError("Request body too large");
    }
  }
  return JSON.parse(body) as unknown;
}

/** Serves one of the explicitly allowed files from the public directory. */
async function serveStatic(pathname: string, response: ServerResponse): Promise<void> {
  const filename = staticFiles[pathname];
  if (filename === undefined) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }

  const filePath = join(publicRoot, filename);
  const content = await readFile(filePath);
  response.writeHead(200, {
    "content-type": mimeTypes[extname(filename)] ?? "application/octet-stream",
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  });
  response.end(content);
}

/** Validates a chat request and returns one safe, structured JSON response. */
async function handleChat(
  request: IncomingMessage,
  response: ServerResponse,
  service: ConciergeService | undefined,
): Promise<void> {
  let rawBody: unknown;
  try {
    rawBody = await readRequestBody(request);
  } catch {
    sendJson(response, 400, { error: "Please send a valid, small JSON message." });
    return;
  }

  const validated = requestSchema.safeParse(rawBody);
  if (!validated.success) {
    sendJson(response, 400, { error: "Please send a message and conversation history." });
    return;
  }

  const input: ChatApiRequest = validated.data;
  const safeUserMessage = redactPii(input.message);
  const safeHistory: readonly ChatMessage[] = sanitizeHistory(input.history).map((item) => ({
    role: item.role,
    content: redactPii(item.content).text,
  }));

  let result: ConciergeReply;
  try {
    // Handle greetings and predictable social turns without Gemini.
    const conversationalReply = getConversationalReply(
      safeUserMessage.text,
    );

    if (conversationalReply !== undefined) {
      result = conversationalReply;
    } else if (service === undefined) {
      // General AI answers still require a configured Gemini service.
      result = unavailableReply("gemini_service_unavailable");
    } else {
      result = await service.reply(
        safeHistory,
        safeUserMessage.text,
      );
    }
  } catch (error) {
    const status = error instanceof Error
      ? (error as Error & { status?: number }).status
      : undefined;
    sendJson(response, status === 429 ? 429 : 503, {
      error: status === 429
        ? "Gemini is rate-limited or out of quota. Check your Google AI Studio limits, or try again later."
        : "The concierge is temporarily unavailable. Please try again later.",
    });
    return;
  }
  const safeReply = redactPii(result.reply, { allowedEmails: approvedFaqEmails });
  const finalResult = safeReply.redacted
    ? unavailableReply("model_reply_contained_sensitive_data", {
      categories: safeReply.categories,
      action: "replaced_model_reply_with_human_support_response",
    })
    : result;
  sendJson(response, 200, {
    safeUserMessage: safeUserMessage.text,
    piiRedacted: safeUserMessage.redacted || safeReply.redacted,
    result: finalResult,
  });
}

const config = loadConfig();
const geminiClient = config.GEMINI_API_KEY === undefined
  ? undefined
  : new GoogleGenAI({ apiKey: config.GEMINI_API_KEY });
const [traineeFaq, volunteerFaq] = await Promise.all([
  readFile(join(projectRoot, "Trainee FAQ.md"), "utf8"),
  readFile(join(projectRoot, "Volunteer FAQ.md"), "utf8"),
]);
const approvedFaqEmails = extractApprovedEmails(`${traineeFaq}\n${volunteerFaq}`);
const service = geminiClient === undefined
  ? undefined
  : new ConciergeService(
    geminiClient,
    traineeFaq,
    volunteerFaq,
    config.GEMINI_MODEL,
    // Only codeyourfuture.io is ever fetched, whatever LIVE_WEBSITE_URLS says.
    new LiveWebsiteContext({ urls: config.LIVE_WEBSITE_URLS }),
  );

if (service === undefined) {
  console.warn("GEMINI_API_KEY is not set. Greetings will work, but model-based answers will use the human-support fallback.");
}

// Route health checks, chat requests, and static page assets to their handlers.
const server = createServer(async (request, response) => {
  const requestUrl = new URL(request.url ?? "/", "http://localhost");
  if (request.method === "GET" && requestUrl.pathname === "/health") {
    sendJson(response, 200, { status: "ok" });
    return;
  }

  if (request.method === "POST" && requestUrl.pathname === "/api/chat") {
    await handleChat(request, response, service);
    return;
  }

  if (request.method === "GET") {
    await serveStatic(requestUrl.pathname, response);
    return;
  }

  sendJson(response, 405, { error: "Method not allowed" });
});

server.listen(config.PORT, "0.0.0.0");