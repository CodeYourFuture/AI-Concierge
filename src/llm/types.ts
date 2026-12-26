import type { z } from "zod";

/** The providers the app can call. Only Gemini for now. */
export type LlmProviderName = "gemini";

/** How hard the model thinks, where the provider supports it. Unset means the provider's default. */
export type ReasoningEffort = "low" | "medium" | "high";

/** One turn of the conversation sent to the model, oldest first. */
export interface LlmMessage {
	readonly role: "user" | "assistant";
	readonly text: string;
}

/** What a caller asks for: instructions, the conversation, the shape of the JSON wanted back, and an optional output cap. */
export interface LlmJsonRequest {
	readonly system: string;
	readonly messages: readonly LlmMessage[];
	readonly schema: z.ZodType;
	/** Omitted means no cap, as the evaluation judge has always had. */
	readonly maxOutputTokens?: number | undefined;
}

/** Token counts in the shape we bill them. */
export interface LlmUsage {
	/** Billed input tokens, including cached ones. */
	readonly inputTokens: number;
	/** The part of inputTokens served from cache. Already counted in inputTokens: never add it again. */
	readonly cachedInputTokens: number;
	/** Visible answer tokens. */
	readonly outputTokens: number;
	/** Thinking tokens. Billed as output, but kept apart from outputTokens. */
	readonly thinkingTokens: number;
}

/** Why the model stopped. Anything not listed is "other". */
export type LlmFinish = "stop" | "max_tokens" | "refused" | "other";

export interface LlmJsonResult {
	/** The raw model output. It may be empty or invalid JSON: the caller parses it. */
	readonly text: string;
	readonly finish: LlmFinish;
	/** Undefined when the provider sent no billed counts, so "free" and "unknown" stay apart. */
	readonly usage: LlmUsage | undefined;
	/** The model version that answered, or the configured model when the response doesn't name one. */
	readonly modelVersion: string;
	readonly latencyMs: number;
}

/** A model provider. Adapters translate requests and responses; they never parse JSON or choose a reply. */
export interface LlmProvider {
	readonly name: LlmProviderName;
	readonly model: string;
	/** Throws LlmProviderError for every failure. */
	generateJson(request: LlmJsonRequest): Promise<LlmJsonResult>;
}
