/**
 * Evidence-grounding checks for AI-proposed drafts.
 *
 * Every specific claim in a draft (amount, calendar date, identifier, payment status, ...) is compared with
 * the source evidence (the incoming email, same-thread messages, retrieved history). A claim is:
 *   supported    - the same value appears in a cited source message,
 *   outdated     - supported only by a message that appears superseded by a later explicit update,
 *   contradicted - not supported, and a source states a different value about the same thing,
 *   disputed     - the value appears in a source, but other sources give a different value for the same thing
 *                  and nothing safely resolves it. A human must decide; it is never presented as established.,
 *   unsupported  - not supported by any source.
 *
 * What this does NOT do: judge whether a supported claim is true, understand paraphrase, or catch claims it does
 * not know how to extract. It is a deterministic safety net that makes unsupported specifics visible to a human
 * reviewer. It never approves a draft.
 */
import { findSupersessions, hasUpdateCue, tokenizeForBm25 } from '../context/related-context';
import { extractFacts, sharedTopicTerms, type ExtractedFact, type FactKind } from '../facts/fact-extractor';

export type EvidenceRole = 'incoming' | 'thread' | 'history';

export interface EvidenceSource {
  messageId: string;
  role: EvidenceRole;
  receivedAt: string | null;
  threadId?: string | null;
  from?: string;
  subject?: string;
  text: string;
  /** Attachment filenames present on that message, when known. */
  attachmentNames?: string[];
}

export interface Citation {
  messageId: string;
  receivedAt: string | null;
  quote: string;
}

export type ClaimStatus = 'supported' | 'outdated' | 'contradicted' | 'disputed' | 'unsupported';

export interface DraftClaim {
  kind: FactKind;
  text: string;
  value: string;
  status: ClaimStatus;
  citations: Citation[];
  note: string;
}

export interface EvidenceReport {
  claims: DraftClaim[];
  /** Claims that must block the draft until a human resolves them. */
  blocking: string[];
  /** Claims a reviewer should verify, but that do not block the draft. */
  advisories: string[];
  /** Disagreements between the provided messages themselves (independent of what the draft says). */
  conflicts: Contradiction[];
}

const BLOCKING_KINDS: ReadonlySet<FactKind> = new Set(['amount', 'date', 'time', 'identifier', 'payment_status']);

function citeOf(f: ExtractedFact): Citation {
  return { messageId: f.messageId, receivedAt: f.receivedAt, quote: f.sentence };
}

function describe(kind: FactKind, text: string): string {
  const label: Record<FactKind, string> = {
    amount: 'amount',
    date: 'date',
    weekday: 'weekday',
    time: 'time',
    identifier: 'reference number',
    payment_status: 'payment status',
    attachment: 'attachment',
    availability: 'availability',
    promise: 'commitment',
  };
  return `${label[kind]} "${text}"`;
}

export interface EvidenceContextMessage {
  id: string;
  threadId?: string | null;
  from?: string;
  subject: string;
  body: string;
  receivedAt?: string | null;
  role?: EvidenceRole;
  attachments?: ReadonlyArray<{ filename?: string }>;
}

/** Builds evidence sources from a normalised incoming email plus prior messages. */
export function buildEvidenceSources(
  incoming: { id: string; threadId?: string | null; from?: string; subject: string; body: string; receivedAt?: string | null },
  others: ReadonlyArray<EvidenceContextMessage> = [],
): EvidenceSource[] {
  return [
    {
      messageId: incoming.id,
      role: 'incoming',
      receivedAt: incoming.receivedAt ?? null,
      threadId: incoming.threadId ?? null,
      from: incoming.from,
      subject: incoming.subject,
      text: `${incoming.subject}\n${incoming.body}`,
    },
    ...others
      .filter((o) => o.id !== incoming.id)
      .map(
        (o): EvidenceSource => ({
          messageId: o.id,
          role: o.role ?? (incoming.threadId && o.threadId === incoming.threadId ? 'thread' : 'history'),
          receivedAt: o.receivedAt ?? null,
          threadId: o.threadId ?? null,
          from: o.from,
          subject: o.subject,
          text: `${o.subject}\n${o.body}`,
          attachmentNames: (o.attachments ?? []).map((a) => a.filename ?? '').filter(Boolean),
        }),
      ),
  ];
}

