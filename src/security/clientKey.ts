/**
 * Works out who "a client" is for rate limiting, without keeping IP addresses.
 *
 * The client key is HMAC-SHA256(salt, ip), with IPv6 cut to its /64 first. The salt is random,
 * lives only in this process's memory, is never logged or saved, and is replaced at UTC midnight
 * (Stage 6 schedules that and clears the rate limiter at the same time).
 *
 * Privacy: this is pseudonymisation, not anonymisation. While the salt exists, a key could be
 * linked back to an IP, so keys are still personal data under UK GDPR. They are kept in memory
 * only, for at most about a day, and used only to stop abuse. See docs/privacy.md.
 *
 * Code rule: raw IP addresses are handled only inside this module. Everything else sees the
 * opaque key, and nothing logs either of them.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { BlockList, isIP } from "node:net";
import { DEFAULT_TRUSTED_PROXIES } from "../config.js";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** An X-Forwarded-For list longer than this is treated as malformed. */
export const MAX_FORWARDED_ENTRIES = 20;

/** How many chat requests PROXY_DIAGNOSTICS describes after start-up. */
export const PROXY_DIAGNOSTICS_LIMIT = 50;

/** The parts of an incoming request this module reads. */
export interface RequestLike {
	readonly headers: IncomingHttpHeaders;
	readonly socket: { readonly remoteAddress?: string | undefined };
}

// ---------------------------------------------------------------------------
// Salt and client keys
// ---------------------------------------------------------------------------

let salt: Buffer = randomBytes(32);

/** Replaces the salt, so every client key changes. Call together with RateLimiter.reset(). */
export function rotateSalt(): void {
	salt = randomBytes(32);
}

/** Milliseconds from `now` until the next UTC midnight (a full day when `now` is exactly midnight). */
export function msUntilNextUtcMidnight(now: number = Date.now()): number {
	return DAY_MS - (((now % DAY_MS) + DAY_MS) % DAY_MS);
}

/**
 * Turns an IP address into an opaque client key. IPv6 addresses in the same /64 share a key,
 * because one home or phone network usually gets a whole /64.
 */
export function toClientKey(ip: string): string {
	return createHmac("sha256", salt).update(keyMaterial(ip)).digest("base64url");
}

/** The client key for a request: getClientIp, then toClientKey. The IP never leaves this module. */
export function clientKeyFor(
	request: RequestLike,
	trustedProxyHops: number,
	now: number = Date.now(),
	trustedProxies: TrustedProxies = defaultTrustedProxies,
): string {
	return toClientKey(getClientIp(request, trustedProxyHops, now, trustedProxies) ?? "unknown");
}

function keyMaterial(ip: string): string {
	const normalized = normalizeAddress(ip);
	if (normalized !== undefined && isIP(normalized) === 6) {
		return `ipv6/64:${ipv6Prefix64(normalized)}`;
	}
	if (normalized !== undefined && isIP(normalized) === 4) {
		return `ipv4:${normalized}`;
	}
	return `other:${ip}`;
}

/** The first four 16-bit groups of an IPv6 address, written out in full. */
function ipv6Prefix64(address: string): string {
	const withoutZone = address.split("%")[0] ?? address;
	const [head = "", tail] = withoutZone.split("::");
	const headGroups = expandGroups(head);
	const tailGroups = tail === undefined ? [] : expandGroups(tail);
	const missing = 8 - headGroups.length - tailGroups.length;
	const groups = [...headGroups, ...Array<string>(Math.max(0, missing)).fill("0"), ...tailGroups];
	return groups.slice(0, 4).map((group) => group.toLowerCase().padStart(4, "0")).join(":");
}

