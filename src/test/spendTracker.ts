import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OUTPUT_SAFETY_FACTOR } from "../config.js";
import {
	FileSpendStore,
	MemorySpendStore,
	SpendTracker,
	type SpendStore,
	type SpendTrackerOptions,
} from "../services/spendTracker.js";

const START = Date.UTC(2026, 11, 14, 10, 0, 0);
/** $1 per million tokens both ways keeps the maths readable. */
const ONE_DOLLAR_PRICES = { inputUsdPerMTok: 1, outputUsdPerMTok: 1 };

interface LogLine {
	readonly level: "info" | "warn" | "error";
	readonly message: string;
	readonly details: Readonly<Record<string, unknown>>;
}

// The tracker logs to the console; each makeTracker() starts a fresh capture.
let lines: LogLine[] = [];
for (const [level, method] of [["info", "log"], ["warn", "warn"], ["error", "error"]] as const) {
	console[method] = (message: string, details: Readonly<Record<string, unknown>>) => {
		lines.push({ level, message, details });
	};
}

function makeTracker(options: Partial<SpendTrackerOptions> = {}) {
	let now = START;
	lines = [];
	const store = options.store ?? new MemorySpendStore();
	const tracker = new SpendTracker({
		capUsd: 5,
		prices: ONE_DOLLAR_PRICES,
		store,
		now: () => now,
		...options,
	});
	return {
		tracker,
		store,
		lines,
		setNow(ms: number) {
			now = ms;
		},
	};
}

/** Commits `usd` of real spend through a reservation (1 output token costs $0.000001 here). */
function spend(tracker: SpendTracker, usd: number): void {
	const reservation = tracker.reserve(usd);
	assert.ok(reservation, `could not reserve ${usd}`);
	tracker.settle(reservation, { promptTokenCount: 0, candidatesTokenCount: Math.round(usd * 1e6) });
}

/** No more calls today: the cap is used up, or the tracker failed closed. */
function capReached(tracker: SpendTracker): boolean {
	const { committedUsd, reservedUsd, capUsd, failedClosed } = tracker.snapshot();
	return failedClosed || committedUsd + reservedUsd >= capUsd - 1e-9;
}

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "spend-tracker-test-"));
}

function messages(lines: readonly LogLine[]): string[] {
	return lines.map((line) => line.message);
}

// --- Cost maths and estimates ---

test("costs input and output at the configured prices, counting thinking as output", () => {
	const { tracker } = makeTracker({ capUsd: 20, prices: { inputUsdPerMTok: 1.5, outputUsdPerMTok: 7.5 } });
	const settle = (usage: Parameters<SpendTracker["settle"]>[1]) => {
		const reservation = tracker.reserve(9);
		assert.ok(reservation);
		return tracker.settle(reservation, usage);
	};
	const record = settle({
		promptTokenCount: 1_000_000,
		toolUsePromptTokenCount: 0,
		candidatesTokenCount: 200_000,
		thoughtsTokenCount: 800_000,
	});
	assert.deepEqual(record?.tokens, { input: 1_000_000, output: 1_000_000 });
	assert.equal(record?.costUsd, 1.5 + 7.5);
	assert.equal(settle({ promptTokenCount: 10, toolUsePromptTokenCount: 5 })?.tokens?.input, 15);
});

test("estimates input as characters / 3 (rounded up) and output with the safety factor", () => {
	const { tracker } = makeTracker({ prices: { inputUsdPerMTok: 1, outputUsdPerMTok: 0 } });
	assert.equal(tracker.estimate(3_000_000, 700), 1, "3M chars -> 1M input tokens");
	assert.equal(tracker.estimate(1, 0), 1 / 1e6, "a part token rounds up");

	const outputOnly = makeTracker({ prices: { inputUsdPerMTok: 0, outputUsdPerMTok: 1 } }).tracker;
	assert.equal(OUTPUT_SAFETY_FACTOR, 2);
	assert.equal(outputOnly.estimate(0, 500_000), 1, "500k max output tokens x 2 -> $1");
});

test("a realistic prompt reserves about 2 cents at the default prices", () => {
	const { tracker } = makeTracker({ prices: { inputUsdPerMTok: 1.5, outputUsdPerMTok: 7.5 } });
	const estimate = tracker.estimate(12_000, 700);
	assert.ok(estimate > 0.01 && estimate < 0.03, `estimate was ${estimate}`);
});

// --- Reserve, settle, release ---

