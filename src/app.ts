import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { z } from "zod";
import { clientKeyFor, type RequestLike, type TrustedProxies } from "./security/clientKey.js";
import type { RateLimiter, RateLimitKind } from "./security/rateLimiter.js";
import { sanitizeHistory, unavailableReply } from "./services/concierge.js";
import { getConversationalReply } from "./services/concierge.matchers.js";
import type { SpendTracker } from "./services/spendTracker.js";
import type {
  ChatApiRequest,
  ChatMessage,
  ConciergeOutcome,
} from "./types/concierge.js";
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

const MAX_BODY_BYTES = 24_000;
const staticFiles: Readonly<Record<string, string>> = {
  "/": "index.html",
  "/styles.css": "styles.css",
  "/app.js": "app.js",
  "/format.js": "format.js",
  "/retry.js": "retry.js",
};

const mimeTypes: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

const CONTENT_SECURITY_POLICY = "default-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'";

/** What users see when their own per-client limit blocks a message. */
export const RATE_LIMIT_MESSAGES: Readonly<Record<RateLimitKind, string>> = {
  minute: "You're sending messages a bit fast. Please wait a moment and try again.",
  day: "You've reached the daily message limit. Please try again later.",
};

/** What users see when Gemini itself returns 429. The provider detail is logged on the server only. */
export const GEMINI_BUSY_MESSAGE = "The concierge is busy right now. Please try again in a moment.";

/** Anything that can answer a chat message: the ConciergeService, or a fake in tests. */
export interface ChatResponder {
  reply(history: readonly ChatMessage[], message: string): Promise<ConciergeOutcome>;
}

/** One structured line per chat request. Never contains message text, IP addresses or client keys. */
export interface ChatLogLine {
  readonly requestId: string;
  readonly status: number;
  readonly source?: ConciergeOutcome["meta"]["source"];
  readonly fallbackReasons?: readonly string[];
  readonly error?: string;
  readonly costUsd: number;
  readonly spentTodayUsd?: number;
  readonly capUsd?: number;
  readonly latencyMs: number;
}

export interface AppDependencies {
  /** Undefined when GEMINI_API_KEY is not set: model answers then use the human-support reply. */
  readonly service: ChatResponder | undefined;
  readonly rateLimiter: RateLimiter;
  /** TRUSTED_PROXY_HOPS. */
  readonly trustedProxyHops: number;
  /** Explicit TRUSTED_PROXIES matcher. No proxy addresses are trusted by default. */
  readonly trustedProxies?: TrustedProxies | undefined;
  readonly spendTracker?: SpendTracker | undefined;
  /** Email addresses from the FAQs that a reply may contain. */
  readonly approvedFaqEmails: readonly string[];
  readonly publicRoot: string;
  /** Called for each chat request; logs header shapes when PROXY_DIAGNOSTICS is on. */
  readonly proxyDiagnostics?: ((request: RequestLike) => void) | undefined;
  /** Where [chat] lines go. Defaults to console.log. */
  readonly logChat?: ((line: ChatLogLine) => void) | undefined;
}

/** Sends JSON with the privacy and browser-security headers used by the API. */
function sendJson(
  response: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": CONTENT_SECURITY_POLICY,
    ...extraHeaders,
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
async function serveStatic(publicRoot: string, pathname: string, response: ServerResponse): Promise<void> {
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
    "content-security-policy": CONTENT_SECURITY_POLICY,
  });
  response.end(content);
}

/** What handleChat did, for the [chat] log line. */
type ChatResult =
  | { readonly status: number; readonly outcome: ConciergeOutcome }
  | { readonly status: number; readonly error: string };

