import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { GenerateContentResponse } from "@google/genai";
import { getConversationalReply, getNoEvidenceReply } from "../services/concierge.matchers.js";
import { ConciergeService, unavailableReply, type GeminiClient } from "../services/concierge.js";
import { MemorySpendStore, SpendTracker, type TokenUsage } from "../services/spendTracker.js";
import { HUMAN_HANDOFF_REPLY, routeAssessment, safeFallback } from "../utils/stateMachine.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const [traineeFaq, volunteerFaq] = await Promise.all([
	readFile(join(root, "Trainee FAQ.md"), "utf8"),
	readFile(join(root, "Volunteer FAQ.md"), "utf8"),
]);

/** A question that finds FAQ evidence and is not answered by any fixed reply. */
const QUESTION = "How do I apply to become a trainee?";
const GOOD_ANSWER = JSON.stringify({
	reply: "You can apply through the CYF website.",
	confidence: 0.95,
	topic: "cyf-training",
	handoff: false,
});
const USAGE: TokenUsage = { promptTokenCount: 3_000, candidatesTokenCount: 200, thoughtsTokenCount: 800 };

type FakeBehaviour = () => Promise<{ text?: string; usageMetadata?: TokenUsage }>;

/** A Gemini client that never calls Google and counts its calls. */
function fakeGemini(behaviour: FakeBehaviour) {
	const client = {
		calls: 0,
		models: {
			generateContent: async () => {
				client.calls += 1;
				return (await behaviour()) as unknown as GenerateContentResponse;
			},
		},
	};
	return client satisfies GeminiClient;
}

function answering(text: string, usageMetadata: TokenUsage | undefined = USAGE): FakeBehaviour {
	return async () => (usageMetadata === undefined ? { text } : { text, usageMetadata });
}

function failingWith(error: Error & { status?: number }): FakeBehaviour {
	return async () => {
		throw error;
	};
}

/** $1 per million tokens each way, so the costs below are easy to check. */
function makeTracker(capUsd = 5) {
	return new SpendTracker({
		capUsd,
		prices: { inputUsdPerMTok: 1, outputUsdPerMTok: 1 },
		store: new MemorySpendStore(),
		// The default logger writes to console, which quietly() captures.
	});
}

/** Pass `null` for a service with no spend tracker. */
function makeService(behaviour: FakeBehaviour, trackerOrNull: SpendTracker | null = makeTracker()) {
	const gemini = fakeGemini(behaviour);
	const tracker = trackerOrNull ?? undefined;
	const service = new ConciergeService(gemini, traineeFaq, volunteerFaq, "fake-model", undefined, tracker);
	return { gemini, service, tracker };
}

/** Runs `work` with console output captured, so expected fallback logs don't clutter the test output. */
async function quietly<T>(work: () => Promise<T>): Promise<{ value: T; logs: string }> {
	const originals = { log: console.log, warn: console.warn, error: console.error };
	const lines: unknown[] = [];
	console.log = (...args: unknown[]) => lines.push(args);
	console.warn = (...args: unknown[]) => lines.push(args);
	console.error = (...args: unknown[]) => lines.push(args);
	try {
		return { value: await work(), logs: JSON.stringify(lines) };
	} finally {
		Object.assign(console, originals);
	}
}

function assertNothingReserved(tracker: SpendTracker | undefined): void {
	assert.equal(tracker?.snapshot().reservedUsd, 0, "every reservation was settled or released");
}

// --- Metadata on every kind of reply ---

test("a model answer is marked as model, with its cost and tokens", async () => {
	const { service, tracker } = makeService(answering(GOOD_ANSWER));
	const { value: outcome } = await quietly(() => service.reply([], QUESTION));

	assert.equal(outcome.reply, "You can apply through the CYF website.");
	assert.equal(outcome.handoff, false);
	assert.deepEqual(outcome.meta, {
		source: "model",
		fallbackReasons: [],
		costUsd: 0.004,
		tokens: { input: 3_000, output: 1_000 },
	});
	assert.equal(tracker?.snapshot().committedUsd, 0.004);
	assertNothingReserved(tracker);
});

test("a low-confidence answer is a fallback with the existing reason names, and is still charged", async () => {
	const lowConfidence = JSON.stringify({ reply: "Maybe.", confidence: 0.2, topic: "outside-scope", handoff: true });
	const { service, tracker } = makeService(answering(lowConfidence));
	const { value: outcome } = await quietly(() => service.reply([], QUESTION));

	assert.equal(outcome.reply, HUMAN_HANDOFF_REPLY);
	assert.equal(outcome.meta.source, "fallback");
	assert.deepEqual(outcome.meta.fallbackReasons, ["model_requested_handoff", "topic_outside_scope", "confidence_below_threshold"]);
	assert.equal(outcome.meta.costUsd, 0.004);
	assertNothingReserved(tracker);
});

test("canned replies are marked as canned and never call Gemini or spend", async () => {
	const { gemini, service, tracker } = makeService(answering(GOOD_ANSWER));
	const { value: policy } = await quietly(() => service.reply([], "Can I bring my baby to class?"));
	assert.equal(policy.meta.source, "canned");
	assert.deepEqual(policy.meta.fallbackReasons, []);

	assert.equal(getConversationalReply("Hello!")?.meta.source, "canned");
	assert.equal(getNoEvidenceReply("what about that?", [{ role: "user", content: "hi" }])?.meta.source, "canned");

	assert.equal(gemini.calls, 0);
	assert.equal(tracker?.snapshot().committedUsd, 0);
});

