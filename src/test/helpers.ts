// Shared test helpers: a fake Gemini client, and the real request handler on a free port.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { GenerateContentResponse } from "@google/genai";
import { createRequestHandler } from "../app.js";
import { ConciergeService, type GeminiClient } from "../services/concierge.js";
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

/**
 * Starts the real request handler on a free port, with the real concierge service using `gemini`
 * (undefined runs it as if GEMINI_API_KEY were unset). Call it once per test: it also keeps the
 * app's console output out of the test output until the test ends.
 */
export async function startApp(t: TestContext, gemini: GeminiClient | undefined): Promise<string> {
	for (const method of ["log", "warn", "error"] as const) t.mock.method(console, method, () => undefined);
	const server = createServer(createRequestHandler({
		service: gemini === undefined ? undefined : new ConciergeService(gemini, traineeFaq, volunteerFaq, "fake-model"),
		approvedFaqEmails: extractApprovedEmails(`${traineeFaq}\n${volunteerFaq}`),
	}));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Posts `message` to /api/chat with no history. */
export function chat(url: string, message: string = QUESTION): Promise<Response> {
	return fetch(`${url}/api/chat`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ message, history: { messages: [] } }),
	});
}
