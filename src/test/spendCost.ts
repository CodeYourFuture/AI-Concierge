import assert from "node:assert/strict";
import test from "node:test";
import type { LlmUsage } from "../llm/types.js";
import { costMicros, estimateMicros } from "../services/spendLedger.js";

// $1.25 per million input tokens and $10 per million output tokens: 1.25 and 10 micro-dollars per token.
const prices = { inputUsdPerMTok: 1.25, outputUsdPerMTok: 10 };

test("estimateMicros counts 3 characters per input token and twice maxOutputTokens, rounding up", () => {
	const cases: [promptChars: number, maxOutputTokens: number, expected: number][] = [
		[600, 0, 250], // 200 input tokens
		[601, 0, 252], // a part token counts as a whole one: 201 tokens cost 251.25, rounded up
		[0, 100, 2000], // 200 output tokens: thinking can go past maxOutputTokens
		[3000, 700, 15_250],
	];
	for (const [promptChars, maxOutputTokens, expected] of cases) {
		assert.equal(estimateMicros(promptChars, maxOutputTokens, prices), expected, `${promptChars}, ${maxOutputTokens}`);
	}
});

/** A usage record with the given counts; the rest are zero. */
function usage(inputTokens: number, outputTokens = 0, thinkingTokens = 0, cachedInputTokens = 0): LlmUsage {
	return { inputTokens, cachedInputTokens, outputTokens, thinkingTokens };
}

test("costMicros bills input tokens as input, answer and thinking tokens as output, rounding up", () => {
	const cases: [usage: LlmUsage | undefined, expected: number | undefined][] = [
		[usage(100, 10), 225],
		[usage(160), 200], // prompt and tool-use tokens are one input count
		[usage(0, 10, 30), 400], // thinking is billed as output
		[usage(1), 2], // 1.25 rounds up
		[usage(100, 0, 0, 60), 125], // cached tokens are already inside inputTokens: not added again
		[usage(0, 0, 0), 0], // a free call is zero, which is not the same as unknown
		[undefined, undefined], // no usage from the provider
	];
	for (const [counts, expected] of cases) {
		assert.equal(costMicros(counts, prices), expected, JSON.stringify(counts));
	}
});