/** Splits "a:b:1.2.3.4" into hex groups, turning an embedded IPv4 tail into two groups. */
function expandGroups(part: string): string[] {
	if (part === "") return [];
	return part.split(":").flatMap((group) => {
		if (!group.includes(".")) return [group];
		const [a = 0, b = 0, c = 0, d = 0] = group.split(".").map(Number);
		return [((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
	});
}

// ---------------------------------------------------------------------------
// Finding the client's IP behind our proxies
// ---------------------------------------------------------------------------

/** The addresses of our own proxies (TRUSTED_PROXIES). */
export interface TrustedProxies {
	has(ip: string): boolean;
}

/** Builds a TrustedProxies matcher from IPs and CIDR ranges (already checked by config.ts). */
export function createTrustedProxies(entries: readonly string[]): TrustedProxies {
	const list = new BlockList();
	for (const entry of entries) {
		const [address = "", prefix] = entry.split("/");
		const type = isIP(address) === 6 ? "ipv6" : "ipv4";
		if (prefix === undefined) list.addAddress(address, type);
		else list.addSubnet(address, Number(prefix), type);
	}
	return {
		has(ip) {
			const address = normalizeAddress(ip);
			if (address === undefined) return false;
			const withoutZone = address.split("%")[0] ?? address;
			return list.check(withoutZone, isIP(withoutZone) === 6 ? "ipv6" : "ipv4");
		},
	};
}

const defaultTrustedProxies = createTrustedProxies(DEFAULT_TRUSTED_PROXIES);

let invalidHeaderCount = 0;
let invalidHeaderLoggedAt = Number.NEGATIVE_INFINITY;

/**
 * The client's IP address, or undefined if not even the socket has one.
 *
 * With trustedProxyHops = 0, forwarding headers are ignored and the socket address is used.
 * They are also ignored when the connection does not come from one of our trusted proxies, so a
 * request that reaches the app directly cannot choose its own address.
 * No proxy addresses are trusted unless TRUSTED_PROXIES is explicitly configured.
 *
 * Otherwise X-Forwarded-For is read from the right: each of our proxies appends the address that
 * connected to it. Walking up to `trustedProxyHops` entries from the end, the first address that is
 * not a trusted proxy is the client; after `trustedProxyHops` entries we stop and use that one.
 * Anything further left was written by the client and is never trusted.
 *
 * X-Real-IP, Forwarded, CF-Connecting-IP and True-Client-IP are never read: a client can send
 * all of them, and one counting rule is easier to reason about than several.
 *
 * A missing, malformed or too-short header from a trusted proxy falls back to the socket address and
 * is counted as a proxy_header_invalid warning, logged at most once a minute and without any values.
 */
export function getClientIp(
	request: RequestLike,
	trustedProxyHops: number,
	now: number = Date.now(),
	trustedProxies: TrustedProxies = defaultTrustedProxies,
): string | undefined {
	const socketAddress = normalizeAddress(request.socket.remoteAddress);
	if (trustedProxyHops <= 0) return socketAddress;
	if (socketAddress === undefined || !trustedProxies.has(socketAddress)) return socketAddress;

	const entries = forwardedEntries(request.headers["x-forwarded-for"]);
	if (entries !== undefined) {
		for (let hop = 1; hop <= trustedProxyHops; hop += 1) {
			const candidate = normalizeAddress(entries[entries.length - hop]);
			if (candidate === undefined) break;
			if (hop === trustedProxyHops || !trustedProxies.has(candidate)) return candidate;
		}
	}

	noteInvalidHeader(now);
	return socketAddress;
}

/**
 * The X-Forwarded-For entries, or undefined if there are more than MAX_FORWARDED_ENTRIES.
 * Node joins repeated headers with ", ", but an array is accepted too.
 */
function forwardedEntries(header: string | readonly string[] | undefined): string[] | undefined {
	if (header === undefined) return [];
	const joined = typeof header === "string" ? header : header.join(",");
	const entries = joined.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
	return entries.length > MAX_FORWARDED_ENTRIES ? undefined : entries;
}

/**
 * Cleans one address: removes a port ("203.0.113.5:443") or brackets and port ("[2001:db8::1]:443"),
 * turns IPv4-mapped IPv6 ("::ffff:203.0.113.5") into IPv4, and returns undefined if the result is
 * not a valid IP according to net.isIP().
 */
function normalizeAddress(raw: string | undefined): string | undefined {
	if (raw === undefined) return undefined;
	let address = raw.trim();

	const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(address);
	if (bracketed?.[1] !== undefined) {
		address = bracketed[1];
	} else if (/^[\d.]+:\d{1,5}$/.test(address)) {
		address = address.slice(0, address.lastIndexOf(":"));
	}

	const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
	if (mapped?.[1] !== undefined) address = mapped[1];

	return isIP(address) === 0 ? undefined : address;
}

function noteInvalidHeader(now: number): void {
	invalidHeaderCount += 1;
	if (now - invalidHeaderLoggedAt < MINUTE_MS) return;
	console.warn("[client-key] proxy_header_invalid", {
		count: invalidHeaderCount,
		action: "used_socket_address",
	});
	invalidHeaderCount = 0;
	invalidHeaderLoggedAt = now;
}

// ---------------------------------------------------------------------------
// Diagnostics: shapes only, never addresses
// ---------------------------------------------------------------------------

export type AddressKind = "public-ipv4" | "private-ipv4" | "public-ipv6" | "private-ipv6" | "invalid";

const privateRanges = new BlockList();
for (const [network, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.168.0.0", 16],
] as const) {
	privateRanges.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
	["::", 128],
	["::1", 128],
	["fc00::", 7],
	["fe80::", 10],
] as const) {
	privateRanges.addSubnet(network, prefix, "ipv6");
}

/** Describes what kind of address this is, without revealing the address. */
export function describeAddress(ip: string | undefined): AddressKind {
	const address = normalizeAddress(ip);
	if (address === undefined) return "invalid";
	if (isIP(address) === 4) {
		return privateRanges.check(address, "ipv4") ? "private-ipv4" : "public-ipv4";
	}
	const withoutZone = address.split("%")[0] ?? address;
	return privateRanges.check(withoutZone, "ipv6") ? "private-ipv6" : "public-ipv6";
}

export interface ProxyDiagnosticsOptions {
	readonly enabled: boolean;
	/** When given, each line also says whether the connecting address is a trusted proxy. */
	readonly trustedProxies?: TrustedProxies;
	readonly limit?: number;
	readonly log?: (message: string, details: Readonly<Record<string, unknown>>) => void;
}

/**
 * Returns a function to call for each chat request. When PROXY_DIAGNOSTICS is on, it logs the shape
 * of the forwarding headers for the first `limit` requests: entry counts and address kinds, never
 * addresses or client keys. When off, it does nothing.
 */
export function createProxyDiagnostics(options: ProxyDiagnosticsOptions): (request: RequestLike) => void {
	const limit = options.limit ?? PROXY_DIAGNOSTICS_LIMIT;
	const log = options.log ?? ((message, details) => console.log(message, details));
	let described = 0;

	return (request) => {
		if (!options.enabled || described >= limit) return;
		described += 1;

		const header = request.headers["x-forwarded-for"];
		const joined = header === undefined ? "" : typeof header === "string" ? header : header.join(",");
		const entries = joined.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);

		log("[proxy-diagnostics]", {
			request: described,
			xffEntries: entries.length,
			xffEntryKinds: entries.slice(0, MAX_FORWARDED_ENTRIES).map((entry) => describeAddress(entry)),
			socketKind: describeAddress(request.socket.remoteAddress),
			...(options.trustedProxies === undefined
				? {}
				: { socketTrusted: options.trustedProxies.has(request.socket.remoteAddress ?? "") }),
			hasXRealIp: request.headers["x-real-ip"] !== undefined,
			hasForwarded: request.headers.forwarded !== undefined,
			hasCfConnectingIp: request.headers["cf-connecting-ip"] !== undefined,
			hasTrueClientIp: request.headers["true-client-ip"] !== undefined,
		});
	};
}
