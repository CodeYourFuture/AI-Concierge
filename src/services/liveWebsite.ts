/**
 * Fetches current course start-date information from the official CYF website.
 *
 * The FAQ only holds a month-by-month calendar. The website states the live
 * picture (which months Intro to Digital runs, its 1st-28th window, where to
 * apply), so for date questions we add those lines as extra evidence.
 */

const DEFAULT_TTL_MS = 60 * 60 * 1000;
const FAILURE_RETRY_MS = 60 * 1000;
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_HTML_CHARS = 1_500_000;
const MAX_REDIRECTS = 2;
const MAX_SNIPPETS = 8;
const MAX_SNIPPET_CHARS = 400;

const MONTH = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i;
const ORDINAL_DAY = /\b\d{1,2}(?:st|nd|rd|th)\b/i;
const START_WORDS = /\b(?:runs?|running|opens?|open now|reopens?|starts?|starting|begins?|closes?|deadline|intake|cohort|next)\b/i;
const APPLY_LABEL = /^(?:apply|apply now|sign up|register|register now|join)\b/i;

/** Minimal slice of `fetch` that the service needs; injectable for tests. */
export interface FetchLikeResponse {
	readonly status: number;
	readonly ok: boolean;
	readonly headers: { get(name: string): string | null };
	text(): Promise<string>;
}
export type FetchLike = (
	url: string,
	init: { readonly signal: AbortSignal; readonly redirect: "manual"; readonly headers: Record<string, string> },
) => Promise<FetchLikeResponse>;

export interface LiveWebsiteOptions {
	readonly urls: readonly string[];
	readonly ttlMs?: number;
	readonly timeoutMs?: number;
	readonly fetchImpl?: FetchLike;
	readonly now?: () => number;
}

/** Anything that can supply live start-date evidence to the concierge. */
export interface LiveContextProvider {
	getStartDateContext(): Promise<string | undefined>;
}

interface CacheEntry {
	/** When we last tried to refresh (drives the cache lifetime). */
	readonly checkedAt: number;
	/** When the snippets were really read from the site (shown to the model). */
	readonly retrievedAt: number;
	readonly snippets: readonly string[];
	readonly ok: boolean;
}

/** True for questions about when courses start, open, close or what the deadline is. */
export function asksAboutStartDates(text: string): boolean {
	return /\b(?:start(?:s|ing)?\s+dates?|begin(?:s|ning)?|next\s+(?:intake|cohort|course|class|itd|itp|sdc)|intakes?|cohorts?|deadlines?|opens?|opening|closes?|closing|re-?open(?:s|ing)?|calendar|apply\s+by|when\s+(?:is|does|do|will|can|should|are)|how\s+soon|what\s+(?:date|month)s?|which\s+months?|running\s+(?:now|currently)|currently\s+(?:open|running))\b/i.test(text);
}

/** Only https pages on codeyourfuture.io and its subdomains may be fetched. */
export function isAllowedUrl(candidate: string): boolean {
	try {
		const url = new URL(candidate);
		return url.protocol === "https:"
			&& (url.hostname === "codeyourfuture.io" || url.hostname.endsWith(".codeyourfuture.io"));
	} catch {
		return false;
	}
}

const ENTITIES: Readonly<Record<string, string>> = {
	amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ",
	rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", mdash: "—",
};

function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
		if (body.startsWith("#")) {
			const code = body[1]?.toLowerCase() === "x" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
			return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
		}
		return ENTITIES[body.toLowerCase()] ?? whole;
	});
}

/** Drops tracking/cache-busting parameters so links shown to people stay clean. */
function cleanLink(href: string, base: string): string | undefined {
	try {
		const url = new URL(decodeEntities(href), base);
		if (!isAllowedUrl(url.href)) return undefined;
		url.searchParams.delete("swcfpc");
		return url.href;
	} catch {
		return undefined;
	}
}

/** Converts page HTML into readable lines, keeping the target of apply/sign-up links. */
export function htmlToLines(html: string, baseUrl: string): string[] {
	const withLinks = html
		.replace(/<(script|style|noscript|svg|head)\b[\s\S]*?<\/\1>/gi, " ")
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_whole, href: string, inner: string) => {
			const label = decodeEntities(inner.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
			const link = APPLY_LABEL.test(label) ? cleanLink(href, baseUrl) : undefined;
			return link === undefined ? ` ${label} ` : ` ${label} (${link}) `;
		});

	return decodeEntities(
		withLinks
			.replace(/<\/(?:p|div|li|h[1-6]|section|article|tr|ul|ol|header|footer|br)>|<br\s*\/?>/gi, "\n")
			.replace(/<[^>]+>/g, " "),
	)
		.split("\n")
		.map((line) => line.replace(/\s+/g, " ").trim())
		.filter((line) => line.length > 0);
}

