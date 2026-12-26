/**
 * Thread attention assessment and the daily briefing.
 *
 * Everything here is deterministic and derived from the local messages with a cited reason; nothing calls a
 * model and nothing is summarised for its own sake. The goal is to say which few conversations need a person
 * and WHY, while staying quiet about informational, automated and finished ones.
 *
 * False-urgency rules: "high" urgency requires an explicit date in the source text that is overdue or within
 * two days. Words like "urgent" or "ASAP" alone do not raise urgency, because senders use them casually.
 *
 * Limits: no identity of "me" other than the supplied addresses/SENT label; English-only phrases; a thread
 * whose last message is a polite closing is treated as finished even if a human would disagree.
 */
import { extractQuestionsFromText } from '../context/email-intelligence-extractor';
import { redactSensitiveText } from '../persistence/redact';
import { scanForInjection } from '../policy/injection';
import {
  classifySentence,
  describeCorrection,
  extractCommitments,
  isFromSelf,
  openCommitments,
  splitSentences,
  stripQuotedText,
  type Citation,
  type Commitment,
  type CommitmentAdjuster,
  type InboxMessage,
} from './commitments';

export type ThreadState = 'awaiting_our_reply' | 'awaiting_their_reply' | 'completed' | 'informational';
export type Urgency = 'high' | 'normal' | 'low';

export interface ThreadAssessment {
  threadId: string;
  subject: string;
  state: ThreadState;
  lastMessageId: string;
  lastActivityAt: string | null;
  ageDays: number | null;
  urgency: Urgency;
  reasons: string[];
  evidence: Citation[];
  /** Earliest explicit due date attached to an open request/commitment in this thread. */
  dueDate: string | null;
  overdue: boolean;
}

export interface AttentionOptions {
  now?: Date;
  selfAddresses?: ReadonlyArray<string>;
  /** Days of silence after which a question we asked counts as stale. Default 5. */
  staleAfterDays?: number;
  /** Layers visible human corrections over extracted commitments (identical for every view). */
  adjustCommitments?: CommitmentAdjuster;
}

const AUTOMATED_SENDER = /^(no-?reply|donotreply|do-not-reply|noreply|mailer-daemon|notifications?|newsletter|deals|marketing|alerts?)[@+]/i;
const BULK_LABELS = new Set(['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS', 'SPAM']);
const CLOSING =
  /^(?:thanks|thank you|many thanks|ok|okay|got it|noted|great|perfect|sounds good|will do|resolved|all set|cheers|appreciated)(?:[\s,.!]+(?:thanks|thank you|so much|a lot|very much|for (?:the )?\w+))*[\s.!]*$/i;

const DAY_MS = 86_400_000;
const addr = (raw: string): string => (/<([^<>]+)>/.exec(raw)?.[1] ?? raw).trim().toLowerCase();

function isAutomated(m: InboxMessage): boolean {
  if (AUTOMATED_SENDER.test(addr(m.from))) return true;
  if ((m.labels ?? []).some((l) => BULK_LABELS.has(l))) return true;
  return /\bunsubscribe\b/i.test(m.body);
}

function ageInDays(at: string | null, now: Date): number | null {
  if (!at || Number.isNaN(Date.parse(at))) return null;
  return Math.max(0, Math.floor((now.getTime() - Date.parse(at)) / DAY_MS));
}

