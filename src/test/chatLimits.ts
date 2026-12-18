import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { GenerateContentResponse } from "@google/genai";
import { createRequestHandler, GEMINI_BUSY_MESSAGE, RATE_LIMIT_MESSAGES, type ChatLogLine } from "../app.js";
import { createTrustedProxies, toClientKey } from "../security/clientKey.js";
import { RateLimiter } from "../security/rateLimiter.js";
import { ConciergeService, MAX_OUTPUT_TOKENS, type GeminiClient } from "../services/concierge.js";
import { FileSpendStore, MemorySpendStore, SpendTracker, type SpendStore, type TokenUsage } from "../services/spendTracker.js";
import { extractApprovedEmails } from "../utils/piiScanner.js";
import { HUMAN_HANDOFF_REPLY } from "../utils/stateMachine.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const [traineeFaq, volunteerFaq] = await Promise.all([
	readFile(join(root, "Trainee FAQ.md"), "utf8"),
	readFile(join(root, "Volunteer FAQ.md"), "utf8"),
]);

/** A question that finds FAQ evidence and is not answered by any fixed reply. */
const QUESTION = "How do I apply to become a trainee?";
const GOOD_ANSWER = JSON.stringify({ reply: "You can apply through the CYF website.", confidence: 0.95, topic: "cyf-training", handoff: false });
/** With these prices every reservation is exactly $1 (input is free; 700 x 2 output tokens cost $1). */
const ONE_DOLLAR_RESERVATIONS = { inputUsdPerMTok: 0, outputUsdPerMTok: 1e6 / (MAX_OUTPUT_TOKENS * 2) };
/** A real call that costs $0.50 at those prices. */
const HALF_DOLLAR_USAGE: TokenUsage = { promptTokenCount: 3_000, candidatesTokenCount: 300, thoughtsTokenCount: 400 };

type FakeBehaviour = () => Promise<{ text?: string; usageMetadata?: TokenUsage }>;

function answering(text: string): FakeBehaviour {
	return async () => ({ text, usageMetadata: HALF_DOLLAR_USAGE });
}

interface AppOptions {
	readonly behaviour?: FakeBehaviour;
	readonly perMinute?: number;
	readonly perDay?: number;
	readonly trustedProxyHops?: number;
	readonly capUsd?: number;
	readonly store?: SpendStore;
	readonly withService?: boolean;
	readonly trustedProxies?: readonly string[];
}

/** Starts the real request handler on port 0, with a fake Gemini client that never calls Google. */
async function startApp(t: TestContext, options: AppOptions = {}) {
	const gemini = {
		calls: 0,
		models: {
			generateContent: async () => {
				gemini.calls += 1;
				return (await (options.behaviour ?? answering(GOOD_ANSWER))()) as unknown as GenerateContentResponse;
			},
		},
	} satisfies GeminiClient & { calls: number };
	const spendTracker = new SpendTracker({
		capUsd: options.capUsd ?? 5,
		prices: ONE_DOLLAR_RESERVATIONS,
		store: options.store ?? new MemorySpendStore(),
	});
	const chatLines: ChatLogLine[] = [];
	const handler = createRequestHandler({
		service: options.withService === false
			? undefined
			: new ConciergeService(gemini, traineeFaq, volunteerFaq, "fake-model", undefined, spendTracker),
		rateLimiter: new RateLimiter({ perMinute: options.perMinute ?? 100, perDay: options.perDay ?? 1_000 }),
		trustedProxyHops: options.trustedProxyHops ?? 0,
		trustedProxies: options.trustedProxies === undefined ? undefined : createTrustedProxies(options.trustedProxies),
		spendTracker,
		approvedFaqEmails: extractApprovedEmails(`${traineeFaq}\n${volunteerFaq}`),
		publicRoot: join(root, "public"),
		logChat: (line) => chatLines.push(line),
	});
	const server: Server = createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const { port } = server.address() as AddressInfo;
	return { url: `http://127.0.0.1:${port}`, gemini, spendTracker, chatLines };
}

