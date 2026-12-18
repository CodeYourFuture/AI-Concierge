import assert from "node:assert/strict";
import type { IncomingHttpHeaders } from "node:http";
import test from "node:test";
import {
	clientKeyFor,
	createProxyDiagnostics,
	createTrustedProxies,
	describeAddress,
	getClientIp,
	msUntilNextUtcMidnight,
	rotateSalt,
	toClientKey,
	type RequestLike,
} from "../security/clientKey.js";

const SOCKET = "10.0.1.7";
const TEST_TRUSTED_PROXIES = ["10.0.0.0/8"];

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
	hops: number,
	remoteAddress?: string,
	trustedProxies?: readonly string[],
): string | undefined {
	fakeMinute += 1;
	let result: string | undefined;
	captureWarnings(() => {
		result = getClientIp(
			request(headers, remoteAddress),
			hops,
			fakeMinute * 60_000,
			createTrustedProxies(trustedProxies ?? TEST_TRUSTED_PROXIES),
		);
	});
	return result;
}

/** The private networks trusted by default, plus a public outer proxy (standing in for Cloudflare). */
const WITH_OUTER_PROXY = ["10.0.0.0/8", "198.51.100.20"];

// --- Section 12, cases 1-12: reading the client IP ---

test("1. with 0 hops, a fake X-Forwarded-For is ignored and the socket address is used", () => {
	assert.equal(ip({ "x-forwarded-for": "198.51.100.7" }, 0), SOCKET);
});

test("2. with 1 hop, the rightmost entry is used and the client-written left side is ignored", () => {
	assert.equal(ip({ "x-forwarded-for": "6.6.6.6, 203.0.113.5" }, 1), "203.0.113.5");
});

test("3. with 2 hops, the second entry from the right is used", () => {
	// The rightmost entry is the outer proxy, so it must be a trusted proxy too.
	assert.equal(ip({ "x-forwarded-for": "6.6.6.6, 203.0.113.5, 198.51.100.20" }, 2, SOCKET, WITH_OUTER_PROXY), "203.0.113.5");
});

test("4. fewer entries than hops falls back to the socket address", () => {
	assert.equal(ip({ "x-forwarded-for": "198.51.100.20" }, 2, SOCKET, WITH_OUTER_PROXY), SOCKET);
	assert.equal(ip({}, 1), SOCKET, "a missing header also falls back");
});

test("5. an empty or blank-entry header falls back to the socket address", () => {
	assert.equal(ip({ "x-forwarded-for": "" }, 1), SOCKET);
	assert.equal(ip({ "x-forwarded-for": " , , " }, 1), SOCKET);
});

test("6. garbage in the chosen slot falls back to the socket address", () => {
	assert.equal(ip({ "x-forwarded-for": "203.0.113.5, abc" }, 1), SOCKET);
	assert.equal(ip({ "x-forwarded-for": "203.0.113.5, 999.1.1.1" }, 1), SOCKET);
	assert.equal(ip({ "x-forwarded-for": "unknown" }, 1), SOCKET);
});

test("7. a port suffix on IPv4 is removed", () => {
	assert.equal(ip({ "x-forwarded-for": "203.0.113.5:443" }, 1), "203.0.113.5");
});

test("8. brackets and a port on IPv6 are removed", () => {
	assert.equal(ip({ "x-forwarded-for": "[2001:db8::1]:443" }, 1), "2001:db8::1");
	assert.equal(ip({ "x-forwarded-for": "[2001:db8::1]" }, 1), "2001:db8::1");
});

test("9. an IPv4-mapped IPv6 socket address becomes plain IPv4", () => {
	assert.equal(ip({}, 0, "::ffff:203.0.113.5"), "203.0.113.5");
	assert.equal(ip({ "x-forwarded-for": "::ffff:203.0.113.5" }, 1), "203.0.113.5");
});

test("10. a header sent twice is read from the right of the combined list", () => {
	// Node joins repeated X-Forwarded-For headers into one string with ", ".
	assert.equal(ip({ "x-forwarded-for": "6.6.6.6, 7.7.7.7, 203.0.113.5" }, 1), "203.0.113.5");
	// An array (as some callers pass) is treated the same way.
	assert.equal(
		ip({ "x-forwarded-for": ["6.6.6.6, 7.7.7.7", "203.0.113.5"] as unknown as string }, 1),
		"203.0.113.5",
	);
	assert.equal(
		ip({ "x-forwarded-for": ["6.6.6.6, 7.7.7.7", "198.51.100.20"] as unknown as string }, 2, SOCKET, WITH_OUTER_PROXY),
		"7.7.7.7",
	);
});

