import type { AppConfig } from "../config.js";
import { LLM_TIMEOUT_MS } from "../config.js";
import { GeminiProvider } from "./gemini.js";
import type { LlmProvider } from "./types.js";

/** The provider named by LLM_PROVIDER, or undefined when its key isn't set. */
export function createLlmProvider(config: Pick<AppConfig, "GEMINI_API_KEY" | "LLM_PROVIDER" | "LLM_MODEL" | "LLM_REASONING_EFFORT">): LlmProvider | undefined {
	if (config.GEMINI_API_KEY === undefined) return undefined;
	return new GeminiProvider({
		apiKey: config.GEMINI_API_KEY,
		model: config.LLM_MODEL,
		reasoningEffort: config.LLM_REASONING_EFFORT,
		timeoutMs: LLM_TIMEOUT_MS,
	});
}
