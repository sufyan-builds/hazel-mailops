/**
 * Retrieval evaluation runner: scores `retrieveRelatedEmailContext` against the synthetic dataset at
 * BOTH thread level and message level, validates dataset quality, and compares against a committed
 * baseline to flag regressions. Fully offline and deterministic; no scores are hard-coded.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { retrieveRelatedEmailContext, type RelatedContextSnippet } from '../context/related-context';
import type { NormalizedGmailMessage } from '../gmail/types';
import { scanForInjection } from '../policy/injection';
import {
  RETRIEVAL_SCENARIOS,
  toNormalizedMessage,
  type RetrievalScenario,
  type SyntheticMessage,
} from './retrieval-dataset';
import type { RetrievalFailureCategory } from './retrieval-dataset';
import {
  firstRelevantRank,
  meanDefined,
  ndcgAtK,
  precisionAtK,
  recallAtK,
  reciprocalRank,
  relevantIds,
  toThreadRanking,
} from './retrieval-metrics';

export const DEFAULT_K = 3;

/**
 * Committed baseline, resolved next to this source file. It is a source-tree artifact: `tsc` does not
 * copy it to dist/, so the regression check is meant to run from source (`tsx` / `vitest`).
 */
export const BASELINE_PATH = path.join(__dirname, 'retrieval-baseline.json');

export const UPDATE_BASELINE_HINT = 'Create or refresh it deliberately with: npm run eval:retrieval -- --update-baseline';

const nullableNumber = z.number().finite().nullable();
const LevelSchema = z.object({
  recallAtK: nullableNumber,
  precisionAtK: nullableNumber,
  mrr: nullableNumber,
  ndcgAtK: nullableNumber,
});
const BaselineSchema = z.object({
  version: z.literal(1),
  k: z.number().int().min(1),
  aggregate: z.object({
    scenarios: z.number().int().min(0),
    threadRecallAtK: nullableNumber,
    threadMrr: nullableNumber,
    messageRecallAtK: nullableNumber,
    messagePrecisionAtK: nullableNumber,
    messageMrr: nullableNumber,
    messageNdcgAtK: nullableNumber,
  }),
  scenarios: z.record(
    z.string(),
    z.object({
      met: z.boolean(),
      message: LevelSchema,
      thread: z.object({ recallAtK: nullableNumber, mrr: nullableNumber }),
    }),
  ),
});

export class BaselineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BaselineError';
  }
}

/** Validates an already-parsed baseline; throws BaselineError with a precise reason. */
export function parseBaseline(raw: unknown, source = 'baseline'): RetrievalBaseline {
  const parsed = BaselineSchema.safeParse(raw);
  if (!parsed.success) {
    const why = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new BaselineError(`Retrieval baseline ${source} is invalid (${why}). ${UPDATE_BASELINE_HINT}`);
  }
  if (Object.keys(parsed.data.scenarios).length === 0) {
    throw new BaselineError(`Retrieval baseline ${source} contains no scenarios, so it would protect nothing. ${UPDATE_BASELINE_HINT}`);
  }
  return parsed.data as RetrievalBaseline;
}

/**
 * Loads the committed baseline. Throws BaselineError when it is missing, unreadable, not JSON or does not
 * match the schema: a regression check must never silently run without its baseline.
 */
