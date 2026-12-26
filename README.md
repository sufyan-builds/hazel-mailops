# Hazel MailOps

**Your inbox, organized around what matters.**

A human-controlled AI email operations assistant that helps you understand important messages, prepare replies and keep follow-ups from slipping through the cracks.

[![License: MIT](https://img.shields.io/badge/License-MIT-1d6b55.svg)](package.json)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22.13%2B-339933.svg)](docs/ARCHITECTURE.md)
[![Gmail Read-Only](https://img.shields.io/badge/Gmail-Read--Only-1e4ec8.svg)](#privacy-and-safety)
[![Runs Locally](https://img.shields.io/badge/Runs-Locally%20on%20127.0.0.1-484d56.svg)](#try-it-locally)

[See Screenshots](#product-screenshots) · [How It Works](#how-it-works) · [Try It Locally](#try-it-locally) · [Launch Video](marketing/hazel-mailops-launch/hazel-mailops-linkedin-30s.mp4) · [Technical Architecture](docs/ARCHITECTURE.md)

![Hazel MailOps Today workspace in offline Practice Mode](docs/screenshots/today-overview.png)

> **Important:** Hazel MailOps is a local, single-user assistant. It connects to Gmail strictly in **read-only mode**, keeps approved replies on your computer, and **never sends, modifies, or deletes emails** in Gmail. Start immediately in offline **Practice Mode** with fictional sample emails — no account or API key required.

---

## The Problem

Everyday inboxes mix urgent customer requests, questions, invoices, scheduling threads, and routine notifications into one endless list:

- **Important emails get buried** under newsletters and status updates.
- **Requests and deadlines are easy to miss** inside multi-message threads.
- **Finding previous context takes time** when related emails live in separate conversations.
- **Preparing thoughtful replies takes effort**, especially when details need to be verified first.
- **Follow-ups get forgotten** once an email scrolls out of sight.

---

## What Hazel Does

- **Understands incoming email:** Summarizes messages in plain language and highlights why a message matters.
- **Highlights important messages:** Surfaces urgent requests, customer issues, and suspicious messages in one calm **Today** view.
- **Extracts questions and deadlines:** Pulls out literal sender questions, dates, and timing cues directly from the email text.
- **Finds related conversations:** Shows related emails from your saved inbox right beside the message you are reading.
- **Prepares editable suggested replies:** Drafts replies side-by-side with the original email so you can edit the wording, request revisions, review version history, and approve locally.
- **Tracks follow-ups:** Keeps unanswered questions, deadlines, and customer requests organized across **Needs follow-up**, **Completed**, and **Dismissed** lists.
- **Keeps approval and activity visible:** Records every reply you edit, approve, or reject in a clear read-only Activity log while blocking suspicious hidden instructions.

---

## Product Screenshots

> All screenshots below are real `1440 × 900` captures from offline **Practice Mode** using fictional `.example` accounts. No real Gmail data or credentials are shown.

### 1. Today — Daily Focus, Needs Attention & Open Follow-ups
![Hazel MailOps Today dashboard](docs/screenshots/today-overview.png)
*Start your day with replies awaiting review, urgent or flagged messages, open follow-ups, and recent completed decisions.*

### 2. Inbox — Key Takeaways, Sender Questions & Related Emails
![Hazel MailOps Inbox reading pane with key takeaways and related emails](docs/screenshots/inbox-detail.png)
*Read messages comfortably with extracted questions, timing signals, missing-context checklists, follow-up controls, and related earlier emails.*

### 3. Suggested Replies — Side-by-Side Review, Direct Editing & Local Approval
![Hazel MailOps Suggested Replies workspace showing edited Version 2 draft](docs/screenshots/draft-review.png)
*Compare the original email against your suggested reply, edit directly into a new version, check missing details, approve locally, and copy the text into Gmail when you choose to send.*

### 4. Follow-ups — Keep Commitments and Deadlines Visible
![Hazel MailOps Follow-ups workspace](docs/screenshots/followups-view.png)
*Track unanswered questions, deadlines, and customer requests locally across Needs follow-up, Completed, and Dismissed tabs without altering Gmail.*

### 5. Insights — Priorities, Warnings & Missing Details
![Hazel MailOps Insights view](docs/screenshots/insights-view.png)
*Review how analyzed emails were categorized, why urgent items were escalated, and which suspicious emails were blocked automatically.*

### 6. Settings & Safety — Clear Boundaries and Connection Status
![Hazel MailOps Settings and Safety Protections view](docs/screenshots/settings-safety.png)
*See active read-only protections, manage your optional Gmail connection, switch between Light, Dark, and System themes, and save your reviewer name.*

---

## How It Works

1. **Connect Gmail or open offline Practice Mode:** Launch Hazel locally and try Practice Mode immediately, or connect a Gmail account with read-only access.
2. **Review important emails:** Open **Today** or **Inbox** to see urgent messages, safety warnings, and key takeaways first.
3. **Understand requests and deadlines:** Check extracted questions, timing cues, and related earlier emails in one place.
4. **Review suggested replies:** Open **Suggested Replies** to compare Hazel's draft beside the original conversation.
5. **Edit and approve locally:** Adjust the wording yourself (or ask Hazel for revisions) and confirm the exact version under your name.
6. **Copy the approved reply into Gmail:** Click **Copy Reply** and paste into Gmail whenever you are ready to send manually.
7. **Track outstanding follow-ups:** Complete or reopen follow-ups in **Follow-ups** so commitments never slip through the cracks.

---

## Privacy and Safety

Hazel MailOps is built around explicit human control:

- **Gmail integration is strictly read-only:** Only the `gmail.readonly` permission is requested and verified.
- **No email is sent automatically:** Sending is permanently disabled; there is no Send button and no email-sending endpoint.
- **Approved replies remain local:** Approvals lock and store the exact reply version on your computer only — Hazel does not write drafts into Gmail.
- **User approval is required:** Every reply requires your name and an explicit confirmation step before it can be marked approved.
- **Practice Mode uses fictional data:** Default startup runs completely offline against synthetic `.example` emails.
- **Transparent live AI boundary:** When you opt into live Gemini summaries, bounded email content (up to 4,000 characters) is sent server-side to Google's Generative Language API. Passive page loads never trigger Gmail or Gemini calls.
- **Runs locally on your machine:** The dashboard binds strictly to `127.0.0.1`, keeps sign-in tokens encrypted locally, and never exposes secrets to the browser.

For the full security model and vulnerability reporting guidance, see [SECURITY.md](SECURITY.md).

---

## Inbox Intelligence, Evidence-Checked Drafts and Reliability Tools

All of this runs locally and deterministically (no model calls) and cites the messages it relied on.

- **Daily briefing, commitments, timelines:** `GET /api/briefing`, `/api/commitments`, `/api/timeline?threadId=`. Commitments are classified as confirmed, tentative, requested, suggested or completed; urgency is only "high" for an explicit date that is overdue or within two days.
- **Mailbox questions:** `GET /api/mailbox-question?q=` answers a fixed set of question types over the *local cache*. It is not a chatbot, and unsupported questions say so. "No results" means "not recognised in the cache", not "does not exist".
- **Feedback:** `POST /api/feedback` stores append-only human corrections. Corrections show as a visible overlay and are never turned into automatic rules.
- **Evidence-checked drafts:** every generated draft is checked for dates, amounts, reference numbers and payment claims that no provided email supports. The provided emails are the incoming message, its thread, and up to five related messages from other threads (the related ones are used only for this check and are never sent to the AI provider). If those emails disagree with each other about the same thing (for example $1,200 versus $1 for the same item, or a paid versus outstanding invoice), a draft that states either value is blocked and both sources are cited; nothing is assumed true because it is newer. Only the same sender restating a value with an explicit update ("update:", "moved to"…) resolves a conflict automatically. A draft citing a different reference number than the email it answers is also blocked. "Supported" means "appears in a provided email", not "is true", and conflicts that retrieval does not surface cannot be seen. Blocking problems fail validation; softer ones appear in *missing information*. Tone (professional, friendly, formal, concise, apologetic, follow-up) changes wording only. A passing draft is still `pending_review`; AI output never approves anything.
- **Dashboard:** the **Briefing** view shows the briefing, commitments, timelines, mailbox questions and a correction form; the Inbox has a reply-tone selector. `GET /api/ai-metrics` reports assistant call counts and latency (no content).
- **Backup and recovery:** see below.

### Backup, restore and diagnostics (PowerShell)

```powershell
npm run db:backup                              # new verified snapshot in .data/backups (nothing is ever deleted automatically)
npm run db:verify -- .data/mailops.sqlite      # integrity check
npm run db:restore -- .data/backups/<file>.sqlite .data/restored.sqlite   # restores to a NEW path only
npm run db:diagnose                            # counts of interrupted / uncertain work, no message content
```

Backup and restore only ever create new files: they never overwrite an existing file and never delete anything, including old backups. Remove old backups yourself. Backups are plain SQLite files holding local mailbox data, so treat them like the database itself.

## Current Product Status and Limitations

Hazel MailOps is intentionally transparent about what it is today:

- **Experimental single-user localhost MVP:** Built for local use on `127.0.0.1`, not as a hosted multi-user SaaS application.
- **Gmail read-only only:** Hazel reads recent Inbox messages on demand (`Sync Inbox` / `Load Older Emails`) and cannot modify labels, mark messages read, archive, or delete emails.
- **No Gmail draft write-back and no email sending:** Approved replies stay on your computer until you copy and send them manually.
- **Local SQLite persistence:** Snapshots, follow-ups, drafts, and activity logs are stored locally in `.data/mailops.sqlite`.
- **Rule-based intelligence:** commitment and follow-up detection are pattern-based and will miss things and occasionally misread. Treat the briefing as a prompt to look, not a substitute for reading.
- **Not production-ready:** Phase 6 verdict is *ready for limited private use*. No real-mailbox or live-Gmail validation and no GitHub Actions run have happened yet, and the draft evidence check is a safety net, not a guarantee: it blocked 46% of unsafe drafts in a first unseen set and, after Milestone 2 fixes, 93% (14 of 15) in a second sealed set, with a known gap for negated payment sentences such as "No payment has been received". See [docs/PRODUCTION_READINESS.md](docs/PRODUCTION_READINESS.md) and [docs/VALIDATION_PLAN.md](docs/VALIDATION_PLAN.md).
- **Heuristic suspicious-content screening:** Built-in prompt-injection checks provide defense-in-depth, not a guarantee — always read the original email before acting.

---

## Try It Locally

### Requirements
- **Node.js** `22.13+`, `24+`, or `26+`
- **npm** (included with Node.js)

### 1. Install and Run Offline Practice Mode

```bash
git clone https://github.com/sufyan-builds/hazel-mailops.git
cd hazel-mailops
npm ci
npm run dashboard
```

Open **http://127.0.0.1:4173** in your browser. Hazel launches directly in offline **Practice Mode** with 10 fictional sample emails.

### 2. Optional: Environment & Read-Only Gmail Setup

Copy [`.env.example`](.env.example) to `.env` (ignored by Git) only when you want to connect a test Gmail account or enable live Gemini summaries:

1. In [Google Cloud Console](https://console.cloud.google.com/), enable the **Gmail API**, configure an OAuth consent screen in **Testing** mode with your test address, and add only the `https://www.googleapis.com/auth/gmail.readonly` scope.
2. Create an **OAuth client ID** (**Desktop app** recommended, or **Web application** with redirect URI `http://127.0.0.1:4173/oauth2callback`), download the JSON, and save it as `credentials.json` in the project root (ignored by Git).
3. In `.env`, set:
   ```dotenv
   MAILOPS_GMAIL_PROVIDER=gmail
   DRY_RUN=true
   ALLOW_EXTERNAL_WRITES=false
   ```
   *(On macOS/Linux, also set a 64-hex-character `MAILOPS_TOKEN_ENCRYPTION_KEY`; Windows encrypts tokens automatically via DPAPI.)*
4. Restart `npm run dashboard`, open **Settings**, click **Connect Gmail**, and click **Sync Inbox**.

### 3. Optional: Enable Live Gemini Summaries

Add your Gemini API key from [Google AI Studio](https://aistudio.google.com/) to your local `.env`:

```dotenv
MAILOPS_AI_PROVIDER=gemini
GEMINI_API_KEY=your_local_key_here
GEMINI_MODEL=gemini-3.5-flash-lite
```

### 4. Testing & Verification Commands

Tests are isolated from your local `.env` and always run offline against deterministic mocks:

```bash
npm run typecheck   # TypeScript strict type-checking
npm test            # Full offline Vitest suite (513 tests across 25 test files)
npm run eval:retrieval   # Retrieval quality + regression check (28 synthetic scenarios)
npm run eval:drafts      # Draft evidence/safety eval (19 synthetic cases)
npm run bench            # Local micro-benchmarks (synthetic data)
npm run demo:intelligence  # Offline demo: briefing, commitments, timeline, evidence check
npm run build       # Production TypeScript build
npm audit           # Dependency vulnerability check
```

---

## Technical Architecture

Under the calm everyday interface, Hazel MailOps combines TypeScript, built-in `node:sqlite`, strict Zod schema validation, localhost CSRF/CSP protections, and the open-source [HazelJS](https://github.com/hazel-js/hazeljs) framework for agent orchestration, execution governance, local context retrieval, and golden evaluation testing.

For the full system diagram, HazelJS integration details, environment variable reference, CLI commands, and repository layout, see **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

---

## Credits & License

- Built independently by **Sufyan** ([`sufyan-builds`](https://github.com/sufyan-builds)) using the open-source [HazelJS](https://github.com/hazel-js/hazeljs) framework. Hazel MailOps is an independent community project and is not officially affiliated with or sponsored by HazelJS or Google.
- Licensed under the **MIT License** — see [`package.json`](package.json).
