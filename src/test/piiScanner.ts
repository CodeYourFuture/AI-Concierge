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

test("every corpus case has a unique id and checks something", () => {
	assert.equal(new Set(PII_CORPUS.map(({ id }) => id)).size, PII_CORPUS.length);
	for (const piiCase of PII_CORPUS) {
		assert.ok(piiCase.unchanged || piiCase.categories !== undefined, `${piiCase.id} needs unchanged or categories`);
	}
});

test("phone and ID numbers get their own markers", () => {
	assert.equal(
		redactPii("Email learner@example.org, call 07700 900123, ref 482913756.").text,
		"Email [REDACTED EMAIL], call [REDACTED PHONE], ref [REDACTED NUMBER].",
	);
});

test("buildAllowlist stores every detector's matches normalised, and emails published as name AT domain", () => {
	const allowlist = buildAllowlist("Email Laptops@CodeYourFuture.io or laptop AT codeyourfuture.io, or call 020  7946 0999 by 2027-01-15.");

	assert.deepEqual(allowlist, new Set(["laptops@codeyourfuture.io", "laptop@codeyourfuture.io", "020 7946 0999"]));
	assert.equal(redactPii("Call 020 7946 0999 or email LAPTOPS@codeyourfuture.io.", { allowlist }).redacted, false);
});