test("concurrent reservations never take committed + reserved past the cap", () => {
	const { tracker } = makeTracker({ capUsd: 5 });
	spend(tracker, 4.95);

	// Five requests reserve before any of them settles.
	const reservations = Array.from({ length: 5 }, () => tracker.reserve(0.02));
	assert.equal(reservations.filter((r) => r !== undefined).length, 2);
	assert.equal(reservations.filter((r) => r === undefined).length, 3);

	const { committedUsd, reservedUsd, capUsd } = tracker.snapshot();
	assert.ok(committedUsd + reservedUsd <= capUsd + 1e-9);
	assert.ok(Math.abs(committedUsd + reservedUsd - 4.99) < 1e-9);
});

test("settling below the reservation commits the real cost and frees the rest", () => {
	const { tracker, lines } = makeTracker();
	const reservation = tracker.reserve(0.02);
	assert.ok(reservation);
	assert.equal(tracker.snapshot().reservedUsd, 0.02);

	const record = tracker.settle(reservation, { promptTokenCount: 4_000, candidatesTokenCount: 1_000, thoughtsTokenCount: 5_000 });
	assert.deepEqual(record, { costUsd: 0.01, tokens: { input: 4_000, output: 6_000 } });
	assert.equal(tracker.snapshot().reservedUsd, 0);
	assert.equal(tracker.snapshot().committedUsd, 0.01);
	assert.ok(!messages(lines).includes("[spend] spend_estimate_exceeded"));
});

test("settling above the reservation commits the real cost and logs spend_estimate_exceeded", () => {
	const { tracker, lines } = makeTracker();
	const reservation = tracker.reserve(0.01);
	assert.ok(reservation);
	tracker.settle(reservation, { promptTokenCount: 10_000, candidatesTokenCount: 20_000 });

	assert.ok(Math.abs(tracker.snapshot().committedUsd - 0.03) < 1e-12);
	const exceeded = lines.find((line) => line.message === "[spend] spend_estimate_exceeded");
	assert.deepEqual(exceeded?.details, { reservedUsd: 0.01, actualUsd: 0.03, input: 10_000, output: 20_000 });
});

test("release gives the reservation back without committing anything", () => {
	const { tracker } = makeTracker({ capUsd: 0.05 });
	const first = tracker.reserve(0.03);
	assert.ok(first);
	assert.equal(tracker.reserve(0.03), undefined, "no room while the first is reserved");

	tracker.release(first);
	assert.deepEqual(
		{ committed: tracker.snapshot().committedUsd, reserved: tracker.snapshot().reservedUsd },
		{ committed: 0, reserved: 0 },
	);
	assert.ok(tracker.reserve(0.03), "room again after release");
});

test("missing usage metadata keeps the reserved amount as spent and logs usage_missing", () => {
	const { tracker, lines } = makeTracker();
	const reservation = tracker.reserve(0.02);
	assert.ok(reservation);

	assert.deepEqual(tracker.settle(reservation, undefined), { costUsd: 0.02 });
	assert.equal(tracker.snapshot().committedUsd, 0.02);
	assert.equal(tracker.snapshot().reservedUsd, 0);
	assert.deepEqual(lines.find((line) => line.message === "[spend] usage_missing")?.details, { keptReservedUsd: 0.02 });

	const empty = tracker.reserve(0.02);
	assert.ok(empty);
	assert.deepEqual(tracker.settle(empty, {}), { costUsd: 0.02 }, "usage with no counts is treated as missing");
});

test("a kept reservation can be logged under its own reason", () => {
	const { tracker, lines } = makeTracker();
	const reservation = tracker.reserve(0.02);
	assert.ok(reservation);
	tracker.settle(reservation, undefined, "request_outcome_unknown");
	assert.ok(messages(lines).includes("[spend] request_outcome_unknown"));
	assert.ok(!messages(lines).includes("[spend] usage_missing"));
});

test("a reservation is settled or released exactly once", () => {
	const { tracker } = makeTracker();
	const reservation = tracker.reserve(0.02);
	assert.ok(reservation);
	tracker.settle(reservation, { promptTokenCount: 0, candidatesTokenCount: 10_000 });

	assert.equal(tracker.settle(reservation, { promptTokenCount: 0, candidatesTokenCount: 10_000 }), undefined);
	tracker.release(reservation);
	assert.equal(tracker.snapshot().committedUsd, 0.01, "counted once");
	assert.equal(tracker.snapshot().reservedUsd, 0, "not released twice");
});

