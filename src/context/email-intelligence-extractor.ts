/**
 * Grounded, deterministic email intelligence signal extraction.
 *
 * Security & honesty invariants:
 *  - Extracts ONLY text evidence actually present in the normalized email & thread.
 *  - Never invents deadlines, commitments, questions, or missed-email claims.
 *  - Treats all email text as untrusted input and redacts sensitive substrings.
 *  - Works alongside (never replacing) AI analysis and deterministic policy gates.
 */
import type { EmailIntelligenceOutcome } from '../ai/types';
import type { NormalizedGmailMessage } from '../gmail/types';
import { redactSensitiveText } from '../persistence/redact';
import { scanForInjection } from '../policy/injection';

export type FollowUpCategory =
  | 'reply_needed'
  | 'unanswered_question'
  | 'deadline'
  | 'escalation'
  | 'billing_review'
  | 'follow_up_later';

export interface ExtractedEmailSignals {
  /** Direct questions actually present in the email body (ending in `?`), redacted & bounded. */
  questionsAsked: string[];
  /** Grounded date, time, or deadline phrases literally present in subject/body. */
  deadlines: string[];
  /** Explicit action/commitment phrases detected in source text (never invented). */
  commitments: string[];
  /** Concise factual summary of a multi-message thread (null for single-message emails). */
  threadSummary: string | null;
  /** Whether deterministic + AI evidence indicates this conversation needs follow-up. */
  needsFollowUp: boolean;
  /** Human-readable explanation grounded in observed signals (null if no follow-up needed). */
  followUpReason: string | null;
  /** Structured classification of why follow-up is recommended. */
  followUpCategory: FollowUpCategory | null;
}

const DEADLINE_PATTERNS: RegExp[] = [
  /\b(before|by|due|until)\s+(next\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today|end of (?:the )?(?:day|week|month)|eod|eow)(?:\s+at\s+\d{1,2}(?::\d{2})?\s?(?:am|pm))?/gi,
  /\b(next\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow)\s+at\s+\d{1,2}(?::\d{2})?\s?(?:am|pm)\b/gi,
  /\b(?:by|before|due|on)\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*\d{4})?\b/gi,
  /\b(?:by|before|due|on)\s+\d{4}-\d{2}-\d{2}\b/gi,
  /\b(past due|overdue|final notice|immediately|asap|urgent(?:ly)?\s+today)\b/gi,
];

const COMMITMENT_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'Requests refund or resolution', re: /\b(want a refund|request(?:ing)? a refund|immediate refund|damaged|broken)\b/i },
  { label: 'Requests pricing or commercial details', re: /\b(how much|pricing|cost per month|quote|plan cost|phone support)\b/i },
  { label: 'Requests meeting or call scheduling', re: /\b(available for a|schedule a|demo call|30[\s-]?minute|calendar|walk through)\b/i },
  { label: 'Requests deliverable or status update', re: /\b(share the final|deliverable notes|status update|follow[- ]?up on|sign[- ]?off)\b/i },
  { label: 'Requires billing or invoice verification', re: /\b(invoice\s*#?\d+|billing statement|payment due|past due|overdue)\b/i },
  { label: 'Requests confirmation or onboarding details', re: /\b(onboarding timeline|can you confirm|please confirm|let me know)\b/i },
];

const AUTOMATED_SENDER_RE = /^(no-?reply|donotreply|do-not-reply|noreply|mailer-daemon|notifications?|deals)@/i;

function extractEmailAddressSimple(raw: string): string {
  const m = /<([^<>]+)>/.exec(raw);
  return (m ? m[1] : raw).trim().toLowerCase();
}

function extractSenderDisplayName(raw: string): string {
  const m = /^"?([^"<]+?)"?\s*</.exec(raw.trim());
  if (m && m[1].trim()) return m[1].trim();
  return extractEmailAddressSimple(raw) || 'Sender';
}

/**
 * Extracts literal questions ending with `?` from the email body.
 * Splits conservatively on newlines and sentence boundaries so multi-question
 * numbered lists (e.g. `1) ...? 2) ...?`) are captured cleanly.
 */
