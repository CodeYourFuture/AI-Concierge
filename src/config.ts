import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { z } from "zod";

/** The one place the default Gemini model is written down. */
export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

/** How many recent chat messages are sent to the model with each question. */
export const HISTORY_MAX_MESSAGES = 8;

/** Each history message is cut to this many characters before it reaches the model. */
export const HISTORY_MAX_MESSAGE_CHARS = 2000;

/** Pages read for live start-date evidence when LIVE_WEBSITE_URLS is not set. */
export const DEFAULT_LIVE_WEBSITE_URLS: readonly string[] = ["https://codeyourfuture.io/train-with-us/"];

/** No proxy addresses are trusted unless TRUSTED_PROXIES is explicitly configured. */
export const DEFAULT_TRUSTED_PROXIES: readonly string[] = [];

/** True for an IP address ("10.0.0.5") or a CIDR range ("10.0.0.0/8", "2001:db8::/32"). */
export function isIpOrCidr(value: string): boolean {
	const [address = "", prefix, extra] = value.split("/");
	const version = isIP(address);
	if (version === 0 || extra !== undefined) return false;
	if (prefix === undefined) return true;
	return /^\d{1,3}$/.test(prefix) && Number(prefix) <= (version === 4 ? 32 : 128);
}

/**
 * Multiplies maxOutputTokens when reserving spend before a Gemini call.
 * Thinking tokens can go past maxOutputTokens, so the reservation assumes up to twice as many.
 * A code decision, not a deployment setting.
 */
export const OUTPUT_SAFETY_FACTOR = 2;

/** Turns "" or "   " into undefined, so an empty line in .env counts as "not set". */
const optionalText = z.preprocess(
	(value) => (typeof value === "string" && value.trim().length === 0 ? undefined : value),
	z.string().trim().optional(),
);

const envSchema = z.object({
	PORT: optionalText.pipe(z.coerce.number<string | undefined>().int().min(1).max(65_535).default(3000)),
	GEMINI_API_KEY: optionalText,
	GEMINI_MODEL: optionalText.transform((value) => value ?? DEFAULT_GEMINI_MODEL),
	LIVE_WEBSITE_URLS: optionalText.transform((value): readonly string[] => {
		const urls = value?.split(",").map((url) => url.trim()).filter(Boolean) ?? [];
		return urls.length > 0 ? urls : DEFAULT_LIVE_WEBSITE_URLS;
	}),
	// Per-client limits on POST /api/chat.
	RATE_LIMIT_PER_MIN: optionalText.pipe(z.coerce.number<string | undefined>().int().min(1).default(20)),
	RATE_LIMIT_PER_DAY: optionalText.pipe(z.coerce.number<string | undefined>().int().min(1).default(300)),
	// How many X-Forwarded-For entries our own proxies add. 0 ignores forwarding headers.
	TRUSTED_PROXY_HOPS: optionalText.pipe(z.coerce.number<string | undefined>().int().min(0).max(3).default(0)),
	// Comma-separated IPs or CIDR ranges of our own proxies. Forwarding headers are only read from them.
	TRUSTED_PROXIES: optionalText.transform((value, context): readonly string[] => {
		if (value === undefined) return DEFAULT_TRUSTED_PROXIES;
		const entries = value.split(",").map((entry) => entry.trim()).filter(Boolean);
		for (const entry of entries) {
			if (!isIpOrCidr(entry)) {
				context.addIssue({ code: "custom", message: `"${entry}" is not an IP address or CIDR range` });
			}
		}
		if (entries.length === 0) {
			context.addIssue({ code: "custom", message: "must list at least one IP address or CIDR range" });
		}
		return entries;
	}),
	PROXY_DIAGNOSTICS: optionalText
		.pipe(z.enum(["true", "false"]).optional())
		.transform((value) => value === "true"),
	// Daily Gemini spend cap for the whole app. There is no "0 means off".
	DAILY_SPEND_CAP_USD: optionalText.pipe(z.coerce.number<string | undefined>().positive().default(5)),
	GEMINI_INPUT_USD_PER_MTOK: optionalText.pipe(z.coerce.number<string | undefined>().min(0).default(1.5)),
	GEMINI_OUTPUT_USD_PER_MTOK: optionalText.pipe(z.coerce.number<string | undefined>().min(0).default(7.5)),
	// Where the daily spend total is saved. Unset means memory only.
	SPEND_STATE_FILE: optionalText.refine(
		(value) => value === undefined || isAbsolute(value),
		{ message: "must be an absolute path" },
	),
}).superRefine((config, context) => {
	if (config.TRUSTED_PROXY_HOPS > 0 && config.TRUSTED_PROXIES.length === 0) {
		context.addIssue({
			code: "custom",
			path: ["TRUSTED_PROXIES"],
			message: "must list trusted proxy IPs or CIDR ranges when TRUSTED_PROXY_HOPS is above 0",
		});
	}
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