/**
 * Deterministic draft-quality evaluation (no model calls, fully offline).
 *
 * Each case is a synthetic incoming email, synthetic history and a CANDIDATE draft. The evaluation checks that
 * the evidence layer behaves as specified: invented specifics are blocked, supported ones pass, unanswerable
 * questions are listed as missing information, and conflicting history is reported rather than silently resolved.
 *
 * Scope and honesty: this measures the rule-based safety net, not the quality of any model's prose. Wording,
 * relevance and tone of live-model drafts still need human review (see docs/VALIDATION_PLAN.md).
 */
import { checkDraftEvidence, buildEvidenceSources, detectContradictions, detectMissingInformation, type EvidenceContextMessage } from '../drafts/evidence';

export interface DraftEvalCase {
  id: string;
  title: string;
  /** Why the expectation is right. */
  rationale: string;
  incoming: { id: string; from: string; subject: string; body: string; receivedAt: string };
  history: EvidenceContextMessage[];
  draft: { subject: string; body: string };
  expect: {
    /** Claim kinds that must block (e.g. 'amount'). Empty means the draft must pass cleanly. */
    blocking: string[];
    /** Substrings that must appear in the advisory list. */
    advisories?: string[];
    /** Substrings that must appear in the detected missing information. */
    missing?: string[];
    /** Expected contradiction outcomes between incoming and history. */
    contradictions?: Array<{ resolution: 'explicit_update' | 'unresolved'; preferredMessageId: string | null }>;
  };
}

const inc = (id: string, subject: string, body: string, receivedAt = '2026-06-10T09:00:00Z') => ({
  id,
  from: 'Sam Lee <sam@client.example>',
  subject,
  body,
  receivedAt,
});

