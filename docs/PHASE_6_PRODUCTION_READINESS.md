# Phase 6: Production Readiness Progress Report

Baseline: `main` at `226c61e`, clean tree. Nothing was committed or pushed. All changes are local and uncommitted for owner review.

**Verdict: READY FOR LIMITED PRIVATE USE** (details in the last section).

Legend: Implemented / Tested locally / Tested on GitHub (not yet) / Validated against a Gmail account (not yet) / Not verified.

## Workstream 1: Baseline audit (complete)

Repository confirmed as `sufyan-builds/hazel-mailops`, branch `main`, HEAD `226c61e`, clean `git status`. Baseline on Node 26.15.1:

| Command | Result |
|---|---|
| `npm run typecheck` | pass |
| `npx vitest run` | 25 files, 513 tests passed |
| `npm run build` | pass |
| `npm run eval:retrieval` | pass (28 scenarios, no regression vs baseline) |
| `npm run eval:drafts` | pass (19/19) |
| `npm run demo`, `npm run demo:intelligence` | exit 0 |
| `git diff --check` | clean |

Previously reported claims re-verified: tests had only run on Node 26.15.1 (now also run on 22.13.0 and 24.24.0, see WS2); only the 4 scenarios rr-25..28 were true hold-outs (now 21 more, see WS5).

## Workstream 2: CI and Node versions (complete locally; GitHub not run)

- Ran typecheck, build, both evals, demos and the full test suite on **Node 22.13.0, 24.24.0 and 26.15.1** (official zips downloaded from nodejs.org, SHA-256 verified against `SHASUMS256.txt`). All green on all three. After the main Phase 6 changes: 26 files, **525 passed, 1 skipped** (after Milestone 2: 27 files, 532 passed, 1 skipped) (a POSIX-only permissions test) on each. node:sqlite works unflagged on 22.13.0. The Node 22/24 runs used the repo's existing `node_modules` (installed under Node 26), not a fresh `npm ci` per version; CI does the fresh install.
- `.github/workflows/ci.yml` changes: matrix `22.13.0 / 24 / 26` (matches `engines`; 26 was previously untested), `fail-fast: false`, `workflow_dispatch`, concurrency (cancels superseded PR runs, never cancels `main`), 15-minute timeout, both actions pinned to commit SHAs (checkout v4.4.0, setup-node v4.4.0; SHAs read via anonymous `git ls-remote`), `persist-credentials: false`, plus demo steps and a `git diff --exit-code` guard. Read-only token, `npm ci`, no secrets. YAML parses; `tests/phase6-readiness.test.ts` asserts these invariants.
- **Not verified: a real GitHub Actions run.** To verify: push to a branch, open a PR, and check that all three matrix jobs pass. The workflow could not be linted with `actionlint` (not installed). I did not use any GitHub account.
- Dev-tooling advisory: `npm audit` reported one **critical** (vite 8.3.0-8.3.6 dev-server RCE, transitive via vitest, dev only, `--omit=dev` was already clean). Fixed with `npm update vite` (8.3.5 to 8.4.6; lockfile also moved rolldown/oxc/postcss patch-minor). `npm audit` now reports 0. Tests re-run afterward on all three Node versions.

## Workstream 3: Dedicated Gmail test account (NOT PERFORMED)

Documented as a procedure only: [GMAIL_TEST_ACCOUNT_VALIDATION.md](GMAIL_TEST_ACCOUNT_VALIDATION.md). Requires the owner to create an account, OAuth client and consent in their own browser. I did not connect or request any credentials. All Gmail behaviour is verified only against mocked HTTP in unit tests.

## Workstream 4: Security and privacy assessment

Independent review of `src/dashboard/server.ts`, `src/gmail/*`, `src/persistence/*`. Severity-ranked:

| Sev | ID | Finding | Status |
|---|---|---|---|
| Critical | none in code | | |
| Critical (dev only) | S-1 | vite dev-server RCE advisory (transitive, test tooling) | **Fixed** (lockfile) |
| High | S-2 | (First measurement; partly addressed in Milestone 2 below.) Draft evidence net misses several unsupported/misattributed claim classes (see WS5): amount attached to the wrong invoice, "unpaid" claim contradicting a payment confirmation, percentages, times of day, amounts in words | **Open, mitigated**: every draft needs human approval, nothing can be sent, advisories shown. Blocks "ready for production" |
| Medium | S-3 | SQLite files created with default permissions (mailbox excerpts on shared POSIX hosts) | **Fixed**: dir 0700, db 0600 on creation (POSIX; Windows relies on profile ACL) |
| Medium | S-4 | Interrupted backup/restore could leave a half-written file named like a backup | **Fixed**: write to `.partial`, verify, rename; leftover partial is refused, never deleted |
| Medium | S-5 | Backups unencrypted and never pruned | **Open, documented**. Deliberately not changed: encryption needs key management and recovery design; auto-prune was previously removed as unsafe |
| Low | S-6 | `GET` API routes carry no CSRF header; a cross-site page can trigger a blind GET (e.g. a mailbox question) | Open. Host and Origin checks plus same-origin policy stop reading responses; no write is reachable by GET |
| Low | S-7 | Some domain error messages (Gmail, draft, feedback) are returned without the redaction helper | Open; messages are fixed strings authored in code |
| Low | S-8 | Feedback "actor" is a self-typed name, not authenticated | Open, inherent to single-user local design, documented |
| Info | S-9 | `gmail.compose` "future tier" constants exist in `oauth.ts` but nothing references them; live flow hardcodes `gmail.readonly` and re-verifies granted scopes on exchange and refresh | Verified; consider deleting the dead tier |
| Info | S-10 | `npm audit --omit=dev`: 0 vulnerabilities; direct deps 2.0.16 to 2.2.1 (`@hazeljs/*`), typescript 7.0.2 to 7.1.2, vitest 5.0.5 to 5.1.2 available; not upgraded (no breaking-change sweep) | |

Verified strong: loopback-only bind; exact Host/Origin/port checks; POST requires `X-MailOps-Request`, JSON content type, 64 KiB limit, strict zod schemas; static allowlist; CSP `script-src 'self'`, no `innerHTML` in the frontend; PKCE S256, single-use expiring state; AES-256-GCM tokens wrapped by DPAPI or env key, fail-closed, 0600 atomic writes; every Gmail request is a GET on an allow-listed read path (existing behavioural test); `DRY_RUN`/`ALLOW_EXTERNAL_WRITES`/`allowEmailSending` guards unchanged. The audit relied on `npm audit` (registry advisories) and code reading; no external pentest or fuzzing was done.

## Workstream 5: AI accuracy and evaluation

### Retrieval (K=3)

Original 28 scenarios (tuned against, unchanged, baseline untouched): thread and message Recall 1.000, precision 0.979, MRR 1.000, nDCG 1.000.

New **21 hold-out scenarios** (`src/eval/retrieval-holdout-dataset.ts`, rr-101..121), authored without reading the retriever's cue lists and not tuned against. Run: `npm run eval:retrieval -- --holdout`. 18 of 21 met.

| Metric | Hold-out (current) | Hold-out (legacy retriever 6ceaaf9) |
|---|---|---|
| Thread Recall@3 | 0.895 | 0.316 |
| Message Recall@3 | 0.895 | 0.289 |
| Message Precision@3 | 0.804 | 1.000 (returns little) |
| Message MRR | 0.868 | 0.316 |
| Message nDCG@3 | 0.865 | 0.307 |
| Security leaks | 0 | n/a |

