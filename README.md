# Hazel MailOps

**A calm, local AI email assistant that helps you see what needs your attention, track follow-ups, and prepare replies safely — while you stay in complete control.**

> **Safety First:** Hazel MailOps runs locally on your computer (`127.0.0.1`), connects to Gmail in **strictly read-only mode**, requires your explicit approval before saving any reply, and **never sends, edits, or deletes emails** in Gmail.

---

## What Hazel MailOps Does

Managing a busy inbox means sorting urgent customer issues, unanswered questions, deadlines, and billing notices from routine updates and noise. Hazel MailOps helps everyday professionals, founders, managers, and small teams turn incoming emails into clear, manageable work:

- **Today (`#my-day`):** Start with one clear daily view of replies waiting for your review, urgent or flagged emails, open follow-ups, and recent completed work.
- **Inbox (`#inbox`):** Read emails comfortably with plain-language key takeaways, extracted sender questions, deadlines, details to double-check before replying, and related earlier emails from your saved inbox.
- **Suggested Replies (`#drafts`):** Compare the original email side-by-side with a suggested reply, edit the subject or message directly, ask Hazel for changes, review version history, approve locally, and copy approved reply text with one click.
- **Follow-ups (`#followups`):** Track conversations with unanswered questions, deadlines, or customer requests across **Needs follow-up**, **Completed**, and **Dismissed** views without changing anything in Gmail.
- **Insights, Activity & Security (`#intelligence`, `#activity`, `#security`):** See how emails were prioritized, browse a read-only history of your decisions, and review active safety protections with optional expandable technical details.

---

## Screenshots (Offline Practice Mode)

> All screenshots below were captured in **Practice Mode** using fictional sample emails. No real Gmail account or personal email data is shown.

### Today — Daily Priorities & Open Follow-ups
![Hazel Today workspace in offline Practice Mode](docs/screenshots/today-overview.png)

### Inbox — Key Takeaways, Sender Questions & Related Emails
![Hazel Inbox reading pane showing key takeaways, sender questions, follow-up tracking, and related emails](docs/screenshots/inbox-detail.png)

### Suggested Replies — Side-by-Side Review, Direct Editing & Local Approval
![Hazel Suggested Replies workspace showing edited Version 2 reply alongside the original email](docs/screenshots/draft-review.png)

### Follow-ups — Unanswered Questions, Deadlines & Open Requests
![Hazel Follow-ups view organizing conversations needing follow-up](docs/screenshots/followups-view.png)

### Insights — Clear Priorities & Details to Verify
![Hazel Insights cards showing suspicious content protection and urgent issues](docs/screenshots/insights-view.png)

### Settings — Connection Status, Safety Protections & Theme
![Hazel Settings view showing Practice Mode, safety protections, theme selector, and reviewer name](docs/screenshots/settings-safety.png)

---

## Quick Start (Offline Practice Mode)

You can try the full application immediately with built-in sample emails — no Gmail account or API key required.

### Prerequisites
- **Node.js** `22.13+`, `24+`, or `26+`
- **npm** (included with Node.js)

### Install & Run

```bash
git clone https://github.com/sufyan-builds/hazel-mailops.git
cd hazel-mailops
npm ci
npm run dashboard
```

Open **http://127.0.0.1:4173** in your browser. Hazel starts in **Practice Mode** with 10 realistic sample emails (a multi-question sales inquiry, urgent customer complaint, meeting request, multi-message work thread with a deadline, overdue invoice, marketing offer, automated notification, personal note, and a suspicious email blocked for safety).

---

## Optional: Connect Your Gmail Account (Read-Only)

When you are ready to inspect a real inbox (we recommend starting with a test Gmail account):

