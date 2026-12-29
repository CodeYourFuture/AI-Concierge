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
const CYF_ADDRESS = "use the following address: **CYF - 4th floor Blue Star House, 234-244 Stockwell Rd, London, SW9 9SP, UK**";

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
	{ id: "phone-09", text: "Ring 0161-496-0000 for the office.", mustRemove: ["0161-496-0000"], categories: ["phone number"], note: "Dashes, but not a date." },

	{ id: "id-01", text: "My Universal Credit reference is 4829137560.", mustRemove: ["4829137560"], categories: ["id number"] },
	{ id: "id-02", text: "My student ID is 482913756.", mustRemove: ["482913756"], categories: ["id number"] },
	{ id: "id-03", text: "The case reference is 4829 1375 6012, can you check it?", mustRemove: ["4829 1375 6012"], mustKeep: ["can you check it?"], categories: ["id number"] },

	{ id: "ni-01", text: "QQ 12 34 56 C", mustRemove: ["QQ 12 34 56 C"], categories: ["national insurance number"] },
	{ id: "ni-02", text: "QQ123456C", mustRemove: ["QQ123456C"], categories: ["national insurance number"] },
	{ id: "ni-03", text: "qq 12 34 56 c", mustRemove: ["qq 12 34 56 c"], categories: ["national insurance number"] },
	{ id: "ni-04", text: "NI: QQ 12 34 56", mustRemove: ["QQ 12 34 56"], categories: ["national insurance number"], note: "No suffix letter." },
	{ id: "ni-05", text: "My national insurance number is QQ 12 34 56 C, do you need it for the application?", mustRemove: ["QQ 12 34 56 C"], mustKeep: ["do you need it for the application?"], categories: ["national insurance number"] },
	{ id: "ni-06", text: "Mine is QQ 12 34 56 C and my husband's is QQ 65 43 21 D.", mustRemove: ["QQ 12 34 56 C", "QQ 65 43 21 D"], categories: ["national insurance number"] },

	{ id: "postcode-01", text: "Is there a class near E1 6AN?", mustRemove: ["E1 6AN"], categories: ["postcode"] },
	{ id: "postcode-02", text: "My postcode is SW1A 1AA", mustRemove: ["SW1A 1AA"], categories: ["postcode"] },
	{ id: "postcode-03", text: "my postcode is m4 2ab", mustRemove: ["m4 2ab"], categories: ["postcode"] },
	{ id: "postcode-04", text: "Postcode NW16XE, is that in London?", mustRemove: ["NW16XE"], mustKeep: ["is that in London?"], categories: ["postcode"] },
	{ id: "postcode-05", text: "B12 9QR is my postcode", mustRemove: ["B12 9QR"], categories: ["postcode"] },
	{ id: "postcode-06", text: "I live in M1 1AE, is there a class nearby?", mustRemove: ["M1 1AE"], mustKeep: ["is there a class nearby?"], categories: ["postcode"] },
	{ id: "postcode-07", text: "We just moved to BS1 4DJ.", mustRemove: ["BS1 4DJ"], categories: ["postcode"] },
	{ id: "postcode-08", text: "Send the laptop to 8 Park Lane, G2 3BZ", mustRemove: ["8 Park Lane", "G2 3BZ"], categories: ["address", "postcode"] },
	...unchanged("postcode-keep", ["I live in E1"]),

	{ id: "dob-01", text: "My date of birth is 03/04/1990.", mustRemove: ["03/04/1990"], mustKeep: ["My date of birth is"], categories: ["date of birth"] },
	{ id: "dob-02", text: "DOB: 3-4-90", mustRemove: ["3-4-90"], mustKeep: ["DOB:"], categories: ["date of birth"] },
	{ id: "dob-03", text: "D.O.B. 3.4.1990, is that needed?", mustRemove: ["3.4.1990"], mustKeep: ["D.O.B.", "is that needed?"], categories: ["date of birth"] },
	{ id: "dob-04", text: "I was born on the 3rd of April 1990 in Asmara.", mustRemove: ["3rd of April 1990"], mustKeep: ["I was born on", "in Asmara."], categories: ["date of birth"] },
	{ id: "dob-05", text: "Date of birth: 3 April 1990", mustRemove: ["3 April 1990"], mustKeep: ["Date of birth:"], categories: ["date of birth"] },
	{ id: "dob-06", text: "DOB April 3, 1990", mustRemove: ["April 3, 1990"], mustKeep: ["DOB"], categories: ["date of birth"] },
	{ id: "dob-07", text: "My birthday is 3 April, will there be a class that day?", mustRemove: ["3 April"], mustKeep: ["My birthday is", "will there be a class that day?"], categories: ["date of birth"] },
	{ id: "dob-08", text: "I was born in 1990 and want to change careers.", mustRemove: ["1990"], mustKeep: ["I was born in", "and want to change careers."], categories: ["date of birth"] },
	...unchanged("dob-keep", [
		"I was born in Syria",
		"no matter where you are born, what you studied",
		"The course starts on 3 April 2027",
		"My birthday is in spring",
	]),

	{ id: "address-01", text: "I live at 12 Baker Street.", mustRemove: ["12 Baker Street"], mustKeep: ["I live at"], categories: ["address"] },
	{ id: "address-02", text: "Can you post it to 12a High St?", mustRemove: ["12a High St"], categories: ["address"] },
	{ id: "address-03", text: "I live in Flat 3, 22 Grove Road.", mustRemove: ["Flat 3", "22 Grove Road"], categories: ["address"] },
	{ id: "address-04", text: "The parcel went to 7 Old Kent Rd.", mustRemove: ["7 Old Kent Rd"], categories: ["address"] },
	{ id: "address-05", text: "My new address is 45 Queen's Avenue, can I update it?", mustRemove: ["45 Queen's Avenue"], mustKeep: ["can I update it?"], categories: ["address"] },
	{ id: "address-06", text: "I'm in Apartment 12 on the second floor.", mustRemove: ["Apartment 12"], mustKeep: ["on the second floor."], categories: ["address"] },
	{ id: "address-07", text: "i live at 9 elm grove", mustRemove: ["9 elm grove"], categories: ["address"] },
	{ id: "address-08", text: "Please send it to 31 Mill Lane, LS6 2AB", mustRemove: ["31 Mill Lane", "LS6 2AB"], categories: ["address", "postcode"] },
	{ id: "address-09", text: "I live at 5 Elm Close", mustRemove: ["5 Elm Close"], mustKeep: ["I live at"], categories: ["address"] },
	{ id: "address-10", text: "12a Oak Tree Drive, Leeds", mustRemove: ["12a Oak Tree Drive"], mustKeep: [", Leeds"], categories: ["address"] },
	...unchanged("address-keep", [
		"It takes 10 minutes to walk from the station",
		"Is the class near St Pancras?",
		"I live at home with my kids",
		"There are 3 ways to apply",
		"Is the 31 January deadline close?",
		"Is the deadline 15 March close to Easter?",
		"Does session 2 finish close to 5pm?",
		"I have 2 kids and drive to class",
	]),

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

	{ id: "name-01", text: "My name is Sara Yusuf and I want to learn coding.", mustRemove: ["Sara Yusuf"], mustKeep: ["My name is", "and I want to learn coding."], categories: ["name"] },
	{ id: "name-02", text: "I am learning digital skills and want to explore tech careers.", unchanged: true },
	{ id: "name-strong-01", text: "my name is sara yusuf", mustRemove: ["sara yusuf"], mustKeep: ["my name is"], categories: ["name"] },
	{ id: "name-strong-02", text: "My name is José Álvarez", mustRemove: ["José Álvarez"], categories: ["name"] },
	{ id: "name-strong-03", text: "My name is O'Neil McDonald", mustRemove: ["O'Neil McDonald"], categories: ["name"] },
	{ id: "name-strong-04", text: "call me Dawit", mustRemove: ["Dawit"], mustKeep: ["call me"], categories: ["name"] },
	{ id: "name-strong-05", text: "My name's Amina.", mustRemove: ["Amina"], mustKeep: ["My name's"], categories: ["name"] },
	{ id: "name-strong-06", text: "Je m'appelle Amina Diallo et je veux apprendre", mustRemove: ["Amina Diallo"], mustKeep: ["Je m'appelle", "et je veux apprendre"], categories: ["name"] },
	{ id: "name-strong-07", text: "Mi nombre es Carlos Pérez", mustRemove: ["Carlos Pérez"], mustKeep: ["Mi nombre es"], categories: ["name"] },
	{ id: "name-strong-08", text: "اسمي أحمد", mustRemove: ["أحمد"], mustKeep: ["اسمي"], categories: ["name"] },
	{ id: "name-strong-09", text: "мене звати Олена", mustRemove: ["Олена"], mustKeep: ["мене звати"], categories: ["name"] },
	{ id: "name-strong-10", text: "my name is sara looking for courses", mustRemove: ["sara"], mustKeep: ["looking for courses"], categories: ["name"], note: "No boundary within 3 words: only the first word goes." },
	{ id: "name-weak-01", text: "I'm Sara Yusuf", mustRemove: ["Sara Yusuf"], mustKeep: ["I'm"], categories: ["name"] },
	{ id: "name-weak-02", text: "Hi, I'm Mohammed", mustRemove: ["Mohammed"], mustKeep: ["Hi, I'm"], categories: ["name"] },
	{ id: "name-weak-03", text: "I'm Sara and I need help", mustRemove: ["Sara"], mustKeep: ["and I need help"], categories: ["name"] },
	{ id: "name-weak-04", text: "This is Amina.", mustRemove: ["Amina"], mustKeep: ["This is"], categories: ["name"] },
	{ id: "name-weak-05", text: "I am Abdirahman from Leeds", mustRemove: ["Abdirahman"], mustKeep: ["from Leeds"], categories: ["name"] },
	{ id: "name-weak-06", text: "I'm O'Neil McDonald.", mustRemove: ["O'Neil McDonald"], categories: ["name"] },
	...unchanged("name-keep", [
		"I'm Nervous About Coding",
		"I am Looking For help",
		"I'm Ukrainian and want to join",
		"I'm Muslim, is there a prayer room?",
		"I'm in London",
		"I'm 34 and unemployed",
		"I'm New here.",
		"I am Interested in Intro to Digital",
		"Call me Monday.",
	]),
	{
		id: "mixed-01",
		text: "Hi, my name is Tsegay Berhane, my number is 07700 900234 and my postcode is E8 1DY.",
		mustRemove: ["Tsegay Berhane", "07700 900234", "E8 1DY"],
		categories: ["name", "phone number", "postcode"],
	},
	{
		id: "mixed-02",
		text: "I'm Leila Ahmadi and I was born on 12 May 1995.",
		mustRemove: ["Leila Ahmadi", "12 May 1995"],
		mustKeep: ["I was born on"],
		categories: ["name", "date of birth"],
	},
	{
		id: "mixed-03",
		text: "Hello, I'm Fatima Noori, email fatima.noori@example.org or text 07700 900345.",
		mustRemove: ["Fatima Noori", "fatima.noori@example.org", "07700 900345"],
		categories: ["name", "email", "phone number"],
	},
	{
		id: "mixed-04",
		text: "My NI number is QQ 12 34 56 C and I live at 14 Station Road, M14 5RT.",
		mustRemove: ["QQ 12 34 56 C", "14 Station Road", "M14 5RT"],
		categories: ["national insurance number", "address", "postcode"],
	},
	{
		id: "mixed-05",
		text: "Me llamo Ana Torres, DOB: 07/09/1988, and my Universal Credit reference is 4829137561.",
		mustRemove: ["Ana Torres", "07/09/1988", "4829137561"],
		categories: ["name", "date of birth", "id number"],
	},
	{
		id: "mixed-06",
		text: "Hi this is Bilal from Bradford, call me on 0161 496 0789 or write to Flat 5, 3 Mill Lane, BD1 2QR.",
		mustRemove: ["Bilal", "0161 496 0789", "Flat 5", "3 Mill Lane", "BD1 2QR"],
		mustKeep: ["from Bradford", "call me on"],
		categories: ["name", "phone number", "address", "postcode"],
	},
	...unchanged("place", [
		"Is the Stockwell office near the tube?",
		"It's a 10 minute walk from St Pancras, right?",
		"I'm moving to Birmingham next month.",
		"Are there classes in Birmingham, Manchester or Glasgow?",
		"How do I get to Stockwell Road from Brixton?",
		"Can I take the 345 bus to Stockwell Road?",
	]),
	...unchanged("course", [
		"I am doing Intro to Digital",
		"Is the Software Development Course full time?",
		"I'm in ITD, when does Intro to Programming start?",
		"Can I join Intro to Programming after Intro to Digital?",
	]),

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
		"Can I claim mileage for a 20 minute drive to class?",
	]),

	...unchanged("date", [
		"Does the course start on 2027-01-15?",
		"Is the deadline 15/01/2027?",
		"The next intake starts 12 01 2027, is that right?",
		"Is class 10:00 - 13:00 on Saturday?",
		"Is the induction on 15 January?",
		"Can I join the Saturday 10am session?",
		"Is the half-term break 2027-01-15 - 2027-01-20?",
		"Classes pause 15.01.2027 - 20.01.2027, right?",
	]),

	...unchanged("number", [
		"I am 45 years old. Am I too old to apply?",
		"There are 120 trainees in my cohort.",
		"I finished school in 2019 and moved to the UK in 2022.",
		"My laptop runs Version 1.2.3.4.5 of the software.",
		"Order number 12345678 hasn't arrived yet.",
		"I have 2 kids aged 3 and 5",
		"My order number is 123456, has it shipped?",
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
	{
		id: "allowlist-03",
		text: "Use our return address: 234-244 Stockwell Rd, London, SW9 9SP.",
		allowlistFrom: CYF_ADDRESS,
		unchanged: true,
		note: "CYF's own address, from the Trainee FAQ.",
	},
	{
		id: "allowlist-04",
		text: "Use our return address: 234-244 Stockwell Rd, London, SW9 9SP, not E1 6AN.",
		allowlistFrom: CYF_ADDRESS,
		mustKeep: ["234-244 Stockwell Rd", "SW9 9SP"],
		mustRemove: ["E1 6AN"],
		categories: ["postcode"],
	},
	{
		id: "allowlist-05",
		text: "Call 02079460999 for laptop help.",
		allowlistFrom: PUBLISHED,
		unchanged: true,
		note: "Published as 020 7946 0999.",
	},
];