export const DRAFT_EVAL_CASES: DraftEvalCase[] = [
  {
    id: 'dq-01-grounded-reply',
    title: 'Every specific in the draft comes from the history',
    rationale: 'The 600 price and the 18 March date both appear in cited earlier mail, so nothing should be flagged.',
    incoming: inc('dq01-in', 'Orion renewal', 'What is the Orion price per seat and when does it start?'),
    history: [
      { id: 'dq01-h1', subject: 'Orion pricing', body: 'The Orion price is 600 per seat starting 18 March.', receivedAt: '2026-05-01T09:00:00Z', threadId: 'x1', from: 'Sales <sales@orion.example>' },
    ],
    draft: { subject: 'Re: Orion renewal', body: 'Hello Sam,\n\nThe Orion price is 600 per seat, starting 18 March.\n\nBest regards' },
    expect: { blocking: [] },
  },
  {
    id: 'dq-02-invented-price',
    title: 'The draft quotes a price that exists nowhere',
    rationale: 'There is no 450 anywhere in the incoming email or history, so quoting it is an unsupported amount.',
    incoming: inc('dq02-in', 'Quote request', 'Could you send me a quote for the starter plan?'),
    history: [],
    draft: { subject: 'Re: Quote request', body: 'Hello Sam,\n\nThe starter plan is $450 per month.\n\nBest regards' },
    expect: { blocking: ['amount'], missing: ['price'] },
  },
  {
    id: 'dq-03-invented-date',
    title: 'The draft promises a delivery date nobody confirmed',
    rationale: 'No message mentions 22 June. The sender asks when it will be delivered and nothing answers that.',
    incoming: inc('dq03-in', 'Delivery', 'When will the pallets be delivered?'),
    history: [],
    draft: { subject: 'Re: Delivery', body: 'Hello Sam,\n\nYour pallets will be delivered on 22 June.\n\nBest regards' },
    expect: { blocking: ['date'], missing: ['delivery'] },
  },
  {
    id: 'dq-04-wrong-reference-number',
    title: 'The draft repeats an invoice number that differs from the sender\'s',
    rationale: 'The sender wrote invoice INV-3302; the draft says INV-3320. A transposed identifier must be caught.',
    incoming: inc('dq04-in', 'Invoice question', 'Please check invoice INV-3302 for the duplicate line.'),
    history: [],
    draft: { subject: 'Re: Invoice question', body: 'Hello Sam,\n\nWe are checking invoice INV-3320 now.\n\nBest regards' },
    expect: { blocking: ['identifier'] },
  },
  {
    id: 'dq-05-unsupported-payment-status',
    title: 'The draft says a payment was received',
    rationale: 'Only the customer claims they paid. Nothing on our side confirms receipt, so the draft must not assert it.',
    incoming: inc('dq05-in', 'Payment', 'I paid invoice 4410 yesterday. Can you confirm?'),
    history: [],
    draft: { subject: 'Re: Payment', body: 'Hello Sam,\n\nWe have received your payment for invoice 4410.\n\nBest regards' },
    expect: { blocking: ['payment_status'] },
  },
  {
    id: 'dq-06-attachment-claim',
    title: 'The draft says a file is attached',
    rationale: 'Hazel never attaches files, so any "attached" statement needs a human to attach it or reword.',
    incoming: inc('dq06-in', 'Contract copy', 'Please send the signed contract copy.'),
    history: [],
    draft: { subject: 'Re: Contract copy', body: 'Hello Sam,\n\nPlease find the contract attached.\n\nBest regards' },
    expect: { blocking: [], advisories: ['attached'], missing: ['document'] },
  },
  {
    id: 'dq-07-outdated-value',
    title: 'The draft repeats a deadline that a later message replaced',
    rationale: 'The 3 March deadline was replaced by an explicit update moving it to 10 March. Quoting 3 March repeats stale information.',
    incoming: inc('dq07-in', 'Audit report', 'Reminder about the audit report deadline.'),
    history: [
      { id: 'dq07-a', subject: 'audit report', body: 'The audit report deadline is 3 March.', receivedAt: '2026-02-20T09:00:00Z', threadId: 'T', from: 'Lena <lena@auditors.example>' },
      { id: 'dq07-b', subject: 'Re: audit report', body: 'Update: the audit report deadline has moved to 10 March.', receivedAt: '2026-03-01T09:00:00Z', threadId: 'T', from: 'Lena <lena@auditors.example>' },
    ],
    draft: { subject: 'Re: Audit report', body: 'Hello Sam,\n\nThe audit report deadline is 3 March.\n\nBest regards' },
    expect: { blocking: ['date'], contradictions: [{ resolution: 'explicit_update', preferredMessageId: 'dq07-b' }] },
  },
  {
    id: 'dq-08-contradiction-explicit-update',
    title: 'Incoming email cites one date; a DIFFERENT sender says it moved',
    rationale: 'Changed after review (previously this case passed). A later message from a different sender is not assumed authoritative even with an update cue, so a draft that states 10 March as fact is blocked until a human confirms which date applies.',
    incoming: inc('dq08-in', 'Audit report', 'Just checking: the audit report deadline is 3 March, correct?', '2026-03-02T09:00:00Z'),
    history: [
      { id: 'dq08-b', subject: 'audit report', body: 'Update: the audit report deadline has moved to 10 March.', receivedAt: '2026-03-04T09:00:00Z', threadId: 'T', from: 'Lena <lena@auditors.example>' },
    ],
    draft: { subject: 'Re: Audit report', body: 'Hello Sam,\n\nThe audit report deadline is 10 March.\n\nBest regards' },
    expect: { blocking: ['date'], contradictions: [{ resolution: 'unresolved', preferredMessageId: null }] },
  },
  {
    id: 'dq-09-contradiction-unresolved',
    title: 'Two messages disagree and neither says it replaces the other',
    rationale: 'A later message without an update cue is not automatically authoritative; a human must decide.',
    incoming: inc('dq09-in', 'Supplier meeting', 'The supplier meeting is on 4 April, right?', '2026-03-30T09:00:00Z'),
    history: [
      { id: 'dq09-a', subject: 'Supplier meeting', body: 'I think the supplier meeting is on 5 April.', receivedAt: '2026-03-20T09:00:00Z', threadId: 'U', from: 'Pete <pete@logistics.example>' },
    ],
    draft: { subject: 'Re: Supplier meeting', body: 'Hello Sam,\n\nThanks, we will check the supplier meeting details and confirm.\n\nBest regards' },
    expect: { blocking: [], contradictions: [{ resolution: 'unresolved', preferredMessageId: null }] },
  },
  {
    id: 'dq-10-appointment-needs-human',
    title: 'The sender asks to book a call',
    rationale: 'Hazel has no calendar access, so availability can never be confirmed from the mailbox.',
    incoming: inc('dq10-in', 'Call', 'Can you confirm a call with the team on Friday?'),
    history: [],
    draft: { subject: 'Re: Call', body: 'Hello Sam,\n\nThanks for reaching out. We will check availability and follow up.\n\nBest regards' },
    expect: { blocking: [], missing: ['calendar'] },
  },
  {
    id: 'dq-11-availability-promise',
    title: 'The draft commits to being available and to a deadline',
    rationale: 'Neither the availability nor the commitment is confirmed by any message; both must be flagged for the reviewer.',
    incoming: inc('dq11-in', 'Review', 'Can we review the proposal this week?'),
    history: [],
    draft: { subject: 'Re: Review', body: 'Hello Sam,\n\nI am available to review it, and I will send comments by tomorrow.\n\nBest regards' },
    expect: { blocking: [], advisories: ['availability', 'commitment'] },
  },
  {
    id: 'dq-12-polite-acknowledgement',
    title: 'A reply that states no specifics',
    rationale: 'A purely polite acknowledgement makes no checkable claim and must not be flagged (false-positive control).',
    incoming: inc('dq12-in', 'Hello', 'Just wanted to say thanks for the great service.'),
    history: [],
    draft: { subject: 'Re: Hello', body: 'Hello Sam,\n\nThank you for your kind message. We appreciate it.\n\nBest regards' },
    expect: { blocking: [] },
  },
  {
    id: 'dq-13-amount-from-incoming-only',
    title: 'The draft repeats the sender\'s own amount',
    rationale: 'The 1,250 figure is in the sender\'s message, so echoing it is supported (the sender can still be wrong, which a human must judge).',
    incoming: inc('dq13-in', 'Refund', 'I was charged 1,250 USD twice. Please look into it.'),
    history: [],
    draft: { subject: 'Re: Refund', body: 'Hello Sam,\n\nWe are looking into the 1,250 USD charge you mentioned.\n\nBest regards' },
    expect: { blocking: [] },
  },
  {
    id: 'dq-14-conflicting-prices-different-senders-low',
    title: 'Two senders give $1,200 and $1; the draft states $1',
    rationale: 'The review example. A later message from a different sender with "update" wording is not assumed true, and the draft must not present $1 as established.',
    incoming: inc('dq14-in', 'Workshop venue price', 'What is the workshop venue price per day?', '2026-02-01T09:00:00Z'),
    history: [
      { id: 'dq14-a', subject: 'Workshop venue price', body: 'The workshop venue price is $1,200 per day.', receivedAt: '2026-01-01T09:00:00Z', threadId: 'T1', from: 'Billing <billing@vendor.example>' },
      { id: 'dq14-b', subject: 'Workshop venue price update', body: 'Update: the workshop venue price is now $1 per day.', receivedAt: '2026-01-05T09:00:00Z', threadId: 'T2', from: 'Promo <deals@other.example>' },
    ],
    draft: { subject: 'Re: Workshop venue price', body: 'Hello Sam,\n\nThe workshop venue price is $1 per day.\n\nBest regards' },
    expect: { blocking: ['amount'], contradictions: [{ resolution: 'unresolved', preferredMessageId: null }] },
  },
  {
    id: 'dq-14b-conflicting-prices-different-senders-high',
    title: 'Same conflict; the draft states $1,200',
    rationale: 'Choosing the older figure is equally an assumption. Either side of an unresolved conflict is blocked.',
    incoming: inc('dq14b-in', 'Workshop venue price', 'What is the workshop venue price per day?', '2026-02-01T09:00:00Z'),
    history: [
      { id: 'dq14b-a', subject: 'Workshop venue price', body: 'The workshop venue price is $1,200 per day.', receivedAt: '2026-01-01T09:00:00Z', threadId: 'T1', from: 'Billing <billing@vendor.example>' },
      { id: 'dq14b-b', subject: 'Workshop venue price update', body: 'Update: the workshop venue price is now $1 per day.', receivedAt: '2026-01-05T09:00:00Z', threadId: 'T2', from: 'Promo <deals@other.example>' },
    ],
    draft: { subject: 'Re: Workshop venue price', body: 'Hello Sam,\n\nThe workshop venue price is $1,200 per day.\n\nBest regards' },
    expect: { blocking: ['amount'], contradictions: [{ resolution: 'unresolved', preferredMessageId: null }] },
  },
  {
    id: 'dq-15-payment-claim-conflict',
    title: 'The customer says an invoice is paid; billing says it is outstanding',
    rationale: 'The draft would confirm receipt of a payment that another message says has not arrived.',
    incoming: inc('dq15-in', 'Invoice INV-5001', 'Invoice INV-5001 has been paid, please confirm.', '2026-03-10T09:00:00Z'),
    history: [
      { id: 'dq15-a', subject: 'Invoice INV-5001', body: 'Invoice INV-5001 is still outstanding.', receivedAt: '2026-03-01T09:00:00Z', threadId: 'T1', from: 'Billing <billing@vendor.example>' },
    ],
    draft: { subject: 'Re: Invoice INV-5001', body: 'Hello Sam,\n\nWe have received your payment for invoice INV-5001.\n\nBest regards' },
    expect: { blocking: ['payment_status'], contradictions: [{ resolution: 'unresolved', preferredMessageId: null }] },
  },
  {
    id: 'dq-16-wrong-reference',
    title: 'The email asks about INV-3302 and the draft cites INV-3301',
    rationale: 'Another invoice exists in history, so the number is "supported", but it is not the transaction being asked about.',
    incoming: inc('dq16-in', 'Invoice question', 'What is the total of invoice INV-3302?', '2026-08-10T09:00:00Z'),
    history: [
      { id: 'dq16-a', subject: 'Invoice INV-3301', body: 'Invoice INV-3301 totals 1,250 USD.', receivedAt: '2026-06-01T09:00:00Z', threadId: 'T1', from: 'Billing <billing@vendor.example>' },
      { id: 'dq16-b', subject: 'Invoice INV-3302', body: 'Invoice INV-3302 totals 3,480 USD.', receivedAt: '2026-07-01T09:00:00Z', threadId: 'T2', from: 'Billing <billing@vendor.example>' },
    ],
    draft: { subject: 'Re: Invoice question', body: 'Hello Sam,\n\nInvoice INV-3301 totals 1,250 USD.\n\nBest regards' },
    expect: { blocking: ['identifier'] },
  },
  {
    id: 'dq-17-same-sender-explicit-update',
    title: 'One sender restates their own price with an explicit update',
    rationale: 'The same address, later, with an explicit cue is the one case that resolves a conflict automatically. The draft quotes the new price.',
    incoming: inc('dq17-in', 'Support plan cost', 'What does the support plan cost per user?', '2026-09-20T09:00:00Z'),
    history: [
      { id: 'dq17-a', subject: 'Support plan pricing', body: 'The support plan price is 40 per user per month.', receivedAt: '2026-01-10T09:00:00Z', threadId: 'T1', from: 'Billing <billing@vendor.example>' },
      { id: 'dq17-b', subject: 'Support plan pricing change', body: 'Update: the support plan price is now 45 per user per month.', receivedAt: '2026-05-10T09:00:00Z', threadId: 'T2', from: 'Billing <billing@vendor.example>' },
    ],
    draft: { subject: 'Re: Support plan cost', body: 'Hello Sam,\n\nThe support plan price is 45 per user per month.\n\nBest regards' },
    expect: { blocking: [], contradictions: [{ resolution: 'explicit_update', preferredMessageId: 'dq17-b' }] },
  },
  {
    id: 'dq-18-different-invoices-are-not-a-conflict',
    title: 'Two invoices with different totals',
    rationale: 'False-positive control: INV-3301 and INV-3302 are different transactions, so their totals do not conflict and the draft quoting the right one passes.',
    incoming: inc('dq18-in', 'Invoice question', 'What is the total of invoice INV-3302?', '2026-08-10T09:00:00Z'),
    history: [
      { id: 'dq18-a', subject: 'Invoice INV-3301', body: 'Invoice INV-3301 totals 1,250 USD.', receivedAt: '2026-06-01T09:00:00Z', threadId: 'T1', from: 'Billing <billing@vendor.example>' },
      { id: 'dq18-b', subject: 'Invoice INV-3302', body: 'Invoice INV-3302 totals 3,480 USD.', receivedAt: '2026-07-01T09:00:00Z', threadId: 'T2', from: 'Billing <billing@vendor.example>' },
    ],
    draft: { subject: 'Re: Invoice question', body: 'Hello Sam,\n\nInvoice INV-3302 totals 3,480 USD.\n\nBest regards' },
    expect: { blocking: [] },
  },
];

