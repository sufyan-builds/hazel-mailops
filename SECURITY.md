# Security Policy — Hazel MailOps

Hazel MailOps is an **experimental, single-user localhost application** designed with defense-in-depth boundaries between untrusted email content, AI recommendations, and mailbox permissions.

---

## Core Security Invariants (Verified in Code)

1. **Strictly Read-Only Gmail Scope**
   - Live Gmail OAuth requests only `https://www.googleapis.com/auth/gmail.readonly` (`src/gmail/oauth.ts`, `src/gmail/google-oauth.ts`).
   - Post-exchange scope verification rejects and immediately revokes tokens if Google returns `gmail.send`, `gmail.modify`, `gmail.compose`, or `https://mail.google.com/`.
   - `LiveGmailMailboxProvider` (`src/gmail/live-provider.ts`) exposes only HTTP `GET` read endpoints (`/profile`, `/messages`, `/threads`, `/history`).

2. **Email Sending Is Permanently Disabled**
   - `RuntimeSafetyConfig.allowEmailSending` is hardcoded to `false` (`src/config/runtime-config.ts`); attempting to set `ALLOW_EMAIL_SENDING=true` throws `EMAIL_SENDING_FORBIDDEN`.
   - `DRY_RUN=true` and `ALLOW_EXTERNAL_WRITES=false` are enforced by default at runtime. No email-sending endpoint or Gmail write adapter exists.

3. **Human-Approved Local Drafts Only**
   - AI recommendations are advisory only and never approve drafts or execute outward actions.
   - Local draft approval (`src/drafts/draft-service.ts`) requires an explicit non-reserved human reviewer name, exact `versionNumber`, exact SHA-256 `contentHash`, and optimistic `lockVersion`.
   - Approved draft versions are protected against mutation by SQLite triggers (`src/drafts/sqlite-draft-store.ts`) and remain strictly `local_only`.

4. **Encrypted Local OAuth Token Storage**
   - OAuth access and refresh tokens are never written to disk in plaintext or stored in SQLite audit tables.
   - `EncryptedFileGmailTokenStore` (`src/gmail/token-store.ts`) encrypts token payloads with **AES-256-GCM** using a random 256-bit key wrapped by:
     - **Windows DPAPI** (`System.Security.Cryptography.ProtectedData`, `DataProtectionScope.CurrentUser`, passed over `stdin`/`stdout` only), or
     - An explicit 64-hex-character `MAILOPS_TOKEN_ENCRYPTION_KEY` environment variable (required on non-Windows hosts).
   - If neither protection mechanism is available, Hazel **fails closed** and refuses to store plaintext tokens.
   - Disconnect (`POST /api/gmail/disconnect`) attempts remote Google token revocation and zero-overwrites before deleting the local encrypted token file.

5. **OAuth Flow Protections**
   - Authorization Code flow with **RFC 7636 PKCE (`S256`)**.
   - Cryptographically random, expiring, single-use `state` parameter with replay protection.
   - Strict URL-parsed loopback redirect URI validation (`http://127.0.0.1:<port>/oauth2callback` or `http://localhost:<port>/oauth2callback`).
   - Single-flight token refresh to prevent concurrent refresh-token races.

