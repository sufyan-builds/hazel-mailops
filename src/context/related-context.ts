/**
 * Local Related-Context Retrieval powered by native `@hazeljs/rag` (`BM25`).
 *
 * Security & privacy invariants:
 *  - Operates 100% locally over account-isolated SQLite snapshots (zero external calls).
 *  - Excludes the target message itself.
 *  - Strictly quarantines and excludes any historical message flagged by `scanForInjection()`
 *    so a poisoned older email can NEVER contaminate context or drafts for a legitimate email.
 *  - Enforces a minimum relevance score so unrelated private messages are never attached.
 *  - Every returned item carries explicit source citations (`messageId`, `threadId`, `from`, `subject`).
 *
 * Retrieval design (each choice is justified by `npm run eval:retrieval`, see docs/RETRIEVAL_EVALUATION.md):
 *  - Message bodies are indexed as overlapping chunks, so a fact late in a long email is findable.
 *    A message scores as its best chunk and is returned once, never as duplicate chunks.
 *  - The snippet shown is the best-matching window, not the start of the message.
 *  - Subject words are NOT evidence inside the target's own thread (every sibling shares the subject).
 *  - Same-thread messages must still match lexically; recency alone never selects a message.
 *  - A later message with an explicit update cue and strong topical overlap marks an earlier message
 *    as superseded. Superseded messages are demoted, and dropped once their superseder is returned.
 *    A later acknowledgement without an update cue never supersedes anything.
 *  - At most `MAX_PER_THREAD` messages per thread, so one chatty thread cannot fill every slot.
 *  - Nothing is returned to fill slots: weak evidence means fewer results, or none (abstention).
 */
import { BM25 } from '@hazeljs/rag';
import type { NormalizedGmailMessage } from '../gmail/types';
import { redactSensitiveText } from '../persistence/redact';
import { scanForInjection } from '../policy/injection';

export type RetrievalConfidence = 'high' | 'medium' | 'low';

export interface RelatedContextSnippet {
  messageId: string;
  threadId: string;
  from: string;
  subject: string;
  receivedAt: string | null;
  snippet: string;
  matchType: 'same_thread' | 'related_history';
  relevanceScore: number;
  /** Always true: retrieved historical email text is untrusted reference data only. */
  untrusted: true;
  /** How strong the lexical evidence is. Low confidence results are still cited, never presented as fact. */
  confidence?: RetrievalConfidence;
  /** Number of distinct query terms the best chunk matched. */
  matchedTerms?: number;
  /** True when a later message with an explicit update cue appears to replace this one. */
  superseded?: boolean;
  supersededBy?: string;
}

export interface RelatedContextOptions {
  maxResults?: number;
  /** Minimum BM25 score required for cross-thread retrieval. Default: 1.1. */
  minScore?: number;
  /** Max characters per cited snippet. Default: 220. */
  maxSnippetChars?: number;
  /** Drop results scoring below this fraction of the best result (0 disables). Default: DEFAULT_RELATIVE_CUTOFF. */
  relativeCutoff?: number;
}

export interface RetrievalAssessment {
  snippets: RelatedContextSnippet[];
  abstained: boolean;
  reason: 'ok' | 'no_candidates' | 'no_relevant_evidence';
  note: string;
}

/** Max messages returned from one thread. */
export const MAX_PER_THREAD = 2;
/**
 * A result must score at least this fraction of the best result, otherwise it is a weaker neighbour that only shares
 * background vocabulary with the query. Chosen from the sweep in docs/RETRIEVAL_EVALUATION.md (stable between 0.35 and 0.5
 * on the synthetic set). It trades recall of a second, much weaker-but-relevant message for precision.
 */
export const DEFAULT_RELATIVE_CUTOFF = 0.4;
const CHUNK_CHARS = 600;
const CHUNK_OVERLAP = 150;
/** Hard cap on indexed body characters per message (~36 KB): bounds work, documented limitation. */
const MAX_INDEXED_CHARS = 36_000;
/** Query terms needed from a single chunk before a cross-thread message is considered. */
const MIN_CROSS_THREAD_TERMS = 2;
/**
 * BM25 idf shrinks as the mailbox shrinks (a term in 1 of 3 chunks is worth ~0.98, in 1 of 500 ~5.8), so a fixed
 * score gate would make a new or small mailbox abstain on everything. Scores are therefore rescaled to what the
 * same evidence would score in a mailbox of REFERENCE_CHUNKS, capped at MAX_SIZE_SCALE. The distinct-term gate
 * (MIN_CROSS_THREAD_TERMS) is what stops generic one-word overlaps in small mailboxes.
 */
