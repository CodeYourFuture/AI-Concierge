// Shared test helpers: a fake LLM provider, and the real request handler on a free port.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Mock, TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import { createRequestHandler, type AppDependencies } from "../app.js";
import { createTrustedProxies } from "../security/clientKey.js";
import { RateLimiter } from "../security/rateLimiter.js";
import { ConciergeService } from "../services/concierge.js";
import type { SpendLedger } from "../services/spendLedger.js";
import type { LlmJsonRequest, LlmJsonResult, LlmProvider } from "../llm/types.js";
import { buildAllowlist } from "../utils/piiScanner.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const [traineeFaq, volunteerFaq] = await Promise.all([
	readFile(join(root, "Trainee FAQ.md"), "utf8"),
	readFile(join(root, "Volunteer FAQ.md"), "utf8"),
]);

/** A question that finds FAQ evidence and has no fixed reply, so it is sent to the model. */
export const QUESTION = "How do I apply to become a trainee?";

/** What a fake provider returns for one call. Anything left out gets a plain, successful default. */
export type FakeResult = Partial<LlmJsonResult>;

/** A provider that never calls Google: each call returns, or throws, whatever `respond` does, and every request is recorded. */
export function fakeLlm(respond: (request: LlmJsonRequest) => FakeResult) {
	const requests: LlmJsonRequest[] = [];
	return {
		name: "gemini" as const,
		model: "fake-model",
		requests,
		/** How many calls have been made. */
		get calls() {
			return requests.length;
		},
		async generateJson(request: LlmJsonRequest): Promise<LlmJsonResult> {
			requests.push(request);
			return {
				text: "",
				finish: "stop",
				usage: undefined,
				modelVersion: "fake-model-2026",
				latencyMs: 1,
				...respond(request),
			};
		},
	} satisfies LlmProvider & { readonly requests: LlmJsonRequest[]; readonly calls: number };
}

/** Gemini's JSON for a confident, in-scope answer. */
export function answering(reply: string): () => FakeResult {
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

/** The real concierge service using `llm`, and `ledger` if given, at 1 and 10 micro-dollars per input and output token. */
export function conciergeService(llm: LlmProvider, ledger?: SpendLedger): ConciergeService {
	const spend = ledger === undefined ? undefined : { ledger, prices: { inputUsdPerMTok: 1, outputUsdPerMTok: 10 } };
	return new ConciergeService(llm, traineeFaq, volunteerFaq, undefined, spend);
}

/**
 * Starts the real request handler on a free port, with the real concierge service using `llm`
 * (undefined runs it as if GEMINI_API_KEY were unset) and `ledger`, if given. `rateLimiter` and
 * `trustedProxies` replace the defaults (a limit too generous to reach, and no proxies). Call it once
 * per test: it also keeps the app's console output out of the test output until the test ends (see
 * consoleOutput).
 */
export async function startApp(
	t: TestContext,
	llm: LlmProvider | undefined,
	{ ledger, ...limits }: { ledger?: SpendLedger } & Partial<Pick<AppDependencies, "rateLimiter" | "trustedProxies">> = {},
): Promise<string> {
	for (const method of ["log", "warn", "error"] as const) t.mock.method(console, method, () => undefined);
	const server = createServer(createRequestHandler({
		service: llm === undefined ? undefined : conciergeService(llm, ledger),
		approvedFaqValues: buildAllowlist(`${traineeFaq}\n${volunteerFaq}`),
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
