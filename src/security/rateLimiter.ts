// Per-client limits on POST /api/chat: a token bucket that refills over a minute and one that refills
// over a day. A request needs a token from each. Clients are kept in memory only, by key (see clientKey.ts).

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export interface RateLimiterOptions {
	/** Requests per client per minute (the minute bucket's size). */
	readonly perMinute: number;
	/** Requests per client per day (the day bucket's size). */
	readonly perDay: number;
	/** Most clients kept at once. When full, the least recently seen is dropped. Default 50,000. */
	readonly maxKeys?: number;
	/** The clock, in milliseconds. Tests pass their own. */
	readonly now?: () => number;
}

export type RateLimitResult =
	| { readonly allowed: true }
	| {
		readonly allowed: false;
		readonly limit: "minute" | "day";
		/** Whole seconds, at least 1, until the request would be allowed. */
		readonly retryAfterSeconds: number;
	};

interface Buckets {
	/** Tokens left in each bucket, fractional while refilling. */
	minute: number;
	day: number;
	/** When the tokens were last brought up to date. */
	updatedAt: number;
}

export class RateLimiter {
	private readonly perMinute: number;
	private readonly perDay: number;
	private readonly maxKeys: number;
	private readonly now: () => number;
	/** Ordered from least to most recently seen. */
	private readonly clients = new Map<string, Buckets>();

	public constructor({ perMinute, perDay, maxKeys = 50_000, now = Date.now }: RateLimiterOptions) {
		for (const [name, value] of Object.entries({ perMinute, perDay, maxKeys })) {
			if (!Number.isSafeInteger(value) || value < 1) {
				throw new RangeError(`RateLimiter ${name} must be a whole number of at least 1, not ${value}`);
			}
		}
		this.perMinute = perMinute;
		this.perDay = perDay;
		this.maxKeys = maxKeys;
		this.now = now;
	}

	/** Takes a token from each bucket if both have one. A blocked request takes nothing. */
	public check(key: string): RateLimitResult {
		const now = this.now();
		const buckets = this.clients.get(key) ?? { minute: this.perMinute, day: this.perDay, updatedAt: now };
		this.refill(buckets, now);

		// Re-insert, so the first key is always the least recently seen.
		this.clients.delete(key);
		this.clients.set(key, buckets);
		const oldest = this.clients.keys().next().value;
		if (this.clients.size > this.maxKeys && oldest !== undefined) this.clients.delete(oldest);

		const minuteWait = buckets.minute < 1 ? secondsUntilToken(buckets.minute, MINUTE_MS / this.perMinute) : 0;
		const dayWait = buckets.day < 1 ? secondsUntilToken(buckets.day, DAY_MS / this.perDay) : 0;
		if (minuteWait === 0 && dayWait === 0) {
			buckets.minute -= 1;
			buckets.day -= 1;
			return { allowed: true };
		}
		// When both are empty, report the longer wait, so retrying after it succeeds.
		return dayWait >= minuteWait
			? { allowed: false, limit: "day", retryAfterSeconds: dayWait }
			: { allowed: false, limit: "minute", retryAfterSeconds: minuteWait };
	}

	/** Drops clients whose buckets have both fully refilled: they behave exactly like new clients. */
	public sweep(): void {
		const now = this.now();
		for (const [key, buckets] of this.clients) {
			this.refill(buckets, now);
			if (buckets.minute >= this.perMinute && buckets.day >= this.perDay) this.clients.delete(key);
		}
	}

	/** How many clients are kept. */
	public get size(): number {
		return this.clients.size;
	}

	/** Adds the tokens earned since the last update, up to each bucket's size. A clock that goes back adds none. */
	private refill(buckets: Buckets, now: number): void {
		const elapsed = Math.max(0, now - buckets.updatedAt);
		buckets.minute = Math.min(this.perMinute, buckets.minute + (elapsed * this.perMinute) / MINUTE_MS);
		buckets.day = Math.min(this.perDay, buckets.day + (elapsed * this.perDay) / DAY_MS);
		buckets.updatedAt = Math.max(buckets.updatedAt, now);
	}
}

/** Whole seconds, at least 1, until a bucket holding `tokens` has a whole token again. */
function secondsUntilToken(tokens: number, msPerToken: number): number {
	return Math.max(1, Math.ceil(((1 - tokens) * msPerToken) / 1000));
}
