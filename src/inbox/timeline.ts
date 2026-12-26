/**
 * Conversation timeline: only the moments that matter, each linked to its source message.
 *
 * Included: questions, commitments, decisions, and changes of a price/amount or date between messages.
 * Excluded on purpose: ordinary chatter, acknowledgements and quoted history, so the timeline stays short
 * and is never a copy of the conversation. Entries from messages that look like prompt injection are skipped.
 */
import { hasUpdateCue } from '../context/related-context';
import { extractQuestionsFromText } from '../context/email-intelligence-extractor';
import { extractFacts, sharedTopicTerms, type ExtractedFact } from '../facts/fact-extractor';
import { redactSensitiveText } from '../persistence/redact';
import { scanForInjection } from '../policy/injection';
import { describeCorrection, extractCommitments, splitSentences, stripQuotedText, type Citation, type CommitmentAdjuster, type InboxMessage } from './commitments';

export type TimelineKind = 'question' | 'commitment' | 'decision' | 'value_change';

export interface TimelineEntry {
  kind: TimelineKind;
  at: string | null;
  messageId: string;
  /** Short statement of what happened, built from cited text. */
  text: string;
  /** For questions: the first later message from a different sender (a reply, not proof of an answer). */
  repliedBy?: string | null;
  /** For value changes: true when the later message carries an explicit update cue. */
  explicitUpdate?: boolean;
  citations: Citation[];
}

const DECISION = /\b(?:we(?:'ve|\s+have)?\s+(?:decided|agreed)|(?:has|have|is|was)\s+(?:been\s+)?(?:approved|confirmed|agreed)|(?:approved|confirmed)\s+(?:the|your|this))\b/i;
const NEGATED = /\bnot\s+(?:yet\s+)?(?:approved|confirmed|agreed)\b|\bunconfirmed\b/i;

const label = (kind: ExtractedFact['kind']): string => (kind === 'amount' ? 'Amount' : 'Date');

export function buildThreadTimeline(
  messages: ReadonlyArray<InboxMessage>,
  opts: { selfAddresses?: ReadonlyArray<string>; adjustCommitments?: CommitmentAdjuster } = {},
): TimelineEntry[] {
  const safe = messages
    .filter((m) => !scanForInjection(m.subject, m.body, m.from).suspicious)
    .sort((a, b) => (a.receivedAt ?? '').localeCompare(b.receivedAt ?? '') || a.id.localeCompare(b.id));
  const entries: TimelineEntry[] = [];
  const cite = (m: InboxMessage, quote: string): Citation => ({ messageId: m.id, receivedAt: m.receivedAt, quote: redactSensitiveText(quote, 200) });

  safe.forEach((m, idx) => {
    const fresh = stripQuotedText(m.body);
    const q = extractQuestionsFromText(fresh, 1)[0];
    if (q) {
      const reply = safe.slice(idx + 1).find((n) => n.from.toLowerCase() !== m.from.toLowerCase());
      entries.push({ kind: 'question', at: m.receivedAt, messageId: m.id, text: redactSensitiveText(q, 160), repliedBy: reply?.id ?? null, citations: [cite(m, q)] });
    }
    for (const s of splitSentences(fresh)) {
      if (DECISION.test(s) && !NEGATED.test(s) && !s.trim().endsWith('?')) {
        entries.push({ kind: 'decision', at: m.receivedAt, messageId: m.id, text: redactSensitiveText(s, 160), citations: [cite(m, s)] });
        break;
      }
    }
  });

  const extracted = extractCommitments(safe, { selfAddresses: opts.selfAddresses });
  for (const c of opts.adjustCommitments ? opts.adjustCommitments(extracted) : extracted) {
    if (c.status === 'suggested') continue;
    entries.push({
      kind: 'commitment',
      at: c.sourceReceivedAt,
      messageId: c.sourceMessageId,
      text: `${c.ownerName}: ${c.status} - ${c.description}`.slice(0, 160) + describeCorrection(c),
      citations: [...c.evidence, ...(c.completedBy ? [c.completedBy] : [])],
    });
  }

  // Value changes: the same kind of fact, about the same thing, with a different value in a later message.
  const factsByMsg = safe.map((m) => ({ m, facts: extractFacts({ messageId: m.id, receivedAt: m.receivedAt, threadId: m.threadId, text: stripQuotedText(`${m.subject}\n${m.body}`) }).filter((f) => f.kind === 'amount' || f.kind === 'date') }));
  const seen = new Set<string>();
  for (let j = 1; j < factsByMsg.length; j += 1) {
    for (const fj of factsByMsg[j].facts) {
      for (let i = j - 1; i >= 0; i -= 1) {
        const prior = factsByMsg[i].facts.find((fi) => fi.kind === fj.kind && fi.value !== fj.value && sharedTopicTerms(fi, fj) >= 2);
        if (!prior) continue;
        const key = `${fj.messageId}|${fj.kind}|${fj.value}`;
        if (!seen.has(key)) {
          seen.add(key);
          const explicit = hasUpdateCue(`${factsByMsg[j].m.subject} ${factsByMsg[j].m.body}`);
          entries.push({
            kind: 'value_change',
            at: factsByMsg[j].m.receivedAt,
            messageId: fj.messageId,
            text: `${label(fj.kind)} changed from ${prior.text} to ${fj.text}${explicit ? ' (stated as an update)' : ' (not stated as an update; verify)'}`,
            explicitUpdate: explicit,
            citations: [
              { messageId: prior.messageId, receivedAt: prior.receivedAt, quote: prior.sentence },
              { messageId: fj.messageId, receivedAt: fj.receivedAt, quote: fj.sentence },
            ],
          });
        }
        break;
      }
    }
  }

  return entries.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '') || a.kind.localeCompare(b.kind) || a.messageId.localeCompare(b.messageId));
}
