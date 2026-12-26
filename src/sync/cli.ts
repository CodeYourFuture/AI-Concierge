/**
 * `npm run sync` (incremental) or `npm run sync -- --full`. Run every 30 minutes and nightly by
 * Coolify scheduled tasks; see "Notion sync" in the README.
 * Exit codes: 0 succeeded or skipped, 1 failed or misconfigured, 2 partial (some pages failed).
 */
import "dotenv/config";
import { loadConfig } from "../config.js";
import { createPool } from "../db/pool.js";
import { NotionHttpClient } from "./notionClient.js";
import { runFaqSync, type SyncMode } from "./notionSync.js";

const config = loadConfig();
const mode: SyncMode = process.argv.includes("--full") ? "full" : "incremental";

const required = {
	DATABASE_URL: config.DATABASE_URL,
	NOTION_TOKEN: config.NOTION_TOKEN,
	NOTION_TRAINEE_FAQ_PAGE_ID: config.NOTION_TRAINEE_FAQ_PAGE_ID,
	NOTION_VOLUNTEER_FAQ_PAGE_ID: config.NOTION_VOLUNTEER_FAQ_PAGE_ID,
};
const missing = Object.entries(required).filter(([, value]) => value === undefined).map(([name]) => name);
if (missing.length > 0) {
	console.error(`[sync] not_configured: set ${missing.join(", ")}`);
	process.exit(1);
}

const pool = createPool(required.DATABASE_URL ?? "");
try {
	const summary = await runFaqSync({
		pool,
		notion: new NotionHttpClient({ token: required.NOTION_TOKEN ?? "" }),
		pages: [
			{ pageId: required.NOTION_TRAINEE_FAQ_PAGE_ID ?? "", audience: "trainee" },
			{ pageId: required.NOTION_VOLUNTEER_FAQ_PAGE_ID ?? "", audience: "volunteer" },
		],
		mode,
	});
	console.table(summary.pages);
	process.exitCode = summary.status === "failed" ? 1 : summary.status === "partial" ? 2 : 0;
} catch {
	// runFaqSync has already logged the error's name and code.
	process.exitCode = 1;
} finally {
	await pool.end();
}
