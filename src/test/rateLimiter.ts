import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../config.js";
import { DEFAULT_MAX_KEYS, RateLimiter, type RateLimiterOptions } from "../security/rateLimiter.js";

const DAY_MS = 86_400_000;
/** 2026-12-14T10:00:00Z: a fixed, mid-day starting point. */
const START = Date.UTC(2026, 11, 14, 10, 0, 0);

/** A clock tests can move forward by hand. */
function fakeClock(start = START) {
	let now = start;
	return {
		now: () => now,
		advance(ms: number) {
			now += ms;
		},
		set(ms: number) {
			now = ms;
		},
	};
}

function makeLimiter(options: Partial<RateLimiterOptions> = {}) {
	const clock = fakeClock();
	const limiter = new RateLimiter({ perMinute: 3, perDay: 10, now: clock.now, ...options });
	return { clock, limiter };
}

/** Sends `count` requests for `key` and returns how many were allowed. */
function sendMany(limiter: RateLimiter, key: string, count: number): number {
	let allowed = 0;
	for (let i = 0; i < count; i += 1) {
		if (limiter.check(key).allowed) allowed += 1;
	}
	return allowed;
}

test("builds from the Stage 1 config defaults", () => {
	const config = loadConfig({});
	const clock = fakeClock();
	const limiter = new RateLimiter({
		perMinute: config.RATE_LIMIT_PER_MIN,
		perDay: config.RATE_LIMIT_PER_DAY,
		now: clock.now,
	});
	assert.equal(sendMany(limiter, "client", 20), 20);
	assert.equal(limiter.check("client").allowed, false);
	assert.equal(DEFAULT_MAX_KEYS, 50_000);
});

test("allows a burst up to the per-minute limit", () => {
	const { limiter } = makeLimiter();
	for (let i = 0; i < 3; i += 1) {
		assert.deepEqual(limiter.check("client"), { allowed: true });
	}
});

test("blocks the next request after the per-minute limit, with a retry time", () => {
	const { limiter } = makeLimiter({ perMinute: 3 });
	sendMany(limiter, "client", 3);
	// 3 per minute means one token every 20 seconds.
	assert.deepEqual(limiter.check("client"), { allowed: false, limit: "minute", retryAfterSeconds: 20 });
});

test("a blocked request uses up nothing", () => {
	const { clock, limiter } = makeLimiter({ perMinute: 3 });
	sendMany(limiter, "client", 3);
	for (let i = 0; i < 5; i += 1) limiter.check("client");
	clock.advance(20_000);
	assert.equal(limiter.check("client").allowed, true);
});

test("refills the minute bucket gradually over time", () => {
	const { clock, limiter } = makeLimiter({ perMinute: 3, perDay: 100 });
	sendMany(limiter, "client", 3);

	clock.advance(10_000);
	const halfway = limiter.check("client");
	assert.equal(halfway.allowed, false);
	assert.equal(halfway.allowed === false && halfway.retryAfterSeconds, 10);

	clock.advance(10_000);
	assert.equal(limiter.check("client").allowed, true, "one token after 20s");
	assert.equal(limiter.check("client").allowed, false, "only one token after 20s");

	clock.advance(60_000);
	assert.equal(sendMany(limiter, "client", 5), 3, "a full minute refills the whole bucket, never more");
});

test("enforces the daily limit, with a retry time until the next daily token", () => {
	const { limiter } = makeLimiter({ perMinute: 10, perDay: 5 });
	assert.equal(sendMany(limiter, "client", 10), 5);
	// 5 per day means one token every 4.8 hours (17,280 seconds).
	assert.deepEqual(limiter.check("client"), { allowed: false, limit: "day", retryAfterSeconds: 17_280 });
});

test("refills the daily bucket gradually over 24 hours", () => {
	const { clock, limiter } = makeLimiter({ perMinute: 10, perDay: 5 });
	sendMany(limiter, "client", 5);

	clock.advance(DAY_MS / 5 - 1_000);
	assert.equal(limiter.check("client").allowed, false, "just short of one daily token");
	clock.advance(1_000);
	assert.equal(sendMany(limiter, "client", 3), 1, "exactly one daily token after 4.8 hours");

	clock.advance(DAY_MS);
	assert.equal(sendMany(limiter, "client", 10), 5, "a full day refills the whole bucket, never more");
});