test("a used-up cap refuses even the smallest reservation", () => {
	const { tracker } = makeTracker({ capUsd: 0.02 });
	assert.equal(capReached(tracker), false);
	spend(tracker, 0.02);
	assert.equal(capReached(tracker), true);
	assert.equal(tracker.reserve(0.000001), undefined);
});

// --- UTC day rollover ---

test("a new UTC day starts the total again from 0", () => {
	const { tracker, setNow } = makeTracker({ capUsd: 0.05 });
	spend(tracker, 0.05);
	assert.equal(capReached(tracker), true);

	setNow(Date.UTC(2026, 11, 15, 0, 0, 1));
	assert.equal(capReached(tracker), false);
	assert.deepEqual(tracker.snapshot(), {
		day: "2026-12-15",
		committedUsd: 0,
		reservedUsd: 0,
		capUsd: 0.05,
		failedClosed: false,
	});
});

test("a reservation made before midnight and settled after it is charged to the new day", () => {
	const { tracker, setNow } = makeTracker();
	const reservation = tracker.reserve(0.02);
	assert.ok(reservation);
	setNow(Date.UTC(2026, 11, 15, 0, 0, 1));
	tracker.settle(reservation, { promptTokenCount: 0, candidatesTokenCount: 10_000 });
	assert.equal(tracker.snapshot().committedUsd, 0.01);
	assert.equal(tracker.snapshot().reservedUsd, 0, "yesterday's reservation is not subtracted from today");
});

// --- Threshold logging ---

test("logs the 50%, 80% and 100% thresholds once each per day", () => {
	const { tracker, lines, setNow } = makeTracker({ capUsd: 1 });
	const thresholds = () => lines.filter((line) => line.message === "[spend] threshold").map((line) => line.details["percent"]);

	spend(tracker, 0.4);
	assert.deepEqual(thresholds(), []);
	spend(tracker, 0.15);
	assert.deepEqual(thresholds(), [50]);
	spend(tracker, 0.3);
	assert.deepEqual(thresholds(), [50, 80]);
	assert.equal(tracker.reserve(0.5), undefined);
	assert.equal(tracker.reserve(0.5), undefined);
	assert.deepEqual(thresholds(), [50, 80, 100], "100% is logged once, when the cap first refuses a call");

	setNow(Date.UTC(2026, 11, 15, 1));
	spend(tracker, 1);
	assert.deepEqual(thresholds(), [50, 80, 100, 50, 80, 100], "logged again on a new day");
	assert.deepEqual(lines.find((line) => line.message === "[spend] threshold")?.details, {
		percent: 50,
		spentTodayUsd: 0.55,
		capUsd: 1,
	});
});

// --- Stores and restarts ---

test("memory-only storage keeps nothing across a new store", () => {
	const { tracker } = makeTracker({ store: new MemorySpendStore() });
	spend(tracker, 1);
	assert.equal(makeTracker({ store: new MemorySpendStore() }).tracker.snapshot().committedUsd, 0);
});

test("the daily total survives a restart through the state file", (t) => {
	const dir = tempDir();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "spend.json");

	const first = makeTracker({ store: new FileSpendStore(file), capUsd: 1 }).tracker;
	spend(first, 0.75);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { day: "2026-12-14", committedUsd: 0.75 });
	assert.deepEqual(readdirSync(dir), ["spend.json"], "no temporary file is left behind");

	// A reservation in flight is not saved.
	assert.ok(first.reserve(0.2));

	const second = makeTracker({ store: new FileSpendStore(file), capUsd: 1 }).tracker;
	assert.equal(second.snapshot().committedUsd, 0.75);
	assert.equal(second.snapshot().reservedUsd, 0);
	assert.equal(second.reserve(0.3), undefined, "the restored total still counts against the cap");
});

test("a state file from an earlier day starts today at 0", (t) => {
	const dir = tempDir();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "spend.json");
	writeFileSync(file, JSON.stringify({ day: "2026-12-13", committedUsd: 4.99 }));

	const { tracker } = makeTracker({ store: new FileSpendStore(file) });
	assert.equal(tracker.snapshot().committedUsd, 0);
	assert.equal(capReached(tracker), false);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { day: "2026-12-14", committedUsd: 0 });
});

test("a missing state file is a first boot and starts at 0", (t) => {
	const dir = tempDir();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "spend.json");

	const { tracker, lines } = makeTracker({ store: new FileSpendStore(file) });
	assert.equal(tracker.snapshot().committedUsd, 0);
	assert.equal(capReached(tracker), false);
	assert.deepEqual(lines, []);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { day: "2026-12-14", committedUsd: 0 });
});

