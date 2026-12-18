import assert from "node:assert/strict";
import test from "node:test";
import { formatWait, getRetryAfterSeconds } from "../../public/retry.js";

test("reads the wait from our rate limiter's 429 body", () => {
	assert.equal(getRetryAfterSeconds(429, "30", { error: "Slow down", retryAfterSeconds: 30 }), 30);
	assert.equal(getRetryAfterSeconds(429, null, { error: "Slow down", retryAfterSeconds: 288 }), 288);
});

test("falls back to the Retry-After header when the body has no wait", () => {
	assert.equal(getRetryAfterSeconds(429, "12", { error: "Slow down" }), 12);
	assert.equal(getRetryAfterSeconds(429, " 7 ", {}), 7);
});

test("a Gemini 429 (no wait in body or header) starts no countdown", () => {
	assert.equal(getRetryAfterSeconds(429, null, { error: "The concierge is busy right now. Please try again in a moment." }), undefined);
});

test("ignores other statuses and unusable values", () => {
	assert.equal(getRetryAfterSeconds(503, "30", { retryAfterSeconds: 30 }), undefined);
	assert.equal(getRetryAfterSeconds(200, null, {}), undefined);
	assert.equal(getRetryAfterSeconds(429, "Wed, 21 Oct 2026 07:28:00 GMT", {}), undefined);
	assert.equal(getRetryAfterSeconds(429, "0", { retryAfterSeconds: 0 }), undefined);
	assert.equal(getRetryAfterSeconds(429, "-5", { retryAfterSeconds: -5 }), undefined);
	assert.equal(getRetryAfterSeconds(429, null, { retryAfterSeconds: "30" }), undefined);
	assert.equal(getRetryAfterSeconds(429, null, null), undefined);
});

test("formats waits for the countdown", () => {
	assert.equal(formatWait(5), "5s");
	assert.equal(formatWait(4.2), "5s", "rounds up so it never shows 0 early");
	assert.equal(formatWait(60), "1m");
	assert.equal(formatWait(288), "4m 48s");
	assert.equal(formatWait(3600), "1h");
	assert.equal(formatWait(17_280), "4h 48m");
	assert.equal(formatWait(-1), "0s");
});
