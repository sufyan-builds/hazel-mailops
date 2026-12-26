/**
 * Structured commitment extraction from untrusted email text.
 *
 * Each commitment is a literal sentence from a cited message plus a classification. Hazel NEVER upgrades a
 * weaker statement: a suggestion stays a suggestion, a request stays a request until the other party accepts it
 * in a later message, and a tentative statement stays tentative. Messages that look like prompt injection are
 * skipped entirely.
 *
 * Limits: English only, sentence-level regex rules. It will miss unusual phrasings (missing is safe) and can
 * misread sarcasm or quoted text it failed to strip. `confidence` is an ordinal label from the rule that fired,
 * not a calibrated probability. Output is advisory and every item is correctable by a human.
 */
import { tokenizeForBm25 } from '../context/related-context';
import { extractFacts } from '../facts/fact-extractor';
import { redactSensitiveText } from '../persistence/redact';
import { scanForInjection } from '../policy/injection';

export interface InboxMessage {
  id: string;
  threadId: string;
  from: string;
  to?: string[];
  subject: string;
  body: string;
  receivedAt: string | null;
  labels?: string[];
}

export type CommitmentStatus = 'confirmed' | 'tentative' | 'requested' | 'suggested' | 'completed';
export type CommitmentOwner = 'user' | 'other';
export type Confidence = 'high' | 'medium' | 'low';

export interface Citation {
  messageId: string;
  receivedAt: string | null;
  quote: string;
}

export interface Commitment {
  /** Stable id: `<messageId>#<sentenceIndex>`. */
  id: string;
  description: string;
  owner: CommitmentOwner;
  ownerName: string;
  status: CommitmentStatus;
  confidence: Confidence;
  sourceMessageId: string;
  sourceThreadId: string;
  sourceReceivedAt: string | null;
  /** Literal date or weekday text from the sentence; null if none was written. */
  dueText: string | null;
  /** ISO date (YYYY-MM-DD) when it can be resolved; null otherwise. */
  dueDate: string | null;
  dueBasis: 'explicit_date' | 'month_day' | 'weekday' | null;
  evidence: Citation[];
  /** Set when a later message from the owner states it was done. */
  completedBy: Citation | null;
  /** Set when a later message from the owner accepted a request. */
  acceptedBy: Citation | null;
  /** True when a human correction overrides an extracted field. */
  correctedByHuman?: boolean;
  /**
   * Present when a person's correction changed what is shown. The original extraction is kept here so every view can
   * show both. A correction is a person's statement, not evidence from the mailbox: the cited quote is unchanged.
   */
  correction?: {
    feedbackIds: string[];
    actor: string;
    at: string;
    fields: Array<'owner' | 'dueDate'>;
    original: { owner: CommitmentOwner; ownerName: string; dueText: string | null; dueDate: string | null };
  };
}

/** Optional hook that lets a caller layer visible human corrections over extracted commitments. */
export type CommitmentAdjuster = (commitments: Commitment[]) => Commitment[];

/** Plain-language suffix describing a correction, for every view that shows the commitment. */
export function describeCorrection(c: Commitment): string {
  if (!c.correction) return '';
  const o = c.correction.original;
  const parts = c.correction.fields.map((f) => (f === 'owner' ? `owner was "${o.ownerName}"` : `date was ${o.dueDate ?? o.dueText ?? 'none'}`));
  return ` [corrected by ${c.correction.actor}; ${parts.join(', ')}; the quoted source is unchanged]`;
}

export interface ExtractOptions {
  /** The mailbox owner's addresses. Messages from them (or labelled SENT) are "the user". */
  selfAddresses?: ReadonlyArray<string>;
}

const addrOf = (raw: string): string => ((/<([^<>]+)>/.exec(raw)?.[1] ?? raw).trim().toLowerCase());
const nameOf = (raw: string): string => {
  const m = /^"?([^"<]+?)"?\s*</.exec(raw.trim());
  return m?.[1]?.trim() || addrOf(raw);
};

export function isFromSelf(m: Pick<InboxMessage, 'from' | 'labels'>, self: ReadonlyArray<string> = []): boolean {
  if (m.labels?.includes('SENT')) return true;
  const a = addrOf(m.from);
  return self.some((s) => s.trim().toLowerCase() === a);
}