function supersededMap(sources: ReadonlyArray<EvidenceSource>): Map<string, string> {
  const links = findSupersessions(
    sources.map((s) => ({
      id: s.messageId,
      threadId: s.threadId ?? '',
      from: s.from ?? '',
      subject: s.subject ?? '',
      body: s.text,
      receivedAt: s.receivedAt,
    })),
  );
  return new Map(links.map((l) => [l.supersededId, l.supersededById]));
}

const ATTRIBUTABLE_KINDS: ReadonlySet<FactKind> = new Set(['amount', 'date', 'time']);

/**
 * Reference numbers named in one sentence ("INV-4001", "PO 7002"), as comparison keys.
 */
function referenceKeys(sentence: string): Set<string> {
  return new Set(
    extractFacts({ messageId: 'sentence', receivedAt: null, text: sentence })
      .filter((f) => f.kind === 'identifier')
      .map((f) => f.value),
  );
}

/**
 * A value can exist in the mailbox and still be about something else. When the draft ties a value to a reference
 * ("invoice INV-4001 totals 2,200") and EVERY supporting source sentence ties that same value to different
 * references only, the value is borrowed from another transaction. A supporting sentence that names no reference,
 * or that shares one with the draft, is not evidence of misattribution, so nothing is blocked in that case.
 */
function misattributedTo(draftFact: ExtractedFact, support: ReadonlyArray<ExtractedFact>): ExtractedFact[] {
  if (!ATTRIBUTABLE_KINDS.has(draftFact.kind) || support.length === 0) return [];
  const draftRefs = referenceKeys(draftFact.sentence);
  if (draftRefs.size === 0) return [];
  const elsewhere = support.filter((f) => {
    const refs = referenceKeys(f.sentence);
    return refs.size > 0 && ![...refs].some((r) => draftRefs.has(r));
  });
  return elsewhere.length === support.length ? elsewhere : [];
}

