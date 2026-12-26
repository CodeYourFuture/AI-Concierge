// Checks for personal-data redaction: one subtest per corpus case, then what the corpus can't express.
import assert from "node:assert/strict";
import test from "node:test";
import { buildAllowlist, redactPii } from "../utils/piiScanner.js";
import { PII_CORPUS } from "./fixtures/piiCorpus.js";

for (const { id, text, mustRemove = [], mustKeep = [], categories, unchanged, allowlistFrom } of PII_CORPUS) {
	test(id, () => {
		const result = redactPii(text, allowlistFrom === undefined ? {} : { allowlist: buildAllowlist(allowlistFrom) });
		if (unchanged) {
			assert.equal(result.text, text);
			assert.equal(result.redacted, false);
		}
		for (const value of [...mustRemove, ...mustKeep]) assert.ok(text.includes(value), `the case's text contains ${value}`);
		for (const value of mustRemove) assert.ok(!result.text.includes(value), `${value} is still in: ${result.text}`);
		for (const value of mustKeep) assert.ok(result.text.includes(value), `${value} is gone from: ${result.text}`);
		if (categories !== undefined) assert.deepEqual([...result.categories].sort(), [...categories].sort());
	});
}

// The issue's acceptance criteria: at least 100 examples, and no false positives on expense questions.
test("the corpus has 100+ cases and 15+ expense questions, with unique ids, and every case checks something", () => {
	assert.ok(PII_CORPUS.length >= 100, `${PII_CORPUS.length} cases`);
	assert.ok(PII_CORPUS.filter(({ id }) => id.startsWith("expense-")).length >= 15);
	assert.equal(new Set(PII_CORPUS.map(({ id }) => id)).size, PII_CORPUS.length);
	for (const piiCase of PII_CORPUS) {
		assert.ok(piiCase.unchanged || piiCase.categories !== undefined, `${piiCase.id} needs unchanged or categories`);
	}
});

test("each category gets its own marker, and a cue is kept", () => {
	assert.equal(
		redactPii("Email learner@example.org, call 07700 900123, ref 482913756.").text,
		"Email [REDACTED EMAIL], call [REDACTED PHONE], ref [REDACTED NUMBER].",
	);
	assert.equal(
		redactPii("NI QQ 12 34 56 C, 12 Baker Street, NW1 6XE, born on 3 April 1990.").text,
		"NI [REDACTED NI NUMBER], [REDACTED ADDRESS], [REDACTED POSTCODE], born on [REDACTED DATE OF BIRTH].",
	);
	assert.equal(redactPii("My name is Sara Yusuf and I want to learn coding.").text, "My name is [REDACTED NAME] and I want to learn coding.");
	assert.equal(redactPii("Hi, I'm Mohammed.").text, "Hi, I'm [REDACTED NAME].");
});

test("buildAllowlist stores every detector's matches normalised, and emails published as name AT domain", () => {
	const allowlist = buildAllowlist("Email Laptops@CodeYourFuture.io or laptop AT codeyourfuture.io, or call 020  7946 0999 by 2027-01-15.");

	assert.deepEqual(allowlist, new Set(["laptops@codeyourfuture.io", "laptop@codeyourfuture.io", "02079460999"]));
	assert.equal(redactPii("Call 020 7946 0999 or email LAPTOPS@codeyourfuture.io.", { allowlist }).redacted, false);
});

// What the scanner doesn't catch, so "PII redaction" isn't read as "no PII can ever reach the model".
for (const [input, why] of [
	["i'm sara", "a weak cue needs a capitalised name, or \"i'm tired\" would be redacted"],
	["Sara here, quick question", "nothing before the name says it is one"],
	["sara dot yusuf at example dot org", "only emails written with @ are detected"],
	["5 Church Way", "way, walk, view, hill, place, court and row aren't street words, to avoid false positives"],
	["5 elm close", "close and drive are only detected with a capital, so lowercase ones aren't"],
	["12 oak drive", "close and drive are only detected with a capital, so lowercase ones aren't"],
	["I live in E1", "an outward code alone names an area, and is too short to tell from other codes"],
	["My account number is 31926819", "it has fewer than 9 digits, like an order number, and there's no bank-account cue"],
	["My reference is UC123456789", "the number pattern can't start right after a letter"],
] as const) {
	test.todo(`not caught: ${input} (${why})`, () => assert.notEqual(redactPii(input).text, input));
}

// Every message passes through these patterns, so one that backtracks would slow every request.
test("a 4,000-character adversarial message (the request limit) is redacted in under 50 ms", () => {
	const input = "my name is 12 34 56 78 I'm Sara 07700 900 born on 3 12a High ".repeat(70).slice(0, 4000);
	const start = performance.now();
	redactPii(input);
	const elapsed = performance.now() - start;
	assert.equal(input.length, 4000);
	assert.ok(elapsed < 50, `took ${elapsed.toFixed(1)} ms`);
});
