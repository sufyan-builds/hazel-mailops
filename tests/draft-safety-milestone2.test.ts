import { describe, expect, it } from 'vitest';
import { runHoldoutDraftEval } from '../src/eval/draft-quality-holdout-run';
import { HOLDOUT2_DRAFT_CASES } from '../src/eval/draft-quality-holdout2';
import { DRAFT_EVAL_CASES, runDraftQualityEval } from '../src/eval/draft-quality-eval';
import { extractFacts } from '../src/facts/fact-extractor';

const facts = (text: string) => extractFacts({ messageId: 'm', receivedAt: null, text });
const values = (text: string, kind: string) => facts(text).filter((f) => f.kind === kind).map((f) => f.value);

describe('milestone 2: new fact shapes', () => {
  it('reads amounts written in words, including compound and hyphenated numbers', () => {
    expect(values('The fee is five hundred dollars.', 'amount')).toContain('500');
    expect(values('One thousand two hundred and fifty dollars.', 'amount')).toContain('1250');
    expect(values('A charge of twenty-five euros.', 'amount')).toContain('25');
    expect(values('We sold one hundred widgets.', 'amount')).toEqual([]);
  });

  it('keeps percentages distinct from plain numbers', () => {
    expect(values('Members get 12% off.', 'amount')).toEqual(['12%']);
    expect(values('Members get 12 percent off.', 'amount')).toEqual(['12%']);
    expect(values('The price is 12.', 'amount')).not.toContain('12%');
  });

  it('normalises times of day and ignores impossible or timestamp-like values', () => {
    expect(values('at 3pm', 'time')).toEqual(['15:00']);
    expect(values('at 3:30 PM', 'time')).toEqual(['15:30']);
    expect(values('at 15:00', 'time')).toEqual(['15:00']);
    expect(values('at 12am', 'time')).toEqual(['00:00']);
    expect(values('at 25:00', 'time')).toEqual([]);
    expect(values('at 13pm', 'time')).toEqual([]);
    expect(values('logged at 09:00:00 exactly', 'time')).toEqual([]);
  });

  it('treats "payment for invoice X was received" as a payment-status statement', () => {
    expect(values('We confirm payment for invoice INV-4500 was received on 2 September.', 'payment_status')).toEqual(['paid']);
    expect(values('Invoice INV-4500 is still unpaid.', 'payment_status')).toEqual(['unpaid']);
  });

  it('stays linear on hostile input', () => {
    const hostile = ['one '.repeat(10_000), 'twenty-'.repeat(5_000), 'one and '.repeat(5_000), '12:3 '.repeat(8_000), '1:'.repeat(20_000)];
    for (const text of hostile) {
      const t = performance.now();
      facts(text);
      expect(performance.now() - t).toBeLessThan(500);
    }
  });
});

describe('milestone 2: evaluation sets', () => {
  it('the development set passes completely and now includes the new categories', () => {
    expect(DRAFT_EVAL_CASES.length).toBeGreaterThanOrEqual(37);
    const report = runDraftQualityEval();
    expect(report.failed).toEqual([]);
    expect(report.falseBlockRate).toBe(0);
  });

  it('the sealed hold-out was written without reuse of development ids and records its one gap honestly', () => {
    const dev = new Set(DRAFT_EVAL_CASES.map((c) => c.id));
    for (const c of HOLDOUT2_DRAFT_CASES) expect(dev.has(c.id)).toBe(false);
    const report = runHoldoutDraftEval(HOLDOUT2_DRAFT_CASES);
    expect(report.cases).toBe(24);
    expect(report.unexpectedFailures).toEqual([]);
    expect(report.newlyPassing).toEqual([]);
    expect(report.knownGaps).toEqual(['ds-05-received-vs-no-payment-yet']);
    expect(report.falseBlockRate).toBe(0);
    expect(report.blockRecall ?? 0).toBeGreaterThanOrEqual(0.9);
  });
});
