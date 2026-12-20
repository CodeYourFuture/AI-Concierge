import assert from "node:assert/strict";
import test from "node:test";
import { costMicros, estimateMicros, type TokenUsage } from "../services/spendLedger.js";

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

test("costMicros bills prompt and tool-use tokens as input, answer and thinking tokens as output, rounding up", () => {
	const cases: [usage: TokenUsage | undefined, expected: number | undefined][] = [
		[{ promptTokenCount: 100, candidatesTokenCount: 10 }, 225],
		[{ promptTokenCount: 100, toolUsePromptTokenCount: 60 }, 200],
		[{ candidatesTokenCount: 10, thoughtsTokenCount: 30 }, 400],
		[{ promptTokenCount: 1 }, 2], // 1.25 rounds up
		[undefined, undefined],
		[{}, undefined],
	];
	for (const [usage, expected] of cases) {
		assert.equal(costMicros(usage, prices), expected, JSON.stringify(usage));
	}
});