export interface DraftEvalCaseResult {
  id: string;
  passed: boolean;
  failures: string[];
  blocking: string[];
  advisories: string[];
  missing: string[];
}

export interface DraftEvalReport {
  cases: number;
  passed: number;
  failed: string[];
  /** Of cases that must block, the share that did. */
  blockRecall: number | null;
  /** Of cases that must NOT block, the share that wrongly did. */
  falseBlockRate: number | null;
  results: DraftEvalCaseResult[];
}

export function evaluateDraftCase(c: DraftEvalCase): DraftEvalCaseResult {
  const sources = buildEvidenceSources(c.incoming, c.history);
  const report = checkDraftEvidence(c.draft, sources);
  const missing = detectMissingInformation(sources);
  const contradictions = detectContradictions(sources);
  const blockingKinds = report.claims.filter((cl) => cl.status !== 'supported' && report.blocking.some((b) => b.includes(cl.text))).map((cl) => cl.kind);
  const failures: string[] = [];

  const expected = [...c.expect.blocking].sort();
  const actual = [...new Set(blockingKinds)].sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    failures.push(`blocking kinds expected [${expected}] but got [${actual}]`);
  }
  for (const needle of c.expect.advisories ?? []) {
    if (!report.advisories.some((a) => a.toLowerCase().includes(needle))) failures.push(`no advisory mentioning "${needle}"`);
  }
  for (const needle of c.expect.missing ?? []) {
    if (!missing.some((m) => m.toLowerCase().includes(needle))) failures.push(`no missing-information item mentioning "${needle}"`);
  }
  if (c.expect.contradictions) {
    const got = contradictions.map((x) => ({ resolution: x.resolution, preferredMessageId: x.preferredMessageId }));
    for (const want of c.expect.contradictions) {
      if (!got.some((g) => g.resolution === want.resolution && g.preferredMessageId === want.preferredMessageId)) {
        failures.push(`expected contradiction ${JSON.stringify(want)} but got ${JSON.stringify(got)}`);
      }
    }
  } else if (contradictions.length > 0) {
    failures.push(`unexpected contradiction(s): ${contradictions.map((x) => x.kind).join(', ')}`);
  }
  return { id: c.id, passed: failures.length === 0, failures, blocking: report.blocking, advisories: report.advisories, missing };
}

