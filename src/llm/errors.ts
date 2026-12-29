import { redactPii } from "../utils/piiScanner.js";
import type { LlmProviderName } from "./types.js";

/** What went wrong, in terms the service can act on. */
export type LlmErrorKind =
	| "rate_limited" // 429
	| "auth" // 401 or 403
	| "bad_request" // other 4xx
	| "server" // 5xx
	| "timeout" // our own deadline passed
	| "network"; // no HTTP status at all

export class LlmProviderError extends Error {
	public readonly kind: LlmErrorKind;
	public readonly provider: LlmProviderName;
	/** Set only when the provider really returned an HTTP status. */
	public readonly status: number | undefined;

	/** `message` must already be scrubbed of keys and personal details: it may be logged. */
	public constructor(init: {
		readonly kind: LlmErrorKind;
		readonly provider: LlmProviderName;
		readonly status: number | undefined;
		readonly message: string;
	}) {
		super(init.message);
		this.name = "LlmProviderError";
		this.kind = init.kind;
		this.provider = init.provider;
		this.status = init.status;
	}
}

/** Maps an HTTP status to an error kind. No status means a network failure. */
export function statusToKind(status: number | undefined): LlmErrorKind {
	if (status === undefined) return "network";
	if (status === 429) return "rate_limited";
	if (status === 401 || status === 403) return "auth";
	if (status >= 400 && status < 500) return "bad_request";
	if (status >= 500 && status < 600) return "server";
	return "network";
}

/** Removes keys and personal details from an error message, and keeps it short. Undefined stays undefined. */
export function safeErrorMessage(message: string | undefined): string | undefined {
	if (message === undefined) return undefined;
	const scrubbedSecrets = message
		.replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED API KEY]")
		.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
		.replace(/\b(api[_-]?key|token|secret)\s*[:=]\s*['"]?[^'"\s,;]+/gi, "$1=[REDACTED]");
	return redactPii(scrubbedSecrets).text.slice(0, 500);
}
