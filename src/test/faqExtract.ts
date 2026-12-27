import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readFaqPage, STAFF_MENTION_TEXT } from "../sync/faqExtract.js";
import { block, bullet, FakeNotion, heading, paragraph, text, toggle, type Tree } from "./notionFake.js";

const PAGE = "page-trainee";

async function read(trees: readonly Tree[]) {
	const notion = new FakeNotion();
	notion.setPage(PAGE, trees);
	return { notion, ...(await readFaqPage(notion, PAGE, "trainee")) };
}

describe("readFaqPage", () => {
	test("each toggle is one answer: title is the question, content the answer, the heading above it the section", async () => {
		const { answers, problems } = await read([
			paragraph("This page will help you find some answers."),
			heading("I want to know more about the courses"),
			[toggle("Are your courses free?", "t1"), [paragraph("Yes! All our courses are free.")]],
			[toggle("Which cities are you in?", "t2"), [paragraph("We are in:"), bullet("Glasgow"), bullet("London")]],
			heading("Leaving the course"),
			[toggle("Can I pause my course?", "t3"), [paragraph("Talk to your coordinator.")]],
		]);
		assert.deepEqual(problems, []);
		assert.deepEqual(
			answers.map(({ blockId, section, question, body, audience }) => ({ blockId, section, question, body, audience })),
			[
				{ blockId: "t1", section: "I want to know more about the courses", question: "Are your courses free?", body: "Yes! All our courses are free.", audience: "trainee" },
				{ blockId: "t2", section: "I want to know more about the courses", question: "Which cities are you in?", body: "We are in:\n- Glasgow\n- London", audience: "trainee" },
				{ blockId: "t3", section: "Leaving the course", question: "Can I pause my course?", body: "Talk to your coordinator.", audience: "trainee" },
			],
		);
	});

	test("never opens child pages or databases such as Master FAQ Table and People", async () => {
		const masterTable = { ...block("child_database", { title: "Master FAQ Table" }, { id: "master" }), has_children: true };
		const people = { ...block("child_page", { title: "People" }, { id: "people" }), has_children: true };
		const { notion, answers } = await read([masterTable, people, [toggle("Q?", "t1"), [paragraph("A.")]]]);
		assert.deepEqual(answers.map((answer) => answer.blockId), ["t1"]);
		assert.deepEqual(notion.calls, [`children ${PAGE}`, "children t1"]);
	});

	test("a toggle heading that holds toggles is a section; one that holds text is an answer", async () => {
		const sectionHeading = block("heading_2", { rich_text: [text("Eligibility")], is_toggleable: true }, { id: "h1" });
		const answerHeading = block("heading_3", { rich_text: [text("Do I need a laptop?")], is_toggleable: true }, { id: "h2" });
		const { answers } = await read([
			[sectionHeading, [[toggle("Am I eligible?", "t1"), [paragraph("Probably.")]]]],
			[answerHeading, [paragraph("We can lend you one.")]],
		]);
		assert.deepEqual(
			answers.map(({ blockId, section, question }) => ({ blockId, section, question })),
			[
				{ blockId: "t1", section: "Eligibility", question: "Am I eligible?" },
				{ blockId: "h2", section: "Eligibility", question: "Do I need a laptop?" },
			],
		);
	});

	test("reports empty answers and empty questions instead of storing them", async () => {
		const { answers, problems } = await read([
			toggle("Is this answered?", "empty"),
			[toggle("Only blank lines?", "blank"), [paragraph("   "), block("divider", {})]],
			[toggle("   ", "untitled"), [paragraph("An answer with no question.")]],
			[toggle("Fine?", "ok"), [paragraph("Yes.")]],
		]);
		assert.deepEqual(answers.map((answer) => answer.blockId), ["ok"]);
		assert.deepEqual(problems, [
			{ blockId: "empty", error: "empty_answer" },
			{ blockId: "blank", error: "empty_answer" },
			{ blockId: "untitled", error: "empty_question" },
		]);
	});

	test("replaces staff mentions and redacts personal contact details, keeping shared CYF mailboxes", async () => {
		const mention = text("@Jo Bloggs", { type: "mention", mention: { type: "user" } });
		const { answers } = await read([
			[
				toggle("Who do I contact?", "t1"),
				[
					block("paragraph", { rich_text: [text("Ask "), mention, text(" or email jo.bloggs@gmail.com.")] }),
					paragraph("Call 07700 900123, or write to laptops@codeyourfuture.io."),
					block("paragraph", { rich_text: [text("Email us", { href: "mailto:jo.bloggs@gmail.com" })] }),
				],
			],
		]);
		const [answer] = answers;
		assert.equal(
			answer?.body,
			`Ask ${STAFF_MENTION_TEXT} or email [REDACTED EMAIL].\nCall [REDACTED PHONE], or write to laptops@codeyourfuture.io.\nEmail us`,
		);
		assert.deepEqual([...(answer?.redacted ?? [])].sort(), ["email", "phone number"]);
	});

	test("keeps CYF's office address, written either way, but redacts anyone else's", async () => {
		const { answers } = await read([
			[
				toggle("How do I return my CYF laptop?", "t1"),
				[
					paragraph("Use the following address: CYF - 4th floor Blue Star House, 234-244 Stockwell Road, London, SW9 9SP, UK."),
					paragraph("Or: 234-244 Stockwell Rd, London, SW9 9SP."),
					paragraph("Not to my flat at 12 Elm Street, London, E1 6AN."),
				],
			],
		]);
		assert.equal(
			answers[0]?.body,
			"Use the following address: CYF - 4th floor Blue Star House, 234-244 Stockwell Road, London, SW9 9SP, UK.\n" +
				"Or: 234-244 Stockwell Rd, London, SW9 9SP.\n" +
				"Not to my flat at [REDACTED ADDRESS], London, [REDACTED POSTCODE].",
		);
		assert.deepEqual([...(answers[0]?.redacted ?? [])].sort(), ["address", "postcode"]);
	});

	test("keeps ids in link URLs, but redacts a link that holds a phone number or email", async () => {
		const link = (label: string, href: string) => text(label, { href });
		const { answers } = await read([
			[
				toggle("How can I practise English?", "t1"),
				[
					block("paragraph", { rich_text: [text("Join an "), link("English language exchange", "https://www.meetup.com/onlinelanguageexchange/events/312345678/")] }),
					block("paragraph", { rich_text: [text("Or message "), link("Jo", "https://wa.me/447700900123")] }),
					paragraph("Order number 123456789 is not a link."),
				],
			],
		]);
		assert.equal(
			answers[0]?.body,
			"Join an [English language exchange](https://www.meetup.com/onlinelanguageexchange/events/312345678/)\n" +
				"Or message [Jo]([REDACTED LINK])\nOrder number [REDACTED NUMBER] is not a link.",
		);
		assert.deepEqual([...(answers[0]?.redacted ?? [])].sort(), ["id number", "phone number"]);
	});

	test("keeps links, numbered lists, nested toggles and table rows readable", async () => {
		const table = block("table", {}, { id: "table" });
		const { answers } = await read([
			[
				toggle("How do I apply?", "t1"),
				[
					block("paragraph", { rich_text: [text("Use the "), text("form", { href: "https://example.org/apply" })] }),
					block("numbered_list_item", { rich_text: [text("Fill it in")] }),
					[block("numbered_list_item", { rich_text: [text("Wait")] }), [bullet("about a week")]],
					[toggle("More detail"), [paragraph("Hidden text.")]],
					[table, [block("table_row", { cells: [[text("Day")], [text("Time")]] }), block("table_row", { cells: [[text("Sat")], [text("10:00")]] })]],
				],
			],
		]);
		assert.equal(
			answers[0]?.body,
			"Use the [form](https://example.org/apply)\n1. Fill it in\n2. Wait\n   - about a week\n**More detail**\nHidden text.\nDay | Time\nSat | 10:00",
		);
	});

	test("last edited time is the newest of the toggle and everything inside it", async () => {
		const { answers } = await read([
			[toggle("Q?", "t1"), [paragraph("Old."), [bullet("x"), [paragraph("New.", "2026-03-04T05:06:00.000Z")]]]],
		]);
		assert.equal(answers[0]?.lastEditedTime, "2026-03-04T05:06:00.000Z");
	});

	test("the content hash changes only when the stored text changes", async () => {
		const hashOf = async (answer: string, edited?: string) =>
			(await read([[toggle("Q?", "t1"), [paragraph(answer, edited)]]])).answers[0]?.contentHash;
		const original = await hashOf("Yes.");
		assert.match(original ?? "", /^[0-9a-f]{64}$/);
		assert.equal(await hashOf("Yes.", "2026-05-05T00:00:00.000Z"), original);
		assert.notEqual(await hashOf("No."), original);
	});
});
