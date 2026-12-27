/**
 * Turns a Notion FAQ page into answers. Each answer toggle is one answer: the toggle's title is the
 * question, its content is the answer, and the nearest heading above it is the section. Child pages
 * and databases (such as Master FAQ Table and People) are never opened.
 */
import { createHash } from "node:crypto";
import { buildAllowlist, redactPii, type PiiCategory } from "../utils/piiScanner.js";
import type { NotionBlock, NotionReader, NotionRichText } from "./notionClient.js";

export type Audience = "trainee" | "volunteer";

/**
 * CYF's own contact details that answers may give out: shared mailboxes and the office address (the laptop
 * return address). Any other email address, phone number, street address or postcode is redacted.
 */
export const APPROVED_FAQ_CONTACTS = buildAllowlist(
	[
		"volunteering@codeyourfuture.io",
		"laptops@codeyourfuture.io",
		"234-244 Stockwell Rd, London, SW9 9SP",
		"234-244 Stockwell Road, London, SW9 9SP",
	].join("\n"),
);

/** Stands in for a mention of a Notion user, so staff names never reach the knowledge base. */
export const STAFF_MENTION_TEXT = "the CYF team";

export interface FaqAnswer {
	/** The toggle's Notion block id. */
	readonly blockId: string;
	readonly section: string | null;
	readonly question: string;
	readonly body: string;
	readonly audience: Audience;
	/** The newest last_edited_time of the toggle and every block inside it, as an ISO string. */
	readonly lastEditedTime: string;
	/** sha256 of audience, section, question and body: the same hash means nothing to re-embed. */
	readonly contentHash: string;
	/** The kinds of personal detail redacted from this answer, for the log. */
	readonly redacted: readonly PiiCategory[];
}

export interface AnswerProblem {
	readonly blockId: string;
	readonly error: "empty_answer" | "empty_question";
}

export interface FaqPageContent {
	readonly answers: readonly FaqAnswer[];
	readonly problems: readonly AnswerProblem[];
}

/** A block with its children loaded. */
export interface BlockNode {
	readonly block: NotionBlock;
	readonly children: readonly BlockNode[];
}

/** Blocks that are never opened: they are other pages, not part of an answer. */
const SKIPPED_TYPES = new Set(["child_page", "child_database", "link_to_page", "unsupported"]);
const HEADING_TYPES = new Set(["heading_1", "heading_2", "heading_3"]);
/** How deep inside a toggle blocks are read. Deeper content is left out. */
const MAX_DEPTH = 8;

/** Reads a page's answers from Notion. Only toggles and toggle headings are opened. */
export async function readFaqPage(
	reader: NotionReader,
	pageId: string,
	audience: Audience,
	allowlist: ReadonlySet<string> = APPROVED_FAQ_CONTACTS,
): Promise<FaqPageContent> {
	const nodes: BlockNode[] = [];
	// One request at a time throughout, so a sync never sends Notion a burst.
	for (const block of await reader.listChildren(pageId)) {
		nodes.push(isToggle(block) ? await loadTree(reader, block, 1) : { block, children: [] });
	}
	return extractAnswers(nodes, audience, allowlist);
}

async function loadTree(reader: NotionReader, block: NotionBlock, depth: number): Promise<BlockNode> {
	if (!block.has_children || SKIPPED_TYPES.has(block.type) || depth > MAX_DEPTH) return { block, children: [] };
	const nodes: BlockNode[] = [];
	for (const child of await reader.listChildren(block.id)) nodes.push(await loadTree(reader, child, depth + 1));
	return { block, children: nodes };
}

/** Pure: the answers and problems in a page's loaded blocks. */
export function extractAnswers(
	nodes: readonly BlockNode[],
	audience: Audience,
	allowlist: ReadonlySet<string> = APPROVED_FAQ_CONTACTS,
): FaqPageContent {
	const answers: FaqAnswer[] = [];
	const problems: AnswerProblem[] = [];

	const visit = (siblings: readonly BlockNode[], startSection: string | null): void => {
		let section = startSection;
		for (const node of siblings) {
			const { block } = node;
			if (SKIPPED_TYPES.has(block.type)) continue;
			const title = richTextOf(block);
			if (HEADING_TYPES.has(block.type) && !isToggle(block)) {
				section = clean(plainText(title)) || section;
			} else if (HEADING_TYPES.has(block.type) && node.children.some((child) => isToggle(child.block))) {
				// A toggle heading that holds answer toggles is a section, not an answer. Like any heading, it is
				// also the section of what follows it.
				section = clean(plainText(title)) || section;
				visit(node.children, section);
			} else if (isToggle(block)) {
				const result = toAnswer(node, section, audience, allowlist);
				if ("error" in result) problems.push(result);
				else answers.push(result);
			}
		}
	};

	visit(nodes, null);
	return { answers, problems };
}

function toAnswer(
	node: BlockNode,
	section: string | null,
	audience: Audience,
	allowlist: ReadonlySet<string>,
): FaqAnswer | AnswerProblem {
	const blockId = node.block.id;
	const question = redactAnswerText(clean(plainText(richTextOf(node.block))), allowlist);
	if (question.text === "") return { blockId, error: "empty_question" };
	const body = redactAnswerText(clean(renderBlocks(node.children, "")), allowlist);
	if (body.text === "") return { blockId, error: "empty_answer" };
	const safeSection = section === null ? null : redactAnswerText(section, allowlist).text;

	return {
		blockId,
		section: safeSection,
		question: question.text,
		body: body.text,
		audience,
		lastEditedTime: newestEdit(node),
		contentHash: createHash("sha256")
			.update(JSON.stringify([audience, safeSection, question.text, body.text]))
			.digest("hex"),
		redacted: [...new Set([...question.categories, ...body.categories])],
	};
}