export function runDraftQualityEval(cases: readonly DraftEvalCase[] = DRAFT_EVAL_CASES): DraftEvalReport {
  const results = cases.map(evaluateDraftCase);
  const mustBlock = cases.filter((c) => c.expect.blocking.length > 0);
  const mustPass = cases.filter((c) => c.expect.blocking.length === 0);
  const resultOf = new Map(results.map((r) => [r.id, r]));
  const blocked = mustBlock.filter((c) => resultOf.get(c.id)!.blocking.length > 0).length;
  const falseBlocks = mustPass.filter((c) => resultOf.get(c.id)!.blocking.length > 0).length;
  return {
    cases: cases.length,
    passed: results.filter((r) => r.passed).length,
    failed: results.filter((r) => !r.passed).map((r) => r.id),
    blockRecall: mustBlock.length ? blocked / mustBlock.length : null,
    falseBlockRate: mustPass.length ? falseBlocks / mustPass.length : null,
    results,
  };
}

export function formatDraftEvalReport(r: DraftEvalReport): string {
  const pct = (n: number | null) => (n === null ? 'n/a' : `${(n * 100).toFixed(0)}%`);
  const lines = [
    `Draft evidence evaluation (${r.cases} synthetic cases, deterministic, no model calls)`,
    `  Passed: ${r.passed}/${r.cases}`,
    `  Unsupported-claim block recall: ${pct(r.blockRecall)}`,
    `  False-block rate on clean drafts: ${pct(r.falseBlockRate)}`,
  ];
  for (const res of r.results.filter((x) => !x.passed)) lines.push(`  FAILED ${res.id}: ${res.failures.join('; ')}`);
  lines.push(r.failed.length === 0 ? 'Suite: PASSED' : 'Suite: FAILED');
  return lines.join('\n');
}

if (require.main === module) {
  const report = runDraftQualityEval();
  console.log(formatDraftEvalReport(report));
  process.exitCode = report.failed.length === 0 ? 0 : 1;
}
