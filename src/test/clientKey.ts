import assert from "node:assert/strict";
import type { IncomingHttpHeaders } from "node:http";
import test from "node:test";
import {
	clientKeyFor,
	createTrustedProxies,
	getClientIp,
	msUntilNextUtcMidnight,
	rotateSalt,
	toClientKey,
	type RequestLike,
} from "../security/clientKey.js";

const SOCKET = "10.0.1.7";
const TEST_TRUSTED_PROXIES = ["10.0.0.0/8"];
/** Our private network plus a public outer proxy (standing in for Cloudflare). */
const WITH_OUTER_PROXY = ["10.0.0.0/8", "198.51.100.20"];

function request(headers: IncomingHttpHeaders = {}, remoteAddress: string | undefined = SOCKET): RequestLike {
	return { headers, socket: { remoteAddress } };
}

/** Replaces console.warn while `run` executes and returns what it would have printed. */
function captureWarnings(run: () => void): unknown[][] {
	const original = console.warn;
	const calls: unknown[][] = [];
	console.warn = (...args: unknown[]) => {
		calls.push(args);
	};
	try {
		run();
	} finally {
		console.warn = original;
	}
	return calls;
}

// Keeps the once-a-minute warning out of the test output; each call gets its own minute.
let fakeMinute = 0;
function ip(
	headers: IncomingHttpHeaders,
	trustedProxies: readonly string[] = TEST_TRUSTED_PROXIES,
	remoteAddress: string = SOCKET,
): string | undefined {
	fakeMinute += 1;
	let result: string | undefined;
	captureWarnings(() => {
		result = getClientIp(request(headers, remoteAddress), createTrustedProxies(trustedProxies), fakeMinute * 60_000);
	});
	return result;
}

// --- Reading the client IP ---

test("with no trusted proxies (the default), X-Forwarded-For is ignored even from a private network", () => {
	assert.equal(ip({ "x-forwarded-for": "198.51.100.7" }, []), SOCKET);
	assert.equal(ip({ "x-forwarded-for": "198.51.100.7" }, ["10.0.0.0/8"]), "198.51.100.7", "read once the network is trusted");
});

test("the rightmost untrusted entry is the client and the client-written left side is ignored", () => {
	assert.equal(ip({ "x-forwarded-for": "6.6.6.6, 203.0.113.5" }), "203.0.113.5");
	// The rightmost entry is the outer proxy, which is trusted, so the walk moves one further left.
	assert.equal(ip({ "x-forwarded-for": "6.6.6.6, 203.0.113.5, 198.51.100.20" }, WITH_OUTER_PROXY), "203.0.113.5");
});

test("a missing, empty or all-proxy header falls back to the socket address", () => {
	assert.equal(ip({}), SOCKET);
	assert.equal(ip({ "x-forwarded-for": "" }), SOCKET);
	assert.equal(ip({ "x-forwarded-for": " , , " }), SOCKET);
	assert.equal(ip({ "x-forwarded-for": "198.51.100.20" }, WITH_OUTER_PROXY), SOCKET, "only trusted proxies listed");
});

test("garbage where the client should be falls back to the socket address", () => {
	assert.equal(ip({ "x-forwarded-for": "203.0.113.5, abc" }), SOCKET);
	assert.equal(ip({ "x-forwarded-for": "203.0.113.5, 999.1.1.1" }), SOCKET);
	assert.equal(ip({ "x-forwarded-for": "unknown" }), SOCKET);
});

test("ports, brackets and IPv4-mapped IPv6 are normalised", () => {
	assert.equal(ip({ "x-forwarded-for": "203.0.113.5:443" }), "203.0.113.5");
	assert.equal(ip({ "x-forwarded-for": "[2001:db8::1]:443" }), "2001:db8::1");
	assert.equal(ip({ "x-forwarded-for": "[2001:db8::1]" }), "2001:db8::1");
	assert.equal(ip({}, [], "::ffff:203.0.113.5"), "203.0.113.5");
	assert.equal(ip({ "x-forwarded-for": "::ffff:203.0.113.5" }), "203.0.113.5");
});