/** Decides, per conversation, whether a person needs to do something and why. */
export function assessThreads(
  messages: ReadonlyArray<InboxMessage>,
  opts: AttentionOptions = {},
): { threads: ThreadAssessment[]; skippedUnsafeMessages: number; commitments: Commitment[] } {
  const now = opts.now ?? new Date();
  const self = opts.selfAddresses ?? [];
  const stale = opts.staleAfterDays ?? 5;
  const safe = messages.filter((m) => !scanForInjection(m.subject, m.body, m.from).suspicious);
  const extracted = extractCommitments(safe, { selfAddresses: self });
  const commitments = opts.adjustCommitments ? opts.adjustCommitments(extracted) : extracted;
  const byThread = new Map<string, InboxMessage[]>();
  for (const m of safe) byThread.set(m.threadId, [...(byThread.get(m.threadId) ?? []), m]);

  const threads: ThreadAssessment[] = [];
  for (const [threadId, list] of byThread) {
    list.sort((a, b) => (a.receivedAt ?? '').localeCompare(b.receivedAt ?? '') || a.id.localeCompare(b.id));
    const last = list[list.length - 1];
    const age = ageInDays(last.receivedAt, now);
    const fresh = stripQuotedText(last.body).trim();
    const lastFromSelf = isFromSelf(last, self);
    const open = openCommitments(commitments).filter((c) => c.sourceThreadId === threadId);
    const dueOf = open.filter((c) => c.dueDate).map((c) => c.dueDate!).sort()[0] ?? null;
    const overdue = dueOf !== null && Date.parse(`${dueOf}T23:59:59Z`) < now.getTime();
    const soon = dueOf !== null && !overdue && Date.parse(`${dueOf}T00:00:00Z`) - now.getTime() <= 2 * DAY_MS;

    const base = { threadId, subject: redactSensitiveText(last.subject, 120), lastMessageId: last.id, lastActivityAt: last.receivedAt, ageDays: age, dueDate: dueOf, overdue };
    const cite = (quote: string): Citation[] => [{ messageId: last.id, receivedAt: last.receivedAt, quote: redactSensitiveText(quote, 200) }];

    if (!lastFromSelf && isAutomated(last)) {
      threads.push({ ...base, state: 'informational', urgency: 'low', reasons: ['Automated or bulk sender; no reply expected.'], evidence: [] });
      continue;
    }
    if (CLOSING.test(fresh) || fresh.length === 0) {
      threads.push({ ...base, state: 'completed', urgency: 'low', reasons: ['The last message is a closing or acknowledgement; nothing is pending.'], evidence: cite(fresh) });
      continue;
    }
    const sentences = splitSentences(stripQuotedText(last.body));
    const question = extractQuestionsFromText(fresh, 1)[0];
    const request = sentences.find((s) => classifySentence(s)?.status === 'requested');
    const ask = question ?? request ?? null;

    if (!lastFromSelf) {
      if (ask) {
        const urgency: Urgency = overdue || soon ? 'high' : 'normal';
        const reasons = [`The last message is from ${redactSensitiveText(last.from, 60)} and asks something that has no reply yet.`];
        if (overdue) reasons.push(`An explicit due date (${dueOf}) has passed.`);
        else if (soon) reasons.push(`An explicit due date (${dueOf}) is within two days.`);
        threads.push({ ...base, state: 'awaiting_our_reply', urgency, reasons, evidence: cite(ask) });
      } else {
        threads.push({ ...base, state: 'informational', urgency: 'low', reasons: ['The last message asks nothing and requests nothing.'], evidence: cite(sentences[0] ?? fresh) });
      }
      continue;
    }

    // Last message is ours.
    if (ask) {
      const quiet = age !== null && age >= stale;
      threads.push({
        ...base,
        state: 'awaiting_their_reply',
        urgency: 'low',
        reasons: [quiet ? `We asked something ${age} days ago and have had no reply.` : 'We asked something and are waiting for a reply.'],
        evidence: cite(ask),
      });
    } else {
      threads.push({ ...base, state: 'completed', urgency: 'low', reasons: ['We replied and asked nothing further.'], evidence: cite(sentences[0] ?? fresh) });
    }
  }
  threads.sort((a, b) => a.threadId.localeCompare(b.threadId));
  return { threads, skippedUnsafeMessages: messages.length - safe.length, commitments };
}

export type BriefingKind = 'due_soon' | 'needs_reply' | 'you_promised' | 'waiting_on_them';

export interface BriefingItem {
  kind: BriefingKind;
  threadId: string;
  messageId: string;
  title: string;
  /** Plain-language reason this needs attention. */
  why: string;
  urgency: Urgency;
  dueDate: string | null;
  overdue: boolean;
  ageDays: number | null;
  evidence: Citation[];
}

export interface DailyBriefing {
  generatedAt: string;
  items: BriefingItem[];
  /** How many candidates existed before the `maxItems` cut. */
  totalCandidates: number;
  /** Conversations deliberately left out, so the reader knows nothing was hidden. */
  omitted: { informational: number; completed: number; unsafeMessages: number };
  /** Commitments whose displayed owner or date reflects a person's correction (each is labelled where shown). */
  correctionsApplied: number;
  note: string;
}

const KIND_RANK: Record<BriefingKind, number> = { due_soon: 0, needs_reply: 1, you_promised: 2, waiting_on_them: 3 };