test("11. more than 20 entries counts as malformed and falls back to the socket address", () => {
	const twenty = Array.from({ length: 20 }, (_, i) => `203.0.113.${i + 1}`);
	assert.equal(ip({ "x-forwarded-for": twenty.join(", ") }, 1), "203.0.113.20", "20 entries is still fine");
	assert.equal(ip({ "x-forwarded-for": [...twenty, "203.0.113.99"].join(", ") }, 1), SOCKET);
});

test("12. X-Real-IP, Forwarded, CF-Connecting-IP and True-Client-IP are never used", () => {
	const spoofed: IncomingHttpHeaders = {
		"x-real-ip": "198.51.100.1",
		forwarded: "for=198.51.100.2",
		"cf-connecting-ip": "198.51.100.3",
		"true-client-ip": "198.51.100.4",
	};
	assert.equal(ip(spoofed, 0), SOCKET);
	assert.equal(ip(spoofed, 1), SOCKET, "with hops but no X-Forwarded-For, still the socket");
	assert.equal(ip({ ...spoofed, "x-forwarded-for": "203.0.113.5" }, 1), "203.0.113.5");
});

test("a socket with no address and no usable header gives undefined, never a throw", () => {
	const noSocket = { headers: { "x-forwarded-for": "garbage" }, socket: {} };
	assert.equal(getClientIp({ headers: {}, socket: {} }, 0), undefined);
	captureWarnings(() => {
		assert.equal(getClientIp(noSocket, 1, 0), undefined);
		assert.doesNotThrow(() => clientKeyFor(noSocket, 1, 0));
	});
	assert.equal(ip({}, 0, "not-an-ip"), undefined, "an unusable socket address is not passed on");
});

test("a spoofed left-hand X-Forwarded-For value never changes the client key", () => {
	const trustedProxies = createTrustedProxies(TEST_TRUSTED_PROXIES);
	const real = clientKeyFor(request({ "x-forwarded-for": "203.0.113.5" }), 1, 0, trustedProxies);
	for (const spoof of ["1.1.1.1", "2.2.2.2, 3.3.3.3", "garbage", "2001:db8::1"]) {
		assert.equal(clientKeyFor(request({ "x-forwarded-for": `${spoof}, 203.0.113.5` }), 1, 0, trustedProxies), real);
	}
});

// --- Trusted proxies: requests that bypass the proxy chain ---

test("a request that reaches the app directly cannot choose its address with X-Forwarded-For", () => {
	// A public socket address is not one of our proxies, so its headers are ignored.
	assert.equal(ip({ "x-forwarded-for": "6.6.6.6" }, 1, "203.0.113.9"), "203.0.113.9");
	assert.equal(ip({ "x-forwarded-for": "7.7.7.7" }, 1, "203.0.113.9"), "203.0.113.9");
	assert.equal(ip({ "x-forwarded-for": "6.6.6.6, 7.7.7.7" }, 2, "203.0.113.9"), "203.0.113.9");
});

test("a request that skips the outer proxy is keyed on its real address", () => {
	// With Cloudflare + Traefik (2 hops), someone reaching Traefik directly arrives with their own
	// address as the rightmost entry. It is not a trusted proxy, so it is the client.
	const spoofs = ["6.6.6.6, 203.0.113.50", "7.7.7.7, 203.0.113.50", "garbage, 203.0.113.50"];
	for (const header of spoofs) {
		assert.equal(ip({ "x-forwarded-for": header }, 2, SOCKET, WITH_OUTER_PROXY), "203.0.113.50");
	}
});