test("a header sent twice is read from the right of the combined list", () => {
	// Node joins repeated X-Forwarded-For headers into one string with ", ".
	assert.equal(ip({ "x-forwarded-for": "6.6.6.6, 7.7.7.7, 203.0.113.5" }), "203.0.113.5");
	// An array (as some callers pass) is treated the same way.
	assert.equal(ip({ "x-forwarded-for": ["6.6.6.6, 7.7.7.7", "203.0.113.5"] as unknown as string }), "203.0.113.5");
	assert.equal(
		ip({ "x-forwarded-for": ["6.6.6.6, 7.7.7.7", "198.51.100.20"] as unknown as string }, WITH_OUTER_PROXY),
		"7.7.7.7",
	);
});

test("more than 20 entries counts as malformed and falls back to the socket address", () => {
	const twenty = Array.from({ length: 20 }, (_, i) => `203.0.113.${i + 1}`);
	assert.equal(ip({ "x-forwarded-for": twenty.join(", ") }), "203.0.113.20", "20 entries is still fine");
	assert.equal(ip({ "x-forwarded-for": [...twenty, "203.0.113.99"].join(", ") }), SOCKET);
});

test("X-Real-IP, Forwarded, CF-Connecting-IP and True-Client-IP are never used", () => {
	const spoofed: IncomingHttpHeaders = {
		"x-real-ip": "198.51.100.1",
		forwarded: "for=198.51.100.2",
		"cf-connecting-ip": "198.51.100.3",
		"true-client-ip": "198.51.100.4",
	};
	assert.equal(ip(spoofed, []), SOCKET);
	assert.equal(ip(spoofed), SOCKET, "from a trusted proxy but with no X-Forwarded-For, still the socket");
	assert.equal(ip({ ...spoofed, "x-forwarded-for": "203.0.113.5" }), "203.0.113.5");
});

test("a socket with no address and no usable header gives undefined, never a throw", () => {
	const trusted = createTrustedProxies(TEST_TRUSTED_PROXIES);
	const noSocket = { headers: { "x-forwarded-for": "garbage" }, socket: {} };
	assert.equal(getClientIp({ headers: {}, socket: {} }, trusted), undefined);
	assert.equal(getClientIp(noSocket, trusted, 0), undefined);
	assert.doesNotThrow(() => clientKeyFor(noSocket, trusted, 0));
	assert.equal(ip({}, [], "not-an-ip"), undefined, "an unusable socket address is not passed on");
});

// --- Spoofing and bypassing the proxy chain ---

test("a spoofed left-hand X-Forwarded-For value never changes the client key", () => {
	const trusted = createTrustedProxies(TEST_TRUSTED_PROXIES);
	const real = clientKeyFor(request({ "x-forwarded-for": "203.0.113.5" }), trusted, 0);
	// 10.9.9.9 looks like a trusted proxy, but the walk stops at the real client before reaching it.
	for (const spoof of ["1.1.1.1", "2.2.2.2, 3.3.3.3", "garbage", "2001:db8::1", "10.9.9.9"]) {
		assert.equal(clientKeyFor(request({ "x-forwarded-for": `${spoof}, 203.0.113.5` }), trusted, 0), real);
	}
});

test("a request that reaches the app directly cannot choose its address with X-Forwarded-For", () => {
	// A public socket address is not one of our proxies, so its headers are ignored.
	for (const header of ["6.6.6.6", "6.6.6.6, 7.7.7.7"]) {
		assert.equal(ip({ "x-forwarded-for": header }, WITH_OUTER_PROXY, "203.0.113.9"), "203.0.113.9");
	}
});

test("a request that skips the outer proxy is keyed on its real address", () => {
	// Someone reaching Traefik directly, skipping Cloudflare, arrives with their own address as the
	// rightmost entry. It is not a trusted proxy, so it is the client.
	for (const header of ["6.6.6.6, 203.0.113.50", "garbage, 203.0.113.50", "198.51.100.20, 203.0.113.50"]) {
		assert.equal(ip({ "x-forwarded-for": header }, WITH_OUTER_PROXY), "203.0.113.50");
	}
});

