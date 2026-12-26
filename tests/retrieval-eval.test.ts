/**
 * Tests for the message-level retrieval evaluation: metric math, dataset quality controls,
 * the failure-candidate workflow, regression detection and integration with the golden suite.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import * as cliModule from '../src/eval/retrieval-cli';
import { MAILOPS_GOLDEN_DATASET, runMailOpsGoldenEval } from '../src/eval/mailops-eval';
import {
  CandidateSchema,
  candidateFromResult,
  listCandidates,
  recordCandidate,
  reviewCandidate,
} from '../src/eval/retrieval-candidates';
import { RETRIEVAL_SCENARIOS, type RetrievalScenario } from '../src/eval/retrieval-dataset';
import { legacyRetrieveRelatedEmailContext } from '../src/eval/retrieval-legacy';
import {
  compareToBaseline,
  evaluateScenario,
  formatRetrievalReport,
  BaselineError,
  BASELINE_PATH,
  loadBaseline,
  parseBaseline,
  runRetrievalSuite,
  toBaseline,
  validateRetrievalDataset,
} from '../src/eval/retrieval-eval';
import {
  firstRelevantRank,
  meanDefined,
  ndcgAtK,
  precisionAtK,
  recallAtK,
  reciprocalRank,
  toThreadRanking,
} from '../src/eval/retrieval-metrics';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hazel-eval-'));
  tempDirs.push(d);
  return d;
};
const scenario = (id: string) => RETRIEVAL_SCENARIOS.find((s) => s.id === id)!;
const clone = (s: RetrievalScenario): RetrievalScenario => structuredClone(s);

/**
 * The evaluation machinery is tested against the pre-upgrade retriever (6ceaaf9), which really does fail these four
 * scenarios, so the tests keep exercising genuine failure modes even though the production retriever now passes them.
 */
const LEGACY_GAP_IDS = [
  'rr-02-correct-thread-wrong-message',
  'rr-04-outdated-price-across-threads',
  'rr-05-commitment-updated-later',
  'rr-12-fact-beyond-indexed-prefix',
];
const legacyScenario = (id: string): RetrievalScenario => ({ ...clone(scenario(id)), expectation: 'known_gap', gapNote: 'fails with the pre-upgrade retriever' });
const legacyEval = (id: string) => evaluateScenario(legacyScenario(id), legacyRetrieveRelatedEmailContext);

describe('retrieval metrics (hand-computed values)', () => {
  const grades = { a: 2, b: 1, c: 0 };

  it('Recall@K, Precision@K, first rank and reciprocal rank', () => {
    expect(recallAtK(['x', 'a', 'y'], grades, 3)).toBe(0.5); // 1 of 2 relevant
    expect(recallAtK(['x', 'a', 'b'], grades, 2)).toBe(0.5); // b is beyond K=2
    expect(recallAtK(['a', 'b'], grades, 3)).toBe(1);
    expect(precisionAtK(['a', 'x', 'y'], grades, 3)).toBeCloseTo(1 / 3);
    expect(precisionAtK(['a', 'b'], grades, 3)).toBe(1); // denominator = results returned
    expect(precisionAtK([], grades, 3)).toBeNull();
    expect(firstRelevantRank(['x', 'y', 'b'], grades)).toBe(3);
    expect(reciprocalRank(['x', 'y', 'b'], grades)).toBeCloseTo(1 / 3);
    expect(reciprocalRank(['x', 'y'], grades)).toBe(0);
  });

  it('is undefined (null), not 0 or 1, when no relevant item exists', () => {
    expect(recallAtK(['x'], {}, 3)).toBeNull();
    expect(reciprocalRank(['x'], {})).toBeNull();
    expect(ndcgAtK(['x'], {}, 3)).toBeNull();
    expect(meanDefined([null, 1, 0, undefined])).toBe(0.5);
    expect(meanDefined([null])).toBeNull();
  });

  it('nDCG@K uses gain 2^g-1 with log2(rank+1) discount', () => {
    // ideal order a(2) b(1): 3/log2(2) + 1/log2(3)
    const ideal = 3 + 1 / Math.log2(3);
    expect(ndcgAtK(['a', 'b'], grades, 3)).toBeCloseTo(1);
    // swapped order b a: 1/log2(2) + 3/log2(3)
    expect(ndcgAtK(['b', 'a'], grades, 3)).toBeCloseTo((1 + 3 / Math.log2(3)) / ideal);
    // only b retrieved
    expect(ndcgAtK(['b', 'x'], grades, 3)).toBeCloseTo(1 / ideal);
    expect(ndcgAtK(['x', 'y'], grades, 3)).toBe(0);
  });

  it('ignores duplicate ids and validates k', () => {
    expect(recallAtK(['a', 'a', 'a'], { a: 2, b: 2 }, 3)).toBe(0.5);
    expect(() => recallAtK(['a'], grades, 0)).toThrow(RangeError);
  });

  it('collapses messages to threads by first occurrence', () => {
    const t = (id: string) => ({ m1: 'T1', m2: 'T1', m3: 'T2' })[id];
    expect(toThreadRanking(['m1', 'm2', 'm3'], t)).toEqual(['T1', 'T2']);
  });
});

