// Focused checks for safe routing and fallbacks.
import assert from "node:assert/strict";
import test from "node:test";
import {
	CONFIDENCE_THRESHOLD,
	HUMAN_HANDOFF_REPLY,
	getAssessmentFallbackReasons,
	logFallback,
	routeAssessment,
	safeFallback,
} from "../utils/stateMachine.js";

test("routes low-confidence, out-of-scope, and explicit handoff assessments to staff", () => {
	const lowConfidence = routeAssessment({
		reply: "Possibly.",
		confidence: CONFIDENCE_THRESHOLD - 0.01,
		topic: "cyf-training",
		handoff: false,
	});
	const outOfScope = routeAssessment({
		reply: "I can help with that.",
		confidence: 0.99,
		topic: "outside-scope",
		handoff: false,
	});

	assert.equal(lowConfidence.handoff, true);
	assert.equal(outOfScope.handoff, true);
	assert.equal(lowConfidence.reply, HUMAN_HANDOFF_REPLY);
	assert.equal(safeFallback().handoff, true);
});

test("requires the configured confidence threshold and rejects invalid confidence", () => {
	const belowThreshold = routeAssessment({
		reply: "The FAQ might say this.",
		confidence: CONFIDENCE_THRESHOLD - 0.01,
		topic: "cyf-training",
		handoff: false,
	});
	const atThreshold = routeAssessment({
		reply: "This is directly supported by the FAQ.",
		confidence: CONFIDENCE_THRESHOLD,
		topic: "cyf-training",
		handoff: false,
	});
	const invalidConfidence = routeAssessment({
		reply: "This is directly supported by the FAQ.",
		confidence: Number.NaN,
		topic: "cyf-training",
		handoff: false,
	});

	assert.equal(CONFIDENCE_THRESHOLD, 0.78);
	assert.equal(belowThreshold.handoff, true);
	assert.equal(atThreshold.handoff, false);
	assert.equal(invalidConfidence.handoff, true);
});

test("reports every model-assessment condition that causes a fallback", () => {
	assert.deepEqual(getAssessmentFallbackReasons({
		reply: "I am not sure.",
		confidence: CONFIDENCE_THRESHOLD - 0.01,
		topic: "outside-scope",
		handoff: true,
	}), [
		"model_requested_handoff",
		"topic_outside_scope",
		"confidence_below_threshold",
	]);
	assert.deepEqual(getAssessmentFallbackReasons({
		reply: "Invalid confidence.",
		confidence: Number.NaN,
		topic: "cyf-training",
		handoff: false,
	}), ["invalid_confidence"]);
});

test("writes fallback diagnostics as structured console data", () => {
	const originalWarn = console.warn;
	const logged: unknown[][] = [];
	console.warn = (...args: unknown[]) => logged.push(args);
	try {
		logFallback("model_request_failed", { status: 503, errorType: "ProviderError" });
	} finally {
		console.warn = originalWarn;
	}

	assert.deepEqual(logged, [[
		"[concierge:fallback]",
		{
			reasons: ["model_request_failed"],
			status: 503,
			errorType: "ProviderError",
		},
	]]);
});