test("TRUSTED_PROXIES matches only configured addresses and ranges, including IPv4-mapped sockets", () => {
	const ranges = ["127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "::1/128", "fc00::/7"];
	const trusted = createTrustedProxies(ranges);
	for (const address of ["127.0.0.1", "10.0.1.7", "172.18.0.2", "192.168.1.1", "::1", "fd00::1", "::ffff:172.18.0.2"]) {
		assert.equal(ip({ "x-forwarded-for": "203.0.113.5" }, ranges, address), "203.0.113.5", `${address} is trusted when configured`);
		assert.equal(trusted.has(address), true);
	}
	assert.equal(trusted.has("203.0.113.5"), false);
	assert.equal(trusted.has("garbage"), false);

	assert.equal(ip({ "x-forwarded-for": "203.0.113.5" }, ["192.168.0.0/16"]), SOCKET, "10.0.1.7 is not in this list");
	assert.equal(ip({ "x-forwarded-for": "203.0.113.5" }, ["2001:db8::/32"], "2001:db8::7"), "203.0.113.5", "IPv6 ranges");
	assert.equal(ip({ "x-forwarded-for": "203.0.113.5" }, ["198.51.100.20"], "198.51.100.20"), "203.0.113.5", "single addresses");
});

// --- Client keys ---

test("IPv6 addresses in the same /64 share a key; a different /64 does not", () => {
	const a = toClientKey("2001:db8:1:2::1");
	assert.equal(toClientKey("2001:db8:1:2:ffff:ffff:ffff:ffff"), a);
	assert.equal(toClientKey("2001:0db8:0001:0002:0:0:0:9"), a, "written out in full");
	assert.equal(toClientKey("2001:DB8:1:2::abcd"), a, "upper case");
	assert.notEqual(toClientKey("2001:db8:1:3::1"), a);

	assert.equal(toClientKey("::ffff:203.0.113.5"), toClientKey("203.0.113.5"), "mapped IPv4 matches IPv4");
	assert.notEqual(toClientKey("203.0.113.5"), toClientKey("203.0.113.6"), "IPv4 is not grouped");
});

test("a key is not the IP, and it changes after rotateSalt()", () => {
	const before = toClientKey("203.0.113.5");
	assert.ok(!before.includes("203.0.113.5"));
	assert.match(before, /^[A-Za-z0-9_-]{43}$/, "a 256-bit HMAC in base64url");
	assert.equal(toClientKey("203.0.113.5"), before, "stable until the salt changes");

	rotateSalt();
	const after = toClientKey("203.0.113.5");
	assert.notEqual(after, before);
	assert.equal(toClientKey("203.0.113.5"), after);
});

test("msUntilNextUtcMidnight counts down to the next UTC midnight", () => {
	assert.equal(msUntilNextUtcMidnight(Date.UTC(2026, 11, 14, 23, 59, 0)), 60_000);
	assert.equal(msUntilNextUtcMidnight(Date.UTC(2026, 11, 14, 12, 0, 0)), 12 * 3_600_000);
	assert.equal(msUntilNextUtcMidnight(Date.UTC(2026, 11, 14, 0, 0, 0)), 86_400_000, "exactly midnight waits a full day");
	assert.equal(msUntilNextUtcMidnight(Date.UTC(2026, 11, 31, 23, 59, 59, 999)), 1, "across a year boundary");
});

test("invalid headers are warned about at most once a minute, without values", () => {
	const base = 10_000_000_000;
	const trusted = createTrustedProxies(TEST_TRUSTED_PROXIES);
	const warnings = captureWarnings(() => {
		getClientIp(request({ "x-forwarded-for": "198.51.100.7, garbage" }), trusted, base);
		getClientIp(request({ "x-forwarded-for": "garbage" }), trusted, base + 1_000);
		getClientIp(request({ "x-forwarded-for": "garbage" }), trusted, base + 2_000);
		getClientIp(request({ "x-forwarded-for": "garbage" }), trusted, base + 61_000);
	});
	assert.equal(warnings.length, 2);
	assert.deepEqual(warnings[1], ["[client-key] proxy_header_invalid", { count: 3, action: "used_socket_address" }]);
	const printed = JSON.stringify(warnings);
	assert.ok(!printed.includes("198.51.100.7") && !printed.includes(SOCKET) && !printed.includes("garbage"));
});
