import assert from "node:assert/strict";
import test from "node:test";
import { buildSystemInstructions, formatToday } from "../services/concierge.js";
import {
	asksAboutStartDates,
	extractDateSnippets,
	htmlToLines,
	isAllowedUrl,
	LiveWebsiteContext,
	type FetchLike,
} from "../services/liveWebsite.js";
import { DEFAULT_LIVE_WEBSITE_URLS } from "../config.js";

const urls = DEFAULT_LIVE_WEBSITE_URLS;

const PAGE = `<html><head><title>Train with us</title><script>var x = "Feb 3rd opens";</script></head><body>
<nav><a href="/volunteers/">Volunteers</a></nav>
<h4>When it runs</h4>
<p>Intro to Digital runs in February, April, June, September and November, from the 1st to the 28th of the month, so the earlier you join, the more time you have.</p>
<p><a class="btn" href="https://course1.codeyourfuture.io/sign-up?swcfpc=1">Apply now</a></p>
<p>Graduates work at Google &amp; the BBC.</p>
</body></html>`;

function htmlResponse(body: string, status = 200, headers: Record<string, string> = {}): ReturnType<FetchLike> {
	const all: Record<string, string> = { "content-type": "text/html; charset=UTF-8", ...headers };
	return Promise.resolve({
		status,
		ok: status >= 200 && status < 300,
		headers: { get: (name: string) => all[name.toLowerCase()] ?? null },
		text: () => Promise.resolve(body),
	});
}

test("detects start-date questions", () => {
	for (const question of [
		"When does the next course start?",
		"What is the next intake for Intro to Digital?",
		"Is registration still open? What's the deadline?",
		"which months does ITD run",
	]) assert.equal(asksAboutStartDates(question), true, question);
	assert.equal(asksAboutStartDates("Do I need coding experience?"), false);
});

test("only codeyourfuture.io https pages are allowed", () => {
	assert.equal(isAllowedUrl("https://codeyourfuture.io/train-with-us/"), true);
	assert.equal(isAllowedUrl("https://itd.codeyourfuture.io/"), true);
	assert.equal(isAllowedUrl("http://codeyourfuture.io/"), false);
	assert.equal(isAllowedUrl("https://codeyourfuture.io.evil.com/"), false);
	assert.equal(isAllowedUrl("https://evilcodeyourfuture.io/"), false);
	assert.equal(isAllowedUrl("file:///etc/passwd"), false);
});

test("extracts date lines and the apply link, ignoring scripts and navigation", () => {
	const snippets = extractDateSnippets(htmlToLines(PAGE, "https://codeyourfuture.io/train-with-us/"));
	assert.equal(snippets.length, 2);
	assert.match(snippets[0] ?? "", /runs in February, April, June, September and November/);
	assert.match(snippets[1] ?? "", /Apply now \(https:\/\/course1\.codeyourfuture\.io\/sign-up\)/);
	assert.ok(!snippets.join(" ").includes("Feb 3rd"));
});

test("fetches once, caches, and labels the evidence with its source", async () => {
	let calls = 0;
	const context = new LiveWebsiteContext({ urls, fetchImpl: () => { calls += 1; return htmlResponse(PAGE); } });
	const first = await context.getStartDateContext();
	await context.getStartDateContext();
	assert.equal(calls, 1);
	assert.match(first ?? "", /<live_website_page url="https:\/\/codeyourfuture\.io\/train-with-us\/"/);
});

test("serves the last good copy when a refresh fails, and never throws", async () => {
	let clock = 0;
	let fail = false;
	const context = new LiveWebsiteContext({
		urls,
		ttlMs: 10,
		now: () => clock,
		fetchImpl: () => (fail ? Promise.reject(new Error("offline")) : htmlResponse(PAGE)),
	});
	const good = await context.getStartDateContext();
	fail = true;
	clock = 1000;
	assert.equal(await context.getStartDateContext(), good);
});

test("returns undefined on errors, wrong content types, and off-site redirects", async () => {
	const broken = new LiveWebsiteContext({ urls, fetchImpl: () => htmlResponse("nope", 500) });
	const json = new LiveWebsiteContext({ urls, fetchImpl: () => htmlResponse("{}", 200, { "content-type": "application/json" }) });
	const redirect = new LiveWebsiteContext({
		urls,
		fetchImpl: () => htmlResponse("", 302, { location: "https://evil.example/" }),
	});
	assert.equal(await broken.getStartDateContext(), undefined);
	assert.equal(await json.getStartDateContext(), undefined);
	assert.equal(await redirect.getStartDateContext(), undefined);
});

test("prompt carries today's date, formatting rules, and live website evidence", () => {
	const today = new Date("2026-12-01T10:00:00Z");
	assert.match(formatToday(today), /Tuesday.*1 December 2026/);
	const withLive = buildSystemInstructions("(No matching FAQ evidence was found.)", undefined, {
		liveWebsite: "<live_website_page url=\"https://codeyourfuture.io/train-with-us/\"></live_website_page>",
		today,
	});
	assert.match(withLive, /Today's date is Tuesday, 1 December 2026/);
	assert.match(withLive, /LIVE WEBSITE INFORMATION/);
	assert.match(withLive, /RESPONSE FORMAT/);
	assert.doesNotMatch(buildSystemInstructions("(No matching FAQ evidence was found.)"), /LIVE WEBSITE INFORMATION/);
});
