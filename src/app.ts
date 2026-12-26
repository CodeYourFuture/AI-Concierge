import { readFile } from "node:fs/promises";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import type { BlockList } from "node:net";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type {
  ChatApiRequest,
  ChatMessage,
  ConciergeReply,
} from "./types/concierge.js";
import { errorFields } from "./db/pool.js";
import { sanitizeHistory, unavailableReply, type ConciergeService } from "./services/concierge.js";
import { getConversationalReply } from "./services/concierge.matchers.js";
import { clientKeyFor } from "./security/clientKey.js";
import type { RateLimiter } from "./security/rateLimiter.js";
import { redactPii } from "./utils/piiScanner.js";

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

export interface AppDependencies {
  /** Undefined when GEMINI_API_KEY is not set: model answers then use the human-support reply. */
  readonly service: ConciergeService | undefined;
  /** Values published in the FAQs (from buildAllowlist), which are never redacted. */
  readonly approvedFaqValues: ReadonlySet<string>;
  /** Per-client limits on POST /api/chat. */
  readonly rateLimiter: RateLimiter;
  /** The proxies whose X-Forwarded-For is trusted to name the client (TRUSTED_PROXIES). */
  readonly trustedProxies: BlockList;
}

/** What a client is told when it is over a rate limit. */
export const RATE_LIMIT_MESSAGES = {
  minute: "You're sending messages a bit fast. Please wait a moment and try again.",
  day: "You've reached the daily message limit. Please try again later.",
} as const;

/**
 * Browser-security headers sent on every response, pages and API alike.
 * frame-ancestors 'none' blocks embedding; #33 (embed on the CYF website) will need to allow that site.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; "),
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  // Browsers only act on this over HTTPS, which Coolify's proxy provides.
  "strict-transport-security": "max-age=31536000",
};

/** Sends JSON with the security headers and no caching, plus any extra `headers`. */
function sendJson(response: ServerResponse, statusCode: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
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
    ...SECURITY_HEADERS,
    "content-type": mimeTypes[extname(filename)] ?? "application/octet-stream",
    "cache-control": "no-cache",
  });
  response.end(content);
}

/** Validates a chat request and returns one safe, structured JSON response. */
async function handleChat(
  request: IncomingMessage,
  response: ServerResponse,
  { service, approvedFaqValues, rateLimiter, trustedProxies }: AppDependencies,
): Promise<void> {
  // Checked before the body is read, so a blocked client costs almost nothing.
  const limit = rateLimiter.check(clientKeyFor(request, trustedProxies));
  if (!limit.allowed) {
    sendJson(
      response,
      429,
      { error: RATE_LIMIT_MESSAGES[limit.limit], retryAfterSeconds: limit.retryAfterSeconds },
      { "retry-after": String(limit.retryAfterSeconds) },
    );
    return;
  }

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
  // The user's text uses the allowlist too: CYF's own published details only make a question easier to
  // answer, and the allowlist never contains a user's own details.
  const redaction = { allowlist: approvedFaqValues };
  const safeUserMessage = redactPii(input.message, redaction);
  const safeHistory: readonly ChatMessage[] = sanitizeHistory(input.history).map((item) => ({
    role: item.role,
    content: redactPii(item.content, redaction).text,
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
        ? "The concierge is busy right now. Please try again in a moment."
        : "The concierge is temporarily unavailable. Please try again later.",
    });
    return;
  }
  const safeReply = redactPii(result.reply, redaction);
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

/**
 * The server's request listener. Dependencies are passed in so tests can run it with a fake Gemini client.
 * An unexpected error answers 500 and is logged; it never escapes, so it cannot crash the process.
 */
export function createRequestHandler(deps: AppDependencies): RequestListener {
  return async (request, response) => {
    try {
      await routeRequest(request, response, deps);
    } catch (error) {
      // Name and code only, like the rest of the logs: a message or query string could hold user data.
      console.error("[http] unexpected_error", {
        method: request.method,
        // Split rather than new URL(), which can throw on a malformed URL: nothing here may throw.
        path: (request.url ?? "/").split("?")[0],
        ...errorFields(error),
      });
      if (!response.headersSent) {
        sendJson(response, 500, { error: "Something went wrong. Please try again later." });
      } else {
        // Part of a response has gone out, so a clean error body is no longer possible.
        response.destroy();
      }
    }
  };
}

/** Routes health checks, chat requests, and static page assets to their handlers. */
async function routeRequest(request: IncomingMessage, response: ServerResponse, deps: AppDependencies): Promise<void> {
  const requestUrl = new URL(request.url ?? "/", "http://localhost");
  if (request.method === "GET" && requestUrl.pathname === "/health") {
    sendJson(response, 200, { status: "ok" });
    return;
  }

  if (request.method === "POST" && requestUrl.pathname === "/api/chat") {
    await handleChat(request, response, deps);
    return;
  }

  if (request.method === "GET") {
    await serveStatic(requestUrl.pathname, response);
    return;
  }

  sendJson(response, 405, { error: "Method not allowed" });
}
