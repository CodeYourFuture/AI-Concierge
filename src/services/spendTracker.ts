/**
 * Daily Gemini spend cap for the whole app.
 *
 * Before each Gemini call the caller reserves the call's worst-case cost. Afterwards the reservation
 * is settled against the real cost, or released if Google rejected the call. The rule it keeps:
 *
 *     committedUsd + reservedUsd <= capUsd, always.
 *
 * No locks are needed: reserve() checks and adds with no `await` in between, and Node runs our
 * JavaScript on one thread. This stops holding with two or more copies of the app (see docs/limits-and-costs.md).
 *
 * The day's committed total is saved through a SpendStore so it survives restarts. Reservations are
 * never saved. If the saved state cannot be read or written, the tracker fails closed: it refuses
 * every reservation for the rest of the UTC day.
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

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------

export interface SpendStore {
	/** True when the state survives a restart. */
	readonly persistent: boolean;
	/** The saved state, or undefined if nothing was saved yet. Throws if the saved state is unusable. */
	load(): SpendState | undefined;
	/** Saves the state. Throws if it cannot. */
	save(state: SpendState): void;
}

/** Keeps the state in memory only: it resets when the process restarts. */
export class MemorySpendStore implements SpendStore {
	public readonly persistent = false;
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
	public readonly persistent = true;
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

// ---------------------------------------------------------------------------
// Tracker
// ---------------------------------------------------------------------------

export interface SpendLogger {
	info(message: string, details: Readonly<Record<string, unknown>>): void;
	warn(message: string, details: Readonly<Record<string, unknown>>): void;
	error(message: string, details: Readonly<Record<string, unknown>>): void;
}

const consoleLogger: SpendLogger = {
	info: (message, details) => console.log(message, details),
	warn: (message, details) => console.warn(message, details),
	error: (message, details) => console.error(message, details),
};

export interface SpendTrackerOptions {
	/** DAILY_SPEND_CAP_USD. */
	readonly capUsd: number;
	readonly prices: SpendPrices;
	readonly store: SpendStore;
	/** Current time in milliseconds. Injected by tests; defaults to Date.now. */
	readonly now?: () => number;
	readonly logger?: SpendLogger;
}

export class SpendTracker {
	private readonly capUsd: number;
	private readonly prices: SpendPrices;
	private readonly store: SpendStore;
	private readonly now: () => number;
	private readonly logger: SpendLogger;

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
		this.logger = options.logger ?? consoleLogger;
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

	/** The real cost of a call. Thinking is billed as output; cached tokens are priced as normal input. */
	public costOf(usage: TokenUsage): SpendRecord {
		const input = (usage.promptTokenCount ?? 0) + (usage.toolUsePromptTokenCount ?? 0);
		const output = (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0);
		return { costUsd: this.price(input, output), tokens: { input, output } };
	}

	/**
	 * Reserves `estimateUsd` for a call. Returns undefined, so the caller must not call Gemini,
	 * when the reservation would take committed + reserved past the cap, or when failed closed.
	 */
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
	 * Replaces a reservation with the real cost and saves the new total.
	 * Without usage, the reserved amount is kept as the cost: we know it is an over-estimate.
	 * `missingReason` names that case in the log (usage_missing by default).
	 * Returns undefined, and does nothing, if the reservation was already settled or released.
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
			this.logger.warn(`[spend] ${missingReason}`, { keptReservedUsd: round(reservation.amountUsd) });
		} else {
			record = this.costOf(usage);
			if (record.costUsd > reservation.amountUsd + EPSILON_USD) {
				this.logger.warn("[spend] spend_estimate_exceeded", {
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

	/** True when no more calls are allowed today: the cap is used up, or the tracker failed closed. */
	public isCapReached(): boolean {
		this.rollOver();
		return this.failedClosed || this.committedUsd + this.reservedUsd >= this.capUsd - EPSILON_USD;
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

	/** Marks a reservation closed and removes it from today's reserved total. False if it was already closed. */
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

	/**
	 * Starts a new day at UTC midnight: totals, reservations, threshold logs and a failed-closed state reset.
	 * The new day is saved straight away, before any call can be reserved, so a store that still
	 * cannot be written fails closed again without letting a billed call through first.
	 */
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
		this.logger.error(`[spend] ${reason}`, {
			action: "gemini_calls_paused_until_next_utc_day_or_restart",
			errorType: error instanceof Error ? error.name : typeof error,
			code: (error as NodeJS.ErrnoException | undefined)?.code,
		});
	}

	private logThreshold(percent: number): void {
		if (this.thresholdsLogged.has(percent)) return;
		this.thresholdsLogged.add(percent);
		this.logger.info("[spend] threshold", {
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
