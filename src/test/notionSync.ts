// Runs against real Postgres: export DATABASE_URL and run `npm run migrate` first (see README).
// Each test uses new random page ids, so tests never see each other's rows.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test, type TestContext } from "node:test";
import { createPool } from "../db/pool.js";
import { runFaqSync, type SyncMode } from "../sync/notionSync.js";
import { FakeNotion, paragraph, toggle } from "./notionFake.js";

const databaseUrl = process.env["DATABASE_URL"];
const skip = databaseUrl ? false : "DATABASE_URL is not set: export it and run npm run migrate to run these tests";

describe("runFaqSync", { skip }, () => {
	const pool = createPool(databaseUrl ?? "");
	after(() => pool.end());

	/** Two fresh FAQ pages with a few answers, each block id unique to this test. */
	function setup(t: TestContext) {
		for (const level of ["info", "warn", "error"] as const) t.mock.method(console, level, () => undefined);
		const trainee = randomUUID();
		const volunteer = randomUUID();
		const id = (name: string) => `${trainee}-${name}`;
		const notion = new FakeNotion();
		notion.setPage(trainee, [
			[toggle("Are your courses free?", id("free")), [paragraph("Yes.")]],
			[toggle("Where are you?", id("where")), [paragraph("Glasgow and London.")]],
			[toggle("Can I pause?", id("pause")), [paragraph("Talk to us.")]],
		]);
		notion.setPage(volunteer, [[toggle("How do I volunteer?", id("volunteer")), [paragraph("Apply online.")]]], undefined, "Volunteer FAQ");
		const sync = (mode: SyncMode) =>
			runFaqSync({ pool, notion, mode, pages: [{ pageId: trainee, audience: "trainee" }, { pageId: volunteer, audience: "volunteer" }] });
		return { notion, trainee, volunteer, id, sync };
	}

	async function chunk(blockId: string) {
		const { rows } = await pool.query(
			`SELECT c.question, c.body, c.audience, c.active, c.version, c.content_hash, c.last_edited_time, c.retired_at, c.updated_at,
				s.notion_page_id, s.audience AS source_audience
			FROM chunks c JOIN sources s ON s.id = c.source_id WHERE c.notion_block_id = $1`,
			[blockId],
		);
		return rows[0];
	}

	/** What a retriever would find: active chunks whose words match. */
	async function retrievable(pageId: string, words: string): Promise<string[]> {
		const { rows } = await pool.query<{ notion_block_id: string }>(
			`SELECT c.notion_block_id FROM chunks c JOIN sources s ON s.id = c.source_id
			WHERE s.notion_page_id = $1 AND c.active AND c.tsv @@ plainto_tsquery('english', $2)`,
			[pageId, words],
		);
		return rows.map((row) => row.notion_block_id);
	}

	async function problems(runId: string | undefined) {
		const { rows } = await pool.query("SELECT notion_block_id, error FROM sync_page_errors WHERE sync_run_id = $1 ORDER BY id", [runId]);
		return rows.map((row) => ({ blockId: row.notion_block_id, error: row.error }));
	}

	/** Makes the last read look older than a minute, as it would be by the next scheduled run. */
	async function ageLastRead(pageId: string) {
		await pool.query("UPDATE sources SET fetched_at = fetched_at - interval '2 minutes' WHERE notion_page_id = $1", [pageId]);
	}

	test("stores every answer with its toggle block id, page, audience and last edited time, and records the run", async (t) => {
		const { trainee, volunteer, id, sync } = setup(t);
		const summary = await sync("full");
		assert.equal(summary.status, "succeeded");
		assert.equal(summary.activeAnswers, 4);
		assert.deepEqual(summary.pages.map((page) => [page.outcome, page.added]), [["synced", 3], ["synced", 1]]);

		const free = await chunk(id("free"));
		assert.equal(free.notion_page_id, trainee);
		assert.equal(free.audience, "trainee");
		assert.equal(free.question, "Are your courses free?");
		assert.equal(free.body, "Yes.");
		assert.equal(free.version, 1);
		assert.match(free.content_hash, /^[0-9a-f]{64}$/);
		assert.equal(free.last_edited_time.toISOString(), "2026-01-01T10:00:00.000Z");
		const volunteerChunk = await chunk(id("volunteer"));
		assert.equal(volunteerChunk.notion_page_id, volunteer);
		assert.equal(volunteerChunk.audience, "volunteer");

		const { rows } = await pool.query("SELECT mode, status, source_count, chunk_count, finished_at FROM sync_runs WHERE id = $1", [summary.runId]);
		assert.deepEqual({ ...rows[0], finished_at: rows[0].finished_at instanceof Date }, {
			mode: "full", status: "succeeded", source_count: 2, chunk_count: 4, finished_at: true,
		});
	});

	test("does not rewrite unchanged answers, and bumps the version of a changed one", async (t) => {
		const { notion, trainee, id, sync } = setup(t);
		await sync("full");
		const before = await chunk(id("free"));

		notion.setPage(trainee, [
			[toggle("Are your courses free?", id("free")), [paragraph("Yes.")]],
			[toggle("Where are you?", id("where")), [paragraph("Glasgow, London and Cape Town.", "2026-02-01T09:00:00.000Z")]],
			[toggle("Can I pause?", id("pause")), [paragraph("Talk to us.")]],
		], "2026-02-01T09:00:00.000Z");
		const summary = await sync("incremental");

		assert.deepEqual(summary.pages[0], { pageId: trainee, outcome: "synced", added: 0, changed: 1, unchanged: 2, retired: 0, problems: 0 });
		const after = await chunk(id("free"));
		assert.equal(after.updated_at.getTime(), before.updated_at.getTime(), "unchanged answer was rewritten");
		assert.equal(after.content_hash, before.content_hash);
		const where = await chunk(id("where"));
		assert.equal(where.version, 2);
		assert.equal(where.body, "Glasgow, London and Cape Town.");
	});

	test("an incremental run skips a page not edited since it was read, but a full run reads it", async (t) => {
		const { notion, trainee, volunteer, sync } = setup(t);
		await sync("full");
		await ageLastRead(trainee);
		await ageLastRead(volunteer);

		notion.calls.length = 0;
		const incremental = await sync("incremental");
		assert.deepEqual(incremental.pages.map((page) => page.outcome), ["unchanged", "unchanged"]);
		assert.deepEqual(notion.calls, [`page ${trainee}`, `page ${volunteer}`]);
		assert.equal(incremental.activeAnswers, 4);

		const full = await sync("full");
		assert.deepEqual(full.pages.map((page) => page.outcome), ["synced", "synced"]);
	});

	test("an incremental run rereads a page last read within a minute of its edit time", async (t) => {
		const { trainee, sync } = setup(t);
		await sync("full");
		// Notion's times are rounded to the minute: an edit later in that minute would have the same time.
		await pool.query("UPDATE sources SET fetched_at = last_edited_time + interval '30 seconds' WHERE notion_page_id = $1", [trainee]);
		const summary = await sync("incremental");
		assert.equal(summary.pages[0]?.outcome, "synced");
	});

	test("removed and emptied answers stop being retrievable after one sync, and empty answers are reported", async (t) => {
		const { notion, trainee, id, sync } = setup(t);
		await sync("full");
		assert.deepEqual(await retrievable(trainee, "pause"), [id("pause")]);

		notion.setPage(trainee, [
			[toggle("Are your courses free?", id("free")), [paragraph("Yes.")]],
			toggle("Where are you?", id("where")),
		], "2026-02-01T09:00:00.000Z");
		const summary = await sync("incremental");

		assert.equal(summary.status, "succeeded");
		assert.deepEqual(summary.pages[0], { pageId: trainee, outcome: "synced", added: 0, changed: 0, unchanged: 1, retired: 2, problems: 1 });
		assert.deepEqual(await retrievable(trainee, "pause"), []);
		assert.deepEqual(await retrievable(trainee, "Glasgow"), []);
		assert.deepEqual(await retrievable(trainee, "free"), [id("free")]);
		assert.ok((await chunk(id("pause"))).retired_at instanceof Date);
		assert.deepEqual(await problems(summary.runId), [{ blockId: id("where"), error: "empty_answer" }]);
	});

	test("an answer that comes back is active again", async (t) => {
		const { notion, trainee, id, sync } = setup(t);
		await sync("full");
		notion.setPage(trainee, [[toggle("Are your courses free?", id("free")), [paragraph("Yes.")]]], "2026-02-01T09:00:00.000Z");
		await sync("full");
		notion.setPage(trainee, [
			[toggle("Are your courses free?", id("free")), [paragraph("Yes.")]],
			[toggle("Can I pause?", id("pause")), [paragraph("Talk to us.")]],
		], "2026-02-02T09:00:00.000Z");
		await sync("full");
		const pause = await chunk(id("pause"));
		assert.equal(pause.active, true);
		assert.equal(pause.retired_at, null);
	});

	test("retires every answer on a page that is no longer shared, and reports it", async (t) => {
		const { notion, trainee, sync } = setup(t);
		await sync("full");
		notion.pages.delete(trainee);
		const summary = await sync("incremental");

		assert.equal(summary.status, "succeeded");
		assert.deepEqual(summary.pages[0], { pageId: trainee, outcome: "retired", added: 0, changed: 0, unchanged: 0, retired: 3, problems: 1 });
		assert.deepEqual(await retrievable(trainee, "free"), []);
		assert.deepEqual(await problems(summary.runId), [{ blockId: null, error: "page_not_shared" }]);
		const { rows } = await pool.query("SELECT status FROM sources WHERE notion_page_id = $1", [trainee]);
		assert.equal(rows[0].status, "retired");
	});

	test("a page with no toggles at all fails without retiring anything, and the run is partial", async (t) => {
		const { notion, trainee, sync } = setup(t);
		await sync("full");
		notion.setPage(trainee, [paragraph("The answers moved somewhere else.")], "2026-02-01T09:00:00.000Z");
		const summary = await sync("full");

		assert.equal(summary.status, "partial");
		assert.equal(summary.pages[0]?.outcome, "failed");
		assert.equal(summary.activeAnswers, 4);
		assert.deepEqual(await problems(summary.runId), [{ blockId: null, error: "SyncPageError: no_answer_toggles" }]);
		const { rows } = await pool.query("SELECT status, error FROM sync_runs WHERE id = $1", [summary.runId]);
		assert.deepEqual(rows[0], { status: "partial", error: "1 of 2 pages failed" });
	});

	test("skips the run when another sync holds the lock", async (t) => {
		const { sync } = setup(t);
		const other = await pool.connect();
		try {
			await other.query("SELECT pg_advisory_lock(42042)");
			const summary = await sync("incremental");
			assert.deepEqual(summary, { runId: undefined, status: "skipped", pages: [], activeAnswers: 0 });
		} finally {
			await other.query("SELECT pg_advisory_unlock(42042)");
			other.release();
		}
	});
});
