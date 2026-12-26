# Hazel MailOps — Technical Architecture & Developer Reference

This document contains the engineering architecture, HazelJS Agent OS integration details, configuration reference, and repository layout for Hazel MailOps. For everyday usage and quick start instructions, see [README.md](../README.md). For security policies and reporting, see [SECURITY.md](../SECURITY.md).

---

## 1. System Architecture

```mermaid
flowchart TD
    G["Gmail API v1 (Read-Only)<br/>or Offline Mock Provider"] --> N["Strict Zod Validator & MIME Normalizer<br/>(base64url, QP, RFC 2047, HTML->text)"]
    N --> S["SQLite Snapshot Store (node:sqlite)<br/>Account-isolated snapshots & cached analyses"]
    S --> R["@hazeljs/rag BM25 Context Retriever +<br/>Grounded Signal & Follow-Up Extractor"]
    S --> I["Pre-AI Injection Scanner +<br/>EmailIntelligenceService (Gemini or Mock)"]
    I --> Z["Zod v4 .strict() Validation<br/>Advisory category, priority, intent, summary"]
    Z --> P["Deterministic Policy Gate +<br/>@hazeljs/agent-gatekeeper (Default-Deny)<br/>& HazelJS AgentRuntime / ActionExecutor"]
    Z --> D["EmailDraftingService<br/>Editable immutable versions + SHA-256 approval binding"]
    R --> UI["Localhost Dashboard (127.0.0.1)<br/>node:http + Vanilla ES Modules (strict CSP)"]
    P --> UI
    D --> UI
```

---

## 2. Technology Stack & Active HazelJS Integrations

- **Runtime:** Node.js `^22.13.0 || ^24.0.0 || >=26.0.0` (built-in `node:sqlite`, `node:http`, `node:crypto`, native `fetch`)
- **Language:** TypeScript (strict mode)
- **Active HazelJS Packages (`2.0.16`):**
  - `@hazeljs/agent` — `@Agent`, `@Tool`, `AgentRuntime`, and `ToolAuthorizationGate` orchestrating email classification and governed tool calls (`src/agent/`, `src/pipeline/pipeline.ts`).
  - `@hazeljs/agent-gatekeeper` — default-deny `AgentGatekeeper` (`mode: 'enforce'`, `defaultDecision: 'deny'`), `fromFunction`, `fromHazelTool`, side-effect-free `simulate()` previews, fail-closed critical SQLite `AuditSink`, and fingerprint-bound HITL approvals (`src/policy/hazel-gatekeeper.ts`, `src/dashboard/dashboard-service.ts`, `src/pipeline/pipeline.ts`).
  - `@hazeljs/rag` — offline zero-API-key `BM25` retriever over account-isolated local mailbox snapshots with pre-index prompt-injection quarantine (`src/context/related-context.ts`).
  - `@hazeljs/eval` — deterministic golden evaluation dataset (11 operational and adversarial scenarios) and retrieval metrics (`runGoldenDataset`, `evaluateRetrieval`, `reportEvalForCi`) in `src/eval/mailops-eval.ts`.
  - `@hazeljs/autonomous` — separate `@Autonomous`, `@Observe`, and `@Capability` (`simulation: true`) autonomous runtime demonstration (`src/autonomous/`).
  - `@hazeljs/core` — required peer dependency.
- **Validation:** Zod v4 (`.strict()` schemas on provider responses, API payloads, and runtime safety configuration).
- **Frontend:** Native HTML, semantic CSS design tokens (`tokens.css` + `styles.css`), and zero-dependency Vanilla ES modules (`src/dashboard/public/`, zero `innerHTML`, strict Content-Security-Policy).
- **Testing:** Vitest 5 (`513` automated tests across `25` test files, isolated from `.env` via `vitest.config.mts`).

---

## 3. Subsystem Internals

### Read-Only Gmail Integration (`src/gmail/`)
1. **OAuth 2.0 Authorization Code + PKCE (S256):** Expiring single-use `state`, strict loopback redirect validation (`http://127.0.0.1:<port>/oauth2callback`), and post-exchange scope verification (`https://www.googleapis.com/auth/gmail.readonly` only). Any write/send/modify scope triggers immediate token revocation and abort.
2. **Encrypted Local Token Storage:** AES-256-GCM wrapped with Windows DPAPI (`CurrentUser`) on Windows, or an explicit 64-hex-character `MAILOPS_TOKEN_ENCRYPTION_KEY` on macOS/Linux. Stored in `.data/gmail-tokens.enc.json` (gitignored); plaintext token storage is refused.
3. **Read-Only Sync & MIME Normalization:** `LiveGmailMailboxProvider` issues HTTP `GET` requests only (`/profile`, `/messages`, `/messages/{id}?format=full`, `/threads/{id}?format=full`, `/history`). Handles nested MIME multiparts, base64url + quoted-printable decoding, RFC 2047 headers, HTML-to-plain-text sanitization, and attachment metadata (bytes are never downloaded).