/** Compares every extractable claim in a draft with the evidence. Pure and deterministic. */
export function checkDraftEvidence(
  draft: { subject: string; body: string },
  sources: ReadonlyArray<EvidenceSource>,
): EvidenceReport {
  const draftFacts = extractFacts({ messageId: 'draft', receivedAt: null, text: `${draft.subject}\n${draft.body}` });
  const sourceFacts = sources.flatMap((s) =>
    extractFacts({ messageId: s.messageId, receivedAt: s.receivedAt, threadId: s.threadId, text: s.text }),
  );
  const superseded = supersededMap(sources);
  const conflicts = detectContradictions(sources);
  const roleOf = new Map(sources.map((s) => [s.messageId, s.role]));

  const claims: DraftClaim[] = [];
  const blocking: string[] = [];
  const advisories: string[] = [];
  const reported = new Set<string>();

  for (const fact of draftFacts) {
    const key = `${fact.kind}:${fact.value}`;
    if (reported.has(key)) continue;
    reported.add(key);
    const label = describe(fact.kind, fact.text);

    // Claim shapes that no mailbox content can prove (an attachment Hazel cannot add, a promise, availability).
    if (fact.kind === 'attachment' || fact.kind === 'availability' || fact.kind === 'promise') {
      const note =
        fact.kind === 'attachment'
          ? 'The draft says something is attached, but Hazel never attaches files. Attach it yourself or reword.'
          : fact.kind === 'availability'
            ? 'The draft states availability that cannot be verified from the mailbox.'
            : 'The draft makes a commitment that no source confirms.';
      claims.push({ kind: fact.kind, text: fact.text, value: fact.value, status: 'unsupported', citations: [], note });
      advisories.push(`Verify before sending: ${label} - ${note}`);
      continue;
    }

    // Conflicting evidence comes first: a value that other messages contradict is never shown as established fact.
    const involved = conflicts.filter((c) => c.kind === fact.kind && (c.current.value === fact.value || c.other.value === fact.value));
    if (involved.length > 0) {
      const unresolved = involved.filter((c) => c.resolution === 'unresolved');
      const resolvedAgainst = involved.filter((c) => c.resolution === 'explicit_update' && c.other.value === fact.value && c.current.value !== fact.value);
      if (unresolved.length > 0) {
        const c = unresolved[0];
        const note = `Sources disagree: "${c.current.text}" (${c.current.messageId}) versus "${c.other.text}" (${c.other.messageId}). Neither is assumed correct; confirm which applies before sending.`;
        claims.push({ kind: fact.kind, text: fact.text, value: fact.value, status: 'disputed', citations: [c.current, c.other].map(({ messageId, receivedAt, quote }) => ({ messageId, receivedAt, quote })), note });
        (BLOCKING_KINDS.has(fact.kind) ? blocking : advisories).push(`Conflicting evidence for ${label}: ${note}`);
        continue;
      }
      if (resolvedAgainst.length > 0) {
        const c = resolvedAgainst[0];
        const note = `The same sender later restated this as "${c.current.text}" (${c.current.messageId}) with an explicit update.`;
        claims.push({ kind: fact.kind, text: fact.text, value: fact.value, status: 'outdated', citations: [c.other].map(({ messageId, receivedAt, quote }) => ({ messageId, receivedAt, quote })), note });
        (BLOCKING_KINDS.has(fact.kind) ? blocking : advisories).push(`Possibly outdated ${label}: ${note}`);
        continue;
      }
    }

    // Identifiers: citing a different reference than the email being answered, for the same kind of reference.
    if (fact.kind === 'identifier') {
      const incoming = sources.find((src) => src.role === 'incoming');
      const incomingIds = incoming
        ? extractFacts({ messageId: incoming.messageId, receivedAt: incoming.receivedAt, text: incoming.text }).filter((f) => f.kind === 'identifier')
        : [];
      const sameLabel = incomingIds.filter((f) => identifierLabel(f.text) === identifierLabel(fact.text));
      if (sameLabel.length > 0 && !sameLabel.some((f) => f.value === fact.value)) {
        const note = `The email being answered refers to ${sameLabel.slice(0, 2).map((f) => `"${f.text}"`).join(' / ')}, but the draft cites a different reference. Check it is the right transaction.`;
        claims.push({ kind: fact.kind, text: fact.text, value: fact.value, status: 'disputed', citations: sameLabel.slice(0, 2).map(citeOf), note });
        blocking.push(`Conflicting evidence for ${label}: ${note}`);
        continue;
      }
    }

    if (fact.kind === 'payment_status') {
      // Only a message that is not the customer's own assertion can support a statement about what we received.
      const proof = sourceFacts.filter((f) => f.kind === 'payment_status' && f.value === fact.value && roleOf.get(f.messageId) !== 'incoming');
      // The opposite statement about the same transaction, from a message that is not the customer's own assertion.
      const opposing = proof.length > 0
        ? []
        : sourceFacts.filter(
            (f) => f.kind === 'payment_status' && f.value !== fact.value && roleOf.get(f.messageId) !== 'incoming' && sameSubject(fact, f),
          );
      if (opposing.length > 0) {
        const note = `An earlier message states the opposite about the same payment: "${opposing[0].sentence}" (${opposing[0].messageId}). Confirm the real payment state before sending.`;
        claims.push({ kind: fact.kind, text: fact.text, value: fact.value, status: 'contradicted', citations: opposing.slice(0, 2).map(citeOf), note });
        blocking.push(`Contradicted ${label}: ${note}`);
        continue;
      }
      const status: ClaimStatus = proof.length > 0 ? 'supported' : 'unsupported';
      claims.push({
        kind: fact.kind,
        text: fact.text,
        value: fact.value,
        status,
        citations: proof.slice(0, 2).map(citeOf),
        note: status === 'supported' ? 'Payment status is stated in earlier correspondence.' : 'No earlier correspondence confirms this payment status.',
      });
      if (status === 'unsupported') (fact.value === 'paid' ? blocking : advisories).push(`Unsupported ${label}: nothing in the mailbox confirms it.`);
      continue;
    }

    const same = sourceFacts.filter((f) => f.kind === fact.kind && f.value === fact.value);
    if (same.length > 0) {
      const current = same.filter((f) => !superseded.has(f.messageId));
      const borrowed = misattributedTo(fact, current);
      if (borrowed.length > 0) {
        const note = `This value appears in the mailbox, but only about a different reference (${borrowed.slice(0, 2).map((f) => `"${f.sentence}" (${f.messageId})`).join('; ')}), not the one this sentence names. Check it is the right transaction.`;
        claims.push({ kind: fact.kind, text: fact.text, value: fact.value, status: 'contradicted', citations: borrowed.slice(0, 3).map(citeOf), note });
        blocking.push(`Wrong reference for ${label}: ${note}`);
        continue;
      }
      if (current.length > 0) {
        claims.push({ kind: fact.kind, text: fact.text, value: fact.value, status: 'supported', citations: current.slice(0, 3).map(citeOf), note: 'Found in a cited source message.' });
      } else {
        const by = superseded.get(same[0].messageId)!;
        const note = `Only found in a message that appears superseded by ${by}.`;
        claims.push({ kind: fact.kind, text: fact.text, value: fact.value, status: 'outdated', citations: same.slice(0, 2).map(citeOf), note });
        const msg = `Possibly outdated ${label}: ${note}`;
        (BLOCKING_KINDS.has(fact.kind) ? blocking : advisories).push(msg);
      }
      continue;
    }

    // Not supported. Is there a conflicting value about the same thing?
    const rivals = sourceFacts.filter((f) => f.kind === fact.kind && f.value !== fact.value && sharedTopicTerms(fact, f) >= 2);
    if (rivals.length > 0) {
      const note = `Sources state ${rivals
        .slice(0, 2)
        .map((c) => `"${c.text}" (${c.messageId})`)
        .join(' and ')} about the same topic.`;
      claims.push({ kind: fact.kind, text: fact.text, value: fact.value, status: 'contradicted', citations: rivals.slice(0, 3).map(citeOf), note });
      (BLOCKING_KINDS.has(fact.kind) ? blocking : advisories).push(`Contradicted ${label}: ${note}`);
      continue;
    }

    const note = 'Not found in the incoming email or any cited message.';
    claims.push({ kind: fact.kind, text: fact.text, value: fact.value, status: 'unsupported', citations: [], note });
    (BLOCKING_KINDS.has(fact.kind) ? blocking : advisories).push(`Unsupported ${label}: ${note}`);
  }

  return { claims, blocking, advisories, conflicts };
}