test("reports the daily limit when both limits are reached", () => {
	const { limiter } = makeLimiter({ perMinute: 3, perDay: 3 });
	sendMany(limiter, "client", 3);
	const result = limiter.check("client");
	assert.equal(result.allowed === false && result.limit, "day");
});

test("keeps clients independent", () => {
	const { limiter } = makeLimiter({ perMinute: 3 });
	sendMany(limiter, "alice", 3);
	assert.equal(limiter.check("alice").allowed, false);
	assert.equal(sendMany(limiter, "bob", 3), 3);
	assert.equal(limiter.check("bob").allowed, false);
});

test("a clock that steps backwards does not refill the bucket", () => {
	const { clock, limiter } = makeLimiter({ perMinute: 3 });
	sendMany(limiter, "client", 3);
	clock.advance(-30_000);
	assert.equal(limiter.check("client").allowed, false);
});

test("sweep removes idle entries once both buckets have refilled", () => {
	const { clock, limiter } = makeLimiter({ perMinute: 3, perDay: 10 });
	limiter.check("idle");
	clock.advance(DAY_MS / 10); // long enough to earn back the one daily token
	limiter.check("active");

	assert.equal(limiter.size, 2);
	assert.equal(limiter.sweep(), 1);
	assert.equal(limiter.size, 1);
	assert.equal(limiter.sweep(), 0, "the active client's buckets are still refilling");
});

test("sweep keeps entries whose daily bucket is still refilling", () => {
	const { clock, limiter } = makeLimiter({ perMinute: 3, perDay: 4 });
	sendMany(limiter, "client", 3);
	clock.advance(60 * 60_000); // an hour idle: the minute bucket is full again, the daily one is not
	assert.equal(limiter.sweep(), 0);

	// Sweeping did not hand out a fresh daily allowance.
	assert.equal(sendMany(limiter, "client", 3), 1);
});

test("never stores more than maxKeys, dropping the least recently seen", () => {
	const { limiter } = makeLimiter({ perMinute: 1, maxKeys: 3 });
	limiter.check("a");
	limiter.check("b");
	limiter.check("c");
	limiter.check("a"); // a is now the most recently seen; b is the oldest
	limiter.check("d");

	assert.equal(limiter.size, 3);
	assert.equal(limiter.check("a").allowed, false, "a was kept");
	assert.equal(limiter.check("b").allowed, true, "b was dropped, so it starts fresh");
});

test("reset forgets every client", () => {
	const { limiter } = makeLimiter({ perMinute: 1 });
	limiter.check("a");
	limiter.check("b");
	limiter.reset();
	assert.equal(limiter.size, 0);
	assert.equal(limiter.check("a").allowed, true);
});

test("rejects invalid options", () => {
	for (const options of [
		{ perMinute: 0, perDay: 1 },
		{ perMinute: 1, perDay: 1.5 },
		{ perMinute: 1, perDay: 1, maxKeys: 0 },
	]) {
		assert.throws(() => new RateLimiter(options), RangeError);
	}
});

test("when both buckets are empty, the longer wait is reported", () => {
	// 1 a minute (one token per 60s) and 20 a day (one token per 4,320s).
	const { clock, limiter } = makeLimiter({ perMinute: 1, perDay: 20 });
	// One request a minute for 19 minutes leaves 1.25 daily tokens.
	for (let i = 0; i < 19; i += 1) {
		assert.equal(limiter.check("client").allowed, true);
		clock.advance(60_000);
	}
	// Wait until the daily bucket holds 1.995 tokens, then send one more.
	clock.advance(3_218_400 - 60_000);
	assert.equal(limiter.check("client").allowed, true);

	// Now the daily bucket needs about 22s for a token, but the minute bucket needs 60s.
	assert.deepEqual(limiter.check("client"), { allowed: false, limit: "minute", retryAfterSeconds: 60 });
	clock.advance(59_000);
	assert.equal(limiter.check("client").allowed, false, "still blocked just before the reported wait");
	clock.advance(1_000);
	assert.equal(limiter.check("client").allowed, true, "retrying after the reported wait succeeds");
});