/** Keeps only lines that talk about when courses run, open, close or where to apply. */
export function extractDateSnippets(lines: readonly string[]): string[] {
	const snippets: string[] = [];
	for (const line of lines) {
		const talksAboutDates = (MONTH.test(line) || ORDINAL_DAY.test(line)) && START_WORDS.test(line);
		const isApplyLink = /^(?:apply|sign up|register|join)[^(]*\(https:\/\//i.test(line);
		if (!talksAboutDates && !isApplyLink) continue;
		const trimmed = line.length > MAX_SNIPPET_CHARS ? `${line.slice(0, MAX_SNIPPET_CHARS)}…` : line;
		if (!snippets.includes(trimmed)) snippets.push(trimmed);
		if (snippets.length >= MAX_SNIPPETS) break;
	}
	return snippets;
}

export class LiveWebsiteContext implements LiveContextProvider {
	private readonly urls: readonly string[];
	private readonly ttlMs: number;
	private readonly timeoutMs: number;
	private readonly fetchImpl: FetchLike;
	private readonly now: () => number;
	private readonly cache = new Map<string, CacheEntry>();
	private readonly inflight = new Map<string, Promise<CacheEntry>>();

	public constructor(options: LiveWebsiteOptions) {
		this.urls = options.urls.filter(isAllowedUrl);
		this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
		this.now = options.now ?? Date.now;
	}

	/** Returns prompt-ready evidence, or undefined when nothing could be read. Never throws. */
	public async getStartDateContext(): Promise<string | undefined> {
		const entries = await Promise.all(this.urls.map(async (url) => ({ url, entry: await this.load(url) })));
		const blocks = entries
			.filter(({ entry }) => entry.snippets.length > 0)
			.map(({ url, entry }) => [
				`<live_website_page url="${url}" retrieved="${new Date(entry.retrievedAt).toISOString()}">`,
				...entry.snippets.map((snippet) => `- ${snippet}`),
				"</live_website_page>",
			].join("\n"));
		return blocks.length === 0 ? undefined : blocks.join("\n\n");
	}

	private async load(url: string): Promise<CacheEntry> {
		const cached = this.cache.get(url);
		if (cached !== undefined) {
			const age = this.now() - cached.checkedAt;
			if (age < (cached.ok ? this.ttlMs : FAILURE_RETRY_MS)) return cached;
		}
		const running = this.inflight.get(url);
		if (running !== undefined) return running;

		const request = this.refresh(url, cached).finally(() => this.inflight.delete(url));
		this.inflight.set(url, request);
		return request;
	}

	private async refresh(url: string, previous: CacheEntry | undefined): Promise<CacheEntry> {
		try {
			const html = await this.download(url);
			const now = this.now();
			const entry: CacheEntry = {
				checkedAt: now,
				retrievedAt: now,
				snippets: extractDateSnippets(htmlToLines(html, url)),
				ok: true,
			};
			this.cache.set(url, entry);
			return entry;
		} catch (error) {
			console.warn("[concierge:live-website]", {
				url,
				errorType: error instanceof Error ? error.name : "UnknownError",
				servedStale: previous !== undefined,
			});
			// Keep serving the last good copy if there is one, and retry soon.
			const entry: CacheEntry = {
				checkedAt: this.now(),
				retrievedAt: previous?.retrievedAt ?? 0,
				snippets: previous?.snippets ?? [],
				ok: false,
			};
			this.cache.set(url, entry);
			return entry;
		}
	}

	private async download(startUrl: string): Promise<string> {
		let url = startUrl;
		for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
			const response = await this.fetchImpl(url, {
				signal: AbortSignal.timeout(this.timeoutMs),
				redirect: "manual",
				headers: { accept: "text/html", "user-agent": "cyf-concierge/1.0" },
			});
			if (response.status >= 300 && response.status < 400) {
				const location = response.headers.get("location");
				const next = location === null ? undefined : cleanLink(location, url);
				if (next === undefined) throw new Error("Redirect left the allowed site");
				url = next;
				continue;
			}
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const type = response.headers.get("content-type") ?? "";
			if (!/text\/html/i.test(type)) throw new Error("Not an HTML page");
			return (await response.text()).slice(0, MAX_HTML_CHARS);
		}
		throw new Error("Too many redirects");
	}
}