### Server-Side Gemini Integration (`src/ai/`)
- Executes strictly server-side using `x-goog-api-key` (never exposed to browser JS).
- Pre-AI deterministic prompt-injection scanner checks sender, subject, and body before LLM calls.
- Truncates email bodies to `4,000` characters for prompts while storing up to `20,000` characters for local reading.
- Independently validates structured JSON responses against Zod v4 `.strict()` schemas.
- Bounded timeouts, concurrency limits, transient-only retries, and SHA-256 content-hash caching (`mailbox_analyses`).
- Passive `GET` endpoints trigger zero Gmail and zero Gemini API calls.

### Governed Drafting, Versioning & Persistence (`src/drafts/`, `src/persistence/`, `src/policy/`)
- Single `node:sqlite` database (`.data/mailops.sqlite`) storing account-isolated mailbox snapshots, cached AI analyses, `email_followups`, execution records, immutable draft versions/decisions, and a redacted append-only `audit_events` log.
- State-changing dashboard mutations (`analyze_email`, `batch_analyze_emails`, `generate_local_draft`, `revise_local_draft`, `edit_local_draft`, `approve_local_draft`, `reject_local_draft`, `update_followup_status`) execute through `@hazeljs/agent-gatekeeper`.
- Direct human draft edits (`POST /api/drafts/:id/edit`) and AI revisions (`POST /api/drafts/:id/revise`) always create immutable new versions (`v1 -> v2 -> ...`), validate subject/body/CRLF/injection/secret patterns, reset `approved_version`, and require fresh human approval bound to `(versionNumber, contentHash, lockVersion)`.
- SQLite triggers prevent modifying approved draft rows; `DRY_RUN=true`, `ALLOW_EXTERNAL_WRITES=false`, and hardcoded `allowEmailSending: false` block external writes at runtime (`src/config/runtime-config.ts`).

### Action Execution Reliability (idempotency, retries, uncertain outcomes)

Status legend: **Implemented**, **Tested** (automated tests in `tests/idempotency-reliability.test.ts` and `tests/persistence.test.ts`), **Deferred**, **Not supported**.

**Local guarantees (Implemented, Tested).** Everything below concerns Hazel MailOps' own, simulated execution layer. Nothing here talks to an external provider.

| Guarantee | Mechanism |
|---|---|
| One processing claim per idempotency key, even under concurrency or two connections to one database file | `processing_records.idempotency_key` primary key plus a `BEGIN IMMEDIATE` transaction in `claimProcessing` |
| A key cannot be reused for different content | The claim compares the stored `content_hash` (SHA-256 of id, sender, subject, body); a mismatch is refused, audited as `idempotency_conflict`, and is never retryable, even with `allowRetry` |
| An authorization runs at most once, only for the authorized action and run, and only after approval where required | `ActionExecutor` ledger: `consumed` flag set before the side effect, action match, verdict and approval checks, `release()` after the run |
| A crash or timeout after the action started is never treated as a plain failure | `markExecutionStarted` records the boundary crossing in the same database just before the side effect (the executor refuses to run if it cannot be recorded). Recovery flags such records `outcome_uncertain`; so does an agent error after the authorization was consumed with no result |
| An uncertain outcome is not silently retried | `allowRetry` alone is refused (`idempotency_conflict` with outcome `uncertain_outcome`); retry also needs `acknowledgeUncertainOutcome: true`, meaning a person has confirmed the earlier attempt did not take effect |
| A crash before the action started stays retryable | No execution-start marker, so recovery marks it `interrupted` with `outcome_uncertain = 0` |
| Existing databases upgrade in place | `ALTER TABLE ... ADD COLUMN` migration for `execution_started_at` and `outcome_uncertain` |

The external-draft ledger (`src/drafts/external-draft-ledger.ts`) already used the same approach for Gmail draft sync (`sync_uncertain`, explicit reconcile). It was reviewed and left unchanged.

**Limits.** These are local guarantees only; there is no exactly-once external delivery (Not supported, since no external action exists). Idempotency keys are `email:<message id>` and are not namespaced by account; the app is single-user and single-account, and the payload binding above turns a colliding id with different content into a refusal rather than a silent skip. The in-memory approval ledger does not survive a restart; after a restart an approval must be given again. Retry limits and automatic reconciliation are Deferred. A database upgraded from before this change has no start markers, so a legacy in-flight record recovers as retryable rather than uncertain (tested; cannot be reconstructed). The start marker is recorded just before the side effect, so a crash between the marker and the side effect is also treated as uncertain; this is deliberately conservative. `ActionExecutor.authorize()` throws unless it is given the durable `beforeExecute` hook, `EmailOperationsPipeline` refuses an executor built with `allowUnrecordedExecution` (reserved for isolated simulations such as the draft-bridge demo and unit tests of the authorization rules), and `markExecutionStarted` is required on every `MailOpsStore`, and the start hook is bound to each authorization, so a store that cannot record the boundary cannot be used to execute actions and a shared executor cannot run another run's hook.

