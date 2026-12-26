/**
 * Deterministic, source-cited fact extraction from untrusted email text.
 *
 * Extracts only what is literally written: amounts (including percentages and amounts written in words), calendar dates, times of day, weekdays, identifiers and a few
 * claim shapes (payment status, attachment, availability, promise). Nothing is inferred or invented, and
 * every fact keeps the message id, timestamp and the sentence it came from, so a reviewer can verify it.
 *
 * Limits (deliberate): English only; no relative-date resolution ("next week", "tomorrow"); a regex
 * extractor will miss unusual phrasings. A miss means "not extracted", never a fabricated fact.
 */
import { tokenizeForBm25 } from '../context/related-context';
import { redactSensitiveText } from '../persistence/redact';

export type FactKind =
  | 'amount'
  | 'date'
  | 'weekday'
  | 'time'
  | 'identifier'
  | 'payment_status'
  | 'attachment'
  | 'availability'
  | 'promise';

export interface FactSourceInput {
  messageId: string;
  receivedAt: string | null;
  threadId?: string | null;
  text: string;
}

export interface ExtractedFact {
  kind: FactKind;
  /** Normalised comparison key: amount "600", date "03-10", weekday "friday", identifier digits "3302". */
  value: string;
  /** The exact text that matched. */
  text: string;
  /** The sentence it appeared in, redacted and bounded. */
  sentence: string;
  /** Content terms of that sentence (excluding the fact itself), used to tell whether two facts are about the same thing. */
  topicTerms: string[];
  messageId: string;
  receivedAt: string | null;
  threadId: string | null;
}

const MONTHS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

const pad2 = (n: string | number): string => String(n).padStart(2, '0');
const monthKey = (name: string): string => MONTHS[name.slice(0, 3).toLowerCase()];

function validDay(month: string, day: number): boolean {
  return day >= 1 && day <= 31 && !(month === '02' && day > 29);
}

const NUMBER_WORDS: Readonly<Record<string, number>> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const NUMBER_WORD_RE = `(?:${[...Object.keys(NUMBER_WORDS), 'hundred', 'thousand', 'million'].join('|')})`;

/** "one thousand two hundred and fifty" -> "1250". Returns null for anything that is not a well-formed number. */
function wordsToNumber(phrase: string): string | null {
  const tokens = phrase.toLowerCase().split(/[\s-]+/).filter((t) => t && t !== 'and');
  if (tokens.length === 0) return null;
  let total = 0;
  let current = 0;
  for (const t of tokens) {
    if (t in NUMBER_WORDS) current += NUMBER_WORDS[t];
    else if (t === 'hundred') current = (current || 1) * 100;
    else if (t === 'thousand') {
      total += (current || 1) * 1000;
      current = 0;
    } else if (t === 'million') {
      total += (current || 1) * 1_000_000;
      current = 0;
    } else return null;
  }
  const value = total + current;
  return Number.isSafeInteger(value) ? String(value) : null;
}

/** "3pm" / "3:30 PM" / "15:00" -> "15:00" (24-hour). Returns null for impossible times. */
function timeKey(hourRaw: string, minuteRaw: string | undefined, meridiem: string | undefined): string | null {
  let hour = Number(hourRaw);
  const minute = minuteRaw === undefined ? 0 : Number(minuteRaw);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute > 59) return null;
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    const pm = meridiem.toLowerCase() === 'pm';
    hour = hour % 12 + (pm ? 12 : 0);
  } else if (hour > 23) return null;
  return `${pad2(hour)}:${pad2(minute)}`;
}

function normalizeAmount(raw: string): string {
  const n = raw.replace(/,/g, '');
  return n.includes('.') ? n.replace(/\.?0+$/, '') : n;
}

interface Matcher {
  kind: FactKind;
  re: RegExp;
  /** Returns the comparison key, or null to ignore this match. */
  key: (m: RegExpExecArray) => string | null;
  /** The literal text to show for the value when it is only part of the match. */
  span?: (m: RegExpExecArray) => string;
}

