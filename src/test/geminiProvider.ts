import assert from "node:assert/strict";
import test from "node:test";
import type { GenerateContentParameters, GenerateContentResponse } from "@google/genai";
import { z } from "zod";
import { LlmProviderError, type LlmErrorKind } from "../llm/errors.js";
import { GeminiProvider, type GeminiGenerateContent } from "../llm/gemini.js";
import type { LlmFinish, LlmJsonRequest, LlmUsage } from "../llm/types.js";

const schema = z.object({ reply: z.string() });
const request: LlmJsonRequest = {
	system: "SYSTEM TEXT",
	messages: [
		{ role: "user", text: "first" },
		{ role: "assistant", text: "second" },
		{ role: "user", text: "third" },
	],
	schema,
	maxOutputTokens: 700,
};

/** A fake SDK call: records each request, and answers with whatever `respond` returns (or throws). */
function fakeSdk(respond: (params: GenerateContentParameters) => object = () => ({ text: "{}" })) {
	const calls: GenerateContentParameters[] = [];
	const generateContent: GeminiGenerateContent = async (params) => {
		calls.push(params);
		return respond(params) as GenerateContentResponse;
	};
	return { calls, generateContent };
}

function provider(generateContent: GeminiGenerateContent, extra: Partial<ConstructorParameters<typeof GeminiProvider>[0]> = {}) {
	return new GeminiProvider({ apiKey: "test-key", model: "gemini-3.8-flash", generateContent, ...extra });
}

/** AbortSignal.timeout doesn't keep Node's event loop alive, so a test waiting on it could exit early. This timer does. */
function keepAliveFor(ms: number): () => void {
	const timer = setTimeout(() => undefined, ms);
	return () => clearTimeout(timer);
}

test("sends the system text, the roles in order, JSON mode, the schema, the cap and temperature 0.2", async () => {
	const sdk = fakeSdk();
	await provider(sdk.generateContent).generateJson(request);
	const [call] = sdk.calls;
	assert.equal(call?.model, "gemini-3.8-flash");
	assert.deepEqual(call?.contents, [
		{ role: "user", parts: [{ text: "first" }] },
		{ role: "model", parts: [{ text: "second" }] },
		{ role: "user", parts: [{ text: "third" }] },
	]);
	assert.equal(call?.config?.systemInstruction, "SYSTEM TEXT");
	assert.equal(call?.config?.temperature, 0.2);
	assert.equal(call?.config?.maxOutputTokens, 700);
	assert.equal(call?.config?.responseMimeType, "application/json");
	assert.deepEqual(call?.config?.responseJsonSchema, z.toJSONSchema(schema));
	assert.equal(call?.config?.abortSignal instanceof AbortSignal, true);
	assert.equal(call?.config && "thinkingConfig" in call.config, false, "no thinking setting unless reasoningEffort is set");
});

test("leaves out the system text and the cap when they are not given, and takes a temperature of 0", async () => {
	const sdk = fakeSdk();
	await provider(sdk.generateContent, { temperature: 0 }).generateJson({ ...request, system: "", maxOutputTokens: undefined });
	const config = sdk.calls[0]?.config ?? {};
	assert.equal("systemInstruction" in config, false);
	assert.equal("maxOutputTokens" in config, false);
	assert.equal(config.temperature, 0);
});

test("sends thinkingConfig.thinkingLevel only when reasoningEffort is set", async () => {
	for (const [effort, level] of [["low", "LOW"], ["medium", "MEDIUM"], ["high", "HIGH"]] as const) {
		const sdk = fakeSdk();
		await provider(sdk.generateContent, { reasoningEffort: effort }).generateJson(request);
		assert.deepEqual(sdk.calls[0]?.config?.thinkingConfig, { thinkingLevel: level }, effort);
	}
});

test("maps usage, and counts the thinking tokens apart from the answer's", async () => {
	const cases: [usageMetadata: Record<string, number>, expected: LlmUsage][] = [
		[
			{ promptTokenCount: 100, toolUsePromptTokenCount: 20, candidatesTokenCount: 30, thoughtsTokenCount: 40, cachedContentTokenCount: 50 },
			{ inputTokens: 120, cachedInputTokens: 50, outputTokens: 30, thinkingTokens: 40 },
		],
		[{ promptTokenCount: 7 }, { inputTokens: 7, cachedInputTokens: 0, outputTokens: 0, thinkingTokens: 0 }],
		[{ candidatesTokenCount: 5 }, { inputTokens: 0, cachedInputTokens: 0, outputTokens: 5, thinkingTokens: 0 }],
	];
	for (const [usageMetadata, expected] of cases) {
		const result = await provider(fakeSdk(() => ({ text: "{}", usageMetadata: usageMetadata as never })).generateContent).generateJson(request);
		assert.deepEqual(result.usage, expected, JSON.stringify(usageMetadata));
	}
});

test("reports usage as undefined, not zeros, when none of the billed counts is sent", async () => {
	for (const usageMetadata of [undefined, {}, { cachedContentTokenCount: 9 }]) {
		const result = await provider(fakeSdk(() => ({ text: "{}", usageMetadata: usageMetadata as never })).generateContent).generateJson(request);
		assert.equal(result.usage, undefined, JSON.stringify(usageMetadata));
	}
});

