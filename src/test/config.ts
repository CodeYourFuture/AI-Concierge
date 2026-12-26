import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_GEMINI_MODEL, DEFAULT_LIVE_WEBSITE_URLS, loadConfig } from "../config.js";

test("uses safe defaults when nothing is set", () => {
	const config = loadConfig({});
	assert.equal(config.PORT, 3000);
	assert.equal(config.GEMINI_API_KEY, undefined);
	assert.equal(config.GEMINI_MODEL, DEFAULT_GEMINI_MODEL);
	assert.deepEqual(config.LIVE_WEBSITE_URLS, ["https://codeyourfuture.io/train-with-us/"]);
	assert.equal(config.DAILY_SPEND_CAP_USD, 5);
	assert.equal(config.GEMINI_INPUT_USD_PER_MTOK, 1.5);
	assert.equal(config.GEMINI_OUTPUT_USD_PER_MTOK, 7.5);
});

test("treats empty values from .env as not set", () => {
	const config = loadConfig({ GEMINI_API_KEY: "  ", GEMINI_MODEL: "", LIVE_WEBSITE_URLS: "" });
	assert.equal(config.GEMINI_API_KEY, undefined);
	assert.equal(config.GEMINI_MODEL, DEFAULT_GEMINI_MODEL);
	assert.deepEqual(config.LIVE_WEBSITE_URLS, DEFAULT_LIVE_WEBSITE_URLS);
});

test("treats an empty PORT from .env as not set", () => {
	assert.equal(loadConfig({ PORT: "" }).PORT, 3000);
	assert.equal(loadConfig({ PORT: "   " }).PORT, 3000);
});

test("reads and tidies real values", () => {
	const config = loadConfig({
		PORT: "8080",
		GEMINI_API_KEY: " key-123 ",
		GEMINI_MODEL: "gemini-other",
		LIVE_WEBSITE_URLS: "https://codeyourfuture.io/a/, ,https://codeyourfuture.io/b/",
	});
	assert.equal(config.PORT, 8080);
	assert.equal(config.GEMINI_API_KEY, "key-123");
	assert.equal(config.GEMINI_MODEL, "gemini-other");
	assert.deepEqual(config.LIVE_WEBSITE_URLS, ["https://codeyourfuture.io/a/", "https://codeyourfuture.io/b/"]);
});

test("fails fast with a clear message for a bad port", () => {
	assert.throws(() => loadConfig({ PORT: "abc" }), /Invalid environment configuration:\n {2}- PORT:/);
	assert.throws(() => loadConfig({ PORT: "70000" }), /PORT/);
});

test("reads the spend cap and prices, and fails fast on a bad one", () => {
	const config = loadConfig({ DAILY_SPEND_CAP_USD: " 2.5 ", GEMINI_INPUT_USD_PER_MTOK: "0", GEMINI_OUTPUT_USD_PER_MTOK: "10" });
	assert.deepEqual([config.DAILY_SPEND_CAP_USD, config.GEMINI_INPUT_USD_PER_MTOK, config.GEMINI_OUTPUT_USD_PER_MTOK], [2.5, 0, 10]);
	const cases = [
		["DAILY_SPEND_CAP_USD", "0"],
		["DAILY_SPEND_CAP_USD", "abc"],
		["GEMINI_INPUT_USD_PER_MTOK", "-1"],
		["GEMINI_OUTPUT_USD_PER_MTOK", "-0.5"],
	] as const;
	for (const [name, value] of cases) {
		assert.throws(() => loadConfig({ [name]: value }), new RegExp(`- ${name}:`), `${name}=${value}`);
	}
});

test("reads DATABASE_URL and treats empty as not set", () => {
	assert.equal(loadConfig({}).DATABASE_URL, undefined);
	assert.equal(loadConfig({ DATABASE_URL: " " }).DATABASE_URL, undefined);
	assert.equal(
		loadConfig({ DATABASE_URL: "postgres://u:p@db:5432/x" }).DATABASE_URL,
		"postgres://u:p@db:5432/x",
	);
});

test("rate limits default to 20 a minute and 300 a day with no trusted proxies, and TRUSTED_PROXIES is a list", () => {
	for (const env of [{}, { RATE_LIMIT_PER_MIN: "", RATE_LIMIT_PER_DAY: " ", TRUSTED_PROXIES: "" }]) {
		const config = loadConfig(env);
		assert.deepEqual([config.RATE_LIMIT_PER_MIN, config.RATE_LIMIT_PER_DAY, config.TRUSTED_PROXIES], [20, 300, []]);
	}
	const config = loadConfig({
		RATE_LIMIT_PER_MIN: "5",
		RATE_LIMIT_PER_DAY: "50",
		TRUSTED_PROXIES: " 10.0.0.1, ,10.0.0.0/8,2001:db8::/32 ",
	});
	assert.deepEqual(
		[config.RATE_LIMIT_PER_MIN, config.RATE_LIMIT_PER_DAY, config.TRUSTED_PROXIES],
		[5, 50, ["10.0.0.1", "10.0.0.0/8", "2001:db8::/32"]],
	);
});

test("fails fast on a bad rate limit or trusted proxy", () => {
	const cases = [
		["RATE_LIMIT_PER_MIN", "0"],
		["RATE_LIMIT_PER_MIN", "2.5"],
		["RATE_LIMIT_PER_DAY", "-1"],
		["RATE_LIMIT_PER_DAY", "lots"],
		["TRUSTED_PROXIES", "10.0.0.1, proxy.internal"],
		["TRUSTED_PROXIES", "10.0.0.0/33"],
		["TRUSTED_PROXIES", "2001:db8::/129"],
		["TRUSTED_PROXIES", "10.0.0.0/8/8"],
	] as const;
	for (const [name, value] of cases) {
		assert.throws(() => loadConfig({ [name]: value }), new RegExp(`- ${name}:`), `${name}=${value}`);
	}
});
test("reads a Notion FAQ page id from a dashed id, a bare id or a page URL", () => {
	const dashed = "1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d";
	for (const value of [
		dashed,
		dashed.replace(/-/g, "").toUpperCase(),
		"https://www.notion.so/codeyourfuture/Cafe-Bed-FAQ-1a2b3c4d5e6f4a8b9c0d1e2f3a4b5c6d?pvs=4",
		"https://codeyourfuture.notion.site/1a2b3c4d5e6f4a8b9c0d1e2f3a4b5c6d#abcdef0123456789abcdef0123456789",
	]) {
		assert.equal(loadConfig({ NOTION_TRAINEE_FAQ_PAGE_ID: value }).NOTION_TRAINEE_FAQ_PAGE_ID, dashed, value);
	}
	assert.equal(loadConfig({ NOTION_VOLUNTEER_FAQ_PAGE_ID: " " }).NOTION_VOLUNTEER_FAQ_PAGE_ID, undefined);
	assert.throws(() => loadConfig({ NOTION_VOLUNTEER_FAQ_PAGE_ID: "Volunteer FAQ" }), /- NOTION_VOLUNTEER_FAQ_PAGE_ID:/);
});