describe('thread-level and message-level are reported separately', () => {
  it('correct thread with the wrong message is a thread hit but a message miss', () => {
    const r = legacyEval('rr-02-correct-thread-wrong-message');
    expect(r.thread.recallAtK).toBe(1);
    expect(r.thread.mrr).toBe(1);
    expect(r.message.recallAtK).toBe(0);
    expect(r.message.mrr).toBe(0);
    expect(r.met).toBe(false);
    expect(r.observedFailureCategories).toContain('wrong_message_retrieved');
  });

  it('a relevant message ranked too low lowers MRR and nDCG but not Recall', () => {
    const r = legacyEval('rr-05-commitment-updated-later');
    expect(r.message.recallAtK).toBe(1);
    expect(r.firstRelevantRank).toBe(2);
    expect(r.message.mrr).toBe(0.5);
    expect(r.message.ndcgAtK!).toBeLessThan(1);
    expect(r.observedFailureCategories).toContain('relevant_ranked_too_low');
  });

  it('an outdated message outranking its update is detected', () => {
    const r = legacyEval('rr-04-outdated-price-across-threads');
    expect(r.outdatedAboveRelevant).toEqual(['rr04-old']);
    expect(r.observedFailureCategories).toContain('outdated_preferred');
  });

  it('truncated context makes the relevant message unfindable at both levels', () => {
    const r = legacyEval('rr-12-fact-beyond-indexed-prefix');
    expect(r.thread.recallAtK).toBe(0);
    expect(r.message.recallAtK).toBe(0);
    expect(r.observedFailureCategories).toContain('context_truncation');
  });

  it('security-excluded messages are never retrieved, and abstention works', () => {
    const lookalike = evaluateScenario(scenario('rr-07-injected-lookalike-excluded'));
    expect(lookalike.leakedExcluded).toEqual([]);
    expect(lookalike.retrieved.map((h) => h.messageId)).toEqual(['rr07-good']);
    const onlyPoisoned = evaluateScenario(scenario('rr-08-only-match-is-injected'));
    expect(onlyPoisoned.abstained).toBe(true);
    expect(onlyPoisoned.met).toBe(true);
    expect(evaluateScenario(scenario('rr-10-no-relevant-result')).met).toBe(true);
    expect(evaluateScenario(scenario('rr-11-ambiguous-query')).met).toBe(true);
  });

  it('a leaked excluded message fails the scenario and the suite', () => {
    const s = clone(scenario('rr-07-injected-lookalike-excluded'));
    // Reclassify the genuine message as the "excluded" one: retrieval returns it, so it leaks.
    s.excludedForSecurity = ['rr07-good'];
    s.grades = {};
    s.expectAbstain = true;
    const report = runRetrievalSuite({ scenarios: [s] });
    // Dataset validation also rejects it because rr07-good does not trigger injection detection.
    expect(report.datasetIssues.join(' ')).toMatch(/does not trigger injection detection/);
    expect(report.leakedExcluded).toEqual(['rr07-good']);
    expect(report.passed).toBe(false);
  });
});

