/**
 * Daily Gemini spend cap for the whole app. Callers reserve a call's worst-case cost first, then
 * settle it with the real cost or release it if Google rejected the call. committed + reserved never
 * exceeds the cap: reserve() has no `await`, and Node runs this on one thread (one app instance only).
 * Only the day's committed total is saved; if it cannot be read or written, the tracker fails closed.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { OUTPUT_SAFETY_FACTOR } from "../config.js";

/** Comparisons allow for floating-point rounding in sums of small dollar amounts. */
const EPSILON_USD = 1e-9;
const THRESHOLDS = [50, 80, 100] as const;

/** The token counts we read from Gemini's response.usageMetadata. */
export interface TokenUsage {
	readonly promptTokenCount?: number | undefined;
	readonly toolUsePromptTokenCount?: number | undefined;
	readonly candidatesTokenCount?: number | undefined;
	readonly thoughtsTokenCount?: number | undefined;
}

export interface SpendPrices {
	/** US dollars per million input tokens (GEMINI_INPUT_USD_PER_MTOK). */
	readonly inputUsdPerMTok: number;
	/** US dollars per million output tokens, thinking included (GEMINI_OUTPUT_USD_PER_MTOK). */
	readonly outputUsdPerMTok: number;
}

/** What a settled call cost. Tokens are absent when the cost had to be assumed. */
export interface SpendRecord {
	readonly costUsd: number;
	readonly tokens?: { readonly input: number; readonly output: number };
}

/** A reservation made by reserve(). Settle or release it exactly once. */
export interface Reservation {
	readonly amountUsd: number;
	readonly day: string;
}

export interface SpendSnapshot {
	readonly day: string;
	readonly committedUsd: number;
	readonly reservedUsd: number;
	readonly capUsd: number;
	readonly failedClosed: boolean;
}

/** The only state that is saved: no personal data. */
export interface SpendState {
	readonly day: string;
	readonly committedUsd: number;
}

export interface SpendStore {
	/** The saved state, or undefined if nothing was saved yet. Throws if the saved state is unusable. */
	load(): SpendState | undefined;
	/** Saves the state. Throws if it cannot. */
	save(state: SpendState): void;
}

/** Keeps the state in memory only: it resets when the process restarts. */
export class MemorySpendStore implements SpendStore {
	private state: SpendState | undefined;

	public load(): SpendState | undefined {
		return this.state;
	}

	public save(state: SpendState): void {
		this.state = { ...state };
	}
}

const spendStateSchema = z.object({
	day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
	committedUsd: z.number().min(0),
});

/** Keeps the state in a small JSON file, for example on a Coolify volume. */
export class FileSpendStore implements SpendStore {
	private readonly path: string;

	public constructor(path: string) {
		this.path = path;
	}

	public load(): SpendState | undefined {
		let text: string;
		try {
			text = readFileSync(this.path, "utf8");
		} catch (error) {
			// A missing file is a first boot. Anything else (permissions, a directory...) is unusable.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		return spendStateSchema.parse(JSON.parse(text));
	}

	/** Writes a temporary file, then renames it over the real one, so a crash never leaves half a file. */
	public save(state: SpendState): void {
		const temporary = `${this.path}.${process.pid}.tmp`;
		writeFileSync(temporary, `${JSON.stringify({ day: state.day, committedUsd: state.committedUsd })}\n`, "utf8");
		renameSync(temporary, this.path);
	}
}

export interface SpendTrackerOptions {
	/** DAILY_SPEND_CAP_USD. */
	readonly capUsd: number;
	readonly prices: SpendPrices;
	readonly store: SpendStore;
	/** Current time in milliseconds. Injected by tests; defaults to Date.now. */
	readonly now?: () => number;
}

export class SpendTracker {
	private readonly capUsd: number;
	private readonly prices: SpendPrices;
	private readonly store: SpendStore;
	private readonly now: () => number;

	private day: string;
	private committedUsd = 0;
	private reservedUsd = 0;
	private failedClosed = false;
	private readonly thresholdsLogged = new Set<number>();
	private readonly open = new WeakSet<Reservation>();

	public constructor(options: SpendTrackerOptions) {
		if (!Number.isFinite(options.capUsd) || options.capUsd <= 0) {
			throw new RangeError("SpendTracker capUsd must be a number above 0");
		}
		this.capUsd = options.capUsd;
		this.prices = options.prices;
		this.store = options.store;
		this.now = options.now ?? Date.now;
		this.day = utcDay(this.now());
		this.restore();
	}

	/** Worst-case cost of a call: input from the prompt length, output from maxOutputTokens with a safety factor. */
	public estimate(promptChars: number, maxOutputTokens: number): number {
		// English averages about 4 characters a token, so dividing by 3 is pessimistic.
		const inputTokens = Math.ceil(Math.max(0, promptChars) / 3);
		// Thinking tokens can go past maxOutputTokens, so assume up to OUTPUT_SAFETY_FACTOR times as many.
		const outputTokens = Math.max(0, maxOutputTokens) * OUTPUT_SAFETY_FACTOR;
		return this.price(inputTokens, outputTokens);
	}

	/** Thinking is billed as output; cached tokens are priced as normal input. */
	private costOf(usage: TokenUsage): SpendRecord {
		const input = (usage.promptTokenCount ?? 0) + (usage.toolUsePromptTokenCount ?? 0);
		const output = (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0);
		return { costUsd: this.price(input, output), tokens: { input, output } };
	}

