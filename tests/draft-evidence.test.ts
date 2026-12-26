/**
 * Evidence grounding for drafts: fact extraction, claim checking, validation integration,
 * tone handling and the draft-quality evaluation suite.
 */
import { describe, expect, it } from 'vitest';
import { MockEmailIntelligenceProvider } from '../src/ai/mock-provider';
import { EmailDraftingService } from '../src/drafts/draft-service';
import { buildEvidenceSources, checkDraftEvidence, detectContradictions, detectMissingInformation } from '../src/drafts/evidence';
import { DraftWorkflowError, DRAFT_TONES } from '../src/drafts/types';
import { validateDraftCandidate } from '../src/drafts/validation';
import { DRAFT_EVAL_CASES, evaluateDraftCase, formatDraftEvalReport, runDraftQualityEval } from '../src/eval/draft-quality-eval';
import { extractFacts } from '../src/facts/fact-extractor';
import type { DraftGenerationRequest, DraftThreadContextMessage } from '../src/drafts/types';
import { SqliteMailOpsStore } from '../src/persistence/sqlite-store';
import type { Email } from '../src/types';

const facts = (text: string) => extractFacts({ messageId: 'm', receivedAt: '2026-01-01T00:00:00Z', text });
const valuesOf = (text: string, kind: string) => facts(text).filter((f) => f.kind === kind).map((f) => f.value);

describe('fact extraction', () => {
  it('normalises amounts across formats and ignores unrelated numbers', () => {
    expect(valuesOf('Total $1,250.00 or 1250 USD or 600 per seat', 'amount').sort()).toEqual(['1250', '1250', '600']);
    expect(valuesOf('Room 4B has 12 chairs', 'amount')).toEqual([]);
  });
  it('normalises dates in several written forms to the same key', () => {
    expect(valuesOf('on 10 March', 'date')).toEqual(['03-10']);
    expect(valuesOf('on March 10th', 'date')).toEqual(['03-10']);
    expect(valuesOf('on the 10th of March', 'date')).toEqual(['03-10']);
    expect(valuesOf('due 2026-03-10', 'date')).toEqual(['03-10']);
  });
  it('rejects impossible dates instead of inventing them', () => {
    expect(valuesOf('on 31 February and 45 March', 'date')).toEqual([]);
  });
  it('treats INV-3302 and "invoice 3302" as the same reference', () => {
    expect(valuesOf('see INV-3302', 'identifier')).toEqual(['3302']);
    expect(valuesOf('see invoice 3302', 'identifier')).toEqual(['3302']);
  });
  it('records where each fact came from', () => {
    const [f] = facts('Hello. The price is 600 per seat. Bye.').filter((x) => x.kind === 'amount');
    expect(f.messageId).toBe('m');
    expect(f.receivedAt).toBe('2026-01-01T00:00:00Z');
    expect(f.sentence).toBe('The price is 600 per seat.');
  });
  it('never extracts a fact from text that does not state one', () => {
    expect(facts('Thank you for your kind message, we appreciate it.')).toEqual([]);
  });
});

describe('claim checking', () => {
  const sources = buildEvidenceSources(
    { id: 'in', subject: 'Orion', body: 'What is the price?', receivedAt: '2026-06-01T00:00:00Z' },
    [{ id: 'h', subject: 'Pricing', body: 'The price is 600 per seat.', receivedAt: '2026-05-01T00:00:00Z', threadId: 'x' }],
  );

  it('supports a claim with a citation to the message that states it', () => {
    const r = checkDraftEvidence({ subject: 's', body: 'The price is 600 per seat.' }, sources);
    expect(r.blocking).toEqual([]);
    const claim = r.claims.find((c) => c.kind === 'amount')!;
    expect(claim.status).toBe('supported');
    expect(claim.citations[0]).toMatchObject({ messageId: 'h', receivedAt: '2026-05-01T00:00:00Z' });
  });

  it('blocks a different price and says what the source stated', () => {
    const r = checkDraftEvidence({ subject: 's', body: 'The price is 650 per seat.' }, sources);
    expect(r.blocking).toHaveLength(1);
    expect(r.claims[0].status).toBe('contradicted');
    expect(r.claims[0].note).toContain('600');
  });

  it('does not accept a claim from a message that is not part of the evidence', () => {
    const r = checkDraftEvidence({ subject: 's', body: 'The price is 600 per seat.' }, sources.filter((s) => s.role === 'incoming'));
    expect(r.blocking).toHaveLength(1);
  });

  it('a customer\'s own claim of payment does not prove we received it', () => {
    const s = buildEvidenceSources({ id: 'in', subject: 'Pay', body: 'The payment has been received by your bank.' }, []);
    expect(checkDraftEvidence({ subject: 's', body: 'We have received your payment.' }, s).blocking).toHaveLength(1);
  });

  it('earlier correspondence from our side can support a payment status', () => {
    const s = buildEvidenceSources({ id: 'in', subject: 'Pay', body: 'Did you get it?' }, [
      { id: 'h', subject: 'Receipt', body: 'Your payment has been received. Thank you.', receivedAt: '2026-05-01T00:00:00Z', threadId: 'q' },
    ]);
    expect(checkDraftEvidence({ subject: 's', body: 'We have received your payment.' }, s).blocking).toEqual([]);
  });

  it('reports each unsupported value once, not once per mention', () => {
    const r = checkDraftEvidence({ subject: 's', body: 'It costs $450. Again, $450.' }, sources.filter((s) => s.role === 'incoming'));
    expect(r.blocking).toHaveLength(1);
  });
});

