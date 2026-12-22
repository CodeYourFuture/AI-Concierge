import assert from "node:assert/strict";
import test from "node:test";
import { RateLimiter, type RateLimiterOptions } from "../security/rateLimiter.js";

/** A limiter whose clock reads `clock.ms`, which the test moves forward or back. */
function withClock(options: Omit<RateLimiterOptions, "now">) {
	const clock = { ms: 0 };
	return [new RateLimiter({ ...options, now: () => clock.ms }), clock] as const;
}

test("allows a burst, then blocks with the seconds until the next token", () => {
	const [limiter] = withClock({ perMinute: 3, perDay: 100 });
	for (let index = 0; index < 3; index += 1) assert.deepEqual(limiter.check("a"), { allowed: true });
	assert.deepEqual(limiter.check("a"), { allowed: false, limit: "minute", retryAfterSeconds: 20 });
});

test("a blocked request uses up nothing", () => {
	const [limiter, clock] = withClock({ perMinute: 1, perDay: 100 });
	limiter.check("a");
	for (let index = 0; index < 5; index += 1) limiter.check("a");
	clock.ms = 30_000;
	assert.deepEqual(limiter.check("a"), { allowed: false, limit: "minute", retryAfterSeconds: 30 });
	clock.ms = 60_000;
	assert.deepEqual(limiter.check("a"), { allowed: true });
});

test("the minute limit refills one token at a time", () => {
	const [limiter, clock] = withClock({ perMinute: 2, perDay: 100 });
	limiter.check("a");
	limiter.check("a");
	clock.ms = 29_999;
	assert.equal(limiter.check("a").allowed, false);
	clock.ms = 30_000;
	assert.deepEqual(limiter.check("a"), { allowed: true });
	assert.equal(limiter.check("a").allowed, false);
});

test("the daily limit blocks once used up, and refills over the day", () => {
	const [limiter, clock] = withClock({ perMinute: 100, perDay: 2 });
	limiter.check("a");
	limiter.check("a");
	assert.deepEqual(limiter.check("a"), { allowed: false, limit: "day", retryAfterSeconds: 43_200 });
	clock.ms = 43_200_000;
	assert.deepEqual(limiter.check("a"), { allowed: true });
	assert.equal(limiter.check("a").allowed, false);
});

test("when both limits are used up, reports the longer wait", () => {
	const [dayLonger] = withClock({ perMinute: 1, perDay: 1 });
	dayLonger.check("a");
	assert.deepEqual(dayLonger.check("a"), { allowed: false, limit: "day", retryAfterSeconds: 86_400 });

	// Here the day bucket is a second from its next token, so the minute's wait is the longer one.
	const [minuteLonger, clock] = withClock({ perMinute: 1, perDay: 2 });
	minuteLonger.check("a");
	clock.ms = 43_199_000;
	minuteLonger.check("a");
	assert.deepEqual(minuteLonger.check("a"), { allowed: false, limit: "minute", retryAfterSeconds: 60 });
});

test("each client has its own limits", () => {
	const [limiter] = withClock({ perMinute: 1, perDay: 100 });
	limiter.check("a");
	assert.equal(limiter.check("a").allowed, false);
	assert.deepEqual(limiter.check("b"), { allowed: true });
});

test("a clock that goes backwards never refills a bucket", () => {
	const [limiter, clock] = withClock({ perMinute: 1, perDay: 100 });
	clock.ms = 60_000;
	limiter.check("a");
	clock.ms = 0;
	assert.equal(limiter.check("a").allowed, false);
	clock.ms = 60_000;
	assert.equal(limiter.check("a").allowed, false, "the time spent going back is not counted as refill time");
	clock.ms = 120_000;
	assert.deepEqual(limiter.check("a"), { allowed: true });
});

test("sweep drops only clients whose limits have both fully refilled", () => {
	const [limiter, clock] = withClock({ perMinute: 10, perDay: 10 });
	limiter.check("a");
	clock.ms = 1_000;
	limiter.check("b");
	clock.ms = 8_640_000; // a's day token is back; b's is a second away
	limiter.sweep();
	assert.equal(limiter.size, 1);
	clock.ms = 8_641_000;
	limiter.sweep();
	assert.equal(limiter.size, 0);
});

test("keeps at most maxKeys clients, dropping the least recently seen", () => {
	const [limiter] = withClock({ perMinute: 1, perDay: 100, maxKeys: 2 });
	limiter.check("a");
	limiter.check("b");
	limiter.check("a"); // blocked, but now seen more recently than b
	limiter.check("c"); // drops b
	assert.equal(limiter.size, 2);
	assert.equal(limiter.check("a").allowed, false, "a was kept");
	assert.deepEqual(limiter.check("b"), { allowed: true }, "b was dropped, so it starts afresh");
});

test("rejects options that aren't whole numbers of at least 1", () => {
	const cases: RateLimiterOptions[] = [
		{ perMinute: 0, perDay: 100 },
		{ perMinute: 1.5, perDay: 100 },
		{ perMinute: 1, perDay: -1 },
		{ perMinute: 1, perDay: Number.NaN },
		{ perMinute: 1, perDay: 100, maxKeys: 0 },
		{ perMinute: 1, perDay: 100, maxKeys: Number.POSITIVE_INFINITY },
	];
	for (const options of cases) assert.throws(() => new RateLimiter(options), RangeError, JSON.stringify(options));
});
