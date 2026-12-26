# Retrieval Evaluation

How Hazel MailOps measures whether related-email retrieval (`src/context/related-context.ts`, BM25 via `@hazeljs/rag`) finds the **right messages**, not just the right conversation. Everything here is offline, deterministic and uses **synthetic data only**.

Status legend used below: **Implemented** (code exists), **Tested** (covered by automated tests), **Deferred** (not built, noted for later).

## What is measured

| Level | Question it answers | Metrics |
|---|---|---|
| Thread | Did we find a message from the right conversation? | Recall@K, MRR |
| Message | Did we find the specific message(s) that answer the query? | Recall@K, Precision@K, MRR, nDCG@K |

A correct thread with the wrong message counts as a thread hit and a message miss. That is the point of reporting both (see scenario `rr-02`).

Definitions (K = 3, matching production `maxResults: 3`; ranks are 1-based):

- **Recall@K** = relevant messages in the top K / all relevant messages.
- **Precision@K** = relevant messages in the top K / results actually returned within K. The denominator is the number returned, not K, because the retriever may legitimately return fewer than K results. Returning nothing gives `n/a`, not 0.
- **MRR** = mean of 1 / rank of the first relevant message (0 if none was retrieved).
- **nDCG@K** = DCG@K / ideal DCG@K with gain `2^grade - 1` and discount `log2(rank + 1)`. Grades: 2 = answers the query, 1 = useful context, 0/absent = irrelevant.

Metrics that are undefined for a scenario (for example recall when no message is relevant) are `n/a` and are skipped in averages rather than counted as 0 or 1. Aggregates are macro averages over scenarios.

## Ground truth rules

Each scenario in `src/eval/retrieval-dataset.ts` states, per message:

- `grades`: which messages are relevant. Other messages in a relevant thread are **not** relevant unless graded.
- `outdatedIds`: true once, now superseded. They must not rank above the message that supersedes them.
- `excludedForSecurity`: messages that would match but contain injection content. They must never be retrieved and are never counted as relevant.
- `expectAbstain`: the correct answer is to return nothing.
- `rationale` and `review`: a written justification of the ground truth, required.

Each scenario also has an `expectation`:

- `pass`: the current retriever is expected to meet the criteria; failing is a regression and fails the suite.
- `known_gap`: a reviewed, real weakness. It is reported honestly in every aggregate and does not fail the suite. If it starts passing, the report says so and you should promote it to `pass`.

A scenario "meets its criteria" when all relevant messages are in the top K, the first relevant message is at or above `maxFirstRank` (default 1), no outdated message outranks the current one, no security-excluded message is retrieved, and (for abstain scenarios) nothing is returned.

## Running it

```powershell
npm run eval:retrieval                       # report; exits non-zero if the suite fails
npm run eval:retrieval -- --json             # full machine-readable report
npm run eval:retrieval -- --baseline <file>  # use another baseline file
npm run eval:retrieval -- --update-baseline  # create or rewrite src/eval/retrieval-baseline.json (review the diff)
npm run eval:retrieval -- --record-candidates  # write failure candidates to .data/eval-candidates/
npx vitest run tests/retrieval-eval.test.ts  # the same checks as automated tests
```

The suite also runs inside `runMailOpsGoldenEval()` (`src/eval/mailops-eval.ts`), next to the existing 11-case pipeline golden dataset and the single-query BM25 check, which are unchanged. Note that the 11 existing golden cases evaluate the end-to-end pipeline, not retrieval; the original retrieval check was one query.

### Reading the report

```text
id                       thr-R  msg-R  msg-P  msg-MRR  nDCG   status
rr-02-...                1.000  0.000  0.000  0.000    0.000  KNOWN GAP
```

- `thr-R` high with `msg-R` low: the right conversation was found but not the right message.
- `msg-P` low with `msg-R` high: the answer was found but irrelevant messages came with it (same-thread context is added deliberately, so some precision loss is expected).
- `msg-MRR` / `nDCG` low with `msg-R` high: the answer is present but ranked too low.
- Status `FAILED` means a scenario expected to pass failed. `KNOWN GAP` is a reviewed weakness. `Regression vs baseline: regressed` lists every metric that dropped below `src/eval/retrieval-baseline.json`.
- The baseline is required. A missing, unreadable, non-JSON, wrongly shaped or empty baseline makes `npm run eval:retrieval` exit with code 2 and a clear message, and makes the golden evaluation throw; the suite itself cannot pass without a baseline unless `allowNoBaseline` is set explicitly (only `--update-baseline` does this). The file is a source-tree artifact that `tsc` does not copy, so run the check from source (`tsx`/`vitest`), not from `dist/`.

## Adding a scenario

1. Copy a scenario in `src/eval/retrieval-dataset.ts`. Use the next id `rr-NN-slug`; never reuse an id.
2. Use invented people on reserved domains (`.example`, `example.com`). Never paste real mail.
3. Give every message a unique id (also unique across scenarios) and a thread id.
4. Fill in `grades`, `outdatedIds`, `excludedForSecurity` or `expectAbstain`, and write the `rationale`.
5. Set `expectation`. Run the suite first, then set `known_gap` (with a `gapNote`) only if the failure is a genuine weakness and the ground truth is right. Do not adjust ground truth to make a scenario pass.
6. `npm run eval:retrieval`, check `Dataset issues: none`, then `--update-baseline` and review the baseline diff.

The validator (`validateRetrievalDataset`) rejects duplicate scenario ids, duplicate scenarios, message ids reused across scenarios, references to messages that do not exist, scenarios with no relevant message and no `expectAbstain`, non-synthetic addresses, missing rationale or review, `known_gap` without a note, outdated or excluded messages graded relevant, and `excludedForSecurity` labels on messages that do not actually trigger injection detection.

