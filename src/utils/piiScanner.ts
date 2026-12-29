export type PiiCategory =
  | "email"
  | "national insurance number"
  | "postcode"
  | "date of birth"
  | "address"
  | "phone number"
  | "id number"
  | "name"
  | "financial";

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
// A date such as 2027-01-15 or 15.01.2027, alone or in a range like "2027-01-15 - 2027-01-20".
const DATE = /\b(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4})\b/;

/** True for a number candidate with at least 9 digits and no date in it. */
function isLongNumber(match: string): boolean {
  // UK phone numbers have 10 or 11 digits and most international ones 9 to 15.
  return !DATE.test(match) && match.replace(/\D/g, "").length >= 9;
}

const startsLikePhone = (match: string): boolean => /^[+0]/.test(match);

const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b`;
const DAY = String.raw`\d{1,2}(?:st|nd|rd|th)?`;
const BIRTH_DATE = [
  String.raw`\d{1,2}[/.-]\d{1,2}[/.-](?:\d{4}|\d{2})`, // 03/04/1990, 3-4-90, 3.4.1990
  String.raw`(?:the\s+)?${DAY}(?:\s+of)?\s+${MONTH}(?:,?\s+\d{4})?`, // 3 April 1990, the 3rd of April 1990, 3 April
  String.raw`${MONTH}\s+${DAY}(?:,?\s+\d{4})?`, // April 3, 1990
  String.raw`(?<=born in\s*)(?:19|20)\d{2}`, // a bare year, after "born in" only
].join("|");
// JavaScript's \b only knows ASCII letters, even with the u flag, so it fails next to "اسمي" or "мене".
// These mark the edges of a word in any script instead.
const WORD_START = String.raw`(?<![\p{L}\p{M}])`;
const WORD_END = String.raw`(?![\p{L}\p{M}])`;
const STRONG_NAME_CUES = String.raw`my name is|my name['’]s|je m['’]appelle|me llamo|mi nombre es|meu nome é|ich heiße|мене звати|меня зовут|اسمي`;
const ANY_WORD = String.raw`\p{L}[\p{L}\p{M}'’-]*`;
const JOINING_WORD = String.raw`(?:and|from|i|i['’]m|et|y|e|und|و)${WORD_END}`;
// A capitalised word in any script, such as O'Neil, McDonald or Álvarez.
const NAME_WORD = String.raw`\p{Lu}[\p{Ll}\p{M}'’-]*(?:\p{Lu}[\p{Ll}\p{M}]+)?`;
// Capitalised words after a weak cue that say something else about the person ("I'm Ukrainian and want to join").
const NOT_NAMES = [
  "Afghan", "Arabic", "Blind", "British", "Buddhist", "Christian", "Colombian", "Dari", "Deaf", "Disabled",
  "Employed", "English", "Eritrean", "Ethiopian", "Farsi", "Fine", "French", "Friday", "Ghanaian", "Here",
  "Hindu", "Interested", "Iranian", "Iraqi", "Jewish", "Kurdish", "Looking", "Monday", "Muslim", "New",
  "Nigerian", "Not", "Pashto", "Persian", "Polish", "Portuguese", "Ready", "Retired", "Romanian", "Saturday",
  "Sikh", "Somali", "Sorry", "Spanish", "Sudanese", "Sunday", "Syrian", "Thursday", "Tigrinya", "Tuesday",
  "Turkish", "Ukrainian", "Unemployed", "Venezuelan", "Wednesday",
];
// Words that are never part of a street name but often follow a number in a travel question.
const TRAVEL_WORD = String.raw`(?:to|from|near|at|in|on|via|minutes?|mins?|hours?|miles?)${WORD_END}`;
const STREET = String.raw`(?:street|road|avenue|lane|crescent|grove|terrace|gardens|square|mews|parade|(?:st|rd|ave)\.?)`;

// A house number such as 12, 12a or 4-6, and the edges of a whole address.
const HOUSE_NUMBER = String.raw`\d{1,4}[a-zA-Z]?(?:-\d{1,4}[a-zA-Z]?)?`;
const ADDRESS_START = String.raw`(?<![\p{L}\p{N}])`;
const ADDRESS_END = String.raw`(?![\p{L}\p{N}])`;

// Order matters: once a value is replaced, later detectors can't see it. NI numbers, postcodes and dates all
// contain digits, so they go before the generic phone/ID number rule.
const DETECTORS: readonly Detector[] = [
  {
    category: "email",
    pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    replacement: "[REDACTED EMAIL]",
  },
  {
    // Loose on purpose: HMRC's prefix rules would miss mistyped numbers and the standard example QQ 12 34 56 C.
    category: "national insurance number",
    pattern: /\b[A-Z]{2} ?\d{2} ?\d{2} ?\d{2}(?: ?[A-D])?\b/gi,
    replacement: "[REDACTED NI NUMBER]",
    // Lowercase letters also need the final letter, so a word and a short number ("is 123456") stay.
    accept: (match) => /^[A-Z]{2}/.test(match) || /[A-D]$/i.test(match),
  },
  {
    // The whole postcode: the FAQ names cities, not postcode areas. A lone outward code ("I live in E1") isn't detected.
    category: "postcode",
    pattern: /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/gi,
    replacement: "[REDACTED POSTCODE]",
  },
  {
    // Only a date after a cue such as "born on" or "DOB", which is kept: redacting every date would break
    // "when does the course start?".
    category: "date of birth",
    pattern: new RegExp(String.raw`\b(date of birth(?: is)?:?|d\.?o\.?b\.?:?|born (?:on|in)|birthday is)\s*(?:${BIRTH_DATE})\b`, "gi"),
    replacement: "[REDACTED DATE OF BIRTH]",
    keepGroup: 1,
  },
  {
    // A house number, up to three words and a street word, or a flat number. Way, walk, view, hill, place, court
    // and row aren't street words here, because of false positives ("it takes 10 minutes to walk"). Close and drive
    // are handled by the capital-only rule below. Not detected on purpose: whatever follows "I live at"
    // ("I live at home") and a street with no number ("on Baker Street").
    // The words can't be travel words, so "a 20 minute drive" and "the 345 bus to Stockwell Road" stay.
    category: "address",
    pattern: new RegExp(
      String.raw`${ADDRESS_START}(?:${HOUSE_NUMBER}(?:\s+(?!${TRAVEL_WORD})[\p{L}\p{M}'’-]+){1,3}\s+${STREET}|(?:flat|apartment|apt\.?)\s+\d{1,4}[a-zA-Z]?)${ADDRESS_END}`,
      "giu",
    ),
    replacement: "[REDACTED ADDRESS]",
  },
  {
    // Close and Drive are common in lowercase ("close to Easter", "drive to class"), so only a capitalised one
    // counts, after 1 to 3 capitalised words: "I live at 5 Elm Close", "12a Oak Tree Drive". No i flag, so the
    // words are checked as written. "5 elm close" and "12 oak drive" are known misses.
    category: "address",
    pattern: new RegExp(
      String.raw`${ADDRESS_START}${HOUSE_NUMBER}(?:\s+\p{Lu}[\p{Ll}\p{M}'’-]*){1,3}\s+(?:Close|Drive)${ADDRESS_END}`,
      "gu",
    ),
    replacement: "[REDACTED ADDRESS]",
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
  // Names are found by the phrase before them, which is kept, not by a list of names: name lists cover common
  // English names far better than Eritrean, Afghan, Kurdish or Arabic ones, and a cue treats every name the same.
  {
    // A strong cue ("my name is", "اسمي"): 1 to 3 words in any case (people type in lowercase, and Arabic and
    // Persian have no capitals) up to punctuation, the end or a joining word, or else just the first word.
    category: "name",
    pattern: new RegExp(
      String.raw`${WORD_START}(${STRONG_NAME_CUES})\s+(?!${JOINING_WORD})(?:${ANY_WORD}(?:\s+(?!${JOINING_WORD})${ANY_WORD}){0,2}(?=\s*(?:[^\p{L}\p{M}\s]|$)|\s+${JOINING_WORD})|${ANY_WORD})`,
      "giu",
    ),
    replacement: "[REDACTED NAME]",
    keepGroup: 1,
  },
  {
    // A weak cue ("I'm", "this is", "call me"): only 1 or 2 capitalised words followed by punctuation, the end,
    // "and", "from", "here" or "speaking", so "I'm Nervous About Coding" and "call me back" stay.
    category: "name",
    pattern: new RegExp(
      String.raw`${WORD_START}([Ii]['’]?m|[Ii] am|[Tt]his is|[Cc]all me)\s+(?!(?:${NOT_NAMES.join("|")})${WORD_END})${NAME_WORD}(?:\s+${NAME_WORD})?(?=\s*(?:[^\p{L}\p{M}\s]|$)|\s+(?:and|from|here|speaking)${WORD_END})`,
      "gu",
    ),
    replacement: "[REDACTED NAME]",
    keepGroup: 1,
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

/**
 * The form allowlist entries are stored and compared in: phone and ID numbers as their digits (keeping a
 * leading +), anything else lowercase with whitespace collapsed to one space and trimmed.
 */
function allowlistKey(category: PiiCategory, value: string): string {
  if (category === "phone number" || category === "id number") return value.replace(/(?!^\+)\D/g, "");
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Redacts contact details, long ID numbers, NI numbers, postcodes, street addresses, dates of birth after a cue,
 * full names after common introductions, and contextual personal financial disclosures, except values in `allowlist`.
 *
 * General costs, prices, dates, times and expense questions are preserved.
 */
export function redactPii(input: string, { allowlist }: RedactionOptions = {}): RedactionResult {
  let text = input;
  const categories = new Set<PiiCategory>();

  for (const { category, pattern, replacement, keepGroup, accept } of DETECTORS) {
    text = text.replace(pattern, (match: string, ...groups: (string | undefined)[]) => {
      if (accept?.(match) === false || allowlist?.has(allowlistKey(category, match))) return match;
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
 * It stores every detector's matches (see allowlistKey), so a new detector is allowlisted with no extra code, and
 * emails published as `name AT domain`, stored as `name@domain`.
 */
export function buildAllowlist(approvedText: string): ReadonlySet<string> {
  const allowlist = new Set<string>();
  for (const { category, pattern, accept } of DETECTORS) {
    for (const [match] of approvedText.matchAll(pattern)) {
      if (accept?.(match) !== false) allowlist.add(allowlistKey(category, match));
    }
  }

  const publishedAddressPattern =
    /\b([A-Z0-9._%+-]+)\s*(?:@|\bAT\b)\s*([A-Z0-9.-]+\.[A-Z]{2,})\b/gi;
  for (const [, localPart, domain] of approvedText.matchAll(publishedAddressPattern)) {
    allowlist.add(allowlistKey("email", `${localPart}@${domain}`));
  }
  return allowlist;
}