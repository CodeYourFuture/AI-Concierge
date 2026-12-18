import assert from "node:assert/strict";
import test from "node:test";
import {
	DEFAULT_GEMINI_MODEL,
	DEFAULT_LIVE_WEBSITE_URLS,
	loadConfig,
	OUTPUT_SAFETY_FACTOR,
} from "../config.js";

test("uses safe defaults when nothing is set", () => {
	const config = loadConfig({});
	assert.equal(config.PORT, 3000);
	assert.equal(config.GEMINI_API_KEY, undefined);
	assert.equal(config.GEMINI_MODEL, DEFAULT_GEMINI_MODEL);
	assert.deepEqual(config.LIVE_WEBSITE_URLS, ["https://codeyourfuture.io/train-with-us/"]);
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

const LIMIT_SETTINGS = [
	"RATE_LIMIT_PER_MIN",
	"RATE_LIMIT_PER_DAY",
	"TRUSTED_PROXIES",
	"DAILY_SPEND_CAP_USD",
	"GEMINI_INPUT_USD_PER_MTOK",
	"GEMINI_OUTPUT_USD_PER_MTOK",
	"SPEND_STATE_FILE",
] as const;

test("uses safe defaults for rate limits and the spend cap", () => {
	const config = loadConfig({});
	assert.equal(config.RATE_LIMIT_PER_MIN, 20);
	assert.equal(config.RATE_LIMIT_PER_DAY, 300);
	assert.deepEqual(config.TRUSTED_PROXIES, [], "no proxies are trusted, so X-Forwarded-For is ignored");
	assert.equal(config.DAILY_SPEND_CAP_USD, 5);
	assert.equal(config.GEMINI_INPUT_USD_PER_MTOK, 1.5);
	assert.equal(config.GEMINI_OUTPUT_USD_PER_MTOK, 7.5);
	assert.equal(config.SPEND_STATE_FILE, undefined);
	assert.equal(OUTPUT_SAFETY_FACTOR, 2);
});

test("treats empty rate-limit and spend values from .env as not set", () => {
	const empty = Object.fromEntries(LIMIT_SETTINGS.map((name) => [name, ""]));
	const blank = Object.fromEntries(LIMIT_SETTINGS.map((name) => [name, "   "]));
	const defaults = loadConfig({});
	for (const env of [empty, blank]) {
		const config = loadConfig(env);
		for (const name of LIMIT_SETTINGS) {
			assert.deepEqual(config[name], defaults[name], `${name} should fall back to its default`);
		}
	}
});

test("reads and tidies real rate-limit and spend values", () => {
	const config = loadConfig({
		RATE_LIMIT_PER_MIN: " 5 ",
		RATE_LIMIT_PER_DAY: "50",
		TRUSTED_PROXIES: "10.0.0.0/8,198.51.100.0/24",
		DAILY_SPEND_CAP_USD: "0.01",
		GEMINI_INPUT_USD_PER_MTOK: "0",
		GEMINI_OUTPUT_USD_PER_MTOK: "15",
		SPEND_STATE_FILE: " /app/data/spend.json ",
	});
	assert.equal(config.RATE_LIMIT_PER_MIN, 5);
	assert.equal(config.RATE_LIMIT_PER_DAY, 50);
	assert.deepEqual(config.TRUSTED_PROXIES, ["10.0.0.0/8", "198.51.100.0/24"]);
	assert.equal(config.DAILY_SPEND_CAP_USD, 0.01);
	assert.equal(config.GEMINI_INPUT_USD_PER_MTOK, 0);
	assert.equal(config.GEMINI_OUTPUT_USD_PER_MTOK, 15);
	assert.equal(config.SPEND_STATE_FILE, "/app/data/spend.json");
});

test("rejects invalid rate limits", () => {
	for (const name of ["RATE_LIMIT_PER_MIN", "RATE_LIMIT_PER_DAY"]) {
		for (const value of ["0", "-1", "1.5", "abc"]) {
			assert.throws(
				() => loadConfig({ [name]: value }),
				new RegExp(`- ${name}:`),
				`${name}=${value} should be rejected`,
			);
		}
	}
});

test("rejects a zero, negative or non-numeric daily spend cap", () => {
	for (const value of ["0", "-5", "abc", "Infinity", "NaN"]) {
		assert.throws(
			() => loadConfig({ DAILY_SPEND_CAP_USD: value }),
			/- DAILY_SPEND_CAP_USD:/,
			`DAILY_SPEND_CAP_USD=${value} should be rejected`,
		);
	}
});

test("rejects negative or non-numeric token prices", () => {
	for (const name of ["GEMINI_INPUT_USD_PER_MTOK", "GEMINI_OUTPUT_USD_PER_MTOK"]) {
		for (const value of ["-0.1", "abc"]) {
			assert.throws(() => loadConfig({ [name]: value }), new RegExp(`- ${name}:`));
		}
	}
});

test("rejects a relative SPEND_STATE_FILE path", () => {
	for (const value of ["spend.json", "./data/spend.json", "../spend.json"]) {
		assert.throws(
			() => loadConfig({ SPEND_STATE_FILE: value }),
			/- SPEND_STATE_FILE: must be an absolute path/,
			`SPEND_STATE_FILE=${value} should be rejected`,
		);
	}
});

test("lists every bad limit setting in one error", () => {
	assert.throws(
		() => loadConfig({ DAILY_SPEND_CAP_USD: "0", TRUSTED_PROXIES: "abc", SPEND_STATE_FILE: "spend.json" }),
		(error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, /DAILY_SPEND_CAP_USD/);
			assert.match(error.message, /TRUSTED_PROXIES/);
			assert.match(error.message, /SPEND_STATE_FILE/);
			return true;
		},
	);
});

test("reads TRUSTED_PROXIES as IP addresses and CIDR ranges", () => {
	assert.deepEqual(
		loadConfig({ TRUSTED_PROXIES: " 10.0.0.0/8 , 2001:db8::/32,, 198.51.100.20 " }).TRUSTED_PROXIES,
		["10.0.0.0/8", "2001:db8::/32", "198.51.100.20"],
	);
});

test("rejects TRUSTED_PROXIES entries that are not IPs or CIDR ranges", () => {
	for (const value of ["abc", "10.0.0.0/33", "::1/129", "10.0.0.0/8/1", "10.0.0.0/", "999.1.1.1", ", ,"]) {
		assert.throws(
			() => loadConfig({ TRUSTED_PROXIES: value }),
			/- TRUSTED_PROXIES:/,
			`TRUSTED_PROXIES=${value} should be rejected`,
		);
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