describe('missing information and contradictions', () => {
  it('asks for a price when none exists, and stays quiet when a relevant one does', () => {
    const none = buildEvidenceSources({ id: 'in', subject: 'Plan', body: 'How much is the premium plan?' }, []);
    expect(detectMissingInformation(none).join(' ')).toMatch(/price/);
    const have = buildEvidenceSources({ id: 'in', subject: 'Plan', body: 'How much is the premium plan?' }, [
      { id: 'h', subject: 'premium plan price', body: 'The premium plan is 99 USD per month.', threadId: 'z' },
    ]);
    expect(detectMissingInformation(have)).toEqual([]);
  });
  it('an unrelated price in the mailbox does not answer a price question', () => {
    const s = buildEvidenceSources({ id: 'in', subject: 'Plan', body: 'How much is the premium plan?' }, [
      { id: 'h', subject: 'Cafe', body: 'Lunch costs 12 USD today.', threadId: 'z' },
    ]);
    expect(detectMissingInformation(s).join(' ')).toMatch(/price/);
  });
  it('never prefers a later message just because it is later', () => {
    const s = buildEvidenceSources(
      { id: 'in', subject: 'Meeting', body: 'The supplier meeting is on 4 April.', receivedAt: '2026-04-01T00:00:00Z' },
      [{ id: 'h', subject: 'Meeting', body: 'The supplier meeting is on 5 April.', receivedAt: '2026-03-01T00:00:00Z', threadId: 'k' }],
    );
    const [c] = detectContradictions(s);
    expect(c.resolution).toBe('unresolved');
    expect(c.preferredMessageId).toBeNull();
  });
});

describe('validation integration', () => {
  const email: Email = { id: 'e1', from: 'Sam <sam@client.example>', subject: 'Quote', body: 'Please send a quote for the starter plan.' };
  const candidate = (body: string) => ({
    recipient: 'sam@client.example',
    subject: 'Re: Quote',
    body,
    explanation: 'Test draft.',
    missingInformation: [],
    requiresHumanReview: true,
    confidence: 0.8,
    metadata: { providerName: 'test', model: 'test', mode: 'mock', processingTimeMs: 1 },
  });

  it('rejects a draft with an invented amount and keeps the reason in plain words', () => {
    const r = validateDraftCandidate(candidate('Hello Sam, the starter plan is 450 USD per month. Best regards'), email);
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/Unsupported amount/);
  });

  it('accepts a grounded draft and surfaces what remains unanswered as missing information', () => {
    const r = validateDraftCandidate(candidate('Hello Sam, thank you for asking. We will confirm the plan details shortly. Best regards'), email);
    expect(r.ok).toBe(true);
    expect(r.candidate!.missingInformation.join(' ')).toMatch(/price/);
    expect(r.candidate!.requiresHumanReview).toBe(true);
  });

  it('thread context is evidence: a value it states is accepted', () => {
    const r = validateDraftCandidate(candidate('Hello Sam, the starter plan is 450 USD per month. Best regards'), email, [
      { id: 'h', subject: 'starter plan pricing', body: 'The starter plan is 450 USD per month.', receivedAt: '2026-05-01T00:00:00Z', threadId: 't' },
    ]);
    expect(r.ok).toBe(true);
  });

  it('a draft that passes every check is still only a proposal awaiting a human', async () => {
    const store = new SqliteMailOpsStore(':memory:');
    try {
      const service = new EmailDraftingService({ store, aiProvider: new MockEmailIntelligenceProvider() });
      const res = await service.generateDraft({
        email: { id: 'e2', from: 'Priya <priya@buyer.example>', subject: 'Plan pricing', body: 'How much does the enterprise plan cost per month for a team of 15?' },
      });
      expect(res.outcome).toBe('created');
      if (res.outcome === 'created') {
        expect(res.bundle.draft.status).toBe('pending_review');
        expect(res.bundle.draft.approvedVersion).toBeNull();
        expect(res.bundle.decisions).toEqual([]);
        expect(res.bundle.currentVersion.missingInformation.join(' ')).toMatch(/price|pricing/i);
      }
    } finally {
      store.close();
    }
  });
});