export interface Contradiction {
  kind: FactKind;
  /** The later of the two statements (by timestamp; ties and unknown times keep the incoming message first). */
  current: Citation & { text: string; value: string };
  other: Citation & { text: string; value: string };
  /**
   * `explicit_update`: the same sender, in a later message that carries an explicit update cue, restates the value.
   * `unresolved`: anything else, including a later message from a DIFFERENT sender. A human must decide.
   */
  resolution: 'explicit_update' | 'unresolved';
  /** Message id to prefer when `resolution` is `explicit_update`; null otherwise. */
  preferredMessageId: string | null;
}

const CONFLICT_KINDS: ReadonlySet<FactKind> = new Set(['amount', 'date', 'payment_status']);
const MAX_FACTS_PER_SOURCE_FOR_CONFLICTS = 40;

function senderAddress(from: string | undefined): string | null {
  if (!from) return null;
  const m = /<([^>]+)>/.exec(from);
  const addr = (m ? m[1] : from).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+$/.test(addr) ? addr : null;
}

function identifierKeys(sentence: string): Set<string> {
  return new Set(
    extractFacts({ messageId: 'sentence', receivedAt: null, text: sentence })
      .filter((f) => f.kind === 'identifier')
      .map((f) => f.value),
  );
}

/**
 * Do two statements concern the same thing? If both name reference numbers, those must overlap (INV-3301 and
 * INV-3302 are different transactions, so their amounts do not conflict). Otherwise they need shared subject words.
 */
function sameSubject(a: ExtractedFact, b: ExtractedFact): boolean {
  const ia = identifierKeys(a.sentence);
  const ib = identifierKeys(b.sentence);
  if (ia.size > 0 && ib.size > 0) return [...ia].some((k) => ib.has(k));
  return sharedTopicTerms(a, b) >= 2;
}

/**
 * Finds disagreements between ANY two provided messages about amounts, dates and payment status.
 *
 * Nothing here assumes the newest, most frequent or most plausible statement is true. A later statement is
 * preferred only when the SAME sender address restates it with an explicit update cue ("update:", "moved to",
 * "new price"...). A later message from another sender, however confident, leaves the conflict unresolved.
 */
