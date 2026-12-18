/**
 * Per-client rate limiting for POST /api/chat.
 *
 * Each client key gets two token buckets:
 * - per minute: holds up to `perMinute` tokens and refills smoothly over 60 seconds,
 * - per day: holds up to `perDay` tokens and refills smoothly over 24 hours.
 * A request needs one token from each.
 *
 * This module knows nothing about HTTP or IP addresses. It only sees opaque client keys
 * (see clientKey.ts), and it never logs them. State lives in memory only.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** Upper bound on stored client keys, so a flood of new keys cannot exhaust memory. */
export const DEFAULT_MAX_KEYS = 50_000;

export interface RateLimiterOptions {
	/** Requests allowed per minute per client (RATE_LIMIT_PER_MIN). */
	readonly perMinute: number;
	/** Requests allowed per day per client (RATE_LIMIT_PER_DAY). */
	readonly perDay: number;
	/** Most client keys kept at once. The oldest (least recently seen) key is dropped when full. */
	readonly maxKeys?: number;
	/** Current time in milliseconds. Injected by tests; defaults to Date.now. */
	readonly now?: () => number;
}

/** Which limit blocked a request. */
export type RateLimitKind = "minute" | "day";

export type RateLimitResult =
	| { readonly allowed: true }
	| {
		readonly allowed: false;
		readonly limit: RateLimitKind;
		/** Whole seconds until a request would be allowed again (at least 1). */
		readonly retryAfterSeconds: number;
	};

interface ClientEntry {
	/** Tokens left in each bucket (fractional while refilling). */
	minuteTokens: number;
	dayTokens: number;
	/** When both buckets were last brought up to date. */
	refilledAt: number;
}

export class RateLimiter {
	private readonly perMinute: number;
	private readonly perDay: number;
	private readonly maxKeys: number;
	private readonly now: () => number;
	/** Map order is least to most recently seen, so the first key is the oldest. */
	private readonly entries = new Map<string, ClientEntry>();

	public constructor(options: RateLimiterOptions) {
		const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
		for (const [name, value] of Object.entries({ perMinute: options.perMinute, perDay: options.perDay, maxKeys })) {
			if (!Number.isInteger(value) || value < 1) {
				throw new RangeError(`RateLimiter ${name} must be a whole number of at least 1`);
			}
		}
		this.perMinute = options.perMinute;
		this.perDay = options.perDay;
		this.maxKeys = maxKeys;
		this.now = options.now ?? Date.now;
	}

	/**
	 * Takes one token from each bucket for `key` if both have one.
	 * A blocked request takes nothing, so retrying after retryAfterSeconds succeeds.
	 */
	public check(key: string): RateLimitResult {
		const now = this.now();
		const entry = this.entries.get(key)
			?? { minuteTokens: this.perMinute, dayTokens: this.perDay, refilledAt: now };
		this.refill(entry, now);

		// Re-insert so the map stays ordered from least to most recently seen.
		this.entries.delete(key);
		this.entries.set(key, entry);
		this.dropOldestOverLimit();

		const dayWait = entry.dayTokens < 1 ? secondsUntilToken(entry.dayTokens, DAY_MS / this.perDay) : 0;
		const minuteWait = entry.minuteTokens < 1 ? secondsUntilToken(entry.minuteTokens, MINUTE_MS / this.perMinute) : 0;
		// When both buckets are empty, report the longer wait, so retrying after it succeeds.
		if (dayWait > 0 || minuteWait > 0) {
			return dayWait >= minuteWait
				? { allowed: false, limit: "day", retryAfterSeconds: dayWait }
				: { allowed: false, limit: "minute", retryAfterSeconds: minuteWait };
		}

		entry.minuteTokens -= 1;
		entry.dayTokens -= 1;
		return { allowed: true };
	}

	/**
	 * Removes idle entries: those whose buckets have both refilled completely.
	 * Such an entry behaves exactly like a new client, so removing it changes nothing.
	 * Returns how many entries were removed.
	 */
	public sweep(): number {
		const now = this.now();
		let removed = 0;
		for (const [key, entry] of this.entries) {
			this.refill(entry, now);
			if (entry.minuteTokens >= this.perMinute && entry.dayTokens >= this.perDay) {
				this.entries.delete(key);
				removed += 1;
			}
		}
		return removed;
	}

	/** Forgets every client. Called when the client-key salt rotates at UTC midnight. */
	public reset(): void {
		this.entries.clear();
	}

	/** Number of client keys currently stored. */
	public get size(): number {
		return this.entries.size;
	}

	/** Adds the tokens earned since the last refill, up to each bucket's size. */
	private refill(entry: ClientEntry, now: number): void {
		// A clock that steps backwards never refills or drains a bucket.
		const elapsed = Math.max(0, now - entry.refilledAt);
		entry.minuteTokens = Math.min(this.perMinute, entry.minuteTokens + (elapsed * this.perMinute) / MINUTE_MS);
		entry.dayTokens = Math.min(this.perDay, entry.dayTokens + (elapsed * this.perDay) / DAY_MS);
		entry.refilledAt = Math.max(entry.refilledAt, now);
	}

	private dropOldestOverLimit(): void {
		while (this.entries.size > this.maxKeys) {
			const oldest = this.entries.keys().next();
			if (oldest.done === true) return;
			this.entries.delete(oldest.value);
		}
	}
}

function secondsUntilToken(tokens: number, msPerToken: number): number {
	return Math.max(1, Math.ceil(((1 - tokens) * msPerToken) / 1000));
}
