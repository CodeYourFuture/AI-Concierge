import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_LIVE_WEBSITE_URLS, DEFAULT_LLM_MODEL, loadConfig } from "../config.js";

test("uses safe defaults when nothing is set", () => {
	const config = loadConfig({});
	assert.equal(config.PORT, 3000);
	assert.equal(config.GEMINI_API_KEY, undefined);
	assert.equal(config.LLM_PROVIDER, "gemini");
	assert.equal(config.LLM_MODEL, DEFAULT_LLM_MODEL);
	assert.equal(config.LLM_REASONING_EFFORT, undefined);
	assert.deepEqual(config.LIVE_WEBSITE_URLS, ["https://codeyourfuture.io/train-with-us/"]);
	assert.equal(config.DAILY_SPEND_CAP_USD, 5);
	assert.equal(config.MODEL_INPUT_USD_PER_MTOK, 1.5);
	assert.equal(config.MODEL_OUTPUT_USD_PER_MTOK, 7.5);
	assert.deepEqual(config.warnings, []);
});

test("treats empty values from .env as not set", () => {
	const config = loadConfig({ GEMINI_API_KEY: "  ", LLM_MODEL: "", LIVE_WEBSITE_URLS: "" });
	assert.equal(config.GEMINI_API_KEY, undefined);
	assert.equal(config.LLM_MODEL, DEFAULT_LLM_MODEL);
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
		LLM_MODEL: "gemini-other",
		LLM_REASONING_EFFORT: "high",
		LIVE_WEBSITE_URLS: "https://codeyourfuture.io/a/, ,https://codeyourfuture.io/b/",
	});
	assert.equal(config.PORT, 8080);
	assert.equal(config.GEMINI_API_KEY, "key-123");
	assert.equal(config.LLM_MODEL, "gemini-other");
	assert.equal(config.LLM_REASONING_EFFORT, "high");
	assert.deepEqual(config.LIVE_WEBSITE_URLS, ["https://codeyourfuture.io/a/", "https://codeyourfuture.io/b/"]);
});

test("fails fast with a clear message for a bad port", () => {
	assert.throws(() => loadConfig({ PORT: "abc" }), /Invalid environment configuration:\n {2}- PORT:/);
	assert.throws(() => loadConfig({ PORT: "70000" }), /PORT/);
});

test("reads the spend cap and prices, and fails fast on a bad one", () => {
	const config = loadConfig({ DAILY_SPEND_CAP_USD: " 2.5 ", MODEL_INPUT_USD_PER_MTOK: "0", MODEL_OUTPUT_USD_PER_MTOK: "10" });
	assert.deepEqual([config.DAILY_SPEND_CAP_USD, config.MODEL_INPUT_USD_PER_MTOK, config.MODEL_OUTPUT_USD_PER_MTOK], [2.5, 0, 10]);
	const cases = [
		["DAILY_SPEND_CAP_USD", "0"],
		["DAILY_SPEND_CAP_USD", "abc"],
		["MODEL_INPUT_USD_PER_MTOK", "-1"],
		["MODEL_OUTPUT_USD_PER_MTOK", "-0.5"],
	] as const;
	for (const [name, value] of cases) {
		assert.throws(() => loadConfig({ [name]: value }), new RegExp(`- ${name}:`), `${name}=${value}`);
	}
});

test("new names win over old ones, and the old ones are ignored with a warning", () => {
	const config = loadConfig({
		LLM_MODEL: "gemini-new",
		GEMINI_MODEL: "gemini-old",
		MODEL_INPUT_USD_PER_MTOK: "2",
		GEMINI_INPUT_USD_PER_MTOK: "9",
	});
	assert.equal(config.LLM_MODEL, "gemini-new");
	assert.equal(config.MODEL_INPUT_USD_PER_MTOK, 2);
	assert.equal(config.warnings.filter((warning) => warning.includes("is ignored because")).length, 2);
});

test("old names still work for one release, with a deprecation warning", () => {
	const config = loadConfig({
		GEMINI_MODEL: "gemini-old",
		GEMINI_INPUT_USD_PER_MTOK: "3",
		GEMINI_OUTPUT_USD_PER_MTOK: "4",
	});
	assert.equal(config.LLM_MODEL, "gemini-old");
	assert.deepEqual([config.MODEL_INPUT_USD_PER_MTOK, config.MODEL_OUTPUT_USD_PER_MTOK], [3, 4]);
	assert.equal(config.warnings.filter((warning) => warning.includes("is deprecated")).length, 3);
});

test("old names get the same checks as new ones", () => {
	assert.throws(() => loadConfig({ GEMINI_MODEL: "gemini-flash-latest" }), /- LLM_MODEL:/);
	assert.throws(() => loadConfig({ GEMINI_INPUT_USD_PER_MTOK: "-1" }), /- MODEL_INPUT_USD_PER_MTOK:/);
});

test("a preview or experimental model is allowed, with a start-up warning", () => {
	for (const model of ["gemini-3.1-pro-preview", "gemini-2.0-flash-exp"]) {
		const config = loadConfig({ LLM_MODEL: model });
		assert.equal(config.LLM_MODEL, model);
		assert.equal(config.warnings.some((warning) => warning.includes("preview or experimental")), true, model);
	}
});

test("fails fast on a model that isn't a pinned Gemini code, or a provider or effort that isn't allowed", () => {
	const cases = [
		["LLM_MODEL", "gemini-flash-latest"],
		["LLM_MODEL", "gemini-3.8-flash-latest"],
		["LLM_MODEL", "claude-haiku-5-5"],
		["LLM_MODEL", "gpt-4o"],
		["LLM_PROVIDER", "anthropic"],
		["LLM_PROVIDER", "openai"],
		["LLM_REASONING_EFFORT", "extreme"],
		["LLM_REASONING_EFFORT", "minimal"],
		["LLM_REASONING_EFFORT", "LOW"],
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