/** Cuts quoted replies and signatures so old text is not re-counted as new statements. */
export function stripQuotedText(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    if (/^\s*On .{5,120} wrote:\s*$/i.test(line) || /^\s*-{2,}\s*Original Message\s*-{2,}/i.test(line) || /^\s*From:\s.+@/i.test(line)) break;
    if (/^--\s*$/.test(line)) break;
    out.push(line);
  }
  return out.join('\n');
}

export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 8 && s.length <= 400);
}

const NEGATED = /\b(?:will|would|can|could|shall)\s+not\b|\bwon't\b|\bcan't\b|\bcannot\b|\bnot\s+going\s+to\b|\bno\s+longer\b/i;
const COMPLETED =
  /\b(?:i|we)(?:'ve|\s+have)\s+(?:already\s+)?(?:sent|shared|delivered|completed|finished|booked|paid|submitted|updated|fixed|resolved|forwarded|reviewed)\b|\b(?:has|have|was|were)\s+(?:been\s+)?(?:sent|delivered|completed|resolved|fixed|submitted)\b|\ball\s+done\b/i;
const TENTATIVE =
  /\b(?:i|we)(?:'ll|\s+will)\s+try\b|\bshould\s+be\s+able\s+to\b|\b(?:maybe|might|hopefully|probably|perhaps)\b[^.?!]{0,60}\b(?:send|deliver|call|finish|get|have|do)\b|\bif\s+(?:possible|i\s+can|we\s+can|time\s+permits)\b|\bif\b[^.?!]{0,60}\b(?:i|we)(?:'ll|\s+will)\b/i;
const SUGGESTION =
  /\b(?:we|i)\s+(?:could|might\s+want\s+to)\b|\bhow\s+about\b|\bwhat\s+if\s+we\b|\bmaybe\s+we\s+should\b|\bit\s+might\s+be\s+worth\b|\bwe\s+should\s+(?:consider|think|look)\b|\bwe\s+should\b/i;
const REQUEST =
  /\b(?:can|could|would|will)\s+you\b[^?]{0,80}\b(?:send|share|confirm|review|provide|update|call|schedule|check|let|forward|approve|sign)\b|\bplease\s+(?:send|share|confirm|review|provide|update|call|schedule|check|reply|respond|let|forward|approve|sign)\b|\bi\s+need\s+you\s+to\b/i;
const CONFIRMED =
  /\b(?:i|we)(?:'ll|\s+will)\s+(?:send|share|deliver|ship|call|review|confirm|provide|update|get\s+back|follow\s+up|schedule|book|finish|complete|check|arrange|forward|issue|prepare|have)\b|\b(?:i\s+am|i'm|we\s+are|we're)\s+going\s+to\s+(?:send|share|deliver|call|review|confirm|provide|update|finish|complete)\b|\bi\s+promise\b/i;

interface Classified {
  status: Exclude<CommitmentStatus, never>;
  confidence: Confidence;
  /** Whose duty it is, relative to the sentence's author: the author, or the person addressed. */
  duty: 'author' | 'addressee';
}

export function classifySentence(sentence: string): Classified | null {
  if (NEGATED.test(sentence)) return null;
  if (COMPLETED.test(sentence)) return { status: 'completed', confidence: 'medium', duty: 'author' };
  const isQuestion = sentence.trim().endsWith('?');
  if (REQUEST.test(sentence)) return { status: 'requested', confidence: 'medium', duty: 'addressee' };
  if (isQuestion) return null;
  if (SUGGESTION.test(sentence) && !CONFIRMED.test(sentence)) return { status: 'suggested', confidence: 'low', duty: 'author' };
  if (TENTATIVE.test(sentence)) return { status: 'tentative', confidence: 'low', duty: 'author' };
  if (CONFIRMED.test(sentence)) return { status: 'confirmed', confidence: 'high', duty: 'author' };
  return null;
}

function resolveDue(sentence: string, receivedAt: string | null): Pick<Commitment, 'dueText' | 'dueDate' | 'dueBasis'> {
  const facts = extractFacts({ messageId: 'x', receivedAt, text: sentence }).filter((f) => f.kind === 'date' || f.kind === 'weekday');
  const first = facts[0];
  if (!first) return { dueText: null, dueDate: null, dueBasis: null };
  const base = receivedAt && !Number.isNaN(Date.parse(receivedAt)) ? new Date(receivedAt) : null;
  const iso = /(\d{4})-(\d{2})-(\d{2})/.exec(first.text);
  if (iso) return { dueText: first.text, dueDate: iso[0], dueBasis: 'explicit_date' };
  if (!base) return { dueText: first.text, dueDate: null, dueBasis: first.kind === 'date' ? 'month_day' : 'weekday' };
  if (first.kind === 'date') {
    const [mm, dd] = first.value.split('-').map(Number);
    let year = base.getUTCFullYear();
    let d = new Date(Date.UTC(year, mm - 1, dd));
    if (d.getTime() < base.getTime() - 86_400_000) d = new Date(Date.UTC(year + 1, mm - 1, dd));
    return { dueText: first.text, dueDate: d.toISOString().slice(0, 10), dueBasis: 'month_day' };
  }
  const idx = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].indexOf(first.value);
  const delta = (idx - base.getUTCDay() + 7) % 7 || 7;
  const d = new Date(base.getTime() + delta * 86_400_000);
  return { dueText: first.text, dueDate: d.toISOString().slice(0, 10), dueBasis: 'weekday' };
}

/** Extracts commitments from messages (any order) and links later acceptance/completion within each thread. */
export function extractCommitments(messages: ReadonlyArray<InboxMessage>, opts: ExtractOptions = {}): Commitment[] {
  const self = opts.selfAddresses ?? [];
  const ordered = [...messages].sort((a, b) => (a.receivedAt ?? '').localeCompare(b.receivedAt ?? '') || a.id.localeCompare(b.id));
  const out: Commitment[] = [];

  for (const msg of ordered) {
    if (scanForInjection(msg.subject, msg.body, msg.from).suspicious) continue;
    const mine = isFromSelf(msg, self);
    const sentences = splitSentences(stripQuotedText(msg.body));
    sentences.forEach((sentence, i) => {
      const c = classifySentence(sentence);
      if (!c) return;
      // Duty: author's own duty, or the addressee's (the other side of this message).
      const ownerIsUser = c.duty === 'author' ? mine : !mine;
      const quote = redactSensitiveText(sentence, 220);
      out.push({
        id: `${msg.id}#${i}`,
        description: quote,
        owner: ownerIsUser ? 'user' : 'other',
        ownerName: ownerIsUser ? 'You' : c.duty === 'author' ? nameOf(msg.from) : (msg.to?.[0] ? nameOf(msg.to[0]) : 'Recipient'),
        status: c.status,
        confidence: c.confidence,
        sourceMessageId: msg.id,
        sourceThreadId: msg.threadId,
        sourceReceivedAt: msg.receivedAt,
        ...resolveDue(sentence, msg.receivedAt),
        evidence: [{ messageId: msg.id, receivedAt: msg.receivedAt, quote }],
        completedBy: null,
        acceptedBy: null,
      });
    });
  }

  // Link later messages: acceptance of a request, completion of a promise.
  const byThread = new Map<string, InboxMessage[]>();
  for (const m of ordered) byThread.set(m.threadId, [...(byThread.get(m.threadId) ?? []), m]);
  for (const c of out) {
    if (c.status === 'completed' || c.status === 'suggested') continue;
    const terms = new Set(tokenizeForBm25(c.description));
    for (const later of byThread.get(c.sourceThreadId) ?? []) {
      if ((later.receivedAt ?? '') <= (c.sourceReceivedAt ?? '') || later.id === c.sourceMessageId) continue;
      if (scanForInjection(later.subject, later.body, later.from).suspicious) continue;
      const fromOwner = (c.owner === 'user') === isFromSelf(later, self);
      if (!fromOwner) continue;
      for (const s of splitSentences(stripQuotedText(later.body))) {
        const k = classifySentence(s);
        if (!k) continue;
        const shared = tokenizeForBm25(s).filter((t) => terms.has(t)).length;
        const cite: Citation = { messageId: later.id, receivedAt: later.receivedAt, quote: redactSensitiveText(s, 220) };
        if (k.status === 'completed' && shared >= 1) {
          c.status = 'completed';
          c.completedBy = cite;
          break;
        }
        if (c.status === 'requested' && k.status === 'confirmed' && shared >= 1 && !c.acceptedBy) {
          c.status = 'confirmed';
          c.acceptedBy = cite;
        }
      }
      if (c.status === 'completed') break;
    }
  }
  return out;
}

/** Commitments that are still open: promised or tentative, owed by someone, not yet completed. */
export function openCommitments(all: ReadonlyArray<Commitment>): Commitment[] {
  return all.filter((c) => c.status === 'confirmed' || c.status === 'tentative' || c.status === 'requested');
}