test("a corrupt state file fails closed and is left untouched", (t) => {
	const dir = tempDir();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "spend.json");

	for (const content of ["{not json", JSON.stringify({ day: "yesterday", committedUsd: 1 }), JSON.stringify({ day: "2026-12-14", committedUsd: -1 }), ""]) {
		writeFileSync(file, content);
		const { tracker, lines } = makeTracker({ store: new FileSpendStore(file) });
		assert.equal(capReached(tracker), true, `content ${JSON.stringify(content)}`);
		assert.equal(tracker.reserve(0.01), undefined);
		assert.equal(tracker.snapshot().failedClosed, true);
		assert.ok(lines.some((line) => line.level === "error" && line.message === "[spend] spend_state_unavailable"));
		assert.equal(readFileSync(file, "utf8"), content, "the broken file is kept for someone to inspect");
	}
});

test("an unreadable state file fails closed", (t) => {
	const dir = tempDir();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// A directory where the file should be cannot be read as a file, whoever runs the tests.
	const { tracker, lines } = makeTracker({ store: new FileSpendStore(dir) });
	assert.equal(capReached(tracker), true);
	assert.ok(messages(lines).includes("[spend] spend_state_unavailable"));
});

test("an unwritable state directory fails closed", (t) => {
	const dir = tempDir();
	t.after(() => {
		chmodSync(dir, 0o700);
		rmSync(dir, { recursive: true, force: true });
	});
	chmodSync(dir, 0o500);
	const file = join(dir, "spend.json");

	const { tracker, lines } = makeTracker({ store: new FileSpendStore(file) });
	if (process.getuid?.() === 0) {
		t.skip("root ignores directory permissions");
		return;
	}
	assert.equal(capReached(tracker), true);
	assert.equal(tracker.reserve(0.01), undefined);
	assert.ok(lines.some((line) => line.level === "error" && line.message === "[spend] spend_state_write_failed"));
});

test("a save that fails after start-up fails closed for the rest of the day", () => {
	let failing = false;
	const store: SpendStore = {
		load: () => undefined,
		save: () => {
			if (failing) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
		},
	};
	const { tracker, lines, setNow } = makeTracker({ store });
	spend(tracker, 0.01);
	failing = true;
	spend(tracker, 0.01);

	assert.equal(capReached(tracker), true);
	assert.equal(tracker.reserve(0.01), undefined);
	assert.deepEqual(lines.find((line) => line.message === "[spend] spend_state_write_failed")?.details, {
		action: "gemini_calls_paused_until_next_utc_day_or_restart",
		errorType: "Error",
		code: "ENOSPC",
	});

	failing = false;
	setNow(Date.UTC(2026, 11, 15, 0, 0, 1));
	assert.equal(capReached(tracker), false, "a new UTC day tries again");
});

test("rejects a cap that is not above 0", () => {
	for (const capUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
		assert.throws(() => new SpendTracker({ capUsd, prices: ONE_DOLLAR_PRICES, store: new MemorySpendStore() }), RangeError);
	}
});

test("a store that still cannot be written after midnight lets no call through", () => {
	let failing = false;
	let saves = 0;
	const store: SpendStore = {
		load: () => undefined,
		save: () => {
			saves += 1;
			if (failing) throw Object.assign(new Error("read-only"), { code: "EROFS" });
		},
	};
	const { tracker, lines, setNow } = makeTracker({ store });
	failing = true;
	spend(tracker, 0.01);
	assert.equal(capReached(tracker), true, "failed closed today");

	setNow(Date.UTC(2026, 11, 15, 0, 0, 1));
	const savesBefore = saves;
	assert.equal(tracker.reserve(0.01), undefined, "the new day is saved first, and that save fails");
	assert.ok(saves > savesBefore, "the new day was saved before reserving");
	assert.equal(lines.filter((line) => line.message === "[spend] spend_state_write_failed").length, 2);
});

test("usage with only tool-use prompt tokens is real usage, not missing", () => {
	const { tracker, lines } = makeTracker();
	const reservation = tracker.reserve(0.02);
	assert.ok(reservation);
	assert.deepEqual(tracker.settle(reservation, { toolUsePromptTokenCount: 5_000 }), {
		costUsd: 0.005,
		tokens: { input: 5_000, output: 0 },
	});
	assert.ok(!messages(lines).includes("[spend] usage_missing"));
});
