import assert from "node:assert/strict";
import test from "node:test";
import { RATE_LIMIT_MESSAGES, SECURITY_HEADERS } from "../app.js";
import { createTrustedProxies, toClientKey } from "../security/clientKey.js";
import { RateLimiter } from "../security/rateLimiter.js";
import { HUMAN_HANDOFF_REPLY } from "../utils/stateMachine.js";
import { answering, chat, consoleOutput, fakeGemini, fakeLedger, QUESTION, startApp } from "./helpers.js";

const HUMAN_SUPPORT = { reply: HUMAN_HANDOFF_REPLY, confidence: 0, topic: "learning-support", handoff: true };

test("routes /health, the page files, unknown paths and other methods", async (t) => {
	const url = await startApp(t, undefined);
	const health = await fetch(`${url}/health`);
	assert.equal(health.status, 200);
	assert.deepEqual(await health.json(), { status: "ok" });

	const page = await fetch(`${url}/`);
	assert.equal(page.status, 200);
	assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");

	const missing = await fetch(`${url}/secret.txt`);
	assert.equal(missing.status, 404);
	assert.deepEqual(await missing.json(), { error: "Not found" });

	const deleted = await fetch(`${url}/`, { method: "DELETE" });
	assert.equal(deleted.status, 405);
	assert.deepEqual(await deleted.json(), { error: "Method not allowed" });
});

test("pages, API answers and errors all carry the security headers", async (t) => {
	const url = await startApp(t, undefined);
	const responses = [
		await fetch(`${url}/`),
		await fetch(`${url}/app.js`),
		await fetch(`${url}/health`),
		await fetch(`${url}/secret.txt`),
		await chat(url, "hi"),
	];
	for (const response of responses) {
		for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
			assert.equal(response.headers.get(name), value, `${response.url} ${name}`);
		}
	}
	assert.match(SECURITY_HEADERS["content-security-policy"] ?? "", /frame-ancestors 'none'/);
});

test("an unexpected error answers 500, is logged, and the app keeps serving", async (t) => {
	const brokenLimiter = {
		check: () => { throw Object.assign(new TypeError("limiter exploded for jo@example.com"), { code: "E_LIMITER" }); },
	} as unknown as RateLimiter;
	const url = await startApp(t, undefined, { rateLimiter: brokenLimiter });

	const response = await fetch(`${url}/api/chat?email=jo@example.com`, { method: "POST", body: "{}" });
	assert.equal(response.status, 500);
	assert.deepEqual(await response.json(), { error: "Something went wrong. Please try again later." });
	assert.equal(response.headers.get("x-content-type-options"), "nosniff");

	const log = consoleOutput();
	assert.match(log, /\[http\] unexpected_error/);
	assert.match(log, /method: 'POST'/);
	assert.match(log, /path: '\/api\/chat'/);
	assert.match(log, /name: 'TypeError'/);
	assert.match(log, /code: 'E_LIMITER'/);
	assert.doesNotMatch(log, /jo@example\.com/, "neither the error message nor the query string is logged");

	assert.equal((await fetch(`${url}/health`)).status, 200, "the server is still up");
});

test("a question is answered through Gemini, and a greeting without it", async (t) => {
	const gemini = fakeGemini(answering("You can apply through the CYF website."));
	const url = await startApp(t, gemini);
	const response = await chat(url);
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), {
		safeUserMessage: QUESTION,
		piiRedacted: false,
		result: { reply: "You can apply through the CYF website.", confidence: 0.95, topic: "cyf-training", handoff: false },
	});
	assert.equal(gemini.calls, 1);

	assert.equal((await chat(url, "hi")).status, 200);
	assert.equal(gemini.calls, 1, "greetings are answered without Gemini");
});

test("bad requests get 400 with a message", async (t) => {
	const url = await startApp(t, undefined);
	const cases = [
		["{not json", "Please send a valid, small JSON message."],
		[JSON.stringify({ message: "x".repeat(25_000), history: { messages: [] } }), "Please send a valid, small JSON message."],
		[JSON.stringify({ message: QUESTION }), "Please send a message and conversation history."],
	] as const;
	for (const [body, error] of cases) {
		const response = await fetch(`${url}/api/chat`, { method: "POST", body });
		assert.equal(response.status, 400);
		assert.deepEqual(await response.json(), { error });
	}
});