/** Builds today's briefing: only conversations that need a person, each with a cited reason. */
export function buildDailyBriefing(
  messages: ReadonlyArray<InboxMessage>,
  opts: AttentionOptions & { maxItems?: number } = {},
): DailyBriefing {
  const now = opts.now ?? new Date();
  const { threads, skippedUnsafeMessages, commitments } = assessThreads(messages, opts);
  const stale = opts.staleAfterDays ?? 5;
  const candidates = new Map<string, BriefingItem>();
  const offer = (item: BriefingItem): void => {
    const prev = candidates.get(item.threadId);
    if (!prev || KIND_RANK[item.kind] < KIND_RANK[prev.kind]) candidates.set(item.threadId, item);
  };

  for (const t of threads) {
    const open = openCommitments(commitments).filter((c) => c.sourceThreadId === t.threadId);
    if (t.state === 'awaiting_our_reply') {
      const dueNote = t.overdue ? ` Due date ${t.dueDate} has passed.` : t.dueDate ? ` Due ${t.dueDate}.` : '';
      offer({
        kind: t.urgency === 'high' ? 'due_soon' : 'needs_reply',
        threadId: t.threadId,
        messageId: t.lastMessageId,
        title: t.subject,
        why: `${t.reasons[0]}${dueNote}`,
        urgency: t.urgency,
        dueDate: t.dueDate,
        overdue: t.overdue,
        ageDays: t.ageDays,
        evidence: t.evidence,
      });
    }
    // Things the user promised that are still open.
    for (const c of open.filter((x) => x.owner === 'user' && (x.status === 'confirmed' || x.status === 'tentative'))) {
      const overdue = c.dueDate !== null && Date.parse(`${c.dueDate}T23:59:59Z`) < now.getTime();
      const soon = c.dueDate !== null && !overdue && Date.parse(`${c.dueDate}T00:00:00Z`) - now.getTime() <= 2 * DAY_MS;
      offer({
        kind: overdue || soon ? 'due_soon' : 'you_promised',
        threadId: c.sourceThreadId,
        messageId: c.sourceMessageId,
        title: t.subject,
        why: `You wrote that you ${c.status === 'tentative' ? 'might' : 'would'} do something that no later message shows as done.${c.dueText ? ` Date mentioned: ${c.dueText}.` : ''}${describeCorrection(c)}`,
        urgency: overdue || soon ? 'high' : 'normal',
        dueDate: c.dueDate,
        overdue,
        ageDays: t.ageDays,
        evidence: c.evidence,
      });
    }
    if (t.state === 'awaiting_their_reply' && t.ageDays !== null && t.ageDays >= stale) {
      offer({
        kind: 'waiting_on_them',
        threadId: t.threadId,
        messageId: t.lastMessageId,
        title: t.subject,
        why: t.reasons[0],
        urgency: 'low',
        dueDate: null,
        overdue: false,
        ageDays: t.ageDays,
        evidence: t.evidence,
      });
    }
  }

  const all = [...candidates.values()].sort(
    (a, b) =>
      Number(b.overdue) - Number(a.overdue) ||
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      (b.ageDays ?? 0) - (a.ageDays ?? 0) ||
      a.threadId.localeCompare(b.threadId),
  );
  const maxItems = Math.min(Math.max(opts.maxItems ?? 15, 1), 50);
  return {
    generatedAt: now.toISOString(),
    items: all.slice(0, maxItems),
    totalCandidates: all.length,
    omitted: {
      informational: threads.filter((t) => t.state === 'informational' && !candidates.has(t.threadId)).length,
      completed: threads.filter((t) => t.state === 'completed' && !candidates.has(t.threadId)).length,
      unsafeMessages: skippedUnsafeMessages,
    },
    correctionsApplied: commitments.filter((c) => c.correction !== undefined).length,
    note: 'Built from local messages with rule-based checks. It can miss things and can be wrong; each item cites the message it came from.',
  };
}

/**
 * Best-effort guess of the mailbox owner's address: an address that appears in the `To` of at least half of
 * the received messages (minimum three). A heuristic only: it is wrong for a mailbox that mostly receives mail
 * addressed to other people. Messages labelled SENT are recognised as the user's regardless.
 */
export function inferSelfAddresses(messages: ReadonlyArray<Pick<InboxMessage, 'to' | 'labels'>>): string[] {
  const received = messages.filter((m) => !(m.labels ?? []).includes('SENT'));
  if (received.length < 3) return [];
  const counts = new Map<string, number>();
  for (const m of received) {
    for (const a of new Set((m.to ?? []).map(addr))) counts.set(a, (counts.get(a) ?? 0) + 1);
  }
  return [...counts.entries()].filter(([, n]) => n >= received.length / 2).map(([a]) => a).sort();
}