const MATCHERS: Matcher[] = [
  {
    // Percentages ("12%", "30 percent"). Kept as amounts, with a "%" suffix so 12% never equals 12.
    kind: 'amount',
    re: /(?<![\d,.])(\d{1,3}(?:\.\d{1,2})?)\s?(?:%|percent\b)/gi,
    key: (m) => `${normalizeAmount(m[1])}%`,
  },
  {
    // Amounts written in words ("five hundred dollars", "twenty-five euros"). The run is bounded to 12 words so a long
    // run of number words cannot make matching quadratic.
    kind: 'amount',
    re: new RegExp(`\\b(${NUMBER_WORD_RE}(?:[\\s-]+(?:and[\\s-]+)?${NUMBER_WORD_RE}){0,11})\\s+(?:dollars?|euros?|pounds?|USD|EUR|GBP)\\b`, 'gi'),
    key: (m) => wordsToNumber(m[1]),
  },
  {
    // Times of day: "3pm", "3:30 PM", "15:00".
    kind: 'time',
    re: /(?<![\d:.])(?:(\d{1,2}):(\d{2})(?!\d|:\d)\s?(am|pm)?|(\d{1,2})\s?(am|pm))\b/gi,
    key: (m) => (m[1] !== undefined ? timeKey(m[1], m[2], m[3]) : timeKey(m[4], undefined, m[5])),
  },
  {
    kind: 'amount',
    re: /(?:[$€£]\s?|\b(?:USD|EUR|GBP)\s?)(?<![\d,.])(\d[\d,]{0,14}(?:\.\d{1,2})?)\b/gi,
    key: (m) => normalizeAmount(m[1]),
  },
  {
    kind: 'amount',
    re: /\b(?<![\d,.])(\d[\d,]{0,14}(?:\.\d{1,2})?)\s?(?:USD|EUR|GBP|dollars|euros|pounds)\b/gi,
    key: (m) => normalizeAmount(m[1]),
  },
  {
    kind: 'amount',
    re: /\b(?<![\d,.])(\d[\d,]{0,14}(?:\.\d{1,2})?)\s+(?:per|a|each)\s+(?:seat|user|unit|month|year|hour|licen[cs]e)\b/gi,
    key: (m) => normalizeAmount(m[1]),
  },
  {
    // "the price per seat is 500", "total was 1,250": a bare number directly after a money word.
    kind: 'amount',
    re: /\b(?:price|cost|fee|rate|total|amount|quote|budget)\b[^.\n?]{0,40}?\b(?:is|was|of|at|to|=)\s+(?:now\s+|about\s+|approximately\s+)?(?<![\d,.])(\d[\d,]{0,14}(?:\.\d{1,2})?)\b(?!\s*(?:%|days?|hours?|units?|pcs|items?|seats?\b|users?\b))/gi,
    key: (m) => normalizeAmount(m[1]),
    span: (m) => m[1],
  },
  {
    kind: 'date',
    re: /\b(\d{4})-(\d{2})-(\d{2})\b/g,
    key: (m) => (validDay(m[2], Number(m[3])) && Number(m[2]) >= 1 && Number(m[2]) <= 12 ? `${m[2]}-${m[3]}` : null),
  },
  {
    kind: 'date',
    re: new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}\\b(?!\\s*\\d{4}\\s*-)`, 'gi'),
    key: (m) => {
      const mo = monthKey(m[2]);
      return mo && validDay(mo, Number(m[1])) ? `${mo}-${pad2(m[1])}` : null;
    },
  },
  {
    kind: 'date',
    re: new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'gi'),
    key: (m) => {
      const mo = monthKey(m[1]);
      return mo && validDay(mo, Number(m[2])) ? `${mo}-${pad2(m[2])}` : null;
    },
  },
  {
    kind: 'weekday',
    re: new RegExp(`\\b(${WEEKDAYS.join('|')})\\b`, 'gi'),
    key: (m) => m[1].toLowerCase(),
  },
  {
    kind: 'identifier',
    re: /\b(?:INV|PO|SO|REF|TKT|ORD|ESC|CASE)[-\s]?(\d{3,})\b/gi,
    key: (m) => m[1],
  },
  {
    kind: 'identifier',
    re: /\b(?:invoice|order|ticket|reference|case)\s*(?:no\.?|number|#|:)?\s*#?([A-Z]{0,4}-?\d{3,})\b/gi,
    key: (m) => m[1].replace(/\D/g, '') || null,
  },
  {
    kind: 'payment_status',
    re: /\b(?:(?:payment|invoice)(?:\s+(?:for\s+)?(?:invoice\s+)?#?[A-Za-z]{0,4}-?\d{3,})?\s+(?:has\s+been\s+|was\s+|is\s+)?(?:received|paid|settled|processed|cleared)|(?:we|i)(?:'ve|\s+have)\s+received\s+(?:your\s+)?payment|paid\s+in\s+full)\b/gi,
    key: () => 'paid',
  },
  {
    // The opposite claim, so that "paid" and "not paid" statements about the same invoice can be seen to conflict.
    kind: 'payment_status',
    re: /\b(?:(?:payment|invoice)(?:\s+(?:for\s+)?(?:invoice\s+)?#?[A-Za-z]{0,4}-?\d{3,})?\s+(?:has\s+)?(?:not\s+(?:yet\s+)?(?:been\s+)?(?:received|paid|settled|processed|cleared)|is\s+(?:still\s+)?(?:unpaid|outstanding|overdue|past\s+due))|(?:we|i)\s+(?:have\s+)?(?:not|haven't)\s+(?:yet\s+)?received\s+(?:your\s+)?payment|(?:we|i)(?:'ve|\s+have)\s+not\s+received|no\s+payment\s+(?:has\s+been\s+)?received)\b/gi,
    key: () => 'unpaid',
  },
  {
    kind: 'attachment',
    re: /\b(?:attached|attaching|enclosed|see\s+attachment|find\s+attached)\b/gi,
    key: () => 'attachment',
  },
  {
    kind: 'availability',
    re: /\b(?:i\s+am|i'm|we\s+are|we're|i\s+will\s+be|we'll\s+be)\s+(?:available|free|open)\b|\bworks\s+for\s+(?:me|us)\b/gi,
    key: () => 'available',
  },
  {
    kind: 'promise',
    re: /\b(?:i|we)(?:'ll|\s+will)\s+(?:send|deliver|ship|call|refund|complete|finish|issue|have\s+it)\b[^.!?]{0,60}?\b(?:by|before|on|within|tomorrow|today|tonight|next|this)\b|\b(?:guarantee|promise)\b/gi,
    key: () => 'promise',
  },
];

/** Words that belong to the value itself (digits, month names, currency codes) and say nothing about the topic. */
const VALUE_WORDS = /^(?:am|pm|jan\w*|feb\w*|mar\w*|apr\w*|may|jun\w*|jul\w*|aug\w*|sep\w*|oct\w*|nov\w*|dec\w*|usd|eur|gbp|dollar|euro|pound|monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/;

function factOwnTerms(kind: FactKind, matched: string): Set<string> {
  const own = tokenizeForBm25(matched).filter((t) => /\d/.test(t) || ((kind === 'date' || kind === 'amount' || kind === 'weekday' || kind === 'time') && VALUE_WORDS.test(t)));
  return new Set(own);
}

function sentenceAround(text: string, index: number): string {
  // Look only at a bounded window so a huge unpunctuated body cannot make every fact cost O(body length).
  const winStart = Math.max(0, index - 300);
  const window = text.slice(winStart, index + 300);
  const at = index - winStart;
  const start = Math.max(window.lastIndexOf('.', at - 1), window.lastIndexOf('\n', at - 1), window.lastIndexOf('?', at - 1), window.lastIndexOf('!', at - 1)) + 1;
  const endRel = window.slice(at).search(/[.!?\n]/);
  const end = endRel === -1 ? window.length : at + endRel + 1;
  return window.slice(start, end).replace(/\s+/g, ' ').trim();
}

/** Bounds that keep extraction linear on hostile input (a long run of "$1," once took seconds). */
const MAX_TEXT_CHARS = 40_000;
const MAX_FACTS_PER_MESSAGE = 200;

/** Extracts facts from one message. Pure and deterministic. */
export function extractFacts(source: FactSourceInput): ExtractedFact[] {
  const text = source.text.slice(0, MAX_TEXT_CHARS).normalize('NFKC');
  const out: ExtractedFact[] = [];
  const seen = new Set<string>();
  for (const matcher of MATCHERS) {
    matcher.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = matcher.re.exec(text)) !== null) {
      if (m[0].length === 0) {
        matcher.re.lastIndex += 1;
        continue;
      }
      if (out.length >= MAX_FACTS_PER_MESSAGE) return out;
      const value = matcher.key(m);
      if (!value) continue;
      const sentence = sentenceAround(text, m.index);
      const dedupe = `${matcher.kind}|${value}|${sentence}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      const factTerms = factOwnTerms(matcher.kind, m[0]);
      out.push({
        kind: matcher.kind,
        value,
        text: (matcher.span ? matcher.span(m) : m[0]).trim(),
        sentence: redactSensitiveText(sentence, 200),
        topicTerms: [...new Set(tokenizeForBm25(sentence))].filter((t) => !factTerms.has(t)),
        messageId: source.messageId,
        receivedAt: source.receivedAt,
        threadId: source.threadId ?? null,
      });
    }
  }
  return out;
}

/** Number of topic terms two facts share. */
export function sharedTopicTerms(a: ExtractedFact, b: ExtractedFact): number {
  const set = new Set(a.topicTerms);
  let n = 0;
  for (const t of b.topicTerms) if (set.has(t)) n += 1;
  return n;
}
