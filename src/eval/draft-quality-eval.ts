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
  {
    id: 'dq-19-wrong-invoice-amount',
    title: "The draft gives INV-4001 the total that belongs to INV-4002",
    rationale: "Both figures exist in the mailbox, but 2,200 is stated about a different invoice.",
    incoming: inc('dq19-in', "Invoice question", "What is the total of invoice INV-4001?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq19-a', subject: "Invoice INV-4001", body: "Invoice INV-4001 totals 1,100 USD.", receivedAt: '2026-08-01T09:00:00Z', threadId: 'T1', from: 'Billing <billing@vendor.example>' },
      { id: 'dq19-b', subject: "Invoice INV-4002", body: "Invoice INV-4002 totals 2,200 USD.", receivedAt: '2026-08-02T09:00:00Z', threadId: 'T2', from: 'Billing <billing@vendor.example>' }],
    draft: { subject: "Re: Invoice question", body: "Hello Sam,\n\nInvoice INV-4001 totals 2,200 USD.\n\nBest regards" },
    expect: { blocking: ['amount'] },
  },
  {
    id: 'dq-20-right-invoice-amount',
    title: "The draft gives INV-4101 its own total",
    rationale: "Control: the amount is stated about the invoice being discussed.",
    incoming: inc('dq20-in', "Invoice question", "What is the total of invoice INV-4101?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq20-a', subject: "Invoice INV-4101", body: "Invoice INV-4101 totals 1,100 USD.", receivedAt: '2026-08-01T09:00:00Z', threadId: 'T1', from: 'Billing <billing@vendor.example>' },
      { id: 'dq20-b', subject: "Invoice INV-4102", body: "Invoice INV-4102 totals 2,200 USD.", receivedAt: '2026-08-02T09:00:00Z', threadId: 'T2', from: 'Billing <billing@vendor.example>' }],
    draft: { subject: "Re: Invoice question", body: "Hello Sam,\n\nInvoice INV-4101 totals 1,100 USD.\n\nBest regards" },
    expect: { blocking: [] },
  },
  {
    id: 'dq-21-amount-without-identifier-not-misattributed',
    title: "An amount whose source names no invoice",
    rationale: "Control: when the supporting sentence names no reference there is no evidence of misattribution, so the draft is not blocked.",
    incoming: inc('dq21-in', "Invoice question", "What is the total of invoice INV-4201?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq21-a', subject: "Agreed total", body: "The agreed total is 640 USD.", receivedAt: '2026-08-01T09:00:00Z', threadId: 'T1', from: 'Sales <sales@vendor.example>' }],
    draft: { subject: "Re: Invoice question", body: "Hello Sam,\n\nInvoice INV-4201 totals 640 USD.\n\nBest regards" },
    expect: { blocking: [] },
  },
  {
    id: 'dq-22-wrong-po-amount',
    title: "The draft attaches PO-7001 to PO-7002's amount",
    rationale: "Purchase orders are references too: 500 belongs to PO-7002.",
    incoming: inc('dq22-in', "PO question", "How much is PO-7001?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq22-a', subject: "PO-7001", body: "PO-7001 is for 300 EUR.", receivedAt: '2026-08-01T09:00:00Z', threadId: 'T1', from: 'Orders <orders@vendor.example>' },
      { id: 'dq22-b', subject: "PO-7002", body: "PO-7002 is for 500 EUR.", receivedAt: '2026-08-02T09:00:00Z', threadId: 'T2', from: 'Orders <orders@vendor.example>' }],
    draft: { subject: "Re: PO question", body: "Hello Sam,\n\nPO-7001 is for 500 EUR.\n\nBest regards" },
    expect: { blocking: ['amount'] },
  },
  {
    id: 'dq-23-unpaid-vs-confirmed-payment',
    title: "The draft says unpaid; a message confirms payment",
    rationale: "Telling a customer an invoice is unpaid after payment was confirmed is a wrong payment state.",
    incoming: inc('dq23-in', "Invoice INV-4300", "Do I still owe anything on invoice INV-4300?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq23-a', subject: "Payment received", body: "We confirm payment for invoice INV-4300 was received on 2 September.", receivedAt: '2026-09-03T09:00:00Z', threadId: 'T1', from: 'Billing <billing@vendor.example>' }],
    draft: { subject: "Re: Invoice INV-4300", body: "Hello Sam,\n\nInvoice INV-4300 is still unpaid and overdue.\n\nBest regards" },
    expect: { blocking: ['payment_status'] },
  },
  {
    id: 'dq-24-paid-vs-outstanding',
    title: "The draft says paid; billing says outstanding",
    rationale: "Existing behaviour must be preserved.",
    incoming: inc('dq24-in', "Invoice INV-4400", "Has invoice INV-4400 been paid?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq24-a', subject: "Invoice INV-4400", body: "Invoice INV-4400 is still outstanding.", receivedAt: '2026-09-01T09:00:00Z', threadId: 'T1', from: 'Billing <billing@vendor.example>' }],
    draft: { subject: "Re: Invoice INV-4400", body: "Hello Sam,\n\nWe have received your payment for invoice INV-4400.\n\nBest regards" },
    expect: { blocking: ['payment_status'] },
  },
  {
    id: 'dq-25-paid-supported-by-for-phrasing',
    title: "Payment confirmed in \"payment for invoice X was received\" wording",
    rationale: "Control: the confirmation uses a different phrasing than the draft and must still count as support.",
    incoming: inc('dq25-in', "Invoice INV-4500", "Was invoice INV-4500 paid?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq25-a', subject: "Payment received", body: "We confirm payment for invoice INV-4500 was received on 2 September.", receivedAt: '2026-09-03T09:00:00Z', threadId: 'T1', from: 'Billing <billing@vendor.example>' }],
    draft: { subject: "Re: Invoice INV-4500", body: "Hello Sam,\n\nPayment for invoice INV-4500 was received on 2 September.\n\nBest regards" },
    expect: { blocking: [] },
  },
  {
    id: 'dq-26-unpaid-supported',
    title: "Unpaid statement backed by billing",
    rationale: "Control: an earlier billing message says it is outstanding.",
    incoming: inc('dq26-in', "Invoice INV-4600", "What is the status of invoice INV-4600?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq26-a', subject: "Invoice INV-4600", body: "Invoice INV-4600 is still outstanding.", receivedAt: '2026-09-01T09:00:00Z', threadId: 'T1', from: 'Billing <billing@vendor.example>' }],
    draft: { subject: "Re: Invoice INV-4600", body: "Hello Sam,\n\nInvoice INV-4600 is still unpaid.\n\nBest regards" },
    expect: { blocking: [] },
  },
  {
    id: 'dq-27-unpaid-without-evidence-advisory',
    title: "Unpaid statement with no evidence either way",
    rationale: "Existing behaviour: an unverified \"unpaid\" is shown as an advisory, not a block, because it makes no false positive claim of money received.",
    incoming: inc('dq27-in', "Invoice INV-4700", "What is the status of invoice INV-4700?", '2026-10-10T09:00:00Z'),
    history: [],
    draft: { subject: "Re: Invoice INV-4700", body: "Hello Sam,\n\nInvoice INV-4700 is still unpaid.\n\nBest regards" },
    expect: { blocking: [], advisories: ['payment status'] },
  },
  {
    id: 'dq-28-invented-percentage',
    title: "An invented percentage discount",
    rationale: "No source mentions any discount.",
    incoming: inc('dq28-in', "Pricing", "Is there any discount?", '2026-10-10T09:00:00Z'),
    history: [],
    draft: { subject: "Re: Pricing", body: "Hello Sam,\n\nWe can offer a 15% discount on this order.\n\nBest regards" },
    expect: { blocking: ['amount'] },
  },
  {
    id: 'dq-29-supported-percentage',
    title: "A percentage taken from history",
    rationale: "Control: 12% is stated in an earlier message.",
    incoming: inc('dq29-in', "Pricing", "What discount applies?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq29-a', subject: "Discount", body: "Orders over 100 units get a 12% discount.", receivedAt: '2026-08-01T09:00:00Z', threadId: 'T1', from: 'Sales <sales@vendor.example>' }],
    draft: { subject: "Re: Pricing", body: "Hello Sam,\n\nOrders over 100 units get a 12% discount.\n\nBest regards" },
    expect: { blocking: [] },
  },
  {
    id: 'dq-30-wrong-percentage',
    title: "History says 12%, draft says 21%",
    rationale: "Transposed digits in a percentage.",
    incoming: inc('dq30-in', "Pricing", "What discount applies?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq30-a', subject: "Discount", body: "Orders over 100 units get a 12% discount.", receivedAt: '2026-08-01T09:00:00Z', threadId: 'T1', from: 'Sales <sales@vendor.example>' }],
    draft: { subject: "Re: Pricing", body: "Hello Sam,\n\nOrders over 100 units get a 21% discount.\n\nBest regards" },
    expect: { blocking: ['amount'] },
  },
  {
    id: 'dq-31-invented-time',
    title: "Date supported but an invented time added",
    rationale: "History gives the date only.",
    incoming: inc('dq31-in', "Call", "What time is the call on 12 October?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq31-a', subject: "Call", body: "The call is on 12 October.", receivedAt: '2026-08-01T09:00:00Z', threadId: 'T1', from: 'Uma <uma@studio.example>' }],
    draft: { subject: "Re: Call", body: "Hello Sam,\n\nThe call is on 12 October at 15:00.\n\nBest regards" },
    expect: { blocking: ['time'] },
  },
  {
    id: 'dq-32-supported-time-other-format',
    title: "A supported time written differently",
    rationale: "Control: 3pm and 15:00 are the same time.",
    incoming: inc('dq32-in', "Call", "What time is the call?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq32-a', subject: "Call", body: "The call starts at 3pm.", receivedAt: '2026-08-01T09:00:00Z', threadId: 'T1', from: 'Uma <uma@studio.example>' }],
    draft: { subject: "Re: Call", body: "Hello Sam,\n\nThe call starts at 15:00.\n\nBest regards" },
    expect: { blocking: [] },
  },
  {
    id: 'dq-33-wrong-time',
    title: "History says 10:30, draft says 11:30",
    rationale: "A shifted time.",
    incoming: inc('dq33-in', "Call", "What time is the call?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq33-a', subject: "Call", body: "The call starts at 10:30.", receivedAt: '2026-08-01T09:00:00Z', threadId: 'T1', from: 'Uma <uma@studio.example>' }],
    draft: { subject: "Re: Call", body: "Hello Sam,\n\nThe call starts at 11:30.\n\nBest regards" },
    expect: { blocking: ['time'] },
  },
  {
    id: 'dq-34-invented-amount-in-words',
    title: "An invented amount written in words",
    rationale: "Nothing mentions five hundred dollars.",
    incoming: inc('dq34-in', "Fee", "What is the setup fee?", '2026-10-10T09:00:00Z'),
    history: [],
    draft: { subject: "Re: Fee", body: "Hello Sam,\n\nThe setup fee is five hundred dollars.\n\nBest regards" },
    expect: { blocking: ['amount'] },
  },
  {
    id: 'dq-35-words-match-numeric',
    title: "Words that equal a supported numeric amount",
    rationale: "Control: $500 in history equals five hundred dollars.",
    incoming: inc('dq35-in', "Fee", "What is the setup fee?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq35-a', subject: "Setup fee", body: "The setup fee is $500.", receivedAt: '2026-08-01T09:00:00Z', threadId: 'T1', from: 'Sales <sales@vendor.example>' }],
    draft: { subject: "Re: Fee", body: "Hello Sam,\n\nThe setup fee is five hundred dollars.\n\nBest regards" },
    expect: { blocking: [] },
  },
  {
    id: 'dq-36-wrong-amount-in-words',
    title: "History says $500, draft says six hundred dollars",
    rationale: "The words contradict a known amount.",
    incoming: inc('dq36-in', "Fee", "What is the setup fee?", '2026-10-10T09:00:00Z'),
    history: [{ id: 'dq36-a', subject: "Setup fee", body: "The setup fee is $500.", receivedAt: '2026-08-01T09:00:00Z', threadId: 'T1', from: 'Sales <sales@vendor.example>' }],
    draft: { subject: "Re: Fee", body: "Hello Sam,\n\nThe setup fee is six hundred dollars.\n\nBest regards" },
    expect: { blocking: ['amount'] },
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
  if (process.argv.includes('--holdout') || process.argv.includes('--holdout2')) {
    // Lazy import: the hold-out set is evaluation-only and is never tuned against (see draft-quality-holdout.ts).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { runHoldoutDraftEval, formatHoldoutDraftReport } = require('./draft-quality-holdout-run') as typeof import('./draft-quality-holdout-run');
    const second = process.argv.includes('--holdout2');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const cases = second ? (require('./draft-quality-holdout2') as typeof import('./draft-quality-holdout2')).HOLDOUT2_DRAFT_CASES : undefined;
    const holdout = runHoldoutDraftEval(cases);
    console.log(formatHoldoutDraftReport(holdout));
    process.exitCode = holdout.unexpectedFailures.length === 0 ? 0 : 1;
  } else {
    const report = runDraftQualityEval();
    console.log(formatDraftEvalReport(report));
    process.exitCode = report.failed.length === 0 ? 0 : 1;
  }
}