test("Gemini's rate limit gives 429 with a friendly message", async (t) => {
	const url = await startApp(t, fakeGemini(() => {
		throw Object.assign(new Error("quota"), { status: 429 });
	}), { ledger: fakeLedger({ allow: true }) });
	const response = await chat(url);
	assert.equal(response.status, 429);
	assert.deepEqual(await response.json(), { error: "The concierge is busy right now. Please try again in a moment." });
});

test("when the spend ledger refuses, a question gets the human-support reply in the usual shape", async (t) => {
	const gemini = fakeGemini(answering("You can apply through the CYF website."));
	const response = await chat(await startApp(t, gemini, { ledger: fakeLedger({ allow: false }) }));
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { safeUserMessage: QUESTION, piiRedacted: false, result: HUMAN_SUPPORT });
	assert.equal(gemini.calls, 0);
});

test("without Gemini, a question gets the human-support reply", async (t) => {
	const response = await chat(await startApp(t, undefined));
	assert.equal(response.status, 200);
	assert.deepEqual((await response.json()).result, HUMAN_SUPPORT);
});

test("personal data is redacted from the message, and a model reply containing it is replaced", async (t) => {
	const url = await startApp(t, fakeGemini(answering("Email someone@example.com to apply.")));
	const body = await (await chat(url, `${QUESTION} My email is jane@example.com`)).json();
	assert.equal(body.piiRedacted, true);
	assert.ok(!body.safeUserMessage.includes("jane@example.com"));
	assert.deepEqual(body.result, HUMAN_SUPPORT);
});

test("a model reply with a phone number that isn't in the FAQs is replaced with the human-support reply", async (t) => {
	const url = await startApp(t, fakeGemini(answering("Call 07700 900123 to apply.")));
	const body = await (await chat(url)).json();
	assert.deepEqual(body, { safeUserMessage: QUESTION, piiRedacted: true, result: HUMAN_SUPPORT });
});

test("a reply quoting CYF's address from the FAQ is sent, and one with another address is replaced", async (t) => {
	const replies = ["Post it to 234-244 Stockwell Rd, London, SW9 9SP.", "Post it to 12 Baker Street, NW1 6XE."];
	const url = await startApp(t, fakeGemini(() => answering(replies.shift() ?? "")()));

	const published = await (await chat(url)).json();
	assert.equal(published.result.reply, "Post it to 234-244 Stockwell Rd, London, SW9 9SP.");
	assert.equal(published.result.handoff, false);
	assert.deepEqual((await (await chat(url)).json()).result, HUMAN_SUPPORT);
});

test("over the limit, a chat request gets 429 before its body is read; /health and pages are never limited", async (t) => {
	const url = await startApp(t, undefined, { rateLimiter: new RateLimiter({ perMinute: 1, perDay: 100, now: () => 0 }) });
	assert.equal((await chat(url, "hi")).status, 200);

	const blocked = await fetch(`${url}/api/chat`, { method: "POST", body: "{not json" });
	assert.equal(blocked.status, 429, "invalid JSON would get 400 if the body were read");
	assert.equal(blocked.headers.get("retry-after"), "60");
	assert.deepEqual(await blocked.json(), { error: RATE_LIMIT_MESSAGES.minute, retryAfterSeconds: 60 });

	assert.equal((await fetch(`${url}/health`)).status, 200);
	assert.equal((await fetch(`${url}/`)).status, 200);
});

test("behind a trusted proxy, each forwarded client has its own limit, and nothing identifying is logged", async (t) => {
	const url = await startApp(t, fakeGemini(answering("You can apply through the CYF website.")), {
		rateLimiter: new RateLimiter({ perMinute: 1, perDay: 100, now: () => 0 }),
		trustedProxies: createTrustedProxies(["127.0.0.1"]),
	});
	const forwardedFor = (value: string) => chat(url, QUESTION, { "x-forwarded-for": value });
	assert.equal((await forwardedFor("203.0.113.1")).status, 200);
	assert.equal((await forwardedFor("203.0.113.2")).status, 200, "a second client has its own limit");
	assert.equal((await forwardedFor("203.0.113.1")).status, 429);
	assert.equal((await forwardedFor("198.51.100.9, 203.0.113.1")).status, 429, "a spoofed left-hand value doesn't escape");

	const output = consoleOutput();
	assert.notEqual(output, "", "the app's console output was captured");
	const identifying = ["203.0.113.1", "203.0.113.2", "198.51.100.9", toClientKey("203.0.113.1"), toClientKey("203.0.113.2"), QUESTION];
	for (const text of identifying) assert.ok(!output.includes(text), `the console output contains ${text}`);
});