export function detectContradictions(sources: ReadonlyArray<EvidenceSource>): Contradiction[] {
  const byMessage = new Map<string, { source: EvidenceSource; facts: ExtractedFact[] }>();
  for (const src of sources) {
    const facts = extractFacts({ messageId: src.messageId, receivedAt: src.receivedAt, threadId: src.threadId, text: src.text })
      .filter((f) => CONFLICT_KINDS.has(f.kind))
      .slice(0, MAX_FACTS_PER_SOURCE_FOR_CONFLICTS);
    byMessage.set(src.messageId, { source: src, facts });
  }
  const ids = [...byMessage.keys()];
  const out: Contradiction[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const A = byMessage.get(ids[i])!;
      const B = byMessage.get(ids[j])!;
      for (const a of A.facts) {
        for (const b of B.facts) {
          if (a.kind !== b.kind || a.value === b.value || !sameSubject(a, b)) continue;
          const ta = A.source.receivedAt ? Date.parse(A.source.receivedAt) : NaN;
          const tb = B.source.receivedAt ? Date.parse(B.source.receivedAt) : NaN;
          const timed = !Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb;
          const [later, earlier, laterSrc, earlierSrc] = timed && tb > ta ? [b, a, B.source, A.source] : [a, b, A.source, B.source];
          const sameSender = senderAddress(laterSrc.from) !== null && senderAddress(laterSrc.from) === senderAddress(earlierSrc.from);
          const explicit = timed && sameSender && hasUpdateCue(laterSrc.text);
          const key = [a.kind, ...[a.messageId + a.value, b.messageId + b.value].sort()].join('|');
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({
            kind: a.kind,
            current: { ...citeOf(later), text: later.text, value: later.value },
            other: { ...citeOf(earlier), text: earlier.text, value: earlier.value },
            resolution: explicit ? 'explicit_update' : 'unresolved',
            preferredMessageId: explicit ? later.messageId : null,
          });
        }
      }
    }
  }
  return out;
}

/** The reference label of an identifier ("INV", "PO", "invoice"...), used to compare like with like. */
function identifierLabel(text: string): string {
  return (/^[A-Za-z]+/.exec(text.trim())?.[0] ?? '').toLowerCase();
}

interface Need {
  name: string;
  ask: RegExp;
  answered: (history: ReadonlyArray<EvidenceSource>, facts: ReadonlyArray<ExtractedFact>, askTerms: ReadonlySet<string>) => boolean;
  message: string;
}

const NEEDS: Need[] = [
  {
    name: 'price',
    ask: /\b(how\s+much|price|pricing|cost|quote|rate|fee)\b/i,
    answered: (_h, facts, askTerms) => facts.some((f) => f.kind === 'amount' && !f.value.endsWith('%') && f.topicTerms.some((t) => askTerms.has(t))),
    message: 'The sender asks about a price, but no verified price on this topic was found in the mailbox.',
  },
  {
    name: 'delivery date',
    ask: /\b(when|what\s+date|eta|delivery\s+date|expected\s+date)\b[^.?!\n]{0,60}\b(deliver\w*|ship\w*|arriv\w*|dispatch\w*|ready)\b/i,
    answered: (_h, facts, askTerms) => facts.some((f) => f.kind === 'date' && f.topicTerms.some((t) => askTerms.has(t))),
    message: 'The sender asks for a delivery or ready date, but no confirmed date was found in the mailbox.',
  },
  {
    name: 'attachment',
    ask: /\b(send|resend|share|forward|attach)\b[^.?!\n]{0,40}\b(file|document|attachment|copy|report|contract|invoice|pdf)\b/i,
    answered: (h) => h.some((s) => (s.attachmentNames ?? []).length > 0),
    message: 'The sender asks for a document, but no matching attachment was found in earlier messages.',
  },
  {
    name: 'appointment',
    ask: /\b(confirm|book|schedule|reschedule)\b[^.?!\n]{0,40}\b(appointment|meeting|call|demo|slot)\b/i,
    answered: () => false,
    message: 'The sender asks to confirm or book a time. Hazel has no calendar access, so availability must be confirmed by a human.',
  },
  {
    name: 'payment status',
    ask: /\b(did\s+you\s+receive|have\s+you\s+received|payment\s+status|has\s+(?:it|the\s+invoice)\s+been\s+paid)\b/i,
    answered: (_h, facts) => facts.some((f) => f.kind === 'payment_status'),
    message: 'The sender asks about payment status, but no earlier message confirms a payment.',
  },
];

/** Questions in the incoming email that the mailbox cannot answer. Returns plain-language items. */
export function detectMissingInformation(sources: ReadonlyArray<EvidenceSource>): string[] {
  const incoming = sources.find((s) => s.role === 'incoming');
  if (!incoming) return [];
  const history = sources.filter((s) => s.role !== 'incoming');
  const historyFacts = history.flatMap((s) => extractFacts({ messageId: s.messageId, receivedAt: s.receivedAt, threadId: s.threadId, text: s.text }));
  const askTerms = new Set(tokenizeForBm25(incoming.text));
  const out: string[] = [];
  for (const need of NEEDS) {
    if (!need.ask.test(incoming.text)) continue;
    if (need.answered(history, historyFacts, askTerms)) continue;
    out.push(need.message);
  }
  return out;
}
