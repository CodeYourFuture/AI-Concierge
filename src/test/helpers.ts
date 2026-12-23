// Shared test helpers: a fake Gemini client, and the real request handler on a free port.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Mock, TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import type { GenerateContentResponse } from "@google/genai";
import { createRequestHandler, type AppDependencies } from "../app.js";
import { createTrustedProxies } from "../security/clientKey.js";
import { RateLimiter } from "../security/rateLimiter.js";
import { ConciergeService, type GeminiClient } from "../services/concierge.js";
import type { SpendLedger } from "../services/spendLedger.js";
import { extractApprovedEmails } from "../utils/piiScanner.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const [traineeFaq, volunteerFaq] = await Promise.all([
	readFile(join(root, "Trainee FAQ.md"), "utf8"),
	readFile(join(root, "Volunteer FAQ.md"), "utf8"),
]);

/** A question that finds FAQ evidence and has no fixed reply, so it is sent to Gemini. */
export const QUESTION = "How do I apply to become a trainee?";

/** The fields of a Gemini response that the service reads. */
export type FakeResponse = Partial<Pick<GenerateContentResponse, "text" | "usageMetadata">>;

/** A Gemini client that never calls Google: each call returns, or throws, whatever `respond` does. */
export function fakeGemini(respond: () => FakeResponse) {
	const client = {
		calls: 0,
		models: {
			generateContent: async () => {
				client.calls += 1;
				// The service reads only the fields above, so a plain object stands in for the SDK's class.
				return respond() as unknown as GenerateContentResponse;
			},
		},
	};
	return client satisfies GeminiClient;
}

/** Gemini's JSON for a confident, in-scope answer. */
export function answering(reply: string): () => FakeResponse {
	return () => ({ text: JSON.stringify({ reply, confidence: 0.95, topic: "cyf-training", handoff: false }) });
}

/** A spend ledger that never touches Postgres: it records each call in order, and reserve() refuses unless `allow`. */
export function fakeLedger({ allow }: { allow: boolean }) {
	const calls: { method: "reserve" | "settle" | "release"; id?: string; micros?: number }[] = [];
	const ledger = {
		calls,
		async reserve(micros: number) {
			calls.push({ method: "reserve", micros });
			return allow ? `r${calls.length}` : undefined;
		},
		async settle(id: string, micros: number) {
			calls.push({ method: "settle", id, micros });
			return true;
		},
		async release(id: string) {
			calls.push({ method: "release", id });
			return true;
		},
	};
	return ledger satisfies SpendLedger;
}

/** The real concierge service using `gemini`, and `ledger` if given, at 1 and 10 micro-dollars per input and output token. */
export function conciergeService(gemini: GeminiClient, ledger?: SpendLedger): ConciergeService {
	const spend = ledger === undefined ? undefined : { ledger, prices: { inputUsdPerMTok: 1, outputUsdPerMTok: 10 } };
	return new ConciergeService(gemini, traineeFaq, volunteerFaq, "fake-model", undefined, spend);
}

/**
 * Starts the real request handler on a free port, with the real concierge service using `gemini`
 * (undefined runs it as if GEMINI_API_KEY were unset) and `ledger`, if given. `rateLimiter` and
 * `trustedProxies` replace the defaults (a limit too generous to reach, and no proxies). Call it once
 * per test: it also keeps the app's console output out of the test output until the test ends (see
 * consoleOutput).
 */
export async function startApp(
	t: TestContext,
	gemini: GeminiClient | undefined,
	{ ledger, ...limits }: { ledger?: SpendLedger } & Partial<Pick<AppDependencies, "rateLimiter" | "trustedProxies">> = {},
): Promise<string> {
	for (const method of ["log", "warn", "error"] as const) t.mock.method(console, method, () => undefined);
	const server = createServer(createRequestHandler({
		service: gemini === undefined ? undefined : conciergeService(gemini, ledger),
		approvedFaqEmails: extractApprovedEmails(`${traineeFaq}\n${volunteerFaq}`),
		rateLimiter: new RateLimiter({ perMinute: 1000, perDay: 1000 }),
		trustedProxies: createTrustedProxies([]),
		...limits,
	}));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Everything the app wrote to the console so far in this test (startApp captures it). */
export function consoleOutput(): string {
	return (["log", "warn", "error"] as const)
		.flatMap((method) => (console[method] as Mock<typeof console.log>).mock.calls)
		.map((call) => format(...call.arguments))
		.join("\n");
}

/** Posts `message` to /api/chat with no history, and any extra `headers`. */
export function chat(url: string, message: string = QUESTION, headers: Record<string, string> = {}): Promise<Response> {
	return fetch(`${url}/api/chat`, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify({ message, history: { messages: [] } }),
	});
}
