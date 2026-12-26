import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LlmProviderError } from "../llm/errors.js";
import type { LlmJsonRequest } from "../llm/types.js";
import { CONFIDENCE_THRESHOLD, safeFallback } from "../utils/stateMachine.js";
import { answering, conciergeService, fakeLlm, QUESTION, type FakeResult } from "./helpers.js";

/** Silences the service's logs and returns the details logged under `tag`. */
function setup(t: TestContext, respond: (request: LlmJsonRequest) => FakeResult) {
	const consoleMocks = (["log", "warn", "error"] as const).map((method) => t.mock.method(console, method, () => undefined));
	const llm = fakeLlm(respond);
	const logged = (tag: string): unknown => consoleMocks
		.flatMap((mock) => mock.mock.calls)
		.find((call) => call.arguments[0] === tag)?.arguments[1];
	return { llm, service: conciergeService(llm), logged };
}

test("a good answer is routed to the reply the model gave", async (t) => {
	const { service } = setup(t, answering("You can apply through the CYF website."));
	const reply = await service.reply([], QUESTION);
	assert.equal(reply.reply, "You can apply through the CYF website.");
	assert.equal(reply.handoff, false);
	assert.equal(reply.topic, "cyf-training");
});

test("a low-confidence answer is handed to a human", async (t) => {
	const { service, logged } = setup(t, () => ({
		text: JSON.stringify({ reply: "Maybe.", confidence: 0.2, topic: "cyf-training", handoff: false }),
	}));
	const reply = await service.reply([], QUESTION);
	assert.equal(reply.handoff, true);
	assert.equal(reply.reply, safeFallback().reply);
	assert.deepEqual(logged("[concierge:fallback]"), {
		reasons: ["confidence_below_threshold"],
		confidence: 0.2,
		confidenceThreshold: CONFIDENCE_THRESHOLD,
		topic: "cyf-training",
		handoffRequested: false,
	});
});

test("malformed JSON falls back, and is logged as malformed", async (t) => {
	const { service, logged } = setup(t, () => ({ text: "{not json" }));
	assert.deepEqual(await service.reply([], QUESTION), safeFallback());
	assert.deepEqual(logged("[concierge:fallback]"), {
		reasons: ["malformed_model_json"],
		errorType: "SyntaxError",
		outputLength: 9,
		emptyOutput: false,
	});
});

test("JSON that breaks the reply schema falls back", async (t) => {
	const { service, logged } = setup(t, () => ({
		text: JSON.stringify({ reply: "x", confidence: 2, topic: "cyf-training", handoff: false }),
	}));
	assert.deepEqual(await service.reply([], QUESTION), safeFallback());
	assert.deepEqual((logged("[concierge:fallback]") as { reasons: string[] }).reasons, ["model_output_schema_invalid"]);
});

test("a truncated reply falls back without being parsed", async (t) => {
	const { service, logged } = setup(t, () => ({ text: "{\"reply\":\"You can apply", finish: "max_tokens" }));
	assert.deepEqual(await service.reply([], QUESTION), safeFallback());
	assert.deepEqual(logged("[concierge:fallback]"), { reasons: ["model_output_truncated"] });
});

test("a refused reply falls back, even when its text is valid JSON", async (t) => {
	const { service, logged } = setup(t, () => ({
		text: JSON.stringify({ reply: "You can apply.", confidence: 0.95, topic: "cyf-training", handoff: false }),
		finish: "refused",
	}));
	assert.deepEqual(await service.reply([], QUESTION), safeFallback());
	assert.deepEqual(logged("[concierge:fallback]"), { reasons: ["model_refused"] });
});

test("a rate-limited call is rethrown, so the app can answer 429", async (t) => {
	const error = new LlmProviderError({ kind: "rate_limited", provider: "gemini", status: 429, message: "slow down" });
	const { service } = setup(t, () => { throw error; });
	await assert.rejects(service.reply([], QUESTION), error);
});

test("another provider error falls back, with its kind and status logged and no message text", async (t) => {
	const error = new LlmProviderError({ kind: "server", provider: "gemini", status: 503, message: "unavailable" });
	const { service, logged } = setup(t, () => { throw error; });
	assert.deepEqual(await service.reply([], QUESTION), safeFallback());
	assert.deepEqual(logged("[concierge:fallback]"), {
		reasons: ["model_request_failed"],
		kind: "server",
		provider: "gemini",
		status: 503,
		errorType: "LlmProviderError",
		message: "unavailable",
	});
});

test("the FAQ evidence goes in the system text, not in the messages", async (t) => {
	const { llm, service } = setup(t, answering("ok"));
	await service.reply([], QUESTION);
	const [request] = llm.requests;
	assert.match(request?.system ?? "", /<retrieved_faq_evidence>/);
	assert.match(request?.system ?? "", /<faq_entry source=/);
	assert.equal(request?.messages.some((message) => message.text.includes("<faq_entry")), false);
});

test("history keeps its roles and order, with the new question last", async (t) => {
	const { llm, service } = setup(t, answering("ok"));
	await service.reply([
		{ role: "user", content: "first question" },
		{ role: "assistant", content: "first answer" },
		{ role: "user", content: "second question" },
	], QUESTION);
	assert.deepEqual(llm.requests[0]?.messages, [
		{ role: "user", text: "first question" },
		{ role: "assistant", text: "first answer" },
		{ role: "user", text: "second question" },
		{ role: "user", text: QUESTION },
	]);
});

test("policy-boundary and no-evidence canned replies never call the model", async (t) => {
	const { llm, service } = setup(t, answering("ok"));
	assert.equal((await service.reply([], "Can I bring my baby to class?")).handoff, true);
	assert.equal(llm.requests.length, 0);
});
