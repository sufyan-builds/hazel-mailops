/**
 * `npm run eval:retrieval` — runs the retrieval evaluation and prints the report.
 *
 *   --update-baseline   rewrite src/eval/retrieval-baseline.json from the current run (review the diff!)
 *   --record-candidates write a failure candidate to .data/eval-candidates/ for every scenario that
 *                       does not meet its criteria (synthetic data only; git-ignored)
 *   --baseline <file>   use another baseline file (read, or write with --update-baseline)
 *   --json              print the full report as JSON
 *   --legacy            informational only: score the pre-upgrade retriever (6ceaaf9) for before/after
 *                       comparison. Never writes a baseline and always exits 0.
 *
 *   --holdout           evaluate the separate Phase 6 hold-out scenarios (rr-101..). They have no committed
 *                       baseline and must never be tuned against; combine with --legacy to compare.
 *
 * Exit code is non-zero when the suite fails (a scenario expected to pass fails, a security-excluded
 * message leaks, the dataset is malformed, or a metric regressed against the committed baseline), and
 * 2 when the baseline is missing or invalid (use --update-baseline to create it deliberately).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { RETRIEVAL_SCENARIOS } from './retrieval-dataset';
import { HOLDOUT_RETRIEVAL_SCENARIOS } from './retrieval-holdout-dataset';
import { legacyRetrieveRelatedEmailContext } from './retrieval-legacy';
import { candidateFromResult, listCandidates, recordCandidate } from './retrieval-candidates';
import {
  BASELINE_PATH,
  formatRetrievalReport,
  loadBaseline,
  runRetrievalSuite,
  toBaseline,
} from './retrieval-eval';

function main(argv: string[]): number {
  const holdout = argv.includes('--holdout');
  if (holdout && (argv.includes('--update-baseline') || argv.includes('--record-candidates'))) {
    console.error('ERROR: --holdout is evaluation-only; it cannot write a baseline or candidates');
    return 2;
  }
  if (argv.includes('--legacy')) {
    if (argv.includes('--update-baseline')) {
      console.error('ERROR: --legacy is informational and cannot be combined with --update-baseline');
      return 2;
    }
    const legacy = runRetrievalSuite({
      retriever: legacyRetrieveRelatedEmailContext,
      allowNoBaseline: true,
      ...(holdout ? { scenarios: HOLDOUT_RETRIEVAL_SCENARIOS } : {}),
    });
    console.log('LEGACY RETRIEVER (checkpoint 6ceaaf9), informational only');
    console.log(argv.includes('--json') ? JSON.stringify(legacy, null, 2) : formatRetrievalReport(legacy));
    return 0;
  }
  if (holdout) {
    const report = runRetrievalSuite({ scenarios: HOLDOUT_RETRIEVAL_SCENARIOS, allowNoBaseline: true });
    console.log('HOLD-OUT SCENARIOS (Phase 6, never tuned against; no baseline)');
    console.log(argv.includes('--json') ? JSON.stringify(report, null, 2) : formatRetrievalReport(report));
    return report.passed ? 0 : 1;
  }
  const updating = argv.includes('--update-baseline');
  const flagAt = argv.indexOf('--baseline');
  const baselinePath = flagAt !== -1 && argv[flagAt + 1] ? path.resolve(argv[flagAt + 1]) : BASELINE_PATH;
  let baseline;
  if (!updating) {
    // The regression check requires a valid committed baseline; refuse to run without one.
    try {
      baseline = loadBaseline(baselinePath);
    } catch (e) {
      console.error(`ERROR: ${(e as Error).message}`);
      return 2;
    }
  }
  // Updating deliberately ignores any existing (even corrupt) baseline and rewrites it from this run.
  const report = runRetrievalSuite({ baseline, allowNoBaseline: updating });

  if (updating) {
    fs.writeFileSync(baselinePath, `${JSON.stringify(toBaseline(report), null, 2)}\n`, 'utf8');
    console.log(`Baseline written to ${path.relative(process.cwd(), baselinePath)}`);
  }

  if (argv.includes('--record-candidates')) {
    const existing = new Set(listCandidates().map((c) => c.candidateId));
    for (const r of report.results.filter((x) => !x.met)) {
      const scenario = RETRIEVAL_SCENARIOS.find((s) => s.id === r.id)!;
      const candidate = candidateFromResult(r, {
        query: scenario.target.body.slice(0, 280),
        expectedRelevantMessageIds: Object.keys(scenario.grades).filter((id) => scenario.grades[id] > 0),
      });
      if (existing.has(candidate.candidateId)) continue;
      console.log(`Recorded candidate: ${recordCandidate(candidate)}`);
    }
  }

  console.log(argv.includes('--json') ? JSON.stringify(report, null, 2) : formatRetrievalReport(report));
  return report.passed ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