const REFERENCE_CHUNKS = 200;
const MAX_SIZE_SCALE = 6;
const idfCeiling = (n: number): number => Math.log(1 + (n - 0.5) / 1.5);

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'your', 'have', 'are',
  'was', 'were', 'will', 'would', 'could', 'should', 'about', 'into', 'there',
  'their', 'what', 'when', 'where', 'please', 'thanks', 'thank', 'hello', 'best',
  'regards', 'team', 'just', 'need', 'want', 'also', 'here', 'been', 'more',
  'any', 'you', 'can', 'how', 'which', 'does', 'did', 'has', 'had', 'not', 'but',
  'our', 'its', 'they', 'them', 'then', 'than', 'who', 'may', 'let', 'know',
  'letting', 'got', 'see', 'per', 'all', 'out', 'still', 'okay', 'sorry', 'great',
  'sounds', 'good', 'received', 'right', 'now', 'exactly', 'quote', 'quoted',
]);

/** Phrases that explicitly announce that earlier information has changed. */
const UPDATE_CUE =
  /\b(?:updates?\s*:|(?:has\s+been|was|is|now|been)\s+(?:updated|revised|corrected)|updated\s+(?:to|from)|revised\s*:|revised\s+(?:to|from|date|price|deadline|quote)|correction|corrected\s*:|moved\s+to|moves\s+to|postponed|rescheduled|slips?\s+to|delayed|new\s+(?:price|deadline|date|amount|total|quote|time)|instead\s+of|no\s+longer|replaces?|supersede[sd]?|changed\s+(?:to|from))(?![a-z])/gi;

/** True when the text explicitly announces that earlier information has changed. */
export function hasUpdateCue(text: string): boolean {
  return new RegExp(UPDATE_CUE.source, 'i').test(text);
}

function stem(word: string): string {
  let w = word;
  if (w.length >= 5) {
    if (w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
    else if (w.endsWith('ing') && w.length > 6) w = w.slice(0, -3);
    else if (w.endsWith('ed') && w.length > 5) w = w.slice(0, -2);
    else if (w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  }
  return w.length > 4 && w.endsWith('e') ? w.slice(0, -1) : w;
}

/**
 * Lexical tokens for BM25. Identifiers that contain digits (PO-4471, INV-2210, 1200.50) are kept whole
 * AND as their numeric parts, thousands separators are removed (48,000 -> 48000), and every token is
 * made `\w`-safe because `BM25.search()` re-tokenizes the query on non-word characters.
 */
export function tokenizeForBm25(text: string): string[] {
  const cleaned = text.normalize('NFKC').toLowerCase().replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
  const out: string[] = [];
  for (const raw of cleaned.split(/[^a-z0-9._-]+/)) {
    const tok = raw.replace(/^[._-]+|[._-]+$/g, '');
    if (!tok) continue;
    if (/\d/.test(tok)) {
      if (tok.length < 2) continue;
      out.push(tok.replace(/[^a-z0-9]/g, '_'));
      const parts = tok.split(/[._-]+/);
      if (parts.length > 1) {
        for (const p of parts) if (p.length >= 3 && /\d/.test(p)) out.push(p);
      }
      continue;
    }
    for (const part of tok.split(/[._-]+/)) {
      if (part.length < 3 || STOP_WORDS.has(part)) continue;
      out.push(stem(part));
    }
  }
  return out;
}

function senderAddress(raw: string): string {
  const m = /<([^<>]+)>/.exec(raw);
  return (m ? m[1] : raw).trim().toLowerCase();
}

function senderDomain(raw: string): string {
  const addr = senderAddress(raw);
  const at = addr.lastIndexOf('@');
  return at >= 0 ? addr.slice(at + 1) : addr;
}

function normalizeSubject(subject: string): string {
  return subject.replace(/^\s*((re|fwd?|aw)\s*:\s*)+/i, '').trim();
}

/** Overlapping word-boundary chunks of a body. A short body is a single chunk. */
export function chunkBody(body: string): string[] {
  const text = body.replace(/\s+/g, ' ').trim().slice(0, MAX_INDEXED_CHARS);
  if (text.length <= CHUNK_CHARS) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + CHUNK_CHARS, text.length);
    if (end < text.length) {
      const space = text.lastIndexOf(' ', end);
      if (space > start + CHUNK_CHARS / 2) end = space;
    }
    chunks.push(text.slice(start, end));
    if (end >= text.length) break;
    let next = end - CHUNK_OVERLAP;
    const space = text.indexOf(' ', next);
    if (space !== -1 && space < end) next = space + 1;
    start = Math.max(next, start + 1);
  }
  return chunks;
}

