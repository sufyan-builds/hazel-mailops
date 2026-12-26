# Hazel MailOps: Production Readiness

Verdict (Phase 6): **READY FOR LIMITED PRIVATE USE**, not ready for production. Progress detail: [PHASE_6_PRODUCTION_READINESS.md](PHASE_6_PRODUCTION_READINESS.md).

Evidence labels used throughout: **Implemented** (code exists), **Tested locally** (automated or manual, on the developer machine), **Tested on GitHub** (a real Actions run), **Validated against Gmail** (a dedicated test account), **Not verified**.

## 1. Product overview

A local-first, single-user, governed AI email assistant. It reads a Gmail mailbox (read-only), summarises, finds related messages, tracks commitments, drafts replies and keeps a human in charge. It cannot send, archive, label or delete anything. AI output is advisory.

## 2. Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md). Node.js + TypeScript, HazelJS gatekeeper for governed actions, a localhost-only HTTP dashboard (vanilla JS, strict CSP), SQLite via `node:sqlite` (WAL), BM25 retrieval over the local snapshot, deterministic evidence checks on drafts, mock or Gemini AI provider, mock or read-only Gmail provider.

## 3. Requirements

Node `^22.13.0 || ^24.0.0 || >=26.0.0` (`node:sqlite` is required). Windows is the primary platform (token key protection uses DPAPI); on other systems set `MAILOPS_TOKEN_ENCRYPTION_KEY`. No paid service is needed for offline mode.

Tested locally on Node 22.13.0, 24.24.0 and 26.15.1 (Windows 11). Tested on GitHub: **Not verified** (workflow prepared, never run).

## 4. Installation

```powershell
git clone https://github.com/sufyan-builds/hazel-mailops.git
cd hazel-mailops
npm ci
npm run typecheck
npm test
```

## 5. Environment configuration

Copy `.env.example` to `.env` (git-ignored). Keep `DRY_RUN=true`, `ALLOW_EXTERNAL_WRITES=false`. Defaults are mock Gmail and mock AI. The runtime refuses to enable email sending and any non-loopback dashboard host. Invalid or contradictory values fail loudly at start (tested locally).

## 6. Gmail read-only OAuth setup

Only `gmail.readonly` is ever requested; granted scopes are re-checked on code exchange and on every refresh, and a broader grant is rejected and revoked. Steps and the validation checklist: [GMAIL_TEST_ACCOUNT_VALIDATION.md](GMAIL_TEST_ACCOUNT_VALIDATION.md). Live OAuth: **Not verified** (mocked HTTP only).

## 7. Local startup

```powershell
npm run dashboard            # http://127.0.0.1:4173
npm run dashboard -- --port 4180 --db .data\mailops.sqlite
```

## 8. Database management

SQLite file at `MAILOPS_DB_PATH` (default `.data/mailops.sqlite`, git-ignored). New files are created owner-only on POSIX. Schema migrations run on open. `npm run db:diagnose` is read-only and prints counts only. A corrupted file fails to open without being modified (tested locally); recover by restoring a verified backup to a **new** path, never by deleting the original.

## 9. Backup and restore

```powershell
npm run db:backup            # verified snapshot (VACUUM INTO) written via .partial then renamed
npm run db:verify -- <file>
npm run db:restore -- <backup> <new-path>   # refuses to overwrite; original is never deleted
```

Backups are **unencrypted** and **never pruned automatically** (deliberate); they contain redacted-at-write mailbox data, so keep the folder private and remove old ones by hand. A leftover `*.partial` file from an interrupted run is refused and left for you to inspect. Tested locally.

## 10. AI provider configuration

`MAILOPS_AI_PROVIDER=mock` (default, offline), `gemini` (server-side key in `.env`, bounded timeouts, retries and concurrency) or `off`. Provider failures, timeouts and malformed output fall back to "review required" and are logged (tested locally with mocks). Live Gemini behaviour: **Not verified**. Email content is sent to the provider only in gemini mode.

## 11. Dashboard usage

Today, Inbox, Suggested Replies, Follow-ups, Briefing, Insights, Activity, Security, Settings. "Approve" saves locally only. Checked in a real browser with mock data (see Phase 6 report, WS7).

## 12. Security model

