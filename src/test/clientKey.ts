import assert from "node:assert/strict";
import type { IncomingHttpHeaders } from "node:http";
import test from "node:test";
import {
	clientKeyFor,
	createProxyDiagnostics,
	describeAddress,
	getClientIp,
	msUntilNextUtcMidnight,
	rotateSalt,
	toClientKey,
	type RequestLike,
} from "../security/clientKey.js";

const SOCKET = "10.0.1.7";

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
function ip(headers: IncomingHttpHeaders, hops: number, remoteAddress?: string): string | undefined {
	fakeMinute += 1;
	let result: string | undefined;
	captureWarnings(() => {
		result = getClientIp(request(headers, remoteAddress), hops, fakeMinute * 60_000);
	});
	return result;
}

// --- Section 12, cases 1-12: reading the client IP ---

test("1. with 0 hops, a fake X-Forwarded-For is ignored and the socket address is used", () => {
	assert.equal(ip({ "x-forwarded-for": "198.51.100.7" }, 0), SOCKET);
});

test("2. with 1 hop, the rightmost entry is used and the client-written left side is ignored", () => {
	assert.equal(ip({ "x-forwarded-for": "6.6.6.6, 203.0.113.5" }, 1), "203.0.113.5");
});

test("3. with 2 hops, the second entry from the right is used", () => {
	assert.equal(ip({ "x-forwarded-for": "6.6.6.6, 203.0.113.5, 198.51.100.20" }, 2), "203.0.113.5");
});

test("4. fewer entries than hops falls back to the socket address", () => {
	assert.equal(ip({ "x-forwarded-for": "203.0.113.5" }, 2), SOCKET);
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
		ip({ "x-forwarded-for": ["6.6.6.6, 7.7.7.7", "203.0.113.5"] as unknown as string }, 2),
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
	const real = clientKeyFor(request({ "x-forwarded-for": "203.0.113.5" }), 1, 0);
	for (const spoof of ["1.1.1.1", "2.2.2.2, 3.3.3.3", "garbage", "2001:db8::1"]) {
		assert.equal(clientKeyFor(request({ "x-forwarded-for": `${spoof}, 203.0.113.5` }), 1, 0), real);
	}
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
	const warnings = captureWarnings(() => {
		getClientIp(request({ "x-forwarded-for": "198.51.100.7, garbage" }), 1, base);
		getClientIp(request({ "x-forwarded-for": "garbage" }), 1, base + 1_000);
		getClientIp(request({ "x-forwarded-for": "garbage" }), 1, base + 2_000);
		getClientIp(request({ "x-forwarded-for": "garbage" }), 1, base + 61_000);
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

test("proxy diagnostics default to the first 50 requests", () => {
	let count = 0;
	const describe = createProxyDiagnostics({ enabled: true, log: () => (count += 1) });
	for (let i = 0; i < 60; i += 1) describe(request());
	assert.equal(count, 50);
});
