# Hazel MailOps

**A local, human-in-the-loop AI email operations assistant built on [HazelJS](https://github.com/hazel-js/hazeljs).**

> **Project Status & Safety Notice:** Hazel MailOps is an **experimental, single-user localhost MVP**. It connects to Gmail strictly in **read-only mode** (`gmail.readonly`), runs **bounded** AI analysis on demand or after an explicit inbox sync, prepares **local** reply drafts that require explicit human review and approval, and **never sends, edits, or deletes emails** in Gmail.

---

## Table of Contents

1. [What Hazel MailOps Is](#1-what-hazel-mailops-is)
2. [Problem It Solves](#2-problem-it-solves)
3. [Implemented Capabilities](#3-implemented-capabilities)
4. [Screenshots (Offline Demo Mode)](#4-screenshots-offline-demo-mode)
5. [Architecture & Technology Stack](#5-architecture--technology-stack)
6. [How Gmail Read-Only Integration Works](#6-how-gmail-read-only-integration-works)
7. [How Gemini Email Analysis Works](#7-how-gemini-email-analysis-works)
8. [Bounded Automatic Analysis After Explicit Sync](#8-bounded-automatic-analysis-after-explicit-sync)
9. [Local Draft Generation, Revision, Approval & Audit History](#9-local-draft-generation-revision-approval--audit-history)
10. [What Is and Is Not Automated](#10-what-is-and-is-not-automated)
11. [Current Limitations & Known Gaps](#11-current-limitations--known-gaps)
12. [Security Model & Privacy Boundaries](#12-security-model--privacy-boundaries)
13. [Installation & Local Setup](#13-installation--local-setup)
14. [Environment Variable Configuration](#14-environment-variable-configuration)
15. [Google OAuth Setup (Strictly Read-Only)](#15-google-oauth-setup-strictly-read-only)
16. [Gemini API Configuration](#16-gemini-api-configuration)
17. [Running the Local Dashboard & CLI](#17-running-the-local-dashboard--cli)
18. [Running Tests, Typecheck & Build](#18-running-tests-typecheck--build)
19. [Troubleshooting](#19-troubleshooting)
20. [Project Structure](#20-project-structure)

---

## 1. What Hazel MailOps Is

Hazel MailOps is a local TypeScript application that helps an individual inspect an inbox, identify which emails actually need attention or a reply, understand missing context, and prepare reply drafts locally under explicit human review.

It runs **100% locally** on `127.0.0.1` using Node.js, HazelJS Agent OS (`@hazeljs/agent`, `@hazeljs/agent-gatekeeper`, `@hazeljs/rag`, `@hazeljs/eval`, `@hazeljs/autonomous`), built-in SQLite (`node:sqlite`), and a zero-dependency browser UI. Out of the box, it starts in **offline Practice Mode** using fictional sample emails and a deterministic mock AI provider—no API keys or Google account are required to try it. When live Gemini analysis is enabled, bounded email text is sent to Google's Generative Language API server-side (not fully offline).

---

## 2. Problem It Solves

Busy inboxes mix urgent human requests, follow-ups, billing alerts, newsletters, and automated notifications. Handing an entire inbox directly to an autonomous AI agent is risky: untrusted email text can contain prompt-injection attempts, models can hallucinate commitments or dates, and unbounded background LLM calls waste quota and money.

Hazel MailOps explores a safer local pattern:
- **AI advises; deterministic code governs.** Model output is strictly schema-validated and cannot authorize actions or override policy.
- **Read-only mailbox access.** Gmail access is locked to `https://www.googleapis.com/auth/gmail.readonly`.
- **Human approval is explicit and version-bound.** Suggested replies stay local in SQLite and require human inspection and confirmation of the exact draft version and SHA-256 content hash.

---

## 3. Implemented Capabilities

- **Localhost Operations Dashboard (`127.0.0.1` only):** Eight views (**Today**, **Inbox**, **Follow-Ups**, **Review Replies**, **Insights**, **History**, **Security**, **Settings**) with light/dark/system themes, keyboard shortcuts, and responsive desktop/mobile layouts.
- **Offline Practice Mode (Default):** Deterministic mock Gmail provider and mock AI provider with 10 realistic synthetic scenarios (multi-question sales inquiry, urgent complaint, scheduling request, 2-message work thread with deadline, overdue invoice, marketing, automated CI alert, personal note, and prompt-injection attack) for zero-cost, reproducible demos and testing.
- **Grounded Follow-Up Intelligence & Signal Extraction:** Deterministically extracts literal questions asked, timing/deadline phrases, commitments, and multi-message thread summaries without fabricating dates or facts, paired with a durable local SQLite **Follow-Ups** tracker (`Open` / `Done` / `Dismissed`) governed by Gatekeeper.
- **Local Related-Context Retrieval (`@hazeljs/rag` BM25):** Retrieves cited same-thread and relevant prior local emails using `@hazeljs/rag`'s zero-API-key `BM25` scorer over account-isolated SQLite snapshots while quarantining any historical email containing prompt-injection signals.
- **Live Read-Only Gmail Integration (`MAILOPS_GMAIL_PROVIDER=gmail`):**
  - Google OAuth 2.0 Authorization Code + PKCE (S256), single-use expiring state, strict loopback redirect URI validation, and post-exchange scope verification (`gmail.readonly` only).
  - Encrypted local token storage using **AES-256-GCM + Windows DPAPI** (or an explicit 256-bit `MAILOPS_TOKEN_ENCRYPTION_KEY` on non-Windows hosts)—never plaintext refresh tokens.
  - Bounded `INBOX` synchronization, incremental `users.history.list` sync with HTTP 404 full-sync fallback, on-demand **Load Older Emails** pagination, and multi-message thread hydration.
  - Safe MIME multipart normalization, base64url + quoted-printable body decoding, RFC 2047 header decoding, HTML-to-plain-text sanitization, and attachment metadata extraction (attachment bytes are never downloaded).
- **Live Server-Side Gemini Integration (`MAILOPS_AI_PROVIDER=gemini`):**
  - Provider-independent `EmailIntelligenceProvider` backed by Google's Gemini REST API (default model `gemini-3.5-flash-lite`) with structured JSON output and independent Zod v4 `.strict()` validation.
  - Bounded timeouts, concurrency limits, transient-only retries, session token-usage visibility, and content-hash caching.
- **Editable Human-Approved Local Drafting & Versioning:**
  - Local draft generation, **direct human subject/body editing** (`POST /api/drafts/:id/edit`), AI-assisted revision requests creating immutable new versions (`v1 → v2 → ...`), SHA-256 `(versionNumber, contentHash)` + optimistic-lock approval binding, SQLite immutability triggers, one-click **Copy Reply Text** for manual pasting into Gmail, and read-only approval history.
- **Native HazelJS Gatekeeper Governance (`@hazeljs/agent-gatekeeper`):**
  - Enforces default-deny policies (`mode: 'enforce'`, `defaultDecision: 'deny'`, critical SQLite `AuditSink`) across all state-changing dashboard operations (analysis, draft generation, direct editing, revision, approval, rejection, follow-up updates) and the `EmailOperationsPipeline` `AgentRuntime` (`ToolAuthorizationGate` with fingerprint-bound, single-use HITL approvals).
  - Passive `GET` endpoints use side-effect-free `gatekeeper.simulate()` previews only.
- **Durable Local Persistence, Idempotency & Audit Trail:**
  - Single SQLite database (`node:sqlite`, zero native DB dependencies) storing account-isolated mailbox snapshots, cached AI analyses, follow-up statuses, execution records, draft versions/decisions, and a redacted append-only audit log.
- **HazelJS Agent OS, Golden Eval Suite & Autonomous Runtime:**
  - Primary `@Agent` / `@Tool` / `AgentRuntime` pipeline governed by Gatekeeper and single-use `ActionExecutor` ledger, a deterministic `@hazeljs/eval` Golden Evaluation Suite (`src/eval/mailops-eval.ts`) covering 11 scenarios + RAG retrieval metrics, and a separate `@Autonomous` / `@Observe` / `@Capability` (`simulation: true`) AAR demo.

---

## 4. Screenshots (Offline Demo Mode)

> All screenshots below were captured from the **offline Practice Mode** (`MAILOPS_GMAIL_PROVIDER=mock`, `MAILOPS_AI_PROVIDER=mock`) using purely fictional sample emails. No real Gmail account or personal email data is shown.

### Today — Daily Priorities & Pending Reviews
![Hazel Today workspace in offline Practice Mode](docs/screenshots/today-overview.png)

### Inbox — Conversation Thread, Extracted Signals, Gatekeeper Preview & HazelJS RAG Context
![Hazel Inbox reading pane showing thread, extracted questions/deadlines, Gatekeeper status, and RAG context](docs/screenshots/inbox-detail.png)

### Follow-Ups — Grounded Questions, Deadlines & Local Tracking
![Hazel Follow-Ups workspace tracking unanswered questions, deadlines, and customer requests locally](docs/screenshots/followups-view.png)

### Review Replies — Editable Local Drafts & Human Approval
![Hazel Review Replies workspace showing edited Version 2 draft, verification checklist, and approval controls](docs/screenshots/draft-review.png)

### Insights — Plain-Language Classifications & Safety Warnings
![Hazel Insights cards highlighting blocked prompt injection and urgent complaint](docs/screenshots/insights-view.png)

### Settings — Connection Status, Safety Protections & Theme
![Hazel Settings view showing Practice Mode, read-only guarantee, and safety protections](docs/screenshots/settings-safety.png)

---

## 5. Architecture & Technology Stack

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

- **Runtime:** Node.js `^22.13.0 || ^24.0.0 || >=26.0.0` (uses built-in `node:sqlite`, `node:http`, `node:crypto`, and native `fetch`)
- **Language:** TypeScript (strict mode)
- **Framework (Active Usage):**
  - `@hazeljs/agent` (`2.0.16`) — `@Agent`, `@Tool`, `AgentRuntime`, `ToolAuthorizationGate`
  - `@hazeljs/agent-gatekeeper` (`2.0.16`) — default-deny `AgentGatekeeper`, `fromFunction`, `fromHazelTool`, `simulate()`, critical SQLite `AuditSink`, fingerprint-bound HITL approvals
  - `@hazeljs/rag` (`2.0.16`) — local zero-API-key `BM25` related-context retrieval with prompt-injection quarantine
  - `@hazeljs/eval` (`2.0.16`) — deterministic golden dataset & RAG retrieval evaluation (`runGoldenDataset`, `evaluateRetrieval`)
  - `@hazeljs/autonomous` (`2.0.16`) — separate `@Autonomous` / `@Observe` / `@Capability` (`simulation: true`) AAR demo
  - `@hazeljs/core` (`2.0.16`) — required peer dependency
- **Validation:** Zod v4 (`.strict()` schemas on provider responses, API payloads, and runtime config)
- **Frontend:** Native HTML, semantic CSS design tokens, and zero-dependency Vanilla JavaScript ES modules (zero `innerHTML`, strict Content-Security-Policy)
- **Testing:** Vitest 5 (`304` automated tests across `17` test files, including Gatekeeper integration and `@hazeljs/eval` golden evaluation)

---

## 6. How Gmail Read-Only Integration Works

When `MAILOPS_GMAIL_PROVIDER=gmail` is configured:
1. **OAuth Consent:** Clicking **Connect Gmail** in Settings initiates an Authorization Code + **PKCE S256** flow with an expiring single-use `state` parameter, redirecting to `http://127.0.0.1:<port>/oauth2callback`.
2. **Strict Scope Enforcement:** Hazel requests only `https://www.googleapis.com/auth/gmail.readonly`. After token exchange, returned scopes are verified—if any write/send/modify scope (`gmail.send`, `gmail.modify`, `gmail.compose`, `mail.google.com`) is present or `gmail.readonly` is missing, Hazel revokes the token and aborts.
3. **Encrypted Storage:** Tokens are encrypted with AES-256-GCM wrapped by Windows DPAPI (`CurrentUser`) on Windows (or a 256-bit `MAILOPS_TOKEN_ENCRYPTION_KEY` on other OSes) and stored in `.data/gmail-tokens.enc.json` (gitignored).
4. **Read-Only Sync & Pagination:** `LiveGmailMailboxProvider` executes **HTTP `GET` requests only** (`/profile`, `/messages`, `/messages/{id}?format=full`, `/threads/{id}?format=full`, `/history`). Initial sync fetches a bounded batch of recent `INBOX`-labeled messages (`GMAIL_MAX_MESSAGES`, default `50`). Subsequent syncs use incremental `users.history.list` (falling back to bounded full sync on HTTP 404). Users can fetch deeper pages on demand via **Load Older Emails**.
5. **Disconnect:** Clicking **Disconnect Gmail** revokes the token with Google, zero-overwrites and deletes the encrypted local token file, and clears the local account cache.

---

## 7. How Gemini Email Analysis Works

When `MAILOPS_AI_PROVIDER=gemini` and `GEMINI_API_KEY` are set in local `.env`:
- Every request runs **server-side only** via `x-goog-api-key` header—never from browser JavaScript.
- Email bodies are truncated to `4,000` characters before entering the prompt, while the local reading pane can display up to `20,000` characters.
- A pre-AI heuristic scanner checks sender, subject, and body for prompt-injection patterns; flagged messages skip AI generation and route directly to human review.
- Gemini returns structured JSON (`category`, `priority`, `priorityReason`, `intent`, `summary`, `suggestedNextAction`, optional `suggestedResponse`, `confidence`, `uncertainty`), which is independently validated with Zod v4 `.strict()`.
- **API Cost Notice:** Using live Gemini calls Google's Generative Language API and can incur API usage or quota consumption depending on your Google AI Studio / Cloud billing plan. Session call and token counts are visible under **Settings → Advanced technical & connection details**.

---

## 8. Bounded Automatic Analysis After Explicit Sync

To balance usability with cost control:
- **Never on page load or passive `GET`:** Starting the dashboard, refreshing the browser, or switching views triggers **zero** Gmail API calls and **zero** Gemini API calls (all `GET` endpoints read strictly from SQLite snapshots).
- **Bounded batch after explicit Sync Inbox:** When you click **Sync Inbox** (`POST /api/inbox/sync`), Hazel syncs recent Gmail changes and automatically analyzes a bounded batch of up to **10** newly synced or unanalyzed inbox emails, prioritizing newly arrived and unread non-promotional messages first.
- **Cached & resumable:** Each analysis is keyed by the message's SHA-256 content hash (`mailbox_analyses`). Already-analyzed emails are skipped on subsequent syncs. If Gemini returns a rate-limit/quota error, the batch stops cleanly and preserves completed results.
- **On-demand controls:** You can also analyze the next 10 unanalyzed emails via **Analyze Next 10** (`POST /api/inbox/analyze-batch`) or analyze a single email via **Analyze This Email** (`POST /api/inbox/:messageId/analyze`).

---

## 9. Local Draft Generation, Revision, Approval & Audit History

1. **Draft Generation (`POST /api/drafts/generate`):** Governed by HazelJS Gatekeeper (`generate_local_draft`). Generates a reply candidate using the source email, thread context, and validated analysis, validates recipient/subject/body/injection safety, and saves `v1` in `pending_review`.
2. **Direct Human Editing (`POST /api/drafts/:id/edit`) & AI Revision (`POST /api/drafts/:id/revise`):** Governed by Gatekeeper (`edit_local_draft`, `revise_local_draft`). Both direct human edits and AI-assisted revisions create immutable new versions (`v2`, `v3`, ...) while preserving earlier versions (never mutating approved rows). Every new version requires fresh human approval.
3. **Explicit Local Approval (`POST /api/drafts/:id/approve`):** Governed by Gatekeeper (`approve_local_draft`) and `EmailDraftingService`. Requires a non-reserved human reviewer name, explicit confirmation checkbox, matching `versionNumber`, matching SHA-256 `contentHash`, and optimistic `lockVersion`. Stale or modified drafts are rejected (`409`).
4. **Immutable Local State, Copy-to-Gmail & Audit Trail:** Approved drafts are protected by SQLite triggers, remain strictly `local_only` (with one-click **Copy Reply Text** for manual pasting into Gmail), and every Gatekeeper/human decision is recorded in `audit_events` with secrets and raw bodies redacted.

---

## 10. What Is and Is Not Automated

| Capability | Automated? | Details |
|---|---|---|
| Inbox sync from Gmail | **Manual trigger** | Runs only when you click **Sync Inbox** or **Load Older Emails** (never on startup or passive `GET`) |
| Bounded AI triage | **Bounded after explicit sync** | Analyzes up to 10 new/unanalyzed emails per sync; cached by content hash; manual batch & single-email analysis also available |
| Prompt-injection screening | **Automatic** | Deterministic heuristic check runs before AI analysis and draft generation |
| Draft reply generation | **Manual trigger** | Runs when you click **Draft a Reply** (or **Prepare Suggested Replies** in offline Practice Mode) |
| Approving a draft | **Never automated** | Requires explicit human review and confirmation of exact version + content hash |
| Creating a Gmail draft | **Disabled** | Blocked by `DRY_RUN=true`, `ALLOW_EXTERNAL_WRITES=false`, and read-only OAuth scope |
| Sending, deleting, or modifying Gmail | **Permanently disabled** | No sending endpoint or Gmail write adapter exists (`allowEmailSending: false`) |

---

## 11. Current Limitations & Known Gaps

- **Experimental single-user localhost MVP:** Built for local single-user operation on `127.0.0.1` only. Not designed for public hosting, multi-user authentication, or SaaS deployment.
- **No email sending or Gmail draft write-back:** Approved replies are saved locally in SQLite only; use **Copy Reply Text** to paste and send manually in Gmail if you wish to send them.
- **SQLite persistence ≠ HazelJS Durable Execution:** Local SQLite provides durable snapshots, idempotency, follow-up state, immutable draft history, and audit logging, while `AgentRuntime` HITL pause/resume currently runs in-process rather than via a HazelJS SQL `DurableRunStore`.
- **External Gemini API processing:** Enabling live `MAILOPS_AI_PROVIDER=gemini` sends bounded email content (up to 4,000 chars) to Google's Generative Language API—only offline Practice Mode (`MAILOPS_AI_PROVIDER=mock`, `MAILOPS_GMAIL_PROVIDER=mock`) is 100% offline.
- **Separate Autonomous AAR demo:** `src/autonomous/` demonstrates `@hazeljs/autonomous` (`simulation: true`, in-memory store) separately from the primary dashboard & `EmailOperationsPipeline` workflow.
- **Bounded Inbox coverage:** Syncs recent `INBOX`-labeled emails in bounded batches (default 50 on initial sync, plus on-demand **Load Older Emails**). It does not download or index an entire multi-thousand-message mailbox automatically.
- **Heuristic prompt-injection defense:** The regex/pattern scanner reduces obvious prompt-injection risks, but heuristic scanning is defense-in-depth—not an unbreakable barrier. Always read the original email before acting.
- **Local SQLite audit log:** Append-only through the application interface, not a cryptographically tamper-proof compliance ledger (anyone with local OS access can edit or delete `.data/mailops.sqlite`).
- **Windows DPAPI token wrapping:** Automatic OS-level key wrapping uses Windows DPAPI (`CurrentUser`). On macOS/Linux, you must supply a 64-hex-character `MAILOPS_TOKEN_ENCRYPTION_KEY` in `.env` (Hazel refuses plaintext token storage).

---

## 12. Security Model & Privacy Boundaries

See [SECURITY.md](SECURITY.md) for the complete security architecture and vulnerability reporting guidance. Key invariants:
- Dashboard binds strictly to `127.0.0.1`, checks `Host` (DNS-rebinding defense), enforces `Origin` + `Sec-Fetch-Site` + `X-MailOps-Request: 1` on `POST` routes (CSRF defense), and serves strict CSP headers with zero `innerHTML` sinks.
- `DRY_RUN=true`, `ALLOW_EXTERNAL_WRITES=false`, and hardcoded `allowEmailSending: false` are enforced at runtime in [src/config/runtime-config.ts](src/config/runtime-config.ts).
- `.env`, `credentials.json`, `*.enc.json`, and `.data/` are gitignored and never exposed to browser JavaScript or audit logs.

---

## 13. Installation & Local Setup

### Prerequisites
- **Node.js** `22.13+`, `24+`, or `26+` (required for built-in `node:sqlite` and Vitest 5)
- **npm** (included with Node.js)

### Clone and Install

```bash
git clone https://github.com/sufyan-builds/hazel-mailops.git
cd hazel-mailops
npm ci
```

### Quick Start in Offline Practice Mode (Zero Credentials Needed)

```bash
npm run dashboard
```

Open **http://127.0.0.1:4173** in your browser. Hazel starts immediately in Practice Mode using fictional sample emails and the deterministic offline mock AI provider.

---

## 14. Environment Variable Configuration

Copy [`.env.example`](.env.example) to `.env` (gitignored) only when you want to customize local settings or enable live Gemini / read-only Gmail:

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

## 15. Google OAuth Setup (Strictly Read-Only)

Use a **test Gmail account** when trying live integration:

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create or select a project.
2. Enable the **Gmail API** under **APIs & Services → Library**.
3. Configure the **OAuth consent screen** (External, Testing mode) and add your test Gmail address under **Test users**. Add only the `https://www.googleapis.com/auth/gmail.readonly` scope.
4. Under **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - **Desktop app** (recommended for localhost), **or**
   - **Web application** with Authorized redirect URI set to **exactly** `http://127.0.0.1:4173/oauth2callback`.
5. Download the OAuth JSON and save it as `credentials.json` in the project root (gitignored).
6. In `.env`, set:
   ```dotenv
   MAILOPS_GMAIL_PROVIDER=gmail
   DRY_RUN=true
   ALLOW_EXTERNAL_WRITES=false
   ```
7. Start `npm run dashboard`, open **http://127.0.0.1:4173/#settings**, verify the status shows **Ready to connect** and **Read-only**, and click **Connect Gmail**.

---

## 16. Gemini API Configuration

1. Obtain a Gemini API key from [Google AI Studio](https://aistudio.google.com/).
2. Add it only to your local `.env` file (never commit `.env`):
   ```dotenv
   MAILOPS_AI_PROVIDER=gemini
   GEMINI_API_KEY=your_local_key_here
   GEMINI_MODEL=gemini-3.5-flash-lite
   ```
3. Restart `npm run dashboard`. Gemini is never called on startup or passive page loads; it runs only during explicit sync batch triage, **Analyze Next 10**, **Analyze This Email**, or **Draft a Reply**.

---

## 17. Running the Local Dashboard & CLI

All commands below match [`package.json`](package.json):

| Command | Description |
|---|---|
| `npm run dashboard` | Start the localhost dashboard at `http://127.0.0.1:4173` (supports `--port <n> --db <path>`) |
| `npm start` | Launch the interactive CLI email triage & local draft review menu |
| `npm run demo` | Run the offline CLI triage pipeline demo (static approve, simulated only) |
| `npm run demo:reject` | Run the offline CLI triage pipeline demo (static reject, zero actions executed) |
| `npm run demo:ai` | Run the offline AI intelligence classification & validation demo |
| `npm run demo:gmail` | Run the offline read-only Gmail normalization & paginated sync demo |
| `npm run demo:drafts` | Run the offline local draft generation, revision, and approval demo |
| `npm run demo:autonomous` | Run the HazelJS Autonomous Application Runtime (`@Autonomous`, `simulation: true`) demo |

---

## 18. Running Tests, Typecheck & Build

Automated tests are isolated from your local `.env` via [`vitest.config.mts`](vitest.config.mts) so `npm test` always runs offline against deterministic mocks and never calls live Gmail or Gemini APIs.

```bash
npm run typecheck   # TypeScript strict type-checking (tsc --noEmit)
npm test            # Full Vitest suite (304 tests across 17 test files, incl. Gatekeeper & @hazeljs/eval)
npm run build       # Production TypeScript build to dist/
npm audit           # Dependency vulnerability check
```

---

## 19. Troubleshooting

- **`redirect_uri_mismatch` during Google sign-in:** Ensure `http://127.0.0.1:4173/oauth2callback` matches your Google Cloud OAuth client's Authorized redirect URIs (and `web.redirect_uris` in local `credentials.json`), or use a Desktop OAuth client.
- **Google shows "Access blocked" in Testing mode:** Add your Gmail address under **Google Cloud Console → Google Auth Platform → Audience → Test users**.
- **Missing recent email in Hazel Inbox:** Click **Sync Inbox** in Inbox or Today (the top-bar **Refresh** button reloads the local SQLite view without calling Gmail or Gemini).
- **Non-Windows token encryption error:** Set a 64-hex-character `MAILOPS_TOKEN_ENCRYPTION_KEY` in `.env` (for example generated via `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
- **Reset local data cleanly:** Stop the dashboard and delete `.data/mailops.sqlite*` (and `.data/gmail-tokens.enc.json` if you also want to clear local tokens).

---

## 20. Project Structure

```text
hazel-mailops/
├── docs/screenshots/          # Demo-only synthetic dashboard screenshots
├── src/
│   ├── agent/                 # HazelJS @Agent, @Tool, and deterministic PlannerLLM
│   ├── ai/                    # Provider-independent AI interface, Zod schemas, Mock & Gemini providers
│   ├── approval/              # Human approval contracts and CLI providers
│   ├── autonomous/            # HazelJS @Autonomous / @Observe / @Capability (simulation: true) demo
│   ├── config/                # Local .env loader and centralized RuntimeSafetyConfig guards
│   ├── context/               # Grounded signal/follow-up extractor and @hazeljs/rag BM25 retriever
│   ├── dashboard/             # Localhost-only HTTP server, DashboardService, CLI, and public/ ES modules
│   ├── drafts/                # Draft lifecycle state machine, direct editing, validation, SQLite store
│   ├── email/                 # Synthetic CLI sample emails
│   ├── eval/                  # @hazeljs/eval deterministic Golden Evaluation Suite & RAG metrics
│   ├── execution/             # Single-use authorization ledger and simulated ActionExecutor
│   ├── gmail/                 # Read-only Gmail provider, OAuth PKCE flow, DPAPI token store, MIME normalizer
│   ├── persistence/           # Built-in node:sqlite store, snapshots, follow-ups, secret redaction
│   ├── pipeline/              # Core EmailOperationsPipeline orchestrator with Gatekeeper HITL adapter
│   ├── policy/                # Deterministic policy gate, @hazeljs/agent-gatekeeper, injection scanner
│   ├── triage/                # Deterministic rule-based triage & entity extractor
│   └── ui/                    # Sanitized terminal report formatters
├── tests/                     # 17 Vitest suites (304 deterministic unit, security, Gatekeeper & eval tests)
├── .env.example               # Safe placeholder environment configuration
├── SECURITY.md                # Security architecture, privacy boundaries & reporting policy
├── vitest.config.mts          # Offline test isolation config
└── package.json
```

---

## License

MIT — see [`package.json`](package.json).