export function extractQuestionsFromText(body: string, maxQuestions = 5): string[] {
  const cleaned = body.replace(/\r\n/g, '\n').trim();
  if (!cleaned || !cleaned.includes('?')) return [];

  const questions: string[] = [];
  const seen = new Set<string>();

  // Split conservatively on line breaks and sentence boundaries without breaking hyphenated words (e.g. "sign-off").
  const normalized = cleaned.replace(/(^|\n)\s*(?:\d+[.)]\s+|[-*•]\s+)/g, '$1');
  const segments = normalized.split(/(?<=[.!?])\s+|\n+/);
  for (const rawSeg of segments) {
    const trimmed = rawSeg.replace(/^\s*(?:\d+[.)]\s+|[-*•]\s+)/, '').replace(/\s+/g, ' ').trim();
    if (!trimmed.endsWith('?') || trimmed.length < 6) continue;
    const candidate = redactSensitiveText(trimmed, 200);
    const key = candidate.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      questions.push(candidate);
      if (questions.length >= maxQuestions) break;
    }
  }
  return questions;
}

/** Extracts grounded deadline / scheduling phrases actually present in subject or body. */
export function extractDeadlinesFromText(subject: string, body: string, maxDeadlines = 4): string[] {
  const combined = `${subject}\n${body}`;
  const results: string[] = [];
  const seen = new Set<string>();

  for (const pattern of DEADLINE_PATTERNS) {
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(combined)) !== null) {
      const phrase = redactSensitiveText(m[0].replace(/\s+/g, ' ').trim(), 100);
      if (!phrase) continue;
      const key = phrase.toLowerCase();
      // Skip duplicate or substring matches (e.g. "Friday at 5:00 PM" when "before Friday at 5:00 PM" is captured)
      let subsumed = seen.has(key);
      if (!subsumed) {
        for (const existing of seen) {
          if (existing.includes(key)) {
            subsumed = true;
            break;
          }
        }
      }
      if (!subsumed) {
        seen.add(key);
        results.push(phrase);
        if (results.length >= maxDeadlines) return results;
      }
    }
  }
  return results;
}

/** Extracts grounded action/commitment indicators literally supported by the text. */
export function extractCommitmentsFromText(subject: string, body: string): string[] {
  const combined = `${subject}\n${body}`;
  const out: string[] = [];
  for (const item of COMMITMENT_PATTERNS) {
    if (item.re.test(combined)) {
      out.push(item.label);
    }
  }
  return out.slice(0, 5);
}

/** Produces a concise, factual summary of a multi-message conversation thread. */
export function buildFactualThreadSummary(
  message: Pick<NormalizedGmailMessage, 'id' | 'from' | 'subject' | 'body'>,
  threadMessages: ReadonlyArray<Pick<NormalizedGmailMessage, 'id' | 'from' | 'subject' | 'body'>>,
): string | null {
  if (threadMessages.length <= 1) return null;
  const participants = Array.from(new Set(threadMessages.map((m) => extractSenderDisplayName(m.from))));
  const latest = threadMessages[threadMessages.length - 1] ?? message;
  const latestQuestions = extractQuestionsFromText(latest.body, 2);
  const latestDeadlines = extractDeadlinesFromText(latest.subject, latest.body, 2);

  const parts: string[] = [
    `${threadMessages.length}-message thread (${participants.slice(0, 3).join(', ')})`,
  ];
  if (latestQuestions.length > 0) {
    parts.push(`latest message asks ${latestQuestions.length === 1 ? 'a question' : `${latestQuestions.length} questions`}`);
  }
  if (latestDeadlines.length > 0) {
    parts.push(`mentions "${latestDeadlines[0]}"`);
  }
  return `${parts.join(' — ')}.`;
}

/**
 * Extracts complete grounded signals & follow-up eligibility for one email.
 * Prompt-injection flagged messages, promotional marketing, and automated notifications
 * are never promoted as normal reply follow-ups.
 */
