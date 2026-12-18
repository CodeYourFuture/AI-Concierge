import assert from "node:assert/strict";
import test from "node:test";
import {
	DEFAULT_GEMINI_MODEL,
	DEFAULT_LIVE_WEBSITE_URLS,
	DEFAULT_TRUSTED_PROXIES,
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
	"TRUSTED_PROXY_HOPS",
	"TRUSTED_PROXIES",
	"PROXY_DIAGNOSTICS",
	"DAILY_SPEND_CAP_USD",
	"GEMINI_INPUT_USD_PER_MTOK",
	"GEMINI_OUTPUT_USD_PER_MTOK",
	"SPEND_STATE_FILE",
] as const;

test("uses safe defaults for rate limits and the spend cap", () => {
	const config = loadConfig({});
	assert.equal(config.RATE_LIMIT_PER_MIN, 20);
	assert.equal(config.RATE_LIMIT_PER_DAY, 300);
	assert.equal(config.TRUSTED_PROXY_HOPS, 0);
	assert.equal(config.PROXY_DIAGNOSTICS, false);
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
		TRUSTED_PROXY_HOPS: "2",
		TRUSTED_PROXIES: "10.0.0.0/8,198.51.100.0/24",
		PROXY_DIAGNOSTICS: "true",
		DAILY_SPEND_CAP_USD: "0.01",
		GEMINI_INPUT_USD_PER_MTOK: "0",
		GEMINI_OUTPUT_USD_PER_MTOK: "15",
		SPEND_STATE_FILE: " /app/data/spend.json ",
	});
	assert.equal(config.RATE_LIMIT_PER_MIN, 5);
	assert.equal(config.RATE_LIMIT_PER_DAY, 50);
	assert.equal(config.TRUSTED_PROXY_HOPS, 2);
	assert.equal(config.PROXY_DIAGNOSTICS, true);
	assert.equal(config.DAILY_SPEND_CAP_USD, 0.01);
	assert.equal(config.GEMINI_INPUT_USD_PER_MTOK, 0);
	assert.equal(config.GEMINI_OUTPUT_USD_PER_MTOK, 15);
	assert.equal(config.SPEND_STATE_FILE, "/app/data/spend.json");
	assert.equal(loadConfig({ PROXY_DIAGNOSTICS: "false" }).PROXY_DIAGNOSTICS, false);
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

test("only accepts 0 to 3 trusted proxy hops", () => {
	assert.equal(loadConfig({ TRUSTED_PROXY_HOPS: "0" }).TRUSTED_PROXY_HOPS, 0);
	assert.equal(loadConfig({ TRUSTED_PROXY_HOPS: "3", TRUSTED_PROXIES: "10.0.0.0/8" }).TRUSTED_PROXY_HOPS, 3);
	for (const value of ["9", "4", "-1", "1.5", "abc"]) {
		assert.throws(
			() => loadConfig({ TRUSTED_PROXY_HOPS: value }),
			/- TRUSTED_PROXY_HOPS:/,
			`TRUSTED_PROXY_HOPS=${value} should be rejected`,
		);
	}
});

test("only accepts true or false for PROXY_DIAGNOSTICS", () => {
	for (const value of ["yes", "1", "TRUE"]) {
		assert.throws(() => loadConfig({ PROXY_DIAGNOSTICS: value }), /- PROXY_DIAGNOSTICS:/);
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
		() => loadConfig({ DAILY_SPEND_CAP_USD: "0", TRUSTED_PROXY_HOPS: "9", SPEND_STATE_FILE: "spend.json" }),
		(error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, /DAILY_SPEND_CAP_USD/);
			assert.match(error.message, /TRUSTED_PROXY_HOPS/);
			assert.match(error.message, /SPEND_STATE_FILE/);
			return true;
		},
	);
});

test("trusts no proxies by default", () => {
	assert.deepEqual(loadConfig({}).TRUSTED_PROXIES, DEFAULT_TRUSTED_PROXIES);
	assert.deepEqual(DEFAULT_TRUSTED_PROXIES, []);
});

test("requires explicit trusted proxies when proxy hops are enabled", () => {
	assert.throws(
		() => loadConfig({ TRUSTED_PROXY_HOPS: "1" }),
		/- TRUSTED_PROXIES: must list trusted proxy IPs or CIDR ranges/,
	);
	assert.deepEqual(
		loadConfig({ TRUSTED_PROXY_HOPS: "1", TRUSTED_PROXIES: "10.0.0.0/8" }).TRUSTED_PROXIES,
		["10.0.0.0/8"],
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
