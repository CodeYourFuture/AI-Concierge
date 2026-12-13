export type FaqSource = "Trainee FAQ.md" | "Volunteer FAQ.md";

export interface FaqEntry {
	readonly source: FaqSource;
	readonly section: string;
	readonly question: string;
	readonly answer: string;
}

const MAX_PASSAGE_CHARS = 3200;
interface ScoredFaqEntry {
	readonly entry: FaqEntry;
	readonly score: number;
}

const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
	apply: ["join", "signup", "register"],
	application: ["apply", "sign", "signup", "register"],
	course: ["programme", "program", "training"],
	cost: ["free", "price", "fee"],
	help: ["support", "assist"],
	home: ["remote", "online"],
	join: ["apply", "signup", "register"],
	leave: ["withdraw", "defer", "stop"],
	location: ["region", "city", "area"],
	online: ["remote", "virtual", "home"],
	remote: ["online", "virtual", "home"],
	salary: ["pay", "earn", "wage"],
	sign: ["apply", "join", "signup", "register"],
	signup: ["apply", "join", "register"],
	support: ["help"],
	time: ["hours", "commitment"],
	volunteer: ["volunteering", "volunteers"],
	cv: ["resume", "curriculum"],
	travel: ["transport", "transportation", "bus", "train"],
	transport: ["travel", "bus", "train"],
	reimbursement: ["reimbursed", "reimburse", "repayment", "expense", "claim"],
	reimbursed: ["reimbursement", "reimburse", "repayment", "expense", "claim"],
	form: ["claim", "expense"],
	laptop: ["computer", "device", "equipment", "loan", "borrow", "provided", "request"],
	computer: ["laptop", "device", "equipment"],
	tablet: ["ipad", "device", "computer"],
	ipad: ["tablet", "device"],
	specification: ["specifications", "spec", "requirements", "hardware", "minimum"],
	broken: ["fault", "repair", "damaged", "stopped", "working"],
	technical: ["tech", "IT", "support", "troubleshooting"],
	childcare: ["child", "baby", "infant", "nursery", "babysitting", "registered provider"],
	baby: ["child", "infant", "toddler"],
	child: ["baby", "children", "childcare"],
	expense: ["expenses", "reimbursement", "reimburse", "claim", "cost", "funding"],
	claim: ["expense", "reimbursement"],
	return: ["give back", "hand back", "post"],
	graduation: ["graduate", "finish", "completion"],
	request: ["apply", "ask", "obtain", "get"],
};

/** Extracts FAQ question-and-answer passages while retaining their section context. */
export function parseFaqMarkdown(markdown: string, source: FaqSource): FaqEntry[] {
	const entries: FaqEntry[] = [];
	const headings: string[] = [];
	let activeQuestion: string | undefined;
	let activeSection = "";
	let activeQuestionSection = "";
	let answerLines: string[] = [];

	const saveEntry = (): void => {
		if (activeQuestion === undefined) return;
		const answer = answerLines.join("\n").trim();
		for (const answerChunk of splitAnswerIntoChunks(answer)) {
			entries.push({
				source,
				section: activeQuestionSection,
				question: activeQuestion,
				answer: answerChunk,
			});
		}
	};

	for (const line of markdown.split(/\r?\n/)) {
		const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
		if (heading !== null) {
			if (activeQuestion !== undefined) answerLines.push(line);
			const level = heading[1]?.length ?? 1;
			const text = stripMarkdown(heading[2] ?? "");
			headings.length = level - 1;
			headings.push(text);
			activeSection = headings.join(" / ");
			continue;
		}

		const question = /^\s*-\s+\*\*(.+?)\*\*\s*$/.exec(line);
		const questionText = question === null ? undefined : stripMarkdown(question[1] ?? "");
		if (questionText !== undefined) {
			saveEntry();
			activeQuestion = questionText;
			activeQuestionSection = activeSection;
			answerLines = [];
			continue;
		}

		if (activeQuestion !== undefined) answerLines.push(line);
	}

	saveEntry();
	return entries;
}

/** Ranks FAQ entries using lexical matching over headings, questions, and answer text. */
export function searchFaqEntries(entries: readonly FaqEntry[], query: string, limit = 5): readonly FaqEntry[] {
	const queries = [...splitQuery(query), ...getDomainSearchQueries(query)];
	if (isAmbiguousParticipationQuery(query)) {
		queries.push("trainee course sign up", "volunteer start");
	}

	const combined = new Map<string, ScoredFaqEntry>();
	for (const searchQuery of queries) {
		for (const [rank, result] of rankFaqEntries(entries, searchQuery, limit).entries()) {
			const key = `${result.entry.source}\n${result.entry.question}\n${result.entry.answer}`;
			const previous = combined.get(key);
			combined.set(key, { entry: result.entry, score: (previous?.score ?? 0) + 1 / (50 + rank + 1) });
		}
	}
	return [...combined.values()]
		.sort((first, second) => second.score - first.score)
		.slice(0, Math.max(1, limit))
		.map(({ entry }) => entry);
}

