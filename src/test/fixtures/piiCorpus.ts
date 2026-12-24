// Synthetic redaction cases. Phone numbers are Ofcom drama numbers and emails use example.org.
import type { PiiCategory } from "../../utils/piiScanner.js";

export interface PiiCase {
	readonly id: string;
	readonly text: string;
	/** Substrings that must be gone from the output. */
	readonly mustRemove?: readonly string[];
	readonly mustKeep?: readonly string[];
	/** Expected categories, in any order. */
	readonly categories?: readonly PiiCategory[];
	/** A negative case: the output equals the input and nothing is redacted. */
	readonly unchanged?: true;
	/** Approved text to build the allowlist from for this case. */
	readonly allowlistFrom?: string;
	readonly note?: string;
}

const PUBLISHED = "For laptop help, email laptops@codeyourfuture.io or call 020 7946 0999.";

/** Cases with nothing to redact. */
const unchanged = (prefix: string, texts: readonly string[]): PiiCase[] =>
	texts.map((text, index) => ({ id: `${prefix}-${String(index + 1).padStart(2, "0")}`, text, unchanged: true }));

export const PII_CORPUS: readonly PiiCase[] = [
	{ id: "phone-01", text: "Call me on 07700 900123 after 5pm.", mustRemove: ["07700 900123"], mustKeep: ["after 5pm"], categories: ["phone number"] },
	{ id: "phone-02", text: "My mobile is 07700900456", mustRemove: ["07700900456"], categories: ["phone number"] },
	{ id: "phone-03", text: "My landline is 020 7946 0123.", mustRemove: ["020 7946 0123"], categories: ["phone number"] },
	{ id: "phone-04", text: "Text +44 7700 900789 if I miss class.", mustRemove: ["7700 900789"], mustKeep: ["if I miss class"], categories: ["phone number"] },
	{ id: "phone-05", text: "My home phone is (0161) 496 0234.", mustRemove: ["0161", "496 0234"], categories: ["phone number"] },
	{ id: "phone-06", text: "Ring 0161-496-0345 any time.", mustRemove: ["0161-496-0345"], categories: ["phone number"] },
	{ id: "phone-07", text: "My family's number is +963 944 123 456.", mustRemove: ["944 123 456"], categories: ["phone number"] },
	{ id: "phone-08", text: "You can reach my sister on +380 50 123 4567.", mustRemove: ["50 123 4567"], categories: ["phone number"] },

	{ id: "id-01", text: "My Universal Credit reference is 4829137560.", mustRemove: ["4829137560"], categories: ["id number"] },
	{ id: "id-02", text: "My student ID is 482913756.", mustRemove: ["482913756"], categories: ["id number"] },
	{ id: "id-03", text: "The case reference is 4829 1375 6012, can you check it?", mustRemove: ["4829 1375 6012"], mustKeep: ["can you check it?"], categories: ["id number"] },

	{
		id: "email-01",
		text: "Email me at learner@example.org or call +44 7700 900555",
		mustRemove: ["learner@example.org", "900555"],
		categories: ["email", "phone number"],
	},
	{
		id: "email-02",
		text: "Contact learner@example.org.",
		allowlistFrom: "Contact laptops@codeyourfuture.io or laptop AT codeyourfuture.io.",
		mustRemove: ["learner@example.org"],
		categories: ["email"],
		note: "An allowlist doesn't protect other addresses.",
	},
	{
		id: "email-03",
		text: "Contact laptop@codeyourfuture.io for laptop help.",
		allowlistFrom: "Contact laptops@codeyourfuture.io or laptop AT codeyourfuture.io.",
		unchanged: true,
		note: "Published in the name AT domain form.",
	},

	{ id: "name-01", text: "My name is Sara Yusuf and I want to learn coding.", mustRemove: ["Sara Yusuf"], mustKeep: ["and I want to learn coding."], categories: ["name"] },
	{ id: "name-02", text: "I am learning digital skills and want to explore tech careers.", unchanged: true },

	{ id: "financial-01", text: "My wife makes £30k/year.", mustRemove: ["£30k"], categories: ["financial"] },
	{ id: "financial-02", text: "I earn £25,000 per year, can I still apply?", mustRemove: ["£25,000"], mustKeep: ["can I still apply?"], categories: ["financial"] },
	{ id: "financial-03", text: "My annual salary is £30,000.", mustRemove: ["£30,000"], categories: ["financial"] },

	...unchanged("expense", [
		"Childcare will cost more than £100 per day. Can I claim it?",
		"When will I get my expenses reimbursed?",
		"What is the expense limit for travel to London class?",
		"Where is the expenses form?",
		"Is £100 per day the maximum for childcare?",
		"I spent £1,250.50 on a laptop repair. Can CYF cover it?",
		"The train ticket was $40.",
		"My bus pass cost €30 this month.",
		"Is there a travel limit of £50 per class?",
		"Can I claim travel if I live more than 25 miles away?",
		"Childcare costs £60 a session for my 2 children.",
		"I submitted my expenses on 15/01/2027. When will I be reimbursed?",
		"Will expenses submitted on 2027-01-31 be paid by 28 February?",
		"Can I claim £12.50 for lunch on a 10:00 - 16:00 class day?",
		"The expenses policy allows up to £1,000 per year for childcare.",
	]),

	...unchanged("date", [
		"Does the course start on 2027-01-15?",
		"Is the deadline 15/01/2027?",
		"The next intake starts 12 01 2027, is that right?",
		"Is class 10:00 - 13:00 on Saturday?",
		"Is the induction on 15 January?",
		"Can I join the Saturday 10am session?",
	]),

	...unchanged("number", [
		"I am 45 years old. Am I too old to apply?",
		"There are 120 trainees in my cohort.",
		"I finished school in 2019 and moved to the UK in 2022.",
		"My laptop runs Version 1.2.3.4.5 of the software.",
		"Order number 12345678 hasn't arrived yet.",
		"I have 2 kids aged 3 and 5",
	]),

	{
		id: "allowlist-01",
		text: "Email laptops@codeyourfuture.io or call 020 7946 0999 for laptop help.",
		allowlistFrom: PUBLISHED,
		unchanged: true,
	},
	{
		id: "allowlist-02",
		text: "Email laptops@codeyourfuture.io or call 020 7946 0999, not 07700 900321.",
		allowlistFrom: PUBLISHED,
		mustKeep: ["laptops@codeyourfuture.io", "020 7946 0999"],
		mustRemove: ["07700 900321"],
		categories: ["phone number"],
	},
];
