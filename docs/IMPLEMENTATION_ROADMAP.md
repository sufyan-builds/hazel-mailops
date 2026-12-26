# Implementation Roadmap

Baseline: `6ceaaf9` (main). All work is uncommitted in the working tree for review. No dependencies were added; `package-lock.json` is untouched.

| Phase | Status |
|---|---|
| 1. Retrieval intelligence | Done |
| 2. Evidence-grounded drafting | Done |
| 3. Inbox operations | Done, including a Briefing dashboard view and reply-tone selector |
| 4. Reliability, security, performance | Done except where listed under deferred |
| 5. Validation and presentation | Done; no new screenshots, no live-mailbox validation |

## Phase 1: Retrieval
- **Features:** chunked BM25, evidence gates, relative cutoff, supersession, abstention, confidence, Luhn card redaction.
- **Files:** `src/context/related-context.ts`, `src/eval/retrieval-{legacy,eval,cli,dataset}.ts`, `retrieval-baseline.json`, `src/persistence/redact.ts`.
- **Tests:** `tests/related-context.test.ts`, `tests/retrieval-eval.test.ts`.
- **Verification:** `npm run eval:retrieval` passes on 28 scenarios, 0 known gaps, 0 leaks. Numbers in `docs/RETRIEVAL_EVALUATION.md`.
- **Decisions:** baseline regenerated deliberately after reviewing the per-scenario diff; ground truth unchanged; old retriever kept as `--legacy` for comparison.
- **Known issues:** small dataset (overfitting risk), no stemming, linear cost in corpus size.

## Phase 2: Drafting
- **Features:** fact extraction, claim status checks, contradiction and missing-information detection, tone option, draft-quality eval.
- **Files:** `src/facts/fact-extractor.ts`, `src/drafts/{evidence,validation,types,draft-service}.ts`, `src/ai/{mock,gemini}-provider.ts`, `src/eval/draft-quality-eval.ts`.
- **Tests:** `tests/draft-evidence.test.ts`. **Verification:** `npm run eval:drafts` 19/19, block recall 100%, false-block 0% (synthetic).
- **Decisions:** only amount/date/identifier/payment-status are blocking; the rest are advisories. A customer's own payment claim does not prove receipt.
- **Known issues:** regex-based extraction misses unusual phrasing.

## Phase 3: Inbox operations
- **Features:** briefing, thread states, commitments, timeline, mailbox questions, append-only feedback.
- **Files:** `src/inbox/*`, `src/persistence/feedback-store.ts`, dashboard service/server routes, Gatekeeper policy `mailops-allow-dashboard-feedback`.
- **Tests:** `tests/inbox-intelligence.test.ts`, `tests/inbox-api.test.ts`.
- **Decisions:** deterministic, cited, no model calls; feedback is never auto-applied.
- **Known issues:** self-address inference is a heuristic.
- **Dashboard:** new `Briefing` view (`public/js/views/briefing.js`): cited briefing items, open commitments, per-thread timeline, mailbox questions, and a "This looks wrong" correction form (needs the reviewer name from Suggested Replies). The Inbox gained a tone selector next to "Draft a Reply". Rendering uses `textContent` only; styles use theme tokens. Checked by hand in a real browser in dark and light themes; the automated UI tests are static (no DOM library is installed).

## Phase 4: Reliability, security, performance
- **Features:** SQLite backup/verify/restore/diagnose (`npm run db:*`), AI latency/cost metrics wrapper, CI workflow, security regression tests, benchmark script.
- **Files:** `src/persistence/{backup,backup-cli}.ts`, `src/ai/metered-provider.ts`, `src/eval/benchmark.ts`, `.github/workflows/ci.yml`.
- **Tests:** `tests/reliability-tools.test.ts`, `tests/security-regression.test.ts`.
- **Incremental Gmail sync:** already present before this work (history ids, 404 fallback to bounded full sync, covered by `tests/gmail-live-oauth.test.ts`); verified, not rewritten.
- **Benchmarks (synthetic, this machine):** retrieval 55 ms / 264 ms / 1.0 s for 100 / 500 / 2000 messages; 200 audit appends about 20 ms. No optimization was made.
- **AI metrics:** `MeteredEmailIntelligenceProvider` now wraps the provider used for analysis and drafting in the dashboard service; `GET /api/ai-metrics` and a line in the Briefing view show call counts, failures and p95 latency. Cost is always `null` in the product: the wrapper can estimate cost from pricing passed to its constructor (unit-tested), but nothing in the app supplies pricing and no pricing setting was invented.
- **Deferred:** CI workflow has not been run on GitHub; backups are unencrypted; no scheduled backups; no pricing configuration surface (cost estimates are therefore not available in the product).