	/** Undefined means do not call Gemini: the cap would be passed, or the tracker failed closed. */
	public reserve(estimateUsd: number): Reservation | undefined {
		this.rollOver();
		const amountUsd = Math.max(0, estimateUsd);
		if (this.failedClosed || this.committedUsd + this.reservedUsd + amountUsd > this.capUsd + EPSILON_USD) {
			this.logThreshold(100);
			return undefined;
		}
		const reservation: Reservation = Object.freeze({ amountUsd, day: this.day });
		this.reservedUsd += amountUsd;
		this.open.add(reservation);
		return reservation;
	}

	/**
	 * Commits the real cost and saves the total. Without usage the reserved amount is kept as the cost,
	 * logged under `missingReason`. Does nothing for a reservation already settled or released.
	 */
	public settle(
		reservation: Reservation,
		usage: TokenUsage | undefined,
		missingReason = "usage_missing",
	): SpendRecord | undefined {
		if (!this.close(reservation)) return undefined;

		let record: SpendRecord;
		if (usage === undefined || !hasTokenCounts(usage)) {
			record = { costUsd: reservation.amountUsd };
			console.warn(`[spend] ${missingReason}`, { keptReservedUsd: round(reservation.amountUsd) });
		} else {
			record = this.costOf(usage);
			if (record.costUsd > reservation.amountUsd + EPSILON_USD) {
				console.warn("[spend] spend_estimate_exceeded", {
					reservedUsd: round(reservation.amountUsd),
					actualUsd: round(record.costUsd),
					...record.tokens,
				});
			}
		}

		this.commit(record.costUsd);
		return record;
	}

	/** Gives a reservation back, for a call Google rejected (so it was not billed). */
	public release(reservation: Reservation): void {
		this.close(reservation);
	}

	public snapshot(): SpendSnapshot {
		this.rollOver();
		return {
			day: this.day,
			committedUsd: this.committedUsd,
			reservedUsd: this.reservedUsd,
			capUsd: this.capUsd,
			failedClosed: this.failedClosed,
		};
	}

	private price(inputTokens: number, outputTokens: number): number {
		return (inputTokens / 1e6) * this.prices.inputUsdPerMTok + (outputTokens / 1e6) * this.prices.outputUsdPerMTok;
	}

	/** False if the reservation was already closed. */
	private close(reservation: Reservation): boolean {
		if (!this.open.has(reservation)) return false;
		this.open.delete(reservation);
		this.rollOver();
		// A reservation from an earlier day was already dropped from reservedUsd by the rollover.
		if (reservation.day === this.day) {
			this.reservedUsd = Math.max(0, this.reservedUsd - reservation.amountUsd);
		}
		return true;
	}

	private commit(costUsd: number): void {
		const before = this.committedUsd;
		this.committedUsd += costUsd;
		this.persist();
		for (const percent of THRESHOLDS) {
			const line = (this.capUsd * percent) / 100;
			if (before < line - EPSILON_USD && this.committedUsd >= line - EPSILON_USD) this.logThreshold(percent);
		}
	}

	/** Loads today's total at start-up. An unusable saved state fails closed. */
	private restore(): void {
		let saved: SpendState | undefined;
		try {
			saved = this.store.load();
		} catch (error) {
			this.failClosed("spend_state_unavailable", error);
			return;
		}
		if (saved?.day === this.day) {
			this.committedUsd = saved.committedUsd;
			return;
		}
		// First boot, or a total from an earlier day: start today at 0, and check now that saving works.
		this.persist();
	}

	/** The new day is saved before any reservation, so a store that still cannot be written fails closed again. */
	private rollOver(): void {
		const today = utcDay(this.now());
		if (today === this.day) return;
		this.day = today;
		this.committedUsd = 0;
		this.reservedUsd = 0;
		this.failedClosed = false;
		this.thresholdsLogged.clear();
		this.persist();
	}

	private persist(): void {
		try {
			this.store.save({ day: this.day, committedUsd: this.committedUsd });
		} catch (error) {
			this.failClosed("spend_state_write_failed", error);
		}
	}

	private failClosed(reason: string, error: unknown): void {
		this.failedClosed = true;
		console.error(`[spend] ${reason}`, {
			action: "gemini_calls_paused_until_next_utc_day_or_restart",
			errorType: error instanceof Error ? error.name : typeof error,
			code: (error as NodeJS.ErrnoException | undefined)?.code,
		});
	}

	private logThreshold(percent: number): void {
		if (this.thresholdsLogged.has(percent)) return;
		this.thresholdsLogged.add(percent);
		console.log("[spend] threshold", {
			percent,
			spentTodayUsd: round(this.committedUsd),
			capUsd: this.capUsd,
		});
	}
}

function hasTokenCounts(usage: TokenUsage): boolean {
	return [usage.promptTokenCount, usage.toolUsePromptTokenCount, usage.candidatesTokenCount, usage.thoughtsTokenCount]
		.some((count) => typeof count === "number");
}

function utcDay(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

/** Rounds dollars for log lines only; totals keep full precision. */
function round(usd: number): number {
	return Math.round(usd * 1e6) / 1e6;
}
