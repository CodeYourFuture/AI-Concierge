export type PiiCategory = "email" | "phone number" | "id number" | "name" | "financial";

export interface RedactionResult {
  readonly text: string;
  readonly redacted: boolean;
  readonly categories: readonly PiiCategory[];
}

export interface RedactionOptions {
  /** Values from buildAllowlist, kept wherever they appear. Published in trusted content, never use user-provided text. */
  readonly allowlist?: ReadonlySet<string>;
}

interface Detector {
  readonly category: PiiCategory;
  /** Must have the g flag. */
  readonly pattern: RegExp;
  readonly replacement: string;
  /** A capture group kept before the replacement, as `<group text> <replacement>`. */
  readonly keepGroup?: number;
  /** Returns false to leave the match alone. */
  readonly accept?: (match: string) => boolean;
}

// A run of digits that may be a phone or ID number. It can't start right after a currency sign or a word character.
const NUMBER_CANDIDATE = /(?<![\w£$€])\+?\d[\d ().-]{6,}\d(?!\w)/g;
const DATE = /^(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/. ]\d{1,2}[-/. ](?:\d{4}|\d{2}))$/;

/** True for a number candidate that isn't a date and has at least 9 digits. */
function isLongNumber(match: string): boolean {
  // UK phone numbers have 10 or 11 digits and most international ones 9 to 15.
  return !DATE.test(match) && match.replace(/\D/g, "").length >= 9;
}

const startsLikePhone = (match: string): boolean => /^[+0]/.test(match);

// Order matters: a replaced value can't be seen by later detectors, so specific detectors go before the
// generic phone/ID number rule.
const DETECTORS: readonly Detector[] = [
  {
    category: "email",
    pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    replacement: "[REDACTED EMAIL]",
  },
  // Phone and ID numbers: two detectors share one pattern with opposite accept checks, which is less
  // code than a detector that picks its category and replacement with a function.
  {
    category: "phone number",
    pattern: NUMBER_CANDIDATE,
    replacement: "[REDACTED PHONE]",
    accept: (match) => isLongNumber(match) && startsLikePhone(match),
  },
  {
    category: "id number",
    pattern: NUMBER_CANDIDATE,
    replacement: "[REDACTED NUMBER]",
    accept: (match) => isLongNumber(match) && !startsLikePhone(match),
  },
  {
    // Full names after common introductions.
    category: "name",
    pattern: /\b(?:[Mm]y name is|[Ii] am|[Ii]'m)\s+[A-Z][a-z]+(?:[-'][A-Z][a-z]+)?\s+[A-Z][a-z]+(?:[-'][A-Z][a-z]+)?\b/g,
    replacement: "[REDACTED NAME]",
  },
  {
    // Personal income disclosed about a partner or family member.
    // Example: "My wife makes £30k/year".
    category: "financial",
    pattern:
      /\b(?:my|our)\s+(?:wife|husband|partner|spouse|mother|father|parent|child|son|daughter)\s+(?:earns?|makes?|receives?|gets?\s+paid|is\s+paid)\s+(?:about\s+|approximately\s+|around\s+)?[£€$]\s?\d[\d,]*(?:\.\d{1,2})?\s?[km]?(?:\s*(?:\/|per\s+)(?:year|yr|month|mo|annum|yearly|monthly))?/gi,
    replacement: "[REDACTED PERSONAL FINANCIAL DETAIL]",
  },
  {
    // User's own disclosed income.
    // Example: "I earn £25,000 per year".
    category: "financial",
    pattern:
      /\b(?:i|we)\s+(?:earn|make|receive|get\s+paid|am\s+paid|are\s+paid)\s+(?:about\s+|approximately\s+|around\s+)?[£€$]\s?\d[\d,]*(?:\.\d{1,2})?\s?[km]?(?:\s*(?:\/|per\s+)(?:year|yr|month|mo|annum|yearly|monthly))?/gi,
    replacement: "[REDACTED PERSONAL FINANCIAL DETAIL]",
  },
  {
    // Explicitly disclosed personal salary or income.
    // Example: "My annual salary is £30,000".
    category: "financial",
    pattern:
      /\b(?:my|our|household)\s+(?:(?:annual|monthly)\s+)?(?:salary|income|wages|pay)\s+(?:is|of|comes\s+to)\s+[£€$]\s?\d[\d,]*(?:\.\d{1,2})?\s?[km]?(?:\s*(?:\/|per\s+)(?:year|yr|month|mo|annum|yearly|monthly))?/gi,
    replacement: "[REDACTED PERSONAL FINANCIAL DETAIL]",
  },
  {
    // Personal savings, debt or bank balances.
    category: "financial",
    pattern:
      /\b(?:my|our)\s+(?:savings|bank\s+balance|account\s+balance|debt|loan\s+balance|overdraft)\s+(?:is|are|of|totals?)\s+[£€$]\s?\d[\d,]*(?:\.\d{1,2})?\s?[km]?/gi,
    replacement: "[REDACTED PERSONAL FINANCIAL DETAIL]",
  },
];

/** The form allowlist entries are stored and compared in: lowercase, whitespace collapsed to one space, trimmed. */
function normalise(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Redacts contact details, long ID numbers, full names after common introductions,
 * and contextual personal financial disclosures, except values in `allowlist`.
 *
 * General costs, prices, dates, times and expense questions are preserved.
 */
export function redactPii(input: string, { allowlist }: RedactionOptions = {}): RedactionResult {
  let text = input;
  const categories = new Set<PiiCategory>();

  for (const { category, pattern, replacement, keepGroup, accept } of DETECTORS) {
    text = text.replace(pattern, (match: string, ...groups: (string | undefined)[]) => {
      if (accept?.(match) === false || allowlist?.has(normalise(match))) return match;
      categories.add(category);
      return keepGroup === undefined ? replacement : `${groups[keepGroup - 1] ?? ""} ${replacement}`;
    });
  }

  return {
    text,
    redacted: categories.size > 0,
    categories: [...categories],
  };
}

/**
 * It stores every detector's matches, normalised, so a new detector is allowlisted with no extra code, and
 * emails published as `name AT domain`, stored as `name@domain`.
 */
export function buildAllowlist(approvedText: string): ReadonlySet<string> {
  const allowlist = new Set<string>();
  for (const { pattern, accept } of DETECTORS) {
    for (const [match] of approvedText.matchAll(pattern)) {
      if (accept?.(match) !== false) allowlist.add(normalise(match));
    }
  }

  const publishedAddressPattern =
    /\b([A-Z0-9._%+-]+)\s*(?:@|\bAT\b)\s*([A-Z0-9.-]+\.[A-Z]{2,})\b/gi;
  for (const [, localPart, domain] of approvedText.matchAll(publishedAddressPattern)) {
    allowlist.add(normalise(`${localPart}@${domain}`));
  }
  return allowlist;
}