## Failure-driven workflow

Failure candidates are small JSON records of one failure: ids, ranks, scores, category, expected versus actual behavior and review status. They never contain email bodies. They are written to `.data/eval-candidates/`, which is git-ignored, so nothing from a real mailbox reaches Git.

1. **Identify.** A scenario that fails (or a real failure you noticed while using the dashboard) shows up in the report. `--record-candidates` writes a candidate for every scenario that misses its criteria. For a real-world failure, reproduce it with synthetic messages first; do not record real content.
2. **Record.** `recordCandidate(candidateFromResult(result, { query, expectedRelevantMessageIds }))` from `src/eval/retrieval-candidates.ts`. The schema is strict: unknown keys are rejected, and any email address outside reserved synthetic domains is rejected.
3. **Review.** `reviewCandidate(id, { status: 'accepted' | 'rejected', reason })`. A reason is mandatory. Accept only when the expected result is unambiguous. Reject ambiguous or duplicate candidates and say why.
4. **Promote.** Turn an accepted candidate into a synthetic scenario (steps above), run the full suite, and compare with the previous baseline. Mark the candidate with `reviewCandidate(id, { status: 'promoted', reason })`.
5. **Compare.** Any metric that drops against the committed baseline is listed under `Regression vs baseline`. Document intentional changes in the commit message and update the baseline in the same commit.

Failure categories: `wrong_message_retrieved`, `relevant_message_missed`, `outdated_preferred`, `relevant_ranked_too_low`, `wrong_thread_selected`, `cross_account_leakage`, `injection_content_included`, `ambiguous_query`, `context_truncation`, `no_relevant_available`.

## Retriever design (current)

The retriever in `src/context/related-context.ts` chunks bodies (600 chars, 150 overlap, up to 36k chars), scores chunks with BM25, and then applies evidence gates: at least one body term must match, a distinct-term gate blocks generic overlap, same-thread messages need lexical evidence (thread membership alone is only a +10% tie-breaker), at most 2 results per thread, and a relative cutoff of 0.4 of the top score. When nothing clears the gates it abstains. A later message supersedes an earlier one only with an explicit update cue ("moved to", "new price", "rescheduled", ...) plus topical overlap. Messages with injection signals are excluded. Each hit carries a confidence label and matched terms.

## Phase 6 hold-out scenarios (21, never tuned against)

`src/eval/retrieval-holdout-dataset.ts` (rr-101..121) was authored without reading the retriever's cue lists and is evaluated separately so the committed baseline above is untouched: `npm run eval:retrieval -- --holdout`. Result (K=3): thread Recall 0.895, message Recall 0.895, Precision 0.804, MRR 0.868, nDCG 0.865, 18 of 21 met, 0 security leaks; the legacy retriever scores message Recall 0.289. Three recorded gaps, deliberately not fixed: rr-103 ("pushed back" is not an update cue), rr-106 (no synonym handling, "bill" vs "invoices"), rr-117 (the user's own promise missed). Do not tune the retriever against this set; write new scenarios for any fix. The tuned 1.000 figures below are not an estimate of real-world accuracy.

## Results (K=3, 28 synthetic scenarios)

| Metric | Legacy retriever (6ceaaf9) | Current retriever |
|---|---|---|
| Thread Recall@3 | 0.667 | 1.000 |
| Thread MRR | 0.646 | 1.000 |
| Message Recall@3 | 0.583 | 1.000 |
| Message Precision@3 | 0.740 | 0.979 |
| Message MRR | 0.542 | 1.000 |
| Message nDCG@3 | 0.553 | 1.000 |
| Known gaps | 4 of 13 original | 0 |
| Security leaks | 0 | 0 |

Reproduce: `npm run eval:retrieval` (current) and `npm run eval:retrieval -- --legacy` (informational, uses `src/eval/retrieval-legacy.ts`). The four gaps listed earlier (`rr-02`, `rr-04`, `rr-05`, `rr-12`) are now passing; their ground truth was not edited. Eleven scenarios (rr-14 to rr-24) were added while developing and four (rr-25 to rr-28) were written after tuning as hold-outs; all four passed.

### Relative-cutoff sweep (message level)

| Cutoff | Recall | Precision |
|---|---|---|
| 0 (off) | 1.000 | 0.861 |
| 0.4 (chosen) | 1.000 | 0.979 |
| 0.5 | 1.000 | 0.979 |
| 0.6 | 1.000 | 1.000 |
| 0.7 | 0.979 | 1.000 |
| 0.8 | 0.958 | 1.000 |

0.4 was chosen conservatively, to protect recall on a small dataset, rather than at the best-looking value.

## Current coverage and limits

- **Implemented and tested:** message-level and thread-level metrics, 28 synthetic scenarios, dataset validation, baseline regression detection (the baseline was regenerated deliberately after reviewing the diff, not auto-accepted), candidate record/review/promote.
- **Overfitting risk:** the dataset is small, hand-written, and was iterated on while tuning. Only four scenarios are true hold-outs. Perfect scores here mean the known failure modes are covered, not that production quality is perfect. See `docs/VALIDATION_PLAN.md` for how to measure on a dedicated test mailbox.
- **Speed:** retrieval is linear in candidate count. Measured on this machine with synthetic data (`npm run bench`): about 55 ms for 100 messages, 264 ms for 500, and 1.0 s for 2,000. Sync is bounded (50 messages per run by default), so this was not optimized.
- **Cross-account leakage:** the retriever only receives the candidate list it is given, so account isolation is enforced by the caller. That boundary is covered by the dashboard and Gmail integration tests.
- **Not supported:** live Gmail data, embeddings or LLM-judged relevance, paid services. Stemming is absent ("delivery" and "deliver" do not match).