test("the state machine and unavailableReply fill in fallback metadata", async () => {
	assert.deepEqual(safeFallback(["daily_spend_cap_reached"]).meta, { source: "fallback", fallbackReasons: ["daily_spend_cap_reached"] });
	assert.deepEqual(safeFallback().meta, { source: "fallback", fallbackReasons: [] });
	const { value: unavailable } = await quietly(async () => unavailableReply("gemini_service_unavailable"));
	assert.deepEqual(unavailable.meta.fallbackReasons, ["gemini_service_unavailable"]);
	assert.equal(routeAssessment({ reply: "Yes.", confidence: 0.9, topic: "cyf-training", handoff: false }).meta.source, "model");
});

// --- The spend cap ---

test("at the cap, Gemini is not called and the human-support reply is returned", async () => {
	const { gemini, service, tracker } = makeService(answering(GOOD_ANSWER), makeTracker(0.000001));
	const { value: outcome, logs } = await quietly(() => service.reply([], QUESTION));

	assert.equal(gemini.calls, 0);
	assert.equal(outcome.reply, HUMAN_HANDOFF_REPLY);
	assert.equal(outcome.handoff, true);
	assert.deepEqual(outcome.meta, { source: "fallback", fallbackReasons: ["daily_spend_cap_reached"] });
	assert.match(logs, /daily_spend_cap_reached/);
	assert.equal(tracker?.snapshot().committedUsd, 0);

	// Greetings still work at the cap: they are answered before the service is asked.
	assert.equal(getConversationalReply("hi")?.meta.source, "canned");
});

test("the reservation is made before Gemini is called", async () => {
	const tracker = makeTracker();
	let reservedDuringCall = 0;
	const { service } = makeService(async () => {
		reservedDuringCall = tracker.snapshot().reservedUsd;
		return { text: GOOD_ANSWER, usageMetadata: USAGE };
	}, tracker);
	await quietly(() => service.reply([], QUESTION));

	assert.ok(reservedDuringCall > 0.0014, `reserved ${reservedDuringCall} during the call`);
	assertNothingReserved(tracker);
});

test("malformed JSON from Gemini is still charged", async () => {
	const { service, tracker } = makeService(answering("{not json"));
	const { value: outcome } = await quietly(() => service.reply([], QUESTION));

	assert.deepEqual(outcome.meta.fallbackReasons, ["malformed_model_json"]);
	assert.equal(outcome.meta.costUsd, 0.004);
	assert.equal(tracker?.snapshot().committedUsd, 0.004);
	assertNothingReserved(tracker);
});

test("a schema-invalid reply from Gemini is still charged", async () => {
	const { service, tracker } = makeService(answering(JSON.stringify({ reply: "", confidence: 2 })));
	const { value: outcome } = await quietly(() => service.reply([], QUESTION));

	assert.deepEqual(outcome.meta.fallbackReasons, ["model_output_schema_invalid"]);
	assert.equal(tracker?.snapshot().committedUsd, 0.004);
	assertNothingReserved(tracker);
});

test("missing usage metadata keeps the reserved amount as the cost", async () => {
	const tracker = makeTracker();
	let reserved = 0;
	const { service } = makeService(async () => {
		reserved = tracker.snapshot().reservedUsd;
		return { text: GOOD_ANSWER };
	}, tracker);
	const { value: outcome, logs } = await quietly(() => service.reply([], QUESTION));

	assert.equal(outcome.meta.source, "model");
	assert.equal(outcome.meta.costUsd, reserved);
	assert.equal(outcome.meta.tokens, undefined);
	assert.equal(tracker.snapshot().committedUsd, reserved);
	assert.match(logs, /usage_missing/);
	assertNothingReserved(tracker);
});

test("a failed call with an HTTP status releases its reservation", async () => {
	const { service, tracker } = makeService(failingWith(Object.assign(new Error("server error"), { status: 500 })));
	const { value: outcome } = await quietly(() => service.reply([], QUESTION));

	assert.deepEqual(outcome.meta, { source: "fallback", fallbackReasons: ["model_request_failed"] });
	assert.equal(tracker?.snapshot().committedUsd, 0);
	assertNothingReserved(tracker);
});

test("a failed call without a status keeps its reservation as spent", async () => {
	const { service, tracker } = makeService(failingWith(new TypeError("fetch failed")));
	const { value: outcome, logs } = await quietly(() => service.reply([], QUESTION));

	assert.deepEqual(outcome.meta.fallbackReasons, ["model_request_failed"]);
	assert.ok((tracker?.snapshot().committedUsd ?? 0) > 0.0014, "the reserved amount was kept");
	assert.match(logs, /request_outcome_unknown/);
	assertNothingReserved(tracker);
});

test("a Gemini 429 releases its reservation and is passed on to the server", async () => {
	const rateLimited = Object.assign(new Error("quota"), { status: 429 });
	const { service, tracker } = makeService(failingWith(rateLimited));
	await quietly(async () => {
		await assert.rejects(service.reply([], QUESTION), (error) => error === rateLimited);
	});
	assert.equal(tracker?.snapshot().committedUsd, 0);
	assertNothingReserved(tracker);
});

test("the service still works without a spend tracker", async () => {
	const { gemini, service } = makeService(answering(GOOD_ANSWER), null);
	const { value: outcome } = await quietly(() => service.reply([], QUESTION));
	assert.equal(gemini.calls, 1);
	assert.equal(outcome.meta.source, "model");
	assert.equal(outcome.meta.costUsd, undefined);
});
