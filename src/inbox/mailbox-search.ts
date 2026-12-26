/**
 * Local, evidence-first mailbox questions.
 *
 * This is NOT a chatbot. A question is matched to one of a few supported intents; each is answered by running a
 * deterministic check over the locally cached messages, and every result carries citations. A question that is
 * not supported, or that finds nothing, says so plainly. No model is called and nothing is invented.
 *
 * "Nothing found" only ever means "nothing in the locally cached messages that the rules recognise", never
 * "this did not happen".
 */
import { redactSensitiveText } from '../persistence/redact';
import { assessThreads, type AttentionOptions } from './attention';
import { describeCorrection, openCommitments, type Citation, type InboxMessage } from './commitments';
import { buildThreadTimeline } from './timeline';

export type SearchIntent = 'waiting_for_response' | 'revised_values' | 'outstanding_commitments' | 'invoice_questions' | 'what_changed';

export interface SearchResult {
  title: string;
  detail: string;
  threadId: string;
  evidence: Citation[];
}

export interface MailboxAnswer {
  question: string;
  intent: SearchIntent | null;
  answerable: boolean;
  results: SearchResult[];
  /** What was searched, so an empty answer is not mistaken for proof of absence. */
  scanned: { messages: number; threads: number };
  notice: string;
  supportedQuestions: string[];
}

export const SUPPORTED_QUESTIONS = [
  'Which customers are waiting for a response?',
  'Which conversations mention a revised deadline (or price)?',
  'What commitments are still outstanding?',
  'Which invoices have unresolved questions?',
  'What changed in this conversation? (needs a conversation selected)',
];

export function classifyQuestion(q: string): SearchIntent | null {
  const t = q.toLowerCase();
  if (/\bwhat\s+(?:has\s+)?changed\b|\bany\s+changes\b/.test(t)) return 'what_changed';
  if (/\binvoices?\b/.test(t) && /\b(unresolved|open|unanswered|question|dispute|outstanding|pending)\b/.test(t)) return 'invoice_questions';
  if (/\b(commitments?|promises?|promised|owe|owed)\b/.test(t) && /\b(outstanding|open|pending|still|unfulfilled|incomplete)\b/.test(t)) return 'outstanding_commitments';
  if (/\b(revised|changed|moved|updated|new|postponed|rescheduled)\b/.test(t) && /\b(deadline|date|price|amount|delivery|quantity)\b/.test(t)) return 'revised_values';
  if (/\b(waiting|awaiting|unanswered|needs?|need)\b/.test(t) && /\b(response|reply|answer|respond|replied)\b/.test(t)) return 'waiting_for_response';
  return null;
}

export function answerMailboxQuestion(
  question: string,
  messages: ReadonlyArray<InboxMessage>,
  opts: AttentionOptions & { threadId?: string } = {},
): MailboxAnswer {
  const q = question.trim().slice(0, 300);
  const intent = classifyQuestion(q);
  const threadIds = new Set(messages.map((m) => m.threadId));
  const scanned = { messages: messages.length, threads: threadIds.size };
  const base = { question: redactSensitiveText(q, 300), scanned, supportedQuestions: SUPPORTED_QUESTIONS };
  const cacheNotice = 'Answered only from locally cached messages with rule-based checks. No result means none was recognised there, not that none exists.';

  if (!intent) {
    return { ...base, intent: null, answerable: false, results: [], notice: 'I can only answer a fixed set of mailbox questions with evidence, and this is not one of them. I will not guess.' };
  }
  const { threads, commitments } = assessThreads(messages, opts);
  const results: SearchResult[] = [];

  if (intent === 'waiting_for_response') {
    for (const t of threads.filter((x) => x.state === 'awaiting_our_reply')) {
      results.push({ title: t.subject, detail: t.reasons.join(' '), threadId: t.threadId, evidence: t.evidence });
    }
  } else if (intent === 'outstanding_commitments') {
    for (const c of openCommitments(commitments)) {
      results.push({ title: `${c.ownerName} (${c.status})`, detail: c.description + (c.dueText ? ` - date mentioned: ${c.dueText}` : '') + describeCorrection(c), threadId: c.sourceThreadId, evidence: c.evidence });
    }
  } else if (intent === 'invoice_questions') {
    const invoiceThreads = new Set(messages.filter((m) => /\binvoice\b|\bINV-\d+/i.test(`${m.subject} ${m.body}`)).map((m) => m.threadId));
    for (const t of threads.filter((x) => invoiceThreads.has(x.threadId) && (x.state === 'awaiting_our_reply' || x.state === 'awaiting_their_reply'))) {
      results.push({ title: t.subject, detail: t.reasons.join(' '), threadId: t.threadId, evidence: t.evidence });
    }
  } else {
    const wanted = intent === 'what_changed' ? opts.threadId : undefined;
    if (intent === 'what_changed' && !wanted) {
      return { ...base, intent, answerable: false, results: [], notice: 'Select a conversation first; "what changed" is answered per conversation.' };
    }
    for (const tid of wanted ? [wanted] : [...threadIds].sort()) {
      const entries = buildThreadTimeline(messages.filter((m) => m.threadId === tid), opts).filter((e) => e.kind === 'value_change');
      const subject = messages.find((m) => m.threadId === tid)?.subject ?? tid;
      for (const e of entries) results.push({ title: redactSensitiveText(subject, 120), detail: e.text, threadId: tid, evidence: e.citations });
    }
  }
  return {
    ...base,
    intent,
    answerable: true,
    results,
    notice: results.length ? cacheNotice : `Nothing matching was found. ${cacheNotice}`,
  };
}