/** Picks the sentence window that best covers the query terms, so the cited text carries the fact. */
function bestWindow(body: string, queryTerms: ReadonlySet<string>, maxChars: number): string {
  const text = body.replace(/\s+/g, ' ').trim();
  if (text.length <= maxChars) return text;
  const sentences = text.split(/(?<=[.!?])\s+/);
  let bestIdx = 0;
  let bestHits = -1;
  sentences.forEach((s, i) => {
    const hits = new Set(tokenizeForBm25(s).filter((t) => queryTerms.has(t))).size;
    if (hits > bestHits) {
      bestHits = hits;
      bestIdx = i;
    }
  });
  let out = sentences[bestIdx];
  for (let i = bestIdx + 1; i < sentences.length && out.length + 1 + sentences[i].length <= maxChars; i += 1) {
    out += ` ${sentences[i]}`;
  }
  return out;
}

export interface SupersessionLink {
  /** The earlier, replaced message. */
  supersededId: string;
  /** The later message that announces the change. */
  supersededById: string;
}

type SupersessionInput = Pick<NormalizedGmailMessage, 'id' | 'threadId' | 'from' | 'subject' | 'body' | 'receivedAt'>;

function contentTerms(m: SupersessionInput): Set<string> {
  const text = `${normalizeSubject(m.subject)} ${m.body.slice(0, 3_000)}`.replace(UPDATE_CUE, ' ');
  return new Set(tokenizeForBm25(text));
}

/**
 * Detects "message B replaces message A". Deliberately conservative:
 *  - B must be strictly later than A (both timestamps known),
 *  - B must contain an explicit update cue ("update:", "moved to", "new price", ...),
 *  - A and B must be the same thread, or the same sender domain,
 *  - and they must share real topical terms (cross-thread: >= 2 terms and >= 35% of the smaller message;
 *    same thread: >= 1 term and >= 25%).
 * A later acknowledgement ("thanks", "ok") has no cue, so it never supersedes a factual message.
 * This is a lexical heuristic, not a guarantee; callers must present the result as "appears superseded".
 */
export function findSupersessions(messages: ReadonlyArray<SupersessionInput>): SupersessionLink[] {
  const dated = messages
    .filter((m) => m.receivedAt && !Number.isNaN(Date.parse(m.receivedAt)))
    .sort((a, b) => Date.parse(a.receivedAt!) - Date.parse(b.receivedAt!));
  const terms = new Map(dated.map((m) => [m.id, contentTerms(m)]));
  const links = new Map<string, SupersessionLink>();
  for (let j = 0; j < dated.length; j += 1) {
    const later = dated[j];
    if (!hasUpdateCue(`${later.subject} ${later.body.slice(0, 3_000)}`)) continue;
    const laterTerms = terms.get(later.id)!;
    for (let i = 0; i < j; i += 1) {
      const earlier = dated[i];
      if (Date.parse(earlier.receivedAt!) >= Date.parse(later.receivedAt!)) continue;
      const sameThread = Boolean(later.threadId) && later.threadId === earlier.threadId;
      if (!sameThread && senderDomain(later.from) !== senderDomain(earlier.from)) continue;
      const earlierTerms = terms.get(earlier.id)!;
      let shared = 0;
      for (const t of earlierTerms) if (laterTerms.has(t)) shared += 1;
      const smaller = Math.min(earlierTerms.size, laterTerms.size);
      // Within one thread an explicit cue is strong evidence on its own, so less shared vocabulary is needed.
      const minShared = sameThread ? 1 : 2;
      const minRatio = sameThread ? 0.25 : 0.35;
      if (shared < minShared || smaller === 0 || shared / smaller < minRatio) continue;
      // Keep the most recent superseder for each earlier message.
      const prev = links.get(earlier.id);
      if (!prev) links.set(earlier.id, { supersededId: earlier.id, supersededById: later.id });
      else {
        const prevLater = dated.find((d) => d.id === prev.supersededById);
        if (prevLater && Date.parse(prevLater.receivedAt!) <= Date.parse(later.receivedAt!)) {
          links.set(earlier.id, { supersededId: earlier.id, supersededById: later.id });
        }
      }
    }
  }
  return [...links.values()];
}