/** Captures everything written to the console during a test, and keeps it out of the test output. */
function captureConsole(t: TestContext): () => string {
	const originals = { log: console.log, warn: console.warn, error: console.error };
	const lines: unknown[] = [];
	console.log = (...args: unknown[]) => lines.push(args);
	console.warn = (...args: unknown[]) => lines.push(args);
	console.error = (...args: unknown[]) => lines.push(args);
	t.after(() => Object.assign(console, originals));
	return () => JSON.stringify(lines);
}

function chat(url: string, message = QUESTION, headers: Record<string, string> = {}): Promise<Response> {
	return fetch(`${url}/api/chat`, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify({ message, history: { messages: [] } }),
	});
}

async function waitFor(condition: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !condition(); i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.ok(condition(), "condition was never met");
}

// --- Per-client limits ---

test("the request over the per-minute limit gets 429, Retry-After and { error, retryAfterSeconds }", async (t) => {
	captureConsole(t);
	const app = await startApp(t, { perMinute: 2 });
	assert.equal((await chat(app.url)).status, 200);
	assert.equal((await chat(app.url)).status, 200);

	const blocked = await chat(app.url);
	assert.equal(blocked.status, 429);
	assert.equal(blocked.headers.get("retry-after"), "30");
	assert.equal(blocked.headers.get("content-type"), "application/json; charset=utf-8");
	assert.deepEqual(await blocked.json(), { error: RATE_LIMIT_MESSAGES.minute, retryAfterSeconds: 30 });
	assert.equal(app.gemini.calls, 2);
	assert.equal(app.chatLines.at(-1)?.error, "client_rate_limited_minute");
});

test("the rate limit is checked before the body is read", async (t) => {
	captureConsole(t);
	const app = await startApp(t, { perMinute: 1 });
	await chat(app.url);
	const blocked = await fetch(`${app.url}/api/chat`, { method: "POST", body: "{not json" });
	assert.equal(blocked.status, 429, "a broken body would give 400 if it had been read");
});

test("the per-day limit gets 429 with the daily message", async (t) => {
	captureConsole(t);
	const app = await startApp(t, { perMinute: 10, perDay: 1 });
	await chat(app.url);
	const blocked = await chat(app.url);
	assert.equal(blocked.status, 429);
	const body = await blocked.json() as { error: string; retryAfterSeconds: number };
	assert.equal(body.error, RATE_LIMIT_MESSAGES.day);
	assert.equal(blocked.headers.get("retry-after"), String(body.retryAfterSeconds));
});

test("two clients do not affect each other", async (t) => {
	captureConsole(t);
	const app = await startApp(t, { perMinute: 1, trustedProxyHops: 1 });
	assert.equal((await chat(app.url, QUESTION, { "x-forwarded-for": "203.0.113.1" })).status, 200);
	assert.equal((await chat(app.url, QUESTION, { "x-forwarded-for": "203.0.113.1" })).status, 429);
	assert.equal((await chat(app.url, QUESTION, { "x-forwarded-for": "203.0.113.2" })).status, 200);
});

test("with 0 trusted hops, X-Forwarded-For cannot pick a new client", async (t) => {
	captureConsole(t);
	const app = await startApp(t, { perMinute: 1, trustedProxyHops: 0 });
	assert.equal((await chat(app.url, QUESTION, { "x-forwarded-for": "203.0.113.1" })).status, 200);
	assert.equal((await chat(app.url, QUESTION, { "x-forwarded-for": "203.0.113.2" })).status, 429);
});

test("a spoofed left-hand X-Forwarded-For value cannot pick a new client", async (t) => {
	captureConsole(t);
	const app = await startApp(t, { perMinute: 1, trustedProxyHops: 1 });
	assert.equal((await chat(app.url, QUESTION, { "x-forwarded-for": "1.1.1.1, 203.0.113.1" })).status, 200);
	assert.equal((await chat(app.url, QUESTION, { "x-forwarded-for": "2.2.2.2, 203.0.113.1" })).status, 429);
});

