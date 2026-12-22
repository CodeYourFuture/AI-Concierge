// Rate-limit keys: an HMAC-SHA256 of the client's IP address (IPv6 cut to its /64), with a random salt made
// once per process and kept only in memory. Keys are pseudonymised personal data under UK GDPR, not anonymous.
// Raw IPs never leave this module and are never logged.
import { createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";

const salt = randomBytes(32);

/** The parts of a request used to find its client. */
export interface RequestLike {
	readonly headersDistinct: IncomingMessage["headersDistinct"];
	readonly socket: { readonly remoteAddress?: string | undefined };
}

/** The proxies whose X-Forwarded-For is trusted, from IP addresses or CIDR ranges such as 10.0.0.0/8. */
export function createTrustedProxies(entries: readonly string[]): BlockList {
	const proxies = new BlockList();
	for (const entry of entries) {
		const [address = "", prefix] = entry.split("/");
		const family = isIP(address) === 6 ? "ipv6" : "ipv4";
		if (prefix === undefined) proxies.addAddress(address, family);
		else proxies.addSubnet(address, Number(prefix), family);
	}
	return proxies;
}

/**
 * The client's IP address. X-Forwarded-For is read only when the connection comes from a trusted proxy.
 * Each proxy appends the address that connected to it, so the header is read from the right, and the first
 * entry that isn't a trusted proxy is the client: entries to its left were written by the client and are
 * never read. An invalid entry, or a header that is missing, empty or lists only proxies, gives the socket
 * address. X-Real-IP, Forwarded, CF-Connecting-IP and True-Client-IP are never read.
 */
export function getClientIp(request: RequestLike, trustedProxies: BlockList): string {
	const peer = normalizeIp(request.socket.remoteAddress) ?? "";
	if (!isTrusted(peer, trustedProxies)) return peer;
	// One item per header line, in order, so a repeated header reads as one list.
	const entries = (request.headersDistinct["x-forwarded-for"] ?? []).join(",").split(",");
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const ip = normalizeIp(entries[index]);
		if (ip === undefined) break;
		if (!isTrusted(ip, trustedProxies)) return ip;
	}
	return peer;
}

/** A salted hash of the IP address. IPv6 is cut to its /64 first, as one home or phone network usually has a whole /64. */
export function toClientKey(ip: string): string {
	const address = normalizeIp(ip) ?? ip;
	const material = isIP(address) === 6 ? ipv6Prefix64(address) : address;
	return createHmac("sha256", salt).update(material).digest("base64url");
}

/** The rate-limit key of the client that sent `request`. */
export function clientKeyFor(request: RequestLike, trustedProxies: BlockList): string {
	return toClientKey(getClientIp(request, trustedProxies));
}

function isTrusted(ip: string, proxies: BlockList): boolean {
	const family = isIP(ip);
	return family !== 0 && proxies.check(ip, family === 6 ? "ipv6" : "ipv4");
}

/** Strips a port or brackets, turns ::ffff:a.b.c.d into a.b.c.d, and gives undefined for anything that isn't an IP. */
function normalizeIp(value: string | undefined): string | undefined {
	let ip = value?.trim() ?? "";
	const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(ip);
	if (bracketed?.[1] !== undefined) ip = bracketed[1];
	else if (/^[\d.]+:\d+$/.test(ip)) ip = ip.slice(0, ip.lastIndexOf(":"));
	ip = ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
	return isIP(ip) === 0 ? undefined : ip;
}

/** The first four groups (64 bits) of an IPv6 address, written out in full. */
function ipv6Prefix64(ip: string): string {
	// An embedded IPv4 address, as in 64:ff9b::192.0.2.1, is the last two groups.
	const hex = ip.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_match, a: string, b: string, c: string, d: string) =>
		`${(Number(a) * 256 + Number(b)).toString(16)}:${(Number(c) * 256 + Number(d)).toString(16)}`);
	const [head = "", tail] = hex.split("::");
	const left = head === "" ? [] : head.split(":");
	const right = tail === undefined || tail === "" ? [] : tail.split(":");
	const groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
	return groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(":");
}
