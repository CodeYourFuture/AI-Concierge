import {
	FinishReason,
	GoogleGenAI,
	ThinkingLevel,
	type BlockedReason,
	type GenerateContentConfig,
	type GenerateContentParameters,
	type GenerateContentResponse,
	type GenerateContentResponseUsageMetadata,
} from "@google/genai";
import { z } from "zod";
import { LLM_TIMEOUT_MS } from "../config.js";
import { LlmProviderError, safeErrorMessage, statusToKind } from "./errors.js";
import type { LlmFinish, LlmJsonRequest, LlmJsonResult, LlmProvider, LlmUsage, ReasoningEffort } from "./types.js";

/** The temperature the concierge has always used. */
export const GEMINI_DEFAULT_TEMPERATURE = 0.2;

/** The one SDK method the adapter uses. Tests pass a fake in its place. */
export type GeminiGenerateContent = (params: GenerateContentParameters) => Promise<GenerateContentResponse>;

export interface GeminiOptions {
	readonly apiKey: string;
	readonly model: string;
	readonly temperature?: number | undefined;
	readonly reasoningEffort?: ReasoningEffort | undefined;
	readonly timeoutMs?: number | undefined;
	/** Replaces the SDK's generateContent, for tests. Production leaves it out. */
	readonly generateContent?: GeminiGenerateContent | undefined;
}

const THINKING_LEVEL: Readonly<Record<ReasoningEffort, ThinkingLevel>> = {
	low: ThinkingLevel.LOW,
	medium: ThinkingLevel.MEDIUM,
	high: ThinkingLevel.HIGH,
};

/** Finish reasons that mean Google withheld the answer. */
const REFUSED_FINISH_REASONS: ReadonlySet<string> = new Set([
	FinishReason.SAFETY,
	FinishReason.PROHIBITED_CONTENT,
	FinishReason.BLOCKLIST,
	FinishReason.SPII,
	FinishReason.RECITATION,
]);

export class GeminiProvider implements LlmProvider {
	public readonly name = "gemini" as const;
	public readonly model: string;
	private readonly temperature: number;
	private readonly reasoningEffort: ReasoningEffort | undefined;
	private readonly timeoutMs: number;
	private readonly generateContent: GeminiGenerateContent;

	public constructor(options: GeminiOptions) {
		this.model = options.model;
		this.temperature = options.temperature ?? GEMINI_DEFAULT_TEMPERATURE;
		this.reasoningEffort = options.reasoningEffort;
		this.timeoutMs = options.timeoutMs ?? LLM_TIMEOUT_MS;
		if (options.generateContent !== undefined) {
			this.generateContent = options.generateContent;
		} else {
			const client = new GoogleGenAI({ apiKey: options.apiKey });
			this.generateContent = (params) => client.models.generateContent(params);
		}
	}

	public async generateJson(request: LlmJsonRequest): Promise<LlmJsonResult> {
		const startedAt = performance.now();
		const signal = AbortSignal.timeout(this.timeoutMs);
		const config: GenerateContentConfig = {
			...(request.system === "" ? {} : { systemInstruction: request.system }),
			temperature: this.temperature,
			...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
			responseMimeType: "application/json",
			responseJsonSchema: z.toJSONSchema(request.schema),
			...(this.reasoningEffort === undefined
				? {}
				: { thinkingConfig: { thinkingLevel: THINKING_LEVEL[this.reasoningEffort] } }),
			abortSignal: signal,
		};

		let response: GenerateContentResponse;
		try {
			// Race against the signal too, so a call that ignores its abort signal still ends on time.
			response = await Promise.race([
				this.generateContent({
					model: this.model,
					contents: request.messages.map((message) => ({
						role: message.role === "assistant" ? "model" : "user",
						parts: [{ text: message.text }],
					})),
					config,
				}),
				whenAborted(signal),
			]);
		} catch (error) {
			throw toProviderError(error, signal);
		}

		const candidate = response.candidates?.[0];
		return {
			text: response.text ?? "",
			finish: mapFinish(candidate?.finishReason, response.promptFeedback?.blockReason),
			usage: mapUsage(response.usageMetadata),
			modelVersion: response.modelVersion || this.model,
			latencyMs: Math.round(performance.now() - startedAt),
		};
	}
}

/** Rejects when the signal aborts. Promise.race subscribes to it, so a late rejection is never unhandled. */
function whenAborted(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		signal.addEventListener("abort", () => reject(new Error("The model call timed out.")), { once: true });
	});
}

function mapFinish(finishReason: FinishReason | undefined, blockReason: BlockedReason | undefined): LlmFinish {
	if (blockReason !== undefined) return "refused";
	if (finishReason === FinishReason.STOP) return "stop";
	if (finishReason === FinishReason.MAX_TOKENS) return "max_tokens";
	if (finishReason !== undefined && REFUSED_FINISH_REASONS.has(finishReason)) return "refused";
	return "other";
}

/** Undefined when none of the four billed counts is present, so the caller can tell "unknown" from zero. */
function mapUsage(usage: GenerateContentResponseUsageMetadata | undefined): LlmUsage | undefined {
	if (usage === undefined) return undefined;
	const billedCounts = [
		usage.promptTokenCount,
		usage.toolUsePromptTokenCount,
		usage.candidatesTokenCount,
		usage.thoughtsTokenCount,
	];
	if (billedCounts.every((count) => count === undefined)) return undefined;
	return {
		inputTokens: (usage.promptTokenCount ?? 0) + (usage.toolUsePromptTokenCount ?? 0),
		cachedInputTokens: usage.cachedContentTokenCount ?? 0,
		outputTokens: usage.candidatesTokenCount ?? 0,
		thinkingTokens: usage.thoughtsTokenCount ?? 0,
	};
}

/** Turns anything the SDK threw into a LlmProviderError. Our own timeout comes first, whatever the SDK says. */
function toProviderError(error: unknown, signal: AbortSignal): LlmProviderError {
	if (signal.aborted) {
		return new LlmProviderError({
			kind: "timeout",
			provider: "gemini",
			status: undefined,
			message: "The model did not answer in time.",
		});
	}
	const status = typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
		? error.status
		: undefined;
	return new LlmProviderError({
		kind: statusToKind(status),
		provider: "gemini",
		status,
		message: safeErrorMessage(error instanceof Error ? error.message : undefined) ?? "The Gemini request failed.",
	});
}