test("a request from an address that is not a trusted proxy cannot rotate its key with X-Forwarded-For", async (t) => {
	captureConsole(t);
	// The test client connects from 127.0.0.1. Trusting only another range makes it a "direct" request.
	const app = await startApp(t, { perMinute: 1, trustedProxyHops: 1, trustedProxies: ["10.0.0.0/8"] });
	assert.equal((await chat(app.url, QUESTION, { "x-forwarded-for": "203.0.113.1" })).status, 200);
	assert.equal((await chat(app.url, QUESTION, { "x-forwarded-for": "203.0.113.2" })).status, 429);
	assert.equal((await chat(app.url, QUESTION, { "x-forwarded-for": "203.0.113.3" })).status, 429);
});

test("GET /health and static files are never limited", async (t) => {
	captureConsole(t);
	const app = await startApp(t, { perMinute: 1 });
	await chat(app.url);
	assert.equal((await chat(app.url)).status, 429);
	for (let i = 0; i < 5; i += 1) {
		assert.equal((await fetch(`${app.url}/health`)).status, 200);
		assert.equal((await fetch(`${app.url}/`)).status, 200);
		assert.equal((await fetch(`${app.url}/app.js`)).status, 200);
	}
});

// --- Spend cap ---

test("concurrent requests: only the affordable ones reach Gemini, the rest get the human reply", async (t) => {
	captureConsole(t);
	let openGate = () => {};
	const gate = new Promise<void>((resolve) => {
		openGate = resolve;
	});
	const app = await startApp(t, {
		capUsd: 2,
		behaviour: async () => {
			await gate;
			return { text: GOOD_ANSWER, usageMetadata: HALF_DOLLAR_USAGE };
		},
	});

	const pending = Array.from({ length: 5 }, () => chat(app.url));
	// Three requests finish at once (refused at the cap) while two wait inside Gemini.
	await waitFor(() => app.gemini.calls === 2 && app.chatLines.length === 3);
	const { committedUsd, reservedUsd, capUsd } = app.spendTracker.snapshot();
	assert.ok(committedUsd + reservedUsd <= capUsd);
	openGate();

	const bodies = await Promise.all(pending.map(async (response) => (await response).json() as Promise<{ result: { reply: string } }>));
	assert.equal(app.gemini.calls, 2);
	assert.equal(bodies.filter((body) => body.result.reply === HUMAN_HANDOFF_REPLY).length, 3);
	assert.equal(app.chatLines.filter((line) => line.fallbackReasons?.includes("daily_spend_cap_reached")).length, 3);
	assert.deepEqual(app.spendTracker.snapshot().committedUsd, 1, "two real calls at $0.50");
	assert.equal(app.spendTracker.snapshot().reservedUsd, 0);
});

test("at the cap, greetings and canned replies still work", async (t) => {
	captureConsole(t);
	const app = await startApp(t, { capUsd: 0.5 });
	const capped = await (await chat(app.url)).json() as { result: { reply: string } };
	assert.equal(capped.result.reply, HUMAN_HANDOFF_REPLY);

	const greeting = await (await chat(app.url, "Hello!")).json() as { result: { reply: string } };
	assert.match(greeting.result.reply, /Hello!/);
	const policy = await (await chat(app.url, "Can I bring my baby to class?")).json() as { result: { reply: string } };
	assert.match(policy.result.reply, /childcare-expense rules are separate/);
	assert.equal(app.gemini.calls, 0);
	assert.deepEqual(app.chatLines.map((line) => line.source), ["fallback", "canned", "canned"]);
});

