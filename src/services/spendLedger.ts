/**
 * The daily spend ledger: one running total per UTC day in Postgres, shared by every app container.
 * A model call reserves its estimated cost first, then is settled to its actual cost or released.
 * Amounts are whole micro-dollars (1 USD = 1,000,000).
 */
import type { GenerateContentResponseUsageMetadata } from "@google/genai";
import type { Pool } from "pg";
import { errorFields } from "../db/pool.js";

/** Model prices in US dollars per million tokens, which is the same number as micro-dollars per token. */
export interface TokenPrices {
	readonly inputUsdPerMTok: number;
	readonly outputUsdPerMTok: number;
}

/** The token counts Gemini bills, from a response's usageMetadata. Any of them can be missing. */
export type TokenUsage = Pick<
	GenerateContentResponseUsageMetadata,
	"promptTokenCount" | "toolUsePromptTokenCount" | "candidatesTokenCount" | "thoughtsTokenCount"
>;

/** Thinking is billed as output and can go past maxOutputTokens, so an estimate allows twice as many. */
const OUTPUT_SAFETY_FACTOR = 2;

/** A call's cost before it is made, counting about 3 characters per input token. */
export function estimateMicros(promptChars: number, maxOutputTokens: number, prices: TokenPrices): number {
	return toMicros(Math.ceil(promptChars / 3), maxOutputTokens * OUTPUT_SAFETY_FACTOR, prices);
}

/**
 * A call's actual cost: prompt and tool-use tokens are input, answer and thinking tokens are output.
 * Undefined when there are no counts at all, so the caller can keep the reserved amount.
 */
export function costMicros(usage: TokenUsage | undefined, prices: TokenPrices): number | undefined {
	const counts = [
		usage?.promptTokenCount,
		usage?.toolUsePromptTokenCount,
		usage?.candidatesTokenCount,
		usage?.thoughtsTokenCount,
	];
	if (counts.every((count) => count === undefined)) return undefined;
	const [prompt = 0, toolUse = 0, answer = 0, thoughts = 0] = counts;
	return toMicros(prompt + toolUse, answer + thoughts, prices);
}

/** Rounds up, so a cost is never under-counted. */
function toMicros(inputTokens: number, outputTokens: number, prices: TokenPrices): number {
	return Math.ceil(inputTokens * prices.inputUsdPerMTok + outputTokens * prices.outputUsdPerMTok);
}

/** The ledger as ConciergeService will use it, so its tests can use a fake. No method throws. */
export interface SpendLedger {
	/** Adds `micros` to today's total. The reservation's id, or undefined if it would pass the cap or the database fails. */
	reserve(micros: number): Promise<string | undefined>;
	/** Replaces a reservation with the actual cost. False if it was already closed or the database fails. */
	settle(id: string, actualMicros: number): Promise<boolean>;
	/** Takes a reservation off the total. False if it was already closed or the database fails. */
	release(id: string): Promise<boolean>;
}

export interface PostgresSpendLedgerOptions {
	readonly pool: Pool;
	readonly capMicros: number;
	/** Milliseconds since the epoch; the day is its UTC date. Defaults to Date.now. */
	readonly now?: () => number;
}

/**
 * Fails closed: when the database fails, reserve() returns undefined, so no model call is made,
 * and settle() or release() returns false, which leaves the reservation counted at its estimate.
 */
export class PostgresSpendLedger implements SpendLedger {
	private readonly pool: Pool;
	private readonly capMicros: number;
	private readonly now: () => number;

	public constructor({ pool, capMicros, now = Date.now }: PostgresSpendLedgerOptions) {
		this.pool = pool;
		this.capMicros = capMicros;
		this.now = now;
	}

	public async reserve(micros: number): Promise<string | undefined> {
		try {
			const day = new Date(this.now()).toISOString().slice(0, 10);
			// Two statements, because a data-modifying CTE can't see a row inserted by the same statement.
			await this.pool.query("INSERT INTO spend_days (day) VALUES ($1) ON CONFLICT DO NOTHING", [day]);
			// The UPDATE locks the day's row, and that lock makes check-and-reserve atomic across connections
			// and containers: a concurrent reserve() waits for it, then checks the cap against the new total.
			const result = await this.pool.query<{ id: string }>(
				`WITH d AS (
					UPDATE spend_days SET total_micros = total_micros + $2
					WHERE day = $1 AND total_micros + $2 <= $3
					RETURNING day
				)
				INSERT INTO spend_reservations (day, reserved_micros) SELECT day, $2 FROM d RETURNING id`,
				[day, micros, this.capMicros],
			);
			const id = result.rows[0]?.id;
			if (id === undefined) console.warn("[spend] daily_spend_cap_reached", { capMicros: this.capMicros });
			return id;
		} catch (error) {
			console.error("[spend] spend_store_unavailable", errorFields(error));
			return undefined;
		}
	}

	public settle(id: string, actualMicros: number): Promise<boolean> {
		return this.close(id, "settled", actualMicros);
	}

	public release(id: string): Promise<boolean> {
		return this.close(id, "released", 0);
	}

	/**
	 * Closes a reservation that is still open, swapping its reserved amount in the total for `actualMicros`.
	 * It counts against the reservation's own day, even after midnight. Closing it again changes nothing.
	 */
	private async close(id: string, state: "settled" | "released", actualMicros: number): Promise<boolean> {
		try {
			const result = await this.pool.query(
				`WITH r AS (
					UPDATE spend_reservations SET state = $3, actual_micros = $2
					WHERE id = $1 AND state = 'reserved'
					RETURNING day, reserved_micros
				)
				UPDATE spend_days d SET total_micros = d.total_micros - r.reserved_micros + $2
				FROM r WHERE d.day = r.day`,
				[id, actualMicros, state],
			);
			return result.rowCount === 1;
		} catch (error) {
			console.error("[spend] spend_settle_failed", errorFields(error));
			return false;
		}
	}
}