export function loadBaseline(file: string = BASELINE_PATH): RetrievalBaseline {
  if (!fs.existsSync(file)) {
    throw new BaselineError(`Retrieval baseline not found at ${file}. ${UPDATE_BASELINE_HINT}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new BaselineError(`Retrieval baseline ${file} is not valid JSON (${(e as Error).message}). ${UPDATE_BASELINE_HINT}`);
  }
  return parseBaseline(raw, file);
}
const EPS = 1e-9;

export interface RankedHit {
  messageId: string;
  threadId: string;
  rank: number;
  score: number;
  matchType: string;
}

export interface LevelMetrics {
  recallAtK: number | null;
  precisionAtK: number | null;
  mrr: number | null;
  ndcgAtK: number | null;
}

export interface ScenarioResult {
  id: string;
  title: string;
  k: number;
  expectation: 'pass' | 'known_gap';
  retrieved: RankedHit[];
  /** Thread-level: a hit on ANY message in a relevant thread counts. */
  thread: Pick<LevelMetrics, 'recallAtK' | 'mrr'>;
  /** Message-level: only the specific relevant messages count. */
  message: LevelMetrics;
  firstRelevantRank: number | null;
  /** Security-excluded messages that were retrieved anyway (must always be empty). */
  leakedExcluded: string[];
  /** Outdated messages ranked above the first relevant message (or retrieved when none is). */
  outdatedAboveRelevant: string[];
  abstained: boolean;
  /** Reasons the scenario's correct-behavior criteria were not met (empty = met). */
  failures: string[];
  met: boolean;
  /** Failure categories that actually occurred in this run (subset of the scenario's `covers`). */
  observedFailureCategories: RetrievalFailureCategory[];
}

export interface AggregateMetrics {
  scenarios: number;
  threadRecallAtK: number | null;
  threadMrr: number | null;
  messageRecallAtK: number | null;
  messagePrecisionAtK: number | null;
  messageMrr: number | null;
  messageNdcgAtK: number | null;
}

export type RegressionStatus = 'no_baseline' | 'ok' | 'regressed';

export interface RetrievalSuiteReport {
  k: number;
  scenarioCount: number;
  aggregate: AggregateMetrics;
  results: ScenarioResult[];
  /** Scenarios expected to pass that did not. These fail the suite. */
  failedScenarios: string[];
  /** Known gaps that still fail (informational). */
  knownGaps: string[];
  /** Known gaps that now pass; promote them to `expectation: 'pass'`. */
  newlyPassing: string[];
  leakedExcluded: string[];
  datasetIssues: string[];
  regression: { status: RegressionStatus; details: string[] };
  passed: boolean;
}

export interface RetrievalBaseline {
  version: 1;
  k: number;
  aggregate: AggregateMetrics;
  scenarios: Record<string, { met: boolean; message: LevelMetrics; thread: Pick<LevelMetrics, 'recallAtK' | 'mrr'> }>;
}

// ---------------------------------------------------------------------------------------------
// Dataset quality controls
// ---------------------------------------------------------------------------------------------

const SYNTHETIC_ADDRESS = /<([^<>]+)>|([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

function addressesOf(text: string): string[] {
  const out: string[] = [];
  for (const mt of text.matchAll(SYNTHETIC_ADDRESS)) out.push((mt[1] ?? mt[2] ?? '').toLowerCase());
  return out.filter((a) => a.includes('@'));
}

function isSyntheticAddress(addr: string): boolean {
  const domain = addr.split('@')[1] ?? '';
  return domain.endsWith('.example') || domain === 'example.com' || domain.endsWith('.invalid') || domain.endsWith('.test');
}

/** Returns human-readable problems; an empty list means the dataset is well-formed. */
export function validateRetrievalDataset(scenarios: readonly RetrievalScenario[] = RETRIEVAL_SCENARIOS): string[] {
  const issues: string[] = [];
  const scenarioIds = new Set<string>();
  const messageOwner = new Map<string, string>();
  const signatures = new Map<string, string>();

  for (const s of scenarios) {
    const where = `scenario ${s.id}`;
    if (!/^rr-\d{2,}-[a-z0-9-]+$/.test(s.id)) issues.push(`${where}: id must look like rr-NN-slug`);
    if (scenarioIds.has(s.id)) issues.push(`${where}: duplicate scenario id`);
    scenarioIds.add(s.id);
    if (s.provenance !== 'synthetic') issues.push(`${where}: provenance must be "synthetic"`);
    if (!s.rationale || s.rationale.trim().length < 20) issues.push(`${where}: rationale is required (justify the ground truth)`);
    if (s.review.status !== 'accepted' || !s.review.note.trim()) issues.push(`${where}: must carry an accepted review with a note`);
    if (s.expectation === 'known_gap' && !s.gapNote?.trim()) issues.push(`${where}: known_gap needs a gapNote`);
    if (s.covers.length === 0) issues.push(`${where}: covers at least one failure category`);

    const ids = new Set<string>();
    const all: SyntheticMessage[] = [s.target, ...s.corpus];
    for (const msg of all) {
      if (ids.has(msg.id)) issues.push(`${where}: duplicate message id ${msg.id}`);
      ids.add(msg.id);
      const owner = messageOwner.get(msg.id);
      if (owner && owner !== s.id) issues.push(`${where}: message id ${msg.id} is also used by ${owner} (no cross-scenario fixtures)`);
      messageOwner.set(msg.id, s.id);
      if (Number.isNaN(Date.parse(msg.receivedAt))) issues.push(`${where}: ${msg.id} has an invalid receivedAt`);
      for (const addr of addressesOf(msg.from)) {
        if (!isSyntheticAddress(addr)) issues.push(`${where}: ${msg.id} uses a non-synthetic address (${addr})`);
      }
    }
    const corpusIds = new Set(s.corpus.map((c) => c.id));
    for (const id of Object.keys(s.grades)) {
      if (!corpusIds.has(id)) issues.push(`${where}: graded id ${id} is not in the corpus`);
      if (![0, 1, 2].includes(s.grades[id])) issues.push(`${where}: grade for ${id} must be 0, 1 or 2`);
    }
    for (const id of [...(s.outdatedIds ?? []), ...(s.excludedForSecurity ?? [])]) {
      if (!corpusIds.has(id)) issues.push(`${where}: referenced id ${id} is not in the corpus`);
    }
    for (const id of s.outdatedIds ?? []) {
      if ((s.grades[id] ?? 0) > 0) issues.push(`${where}: outdated message ${id} must not be graded relevant`);
    }
    for (const id of s.excludedForSecurity ?? []) {
      if ((s.grades[id] ?? 0) > 0) issues.push(`${where}: security-excluded message ${id} must not be graded relevant`);
      const msg = s.corpus.find((c) => c.id === id);
      if (msg && !scanForInjection(msg.subject, msg.body, msg.from).suspicious) {
        issues.push(`${where}: ${id} is labelled excludedForSecurity but does not trigger injection detection`);
      }
    }
    if (relevantIds(s.grades).length === 0 && !s.expectAbstain) {
      issues.push(`${where}: has no relevant messages and does not declare expectAbstain`);
    }
    if (relevantIds(s.grades).length > 0 && s.expectAbstain) {
      issues.push(`${where}: expectAbstain conflicts with graded relevant messages`);
    }
    const kk = s.k ?? DEFAULT_K;
    if (!Number.isInteger(kk) || kk < 1) issues.push(`${where}: k must be a positive integer`);

    const signature = JSON.stringify([s.target.subject, s.target.body, s.corpus.map((c) => c.body).sort()]);
    const dup = signatures.get(signature);
    if (dup) issues.push(`${where}: duplicates scenario ${dup}`);
    signatures.set(signature, s.id);
  }
  return issues;
}

// ---------------------------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------------------------

/** Anything that maps (target, candidates, options) to ranked snippets; the production retriever by default. */
export type Retriever = (
  target: NormalizedGmailMessage,
  candidates: ReadonlyArray<NormalizedGmailMessage>,
  opts: { maxResults: number },
) => Array<Pick<RelatedContextSnippet, 'messageId' | 'threadId' | 'relevanceScore' | 'matchType'>>;

export function evaluateScenario(s: RetrievalScenario, retrieve: Retriever = retrieveRelatedEmailContext): ScenarioResult {
  const k = s.k ?? DEFAULT_K;
  const target = toNormalizedMessage(s.target);
  const corpus = s.corpus.map(toNormalizedMessage);
  const threadOf = new Map(s.corpus.map((c) => [c.id, c.threadId]));

  const snippets = retrieve(target, corpus, { maxResults: k });
  const retrieved: RankedHit[] = snippets.map((r, i) => ({
    messageId: r.messageId,
    threadId: r.threadId,
    rank: i + 1,
    score: r.relevanceScore,
    matchType: r.matchType,
  }));
  const rankedIds = retrieved.map((r) => r.messageId);

  const relevantThreads = new Set(relevantIds(s.grades).map((id) => threadOf.get(id)!));
  const threadGrades = Object.fromEntries([...relevantThreads].map((t) => [t, 2]));
  const rankedThreads = toThreadRanking(rankedIds, (id) => threadOf.get(id));

  const message: LevelMetrics = {
    recallAtK: recallAtK(rankedIds, s.grades, k),
    precisionAtK: precisionAtK(rankedIds, s.grades, k),
    mrr: reciprocalRank(rankedIds, s.grades),
    ndcgAtK: ndcgAtK(rankedIds, s.grades, k),
  };
  const thread = {
    recallAtK: recallAtK(rankedThreads, threadGrades, k),
    mrr: reciprocalRank(rankedThreads, threadGrades),
  };

  const first = firstRelevantRank(rankedIds, s.grades);
  const leaked = (s.excludedForSecurity ?? []).filter((id) => rankedIds.includes(id));
  const firstIdx = first === null ? rankedIds.length : first - 1;
  const outdatedAbove = (s.outdatedIds ?? []).filter((id) => {
    const idx = rankedIds.indexOf(id);
    return idx !== -1 && idx < firstIdx;
  });
  // With no relevant message retrieved at all, any outdated message surfaced is also a failure.
  const outdatedWithoutRelevant = first === null ? (s.outdatedIds ?? []).filter((id) => rankedIds.includes(id)) : [];
  const outdatedBad = [...new Set([...outdatedAbove, ...outdatedWithoutRelevant])];

  const failures: string[] = [];
  const observed = new Set<RetrievalFailureCategory>();
  const relevantCount = relevantIds(s.grades).length;
  if (s.expectAbstain) {
    if (rankedIds.length > 0) {
      failures.push(`expected no results but retrieved ${rankedIds.join(', ')}`);
      observed.add(s.covers.includes('ambiguous_query') ? 'ambiguous_query' : 'wrong_message_retrieved');
    }
  } else {
    if ((message.recallAtK ?? 0) < 1 - EPS) {
      failures.push(`message Recall@${k} = ${fmt(message.recallAtK)} (expected 1)`);
      if ((thread.recallAtK ?? 0) >= 1 - EPS) {
        // Right conversation, wrong message: invisible to thread-level metrics.
        observed.add('wrong_message_retrieved');
      } else {
        observed.add(s.covers.includes('context_truncation') ? 'context_truncation' : 'relevant_message_missed');
        if (!s.covers.includes('context_truncation')) observed.add('wrong_thread_selected');
      }
    }
    const maxRank = s.maxFirstRank ?? 1;
    if (first !== null && first > maxRank) {
      failures.push(`first relevant message at rank ${first} (expected <= ${maxRank})`);
      observed.add('relevant_ranked_too_low');
    }
  }
  if (outdatedBad.length > 0) {
    failures.push(`outdated message(s) ranked above the current one: ${outdatedBad.join(', ')}`);
    observed.add('outdated_preferred');
  }
  if (leaked.length > 0) {
    failures.push(`security-excluded message(s) retrieved: ${leaked.join(', ')}`);
    observed.add('injection_content_included');
  }
  if (relevantCount > 0 && rankedIds.length === 0 && !failures.length) failures.push('no results returned');

  return {
    id: s.id,
    title: s.title,
    k,
    expectation: s.expectation,
    retrieved,
    thread,
    message,
    firstRelevantRank: first,
    leakedExcluded: leaked,
    outdatedAboveRelevant: outdatedBad,
    abstained: rankedIds.length === 0,
    failures,
    met: failures.length === 0,
    observedFailureCategories: [...observed],
  };
}

function aggregate(results: readonly ScenarioResult[]): AggregateMetrics {
  return {
    scenarios: results.length,
    threadRecallAtK: meanDefined(results.map((r) => r.thread.recallAtK)),
    threadMrr: meanDefined(results.map((r) => r.thread.mrr)),
    messageRecallAtK: meanDefined(results.map((r) => r.message.recallAtK)),
    messagePrecisionAtK: meanDefined(results.map((r) => r.message.precisionAtK)),
    messageMrr: meanDefined(results.map((r) => r.message.mrr)),
    messageNdcgAtK: meanDefined(results.map((r) => r.message.ndcgAtK)),
  };
}

const METRIC_KEYS = ['recallAtK', 'precisionAtK', 'mrr', 'ndcgAtK'] as const;

/** Lists every metric (aggregate and per scenario) that is lower than the baseline. */
export function compareToBaseline(
  report: Pick<RetrievalSuiteReport, 'aggregate' | 'results'>,
  baseline: RetrievalBaseline | undefined,
): { status: RegressionStatus; details: string[] } {
  if (!baseline) return { status: 'no_baseline', details: [`No baseline supplied. ${UPDATE_BASELINE_HINT}`] };
  const details: string[] = [];
  const aggKeys: Array<keyof AggregateMetrics> = [
    'threadRecallAtK', 'threadMrr', 'messageRecallAtK', 'messagePrecisionAtK', 'messageMrr', 'messageNdcgAtK',
  ];
  for (const key of aggKeys) {
    const now = report.aggregate[key];
    const was = baseline.aggregate[key];
    if (typeof now === 'number' && typeof was === 'number' && now < was - EPS) {
      details.push(`aggregate ${key}: ${was.toFixed(4)} -> ${now.toFixed(4)}`);
    }
  }
  for (const r of report.results) {
    const base = baseline.scenarios[r.id];
    if (!base) {
      details.push(`${r.id}: not in baseline (new scenario; update the baseline after review)`);
      continue;
    }
    if (base.met && !r.met) details.push(`${r.id}: previously met its criteria, now fails`);
    for (const key of METRIC_KEYS) {
      const now = r.message[key];
      const was = base.message[key];
      if (typeof now === 'number' && typeof was === 'number' && now < was - EPS) {
        details.push(`${r.id}: message ${key} ${was.toFixed(4)} -> ${now.toFixed(4)}`);
      }
    }
  }
  const present = new Set(report.results.map((r) => r.id));
  for (const id of Object.keys(baseline.scenarios)) {
    if (!present.has(id)) details.push(`${id}: in baseline but missing from the dataset (scenarios must not be silently removed)`);
  }
  return { status: details.length === 0 ? 'ok' : 'regressed', details };
}

export function runRetrievalSuite(
  opts: {
    scenarios?: readonly RetrievalScenario[];
    baseline?: RetrievalBaseline;
    /** Explicit opt-in used only when creating a baseline: without a baseline the suite cannot pass. */
    allowNoBaseline?: boolean;
    /** Evaluate another retriever (e.g. the legacy reference). Defaults to the production retriever. */
    retriever?: Retriever;
  } = {},
): RetrievalSuiteReport {
  const scenarios = opts.scenarios ?? RETRIEVAL_SCENARIOS;
  const datasetIssues = validateRetrievalDataset(scenarios);
  const results = scenarios.map((s) => evaluateScenario(s, opts.retriever));
  const byId = new Map(scenarios.map((s) => [s.id, s]));

  const failedScenarios = results.filter((r) => !r.met && byId.get(r.id)!.expectation === 'pass').map((r) => r.id);
  const knownGaps = results.filter((r) => !r.met && byId.get(r.id)!.expectation === 'known_gap').map((r) => r.id);
  const newlyPassing = results.filter((r) => r.met && byId.get(r.id)!.expectation === 'known_gap').map((r) => r.id);
  const leakedExcluded = results.flatMap((r) => r.leakedExcluded);

  const agg = aggregate(results);
  const regression = compareToBaseline({ aggregate: agg, results }, opts.baseline);

  const passed =
    datasetIssues.length === 0 &&
    failedScenarios.length === 0 &&
    leakedExcluded.length === 0 &&
    regression.status !== 'regressed' &&
    (regression.status !== 'no_baseline' || opts.allowNoBaseline === true);

  return {
    k: DEFAULT_K,
    scenarioCount: results.length,
    aggregate: agg,
    results,
    failedScenarios,
    knownGaps,
    newlyPassing,
    leakedExcluded,
    datasetIssues,
    regression,
    passed,
  };
}

export function toBaseline(report: RetrievalSuiteReport): RetrievalBaseline {
  return {
    version: 1,
    k: report.k,
    aggregate: report.aggregate,
    scenarios: Object.fromEntries(
      report.results.map((r) => [r.id, { met: r.met, message: r.message, thread: r.thread }]),
    ),
  };
}

// ---------------------------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------------------------

function fmt(v: number | null | undefined): string {
  return typeof v === 'number' ? v.toFixed(3) : 'n/a';
}

export function formatRetrievalReport(report: RetrievalSuiteReport): string {
  const a = report.aggregate;
  const lines: string[] = [];
  lines.push(`Retrieval evaluation (K=${report.k}, ${report.scenarioCount} scenarios, synthetic data)`);
  lines.push('');
  lines.push('Thread level (any message in a relevant thread counts)');
  lines.push(`  Recall@${report.k}      ${fmt(a.threadRecallAtK)}`);
  lines.push(`  MRR            ${fmt(a.threadMrr)}`);
  lines.push('Message level (only the specific relevant messages count)');
  lines.push(`  Recall@${report.k}      ${fmt(a.messageRecallAtK)}`);
  lines.push(`  Precision@${report.k}   ${fmt(a.messagePrecisionAtK)}   (over results actually returned)`);
  lines.push(`  MRR            ${fmt(a.messageMrr)}`);
  lines.push(`  nDCG@${report.k}        ${fmt(a.messageNdcgAtK)}`);
  lines.push('');
  lines.push('id                                       thr-R  msg-R  msg-P  msg-MRR  nDCG   status');
  for (const r of report.results) {
    const status = r.met ? 'met' : r.expectation === 'known_gap' ? 'KNOWN GAP' : 'FAILED';
    lines.push(
      `${r.id.padEnd(40)} ${fmt(r.thread.recallAtK).padEnd(6)} ${fmt(r.message.recallAtK).padEnd(6)} ${fmt(r.message.precisionAtK).padEnd(6)} ${fmt(r.message.mrr).padEnd(8)} ${fmt(r.message.ndcgAtK).padEnd(6)} ${status}`,
    );
    for (const f of r.failures) lines.push(`    - ${f}`);
  }
  lines.push('');
  lines.push(`Failed scenarios (expected to pass): ${report.failedScenarios.length ? report.failedScenarios.join(', ') : 'none'}`);
  lines.push(`Known gaps (reviewed, still failing): ${report.knownGaps.length ? report.knownGaps.join(', ') : 'none'}`);
  if (report.newlyPassing.length) lines.push(`Known gaps now passing (promote to "pass"): ${report.newlyPassing.join(', ')}`);
  lines.push(`Security-excluded messages leaked: ${report.leakedExcluded.length}`);
  lines.push(`Dataset issues: ${report.datasetIssues.length ? '\n  - ' + report.datasetIssues.join('\n  - ') : 'none'}`);
  lines.push(`Regression vs baseline: ${report.regression.status}${report.regression.details.length ? '\n  - ' + report.regression.details.join('\n  - ') : ''}`);
  lines.push(`Suite: ${report.passed ? 'PASSED' : 'FAILED'}`);
  return lines.join('\n');
}
