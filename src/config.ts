import { z } from "zod";

/** The one place the default Gemini model is written down. */
export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

/** How many recent chat messages are sent to the model with each question. */
export const HISTORY_MAX_MESSAGES = 8;

/** Each history message is cut to this many characters before it reaches the model. */
export const HISTORY_MAX_MESSAGE_CHARS = 2000;

/** Pages read for live start-date evidence when LIVE_WEBSITE_URLS is not set. */
export const DEFAULT_LIVE_WEBSITE_URLS: readonly string[] = ["https://codeyourfuture.io/train-with-us/"];

/** Turns "" or "   " into undefined, so an empty line in .env counts as "not set". */
const optionalText = z.preprocess(
	(value) => (typeof value === "string" && value.trim().length === 0 ? undefined : value),
	z.string().trim().optional(),
);

const envSchema = z.object({
	PORT: optionalText.pipe(z.coerce.number<string | undefined>().int().min(1).max(65_535).default(3000)),
	GEMINI_API_KEY: optionalText,
	DATABASE_URL: optionalText,
	GEMINI_MODEL: optionalText.transform((value) => value ?? DEFAULT_GEMINI_MODEL),
	// Gemini's prices in US dollars per million tokens. The defaults are gemini-3.8-flash's 2027 prices.
	GEMINI_INPUT_USD_PER_MTOK: optionalText.pipe(z.coerce.number<string | undefined>().min(0).default(1.5)),
	GEMINI_OUTPUT_USD_PER_MTOK: optionalText.pipe(z.coerce.number<string | undefined>().min(0).default(7.5)),
	// The most the whole app spends on Gemini per UTC day, kept in Postgres. There is no "0 means off".
	DAILY_SPEND_CAP_USD: optionalText.pipe(z.coerce.number<string | undefined>().positive().default(5)),
	LIVE_WEBSITE_URLS: optionalText.transform((value): readonly string[] => {
		const urls = value?.split(",").map((url) => url.trim()).filter(Boolean) ?? [];
		return urls.length > 0 ? urls : DEFAULT_LIVE_WEBSITE_URLS;
	}),
	// Planned settings get added here when their feature lands, e.g.
	// NOTION_TOKEN (#42) and RATE_LIMIT_PER_MIN (#44).
});

export type AppConfig = Readonly<z.infer<typeof envSchema>>;

/** Reads and checks environment variables. Throws one clear error listing every bad value. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
	const result = envSchema.safeParse(env);
	if (!result.success) {
		const problems = result.error.issues
			.map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
			.join("\n");
		throw new Error(`Invalid environment configuration:\n${problems}`);
	}
	return Object.freeze(result.data);
}