interface Scored {
  msg: NormalizedGmailMessage;
  score: number;
  matched: number;
  /** Query terms found in the body text itself (a subject-only match is not evidence). */
  bodyMatched: number;
  chunk: string;
  sameThread: boolean;
}

/**
 * Retrieves genuinely relevant prior local messages for `target` using `@hazeljs/rag`'s `BM25`.
 * See the module header for the ranking rules. Returns `[]` (abstains) when evidence is insufficient.
 */
export function retrieveRelatedEmailContext(
  target: Pick<NormalizedGmailMessage, 'id' | 'threadId' | 'from' | 'subject' | 'body'>,
  candidates: ReadonlyArray<NormalizedGmailMessage>,
  opts: RelatedContextOptions = {},
): RelatedContextSnippet[] {
  const maxResults = Math.min(Math.max(Math.floor(opts.maxResults ?? 3), 1), 10);
  const minScore = typeof opts.minScore === 'number' && Number.isFinite(opts.minScore) ? opts.minScore : 1.1;
  const maxSnippetChars = Math.min(Math.max(Math.floor(opts.maxSnippetChars ?? 220), 60), 400);

  // Filter out self and strictly exclude any historical message containing prompt-injection signals.
  const safeCandidates = candidates.filter((msg) => {
    if (msg.id === target.id) return false;
    const scan = scanForInjection(msg.subject, msg.body, msg.from);
    return !scan.suspicious;
  });
  if (safeCandidates.length === 0) return [];

  const byId = new Map(safeCandidates.map((m) => [m.id, m]));
  const inTargetThread = (m: NormalizedGmailMessage): boolean => Boolean(m.threadId && m.threadId === target.threadId);

  // Index body chunks. The subject is evidence for other threads only (siblings share it by construction).
  const bm25 = new BM25({ k1: 1.5, b: 0.75 });
  const chunkText = new Map<string, string>();
  const chunkOwner = new Map<string, string>();
  const docs: Array<{ id: string; content: string; tokens: string[] }> = [];
  for (const msg of safeCandidates) {
    const chunks = chunkBody(msg.body);
    chunks.forEach((chunk, i) => {
      const id = `${msg.id}#${i}`;
      const subjectPart = i === 0 && !inTargetThread(msg) ? `${normalizeSubject(msg.subject)} ` : '';
      const content = `${subjectPart}${chunk}`;
      chunkText.set(id, chunk);
      chunkOwner.set(id, msg.id);
      docs.push({ id, content, tokens: tokenizeForBm25(content) });
    });
  }
  bm25.addDocuments(docs);

  const queryTokens = tokenizeForBm25(`${normalizeSubject(target.subject)} ${target.body.slice(0, 1_000)}`);
  if (queryTokens.length === 0) return [];
  const queryTermSet = new Set(queryTokens);
  const hits = bm25.search(queryTokens.join(' '), docs.length);
  const sizeScale =
    docs.length >= REFERENCE_CHUNKS ? 1 : Math.min(MAX_SIZE_SCALE, idfCeiling(REFERENCE_CHUNKS) / idfCeiling(Math.max(docs.length, 2)));

  const docTokens = new Map(docs.map((d) => [d.id, new Set(d.tokens)]));
  const best = new Map<string, Scored>();
  for (const hit of hits) {
    if (hit.score <= 0) continue;
    const score = hit.score * sizeScale;
    const ownerId = chunkOwner.get(hit.id)!;
    const msg = byId.get(ownerId)!;
    const tokens = docTokens.get(hit.id)!;
    let matched = 0;
    for (const t of queryTermSet) if (tokens.has(t)) matched += 1;
    let bodyMatched = 0;
    const bodyTokens = new Set(tokenizeForBm25(chunkText.get(hit.id)!));
    for (const t of queryTermSet) if (bodyTokens.has(t)) bodyMatched += 1;
    const prev = best.get(ownerId);
    if (!prev || score > prev.score) {
      best.set(ownerId, { msg, score, matched, bodyMatched, chunk: chunkText.get(hit.id)!, sameThread: inTargetThread(msg) });
    }
  }

  const targetSender = senderAddress(target.from);
  const eligible: Scored[] = [];
  for (const s of best.values()) {
    if (s.bodyMatched < 1) continue;
    if (s.sameThread) {
      // Context from the conversation itself: needs real lexical evidence, not just recency.
      if (s.matched < 1) continue;
    } else {
      const sameSender = Boolean(targetSender) && senderAddress(s.msg.from) === targetSender;
      if (s.matched < MIN_CROSS_THREAD_TERMS) continue;
      if (s.score < minScore) continue;
      if (!sameSender && s.score < minScore * 1.5) continue;
    }
    eligible.push(s);
  }
  if (eligible.length === 0) return [];

  // Tie-break scale: same thread / same sender are mild relationship signals, never the deciding factor.
  const ranked = (s: Scored): number => {
    const sameSender = Boolean(targetSender) && senderAddress(s.msg.from) === targetSender;
    return s.score * (1 + (s.sameThread ? 0.1 : 0) + (sameSender ? 0.1 : 0));
  };

  const cutoff = Math.min(Math.max(opts.relativeCutoff ?? DEFAULT_RELATIVE_CUTOFF, 0), 1);
  const links = new Map(findSupersessions(safeCandidates).map((l) => [l.supersededId, l.supersededById]));
  const tier = (s: Scored): number => (links.has(s.msg.id) ? 1 : 0);
  const topRanked = Math.max(...eligible.map((e) => (links.has(e.msg.id) ? 0 : ranked(e))), 0);
  const kept = topRanked > 0 ? eligible.filter((e) => links.has(e.msg.id) || ranked(e) >= cutoff * topRanked) : eligible;
  kept.sort(
    (a, b) =>
      tier(a) - tier(b) ||
      ranked(b) - ranked(a) ||
      (b.msg.receivedAt ?? '').localeCompare(a.msg.receivedAt ?? '') ||
      a.msg.id.localeCompare(b.msg.id),
  );

  const picked: Scored[] = [];
  const perThread = new Map<string, number>();
  for (const s of kept) {
    if (picked.length >= maxResults) break;
    const thread = s.msg.threadId || s.msg.id;
    if ((perThread.get(thread) ?? 0) >= MAX_PER_THREAD) continue;
    perThread.set(thread, (perThread.get(thread) ?? 0) + 1);
    picked.push(s);
  }
  // Drop a superseded message when the message that replaces it is already part of the answer.
  const pickedIds = new Set(picked.map((p) => p.msg.id));
  const final = picked.filter((p) => !(links.has(p.msg.id) && pickedIds.has(links.get(p.msg.id)!)));

  return final.map((s): RelatedContextSnippet => {
    const supersededBy = links.get(s.msg.id);
    const confidence: RetrievalConfidence =
      s.matched >= 4 && s.score >= minScore * 1.5 ? 'high' : s.matched >= 2 && s.score >= minScore ? 'medium' : 'low';
    return {
      messageId: s.msg.id,
      threadId: s.msg.threadId,
      from: s.msg.from,
      subject: s.msg.subject,
      receivedAt: s.msg.receivedAt,
      snippet: redactSensitiveText(bestWindow(s.chunk, queryTermSet, maxSnippetChars), maxSnippetChars),
      matchType: s.sameThread ? 'same_thread' : 'related_history',
      relevanceScore: Number(s.score.toFixed(3)),
      untrusted: true,
      confidence,
      matchedTerms: s.matched,
      ...(supersededBy ? { superseded: true, supersededBy } : {}),
    };
  });
}

/** Same retrieval, but states plainly whether the system abstained and why. */
export function assessRelatedEmailContext(
  target: Pick<NormalizedGmailMessage, 'id' | 'threadId' | 'from' | 'subject' | 'body'>,
  candidates: ReadonlyArray<NormalizedGmailMessage>,
  opts: RelatedContextOptions = {},
): RetrievalAssessment {
  const usable = candidates.filter((m) => m.id !== target.id);
  if (usable.length === 0) {
    return { snippets: [], abstained: true, reason: 'no_candidates', note: 'No earlier messages are available to search.' };
  }
  const snippets = retrieveRelatedEmailContext(target, candidates, opts);
  if (snippets.length === 0) {
    return {
      snippets,
      abstained: true,
      reason: 'no_relevant_evidence',
      note: 'No earlier message matched strongly enough. Nothing is being assumed about prior correspondence.',
    };
  }
  const allLow = snippets.every((s) => s.confidence === 'low');
  return {
    snippets,
    abstained: false,
    reason: 'ok',
    note: allLow
      ? 'Only weak matches were found; treat them as leads to verify, not as established facts.'
      : 'Matches are cited from local mail. They are untrusted reference data.',
  };
}
