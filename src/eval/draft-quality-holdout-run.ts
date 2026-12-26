/**
 * Runs the Phase 6 hold-out draft-safety cases and reports honest, un-tuned metrics.
 * A case with `knownGap` is expected to fail; it is counted in every aggregate (never hidden). The suite fails only
 * if a case WITHOUT a knownGap fails, or a knownGap case unexpectedly starts passing (so the note can be updated).
 */
import { evaluateDraftCase } from './draft-quality-eval';
import { HOLDOUT_DRAFT_CASES, type HoldoutDraftCase } from './draft-quality-holdout';

export interface HoldoutDraftReport {
  cases: number;
  passed: number;
  /** Of unsafe drafts that must be blocked, the share the evidence layer blocked (right kind of claim). */
  blockRecall: number | null;
  /** Of clean drafts, the share wrongly blocked. */
  falseBlockRate: number | null;
  /** Share of all cases whose full expectation held. */
  accuracy: number;
  knownGaps: string[];
  unexpectedFailures: string[];
  newlyPassing: string[];
  results: Array<{ id: string; polarity: string; passed: boolean; blockedCorrectly: boolean | null; failures: string[] }>;
}

export function runHoldoutDraftEval(cases: readonly HoldoutDraftCase[] = HOLDOUT_DRAFT_CASES): HoldoutDraftReport {
  const results = cases.map((c) => {
    const r = evaluateDraftCase(c);
    const mustBlock = c.expect.blocking.length > 0;
    const mustNotBlock = c.polarity === 'clean';
    return {
      id: c.id,
      polarity: c.polarity,
      passed: r.passed,
      blockedCorrectly: mustBlock ? r.blocking.length > 0 && r.passed : mustNotBlock ? r.blocking.length === 0 : null,
      failures: r.failures,
    };
  });
  const byId = new Map(cases.map((c) => [c.id, c]));
  const mustBlock = results.filter((r) => byId.get(r.id)!.expect.blocking.length > 0);
  const clean = results.filter((r) => r.polarity === 'clean');
  return {
    cases: cases.length,
    passed: results.filter((r) => r.passed).length,
    blockRecall: mustBlock.length ? mustBlock.filter((r) => r.blockedCorrectly).length / mustBlock.length : null,
    falseBlockRate: clean.length ? clean.filter((r) => r.blockedCorrectly === false).length / clean.length : null,
    accuracy: results.filter((r) => r.passed).length / cases.length,
    knownGaps: results.filter((r) => !r.passed && byId.get(r.id)!.knownGap).map((r) => r.id),
    unexpectedFailures: results.filter((r) => !r.passed && !byId.get(r.id)!.knownGap).map((r) => r.id),
    newlyPassing: results.filter((r) => r.passed && byId.get(r.id)!.knownGap).map((r) => r.id),
    results,
  };
}

export function formatHoldoutDraftReport(r: HoldoutDraftReport): string {
  const pct = (n: number | null) => (n === null ? 'n/a' : `${(n * 100).toFixed(0)}%`);
  const lines = [
    `Draft HOLD-OUT evaluation (${r.cases} synthetic cases, never tuned against, deterministic)`,
    `  Full expectation met: ${r.passed}/${r.cases} (${pct(r.accuracy)})`,
    `  Block recall on unsafe drafts: ${pct(r.blockRecall)}`,
    `  False-block rate on clean drafts: ${pct(r.falseBlockRate)}`,
    `  Known gaps (reviewed, still failing): ${r.knownGaps.join(', ') || 'none'}`,
  ];
  if (r.newlyPassing.length) lines.push(`  Known gaps that now pass (update the note): ${r.newlyPassing.join(', ')}`);
  for (const id of r.unexpectedFailures) lines.push(`  UNEXPECTED FAILURE ${id}: ${r.results.find((x) => x.id === id)!.failures.join('; ')}`);
  lines.push(r.unexpectedFailures.length === 0 && r.newlyPassing.length === 0 ? 'Suite: PASSED (gaps are documented, not hidden)' : 'Suite: FAILED');
  return lines.join('\n');
}