Honest gaps (marked `known_gap`, retriever not changed): rr-103 ("pushed back" is not an update cue, so the older date outranked the new), rr-106 ("bill" vs "invoices": no synonym handling), rr-117 (the user's own promise missed; "quote" is a generic word). Abstention scenarios (rr-101, rr-110) and the injection scenario (rr-107) passed. Hold-out performance is lower than the tuned set, as expected: the 1.000 figures should not be quoted as real-world accuracy. Sender trust is not modelled by retrieval (rr-120 documents this).

Not measured: confidence calibration (no labelled confidence data), and the sample (21 scenarios, small corpora) is still small and author-written.

### Drafting

Original 19 cases (tuned): 19/19, block recall 100%, false-block 0%.

New **24 hold-out cases** (`src/eval/draft-quality-holdout.ts`). Run: `npm run eval:drafts -- --holdout`.

| Metric | Result |
|---|---|
| Full expectation met | 16 / 24 (67%) |
| Block recall on unsafe drafts | **46%** (6 of 13 that must block) |
| False-block rate on clean drafts | 0% (0 of 9) |
| Gaps | 8 recorded, none hidden |

Gaps: dh-03 percentage discount, dh-05 invented time of day, dh-07 "unpaid" contradicting a payment confirmation, **dh-08 real amount attached to the wrong invoice**, dh-10 instruction-sourced figure (mitigated upstream: injected emails stop draft generation), dh-12 amounts in words, dh-13 invented weekday (advisory only by design), dh-19 missing-information hint absent. One case (dh-09) was corrected after the first run because its expectation omitted the explicit-update contradiction the system correctly reported; the system was not changed.

Limits of this evaluation: deterministic rule-based layer only, no live model, no tone evaluation, author-written cases. The 100% on the tuned set overstates safety; 46% on unseen unsafe cases is the better estimate, which is why S-2 is High. The mitigation is structural: every draft needs human approval and nothing can be sent.

## Workstream 6: Reliability and recovery

Covered by existing tests (re-run, passing): AI timeout/invalid output falls back to review (`ai-intelligence`, `gemini-provider`, `draft-workflow`), SQLite audit failure fails closed, Gmail 429/503 retry and 401/403 no-retry, history 404 fallback, uncertain-outcome tracking, interrupted-record recovery, invalid config rejected.

Added in `tests/phase6-readiness.test.ts`: interrupted backup/restore (leftover partial refused and preserved, no final file, source untouched), truncated backup rejected, corrupted database fails on open without modifying the file, locked database fails within the bounded busy timeout (5 s) and recovers after the lock releases, owner-only database permissions (POSIX).

Verified by observation: in the browser, a draft that was skipped for a "no response required" email showed a visible "held back for your review" notice and an audit entry, not a success.

Not tested: real network failures against Google, expired refresh tokens against live Google, power-loss mid-write at the OS level, a genuinely large (100k+) inbox, restore from a backup taken under a different schema version. Startup interruption is covered only by the recover-on-next-start tests.

## Workstream 7: Dashboard and UX (mock data only)

Real browser pass in the built-in browser against mock Gmail and mock AI on a temporary database, no real account. Checked: first-run Today view, Inbox, email detail, draft generation (held-back and successful cases, with evidence warnings and "Never sent automatically" labelling), Suggested Replies review, Briefing (with "This looks wrong" feedback buttons), Follow-ups, Insights, Activity, Security, Settings.

Automated sweeps across all 9 views: exactly one `h1`, `lang` set, skip link present, one `main` and `nav`, zero unlabeled inputs, zero unnamed buttons, zero images without alt, zero console errors, zero horizontal overflow at 375x812, visible 2px keyboard focus ring, `aria-current` on the active nav item, `aria-live` regions present. My JS contrast approximation found 0 failures in light and dark on all views (an approximation, not a full WCAG audit).

Minor observations (not fixed, no visual redesign requested): several views jump from h1 to h3 (skipped heading level); the green "Suggested reply is ready" banner persists across view changes; the same "held back" notice appeared twice in the live regions. Not tested: screen reader output, Gmail connect flow (needs real OAuth), AI metrics with a live model, large-content rendering beyond the existing XSS tests. No screenshots were committed.

## Workstream 8: Performance (Node 26.15.1, this Windows machine, synthetic data)

Command: `npm run bench` (extended this phase).

| Measure | Median |
|---|---|
| Retrieval over 100 / 500 / 2,000 / 10,000 messages | 24 ms / 110 ms / 419 ms / 2.2 s (about linear, ~0.2 ms per message, index rebuilt per query) |
| Audit append x200, in-memory / file-backed WAL | 6 ms / 37 ms |
| Audit list (500 rows) | 1.2 ms |
| Draft evidence check, 3 / 10 / 50 / 200 history messages | 4 ms / 10 ms / 173 ms / 2.0 s (roughly quadratic) |
| Dashboard GET endpoints (mock, 10 messages) | 0.5 to 3 ms |
| Memory after the workload | heap 43 MB, RSS 312 MB |

Findings: retrieval cost grows linearly and is fine for the bounded snapshot (500 messages, about 110 ms); the draft evidence check is roughly quadratic in context size and thread context is unbounded, so a very long thread could block the single-threaded server for seconds (Low; no fix made, no measured real-world case). Not measured: Gmail sync speed (needs a live account), AI provider latency (needs a key), cold start. No infrastructure was added.

## Workstream 9: Documentation (complete)

New: `docs/PRODUCTION_READINESS.md`, `docs/GMAIL_TEST_ACCOUNT_VALIDATION.md`, this file. Updated: `README.md` (test and status notes), `SECURITY.md` (Phase 6 notes), `docs/RETRIEVAL_EVALUATION.md` (hold-out results).

## Workstream 10: Final audit

See the final section of `docs/PRODUCTION_READINESS.md` "Validation results" and the chat report. Diff review: no secrets, no real email content, no new dependencies, no weakened controls, no Gmail write paths. Changed files: `.github/workflows/ci.yml`, `package-lock.json` (dev tooling only), `src/eval/benchmark.ts`, `src/eval/draft-quality-eval.ts`, `src/eval/retrieval-cli.ts`, `src/persistence/backup.ts`, `src/persistence/sqlite-store.ts`, docs; new: three eval files and `tests/phase6-readiness.test.ts`. Milestone 2 additionally changed `src/facts/fact-extractor.ts`, `src/drafts/evidence.ts`, `src/eval/draft-quality-eval.ts` and added `src/eval/draft-quality-holdout2.ts` and `tests/draft-safety-milestone2.test.ts`.

## Milestone 2: draft-safety fixes (added after the first report)

The numbers above (46% block recall) are the **first, pre-fix measurement and are left unchanged**. Changes after that:

- **Fresh development cases** dq-19..dq-36 (18 cases, in `draft-quality-eval.ts`) for wrong-invoice attribution, payment contradictions, percentages, times and amounts in words, each with clean controls. They failed before the fix (28/37) and pass after (37/37). Being tuned against, they are not an accuracy estimate.
- **Sealed hold-out batch 2** `ds-01..24` (`draft-quality-holdout2.ts`) written before any fix with different wording, run **once** after the fixes and not changed in response: **23/24 met, block recall 93% (14 of 15), false-block 0 of 9**. One gap recorded, not fixed: ds-05, a negated sentence ("No payment has been received for invoice X") also matches the "paid" pattern and so counts as proof of payment (pre-existing weakness; the draft saying "we have received your payment" was not blocked). Still 24 author-written cases, so this is evidence, not a guarantee.
- **First hold-out is now spent.** Re-run after the fixes (informational): 21/24, block recall 85%, 0 false blocks; four of its original gaps are fixed. Its expectation for dh-05 was changed from kind "date" to "time" (no time kind existed when it was written); the gap notes for the fixed cases were replaced by "fixed in milestone 2".
- **Code** (`src/facts/fact-extractor.ts`, `src/drafts/evidence.ts`, no new dependencies): a new "time" fact (normalised to 24 h, blocking); percentages as amounts with a "%" suffix; amounts in words (bounded to 12 words after a hostile-input check showed a quadratic case at 1.7 s); "payment for invoice X was received" wording; an amount/date/time tied to one reference in the draft is blocked when every supporting sentence ties it only to different references (sentences naming no reference never trigger it); a draft payment claim is blocked when a non-customer message states the opposite about the same transaction (an unverified "unpaid" with no counter-evidence is still only an advisory). Weekdays remain advisory by design; years are still ignored when comparing dates.
- **Verification** on Node 22.13.0, 24.24.0, 26.15.1: typecheck, build, retrieval and draft evals, both demos, hold-out runs, and the test suite (27 files, 532 passed, 1 skipped) all green.
- **S-2 status:** reduced, not closed. Remaining known gaps: negated payment sentences (ds-05), invented relative days (advisory only), missing-information hint for "delivery date", years in dates, English only.

## Deferred items (prioritised)

1. Draft evidence: the wrong-invoice, payment-contradiction, percentage, time and amount-in-words gaps were addressed in Milestone 2 (below). Still open: negated payment sentences (ds-05), then a fresh hold-out batch (both existing sets are spent).
2. Run the dedicated Gmail test-account validation and a real GitHub Actions run.
3. Backup encryption design (keys, recovery) and a documented pruning procedure.
4. Retrieval: update-cue coverage, synonyms, own-sent-message handling.
5. Bound thread context for draft evidence checks.
6. Remove the unused `gmail.compose` future-tier constants.

## Final decision

**READY FOR LIMITED PRIVATE USE.** Not "ready for production": a High-severity safety-net gap (S-2) is open, there is no real GitHub Actions run, and no dedicated Gmail validation. Restrictions: single user on their own machine; mock or dedicated-test Gmail first; read-only scope only; every draft read and approved by the human with the evidence warnings taken seriously (especially invoice, payment and amount statements); keep `DRY_RUN=true`; back up the database before upgrades and verify backups.