## Phase 5: Validation and presentation
- **Done:** README, SECURITY.md, ARCHITECTURE.md, RETRIEVAL_EVALUATION.md, `docs/VALIDATION_PLAN.md`.
- **Demo:** `npm run demo:intelligence` (`src/inbox/demo-intelligence.ts`) shows briefing, commitments, timeline, retrieval and a blocked invented figure on fictional data. `npm run demo` is unchanged.
- **Deferred:** new screenshots, live-mailbox validation.

## Remediation after the independent review (this pass)

| Finding | Fix | Files |
|---|---|---|
| Critical: backup pruning could delete the live database | Pruning **removed entirely**. Backups only create new timestamped files (`mailops-backup-*.sqlite`); the one remaining deletion is of a just-created copy that failed verification. A test asserts the module has no directory-scanning deletion. | `src/persistence/backup.ts`, `backup-cli.ts`, `tests/reliability-tools.test.ts` |
| High: contradictions not used in drafting | New all-pairs conflict detector (amounts, dates, payment status), subject matching by reference number or shared topic words, same-sender-only automatic resolution, "disputed" claim status, wrong-reference check, related-thread messages supplied as evidence-only context. Production validation blocks and cites both sources. | `src/drafts/evidence.ts`, `validation.ts`, `draft-service.ts`, `types.ts`, `src/dashboard/dashboard-service.ts`, `src/facts/fact-extractor.ts` |
| High: corrections applied only in the commitments list | One shared overlay (`adjustCommitments`) used by briefing, commitments, timeline and mailbox questions; the original value, actor and feedback ids are kept and shown; only well-formed values apply; corrections never complete anything or change cited evidence. | `src/persistence/feedback-store.ts`, `src/inbox/*`, `src/dashboard/dashboard-service.ts` |
| High: weakened ranking assertion | Not simply restored: the old expectation encoded thread-first ordering that caused rr-02. Replaced by stronger tests (evidence-first with term counts, tie-break, no-evidence same-thread excluded). | `tests/sprint-product-features.test.ts`, `tests/related-context.test.ts` |
| Medium: quadratic amount extraction | Run-anchored, bounded number patterns; window-bounded sentence lookup; 40k-char and 200-fact caps. Worst adversarial case fell from 2.6 s to about 30 ms. | `src/facts/fact-extractor.ts`, `tests/draft-evidence.test.ts` |
| Medium: backup CLI ignored `.env` | Loads `.env` like the app (process environment still wins). Tested through the real command line. | `src/persistence/backup-cli.ts` |
| Medium: cost claims unreachable | Docs now say cost is always unavailable in the product; no pricing setting was invented. | `SECURITY.md`, `src/ai/metered-provider.ts` |
| Medium: weak Gmail read-only test | Behavioural test records every request the live provider makes (method, body, path allow-list, hostile ids) and pins its method list. | `tests/security-regression.test.ts` |
| Minor: stale counts, personal name | ARCHITECTURE counts corrected; synthetic actor is now "Casey Reviewer". | `docs/ARCHITECTURE.md`, tests |

### Policy change made deliberately
Case `dq-08` in the draft-quality eval previously passed a draft that stated a date from a *different sender's* "update". Under the tightened policy that draft is blocked until a human confirms, so the expectation was changed (with the reason recorded in the case) and `dq-07` now also asserts its resolved conflict. Six new cases (dq-14, 14b, 15, 16, 17, 18) cover the $1,200 versus $1 example, payment conflict, wrong reference, same-sender update, and a false-positive control. The retrieval dataset and baseline were not touched in this pass.

### Remaining limitations (not fixed, by decision)
- **Self-address inference** is a heuristic (most common recipient, nothing with fewer than 3 received messages), so "you promised" can be attributed to the wrong person.
- **Feedback attribution is self-declared**: there is no authentication, so any local caller with the CSRF header can type any non-bot name. A correction is displayed as an unverified statement by that name.
- **Backups are not encrypted** and are never pruned; they accumulate until you delete them.
- **Conflict detection only sees what is provided**: the incoming message, its thread, and up to five retrieved related messages. Conflicts elsewhere in the mailbox are invisible. "Supported" means present in a provided email, not true. Facts are regex-extracted and miss unusual phrasing; reference-number conflicts are only checked against the email being answered.
- **Older guard**: `UNSUPPORTED_CLAIM_PATTERNS` ("price is $N" not in the incoming email) still blocks quoting prices found only in history; this predates this work.
- **Retrieval trusts any sender** (injection scanning is heuristic), and ranking numbers come from a small tuned dataset.
- CI has never run on GitHub; no real-mailbox validation; cost estimates are unavailable in the product.
