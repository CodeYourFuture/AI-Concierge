import assert from "node:assert/strict";
import test from "node:test";
import { HUMAN_HANDOFF_REPLY } from "../utils/stateMachine.js";
import { answering, chat, fakeGemini, fakeLedger, QUESTION, startApp } from "./helpers.js";

const HUMAN_SUPPORT = { reply: HUMAN_HANDOFF_REPLY, confidence: 0, topic: "learning-support", handoff: true };

test("routes /health, the page files, unknown paths and other methods", async (t) => {
	const url = await startApp(t, undefined);
	const health = await fetch(`${url}/health`);
	assert.equal(health.status, 200);
	assert.deepEqual(await health.json(), { status: "ok" });

	const page = await fetch(`${url}/`);
	assert.equal(page.status, 200);
	assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");

	const missing = await fetch(`${url}/secret.txt`);
	assert.equal(missing.status, 404);
	assert.deepEqual(await missing.json(), { error: "Not found" });

	const deleted = await fetch(`${url}/`, { method: "DELETE" });
	assert.equal(deleted.status, 405);
	assert.deepEqual(await deleted.json(), { error: "Method not allowed" });
});

test("a question is answered through Gemini, and a greeting without it", async (t) => {
	const gemini = fakeGemini(answering("You can apply through the CYF website."));
	const url = await startApp(t, gemini);
	const response = await chat(url);
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), {
		safeUserMessage: QUESTION,
		piiRedacted: false,
		result: { reply: "You can apply through the CYF website.", confidence: 0.95, topic: "cyf-training", handoff: false },
	});
	assert.equal(gemini.calls, 1);

	assert.equal((await chat(url, "hi")).status, 200);
	assert.equal(gemini.calls, 1, "greetings are answered without Gemini");
});

test("bad requests get 400 with a message", async (t) => {
	const url = await startApp(t, undefined);
	const cases = [
		["{not json", "Please send a valid, small JSON message."],
		[JSON.stringify({ message: "x".repeat(25_000), history: { messages: [] } }), "Please send a valid, small JSON message."],
		[JSON.stringify({ message: QUESTION }), "Please send a message and conversation history."],
	] as const;
	for (const [body, error] of cases) {
		const response = await fetch(`${url}/api/chat`, { method: "POST", body });
		assert.equal(response.status, 400);
		assert.deepEqual(await response.json(), { error });
	}
});

test("Gemini's rate limit gives 429 with a friendly message", async (t) => {
	const url = await startApp(t, fakeGemini(() => {
		throw Object.assign(new Error("quota"), { status: 429 });
	}), { ledger: fakeLedger({ allow: true }) });
	const response = await chat(url);
	assert.equal(response.status, 429);
	assert.deepEqual(await response.json(), { error: "The concierge is busy right now. Please try again in a moment." });
});

test("when the spend ledger refuses, a question gets the human-support reply in the usual shape", async (t) => {
	const gemini = fakeGemini(answering("You can apply through the CYF website."));
	const response = await chat(await startApp(t, gemini, { ledger: fakeLedger({ allow: false }) }));
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { safeUserMessage: QUESTION, piiRedacted: false, result: HUMAN_SUPPORT });
	assert.equal(gemini.calls, 0);
});

test("without Gemini, a question gets the human-support reply", async (t) => {
	const response = await chat(await startApp(t, undefined));
	assert.equal(response.status, 200);
	assert.deepEqual((await response.json()).result, HUMAN_SUPPORT);
});

test("personal data is redacted from the message, and a model reply containing it is replaced", async (t) => {
	const url = await startApp(t, fakeGemini(answering("Email someone@example.com to apply.")));
	const body = await (await chat(url, `${QUESTION} My email is jane@example.com`)).json();
	assert.equal(body.piiRedacted, true);
	assert.ok(!body.safeUserMessage.includes("jane@example.com"));
	assert.deepEqual(body.result, HUMAN_SUPPORT);
});
