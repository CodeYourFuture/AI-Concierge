/**
 * Syncs the Trainee FAQ and Volunteer FAQ Notion pages into sources and chunks. Each page is written
 * in one transaction: its answers are upserted by toggle block id, answers whose content hash is
 * unchanged are left alone, and answers that were removed or emptied are retired. A page that is no
 * longer shared, or is in the trash, has all its answers retired.
 *
 * Incremental runs skip a page whose last_edited_time hasn't moved since it was last read; full runs
 * read every page. A Postgres advisory lock stops two runs overlapping.
 */
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { errorFields } from "../db/pool.js";
import { APPROVED_FAQ_CONTACTS, readFaqPage, type Audience, type FaqPageContent } from "./faqExtract.js";
import { NotionApiError, type NotionPage, type NotionReader } from "./notionClient.js";

export type SyncMode = "incremental" | "full";

export interface FaqPageConfig {
	readonly pageId: string;
	readonly audience: Audience;
}

export interface SyncOptions {
	readonly pool: Pool;
	readonly notion: NotionReader;
	readonly pages: readonly FaqPageConfig[];
	readonly mode: SyncMode;
	readonly allowlist?: ReadonlySet<string>;
}

export interface PageSummary {
	readonly pageId: string;
	/** synced: read and written. unchanged: skipped by an incremental run. retired: unshared or in the trash. */
	readonly outcome: "synced" | "unchanged" | "retired" | "failed";
	readonly added: number;
	readonly changed: number;
	readonly unchanged: number;
	readonly retired: number;
	readonly problems: number;
}

export interface SyncSummary {
	/** Undefined when the run was skipped. */
	readonly runId: string | undefined;
	/** skipped: another run held the lock. partial: some pages failed. failed: every page failed. */
	readonly status: "succeeded" | "partial" | "failed" | "skipped";
	readonly pages: readonly PageSummary[];
	/** Active Notion answers after the run. */
	readonly activeAnswers: number;
}

/** Any fixed number works, as long as nothing else in the database uses it. */
const SYNC_LOCK_KEY = 42_042;

/** Notion rounds last_edited_time down to the minute, so a page read in the same minute it was edited is read again. */
const EDIT_TIME_RESOLUTION_MS = 60_000;

export async function runFaqSync(options: SyncOptions): Promise<SyncSummary> {
	const { pool, mode } = options;
	const lockClient = await pool.connect();
	try {
		const { rows } = await lockClient.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1) AS locked", [SYNC_LOCK_KEY]);
		if (rows[0]?.locked !== true) {
			console.warn("[sync] already_running", { mode });
			return { runId: undefined, status: "skipped", pages: [], activeAnswers: 0 };
		}
		try {
			return await runLocked(options);
		} finally {
			await lockClient.query("SELECT pg_advisory_unlock($1)", [SYNC_LOCK_KEY]);
		}
	} finally {
		lockClient.release();
	}
}

async function runLocked({ pool, notion, pages, mode, allowlist = APPROVED_FAQ_CONTACTS }: SyncOptions): Promise<SyncSummary> {
	const run = await pool.query<{ id: string }>("INSERT INTO sync_runs (mode) VALUES ($1) RETURNING id", [mode]);
	const runId = run.rows[0]?.id ?? "";
	console.info("[sync] run_started", { runId, mode });
	try {
		return await syncPages(pool, notion, runId, pages, mode, allowlist);
	} catch (error) {
		// Only the bookkeeping can get here, e.g. the database went away. Best effort: the run is marked failed.
		console.error("[sync] run_failed", { runId, ...errorFields(error) });
		await pool
			.query("UPDATE sync_runs SET finished_at = now(), status = 'failed', error = $2 WHERE id = $1", [runId, failureText(error)])
			.catch(() => undefined);
		throw error;
	}
}

