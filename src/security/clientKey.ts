/**
 * Client keys for rate limiting: HMAC-SHA256 of the client IP (IPv6 cut to /64) with an in-memory salt
 * that is never logged or saved and is replaced at UTC midnight. Keys are pseudonymous, so still
 * personal data under UK GDPR. Raw IPs stay inside this module and are never logged.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { BlockList, isIP } from "node:net";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** An X-Forwarded-For list longer than this is treated as malformed. */
const MAX_FORWARDED_ENTRIES = 20;

export interface RequestLike {
	readonly headers: IncomingHttpHeaders;
	readonly socket: { readonly remoteAddress?: string | undefined };
}

let salt: Buffer = randomBytes(32);

/** Replaces the salt, so every client key changes. Call together with RateLimiter.reset(). */
export function rotateSalt(): void {
	salt = randomBytes(32);
}

/** Milliseconds from `now` until the next UTC midnight (a full day when `now` is exactly midnight). */
export function msUntilNextUtcMidnight(now: number = Date.now()): number {
	return DAY_MS - (((now % DAY_MS) + DAY_MS) % DAY_MS);
}

/** IPv6 addresses in the same /64 share a key, because one home or phone network usually gets a whole /64. */
export function toClientKey(ip: string): string {
	return createHmac("sha256", salt).update(keyMaterial(ip)).digest("base64url");
}

export function clientKeyFor(request: RequestLike, trustedProxies: TrustedProxies, now: number = Date.now()): string {
	return toClientKey(getClientIp(request, trustedProxies, now) ?? "unknown");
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

export interface TrustedProxies {
	has(ip: string): boolean;
}

/** Entries are IPs or CIDR ranges, already checked by config.ts. */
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

let invalidHeaderCount = 0;
let invalidHeaderLoggedAt = Number.NEGATIVE_INFINITY;

/**
 * X-Forwarded-For is read only when the socket peer is a trusted proxy. It is walked from the right
 * (each proxy appends the address that connected to it); the first entry that is not a trusted proxy
 * is the client, and anything to its left is client-written and never read. Other forwarding headers
 * are ignored. A missing or malformed header, or one listing only trusted proxies, falls back to the
 * socket address with a rate-limited proxy_header_invalid warning.
 */
export function getClientIp(
	request: RequestLike,
	trustedProxies: TrustedProxies,
	now: number = Date.now(),
): string | undefined {
	const socketAddress = normalizeAddress(request.socket.remoteAddress);
	if (socketAddress === undefined || !trustedProxies.has(socketAddress)) return socketAddress;

	const entries = forwardedEntries(request.headers["x-forwarded-for"]) ?? [];
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const candidate = normalizeAddress(entries[index]);
		if (candidate === undefined) break;
		if (!trustedProxies.has(candidate)) return candidate;
	}

	noteInvalidHeader(now);
	return socketAddress;
}

/** Undefined when there are too many entries. Node joins repeated headers with ", ". */
function forwardedEntries(header: string | readonly string[] | undefined): string[] | undefined {
	if (header === undefined) return [];
	const joined = typeof header === "string" ? header : header.join(",");
	const entries = joined.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
	return entries.length > MAX_FORWARDED_ENTRIES ? undefined : entries;
}

/** Strips a port or brackets, maps "::ffff:a.b.c.d" to IPv4, and returns undefined for a non-IP. */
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