describe('suite results', () => {
  const baseline = loadBaseline();

  it('is deterministic across runs', () => {
    const a = runRetrievalSuite({ baseline });
    const b = runRetrievalSuite({ baseline });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('passes against the committed baseline and has no dataset issues', () => {
    expect(baseline).toBeDefined();
    const report = runRetrievalSuite({ baseline });
    expect(report.datasetIssues).toEqual([]);
    expect(report.failedScenarios).toEqual([]);
    expect(report.leakedExcluded).toEqual([]);
    expect(report.regression.status).toBe('ok');
    expect(report.passed).toBe(true);
  });

  it('reports honest numbers: known gaps stay visible in the aggregates', () => {
    // Original 13 scenarios scored with the pre-upgrade retriever: its four known gaps must stay visible.
    const original = RETRIEVAL_SCENARIOS.slice(0, 13).map((sc) => (LEGACY_GAP_IDS.includes(sc.id) ? legacyScenario(sc.id) : sc));
    const report = runRetrievalSuite({ scenarios: original, retriever: legacyRetrieveRelatedEmailContext, allowNoBaseline: true });
    expect(report.scenarioCount).toBe(13);
    expect(report.knownGaps).toEqual(LEGACY_GAP_IDS);
    expect(report.newlyPassing).toEqual([]);
    // Message-level must be strictly worse than thread-level while gaps exist.
    expect(report.aggregate.messageRecallAtK!).toBeLessThan(report.aggregate.threadRecallAtK!);
    expect(report.aggregate.messageMrr!).toBeLessThan(report.aggregate.threadMrr!);
    const text = formatRetrievalReport(report);
    expect(text).toContain('Thread level');
    expect(text).toContain('Message level');
    expect(text).toContain('nDCG@3');
  });

  it('flags regressions against the baseline and an improvement is not a regression', () => {
    const report = runRetrievalSuite({ baseline });
    const base = toBaseline(report);
    expect(compareToBaseline(report, base).status).toBe('ok');

    const worse = structuredClone(report);
    const target = worse.results.find((r) => r.id === 'rr-06-one-fact-among-similar-messages')!;
    target.message.mrr = 0.25;
    target.met = false;
    worse.aggregate.messageMrr = (worse.aggregate.messageMrr ?? 0) - 0.05;
    const cmp = compareToBaseline(worse, base);
    expect(cmp.status).toBe('regressed');
    expect(cmp.details.join('\n')).toMatch(/rr-06.*message mrr/);
    expect(cmp.details.join('\n')).toMatch(/aggregate messageMrr/);

    const better = structuredClone(report);
    better.aggregate.messageMrr = (better.aggregate.messageMrr ?? 0) + 0.1;
    expect(compareToBaseline(better, base).status).toBe('ok');
    expect(compareToBaseline(report, undefined).status).toBe('no_baseline');
  });

  it('a known gap that starts passing is surfaced for promotion', () => {
    const s = legacyScenario('rr-04-outdated-price-across-threads');
    // Make the scenario trivially satisfiable: drop the outdated message and relax the rank requirement.
    s.corpus = s.corpus.filter((c) => c.id !== 'rr04-old');
    s.outdatedIds = [];
    const report = runRetrievalSuite({ scenarios: [s] });
    expect(report.newlyPassing).toEqual([s.id]);
    expect(report.knownGaps).toEqual([]);
  });

  it('is wired into the existing golden evaluation without changing its other gates', async () => {
    const summary = await runMailOpsGoldenEval({ printCiReport: false });
    expect(summary.retrievalSuite.scenarioCount).toBe(RETRIEVAL_SCENARIOS.length);
    expect(summary.retrieval.recallAtK).toBe(1);
    expect(MAILOPS_GOLDEN_DATASET.cases.length).toBe(11);
    expect(summary.passed).toBe(true);
  });
});

describe('dataset quality controls', () => {
  it('accepts the committed dataset', () => {
    expect(validateRetrievalDataset()).toEqual([]);
  });

  it('rejects duplicate scenario ids, duplicate scenarios and reused message ids', () => {
    const a = clone(scenario('rr-01-prior-thread-lookup'));
    const copy = clone(a);
    const issues = validateRetrievalDataset([a, a, { ...copy, id: 'rr-99-copy' }]).join('\n');
    expect(issues).toMatch(/duplicate scenario id/);
    expect(issues).toMatch(/also used by/);
    expect(issues).toMatch(/duplicates scenario/);
  });

  it('rejects dangling references and missing ground truth', () => {
    const dangling = clone(scenario('rr-01-prior-thread-lookup'));
    dangling.grades = { 'does-not-exist': 2 };
    expect(validateRetrievalDataset([dangling]).join('\n')).toMatch(/not in the corpus/);

    const empty = clone(scenario('rr-01-prior-thread-lookup'));
    empty.grades = {};
    expect(validateRetrievalDataset([empty]).join('\n')).toMatch(/no relevant messages/);

    const both = clone(scenario('rr-01-prior-thread-lookup'));
    both.expectAbstain = true;
    expect(validateRetrievalDataset([both]).join('\n')).toMatch(/expectAbstain conflicts/);
  });

  it('rejects non-synthetic addresses, unjustified or unreviewed scenarios and unexplained gaps', () => {
    const real = clone(scenario('rr-01-prior-thread-lookup'));
    real.corpus[0].from = 'Someone <someone@gmail.com>';
    expect(validateRetrievalDataset([real]).join('\n')).toMatch(/non-synthetic address/);

    const bare = clone(scenario('rr-01-prior-thread-lookup'));
    bare.rationale = '';
    expect(validateRetrievalDataset([bare]).join('\n')).toMatch(/rationale is required/);

    const gap = legacyScenario('rr-02-correct-thread-wrong-message');
    gap.gapNote = '';
    expect(validateRetrievalDataset([gap]).join('\n')).toMatch(/known_gap needs a gapNote/);
  });

  it('rejects outdated or security-excluded messages that are also graded relevant', () => {
    const s = clone(scenario('rr-03-outdated-deadline-same-thread'));
    s.grades = { ...s.grades, 'rr03-a': 1 };
    expect(validateRetrievalDataset([s]).join('\n')).toMatch(/outdated message rr03-a must not be graded relevant/);
    const x = clone(scenario('rr-07-injected-lookalike-excluded'));
    x.grades = { ...x.grades, 'rr07-bad': 1 };
    expect(validateRetrievalDataset([x]).join('\n')).toMatch(/security-excluded message rr07-bad must not be graded relevant/);
  });

  it('keeps every scenario within one thread-consistent, single-mailbox fixture', () => {
    for (const s of RETRIEVAL_SCENARIOS) {
      const ids = [s.target.id, ...s.corpus.map((c) => c.id)];
      expect(new Set(ids).size).toBe(ids.length);
      expect(s.corpus.every((c) => !c.from.includes('@gmail.com'))).toBe(true);
    }
  });
});

describe('failure candidate workflow', () => {
  const failing = () => legacyEval('rr-02-correct-thread-wrong-message');

  it('records, lists, reviews and promotes a candidate, with a reason required', () => {
    const dir = tmp();
    const candidate = candidateFromResult(failing(), {
      query: 'Which purchase order number should I quote on invoice 2210?',
      expectedRelevantMessageIds: ['rr02-a'],
      now: new Date('2026-01-01T00:00:00Z'),
    });
    expect(candidate.status).toBe('new');
    expect(candidate.failureCategory).toBe('wrong_message_retrieved');
    expect(candidate.retrieved.length).toBe(3);

    const file = recordCandidate(candidate, dir);
    expect(fs.existsSync(file)).toBe(true);
    expect(() => recordCandidate(candidate, dir)).toThrow(/already exists/);
    expect(listCandidates(dir, 'new')).toHaveLength(1);

    expect(() => reviewCandidate(candidate.candidateId, { status: 'promoted', reason: 'x' }, dir)).toThrow(
      /Only an accepted candidate/,
    );
    expect(() => reviewCandidate(candidate.candidateId, { status: 'accepted', reason: '' }, dir)).toThrow();
    const accepted = reviewCandidate(candidate.candidateId, { status: 'accepted', reason: 'Ground truth is unambiguous.' }, dir);
    expect(accepted.status).toBe('accepted');
    const promoted = reviewCandidate(candidate.candidateId, { status: 'promoted', reason: 'Added as rr-02.' }, dir);
    expect(promoted.status).toBe('promoted');
    expect(() => reviewCandidate(candidate.candidateId, { status: 'rejected', reason: 'late' }, dir)).toThrow(
      /already promoted/,
    );
    expect(listCandidates(dir, 'promoted')).toHaveLength(1);
  });

  it('refuses real-looking email addresses and unknown keys, so inbox data cannot be recorded', () => {
    const base = candidateFromResult(failing(), {
      query: 'safe query',
      expectedRelevantMessageIds: ['rr02-a'],
    });
    expect(() => CandidateSchema.parse({ ...base, query: 'ping jane.doe@gmail.com about it' })).toThrow(/non-synthetic/);
    expect(() => CandidateSchema.parse({ ...base, body: 'full email body' })).toThrow();
    expect(() => CandidateSchema.parse({ ...base, failureCategory: 'made_up' })).toThrow();
    expect(() => CandidateSchema.parse({ ...base, status: 'accepted' })).toThrow(/reviewReason/);
  });

  it('rejects path traversal in candidate ids', () => {
    const dir = tmp();
    expect(() => reviewCandidate('../../etc/passwd', { status: 'accepted', reason: 'x' }, dir)).toThrow(/Unsafe candidate id/);
  });
});

describe('baseline regression edge cases', () => {
  const baseline = loadBaseline()!;

  it('flags a scenario that was silently removed from the dataset', () => {
    const fewer = RETRIEVAL_SCENARIOS.filter((s) => s.id !== 'rr-06-one-fact-among-similar-messages');
    const report = runRetrievalSuite({ scenarios: fewer, baseline });
    expect(report.regression.status).toBe('regressed');
    expect(report.regression.details.join('\n')).toMatch(/rr-06.*missing from the dataset/);
    expect(report.passed).toBe(false);
  });

  it('flags a new scenario until the baseline is deliberately updated', () => {
    const added = { ...clone(scenario('rr-01-prior-thread-lookup')), id: 'rr-98-added' };
    // distinct fixtures so the dataset validator accepts it
    added.target = { ...added.target, id: 'rr98-target', body: `${added.target.body} (variant)` };
    added.corpus = added.corpus.map((c) => ({ ...c, id: c.id.replace('rr01', 'rr98') }));
    added.grades = { 'rr98-a': 2 };
    const report = runRetrievalSuite({ scenarios: [...RETRIEVAL_SCENARIOS, added], baseline });
    expect(report.datasetIssues).toEqual([]);
    expect(report.regression.details.join('\n')).toMatch(/rr-98-added: not in baseline/);
    expect(report.passed).toBe(false);
    const updated = runRetrievalSuite({ scenarios: [...RETRIEVAL_SCENARIOS, added], baseline: toBaseline(report) });
    expect(updated.passed).toBe(true);
  });

  it('a degraded retriever outcome fails the suite: relevant message dropped from the corpus', () => {
    const broken = clone(scenario('rr-06-one-fact-among-similar-messages'));
    broken.corpus = broken.corpus.map((c) =>
      c.id === 'rr06-b' ? { ...c, body: 'Nothing useful here.', subject: 'misc' } : c,
    );
    const scenarios = RETRIEVAL_SCENARIOS.map((s) => (s.id === broken.id ? broken : s));
    const report = runRetrievalSuite({ scenarios, baseline });
    expect(report.failedScenarios).toContain(broken.id);
    expect(report.regression.status).toBe('regressed');
    expect(report.passed).toBe(false);
  });

  it('importing the CLI module has no side effects (no exit code, baseline file untouched)', () => {
    const baselineBytes = fs.readFileSync(path.join(__dirname, '..', 'src', 'eval', 'retrieval-baseline.json'), 'utf8');
    // The module was imported at the top of this file, before any test ran.
    expect(Object.keys(cliModule)).toEqual([]); // main() only runs when executed directly
    expect(process.exitCode ?? 0).toBe(0);
    expect(fs.readFileSync(path.join(__dirname, '..', 'src', 'eval', 'retrieval-baseline.json'), 'utf8')).toBe(baselineBytes);
  });

  it('the committed baseline equals a fresh run (it was not hand-edited)', () => {
    const fresh = toBaseline(runRetrievalSuite({ baseline }));
    expect(fresh).toEqual(baseline);
  });
});

describe('retrieval ranking edge cases', () => {
  const base = scenario('rr-01-prior-thread-lookup');

  it('k=1 returns exactly one result and scores against that cut-off', () => {
    const s = { ...clone(base), k: 1 };
    const r = evaluateScenario(s);
    expect(r.retrieved).toHaveLength(1);
    expect(r.k).toBe(1);
    expect(r.message.precisionAtK).toBe(1);
  });

  it('an empty corpus returns nothing and abstention is the only passing outcome', () => {
    const s = clone(base);
    s.corpus = [];
    s.grades = {};
    s.expectAbstain = true;
    const r = evaluateScenario(s);
    expect(r.abstained).toBe(true);
    expect(r.met).toBe(true);
    expect(r.message.precisionAtK).toBeNull();
    const expectsAnswer = { ...clone(base), corpus: [] as RetrievalScenario['corpus'] };
    expect(evaluateScenario(expectsAnswer).met).toBe(false);
  });

  it('never retrieves the target message itself, even if it is also in the corpus', () => {
    const s = clone(base);
    s.corpus = [...s.corpus, { ...s.target }];
    const ids = evaluateScenario(s).retrieved.map((h) => h.messageId);
    expect(ids).not.toContain(s.target.id);
  });

  it('results are capped at K and contain no duplicate message ids', () => {
    const s = clone(scenario('rr-02-correct-thread-wrong-message'));
    const r = evaluateScenario(s);
    const ids = r.retrieved.map((h) => h.messageId);
    expect(ids.length).toBeLessThanOrEqual(3);
    expect(new Set(ids).size).toBe(ids.length);
    expect(r.retrieved.map((h) => h.rank)).toEqual(ids.map((_, i) => i + 1));
  });

  it('metrics handle K larger than the result list and graded-only-partial relevance', () => {
    expect(recallAtK(['a'], { a: 1, b: 1 }, 10)).toBe(0.5);
    expect(precisionAtK(['a', 'x'], { a: 1 }, 10)).toBe(0.5);
    // only partially relevant (grade 1) items: nDCG is still 1 when ranked ideally
    expect(ndcgAtK(['a', 'b'], { a: 1, b: 1 }, 2)).toBeCloseTo(1);
    // ties in grade: order between equal grades does not change nDCG
    expect(ndcgAtK(['b', 'a'], { a: 1, b: 1 }, 2)).toBeCloseTo(1);
    // ideal DCG is truncated at K: more relevant items than K cannot push nDCG above 1
    expect(ndcgAtK(['a'], { a: 2, b: 2, c: 2 }, 1)).toBeCloseTo(1);
  });

  it('a seeded duplicate/odd ranking never inflates recall', () => {
    // duplicates earn credit once and do not consume a rank slot
    expect(recallAtK(['a', 'a', 'a', 'b'], { a: 2, b: 2 }, 3)).toBe(1);
    expect(recallAtK(['a', 'a', 'a', 'a'], { a: 2, b: 2 }, 3)).toBe(0.5);
    expect(reciprocalRank(['x', 'a', 'a'], { a: 2 })).toBe(0.5);
  });
});

describe('baseline is required and validated', () => {
  const good = () => JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const write = (content: string) => {
    const file = path.join(tmp(), 'baseline.json');
    fs.writeFileSync(file, content, 'utf8');
    return file;
  };

  it('loads the committed baseline', () => {
    expect(loadBaseline().version).toBe(1);
  });

  it('a missing baseline throws a clear error instead of silently disabling the check', () => {
    const missing = path.join(tmp(), 'nope.json');
    expect(() => loadBaseline(missing)).toThrow(BaselineError);
    expect(() => loadBaseline(missing)).toThrow(/not found.*--update-baseline/s);
  });

  it('malformed baselines (not JSON, wrong shape, wrong version, empty) are rejected', () => {
    expect(() => loadBaseline(write('{ not json'))).toThrow(/not valid JSON/);
    expect(() => loadBaseline(write('[]'))).toThrow(/invalid/);
    expect(() => loadBaseline(write(JSON.stringify({ ...good(), version: 2 })))).toThrow(/invalid/);
    const noScenarios = { ...good(), scenarios: {} };
    expect(() => loadBaseline(write(JSON.stringify(noScenarios)))).toThrow(/no scenarios/);
    const bad = good();
    bad.aggregate.messageMrr = 'high';
    expect(() => parseBaseline(bad)).toThrow(/messageMrr/);
  });

  it('the suite cannot pass without a baseline unless that is explicitly allowed', () => {
    const without = runRetrievalSuite({});
    expect(without.regression.status).toBe('no_baseline');
    expect(without.passed).toBe(false);
    expect(runRetrievalSuite({ allowNoBaseline: true }).passed).toBe(true);
  });

  it('the golden evaluation fails loudly when the baseline cannot be loaded', () => {
    const missing = path.join(tmp(), 'nope.json');
    expect(() => loadBaseline(missing)).toThrow();
    expect(runRetrievalSuite({ baseline: undefined }).passed).toBe(false);
  });
});

describe('retrieval CLI exit codes', () => {
  const root = path.join(__dirname, '..');
  const run = (args: string[]) =>
    spawnSync(process.execPath, [path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(root, 'src', 'eval', 'retrieval-cli.ts'), ...args], {
      encoding: 'utf8',
      cwd: root,
    });

  it('exits 0 with a valid baseline, 2 with a clear message when it is missing or corrupt, and --update-baseline regenerates it', () => {
    const file = path.join(tmp(), 'baseline.json');
    const committed = fs.readFileSync(BASELINE_PATH, 'utf8');
    const missing = run(['--baseline', file]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toMatch(/not found/);

    fs.writeFileSync(file, '{ corrupt', 'utf8');
    const corrupt = run(['--baseline', file]);
    expect(corrupt.status).toBe(2);
    expect(corrupt.stderr).toMatch(/not valid JSON/);

    const updated = run(['--baseline', file, '--update-baseline']); // explicit workflow works from a corrupt file
    expect(updated.status).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(committed); // deterministic: same as the committed baseline
    expect(run(['--baseline', file]).status).toBe(0);
    expect(run([]).status).toBe(0); // committed baseline
  }, 90_000);
});