async function syncPages(
	pool: Pool,
	notion: NotionReader,
	runId: string,
	pages: readonly FaqPageConfig[],
	mode: SyncMode,
	allowlist: ReadonlySet<string>,
): Promise<SyncSummary> {
	const summaries: PageSummary[] = [];
	for (const page of pages) {
		try {
			summaries.push(await syncPage(pool, notion, runId, page, mode, allowlist));
		} catch (error) {
			console.error("[sync] page_failed", { runId, pageId: page.pageId, ...errorFields(error) });
			await recordProblem(pool, runId, page.pageId, null, failureText(error));
			summaries.push({ pageId: page.pageId, outcome: "failed", added: 0, changed: 0, unchanged: 0, retired: 0, problems: 0 });
		}
	}

	const failed = summaries.filter((summary) => summary.outcome === "failed").length;
	const status = failed === 0 ? "succeeded" : failed === summaries.length ? "failed" : "partial";
	const { rows } = await pool.query<{ count: string }>(
		`SELECT count(*) FROM chunks c JOIN sources s ON s.id = c.source_id
		WHERE c.active AND s.kind = 'notion' AND s.notion_page_id = ANY($1)`,
		[pages.map((page) => page.pageId)],
	);
	const activeAnswers = Number(rows[0]?.count ?? 0);
	await pool.query(
		`UPDATE sync_runs SET finished_at = now(), status = $2, source_count = $3, chunk_count = $4, error = $5 WHERE id = $1`,
		[runId, status, summaries.length - failed, activeAnswers, failed === 0 ? null : `${failed} of ${summaries.length} pages failed`],
	);
	console.info("[sync] run_finished", { runId, mode, status, activeAnswers });
	return { runId, status, pages: summaries, activeAnswers };
}

interface SourceRow {
	id: string;
	last_edited_time: Date | null;
	fetched_at: Date | null;
	status: "active" | "retired";
}

async function syncPage(
	pool: Pool,
	notion: NotionReader,
	runId: string,
	{ pageId, audience }: FaqPageConfig,
	mode: SyncMode,
	allowlist: ReadonlySet<string>,
): Promise<PageSummary> {
	const { rows } = await pool.query<SourceRow>(
		"SELECT id, last_edited_time, fetched_at, status FROM sources WHERE notion_page_id = $1",
		[pageId],
	);
	const source = rows[0];

	let page: NotionPage;
	try {
		page = await notion.getPage(pageId);
	} catch (error) {
		// 404 is Notion's answer both for a deleted page and for one no longer shared with the integration.
		if (error instanceof NotionApiError && error.status === 404) return retirePage(pool, runId, pageId, source, "page_not_shared");
		throw error;
	}
	if (page.in_trash === true || page.archived === true) return retirePage(pool, runId, pageId, source, "page_in_trash");

	if (mode === "incremental" && isUnchanged(source, page)) {
		return { pageId, outcome: "unchanged", added: 0, changed: 0, unchanged: 0, retired: 0, problems: 0 };
	}

	const content = await readFaqPage(notion, pageId, audience, allowlist);
	// No toggles at all is far more likely a broken page than a page with no answers, so nothing is retired.
	if (content.answers.length === 0 && content.problems.length === 0) throw new SyncPageError("no_answer_toggles");

	const summary = await writePage(pool, runId, page, audience, content);
	for (const answer of content.answers) {
		if (answer.redacted.length > 0) console.warn("[sync] answer_redacted", { pageId, blockId: answer.blockId, categories: answer.redacted });
	}
	for (const problem of content.problems) {
		console.warn(`[sync] ${problem.error}`, { pageId, blockId: problem.blockId });
	}
	console.info("[sync] page_synced", { runId, ...summary });
	return summary;
}

/** True when the page hasn't been edited since it was last read, allowing for Notion's minute-rounded times. */
function isUnchanged(source: SourceRow | undefined, page: NotionPage): boolean {
	if (source?.status !== "active" || source.last_edited_time === null || source.fetched_at === null) return false;
	const stored = source.last_edited_time.getTime();
	return Date.parse(page.last_edited_time) === stored && source.fetched_at.getTime() >= stored + EDIT_TIME_RESOLUTION_MS;
}

