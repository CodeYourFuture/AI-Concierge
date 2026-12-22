// Runs against real Postgres: export DATABASE_URL and run `npm run migrate` first (see README).
// Each test has its own day in 2001, so tests never see each other's rows. Nothing is deleted, so
// rows from earlier runs stay: caps and totals count from the day's total when the test starts.
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { createPool } from "../db/pool.js";
import { PostgresSpendLedger } from "../services/spendLedger.js";

const databaseUrl = process.env["DATABASE_URL"];
const skip = databaseUrl ? false : "DATABASE_URL is not set: export it and run npm run migrate to run these tests";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("PostgresSpendLedger", { skip }, () => {
	const pool = createPool(databaseUrl ?? "");
	after(() => pool.end());

	/** The day's total. pg returns bigint columns as strings. */
	async function totalOn(day: string): Promise<number> {
		const { rows } = await pool.query<{ total_micros: string }>("SELECT total_micros FROM spend_days WHERE day = $1", [day]);
		return Number(rows[0]?.total_micros ?? 0);
	}

	/** A ledger whose clock says `day` and whose cap leaves `room` micro-dollars, and what it has spent since. */
	async function ledgerOn(day: string, room = 1000) {
		const start = await totalOn(day);
		const clock = { now: Date.parse(`${day}T12:00:00Z`) };
		const ledger = new PostgresSpendLedger({ pool, capMicros: start + room, now: () => clock.now });
		return { ledger, clock, spent: async () => (await totalOn(day)) - start };
	}

	async function reservation(id: string) {
		const { rows } = await pool.query("SELECT state, actual_micros FROM spend_reservations WHERE id = $1", [id]);
		return rows[0];
	}

	test("reserves up to the cap, and refuses a reservation past it without changing the total", async (t) => {
		const warnings = t.mock.method(console, "warn", () => undefined);
		const { ledger, spent } = await ledgerOn("2001-01-01", 1000);
		assert.match((await ledger.reserve(600)) ?? "", UUID);
		assert.equal(await ledger.reserve(401), undefined);
		assert.deepEqual(warnings.mock.calls.map((call) => call.arguments[0]), ["[spend] daily_spend_cap_reached"]);
		assert.equal(await spent(), 600);
		assert.match((await ledger.reserve(400)) ?? "", UUID);
		assert.equal(await spent(), 1000);
	});

	test("lets through only as many concurrent reservations as fit under the cap", async (t) => {
		t.mock.method(console, "warn", () => undefined);
		const { ledger, spent } = await ledgerOn("2001-01-02", 200);
		const ids = await Promise.all(Array.from({ length: 5 }, () => ledger.reserve(100)));
		assert.equal(ids.filter((id) => id !== undefined).length, 2);
		assert.equal(await spent(), 200);
	});

	test("settle replaces the reserved amount with the actual cost, lower or higher", async () => {
		const { ledger, spent } = await ledgerOn("2001-01-03");
		const lower = (await ledger.reserve(300)) ?? "";
		const higher = (await ledger.reserve(300)) ?? "";
		assert.equal(await ledger.settle(lower, 100), true);
		assert.equal(await spent(), 400);
		assert.equal(await ledger.settle(higher, 450), true);
		assert.equal(await spent(), 550);
	});

	test("closes a reservation only once, and release takes it off the total", async () => {
		const { ledger, spent } = await ledgerOn("2001-01-04");
		const settled = (await ledger.reserve(300)) ?? "";
		const released = (await ledger.reserve(300)) ?? "";
		assert.equal(await ledger.settle(settled, 100), true);
		assert.equal(await ledger.settle(settled, 200), false);
		assert.equal(await ledger.release(settled), false);
		assert.equal(await spent(), 400);
		assert.equal(await ledger.release(released), true);
		assert.equal(await ledger.settle(released, 50), false);
		assert.equal(await spent(), 100);
		assert.deepEqual(await reservation(settled), { state: "settled", actual_micros: "100" });
		assert.deepEqual(await reservation(released), { state: "released", actual_micros: "0" });
	});

	test("settles after midnight against the day the reservation was made", async () => {
		const { ledger, clock, spent } = await ledgerOn("2001-01-05");
		const id = (await ledger.reserve(300)) ?? "";
		clock.now = Date.parse("2001-01-06T00:00:01Z");
		assert.equal(await ledger.settle(id, 100), true);
		assert.equal(await spent(), 100);
		assert.equal(await totalOn("2001-01-06"), 0);
	});

	test("fails closed without throwing when the database is unreachable, logging only error names and codes", async (t) => {
		const errors = t.mock.method(console, "error", () => undefined);
		const unreachable = createPool("postgres://postgres:postgres@127.0.0.1:1/x");
		t.after(() => unreachable.end());
		const ledger = new PostgresSpendLedger({ pool: unreachable, capMicros: 1000 });
		assert.equal(await ledger.reserve(100), undefined);
		assert.equal(await ledger.settle("00000000-0000-0000-0000-000000000000", 100), false);
		assert.deepEqual(errors.mock.calls.map((call) => call.arguments), [
			["[spend] spend_store_unavailable", { name: "Error", code: "ECONNREFUSED" }],
			["[spend] spend_settle_failed", { name: "Error", code: "ECONNREFUSED" }],
		]);
	});

	test("concierge_app can read, add and update spend rows but not delete them", async () => {
		const { rows } = await pool.query<{ granted: string }>(
			`SELECT t || ' ' || p AS granted
			FROM unnest(ARRAY['spend_days', 'spend_reservations']) AS t,
				unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p
			WHERE has_table_privilege('concierge_app', t, p)`,
		);
		assert.deepEqual(rows.map((row) => row.granted).sort(), [
			"spend_days INSERT", "spend_days SELECT", "spend_days UPDATE",
			"spend_reservations INSERT", "spend_reservations SELECT", "spend_reservations UPDATE",
		]);
	});
});
