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
 */
import { BM25 } from '@hazeljs/rag';
import type { NormalizedGmailMessage } from '../gmail/types';
import { redactSensitiveText } from '../persistence/redact';
import { scanForInjection } from '../policy/injection';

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
}

export interface RelatedContextOptions {
  maxResults?: number;
  /** Minimum BM25 score required for cross-thread retrieval. Default: 0.75. */
  minScore?: number;
  /** Max characters per cited snippet. Default: 220. */
  maxSnippetChars?: number;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'your', 'have', 'are',
  'was', 'were', 'will', 'would', 'could', 'should', 'about', 'into', 'there',
  'their', 'what', 'when', 'where', 'please', 'thanks', 'thank', 'hello', 'best',
  'regards', 'team', 'just', 'need', 'want', 'also', 'here', 'been', 'more',
]);

function tokenizeForBm25(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9#@._-]+/g, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !STOP_WORDS.has(tok));
}

function extractSenderDomainOrAddress(raw: string): string {
  const m = /<([^<>]+)>/.exec(raw);
  return (m ? m[1] : raw).trim().toLowerCase();
}

/**
 * Retrieves genuinely relevant prior local messages for `target` using `@hazeljs/rag`'s `BM25`.
 * Same-thread messages are included first (unless flagged for prompt injection), followed by
 * high-relevance BM25 cross-thread matches above `minScore`.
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

  const byId = new Map<string, NormalizedGmailMessage>();
  const bm25 = new BM25({ k1: 1.5, b: 0.75 });
  const docs = safeCandidates.map((msg) => {
    byId.set(msg.id, msg);
    const senderAddr = extractSenderDomainOrAddress(msg.from);
    const content = `${senderAddr} ${msg.subject} ${msg.body.slice(0, 1_500)}`;
    return {
      id: msg.id,
      content,
      tokens: tokenizeForBm25(content),
    };
  });
  bm25.addDocuments(docs);

  const targetSender = extractSenderDomainOrAddress(target.from);
  const queryText = `${targetSender} ${target.subject} ${target.body.slice(0, 800)}`;
  const bm25Hits = bm25.search(queryText, Math.min(safeCandidates.length, maxResults * 3));
  const scoreById = new Map<string, number>(bm25Hits.map((h) => [h.id, h.score]));

  const results: RelatedContextSnippet[] = [];
  const usedIds = new Set<string>();

  // 1. Same-thread context first (chronologically most recent)
  const sameThread = safeCandidates
    .filter((m) => m.threadId && m.threadId === target.threadId)
    .sort((a, b) => (b.receivedAt ?? '').localeCompare(a.receivedAt ?? ''));

  for (const msg of sameThread) {
    if (results.length >= maxResults) break;
    usedIds.add(msg.id);
    const rawScore = scoreById.get(msg.id) ?? 1;
    results.push({
      messageId: msg.id,
      threadId: msg.threadId,
      from: msg.from,
      subject: msg.subject,
      receivedAt: msg.receivedAt,
      snippet: redactSensitiveText(msg.body.replace(/\s+/g, ' ').trim(), maxSnippetChars),
      matchType: 'same_thread',
      relevanceScore: Number(Math.max(rawScore, 1).toFixed(3)),
      untrusted: true,
    });
  }

  // 2. High-relevance cross-thread matches via @hazeljs/rag BM25
  for (const hit of bm25Hits) {
    if (results.length >= maxResults) break;
    if (usedIds.has(hit.id)) continue;
    if (hit.score < minScore) continue;
    const msg = byId.get(hit.id);
    if (!msg) continue;

    // Require either same sender or meaningful lexical overlap (avoid weak noise matches)
    const msgSender = extractSenderDomainOrAddress(msg.from);
    const sameSender = Boolean(targetSender && msgSender && targetSender === msgSender);
    if (!sameSender && hit.score < minScore * 1.5) continue;

    usedIds.add(msg.id);
    results.push({
      messageId: msg.id,
      threadId: msg.threadId,
      from: msg.from,
      subject: msg.subject,
      receivedAt: msg.receivedAt,
      snippet: redactSensitiveText(msg.body.replace(/\s+/g, ' ').trim(), maxSnippetChars),
      matchType: 'related_history',
      relevanceScore: Number(hit.score.toFixed(3)),
      untrusted: true,
    });
  }

  return results;
}