test("a failed Gemini call with a status releases its reservation; without one it is kept", async (t) => {
	captureConsole(t);
	const failing = await startApp(t, {
		behaviour: async () => {
			throw Object.assign(new Error("server error"), { status: 500 });
		},
	});
	const body = await (await chat(failing.url)).json() as { result: { reply: string } };
	assert.equal(body.result.reply, HUMAN_HANDOFF_REPLY, "a friendly reply, not an error");
	assert.equal(failing.spendTracker.snapshot().committedUsd, 0);
	assert.deepEqual(failing.chatLines[0]?.fallbackReasons, ["model_request_failed"]);

	const dropped = await startApp(t, {
		behaviour: async () => {
			throw new TypeError("fetch failed");
		},
	});
	await chat(dropped.url);
	assert.equal(dropped.spendTracker.snapshot().committedUsd, 1, "the $1 reservation is kept as spent");
});

test("a Gemini 429 gives a friendly message, no countdown, and releases the reservation", async (t) => {
	const consoleText = captureConsole(t);
	const app = await startApp(t, {
		behaviour: async () => {
			throw Object.assign(new Error("Quota exceeded for Google AI Studio"), { status: 429 });
		},
	});
	const response = await chat(app.url);
	assert.equal(response.status, 429);
	assert.deepEqual(await response.json(), { error: GEMINI_BUSY_MESSAGE });
	assert.equal(response.headers.get("retry-after"), null);
	assert.equal(app.spendTracker.snapshot().committedUsd, 0);
	assert.equal(app.chatLines[0]?.error, "gemini_rate_limited");
	assert.match(consoleText(), /concierge:rate-limited/, "the provider detail is logged on the server");
});

test("missing usage metadata is charged the reserved amount", async (t) => {
	captureConsole(t);
	const app = await startApp(t, { behaviour: async () => ({ text: GOOD_ANSWER }) });
	await chat(app.url);
	assert.equal(app.spendTracker.snapshot().committedUsd, 1);
	assert.equal(app.chatLines[0]?.costUsd, 1);
});

test("malformed JSON from Gemini is charged and its fallback reason logged", async (t) => {
	captureConsole(t);
	const app = await startApp(t, { behaviour: answering("{not json") });
	const body = await (await chat(app.url)).json() as { result: { reply: string } };
	assert.equal(body.result.reply, HUMAN_HANDOFF_REPLY);
	assert.equal(app.spendTracker.snapshot().committedUsd, 0.5);
	assert.deepEqual(app.chatLines[0]?.fallbackReasons, ["malformed_model_json"]);
	assert.equal(app.chatLines[0]?.costUsd, 0.5);
});

