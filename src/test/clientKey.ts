import assert from "node:assert/strict";
import test from "node:test";
import { createTrustedProxies, getClientIp, toClientKey, type RequestLike } from "../security/clientKey.js";

const PROXY = "10.0.0.1";
const CLIENT = "203.0.113.7";
const SPOOFED = "198.51.100.1";

/** A request that reached the app from `peer`, with headers as Node's headersDistinct gives them. */
function from(peer: string, headers: Record<string, string[]> = {}): RequestLike {
	return { socket: { remoteAddress: peer }, headersDistinct: headers };
}

/** X-Forwarded-For, one argument per header line. */
const xff = (...lines: string[]) => ({ "x-forwarded-for": lines });

test("the client is the first untrusted X-Forwarded-For entry from the right, read only from a trusted proxy", () => {
	const otherHeaders = Object.fromEntries(
		["x-real-ip", "forwarded", "cf-connecting-ip", "true-client-ip"].map((name) => [name, [SPOOFED]]),
	);
	const cases: [name: string, proxies: string[], request: RequestLike, expected: string][] = [
		["no trusted proxies: the header is ignored", [], from(PROXY, xff(CLIENT)), PROXY],
		["a spoofed left-hand value is never read", [PROXY], from(PROXY, xff(`${SPOOFED}, ${CLIENT}`)), CLIENT],
		["an outer trusted proxy is skipped", [PROXY, "10.2.0.0/16"], from(PROXY, xff(`${CLIENT}, 10.2.3.4`)), CLIENT],
		["a missing header", [PROXY], from(PROXY), PROXY],
		["an empty header", [PROXY], from(PROXY, xff("")), PROXY],
		["a header listing only proxies", [PROXY], from(PROXY, xff(PROXY)), PROXY],
		["garbage in the client slot", [PROXY], from(PROXY, xff(`${CLIENT}, unknown`)), PROXY],
		["a port", [PROXY], from(PROXY, xff(`${CLIENT}:4711`)), CLIENT],
		["brackets and a port", [PROXY], from(PROXY, xff("[2001:db8::7]:4711")), "2001:db8::7"],
		["::ffff: in the header and the socket", [PROXY], from(`::ffff:${PROXY}`, xff(`::ffff:${CLIENT}`)), CLIENT],
		["a repeated header", [PROXY, "10.2.0.0/16"], from(PROXY, xff(SPOOFED, CLIENT, "10.2.3.4")), CLIENT],
		["other forwarding headers are ignored", [PROXY], from(PROXY, otherHeaders), PROXY],
	];
	for (const [name, proxies, request, expected] of cases) {
		assert.equal(getClientIp(request, createTrustedProxies(proxies)), expected, name);
	}
});

test("a client key covers an IPv6 /64, and never contains the IP", () => {
	const key = toClientKey("2001:db8:1:2::1");
	for (const sameNetwork of ["2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:0DB8:0001:0002:0:0:0:9", "2001:db8:1:2::203.0.113.7"]) {
		assert.equal(toClientKey(sameNetwork), key, sameNetwork);
	}
	assert.equal(toClientKey("1::2:3:4:5:6.7.8.9"), toClientKey("1:0:2:3::"), "an embedded IPv4 address is two groups");
	assert.notEqual(toClientKey("2001:db8:1:3::1"), key, "a different /64");
	assert.notEqual(toClientKey(CLIENT), toClientKey("203.0.113.8"), "each IPv4 address has its own key");
	for (const ip of ["2001:db8:1:2::1", CLIENT]) assert.ok(!toClientKey(ip).includes(ip));
});