1. Open [Google Cloud Console](https://console.cloud.google.com/), create or select a project, and enable the **Gmail API**.
2. Configure the **OAuth consent screen** (External, Testing mode), add your test Gmail address under **Test users**, and add only the read-only scope:
   `https://www.googleapis.com/auth/gmail.readonly`
3. Create an **OAuth client ID**:
   - **Desktop app** (recommended for localhost), **or**
   - **Web application** with Authorized redirect URI `http://127.0.0.1:4173/oauth2callback`.
4. Download the client JSON file and save it as `credentials.json` in the project root (automatically ignored by Git).
5. Copy `.env.example` to `.env` (also ignored by Git) and set:
   ```dotenv
   MAILOPS_GMAIL_PROVIDER=gmail
   DRY_RUN=true
   ALLOW_EXTERNAL_WRITES=false
   ```
6. Start `npm run dashboard`, open **Settings**, and click **Connect Gmail**.
7. Click **Sync Inbox** to load recent inbox emails (read-only). You can disconnect at any time from **Settings → Disconnect Gmail** to revoke access and clear cached local data.

### Optional: Enable Live Gemini Summaries

To use Google's Gemini API instead of the built-in offline practice summaries, add your server-side API key to local `.env`:

```dotenv
MAILOPS_AI_PROVIDER=gemini
GEMINI_API_KEY=your_local_key_here
GEMINI_MODEL=gemini-3.5-flash-lite
```

> **Note:** When live Gemini is enabled, bounded email text (up to 4,000 characters) is sent server-side to Google's Generative Language API and may incur usage according to your Google AI Studio / Cloud plan. Passive page loads never trigger Gemini or Gmail API calls.

---

## Safety Boundaries & What Is Not Automated

| Action | Behavior |
|---|---|
| Reading Gmail | Runs only when you click **Sync Inbox** or **Load Older Emails** (strictly read-only) |
| Summarizing emails | Runs in bounded batches (up to 10 emails) after explicit sync, or on demand when you click **Analyze This Email** |
| Suspicious content protection | Automatically checks emails for hidden prompt-injection instructions and blocks suggested replies when detected |
| Suggested replies | Prepared only when you ask; every manual edit or AI revision saves a new version for fresh review |
| Approving a reply | Never automated — requires your name and explicit confirmation of the exact reply version |
| Sending emails or editing Gmail | **Permanently disabled.** Approved replies stay saved on your computer; use **Copy Reply** to paste into Gmail whenever you choose to send manually |

---

## Current Limitations

- **Single-user local application:** Designed to run on `127.0.0.1` for one local user, not as a hosted multi-tenant SaaS service.
- **No email sending or Gmail draft write-back:** Hazel does not send emails, modify Gmail read/unread state, or create drafts inside Gmail.
- **Bounded inbox coverage:** Syncs recent Inbox messages in bounded batches (default 50 initially, plus on-demand **Load Older Emails**).
- **External AI privacy boundary:** Only Practice Mode is 100% offline. Enabling live Gemini sends bounded email content to Google's API server-side.
- **Local storage boundary:** Data and history are stored locally in `.data/mailops.sqlite` (not a cloud database or HazelJS Durable Execution cluster). On macOS/Linux, set a 64-hex-character `MAILOPS_TOKEN_ENCRYPTION_KEY` in `.env` for encrypted Gmail token storage (Windows uses DPAPI automatically).
- **Heuristic safety screening:** Suspicious-content detection reduces risk as defense-in-depth, not an absolute guarantee — always read the original email before acting.

---

## Verification & Technical Documentation

```bash
npm run typecheck   # TypeScript strict type-checking
npm test            # 304 offline automated tests across 17 test files
npm run build       # Production TypeScript build
npm audit           # Dependency vulnerability check
```

- **Engineering Architecture, HazelJS Agent OS Integrations & Environment Reference:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- **Security Architecture & Vulnerability Reporting:** [SECURITY.md](SECURITY.md)

### Troubleshooting

- **`redirect_uri_mismatch` during Google sign-in:** Ensure `http://127.0.0.1:4173/oauth2callback` matches your Google Cloud OAuth client's Authorized redirect URIs, or use a Desktop OAuth client.
- **Google shows "Access blocked" in Testing mode:** Add your Gmail address under **Google Cloud Console → Google Auth Platform → Audience → Test users**.
- **Missing recent email:** Click **Sync Inbox** in Inbox or Today (top-bar **Refresh** reloads your saved local view without calling Gmail or Gemini).
- **Reset local data:** Stop the dashboard and delete `.data/mailops.sqlite*` (and `.data/gmail-tokens.enc.json` to clear local tokens).

---

## License

MIT — see [`package.json`](package.json).