6. **Localhost-Only Dashboard & Browser Security**
   - Strictly binds to `127.0.0.1` only (`src/dashboard/server.ts`).
   - Validates `Host` headers against the exact bound localhost port (DNS-rebinding defense).
   - Enforces exact `Origin`, `Sec-Fetch-Site`, `application/json`, and `X-MailOps-Request: 1` headers on all state-changing `POST` endpoints (CSRF defense).
   - Serves strict Content-Security-Policy (`script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Cache-Control: no-store` on API routes.
   - Frontend JavaScript uses safe DOM construction (`createElement` + `textContent`) with zero `innerHTML` / `eval` sinks, verified by automated tests (`tests/dashboard.test.ts`).

7. **Secrets & Privacy Hygiene**
   - `GEMINI_API_KEY` and Google OAuth credentials are loaded server-side only and never sent to browser JavaScript.
   - Centralized redaction (`src/persistence/redact.ts`) scrubs API keys, OAuth tokens, client secrets, and auth headers before audit logging or error reporting.
   - `.env`, `credentials.json`, `token.json`, `client_secret*.json`, `*.enc.json`, and `.data/` are gitignored.
   - Snapshot storage in SQLite is isolated per account key (`account_key`) so disconnected sessions or different accounts do not share cached inbox views.

---

## Honest Limitations

- **Single-user local trust boundary:** Anyone with access to your OS user account can read `.env`, `credentials.json`, `.data/mailops.sqlite`, or invoke DPAPI as your Windows user. Do not run Hazel MailOps on shared or untrusted machines, and never expose port `4173` to a public network.
- **Heuristic prompt-injection scanning:** Pattern-based screening (`src/policy/injection.ts`) flags known injection markers as defense-in-depth, not a complete guarantee against novel adversarial emails. Always read the original email before acting.
- **Draft evidence check is a safety net, not a guarantee (Phase 6):** on a first set of unseen cases it missed an amount attached to the wrong invoice, an "unpaid" claim contradicting a payment confirmation, percentages, times and amounts in words (46% block recall); these were addressed in milestone 2 (93% on a second sealed set), but negated payment sentences and other phrasings can still slip through. Every draft still needs human approval and nothing can be sent. See `docs/PHASE_6_PRODUCTION_READINESS.md`.
- **Backups are unencrypted and never pruned automatically.** Backups are written via a `.partial` file and renamed only after verification; new SQLite files are owner-only on POSIX (Windows relies on the user profile ACL).
- **Unauthenticated local dashboard:** any process running as your OS user can call it; feedback and approval names are self-typed.
- **Local audit log:** SQLite `audit_events` is append-only through the application API, not cryptographically tamper-proof against local filesystem edits.

---

## Safe Setup Checklist for New Developers

1. Never commit `.env`, `credentials.json`, `*.enc.json`, `.data/`, or screenshots of real inboxes.
2. Keep `DRY_RUN=true` and `ALLOW_EXTERNAL_WRITES=false` in `.env`.
3. Use a dedicated **test Gmail account** rather than a sensitive primary mailbox when testing live OAuth.
4. Keep automated tests offline (`vitest.config.mts` overrides provider env vars to `mock` automatically).
5. If you accidentally expose a Gemini API key or Google OAuth client secret, **revoke and rotate it immediately** in Google AI Studio / Google Cloud Console.

---

## Additional controls (this release)

- **Evidence-grounded drafting:** draft claims (dates, amounts, identifiers, payment status) must appear in the provided emails; otherwise validation blocks the draft. This is a safety net, not proof of correctness.
- **AI is advisory:** AI output can never approve a draft, override a human rejection, change approval records or trigger an external action. Approval stays bound to the exact version and content hash.
- **Feedback is append-only:** database triggers reject UPDATE and DELETE on feedback; only a validated human actor can record it, through the Gatekeeper.
- **Redaction:** logs and audit details are redacted, including Luhn-valid card numbers. AI metrics record timing and error class only, never prompts or bodies. No cost is shown: the metering wrapper can compute an estimate from pricing passed to it in code, but this application has no setting for pricing, so the dashboard reports tokens (Gemini only) and latency, never a cost.
- **Backups:** verified with `PRAGMA integrity_check`, create new files only. Nothing is deleted automatically, so backups accumulate until you remove them. They are not encrypted; protect them like the live database.
- **Known limitations:** feedback attribution is self-declared (there are no user accounts), backups are unencrypted, and the "which address is mine" inference is heuristic. Corrections are shown as unverified statements by the named person and never become evidence.
- **Limits:** prompt-injection scanning is heuristic and is not a complete defense; email content is always treated as untrusted. The dashboard has no user accounts and relies on localhost binding, Host validation and a CSRF header.
- **Regression tests:** `tests/security-regression.test.ts` covers safety defaults, forbidden scopes, absence of Gmail write calls, Host validation, redaction and secret scanning.

## Reporting a Security Issue

If you discover a security vulnerability in Hazel MailOps:

- **Do not** open a public GitHub issue containing exploit details, credentials, tokens, or personal inbox data.
- Report the issue privately using **GitHub Security Advisories** on the repository (`https://github.com/sufyan-builds/hazel-mailops/security/advisories/new`) or contact the repository maintainer directly.
- Include a clear description of the affected file/endpoint, reproduction steps using **synthetic data only**, and the observed security impact.
