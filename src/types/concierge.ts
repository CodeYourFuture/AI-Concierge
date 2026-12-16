/** Roles allowed in the short conversation history sent with each request. */
export type MessageRole = "user" | "assistant";

/** Topic labels used to decide whether an answer is within the concierge's scope. */
export type ConciergeTopic =
	| "cyf-training"
	| "tech-careers"
	| "learning-support"
	| "outside-scope";

/** A single user or assistant turn. */
export interface ChatMessage {
	readonly role: MessageRole;
	readonly content: string;
}

/** Conversation messages supplied by the browser. */
export interface ConversationHistory {
	readonly messages: readonly ChatMessage[];
}

/** The validated answer shape returned by the concierge service. */
export interface ConciergeReply {
	readonly reply: string;
	readonly confidence: number;
	readonly topic: ConciergeTopic;
	readonly handoff: boolean;
}

/** The browser's chat request payload. */
export interface ChatApiRequest {
	readonly message: string;
	readonly history: ConversationHistory;
}

/** The server's response, including the redacted user message and routing result. */
export interface ChatApiResponse {
	readonly safeUserMessage: string;
	readonly piiRedacted: boolean;
	readonly result: ConciergeReply;
}

/** Where a reply came from: a Gemini answer, a fixed (canned) reply, or the human-support fallback. */
export type ReplySource = "model" | "canned" | "fallback";

/** Internal details about a reply. Logged by the server, never sent to the browser. */
export interface ReplyMeta {
	readonly source: ReplySource;
	/** Why a fallback was used, e.g. ["daily_spend_cap_reached"]. Empty for model and canned replies. */
	readonly fallbackReasons: readonly string[];
	/** What the Gemini call cost, when one was made. */
	readonly costUsd?: number;
	readonly tokens?: { readonly input: number; readonly output: number };
}

/** A reply plus its internal metadata. The server strips `meta` before responding. */
export interface ConciergeOutcome extends ConciergeReply {
	readonly meta: ReplyMeta;
}