export function extractEmailSignals(
  message: Pick<NormalizedGmailMessage, 'id' | 'from' | 'subject' | 'body' | 'labels'>,
  threadMessages: ReadonlyArray<Pick<NormalizedGmailMessage, 'id' | 'from' | 'subject' | 'body'>> = [],
  intelligence?: EmailIntelligenceOutcome | null,
): ExtractedEmailSignals {
  const scan = scanForInjection(message.subject, message.body, message.from);
  const isSecurityBlocked = scan.suspicious || intelligence?.status === 'rejected_security';

  if (isSecurityBlocked) {
    return {
      questionsAsked: [],
      deadlines: [],
      commitments: [],
      threadSummary: null,
      needsFollowUp: false,
      followUpReason: null,
      followUpCategory: null,
    };
  }

  const questionsAsked = extractQuestionsFromText(message.body);
  const deadlines = extractDeadlinesFromText(message.subject, message.body);
  const commitments = extractCommitmentsFromText(message.subject, message.body);
  const threadSummary = buildFactualThreadSummary(message, threadMessages);

  const senderAddr = extractEmailAddressSimple(message.from);
  const isAutomatedOrPromo =
    AUTOMATED_SENDER_RE.test(senderAddr) ||
    message.labels.includes('CATEGORY_PROMOTIONS') ||
    message.labels.includes('CATEGORY_UPDATES');

  const aiResult =
    intelligence && (intelligence.status === 'ok' || intelligence.status === 'needs_review')
      ? intelligence.result
      : null;

  if (
    aiResult &&
    (aiResult.category === 'marketing' ||
      aiResult.category === 'notifications' ||
      aiResult.suggestedNextAction === 'no_response_required')
  ) {
    return {
      questionsAsked,
      deadlines,
      commitments,
      threadSummary,
      needsFollowUp: false,
      followUpReason: null,
      followUpCategory: null,
    };
  }

  if (isAutomatedOrPromo && !aiResult) {
    return {
      questionsAsked,
      deadlines,
      commitments,
      threadSummary,
      needsFollowUp: false,
      followUpReason: null,
      followUpCategory: null,
    };
  }

  let needsFollowUp = false;
  let followUpReason: string | null = null;
  let followUpCategory: FollowUpCategory | null = null;

  if (aiResult?.suggestedNextAction === 'escalate_human') {
    needsFollowUp = true;
    followUpCategory = 'escalation';
    followUpReason = deadlines.length > 0
      ? `Urgent issue requiring personal attention (${deadlines[0]}).`
      : 'Urgent customer or support issue requiring personal follow-up.';
  } else if (aiResult?.intent === 'payment_invoice' || aiResult?.category === 'finance') {
    needsFollowUp = true;
    followUpCategory = 'billing_review';
    followUpReason = deadlines.length > 0
      ? `Billing or invoice notice requires verification (${deadlines[0]}).`
      : 'Billing or invoice notice requires verification in your billing portal.';
  } else if (aiResult?.suggestedNextAction === 'reply_needed') {
    needsFollowUp = true;
    if (deadlines.length > 0) {
      followUpCategory = 'deadline';
      followUpReason = `Reply requested with timing signal: "${deadlines[0]}".`;
    } else if (questionsAsked.length > 0) {
      followUpCategory = 'unanswered_question';
      followUpReason =
        questionsAsked.length === 1
          ? `Unanswered question: "${questionsAsked[0]}"`
          : `${questionsAsked.length} unanswered questions awaiting a response.`;
    } else {
      followUpCategory = 'reply_needed';
      followUpReason = aiResult.priorityReason || 'Awaiting your reply.';
    }
  } else if (aiResult?.suggestedNextAction === 'follow_up_later') {
    needsFollowUp = true;
    followUpCategory = deadlines.length > 0 ? 'deadline' : 'follow_up_later';
    followUpReason = deadlines.length > 0
      ? `Follow-up needed (${deadlines[0]}).`
      : 'Conversation marked for follow-up.';
  } else if (questionsAsked.length > 0 && !isAutomatedOrPromo) {
    needsFollowUp = true;
    followUpCategory = deadlines.length > 0 ? 'deadline' : 'unanswered_question';
    followUpReason =
      questionsAsked.length === 1
        ? `Open question detected: "${questionsAsked[0]}"`
        : `${questionsAsked.length} open questions detected in this message.`;
  } else if (deadlines.length > 0 && !isAutomatedOrPromo) {
    needsFollowUp = true;
    followUpCategory = 'deadline';
    followUpReason = `Time-sensitive phrase detected: "${deadlines[0]}".`;
  }

  return {
    questionsAsked,
    deadlines,
    commitments,
    threadSummary,
    needsFollowUp,
    followUpReason,
    followUpCategory,
  };
}