async function writePage(
	pool: Pool,
	runId: string,
	page: NotionPage,
	audience: Audience,
	{ answers, problems }: FaqPageContent,
): Promise<PageSummary> {
	const pageHash = createHash("sha256").update(answers.map((answer) => answer.contentHash).sort().join("\n")).digest("hex");
	return transaction(pool, async (client) => {
		const source = await client.query<{ id: string }>(
			`INSERT INTO sources (kind, url, title, audience, notion_page_id, last_edited_time, content_hash, fetched_at, status)
			VALUES ('notion', $2, $3, $4, $1, $5, $6, now(), 'active')
			ON CONFLICT (notion_page_id) DO UPDATE SET
				url = EXCLUDED.url, title = EXCLUDED.title, audience = EXCLUDED.audience,
				last_edited_time = EXCLUDED.last_edited_time, content_hash = EXCLUDED.content_hash,
				fetched_at = now(), status = 'active', updated_at = now()
			RETURNING id`,
			[page.id, page.url, pageTitle(page), audience, page.last_edited_time, pageHash],
		);
		const sourceId = source.rows[0]?.id ?? "";

		const existing = await client.query<{ notion_block_id: string; content_hash: string | null; active: boolean }>(
			"SELECT notion_block_id, content_hash, active FROM chunks WHERE notion_block_id = ANY($1)",
			[answers.map((answer) => answer.blockId)],
		);
		const before = new Map(existing.rows.map((row) => [row.notion_block_id, row]));

		let added = 0;
		let changed = 0;
		for (const answer of answers) {
			const old = before.get(answer.blockId);
			if (old === undefined) added += 1;
			else if (old.content_hash !== answer.contentHash || !old.active) changed += 1;
			// The version goes up only when the content changes. The WHERE skips the write when nothing changed.
			await client.query(
				`INSERT INTO chunks (source_id, notion_block_id, section, question, body, audience, last_edited_time, content_hash)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
				ON CONFLICT (notion_block_id) DO UPDATE SET
					source_id = EXCLUDED.source_id, section = EXCLUDED.section, question = EXCLUDED.question,
					body = EXCLUDED.body, audience = EXCLUDED.audience, last_edited_time = EXCLUDED.last_edited_time,
					version = chunks.version + (chunks.content_hash IS DISTINCT FROM EXCLUDED.content_hash)::int,
					content_hash = EXCLUDED.content_hash, active = true, retired_at = NULL, updated_at = now()
				WHERE chunks.content_hash IS DISTINCT FROM EXCLUDED.content_hash
					OR NOT chunks.active
					OR chunks.source_id <> EXCLUDED.source_id
					OR chunks.last_edited_time IS DISTINCT FROM EXCLUDED.last_edited_time`,
				[sourceId, answer.blockId, answer.section, answer.question, answer.body, audience, answer.lastEditedTime, answer.contentHash],
			);
		}

		// Removed and emptied answers: everything on this page that wasn't just written.
		const retired = await client.query(
			`UPDATE chunks SET active = false, retired_at = now(), updated_at = now()
			WHERE source_id = $1 AND active AND notion_block_id <> ALL($2)`,
			[sourceId, answers.map((answer) => answer.blockId)],
		);
		for (const problem of problems) await recordProblem(client, runId, page.id, problem.blockId, problem.error);

		return {
			pageId: page.id,
			outcome: "synced" as const,
			added,
			changed,
			unchanged: answers.length - added - changed,
			retired: retired.rowCount ?? 0,
			problems: problems.length,
		};
	});
}

async function retirePage(
	pool: Pool,
	runId: string,
	pageId: string,
	source: SourceRow | undefined,
	reason: "page_not_shared" | "page_in_trash",
): Promise<PageSummary> {
	console.warn(`[sync] ${reason}`, { runId, pageId });
	const retired = source === undefined ? 0 : await transaction(pool, async (client) => {
		await client.query("UPDATE sources SET status = 'retired', updated_at = now() WHERE id = $1", [source.id]);
		const result = await client.query(
			"UPDATE chunks SET active = false, retired_at = now(), updated_at = now() WHERE source_id = $1 AND active",
			[source.id],
		);
		return result.rowCount ?? 0;
	});
	await recordProblem(pool, runId, pageId, null, reason);
	return { pageId, outcome: "retired", added: 0, changed: 0, unchanged: 0, retired, problems: 1 };
}

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
	const client = await pool.connect();
	try {
		await client.query("BEGIN");
		const result = await work(client);
		await client.query("COMMIT");
		return result;
	} catch (error) {
		await client.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		client.release();
	}
}

async function recordProblem(
	db: Pick<Pool, "query">,
	runId: string,
	pageId: string,
	blockId: string | null,
	error: string,
): Promise<void> {
	await db.query(
		"INSERT INTO sync_page_errors (sync_run_id, notion_page_id, notion_block_id, error) VALUES ($1, $2, $3, $4)",
		[runId, pageId, blockId, error],
	);
}

/** A page-level problem found by the sync itself, not by Notion or Postgres. */
class SyncPageError extends Error {
	public override readonly name = "SyncPageError";
	public readonly code: string;
	public constructor(code: string) {
		super(code);
		this.code = code;
	}
}

/** What is stored about a failure: the error's name and code, never its message. */
function failureText(error: unknown): string {
	const { name, code } = errorFields(error);
	return code === undefined ? name : `${name}: ${code}`;
}

/** The page's title property as text. */
function pageTitle(page: NotionPage): string {
	for (const property of Object.values(page.properties)) {
		const value = property as { type?: unknown; title?: unknown };
		if (value.type === "title" && Array.isArray(value.title)) {
			const title = (value.title as { plain_text?: unknown }[])
				.map((item) => (typeof item.plain_text === "string" ? item.plain_text : ""))
				.join("")
				.trim();
			if (title !== "") return title;
		}
	}
	return "Untitled";
}