**Requirements for a future external action (for example sending email).** None of this exists today; `DRY_RUN=true`, `ALLOW_EXTERNAL_WRITES=false` and `allowEmailSending:false` still block all external writes. The boundary where it would plug in is `ActionExecutor.execute()`, behind the Gatekeeper and approval checks. A provider integration would need to:
1. Derive a stable action identity from the approved action (the existing idempotency key plus the approved payload hash) and send it as the provider's idempotency key where the provider supports one.
2. Persist the request and any response before and after the call, in the same database, so a restart can see what was attempted.
3. Classify errors as safe to retry (the provider rejected the request before acting) or unknown (timeout, dropped connection, 5xx after send) and treat unknown as `outcome_uncertain`.
4. Reconcile unknown outcomes against the provider (for example by searching for the message) before allowing `acknowledgeUncertainOutcome`.
5. Where a provider has no idempotency support, say so explicitly, require human reconciliation for every unknown outcome, and never claim exactly-once delivery.

### Retrieval Evaluation (`src/eval/`)
A synthetic, version-controlled regression dataset scores related-email retrieval at thread level and message level (Recall@K, Precision@K, MRR, nDCG@K), with a baseline-regression check and a local failure-candidate review workflow. Read [RETRIEVAL_EVALUATION.md](RETRIEVAL_EVALUATION.md) for how to add scenarios and interpret results. Run it with `npm run eval:retrieval`.

---

## 4. Environment Variable Configuration

Copy [`.env.example`](../.env.example) to `.env` (gitignored) to customize local settings or enable live Gemini / read-only Gmail:

| Variable | Default | Purpose |
|---|---|---|
| `DRY_RUN` | `true` | Master fail-safe barrier blocking all external writes |
| `ALLOW_EXTERNAL_WRITES` | `false` | Secondary opt-in guard (cannot be `true` while `DRY_RUN=true`) |
| `MAILOPS_DB_PATH` | `.data/mailops.sqlite` | Local SQLite database path |
| `MAILOPS_DASHBOARD_HOST` | `127.0.0.1` | Must remain `127.0.0.1` (localhost-only) |
| `MAILOPS_DASHBOARD_PORT` | `4173` | Localhost HTTP port (`1..65535`) |
| `APPROVAL_TIMEOUT_MS` | `120000` | Human approval timeout in ms (`1000..295000`) |
| `MAILOPS_AI_PROVIDER` | `mock` | AI provider: `mock`, `gemini`, or `off` |
| `AI_TIMEOUT_MS` | `5000` (`15000` for Gemini) | Per-request AI timeout in ms (`100..60000`) |
| `AI_REVIEW_CONFIDENCE_THRESHOLD` | `0.60` | Confidence threshold below which review is required |
| `AI_HIGH_CONFIDENCE_THRESHOLD` | `0.75` | High-confidence tier threshold |
| `GEMINI_API_KEY` | *(blank)* | Server-side Google Gemini API key (required when `MAILOPS_AI_PROVIDER=gemini`) |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model identifier |
| `GEMINI_MAX_OUTPUT_TOKENS` | `1024` | Max output tokens per Gemini call (`128..4096`) |
| `GEMINI_MAX_RETRIES` | `2` | Bounded retries for transient 429/5xx errors (`0..3`) |
| `GEMINI_MAX_CONCURRENCY` | `2` | Max concurrent Gemini requests (`1..5`) |
| `MAILOPS_GMAIL_PROVIDER` | `mock` | Mailbox provider: `mock` or `gmail` |
| `GMAIL_PAGE_SIZE` | `10` | Base Gmail list page size (`1..100`) |
| `GMAIL_MAX_PAGES` | `10` | Max pages per sync run (`1..100`) |
| `GMAIL_MAX_MESSAGES` | `50` | Max messages fetched per initial sync (`1..500`) |
| `GMAIL_SCOPE` | `https://www.googleapis.com/auth/gmail.readonly` | Strictly read-only OAuth scope |
| `GMAIL_CREDENTIALS_PATH` | `./credentials.json` | Local path to Google Cloud OAuth client JSON |
| `GMAIL_TOKEN_PATH` | `.data/gmail-tokens.enc.json` | Local path for encrypted OAuth token envelope |
| `GMAIL_OAUTH_REDIRECT_URI` | `http://127.0.0.1:<port>/oauth2callback` | Optional explicit loopback callback URI override |
| `MAILOPS_TOKEN_ENCRYPTION_KEY` | *(blank)* | Optional 64-hex-char AES-256 key (required on non-Windows OSes without DPAPI) |