function getDomainSearchQueries(query: string): string[] {
	const normalized = normalizeText(query);
	const related: string[] = [];

	if (/\b(laptop|computer|tablet|ipad)\b/.test(normalized)) {
		if (/\b(need|own|access|join|course)\b/.test(normalized)) {
			related.push("I do not have access to a computer or laptop can I still take this course");
		}
		if (/\b(spec|specification|requirement|minimum|hardware)\b/.test(normalized)) {
			related.push("Laptop specification for the course");
		}
		if (/\b(request|provide|provided|get|borrow|loan)\b/.test(normalized)) {
			related.push("I need a laptop for Intro to Programming how can I request it and what is the process");
		}
		if (/\b(return|keep|graduation|graduate|after)\b/.test(normalized)) {
			related.push("How do I return my CYF laptop loan valid for 12 months");
		}
	}

	if (/\b(childcare|child|baby|babies|expense|expenses|reimburse|reimbursement|travel|transport)\b/.test(normalized)) {
		related.push("I need financial support with barriers transport childcare expenses paid first reimbursed claim within 30 days Pastoral team");
		if (/\b(form|where|when|claim|reimburse|reimbursement)\b/.test(normalized)) {
			related.push("expenses claim form trainee expense policy regional Slack canvas submit claim within 30 days");
		}
	}

	if (/\b(cv|resume|curriculum)\b/.test(normalized)) {
		related.push("How does CYF help me in my job search CV profile review interview preparation");
	}

	if (/\bvolunteer(s|ing)?\b/.test(normalized)) {
	if (/\b(time|hours?|commit|commitment|minimum|how much|how long)\b/.test(normalized)) {
		related.push("I can only volunteer for a few hours what is the minimum expected commitment");
	}
	if (/\b(start|started|begin|first step|where do i)\b/.test(normalized)) {
		related.push("I want to volunteer where do I start");
	}
}

	return related;
}

function rankFaqEntries(entries: readonly FaqEntry[], query: string, limit: number): readonly ScoredFaqEntry[] {
	const terms = expandQueryTerms(tokenize(query));
	if (terms.size === 0) return [];

	const normalizedQuery = normalizeText(query);
	const documents = entries.map((entry) => ({
		entry,
		title: new Set(tokenize(`${entry.section} ${entry.question}`)),
		answer: new Set(tokenize(entry.answer)),
	}));
	const inverseFrequency = new Map([...terms.keys()].map((term) => [
		term,
		Math.log(1 + entries.length / (1 + documents.filter(({ title, answer }) => (
			title.has(term) || answer.has(term)
		)).length)),
	]));

	return documents.map(({ entry, title, answer }) => {
		let score = 0;
		for (const [term, weight] of terms) {
			const fieldWeight = title.has(term) ? 3 : answer.has(term) ? 1 : 0;
			score += weight * (inverseFrequency.get(term) ?? 0) * fieldWeight;
		}
		if (normalizedQuery.length > 4 && normalizeText(entry.question).includes(normalizedQuery)) {
			score += 4;
		}
		return { entry, score };
	})
		.filter((item) => item.score > 0)
		.sort((first, second) => second.score - first.score)
		.slice(0, Math.max(1, limit));
}

function splitQuery(query: string): string[] {
	const clauses = query.split(/\b(?:and|also|plus)\b|[,;]|\?/i)
		.map((part) => part.trim())
		.filter((part) => tokenize(part).length > 0);
	return clauses.length > 1 ? clauses : [query];
}

function isAmbiguousParticipationQuery(query: string): boolean {
	const normalized = normalizeText(query);
	return /\b(join|joining|sign up|signup|be part|get started)\b/.test(normalized)
		&& !/\b(trainee|student|volunteer|course|class|programme|program)\b/.test(normalized);
}

function tokenize(text: string): string[] {
	return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
		.map(normalizeToken);
}

function expandQueryTerms(tokens: readonly string[]): Map<string, number> {
	const expanded = new Map(tokens.map((token) => [normalizeToken(token), 1]));
	for (const rawToken of tokens) {
		const token = normalizeToken(rawToken);
		for (const synonym of SYNONYMS[token] ?? []) {
			for (const synonymToken of tokenize(synonym)) {
				if (!expanded.has(synonymToken)) expanded.set(synonymToken, 0.35);
			}
		}
	}
	return expanded;
}

function normalizeToken(token: string): string {
	if (token.endsWith("ies") && token.length > 4) return `${token.slice(0, -3)}y`;
	if (token.endsWith("ing") && token.length > 5) return token.slice(0, -3);
	if (token.endsWith("ed") && token.length > 4) return token.slice(0, -2);
	if (token.endsWith("s") && !token.endsWith("ss") && token.length > 3) return token.slice(0, -1);
	return token;
}

function normalizeText(text: string): string {
	return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function splitAnswerIntoChunks(answer: string): string[] {
	if (answer.length <= MAX_PASSAGE_CHARS) return [answer];
	const chunks: string[] = [];
	let current = "";
	const append = (segment: string): void => {
		const candidate = current.length === 0 ? segment : `${current}\n${segment}`;
		if (candidate.length > MAX_PASSAGE_CHARS && current.length > 0) {
			chunks.push(current);
			current = segment;
		} else {
			current = candidate;
		}
	};

	for (const line of answer.split("\n")) {
		if (line.length <= MAX_PASSAGE_CHARS) {
			append(line);
			continue;
		}
		let segment = "";
		for (const word of line.split(/(\s+)/)) {
			if (segment.length > 0 && segment.length + word.length > MAX_PASSAGE_CHARS) {
				append(segment);
				segment = word;
			} else {
				segment += word;
			}
		}
		if (segment.length > 0) append(segment);
	}
	if (current.length > 0 || chunks.length === 0) chunks.push(current);
	return chunks;
}

function stripMarkdown(value: string): string {
	return value
		.replaceAll(/`([^`]+)`/g, "$1")
		.replaceAll(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replaceAll(/\s+/g, " ")
		.trim();
}