test("maps each finish reason to its group, and a prompt block to refused", async () => {
	const cases: [finishReason: string | undefined, blockReason: string | undefined, expected: LlmFinish][] = [
		["STOP", undefined, "stop"],
		["MAX_TOKENS", undefined, "max_tokens"],
		["SAFETY", undefined, "refused"],
		["PROHIBITED_CONTENT", undefined, "refused"],
		["BLOCKLIST", undefined, "refused"],
		["SPII", undefined, "refused"],
		["RECITATION", undefined, "refused"],
		["OTHER", undefined, "other"],
		["MALFORMED_FUNCTION_CALL", undefined, "other"],
		[undefined, undefined, "other"],
		["STOP", "SAFETY", "refused"],
	];
	for (const [finishReason, blockReason, expected] of cases) {
		const candidates = finishReason === undefined ? undefined : [{ finishReason: finishReason as never }];
		const promptFeedback = blockReason === undefined ? undefined : { blockReason: blockReason as never };
		const result = await provider(fakeSdk(() => ({ text: "{}", candidates, promptFeedback })).generateContent).generateJson(request);
		assert.equal(result.finish, expected, `${finishReason} ${blockReason}`);
	}
});

test("takes the model version from the response, or the configured model when it is missing", async () => {
	const named = await provider(fakeSdk(() => ({ text: "{}", modelVersion: "gemini-3.8-flash-001" })).generateContent).generateJson(request);
	const unnamed = await provider(fakeSdk(() => ({ text: "{}" })).generateContent).generateJson(request);
	assert.equal(named.modelVersion, "gemini-3.8-flash-001");
	assert.equal(unnamed.modelVersion, "gemini-3.8-flash");
});

test("returns the raw text, or an empty string when there is none", async () => {
	assert.equal((await provider(fakeSdk(() => ({ text: "{\"reply\":\"x\"}" })).generateContent).generateJson(request)).text, "{\"reply\":\"x\"}");
	assert.equal((await provider(fakeSdk(() => ({})).generateContent).generateJson(request)).text, "");
});

test("turns each HTTP status into its error kind, and keeps the status", async () => {
	const cases: [status: number, kind: LlmErrorKind][] = [
		[429, "rate_limited"],
		[401, "auth"],
		[403, "auth"],
		[400, "bad_request"],
		[404, "bad_request"],
		[503, "server"],
	];
	for (const [status, kind] of cases) {
		const sdk = fakeSdk(() => { throw Object.assign(new Error(`status ${status}`), { status }); });
		await assert.rejects(provider(sdk.generateContent).generateJson(request), (error: unknown) => {
			assert.ok(error instanceof LlmProviderError);
			assert.equal(error.kind, kind);
			assert.equal(error.status, status);
			assert.equal(error.provider, "gemini");
			return true;
		});
	}
});

test("an error without a status is a network error with no status", async () => {
	const sdk = fakeSdk(() => { throw new TypeError("fetch failed"); });
	await assert.rejects(provider(sdk.generateContent).generateJson(request), (error: unknown) => {
		assert.ok(error instanceof LlmProviderError);
		assert.equal(error.kind, "network");
		assert.equal(error.status, undefined);
		return true;
	});
});

test("a call that never resolves ends at the timeout as a timeout error with no status", async () => {
	const neverResolves: GeminiGenerateContent = () => new Promise<never>(() => {});
	const started = performance.now();
	const release = keepAliveFor(5000);
	await assert.rejects(provider(neverResolves, { timeoutMs: 50 }).generateJson(request), (error: unknown) => {
		assert.ok(error instanceof LlmProviderError);
		assert.equal(error.kind, "timeout");
		assert.equal(error.status, undefined);
		return true;
	}).finally(release);
	assert.ok(performance.now() - started < 5000, "it should end near the 50 ms timeout");
});

test("a call the SDK rejects after the timeout is still a timeout, not the SDK's error", async () => {
	const rejectsLate: GeminiGenerateContent = (params) => new Promise<never>((_, reject) => {
		params.config?.abortSignal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { status: 500 })));
	});
	const release = keepAliveFor(5000);
	await assert.rejects(provider(rejectsLate, { timeoutMs: 20 }).generateJson(request), (error: unknown) => {
		assert.ok(error instanceof LlmProviderError);
		assert.equal(error.kind, "timeout");
		assert.equal(error.status, undefined);
		return true;
	}).finally(release);
});

test("an API key in an error message is scrubbed before it can be logged", async () => {
	const sdk = fakeSdk(() => { throw new Error("bad key AIzaSyA1b2C3d4E5f6G7h8I9j0K1L2M3N4O5P6 in request"); });
	await assert.rejects(provider(sdk.generateContent).generateJson(request), (error: unknown) => {
		assert.ok(error instanceof LlmProviderError);
		assert.doesNotMatch(error.message, /AIza/);
		assert.match(error.message, /\[REDACTED API KEY\]/);
		return true;
	});
});
