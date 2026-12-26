import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { NOTION_VERSION, NotionApiError, NotionHttpClient } from "../sync/notionClient.js";

const TOKEN = "ntn_secret_token_value";

/** A fetch that answers from `responses` in order and records each request. */
function fakeFetch(responses: (() => Response)[]) {
	const requests: { url: string; headers: Record<string, string> }[] = [];
	const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		requests.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } });
		const next = responses.shift();
		if (next === undefined) throw new Error("no more responses");
		return next();
	}) as typeof globalThis.fetch;
	return { fetch, requests };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => () =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function client(fetch: typeof globalThis.fetch, sleeps: number[] = []) {
	return new NotionHttpClient({ token: TOKEN, fetch, minIntervalMs: 0, sleep: async (ms) => void sleeps.push(ms) });
}

describe("NotionHttpClient", () => {
	test("lists every child block across result pages, with the token and API version", async () => {
		const { fetch, requests } = fakeFetch([
			json(200, { results: [{ id: "a" }, { id: "b" }], has_more: true, next_cursor: "cur/1" }),
			json(200, { results: [{ id: "c" }], has_more: false, next_cursor: null }),
		]);
		const blocks = await client(fetch).listChildren("page-1");
		assert.deepEqual(blocks.map((b) => b.id), ["a", "b", "c"]);
		assert.deepEqual(requests.map((r) => r.url), [
			"https://api.notion.com/v1/blocks/page-1/children?page_size=100",
			"https://api.notion.com/v1/blocks/page-1/children?page_size=100&start_cursor=cur%2F1",
		]);
		assert.equal(requests[0]?.headers["authorization"], `Bearer ${TOKEN}`);
		assert.equal(requests[0]?.headers["notion-version"], NOTION_VERSION);
	});

	test("waits for Retry-After on 429 and retries 5xx with backoff", async () => {
		const sleeps: number[] = [];
		const { fetch } = fakeFetch([
			json(429, { code: "rate_limited" }, { "retry-after": "2" }),
			json(502, { code: "internal_server_error" }),
			json(200, { id: "page-1" }),
		]);
		assert.equal((await client(fetch, sleeps).getPage("page-1")).id, "page-1");
		assert.deepEqual(sleeps, [2000, 1000]);
	});

	test("throws NotionApiError with Notion's code, and never puts the token in the error", async () => {
		const { fetch } = fakeFetch([json(404, { code: "object_not_found", message: "Could not find page" })]);
		const error = await client(fetch).getPage("page-1").catch((caught: unknown) => caught);
		assert.ok(error instanceof NotionApiError);
		assert.equal(error.status, 404);
		assert.equal(error.code, "object_not_found");
		assert.doesNotMatch(`${error.message} ${error.stack}`, new RegExp(TOKEN));
	});

	test("gives up after maxRetries", async () => {
		const { fetch, requests } = fakeFetch(Array.from({ length: 5 }, () => json(503, { code: "service_unavailable" })));
		await assert.rejects(client(fetch).getPage("p"), { name: "NotionApiError", status: 503, code: "service_unavailable" });
		assert.equal(requests.length, 5);
	});

	test("spaces requests minIntervalMs apart, even when they are made at once", async () => {
		const sleeps: number[] = [];
		const { fetch } = fakeFetch([json(200, { id: "1" }), json(200, { id: "2" }), json(200, { id: "3" })]);
		const notion = new NotionHttpClient({ token: TOKEN, fetch, minIntervalMs: 1000, sleep: async (ms) => void sleeps.push(ms) });
		await Promise.all([notion.getPage("1"), notion.getPage("2"), notion.getPage("3")]);
		assert.equal(sleeps.length, 2);
		assert.ok(sleeps[0]! > 900 && sleeps[1]! > 1900, `sleeps were ${sleeps.join(", ")}`);
	});
});