Loopback-only; exact Host/Origin/port validation; CSRF header and JSON-only POSTs; strict schemas; CSP without inline script; encrypted tokens; read-only Gmail enforced in code and tests; prompt-injection screening; human approval mandatory; no send path. Findings and severities: Phase 6 report, WS4. Open: S-2 (High, draft safety-net gaps), S-5 (unencrypted backups), S-6/7/8 (Low).

## 13. Privacy model

Data stays on the machine except what is sent to Gmail (read requests) and, in gemini mode, to the AI provider. Logs and audit rows use redaction. Tests and docs use synthetic data only. The dashboard has no authentication (single local user; anything running as the same OS user can reach it).

## 14. Known limitations

1. Draft evidence check: the first unseen set measured 46% block recall (13 must-block cases). Milestone 2 added wrong-invoice attribution, payment contradiction, percentage, time and amount-in-words checks; a second, sealed set then measured 93% (14 of 15), 0 false blocks, with one known gap (negated payment sentences such as "No payment has been received" count as proof of payment). Weekdays are advisory only, years in dates are ignored, English only. Small author-written sets: always read the draft.
2. Retrieval is lexical: no synonyms, a closed list of "update" phrases, generic-word handling can hide a relevant message. Unseen-scenario message recall 0.895 (21 cases).
3. Sender claims are not authenticated; a statement in an email is not treated as true, but retrieval does not rank by trust.
4. Evidence check time grows quickly with thread length (2 s at 200 messages).
5. No Gmail or GitHub validation yet; unencrypted unpruned backups; unauthenticated local dashboard; feedback actor is self-typed.
6. Small, author-written evaluation sets; the 28 tuned scenarios and 19 tuned draft cases overstate real accuracy.

## 15. Troubleshooting

- `FORBIDDEN_HOST` or `CSRF_BLOCKED`: open the dashboard via `127.0.0.1` or `localhost` on the exact port it printed.
- Port in use: `--port`.
- Database "file is not a database": run `npm run db:diagnose`, restore a verified backup to a new path.
- "database is locked": another process holds a write lock; retry after closing it (writes wait up to 5 s).
- Backup refused (`TARGET_EXISTS`): a file or `.partial` already exists; inspect and remove it yourself.
- Gmail "refused overly broad permissions": the consent screen offered more than read-only; cancel and report.
- Draft "held back": the email is flagged, marked no-response-needed, or failed validation; see Activity.

## 16. Testing instructions

```powershell
npm run typecheck
npx vitest run
npm run build
npm run eval:retrieval
npm run eval:retrieval -- --holdout
npm run eval:drafts
npm run eval:drafts -- --holdout
npm run demo
npm run demo:intelligence
npm run bench
```

## 17. Validation results

| Item | Evidence | Status |
|---|---|---|
| Unit and integration tests | 27 files, 532 passed, 1 skipped (POSIX-only) on Node 22.13.0, 24.24.0, 26.15.1 | Tested locally |
| CI workflow | Parses; invariants asserted by tests | **Not run on GitHub** |
| Retrieval (tuned, 28) | Recall/MRR/nDCG 1.000, precision 0.979 | Tested locally (optimistic) |
| Retrieval (hold-out, 21) | Msg Recall 0.895, P 0.804, MRR 0.868, nDCG 0.865; 3 gaps | Tested locally |
| Draft (tuned, 19) | 19/19 | Tested locally (optimistic) |
| Draft (hold-out 1, 24; now spent) | first run 16/24, block recall 46%; after fixes 21/24, 85% | Tested locally |
| Draft (sealed hold-out 2, 24) | 23/24, block recall 93%, false-block 0% (run once after fixes) | Tested locally |
| Dashboard in browser | 9 views, accessibility sweeps, mobile width, both themes; mock data | Tested locally |
| Live Gmail (OAuth, sync, incremental, history fallback) | none | **Not verified** |
| Live Gemini | none | **Not verified** |
| Dedicated test mailbox | none | **Not performed** |
| Backup/restore, corrupt, locked, interrupted | automated tests | Tested locally |
| `npm audit` | 0 vulnerabilities (after dev-only vite fix) | Tested locally |

## 18. Production deployment considerations

The design is single-user and local; do not expose it on a network, add multi-user access, or put it behind a proxy without adding authentication. Before calling it production-ready: close S-2, run the Gmail test-account validation, get a green GitHub Actions run on all three Node versions, decide on backup encryption and retention, and re-run the hold-out evaluations with fresh cases.
