import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LlmProviderError } from "../llm/errors.js";
import type { LlmUsage } from "../llm/types.js";
import { safeFallback } from "../utils/stateMachine.js";
import { answering, chat, conciergeService, fakeLedger, fakeLlm, QUESTION, startApp, type FakeResult } from "./helpers.js";

// At the test prices, 1,000 input tokens and 150 output tokens (answer and thinking) cost 2,500 micro-dollars.
const USAGE: LlmUsage = { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100, thinkingTokens: 50 };
const ANSWER = answering("You can apply through the CYF website.");

/** The real service with a fake provider and ledger, and its console kept quiet: logged(tag) gives that line's details. */
function setup(t: TestContext, respond: () => FakeResult, allow = true) {
	const consoleMocks = (["log", "warn", "error"] as const).map((method) => t.mock.method(console, method, () => undefined));
	const llm = fakeLlm(respond);
	const ledger = fakeLedger({ allow });
	const logged = (tag: string): unknown => consoleMocks
		.flatMap((mock) => mock.mock.calls)
		.find((call) => call.arguments[0] === tag)?.arguments[1];
	return { llm, ledger, service: conciergeService(llm, ledger), logged };
}

test("when the ledger refuses, the model isn't called and the human-support reply comes back", async (t) => {
	const { llm, ledger, service } = setup(t, ANSWER, false);
	assert.deepEqual(await service.reply([], QUESTION), safeFallback());
	assert.equal(llm.requests.length, 0);
	assert.deepEqual(ledger.calls.map((call) => call.method), ["reserve"]);
});

test("an answer reserves an estimate counting every message, then settles the cost from its usage, logging only amounts", async (t) => {
	const { ledger, service, logged } = setup(t, () => ({ ...ANSWER(), usage: USAGE }));
	assert.equal((await service.reply([], QUESTION)).handoff, false);
	const [reserve, ...closes] = ledger.calls;
	assert.equal(reserve?.method, "reserve");
	assert.ok((reserve?.micros ?? 0) > 0);
	assert.deepEqual(closes, [{ method: "settle", id: "r1", micros: 2500 }]);
	const { latencyMs, ...amounts } = logged("[concierge] Model generation") as Record<string, unknown>;
	assert.equal(typeof latencyMs, "number");
	assert.deepEqual(amounts, {
		provider: "gemini",
		model: "fake-model",
		modelVersion: "fake-model-2026",
		finish: "stop",
		inputTokens: 1000,
		outputTokens: 150,
		costMicros: 2500,
	});
	await service.reply([{ role: "assistant", content: "x".repeat(3000) }], QUESTION);
	assert.equal((ledger.calls[2]?.micros ?? 0) - (reserve?.micros ?? 0), 1000, "3,000 more characters are 1,000 more input tokens");
});

test("malformed JSON from the model is still settled", async (t) => {
	const { ledger, service } = setup(t, () => ({ text: "{not json", usage: USAGE }));
	assert.deepEqual(await service.reply([], QUESTION), safeFallback());
	assert.deepEqual(ledger.calls.slice(1), [{ method: "settle", id: "r1", micros: 2500 }]);
});

test("a truncated reply is settled at its cost, then falls back without parsing", async (t) => {
	const { ledger, service, logged } = setup(t, () => ({ ...ANSWER(), finish: "max_tokens", usage: USAGE }));
	assert.deepEqual(await service.reply([], QUESTION), safeFallback());
	assert.deepEqual(ledger.calls.slice(1), [{ method: "settle", id: "r1", micros: 2500 }]);
	assert.deepEqual(logged("[concierge:fallback]"), { reasons: ["model_output_truncated"] });
});

test("a refused reply is settled at its cost, then falls back", async (t) => {
	const { ledger, service, logged } = setup(t, () => ({ ...ANSWER(), finish: "refused", usage: USAGE }));
	assert.deepEqual(await service.reply([], QUESTION), safeFallback());
	assert.deepEqual(ledger.calls.slice(1), [{ method: "settle", id: "r1", micros: 2500 }]);
	assert.deepEqual(logged("[concierge:fallback]"), { reasons: ["model_refused"] });
});

test("a reply without usage is settled at the reserved amount", async (t) => {
	const { ledger, service, logged } = setup(t, ANSWER);
	await service.reply([], QUESTION);
	const [reserve, ...closes] = ledger.calls;
	assert.deepEqual(closes, [{ method: "settle", id: "r1", micros: reserve?.micros }]);
	assert.deepEqual(logged("[spend] usage_missing"), { reservedMicros: reserve?.micros });
});

test("a cost above the estimate is settled in full and logged", async (t) => {
	const { ledger, service, logged } = setup(t, () => ({
		...ANSWER(),
		usage: { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0, thinkingTokens: 0 },
	}));
	await service.reply([], QUESTION);
	const [reserve, ...closes] = ledger.calls;
	assert.deepEqual(closes, [{ method: "settle", id: "r1", micros: 1_000_000 }]);
	assert.deepEqual(logged("[spend] spend_estimate_exceeded"), { reservedMicros: reserve?.micros, actualMicros: 1_000_000 });
});

test("an error with a status is released, not settled, and a 429 is still rethrown", async (t) => {
	const statuses = [500, 429];
	const { ledger, service } = setup(t, () => {
		throw Object.assign(new Error("rejected"), { status: statuses.shift() });
	});
	assert.deepEqual(await service.reply([], QUESTION), safeFallback());
	await assert.rejects(service.reply([], QUESTION), { status: 429 });
	assert.deepEqual(ledger.calls.map((call) => call.method), ["reserve", "release", "reserve", "release"]);
});

test("an error without a status is settled at the reserved amount", async (t) => {
	const { ledger, service, logged } = setup(t, () => {
		throw new TypeError("fetch failed");
	});
	assert.deepEqual(await service.reply([], QUESTION), safeFallback());
	const [reserve, ...closes] = ledger.calls;
	assert.deepEqual(closes, [{ method: "settle", id: "r1", micros: reserve?.micros }]);
	assert.deepEqual(logged("[spend] request_outcome_unknown"), { reservedMicros: reserve?.micros });
});

test("a timeout is settled at the reserved amount, because the call may have been billed", async (t) => {
	const { ledger, service } = setup(t, () => {
		throw new LlmProviderError({ kind: "timeout", provider: "gemini", status: undefined, message: "timed out" });
	});
	assert.deepEqual(await service.reply([], QUESTION), safeFallback());
	const [reserve, ...closes] = ledger.calls;
	assert.deepEqual(closes, [{ method: "settle", id: "r1", micros: reserve?.micros }]);
});

test("greetings and policy-boundary questions never reserve", async (t) => {
	const llm = fakeLlm(ANSWER);
	const ledger = fakeLedger({ allow: true });
	const url = await startApp(t, llm, { ledger });
	for (const message of ["hi", "Can I bring my baby to class?"]) assert.equal((await chat(url, message)).status, 200);
	assert.deepEqual(ledger.calls, []);
	assert.equal(llm.requests.length, 0);
});
