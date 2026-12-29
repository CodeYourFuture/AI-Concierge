// A fake Notion for the sync tests: pages and block trees in memory, and a log of every call.
import { NotionApiError, type NotionBlock, type NotionPage, type NotionReader, type NotionRichText } from "../sync/notionClient.js";

export const EDITED = "2026-01-01T10:00:00.000Z";

let nextId = 0;

export function text(plain: string, extra: Partial<NotionRichText> = {}): NotionRichText {
	return { type: "text", plain_text: plain, href: null, ...extra };
}

export function block(type: string, content: Record<string, unknown>, { id, edited = EDITED }: { id?: string; edited?: string } = {}): NotionBlock {
	nextId += 1;
	return { id: id ?? `block-${nextId}`, type, has_children: false, last_edited_time: edited, [type]: content };
}

export const paragraph = (plain: string, edited?: string) => block("paragraph", { rich_text: [text(plain)] }, edited === undefined ? {} : { edited });
export const bullet = (plain: string) => block("bulleted_list_item", { rich_text: [text(plain)] });
export const heading = (plain: string) => block("heading_2", { rich_text: [text(plain)], is_toggleable: false });
export const toggle = (question: string, id?: string) => block("toggle", { rich_text: [text(question)] }, id === undefined ? {} : { id });

/** A block, or a block with its children. */
export type Tree = NotionBlock | readonly [NotionBlock, readonly Tree[]];

export class FakeNotion implements NotionReader {
	public readonly pages = new Map<string, NotionPage>();
	public readonly children = new Map<string, NotionBlock[]>();
	public readonly calls: string[] = [];

	/** Adds or replaces a page and its blocks. */
	public setPage(id: string, trees: readonly Tree[], lastEdited = EDITED, title = "Trainee FAQ"): void {
		this.pages.set(id, {
			id,
			url: `https://www.notion.so/${id.replace(/-/g, "")}`,
			last_edited_time: lastEdited,
			properties: { title: { type: "title", title: [{ plain_text: title }] } },
		});
		this.load(id, trees);
	}

	public async getPage(id: string): Promise<NotionPage> {
		this.calls.push(`page ${id}`);
		const page = this.pages.get(id);
		if (page === undefined) throw new NotionApiError(404, "object_not_found");
		return page;
	}

	public async listChildren(id: string): Promise<NotionBlock[]> {
		this.calls.push(`children ${id}`);
		return this.children.get(id) ?? [];
	}

	private load(parentId: string, trees: readonly Tree[]): void {
		this.children.set(
			parentId,
			trees.map((tree) => {
				if (!Array.isArray(tree)) return tree as NotionBlock;
				const [parent, kids] = tree as readonly [NotionBlock, readonly Tree[]];
				this.load(parent.id, kids);
				return { ...parent, has_children: kids.length > 0 };
			}),
		);
	}
}