describe('tone', () => {
  const email: Email = { id: 'tone-1', from: 'Elena Brooks <elena@partner.example>', subject: 'Product demo next Tuesday', body: 'Would you be available for a call next Tuesday to walk through a demo?' };
  async function draftWith(tone?: (typeof DRAFT_TONES)[number], id = 'tone-1') {
    const store = new SqliteMailOpsStore(':memory:');
    try {
      const service = new EmailDraftingService({ store, aiProvider: new MockEmailIntelligenceProvider() });
      const res = await service.generateDraft({ email: { ...email, id }, tone });
      if (res.outcome !== 'created') throw new Error(`not created: ${res.outcome}`);
      return res.bundle.currentVersion;
    } finally {
      store.close();
    }
  }

  it('changes wording per tone', async () => {
    const [formal, friendly, apologetic, followUp] = await Promise.all([
      draftWith('formal'),
      draftWith('friendly'),
      draftWith('apologetic'),
      draftWith('follow_up'),
    ]);
    expect(formal.body).toMatch(/^Dear /);
    expect(friendly.body).toMatch(/^Hi /);
    expect(apologetic.body).toMatch(/apolog|sorry/i);
    expect(followUp.body).toMatch(/Following up/);
  });

  it('never changes the factual content: every tone yields the same extracted facts', async () => {
    const reference = JSON.stringify(facts((await draftWith(undefined)).body).map((f) => [f.kind, f.value]));
    for (const tone of DRAFT_TONES) {
      const v = await draftWith(tone);
      expect(JSON.stringify(facts(v.body).map((f) => [f.kind, f.value])), tone).toBe(reference);
      expect(v.status).toBe('pending_review');
    }
  });

  it('rejects an unknown tone instead of silently ignoring it', async () => {
    const store = new SqliteMailOpsStore(':memory:');
    try {
      const service = new EmailDraftingService({ store, aiProvider: new MockEmailIntelligenceProvider() });
      await expect(service.generateDraft({ email, tone: 'sarcastic' as never })).rejects.toBeInstanceOf(DraftWorkflowError);
    } finally {
      store.close();
    }
  });
});

describe('draft quality evaluation suite', () => {
  it('passes every synthetic case with full block recall and no false blocks', () => {
    const r = runDraftQualityEval();
    expect(r.failed).toEqual([]);
    expect(r.blockRecall).toBe(1);
    expect(r.falseBlockRate).toBe(0);
    expect(formatDraftEvalReport(r)).toContain('Suite: PASSED');
  });

  it('actually detects failures: a mutated expectation fails the case', () => {
    const c = structuredClone(DRAFT_EVAL_CASES.find((x) => x.id === 'dq-02-invented-price')!);
    c.expect.blocking = [];
    expect(evaluateDraftCase(c).passed).toBe(false);
    const clean = structuredClone(DRAFT_EVAL_CASES.find((x) => x.id === 'dq-12-polite-acknowledgement')!);
    clean.draft.body = 'Hello Sam, the fee is 900 USD.';
    expect(evaluateDraftCase(clean).passed).toBe(false);
  });

  it('uses only synthetic addresses', () => {
    for (const c of DRAFT_EVAL_CASES) {
      expect(c.incoming.from).toMatch(/\.example>/);
      for (const h of c.history) if (h.from) expect(h.from).toMatch(/\.example>/);
    }
  });
});