test("a restarted handler keeps the day's total from the state file and refuses at the cap", async (t) => {
	captureConsole(t);
	const dir = mkdtempSync(join(tmpdir(), "chat-limits-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "spend.json");

	const before = await startApp(t, { capUsd: 1.5, store: new FileSpendStore(file) });
	await chat(before.url);
	await chat(before.url);
	assert.equal(JSON.parse(readFileSync(file, "utf8")).committedUsd, 1);

	const after = await startApp(t, { capUsd: 1.5, store: new FileSpendStore(file) });
	const body = await (await chat(after.url)).json() as { result: { reply: string } };
	assert.equal(body.result.reply, HUMAN_HANDOFF_REPLY);
	assert.equal(after.gemini.calls, 0, "$1 spent + a $1 reservation would pass the $1.50 cap");
	assert.deepEqual(after.chatLines[0]?.fallbackReasons, ["daily_spend_cap_reached"]);
});

// --- Responses and logs ---

test("the response keeps today's shape: no internal meta", async (t) => {
	captureConsole(t);
	const app = await startApp(t);
	const body = await (await chat(app.url)).json() as Record<string, unknown>;
	assert.deepEqual(body, {
		safeUserMessage: QUESTION,
		piiRedacted: false,
		result: { reply: "You can apply through the CYF website.", confidence: 0.95, topic: "cyf-training", handoff: false },
	});
	assert.ok(!JSON.stringify(body).includes("meta"));
});

test("a model reply with personal data is replaced, and the log says why", async (t) => {
	captureConsole(t);
	const leaky = JSON.stringify({ reply: "Email jane.doe@example.com for help.", confidence: 0.95, topic: "cyf-training", handoff: false });
	const app = await startApp(t, { behaviour: answering(leaky) });
	const body = await (await chat(app.url)).json() as { piiRedacted: boolean; result: Record<string, unknown> };

	assert.equal(body.result["reply"], HUMAN_HANDOFF_REPLY);
	assert.equal(body.piiRedacted, true);
	assert.equal(body.result["meta"], undefined);
	assert.equal(app.chatLines[0]?.source, "fallback");
	assert.deepEqual(app.chatLines[0]?.fallbackReasons, ["model_reply_contained_sensitive_data"]);
	assert.equal(app.chatLines[0]?.costUsd, 0.5, "the call's cost is kept");
});

test("each chat request logs one [chat] line that tells model answers, fallbacks and the cap apart", async (t) => {
	captureConsole(t);
	const lowConfidence = JSON.stringify({ reply: "Maybe.", confidence: 0.2, topic: "cyf-training", handoff: false });
	const answers = [GOOD_ANSWER, lowConfidence];
	const app = await startApp(t, { capUsd: 2, behaviour: async () => ({ text: answers.shift() ?? GOOD_ANSWER, usageMetadata: HALF_DOLLAR_USAGE }) });

	await chat(app.url);
	await chat(app.url);
	await chat(app.url);
	await chat(app.url);
	await chat(app.url);

	assert.equal(app.chatLines.length, 5);
	const [model, low] = app.chatLines;
	assert.deepEqual({ ...model, requestId: "", latencyMs: 0 }, {
		requestId: "",
		status: 200,
		source: "model",
		fallbackReasons: [],
		costUsd: 0.5,
		spentTodayUsd: 0.5,
		capUsd: 2,
		latencyMs: 0,
	});
	assert.equal(low?.source, "fallback");
	assert.deepEqual(low?.fallbackReasons, ["confidence_below_threshold"]);
	const capped = app.chatLines.find((line) => line.fallbackReasons?.includes("daily_spend_cap_reached"));
	assert.equal(capped?.source, "fallback");
	assert.equal(capped?.costUsd, 0);
	assert.match(model?.requestId ?? "", /^[0-9a-f-]{36}$/);
	assert.equal(new Set(app.chatLines.map((line) => line.requestId)).size, 5);
});

test("the default [chat] logger writes to the console", async (t) => {
	const consoleText = captureConsole(t);
	const handler = createRequestHandler({
		service: undefined,
		rateLimiter: new RateLimiter({ perMinute: 5, perDay: 5 }),
		trustedProxyHops: 0,
		approvedFaqEmails: [],
		publicRoot: join(root, "public"),
	});
	const server = createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	await chat(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
	assert.match(consoleText(), /\[chat\]/);
	assert.match(consoleText(), /gemini_service_unavailable/);
});

test("no IP address, client key or message text appears in any log line", async (t) => {
	const consoleText = captureConsole(t);
	const app = await startApp(t, { perMinute: 2, trustedProxyHops: 1 });
	const headers = { "x-forwarded-for": "198.51.100.23, 203.0.113.77" };
	await chat(app.url, QUESTION, headers);
	await chat(app.url, "Hello!", headers);
	await chat(app.url, QUESTION, headers); // rate-limited
	await chat(app.url, QUESTION, { "x-forwarded-for": "garbage" }); // falls back to the socket address

	const everything = consoleText() + JSON.stringify(app.chatLines);
	for (const secret of [
		"198.51.100.23",
		"203.0.113.77",
		"127.0.0.1",
		toClientKey("203.0.113.77"),
		toClientKey("127.0.0.1"),
		QUESTION,
		"Hello!",
	]) {
		assert.ok(!everything.includes(secret), `${secret} must not be logged`);
	}
});
