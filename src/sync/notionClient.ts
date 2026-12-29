/**
 * A small read-only Notion API client: the two calls the FAQ sync needs, with pagination, a gentle
 * request rate and retries. Errors carry only the HTTP status and Notion's error code, never the token.
 */

/** The Notion API version this client is written against. */
export const NOTION_VERSION = "2022-06-28";

/** A Notion rich-text item, with the fields the sync reads. */
export interface NotionRichText {
	readonly type: string;
	readonly plain_text: string;
	readonly href: string | null;
	readonly mention?: { readonly type: string };
}

/** A Notion block. Its content is under the key named by `type`, e.g. block["toggle"]. */
export interface NotionBlock {
	readonly id: string;
	readonly type: string;
	readonly has_children: boolean;
	readonly last_edited_time: string;
	readonly [key: string]: unknown;
}

export interface NotionPage {
	readonly id: string;
	readonly url: string;
	readonly last_edited_time: string;
	readonly in_trash?: boolean;
	readonly archived?: boolean;
	readonly properties: Readonly<Record<string, unknown>>;
}

/** What the sync needs from Notion, so its tests can use a fake. */
export interface NotionReader {
	/** Throws NotionApiError with status 404 when the page doesn't exist or isn't shared with the integration. */
	getPage(pageId: string): Promise<NotionPage>;
	/** Every child block of a page or block, across all result pages. */
	listChildren(blockId: string): Promise<NotionBlock[]>;
}

/** A Notion API error. `code` is Notion's code, e.g. "object_not_found", "unauthorized" or "rate_limited". */
export class NotionApiError extends Error {
	public override readonly name = "NotionApiError";
	public readonly status: number;
	public readonly code: string;

	public constructor(status: number, code: string) {
		super(`Notion API ${status} ${code}`);
		this.status = status;
		this.code = code;
	}
}

export interface NotionHttpClientOptions {
	readonly token: string;
	readonly fetch?: typeof globalThis.fetch;
	readonly sleep?: (ms: number) => Promise<void>;
	/** The least time between two requests. Notion allows about 3 a second on average. */
	readonly minIntervalMs?: number;
	/** Retries after a 429, a 5xx or a network error, before giving up. */
	readonly maxRetries?: number;
	readonly timeoutMs?: number;
}

const API_BASE = "https://api.notion.com/v1";

export class NotionHttpClient implements NotionReader {
	private readonly token: string;
	private readonly fetch: typeof globalThis.fetch;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly minIntervalMs: number;
	private readonly maxRetries: number;
	private readonly timeoutMs: number;
	private nextRequestAt = 0;

	public constructor({
		token,
		fetch = globalThis.fetch,
		sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		minIntervalMs = 350,
		maxRetries = 4,
		timeoutMs = 20_000,
	}: NotionHttpClientOptions) {
		this.token = token;
		this.fetch = fetch;
		this.sleep = sleep;
		this.minIntervalMs = minIntervalMs;
		this.maxRetries = maxRetries;
		this.timeoutMs = timeoutMs;
	}

	public getPage(pageId: string): Promise<NotionPage> {
		return this.get<NotionPage>(`/pages/${encodeURIComponent(pageId)}`);
	}

	public async listChildren(blockId: string): Promise<NotionBlock[]> {
		const blocks: NotionBlock[] = [];
		let cursor: string | null = null;
		do {
			const query: string = cursor === null ? "" : `&start_cursor=${encodeURIComponent(cursor)}`;
			const page: { results: NotionBlock[]; has_more: boolean; next_cursor: string | null } = await this.get(
				`/blocks/${encodeURIComponent(blockId)}/children?page_size=100${query}`,
			);
			blocks.push(...page.results);
			cursor = page.has_more ? page.next_cursor : null;
		} while (cursor !== null);
		return blocks;
	}

	private async get<T>(path: string): Promise<T> {
		for (let attempt = 0; ; attempt += 1) {
			await this.throttle();
			let response: Response;
			try {
				response = await this.fetch(`${API_BASE}${path}`, {
					headers: { authorization: `Bearer ${this.token}`, "notion-version": NOTION_VERSION },
					signal: AbortSignal.timeout(this.timeoutMs),
				});
			} catch (error) {
				// A network error or timeout. Nothing from the request is in it, but its message isn't kept either.
				if (attempt >= this.maxRetries) throw new NotionApiError(0, error instanceof Error ? error.name : "network_error");
				await this.sleep(backoffMs(attempt));
				continue;
			}
			if (response.ok) return (await response.json()) as T;

			const code = await errorCode(response);
			const retryable = response.status === 429 || response.status >= 500;
			if (!retryable || attempt >= this.maxRetries) throw new NotionApiError(response.status, code);
			const retryAfterSeconds = Number(response.headers.get("retry-after"));
			await this.sleep(retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : backoffMs(attempt));
		}
	}

	/** Waits for this request's turn, minIntervalMs after the previous one. The slot is taken before waiting, so concurrent calls queue up. */
	private async throttle(): Promise<void> {
		const now = Date.now();
		const start = Math.max(now, this.nextRequestAt);
		this.nextRequestAt = start + this.minIntervalMs;
		if (start > now) await this.sleep(start - now);
	}
}

/** 0.5 s, 1 s, 2 s, 4 s ... */
function backoffMs(attempt: number): number {
	return 500 * 2 ** attempt;
}

/** Notion's error code from an error response body, e.g. "object_not_found". */
async function errorCode(response: Response): Promise<string> {
	try {
		const body = (await response.json()) as { code?: unknown };
		return typeof body.code === "string" ? body.code : `http_${response.status}`;
	} catch {
		return `http_${response.status}`;
	}
}