/** Validates a chat request and returns one safe, structured JSON response. */
async function handleChat(
  request: IncomingMessage,
  response: ServerResponse,
  deps: AppDependencies,
): Promise<ChatResult> {
  let rawBody: unknown;
  try {
    rawBody = await readRequestBody(request);
  } catch {
    sendJson(response, 400, { error: "Please send a valid, small JSON message." });
    return { status: 400, error: "invalid_body" };
  }

  const validated = requestSchema.safeParse(rawBody);
  if (!validated.success) {
    sendJson(response, 400, { error: "Please send a message and conversation history." });
    return { status: 400, error: "invalid_request" };
  }

  const input: ChatApiRequest = validated.data;
  const safeUserMessage = redactPii(input.message);
  const safeHistory: readonly ChatMessage[] = sanitizeHistory(input.history).map((item) => ({
    role: item.role,
    content: redactPii(item.content).text,
  }));

  let result: ConciergeOutcome;
  try {
    // Handle greetings and predictable social turns without Gemini.
    const conversationalReply = getConversationalReply(
      safeUserMessage.text,
    );

    if (conversationalReply !== undefined) {
      result = conversationalReply;
    } else if (deps.service === undefined) {
      // General AI answers still require a configured Gemini service.
      result = unavailableReply("gemini_service_unavailable");
    } else {
      result = await deps.service.reply(
        safeHistory,
        safeUserMessage.text,
      );
    }
  } catch (error) {
    const status = error instanceof Error
      ? (error as Error & { status?: number }).status
      : undefined;
    // The provider detail was already logged by the service; users get a friendly message.
    sendJson(response, status === 429 ? 429 : 503, {
      error: status === 429
        ? GEMINI_BUSY_MESSAGE
        : "The concierge is temporarily unavailable. Please try again later.",
    });
    return status === 429
      ? { status: 429, error: "gemini_rate_limited" }
      : { status: 503, error: "service_error" };
  }
  const safeReply = redactPii(result.reply, { allowedEmails: deps.approvedFaqEmails });
  const finalResult: ConciergeOutcome = safeReply.redacted
    ? {
      ...unavailableReply("model_reply_contained_sensitive_data", {
        categories: safeReply.categories,
        action: "replaced_model_reply_with_human_support_response",
      }),
      // Keep what the call cost; record why the reply was replaced.
      meta: {
        ...result.meta,
        source: "fallback",
        fallbackReasons: [...result.meta.fallbackReasons, "model_reply_contained_sensitive_data"],
      },
    }
    : result;
  // Internal metadata is never sent to the browser.
  const { meta: _meta, ...publicResult } = finalResult;
  sendJson(response, 200, {
    safeUserMessage: safeUserMessage.text,
    piiRedacted: safeUserMessage.redacted || safeReply.redacted,
    result: publicResult,
  });
  return { status: 200, outcome: finalResult };
}

/**
 * Builds the HTTP request handler. Everything it needs is passed in, so tests can run the real
 * handler on port 0 with a fake Gemini client.
 */
export function createRequestHandler(deps: AppDependencies): RequestListener {
  const logChat = deps.logChat ?? ((line: ChatLogLine) => console.log("[chat]", line));

  /** Rate-limits, answers and logs one chat request. */
  async function chat(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const startedAt = performance.now();
    const requestId = randomUUID();
    deps.proxyDiagnostics?.(request);

    // Checked before the body is read, so a blocked request costs almost nothing.
    const limit = deps.rateLimiter.check(clientKeyFor(request, deps.trustedProxyHops, undefined, deps.trustedProxies));
    let result: ChatResult;
    if (!limit.allowed) {
      sendJson(
        response,
        429,
        { error: RATE_LIMIT_MESSAGES[limit.limit], retryAfterSeconds: limit.retryAfterSeconds },
        { "retry-after": String(limit.retryAfterSeconds) },
      );
      result = { status: 429, error: `client_rate_limited_${limit.limit}` };
    } else {
      result = await handleChat(request, response, deps);
    }

    const spend = deps.spendTracker?.snapshot();
    logChat({
      requestId,
      status: result.status,
      ...("outcome" in result
        ? { source: result.outcome.meta.source, fallbackReasons: result.outcome.meta.fallbackReasons }
        : { error: result.error }),
      costUsd: "outcome" in result ? result.outcome.meta.costUsd ?? 0 : 0,
      ...(spend === undefined
        ? {}
        : { spentTodayUsd: Math.round(spend.committedUsd * 1e6) / 1e6, capUsd: spend.capUsd }),
      latencyMs: Math.round(performance.now() - startedAt),
    });
  }

  // Route health checks, chat requests, and static page assets to their handlers.
  return async (request, response) => {
    const requestUrl = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET" && requestUrl.pathname === "/health") {
      sendJson(response, 200, { status: "ok" });
      return;
    }

    if (request.method === "POST" && requestUrl.pathname === "/api/chat") {
      await chat(request, response);
      return;
    }

    if (request.method === "GET") {
      await serveStatic(deps.publicRoot, requestUrl.pathname, response);
      return;
    }

    sendJson(response, 405, { error: "Method not allowed" });
  };
}