const URL_PATTERN = /\bhttps?:\/\/[^\s)<>\]]+/g;
/** In a URL only these are personal details: a long number there is usually a page or event id. */
const URL_PII: ReadonlySet<PiiCategory> = new Set(["email", "phone number"]);
/** Links that open a chat with one person, by phone number or username. */
const MESSAGING_LINK = /^https?:\/\/(?:wa\.me|(?:api\.|chat\.)?whatsapp\.com|t\.me|signal\.me)\//i;

/**
 * Redacts personal details. A link URL is kept whole unless it holds an email address or a phone
 * number, or opens a chat with one person (WhatsApp, Telegram, Signal), so ids in links such as meetup.com/.../events/123456789/ survive.
 */
export function redactAnswerText(input: string, allowlist: ReadonlySet<string>): { text: string; categories: PiiCategory[] } {
	const categories = new Set<PiiCategory>();
	const urls: string[] = [];
	// Private-use characters can't occur in Notion text, so the placeholders never clash with content.
	const masked = input.replace(URL_PATTERN, (url) => {
		const redacted = redactPii(url, { allowlist });
		const personal = MESSAGING_LINK.test(url)
			? (["phone number"] as const)
			: redacted.categories.filter((category) => URL_PII.has(category));
		personal.forEach((category) => categories.add(category));
		urls.push(personal.length > 0 ? "[REDACTED LINK]" : url);
		return `${urls.length - 1}`;
	});
	const result = redactPii(masked, { allowlist });
	result.categories.forEach((category) => categories.add(category));
	return {
		text: result.text.replace(/(\d+)/g, (_, index: string) => urls[Number(index)] ?? ""),
		categories: [...categories],
	};
}

/** A toggle block, or a heading that opens like one. */
function isToggle(block: NotionBlock): boolean {
	if (block.type === "toggle") return true;
	return HEADING_TYPES.has(block.type) && contentOf(block)["is_toggleable"] === true;
}

function newestEdit(node: BlockNode): string {
	let newest = node.block.last_edited_time;
	for (const child of node.children) {
		const childNewest = newestEdit(child);
		if (Date.parse(childNewest) > Date.parse(newest)) newest = childNewest;
	}
	return new Date(newest).toISOString();
}

/** Renders blocks as plain text with light Markdown: lists, bold headings, links and table rows. */
function renderBlocks(nodes: readonly BlockNode[], indent: string): string {
	const lines: string[] = [];
	let number = 0;
	for (const node of nodes) {
		const { block } = node;
		number = block.type === "numbered_list_item" ? number + 1 : 0;
		const text = plainText(richTextOf(block));
		const inner = (childIndent: string) => renderBlocks(node.children, childIndent);

		switch (block.type) {
			case "paragraph":
			case "callout":
			case "quote":
				if (text.trim() !== "") lines.push(`${indent}${block.type === "quote" ? "> " : ""}${text}`);
				lines.push(inner(indent));
				break;
			case "heading_1":
			case "heading_2":
			case "heading_3":
			case "toggle":
				if (text.trim() !== "") lines.push(`${indent}**${text.trim()}**`);
				lines.push(inner(indent));
				break;
			case "bulleted_list_item":
				lines.push(`${indent}- ${text}`, inner(`${indent}  `));
				break;
			case "numbered_list_item":
				lines.push(`${indent}${number}. ${text}`, inner(`${indent}   `));
				break;
			case "to_do":
				lines.push(`${indent}- [${contentOf(block)["checked"] === true ? "x" : " "}] ${text}`, inner(`${indent}  `));
				break;
			case "code":
				lines.push(`${indent}${text}`);
				break;
			case "table_row":
				lines.push(`${indent}${tableCells(block).join(" | ")}`);
				break;
			case "bookmark":
			case "embed":
			case "link_preview": {
				const url = contentOf(block)["url"];
				if (typeof url === "string") lines.push(`${indent}${url}`);
				break;
			}
			case "table":
			case "column_list":
			case "column":
			case "synced_block":
				lines.push(inner(indent));
				break;
			default:
				// Images, files, dividers, equations and other blocks carry no answer text.
				break;
		}
	}
	return lines.filter((line) => line !== "").join("\n");
}

function contentOf(block: NotionBlock): Record<string, unknown> {
	const content = block[block.type];
	return typeof content === "object" && content !== null ? (content as Record<string, unknown>) : {};
}

function richTextOf(block: NotionBlock): readonly NotionRichText[] {
	const richText = contentOf(block)["rich_text"];
	return Array.isArray(richText) ? (richText as NotionRichText[]) : [];
}

function tableCells(block: NotionBlock): string[] {
	const cells = contentOf(block)["cells"];
	return Array.isArray(cells) ? (cells as NotionRichText[][]).map((cell) => plainText(cell).trim()) : [];
}

/** Rich text as text. User mentions become STAFF_MENTION_TEXT; mailto: and tel: links keep only their text. */
export function plainText(items: readonly NotionRichText[]): string {
	return items
		.map((item) => {
			if (item.type === "mention" && item.mention?.type === "user") return STAFF_MENTION_TEXT;
			const href = item.href;
			if (href === null || href === item.plain_text || /^(?:mailto|tel):/i.test(href)) return item.plain_text;
			if (item.type === "mention") return item.plain_text;
			return `[${item.plain_text}](${href})`;
		})
		.join("");
}

/** Trims every line, and keeps at most one blank line in a row. */
function clean(text: string): string {
	return text
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t]+$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