test("configured loopback and private ranges are trusted, including IPv4-mapped addresses", () => {
	const ranges = ["127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "::1/128", "fc00::/7"];
	const trusted = createTrustedProxies(ranges);
	for (const address of ["127.0.0.1", "10.0.1.7", "172.18.0.2", "192.168.1.1", "::1", "fd00::1", "::ffff:172.18.0.2"]) {
		assert.equal(ip({ "x-forwarded-for": "203.0.113.5" }, 1, address, ranges), "203.0.113.5", `${address} is trusted when configured`);
		assert.equal(trusted.has(address), true);
	}
	assert.equal(trusted.has("203.0.113.5"), false);
	assert.equal(trusted.has("garbage"), false);
});

test("a private network is not trusted by default, but can be explicitly allowed", () => {
	const forwarded = { "x-forwarded-for": "203.0.113.5" };
	assert.equal(getClientIp(request(forwarded), 1), SOCKET);
	assert.equal(ip(forwarded, 1, SOCKET, ["10.0.0.0/8"]), "203.0.113.5");
});

test("TRUSTED_PROXIES contains only configured addresses and ranges", () => {
	assert.equal(ip({ "x-forwarded-for": "203.0.113.5" }, 1, SOCKET, ["192.168.0.0/16"]), SOCKET, "10.0.1.7 is no longer trusted");
	assert.equal(ip({ "x-forwarded-for": "203.0.113.5" }, 1, "192.168.4.4", ["192.168.0.0/16"]), "203.0.113.5");
	assert.equal(ip({ "x-forwarded-for": "203.0.113.5" }, 1, "2001:db8::7", ["2001:db8::/32"]), "203.0.113.5", "IPv6 ranges");
	assert.equal(ip({ "x-forwarded-for": "203.0.113.5" }, 1, "198.51.100.20", ["198.51.100.20"]), "203.0.113.5", "single addresses");
});

// --- Section 12, cases 13-14: client keys ---

test("13. IPv6 addresses in the same /64 share a key; a different /64 does not", () => {
	const a = toClientKey("2001:db8:1:2::1");
	assert.equal(toClientKey("2001:db8:1:2:ffff:ffff:ffff:ffff"), a);
	assert.equal(toClientKey("2001:0db8:0001:0002:0:0:0:9"), a, "written out in full");
	assert.equal(toClientKey("2001:DB8:1:2::abcd"), a, "upper case");
	assert.notEqual(toClientKey("2001:db8:1:3::1"), a);

	assert.equal(toClientKey("::ffff:203.0.113.5"), toClientKey("203.0.113.5"), "mapped IPv4 matches IPv4");
	assert.notEqual(toClientKey("203.0.113.5"), toClientKey("203.0.113.6"), "IPv4 is not grouped");
});

test("14. a key is not the IP, and it changes after rotateSalt()", () => {
	const before = toClientKey("203.0.113.5");
	assert.ok(!before.includes("203.0.113.5"));
	assert.match(before, /^[A-Za-z0-9_-]{43}$/, "a 256-bit HMAC in base64url");
	assert.equal(toClientKey("203.0.113.5"), before, "stable until the salt changes");

	rotateSalt();
	const after = toClientKey("203.0.113.5");
	assert.notEqual(after, before);
	assert.equal(toClientKey("203.0.113.5"), after);
});

// --- Midnight helper ---

test("msUntilNextUtcMidnight counts down to the next UTC midnight", () => {
	assert.equal(msUntilNextUtcMidnight(Date.UTC(2026, 11, 14, 23, 59, 0)), 60_000);
	assert.equal(msUntilNextUtcMidnight(Date.UTC(2026, 11, 14, 12, 0, 0)), 12 * 3_600_000);
	assert.equal(msUntilNextUtcMidnight(Date.UTC(2026, 11, 14, 0, 0, 0)), 86_400_000, "exactly midnight waits a full day");
	assert.equal(msUntilNextUtcMidnight(Date.UTC(2026, 11, 31, 23, 59, 59, 999)), 1, "across a year boundary");
});

// --- Warnings and diagnostics ---

test("invalid headers are warned about at most once a minute, without values", () => {
	const base = 10_000_000_000;
	const trustedProxies = createTrustedProxies(TEST_TRUSTED_PROXIES);
	const warnings = captureWarnings(() => {
		getClientIp(request({ "x-forwarded-for": "198.51.100.7, garbage" }), 1, base, trustedProxies);
		getClientIp(request({ "x-forwarded-for": "garbage" }), 1, base + 1_000, trustedProxies);
		getClientIp(request({ "x-forwarded-for": "garbage" }), 1, base + 2_000, trustedProxies);
		getClientIp(request({ "x-forwarded-for": "garbage" }), 1, base + 61_000, trustedProxies);
	});
	assert.equal(warnings.length, 2);
	assert.deepEqual(warnings[1], ["[client-key] proxy_header_invalid", { count: 3, action: "used_socket_address" }]);
	const printed = JSON.stringify(warnings);
	assert.ok(!printed.includes("198.51.100.7") && !printed.includes(SOCKET) && !printed.includes("garbage"));
});

test("describeAddress gives the kind of address, never the address", () => {
	assert.equal(describeAddress("203.0.113.5"), "public-ipv4");
	assert.equal(describeAddress("10.0.0.1"), "private-ipv4");
	assert.equal(describeAddress("172.20.0.3"), "private-ipv4");
	assert.equal(describeAddress("192.168.1.1"), "private-ipv4");
	assert.equal(describeAddress("127.0.0.1"), "private-ipv4");
	assert.equal(describeAddress("::ffff:172.18.0.2"), "private-ipv4", "Node's socket form");
	assert.equal(describeAddress("2a00:1450::1"), "public-ipv6");
	assert.equal(describeAddress("fd12:3456::1"), "private-ipv6");
	assert.equal(describeAddress("fe80::1%eth0"), "private-ipv6");
	assert.equal(describeAddress("::1"), "private-ipv6");
	assert.equal(describeAddress("[2001:db8::1]:443"), "public-ipv6");
	assert.equal(describeAddress("garbage"), "invalid");
	assert.equal(describeAddress(undefined), "invalid");
});

test("proxy diagnostics log nothing when disabled", () => {
	const lines: unknown[] = [];
	const describe = createProxyDiagnostics({ enabled: false, log: (...args) => lines.push(args) });
	describe(request({ "x-forwarded-for": "203.0.113.5" }));
	assert.equal(lines.length, 0);
});

test("proxy diagnostics log shapes only, for the first requests only", () => {
	const lines: [string, Record<string, unknown>][] = [];
	const describe = createProxyDiagnostics({
		enabled: true,
		limit: 2,
		log: (message, details) => lines.push([message, { ...details }]),
	});
	const headers: IncomingHttpHeaders = {
		"x-forwarded-for": "6.6.6.6, 203.0.113.5",
		"x-real-ip": "203.0.113.5",
		"cf-connecting-ip": "203.0.113.5",
	};
	describe(request(headers, "::ffff:172.18.0.2"));
	describe(request(headers));
	describe(request(headers));

	assert.equal(lines.length, 2, "stops after the limit");
	assert.deepEqual(lines[0], [
		"[proxy-diagnostics]",
		{
			request: 1,
			xffEntries: 2,
			xffEntryKinds: ["public-ipv4", "public-ipv4"],
			socketKind: "private-ipv4",
			hasXRealIp: true,
			hasForwarded: false,
			hasCfConnectingIp: true,
			hasTrueClientIp: false,
		},
	]);
	const printed = JSON.stringify(lines);
	for (const address of ["6.6.6.6", "203.0.113.5", "172.18.0.2", SOCKET]) {
		assert.ok(!printed.includes(address), `${address} must not be logged`);
	}
	assert.ok(!printed.includes(toClientKey("203.0.113.5")), "client keys must not be logged");
});

test("proxy diagnostics can say whether the connecting address is a trusted proxy", () => {
	const lines: Record<string, unknown>[] = [];
	const describe = createProxyDiagnostics({
		enabled: true,
		trustedProxies: createTrustedProxies(["10.0.0.0/8"]),
		log: (_message, details) => lines.push({ ...details }),
	});
	describe(request({}, "10.0.1.7"));
	describe(request({}, "203.0.113.9"));
	assert.deepEqual(lines.map((line) => line["socketTrusted"]), [true, false]);
	assert.ok(!JSON.stringify(lines).includes("10.0.1.7") && !JSON.stringify(lines).includes("203.0.113.9"));
});

test("proxy diagnostics default to the first 50 requests", () => {
	let count = 0;
	const describe = createProxyDiagnostics({ enabled: true, log: () => (count += 1) });
	for (let i = 0; i < 60; i += 1) describe(request());
	assert.equal(count, 50);
});