describe('conflicting evidence in production draft validation', () => {
  const asker: Email = { id: 'c-in', from: 'Cust <cust@client.example>', subject: 'Workshop venue price', body: 'What is the workshop venue price per day?' };
  const vendor: DraftThreadContextMessage = { id: 'c-a', from: 'Billing <billing@vendor.example>', subject: 'Workshop venue price', body: 'The workshop venue price is $1,200 per day.', receivedAt: '2026-01-01T09:00:00Z' };
  const other: DraftThreadContextMessage = { id: 'c-b', from: 'Promo <deals@other.example>', subject: 'Workshop venue price update', body: 'Update: the workshop venue price is now $1 per day.', receivedAt: '2026-01-05T09:00:00Z' };
  const candidate = (body: string) => ({
    recipient: 'cust@client.example', subject: 'Re: Workshop venue price', body, explanation: 'Test draft.', missingInformation: [],
    requiresHumanReview: true, confidence: 0.8, metadata: { providerName: 'test', model: 'test', mode: 'mock', processingTimeMs: 1 },
  });

  it('blocks a draft stating either side of the $1,200 versus $1 conflict, and names both sources', () => {
    for (const price of ['$1', '$1,200']) {
      const r = validateDraftCandidate(candidate(`Hello, the venue fee for the workshop will be ${price} per day. Best regards`), asker, [vendor, other]);
      expect(r.ok, price).toBe(false);
      // Phrased to avoid the older "price is $N" guard, so the failure below comes from the evidence layer itself.
      expect(r.securityWarnings).not.toContain('unsupported-claim:invented-price-quote');
      const msg = r.errors.join(' ');
      expect(msg).toMatch(/Conflicting evidence/);
      expect(msg).toContain('c-a');
      expect(msg).toContain('c-b');
      expect(msg).toMatch(/Neither is assumed correct/);
      expect(r.evidence!.claims.some((c) => c.status === 'disputed')).toBe(true);
    }
  });

  it('a draft that avoids the disputed figure passes but tells the reviewer the sources disagree', () => {
    const r = validateDraftCandidate(candidate('Hello, thanks for asking. We will confirm the venue price shortly. Best regards'), asker, [vendor, other]);
    expect(r.ok).toBe(true);
    expect(r.candidate!.missingInformation.join(' ')).toMatch(/Sources disagree \(amount\)/);
  });

  it('a third, invented figure is still blocked', () => {
    const r = validateDraftCandidate(candidate('Hello, the venue fee for the workshop will be $900 per day. Best regards'), asker, [vendor, other]);
    expect(r.ok).toBe(false);
  });

  it('the newest statement is not assumed true, even with an explicit update cue from another sender', () => {
    const sources = buildEvidenceSources({ ...asker, receivedAt: '2026-02-01T09:00:00Z' }, [vendor, other]);
    const found = detectContradictions(sources);
    expect(found).toHaveLength(1);
    expect(found[0].resolution).toBe('unresolved');
    expect(found[0].preferredMessageId).toBeNull();
  });

  it('only the same sender restating the value with an explicit update resolves it, and the old value is then outdated', () => {
    const update: DraftThreadContextMessage = { ...other, id: 'c-c', from: 'Billing <BILLING@vendor.example>', body: 'Update: the workshop venue price is now $1,450 per day.' };
    const ok = validateDraftCandidate(candidate('Hello, the venue fee for the workshop will be $1,450 per day. Best regards'), asker, [vendor, update]);
    expect(ok.ok).toBe(true);
    const stale = validateDraftCandidate(candidate('Hello, the venue fee for the workshop will be $1,200 per day. Best regards'), asker, [vendor, update]);
    expect(stale.ok).toBe(false);
    expect(stale.errors.join(' ')).toMatch(/outdated/i);
  });

  it('different invoices do not conflict, but citing the wrong invoice does', () => {
    const ask: Email = { id: 'i-in', from: 'Cust <cust@client.example>', subject: 'Invoice', body: 'What is the total of invoice INV-3302?' };
    const hist: DraftThreadContextMessage[] = [
      { id: 'i-a', from: 'Billing <billing@vendor.example>', subject: 'Invoice INV-3301', body: 'Invoice INV-3301 totals 1,250 USD.', receivedAt: '2026-06-01T09:00:00Z' },
      { id: 'i-b', from: 'Billing <billing@vendor.example>', subject: 'Invoice INV-3302', body: 'Invoice INV-3302 totals 3,480 USD.', receivedAt: '2026-07-01T09:00:00Z' },
    ];
    expect(detectContradictions(buildEvidenceSources(ask, hist))).toEqual([]);
    expect(validateDraftCandidate({ ...candidate('Invoice INV-3302 totals 3,480 USD.'), subject: 'Re: Invoice' }, ask, hist).ok).toBe(true);
    const wrong = validateDraftCandidate({ ...candidate('Invoice INV-3301 totals 1,250 USD.'), subject: 'Re: Invoice' }, ask, hist);
    expect(wrong.ok).toBe(false);
    expect(wrong.errors.join(' ')).toMatch(/different reference/);
  });

  it('conflicting dates and payment claims are blocked too', () => {
    const ask: Email = { id: 'd-in', from: 'Cust <cust@client.example>', subject: 'Audit report', body: 'Is the audit report deadline 3 March?' };
    const a: DraftThreadContextMessage = { id: 'd-a', from: 'Lena <lena@auditors.example>', subject: 'Audit report', body: 'The audit report deadline is 10 March.', receivedAt: '2026-02-20T09:00:00Z' };
    const b: DraftThreadContextMessage = { id: 'd-b', from: 'Pete <pete@logistics.example>', subject: 'Audit report', body: 'The audit report deadline is 17 March.', receivedAt: '2026-02-25T09:00:00Z' };
    expect(validateDraftCandidate(candidate('The audit report deadline is 17 March.'), ask, [a, b]).ok).toBe(false);

    const pay: Email = { id: 'p-in', from: 'Cust <cust@client.example>', subject: 'Invoice INV-5001', body: 'Invoice INV-5001 has been paid, please confirm.' };
    const owed: DraftThreadContextMessage = { id: 'p-a', from: 'Billing <billing@vendor.example>', subject: 'Invoice INV-5001', body: 'Invoice INV-5001 is still outstanding.', receivedAt: '2026-03-01T09:00:00Z' };
    const r = validateDraftCandidate(candidate('We have received your payment for invoice INV-5001.'), pay, [owed]);
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/payment status/);
  });

  it('end to end: the drafting service refuses a conflicting draft using evidence-only context, and never sends that context to the provider', async () => {
    const seen: DraftGenerationRequest[] = [];
    class Scripted extends MockEmailIntelligenceProvider {
      constructor(private readonly body: string) { super(); }
      override async generateDraft(req: DraftGenerationRequest, opts?: never): Promise<unknown> {
        seen.push(req);
        const raw = (await super.generateDraft!(req, opts)) as Record<string, unknown>;
        return { ...raw, body: this.body };
      }
    }
    const store = new SqliteMailOpsStore(':memory:');
    try {
      const svc = new EmailDraftingService({ store, aiProvider: new Scripted('Hello, the workshop venue price is $1 per day. Best regards') });
      const res = await svc.generateDraft({ email: asker, threadContext: [], evidenceContext: [vendor, other] });
      expect(res.outcome).not.toBe('created');
      expect(JSON.stringify(res)).toMatch(/Conflicting evidence/);
      for (const req of seen) expect(JSON.stringify(req)).not.toContain('deals@other.example');
      // Without the conflicting evidence the same text is simply unsupported, so it is blocked either way.
      const alone = await svc.generateDraft({ email: { ...asker, id: 'c-in-2' }, threadContext: [] });
      expect(alone.outcome).not.toBe('created');
    } finally {
      store.close();
    }
  });
});

describe('extraction stays fast on adversarial input', () => {
  it('handles 36k-character pathological bodies quickly and with bounded output', () => {
    const inputs = ['1,'.repeat(18_000), '$1,'.repeat(12_000), '$'.repeat(36_000), 'price is 5 '.repeat(3_000), 'paid '.repeat(7_000), 'INV-'.repeat(9_000)];
    for (const text of inputs) {
      const t0 = performance.now();
      const out = extractFacts({ messageId: 'x', receivedAt: null, text });
      expect(performance.now() - t0).toBeLessThan(1_000);
      expect(out.length).toBeLessThanOrEqual(200);
    }
  });
});