---

## 5. CLI & Verification Commands

| Command | Description |
|---|---|
| `npm run dashboard` | Start localhost dashboard at `http://127.0.0.1:4173` (supports `--port <n> --db <path>`) |
| `npm start` | Launch interactive CLI email triage & local draft review menu |
| `npm run demo` | Offline CLI triage pipeline demo (static approve, simulated only) |
| `npm run demo:reject` | Offline CLI triage pipeline demo (static reject, zero actions executed) |
| `npm run demo:ai` | Offline AI intelligence classification & validation demo |
| `npm run demo:gmail` | Offline read-only Gmail normalization & paginated sync demo |
| `npm run demo:drafts` | Offline local draft generation, revision, and approval demo |
| `npm run demo:autonomous` | Separate HazelJS `@Autonomous` (`simulation: true`) demo |
| `npm run eval:retrieval` | Thread- and message-level retrieval evaluation (`--update-baseline`, `--record-candidates`, `--json`) |
| `npm run typecheck` | TypeScript strict type-checking (`tsc --noEmit`) |
| `npm test` | Full offline Vitest suite (`513` tests across `25` test files) |
| `npm run build` | Production TypeScript compilation to `dist/` |
| `npm audit` | Dependency vulnerability check |

---

## 6. Project Structure

```text
hazel-mailops/
├── docs/
│   ├── ARCHITECTURE.md        # Technical architecture, HazelJS integrations & env reference
│   ├── RETRIEVAL_EVALUATION.md # Retrieval metrics, dataset rules and failure-review workflow
│   └── screenshots/           # Synthetic Practice Mode screenshots
├── src/
│   ├── agent/                 # HazelJS @Agent, @Tool, and deterministic PlannerLLM
│   ├── ai/                    # Provider-independent AI interface, Zod schemas, Mock & Gemini providers
│   ├── approval/              # Human approval contracts and CLI providers
│   ├── autonomous/            # Separate HazelJS @Autonomous / @Observe / @Capability demo
│   ├── config/                # Local .env loader and RuntimeSafetyConfig guards
│   ├── context/               # Grounded signal/follow-up extractor and @hazeljs/rag BM25 retriever
│   ├── dashboard/             # Localhost HTTP server, DashboardService, CLI, and public/ ES modules
│   ├── drafts/                # Draft lifecycle state machine, direct editing, validation, SQLite store
│   ├── email/                 # Synthetic CLI sample emails
│   ├── eval/                  # @hazeljs/eval Golden Suite plus message-level retrieval evaluation
│   ├── execution/             # Single-use authorization ledger and simulated ActionExecutor
│   ├── gmail/                 # Read-only Gmail provider, OAuth PKCE flow, DPAPI token store, MIME normalizer
│   ├── persistence/           # Built-in node:sqlite store, snapshots, follow-ups, secret redaction
│   ├── pipeline/              # Core EmailOperationsPipeline orchestrator with Gatekeeper HITL adapter
│   ├── policy/                # Deterministic policy gate, @hazeljs/agent-gatekeeper, injection scanner
│   ├── triage/                # Deterministic rule-based triage & entity extractor
│   └── ui/                    # Sanitized terminal report formatters
├── tests/                     # 25 Vitest suites (513 unit, security, Gatekeeper, reliability & eval tests)
├── .env.example               # Placeholder-only environment configuration
├── SECURITY.md                # Security architecture, privacy boundaries & reporting policy
├── vitest.config.mts          # Offline test isolation config
└── package.json
```


## Intelligence layers added after 6ceaaf9

- `src/context/related-context.ts`: evidence-gated BM25 retrieval with chunking, supersession, abstention and confidence labels.
- `src/facts/fact-extractor.ts` and `src/drafts/evidence.ts`: deterministic fact extraction; draft claims are classified supported / outdated / contradicted / unsupported. Blocking kinds are amount, date, identifier and payment status.
- `src/inbox/`: `commitments.ts`, `attention.ts` (thread states and daily briefing), `timeline.ts`, `mailbox-search.ts`. All pure functions over the local snapshot, with citations.
- `src/persistence/feedback-store.ts`: append-only human feedback; `backup.ts`: backup, verify, restore, diagnostics.
- `src/ai/metered-provider.ts`: optional wrapper recording latency, outcome and error class.
- Incremental Gmail sync (history ids with a bounded full-sync fallback when the id expires) already existed in `dashboard-service.ts` and `live-provider.ts`; it remains read-only.
