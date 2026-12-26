import 'reflect-metadata';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MockEmailIntelligenceProvider } from '../src/ai/mock-provider';
import {
  assertExternalWriteAllowed,
  evaluateExternalWriteGuard,
  loadRuntimeConfig,
  RuntimeSafetyGuardError,
} from '../src/config/runtime-config';
import { DashboardService } from '../src/dashboard/dashboard-service';
import {
  isAllowedHostHeader,
  isAllowedOriginHeader,
  startDashboardServer,
  type RunningDashboardServer,
} from '../src/dashboard/server';
import {
  EmailDraftingService,
  verifyApprovedDraftForActionExecutor,
} from '../src/drafts/draft-service';
import { SqliteExternalDraftLedger } from '../src/drafts/external-draft-ledger';
import { DraftWorkflowError } from '../src/drafts/types';
import { ActionExecutor, formatReplySubject } from '../src/execution/action-executor';
import { normalizeProviderError } from '../src/gmail/errors';
import { MockGmailProvider } from '../src/gmail/mock-provider';
import {
  decodeGmailBodyData,
  htmlToPlainText,
  normalizeGmailMessage,
} from '../src/gmail/normalizer';
import {
  FORBIDDEN_GMAIL_SCOPES,
  generatePkcePair,
  GMAIL_COMPOSE_FUTURE_SCOPE,
  GMAIL_READONLY_SCOPE,
  OAuthStateStore,
  revokeAndClearTokens,
  SingleFlightTokenRefresher,
  validateGmailOAuthConfig,
  validateGmailScopes,
  validateOAuthRedirectUri,
  verifyPkceVerifier,
  type GmailOAuthTokenSet,
  type GmailTokenStore,
} from '../src/gmail/oauth';
import type { RawGmailMessage } from '../src/gmail/types';
import {
  redactAuditDetails,
  redactErrorMessage,
  redactErrorObject,
  redactSensitiveText,
} from '../src/persistence/redact';
import { SqliteMailOpsStore } from '../src/persistence/sqlite-store';
import type { Email, TriageResult } from '../src/types';

function b64url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

const activeServers: RunningDashboardServer[] = [];
const openStores: SqliteMailOpsStore[] = [];
const tempDirs: string[] = [];

function createTempDbPath(name = 'phase7b0.sqlite'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hazel-7b0-'));
  tempDirs.push(dir);
  return path.join(dir, name);
}

function apiHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-MailOps-Request': '1',
    ...extra,
  };
}

function sendRawHttp(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (c) => chunks.push(typeof c === 'string' ? Buffer.from(c) : c));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const s = activeServers.pop();
    if (s) await s.close();
  }
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close();
    } catch {
      /* already closed */
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/* ============================================================================
 * 1–3. GMAIL API v1 NORMALIZATION (base64url default, nested MIME, References, hex entities)
 * ========================================================================== */
describe('Phase 7B-0 Track A — Gmail API v1 Normalization', () => {
  it('decodes Gmail API v1 base64url payloads by default without a non-standard encoding field (including Unicode)', () => {
    const unicodeBody = 'Hi team — café invoice €149.50 attached.\nEmoji check: ✅🚀\nSymbols: ~+/=_?';
    const rawV1: RawGmailMessage = {
      id: '18f9a1c001',
      threadId: '18f9a1c000',
      labelIds: ['INBOX', 'UNREAD'],
      internalDate: '1796800000000',
      payload: {
        mimeType: 'text/plain; charset="UTF-8"',
        headers: [
          { name: 'From', value: '"Sora Takahashi" <sora@partner.example>' },
          { name: 'To', value: 'ops@hazel.example' },
          { name: 'Subject', value: 'Re: Q4 café budget' },
          { name: 'In-Reply-To', value: '<m1@hazel.example>' },
          { name: 'References', value: '<m0@hazel.example> <m1@hazel.example>' },
        ],
        body: {
          size: Buffer.byteLength(unicodeBody, 'utf8'),
          // NO `encoding` field — exact Gmail API v1 JSON shape!
          data: b64url(unicodeBody),
        },
      },
    };

    const normalized = normalizeGmailMessage(rawV1);
    expect(normalized.bodyFormat).toBe('plain');
    expect(normalized.body).toBe(unicodeBody);
    expect(normalized.headers['references']).toBe('<m0@hazel.example> <m1@hazel.example>');
    expect(normalized.headers['in-reply-to']).toBe('<m1@hazel.example>');
    expect(normalized.normalizationWarnings).toHaveLength(0);
  });

  it('normalizes deeply nested multipart/mixed -> multipart/related -> multipart/alternative with attachments metadata only', () => {
    const htmlPart =
      '<html><body><p>Summary&#x2014;ready for review &#x1F4E7;</p>' +
      '<p>Escaped tag stays safe: &amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt;</p>' +
      '<p>Invalid surrogate ignored: &#xD800; ok</p></body></html>';
    const rawNested: RawGmailMessage = {
      id: '18f9a1c002',
      threadId: '18f9a1c002',
      labelIds: ['INBOX'],
      internalDate: '1796805000000',
      payload: {
        mimeType: 'multipart/mixed',
        headers: [
          { name: 'From', value: 'sender@nested.example' },
          { name: 'Subject', value: 'Nested MIME check' },
        ],
        parts: [
          {
            partId: '0',
            mimeType: 'multipart/related',
            parts: [
              {
                partId: '0.0',
                mimeType: 'multipart/alternative',
                parts: [
                  {
                    partId: '0.0.0',
                    mimeType: 'text/plain',
                    body: { size: 0, data: '' }, // empty plain part -> falls back cleanly to HTML part
                  },
                  {
                    partId: '0.0.1',
                    mimeType: 'text/html; charset=utf-8',
                    body: { size: htmlPart.length, data: b64url(htmlPart) },
                  },
                ],
              },
              {
                partId: '0.1',
                mimeType: 'image/png',
                filename: 'logo.png',
                body: { size: 4096, attachmentId: 'ANGjdJ_inline_01' },
              },
            ],
          },
          {
            partId: '1',
            mimeType: 'application/pdf',
            filename: 'contract.pdf',
            body: { size: 51200, attachmentId: 'ANGjdJ_pdf_01' },
          },
        ],
      },
    };

    const normalized = normalizeGmailMessage(rawNested);
    expect(normalized.bodyFormat).toBe('html_converted');
    expect(normalized.body).toContain('Summary—ready for review 📧');
    // &amp; decoded LAST, so &amp;lt; becomes literal "&lt;" — never resurrected as raw <script>
    expect(normalized.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(normalized.body).not.toContain('<script>');
    expect(normalized.attachments).toHaveLength(2);
    expect(normalized.attachments.map((a) => a.filename)).toEqual(['logo.png', 'contract.pdf']);
  });

  it('handles malformed base64url, missing bodies, and hexadecimal HTML entities safely', () => {
    const warnings: string[] = [];
    expect(decodeGmailBodyData({ data: '!!!not-valid-base64url***' }, warnings)).toBe('');
    expect(warnings.some((w) => w.includes('Malformed base64url'))).toBe(true);

    const malformedMsg: RawGmailMessage = {
      id: '18f9a1c003',
      threadId: '18f9a1c003',
      snippet: 'Fallback snippet text',
      payload: {
        mimeType: 'text/plain',
        headers: [
          { name: 'From', value: 'user@example.com' },
          { name: 'Subject', value: 'Corrupted payload' },
        ],
        body: { data: '$$$invalid$$$' },
      },
    };
    const norm = normalizeGmailMessage(malformedMsg);
    expect(norm.bodyFormat).toBe('snippet');
    expect(norm.body).toBe('Fallback snippet text');
    expect(norm.normalizationWarnings.length).toBeGreaterThan(0);

    expect(htmlToPlainText('<p>Hex &#x41;&#x42;&#x2013;&#x27; &amp; dec &#67;</p>')).toBe("Hex AB–' & dec C");
  });
});

/* ============================================================================
 * 4–5. CENTRALIZED RUNTIME SAFETY CONFIGURATION & DEFAULT-DENY GUARD
 * ========================================================================== */
describe('Phase 7B-0 Track B — Centralized Runtime Safety Configuration', () => {
  it('enforces safe defaults (DRY_RUN=true, allowExternalWrites=false, allowEmailSending=false)', () => {
    const cfg = loadRuntimeConfig({});
    expect(cfg.dryRun).toBe(true);
    expect(cfg.allowExternalWrites).toBe(false);
    expect(cfg.allowEmailSending).toBe(false);
    expect(cfg.dashboardHost).toBe('127.0.0.1');
    expect(cfg.dashboardPort).toBe(4173);
    expect(cfg.gmailProvider).toBe('mock');
    expect(cfg.gmailScope).toBe(GMAIL_READONLY_SCOPE);

    expect(evaluateExternalWriteGuard(cfg, 'create_gmail_draft')).toMatchObject({
      allowed: false,
      code: 'DRY_RUN_ACTIVE',
    });
    expect(() => assertExternalWriteAllowed(cfg, 'create_gmail_draft')).toThrow(RuntimeSafetyGuardError);
    expect(() => assertExternalWriteAllowed(cfg, 'send_email')).toThrow(/permanently forbidden/i);
  });

  it('rejects malformed, contradictory, and unsafe environment configurations loudly', () => {
    // Contradictory DRY_RUN=true + ALLOW_EXTERNAL_WRITES=true
    expect(() =>
      loadRuntimeConfig({ DRY_RUN: 'true', ALLOW_EXTERNAL_WRITES: 'true' }),
    ).toThrow(/Contradictory safety configuration/i);

    // Permanent email-sending prohibition
    expect(() => loadRuntimeConfig({ ALLOW_EMAIL_SENDING: 'true' })).toThrow(/permanently disabled/i);

    // Malformed boolean
    expect(() => loadRuntimeConfig({ DRY_RUN: 'maybe' })).toThrow(/strict boolean/i);

    // Non-loopback dashboard host
    expect(() => loadRuntimeConfig({ MAILOPS_DASHBOARD_HOST: '0.0.0.0' })).toThrow(/127\.0\.0\.1/);

    // Invalid port
    expect(() => loadRuntimeConfig({ MAILOPS_DASHBOARD_PORT: '99999' })).toThrow(/between 1 and 65535/i);

    // Inverted confidence thresholds
    expect(() =>
      loadRuntimeConfig({ AI_REVIEW_CONFIDENCE_THRESHOLD: '0.9', AI_HIGH_CONFIDENCE_THRESHOLD: '0.5' }),
    ).toThrow(/AI_REVIEW_CONFIDENCE_THRESHOLD/);

    // Unsupported live provider or send scope in offline phase
    expect(() => loadRuntimeConfig({ MAILOPS_GMAIL_PROVIDER: 'live' })).toThrow(RuntimeSafetyGuardError);
    expect(() =>
      loadRuntimeConfig({ GMAIL_SCOPE: 'https://www.googleapis.com/auth/gmail.send' }),
    ).toThrow(RuntimeSafetyGuardError);
  });

  it('blocks external writes by default even when DRY_RUN=false unless explicitly opted in and live adapter exists', () => {
    const dryRunOff = loadRuntimeConfig({ DRY_RUN: 'false' });
    expect(evaluateExternalWriteGuard(dryRunOff, 'create_gmail_draft')).toMatchObject({
      allowed: false,
      code: 'EXTERNAL_WRITES_DISABLED',
    });

    const optedInMock = loadRuntimeConfig({ DRY_RUN: 'false', ALLOW_EXTERNAL_WRITES: 'true' });
    expect(evaluateExternalWriteGuard(optedInMock, 'create_gmail_draft')).toMatchObject({
      allowed: false,
      code: 'MOCK_PROVIDER_ONLY',
    });
    expect(evaluateExternalWriteGuard(optedInMock, 'send_email')).toMatchObject({
      allowed: false,
      code: 'EMAIL_SENDING_FORBIDDEN',
    });
    expect(evaluateExternalWriteGuard(optedInMock, 'modify_mailbox')).toMatchObject({
      allowed: false,
      code: 'UNSUPPORTED_EXTERNAL_OPERATION',
    });
  });
});

/* ============================================================================
 * 6–10. HARDENED OAUTH SECURITY ARCHITECTURE (Redirect, PKCE, State, Refresh, Scopes)
 * ========================================================================== */
describe('Phase 7B-0 Track C — Hardened OAuth Architecture', () => {
  it('validates exact loopback redirect URIs via URL parser and rejects prefix/suffix spoofing, credentials, and bad ports/paths', () => {
    expect(validateOAuthRedirectUri('http://127.0.0.1:4190/oauth2callback')).toMatchObject({
      ok: true,
      hostname: '127.0.0.1',
      port: 4190,
      pathname: '/oauth2callback',
    });
    expect(validateOAuthRedirectUri('http://localhost:4190/oauth2callback', { expectedPort: 4190 }).ok).toBe(true);

    const invalidUris = [
      'http://127.0.0.1.evil.example:4190/oauth2callback',
      'http://localhost.attacker.org:4190/oauth2callback',
      'http://evil-localhost:4190/oauth2callback',
      'http://user:pass@127.0.0.1:4190/oauth2callback',
      'http://127.0.0.1/oauth2callback', // missing explicit port
      'http://127.0.0.1:80/oauth2callback', // privileged port
      'http://127.0.0.1:4190/wrong-path',
      'http://127.0.0.1:4190/oauth2callback?next=evil',
      'http://127.0.0.1:4190/oauth2callback#frag',
      'https://evil.example/oauth2callback',
      'javascript:alert(1)',
      'http://0.0.0.0:4190/oauth2callback',
    ];
    for (const bad of invalidUris) {
      expect(validateOAuthRedirectUri(bad).ok, `Expected redirect URI to be rejected: ${bad}`).toBe(false);
    }

    // Port mismatch rejected when expectedPort is pinned
    expect(validateOAuthRedirectUri('http://127.0.0.1:4191/oauth2callback', { expectedPort: 4190 }).ok).toBe(false);
  });

  it('generates and verifies RFC 7636 PKCE S256 pairs in constant time', () => {
    const pair = generatePkcePair();
    expect(pair.codeChallengeMethod).toBe('S256');
    expect(pair.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(verifyPkceVerifier(pair.codeVerifier, pair.codeChallenge)).toBe(true);
    expect(verifyPkceVerifier(`${pair.codeVerifier}x`, pair.codeChallenge)).toBe(false);
    expect(verifyPkceVerifier('too-short', pair.codeChallenge)).toBe(false);
  });

  it('enforces single-use, expiring OAuth state with replay protection and redirect binding', () => {
    const store = new OAuthStateStore({ ttlMs: 5_000 });
    const t0 = 1_700_000_000_000;
    const issued = store.issue({
      redirectUri: 'http://127.0.0.1:4190/oauth2callback',
      scopes: [GMAIL_READONLY_SCOPE],
      nowMs: t0,
    });

    // Valid single-use consume succeeds and returns PKCE verifier
    const first = store.consume(issued.state, {
      expectedRedirectUri: 'http://127.0.0.1:4190/oauth2callback',
      nowMs: t0 + 1_000,
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(verifyPkceVerifier(first.entry.codeVerifier, issued.codeChallenge)).toBe(true);
    }

    // Immediate replay is rejected explicitly with OAUTH_STATE_REPLAY
    const replay = store.consume(issued.state, { nowMs: t0 + 1_500 });
    expect(replay).toMatchObject({ ok: false, code: 'OAUTH_STATE_REPLAY' });

    // Expired state is rejected with OAUTH_STATE_EXPIRED
    const issued2 = store.issue({
      redirectUri: 'http://127.0.0.1:4190/oauth2callback',
      scopes: [GMAIL_READONLY_SCOPE],
      nowMs: t0,
    });
    const expired = store.consume(issued2.state, { nowMs: t0 + 6_000 });
    expect(expired).toMatchObject({ ok: false, code: 'OAUTH_STATE_EXPIRED' });

    // Redirect mismatch rejected
    const issued3 = store.issue({
      redirectUri: 'http://127.0.0.1:4190/oauth2callback',
      scopes: [GMAIL_READONLY_SCOPE],
      nowMs: t0,
    });
    const mismatch = store.consume(issued3.state, {
      expectedRedirectUri: 'http://127.0.0.1:4199/oauth2callback',
      nowMs: t0 + 100,
    });
    expect(mismatch).toMatchObject({ ok: false, code: 'OAUTH_REDIRECT_MISMATCH' });
  });

  it('prevents concurrent refresh-token races via single-flight locking and safely clears tokens on disconnect even if remote revoke fails', async () => {
    const refresher = new SingleFlightTokenRefresher<GmailOAuthTokenSet>();
    let refreshExecutions = 0;

    const refreshFn = async (): Promise<GmailOAuthTokenSet> => {
      refreshExecutions++;
      await new Promise((r) => setTimeout(r, 25));
      return {
        accessToken: 'fresh-access-token',
        refreshToken: 'rotated-refresh-token',
        tokenType: 'Bearer',
        scope: GMAIL_READONLY_SCOPE,
        expiresAtIso: new Date(Date.now() + 3600_000).toISOString(),
      };
    };

    const results = await Promise.all([
      refresher.refresh(refreshFn),
      refresher.refresh(refreshFn),
      refresher.refresh(refreshFn),
      refresher.refresh(refreshFn),
      refresher.refresh(refreshFn),
    ]);
    expect(refreshExecutions).toBe(1);
    expect(results.every((r) => r.accessToken === 'fresh-access-token')).toBe(true);
    expect(refresher.isRefreshing()).toBe(false);

    // Safe disconnect clears local token store even when remote revocation throws with secret in error
    let stored: GmailOAuthTokenSet | null = results[0];
    const tokenStore: GmailTokenStore = {
      async load() {
        return stored;
      },
      async save(t) {
        stored = t;
      },
      async clear() {
        stored = null;
      },
    };

    const disconnectRes = await revokeAndClearTokens({
      tokenStore,
      refresher,
      revokeRemoteFn: async () => {
        throw new Error('Google revoke failed for token 1//0gFakeRefreshTokenSecret999');
      },
    });
    expect(disconnectRes.disconnected).toBe(true);
    expect(disconnectRes.localTokensCleared).toBe(true);
    expect(disconnectRes.remoteRevocationAttempted).toBe(true);
    expect(disconnectRes.remoteRevocationSucceeded).toBe(false);
    expect(disconnectRes.warning).not.toContain('1//0gFakeRefreshTokenSecret999');
    expect(await tokenStore.load()).toBeNull();
  });

  it('enforces least-privilege scope tiers and permanently forbids send/modify/full scopes', () => {
    expect(validateGmailScopes([GMAIL_READONLY_SCOPE]).ok).toBe(true);
    // Compose scope rejected under default read-only tier
    expect(validateGmailScopes([GMAIL_READONLY_SCOPE, GMAIL_COMPOSE_FUTURE_SCOPE]).ok).toBe(false);
    // Compose scope rejected even under tier 2 without explicit allowFutureDraftScope opt-in
    expect(
      validateGmailScopes([GMAIL_READONLY_SCOPE, GMAIL_COMPOSE_FUTURE_SCOPE], { tier: 'draft_create_future' }).ok,
    ).toBe(false);
    // Allowed only with explicit tier 2 + opt-in
    expect(
      validateGmailScopes([GMAIL_READONLY_SCOPE, GMAIL_COMPOSE_FUTURE_SCOPE], {
        tier: 'draft_create_future',
        allowFutureDraftScope: true,
      }),
    ).toMatchObject({ ok: true, readOnlyOnly: false });

    // Permanently forbidden scopes rejected under ALL tiers
    for (const forbidden of FORBIDDEN_GMAIL_SCOPES) {
      expect(validateGmailScopes([forbidden]).ok).toBe(false);
      expect(
        validateGmailScopes([forbidden], { tier: 'draft_create_future', allowFutureDraftScope: true }).ok,
      ).toBe(false);
    }

    expect(
      validateGmailOAuthConfig({
        clientId: 'client-123',
        redirectUri: 'http://127.0.0.1:4190/oauth2callback',
        scopes: [GMAIL_COMPOSE_FUTURE_SCOPE],
      }).ok,
    ).toBe(false);
  });
});

/* ============================================================================
 * 11. NESTED CREDENTIAL & SDK ERROR REDACTION
 * ========================================================================== */
describe('Phase 7B-0 Track D — Secret & Nested SDK Error Redaction', () => {
  it('redacts Google OAuth access/refresh tokens, client secrets, API keys, JWTs, URL credentials, and nested SDK errors', () => {
    const rawLine =
      'Request to https://alice:SuperPass99@oauth2.googleapis.com/token?access_token=ya29.a0AfH6SMFakeAccessToken123&key=AIzaSyFakeKey1234567890123456 ' +
      'failed with refresh_token=1//0gFakeRefreshTokenABC12345 client_secret=GOCSPX-FakeClientSecret9876 ' +
      'api=sk-ant-api03-FakeAnthropicSecretKey999 jwt=eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturePayloadXYZ123';

    const clean = redactSensitiveText(rawLine, 800);
    for (const secret of [
      'SuperPass99',
      'ya29.a0AfH6SMFakeAccessToken123',
      'AIzaSyFakeKey1234567890123456',
      '1//0gFakeRefreshTokenABC12345',
      'GOCSPX-FakeClientSecret9876',
      'sk-ant-api03-FakeAnthropicSecretKey999',
      'signaturePayloadXYZ123',
    ]) {
      expect(clean).not.toContain(secret);
    }

    // Nested SDK error object (with circular reference)
    const sdkErr = new Error('Upstream 401 for Bearer ya29.a0LeakTokenXYZ12345') as Error & {
      config?: Record<string, unknown>;
      response?: Record<string, unknown>;
      self?: unknown;
    };
    sdkErr.config = {
      url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages?access_token=ya29.a0QueryLeak999',
      headers: {
        Authorization: 'Bearer ya29.a0HeaderLeak999',
        'x-api-key': 'sk-proj-HeaderKeyLeak99999999',
      },
    };
    sdkErr.response = {
      status: 401,
      data: {
        error: 'invalid_grant',
        refresh_token: '1//0gNestedRefreshLeak999999',
        client_secret: 'GOCSPX-NestedClientSecret999',
      },
    };
    sdkErr.self = sdkErr;

    const redactedObj = redactErrorObject(sdkErr);
    const serialized = JSON.stringify(redactedObj);
    expect(serialized).not.toContain('ya29.');
    expect(serialized).not.toContain('1//0gNestedRefreshLeak999999');
    expect(serialized).not.toContain('GOCSPX-NestedClientSecret999');
    expect(serialized).not.toContain('sk-proj-HeaderKeyLeak99999999');
    expect(serialized).toContain('invalid_grant');

    const normErr = normalizeProviderError(sdkErr, 'gmail-test');
    expect(normErr.message).not.toContain('ya29.');
    expect(redactErrorMessage(sdkErr)).not.toContain('ya29.');

    // Audit details with nested Error instance
    const auditSanitized = redactAuditDetails({ operation: 'fetch', error: sdkErr });
    expect(JSON.stringify(auditSanitized)).not.toContain('ya29.');
    expect(JSON.stringify(auditSanitized)).not.toContain('GOCSPX-');
  });
});

/* ============================================================================
 * 12–13. DASHBOARD ZERO-FETCH GETs & PERSISTENT SQLITE SNAPSHOTS
 * ========================================================================== */
describe('Phase 7B-0 Track E — Persistent SQLite Snapshots & Zero-Fetch GETs', () => {
  it('ensures repeated dashboard GET requests trigger ZERO Gmail provider and ZERO AI provider calls', async () => {
    const gmailProvider = new MockGmailProvider();
    const aiProvider = new MockEmailIntelligenceProvider();
    const dash = await startDashboardServer({
      port: 0,
      dbPath: ':memory:',
      gmailProvider,
      aiProvider,
      bootstrapMockSnapshots: false,
    });
    activeServers.push(dash);

    // 1. Before any explicit sync: startup + repeated GETs make STRICTLY ZERO provider & AI calls
    expect(gmailProvider.getCallCounts()).toEqual({
      getMailboxMetadata: 0,
      listMessages: 0,
      getMessage: 0,
      getThread: 0,
    });
    expect(aiProvider.getCallCounts()).toEqual({ analyzeEmail: 0, generateDraft: 0 });

    for (let i = 0; i < 3; i++) {
      expect((await fetch(`${dash.url}/api/overview`)).status).toBe(200);
      expect((await fetch(`${dash.url}/api/inbox`)).status).toBe(200);
      expect((await fetch(`${dash.url}/api/ai-analyses`)).status).toBe(200);
      expect((await fetch(`${dash.url}/api/drafts`)).status).toBe(200);
      expect((await fetch(`${dash.url}/api/settings`)).status).toBe(200);
    }

    expect(gmailProvider.getCallCounts()).toEqual({
      getMailboxMetadata: 0,
      listMessages: 0,
      getMessage: 0,
      getThread: 0,
    });
    expect(aiProvider.getCallCounts()).toEqual({ analyzeEmail: 0, generateDraft: 0 });

    // 2. Explicit POST /api/inbox/refresh populates SQLite snapshots & analyses once
    const refreshRes = await fetch(`${dash.url}/api/inbox/refresh`, {
      method: 'POST',
      headers: apiHeaders(),
      body: '{}',
    });
    expect(refreshRes.status).toBe(200);
    const afterRefreshGmail = gmailProvider.getCallCounts();
    const afterRefreshAi = aiProvider.getCallCounts();
    expect(afterRefreshGmail.listMessages).toBeGreaterThanOrEqual(1);
    expect(afterRefreshGmail.getMessage).toBe(10);
    expect(afterRefreshAi.analyzeEmail).toBeGreaterThan(0);

    // 3. Subsequent repeated GETs across all views (including thread detail) make ZERO additional provider/AI calls!
    for (let i = 0; i < 5; i++) {
      expect((await fetch(`${dash.url}/api/overview`)).status).toBe(200);
      expect((await fetch(`${dash.url}/api/inbox?q=enterprise`)).status).toBe(200);
      expect((await fetch(`${dash.url}/api/inbox/gmail-msg-work-02`)).status).toBe(200);
      expect((await fetch(`${dash.url}/api/ai-analyses?reviewOnly=true`)).status).toBe(200);
      expect((await fetch(`${dash.url}/api/settings`)).status).toBe(200);
    }

    expect(gmailProvider.getCallCounts()).toEqual(afterRefreshGmail);
    expect(aiProvider.getCallCounts()).toEqual(afterRefreshAi);

    // 4. Concurrent refreshMailboxSnapshot calls deduplicate via single-flight lock (no duplicate fetches)
    const slowGmail = new MockGmailProvider({ simulateDelayMs: 20 });
    const slowAi = new MockEmailIntelligenceProvider();
    const slowDash = await startDashboardServer({
      port: 0,
      dbPath: ':memory:',
      gmailProvider: slowGmail,
      aiProvider: slowAi,
      bootstrapMockSnapshots: false,
    });
    activeServers.push(slowDash);

    const [s1, s2, s3] = await Promise.all([
      slowDash.service.refreshMailboxSnapshot({ analyze: true }),
      slowDash.service.refreshMailboxSnapshot({ analyze: true }),
      slowDash.service.refreshMailboxSnapshot({ analyze: true }),
    ]);
    expect(s1.lastSyncId).toBe(s2.lastSyncId);
    expect(s2.lastSyncId).toBe(s3.lastSyncId);
    expect(slowGmail.getCallCounts().listMessages).toBe(1);
    expect(slowGmail.getCallCounts().getMessage).toBe(10);
  });

  it('persists snapshots across disk restarts and reports partial sync failures honestly instead of completed', async () => {
    const dbPath = createTempDbPath('snapshots.sqlite');

    // Session 1: provider with one missing message -> partial_error recorded honestly
    const provider1 = new MockGmailProvider({
      simulateMissingMessageIds: ['gmail-msg-work-01'],
    });
    const ai1 = new MockEmailIntelligenceProvider();
    const svc1 = new DashboardService({
      dbPath,
      gmailProvider: provider1,
      aiProvider: ai1,
      bootstrapMockSnapshots: false,
    });
    const snapState = await svc1.refreshMailboxSnapshot({ analyze: true });
    expect(snapState.state).toBe('partial_error');
    expect(snapState.failedMessages).toBe(1);
    expect(snapState.failedMessageIds).toEqual(['gmail-msg-work-01']);
    expect(snapState.messagesSynced).toBe(9);
    svc1.close();

    // Session 2: reopen same SQLite DB -> 9 snapshots + partial_error state persisted, ZERO provider/AI calls on GET
    const provider2 = new MockGmailProvider();
    const ai2 = new MockEmailIntelligenceProvider();
    const svc2 = new DashboardService({
      dbPath,
      gmailProvider: provider2,
      aiProvider: ai2,
      bootstrapMockSnapshots: true,
    });
    await svc2.ensureInitialMockSnapshotIfConfigured(); // snapshots already populated -> 0 calls!
    const ov = await svc2.getOverview();
    const inbox = await svc2.listInbox();
    expect(ov.counts.totalMockEmails).toBe(9);
    expect(ov.snapshotStatus.state).toBe('partial_error');
    expect(inbox).toHaveLength(9);
    expect(provider2.getCallCounts().listMessages).toBe(0);
    expect(ai2.getCallCounts().analyzeEmail).toBe(0);
    svc2.close();
  });
});

/* ============================================================================
 * 14–17. EXTERNAL-DRAFT LEDGER, ATOMIC CLAIMS, CONCURRENCY, RECOVERY & EXECUTOR
 * ========================================================================== */
describe('Phase 7B-0 Track F — Atomic External-Draft Ledger & ActionExecutor Integrity', () => {
  const sampleEmail: Email = {
    id: 'msg-ext-1',
    from: '"Priya Nair" <priya.nair@buyer.example>',
    subject: 'Enterprise plan pricing question',
    body: 'How much does the enterprise plan cost for 15 seats?',
  };

  function makeLiveOptInConfig() {
    // Test stub representing a future live-adapter configuration (ZERO live network code exists)
    return {
      dryRun: false,
      allowExternalWrites: true,
      allowEmailSending: false as const,
      gmailProvider: 'live' as unknown as 'mock',
    };
  }

  async function setupApprovedDraft() {
    const store = new SqliteMailOpsStore(':memory:');
    openStores.push(store);
    const ai = new MockEmailIntelligenceProvider();
    const draftSvc = new EmailDraftingService({ store, aiProvider: ai });
    const ledger = new SqliteExternalDraftLedger(store);

    const gen = await draftSvc.generateDraft({ email: sampleEmail, threadId: 'thr-ext-1' });
    expect(gen.outcome).toBe('created');
    if (gen.outcome !== 'created') throw new Error('expected created');

    const { bundle } = draftSvc.approveDraft({
      draftId: gen.bundle.draft.draftId,
      versionNumber: 1,
      expectedContentHash: gen.bundle.currentVersion.contentHash,
      expectedLockVersion: gen.bundle.draft.lockVersion,
      actor: 'Sufyan',
    });
    return { store, draftSvc, ledger, bundle };
  }

  it('enforces default-deny runtime guard and rejects legacy/static approval sources', async () => {
    const { ledger, bundle } = await setupApprovedDraft();

    // Default runtime config (DRY_RUN=true) blocks claiming
    expect(() =>
      ledger.claimApprovedDraftForExternalSync({
        draftId: bundle.draft.draftId,
        versionNumber: 1,
        expectedContentHash: bundle.currentVersion.contentHash,
        approvalSource: 'human_draft_decision',
        workerId: 'worker-1',
        runtimeConfig: loadRuntimeConfig({}),
        liveWriteAdapterAvailable: true,
      }),
    ).toThrow(RuntimeSafetyGuardError);

    // Static / legacy / auto approval sources are unconditionally blocked even with live opt-in config
    for (const badSource of ['static_demo', 'legacy_pipeline', 'auto'] as const) {
      expect(() =>
        ledger.claimApprovedDraftForExternalSync({
          draftId: bundle.draft.draftId,
          versionNumber: 1,
          expectedContentHash: bundle.currentVersion.contentHash,
          approvalSource: badSource,
          workerId: 'worker-1',
          runtimeConfig: makeLiveOptInConfig(),
          liveWriteAdapterAvailable: true,
        }),
      ).toThrow(DraftWorkflowError);
    }

    // Wrong expectedContentHash rejected with CONTENT_HASH_MISMATCH
    expect(() =>
      ledger.claimApprovedDraftForExternalSync({
        draftId: bundle.draft.draftId,
        versionNumber: 1,
        expectedContentHash: '0'.repeat(64),
        approvalSource: 'human_draft_decision',
        workerId: 'worker-1',
        runtimeConfig: makeLiveOptInConfig(),
        liveWriteAdapterAvailable: true,
      }),
    ).toThrow(/integrity check failed/i);
  });

  it('prevents concurrent duplicate claims, enforces idempotency after sync, and handles uncertain timeout recovery safely', async () => {
    const { ledger, bundle } = await setupApprovedDraft();
    const cfg = makeLiveOptInConfig();

    // Worker 1 claims atomically
    const claim1 = ledger.claimApprovedDraftForExternalSync({
      draftId: bundle.draft.draftId,
      versionNumber: 1,
      expectedContentHash: bundle.currentVersion.contentHash,
      expectedLockVersion: bundle.draft.lockVersion,
      approvalSource: 'human_draft_decision',
      workerId: 'worker-A',
      runtimeConfig: cfg,
      liveWriteAdapterAvailable: true,
      sourceEmail: sampleEmail,
    });
    expect(claim1.outcome).toBe('claimed');
    if (claim1.outcome !== 'claimed') throw new Error('expected claimed');
    expect(claim1.approvedPayload.recipient).toBe('priya.nair@buyer.example');

    // Concurrent Worker 2 is immediately rejected with already_claimed
    const claim2 = ledger.claimApprovedDraftForExternalSync({
      draftId: bundle.draft.draftId,
      versionNumber: 1,
      expectedContentHash: bundle.currentVersion.contentHash,
      approvalSource: 'human_draft_decision',
      workerId: 'worker-B',
      runtimeConfig: cfg,
      liveWriteAdapterAvailable: true,
    });
    expect(claim2.outcome).toBe('already_claimed');

    // Ambiguous network timeout -> sync_uncertain blocks blind retries until reconciled
    const uncertain = ledger.markExternalSyncFailed({
      syncId: claim1.record.syncId,
      claimToken: claim1.claimToken,
      errorCode: 'TIMEOUT',
      errorMessage: 'Timeout carrying secret ya29.a0LeakInTimeout999',
      uncertain: true,
    });
    expect(uncertain.status).toBe('sync_uncertain');
    expect(uncertain.lastErrorMessage).not.toContain('ya29.');

    const blockedRetry = ledger.claimApprovedDraftForExternalSync({
      draftId: bundle.draft.draftId,
      versionNumber: 1,
      expectedContentHash: bundle.currentVersion.contentHash,
      approvalSource: 'human_draft_decision',
      workerId: 'worker-C',
      runtimeConfig: cfg,
      liveWriteAdapterAvailable: true,
      allowRetry: true,
    });
    expect(blockedRetry.outcome).toBe('reconciliation_required');

    // Reconcile as not created -> transitions to sync_failed -> explicit retry succeeds -> mark gmail_draft_created
    const reconciled = ledger.reconcileUncertainSync({
      syncId: claim1.record.syncId,
      resolvedStatus: 'sync_failed',
    });
    expect(reconciled.status).toBe('sync_failed');

    const retryClaim = ledger.claimApprovedDraftForExternalSync({
      draftId: bundle.draft.draftId,
      versionNumber: 1,
      expectedContentHash: bundle.currentVersion.contentHash,
      approvalSource: 'human_draft_decision',
      workerId: 'worker-D',
      runtimeConfig: cfg,
      liveWriteAdapterAvailable: true,
      allowRetry: true,
    });
    expect(retryClaim.outcome).toBe('claimed');
    if (retryClaim.outcome !== 'claimed') throw new Error('expected reclaimed');
    expect(retryClaim.record.attemptCount).toBe(2);

    const synced = ledger.markExternalSyncSucceeded({
      syncId: retryClaim.record.syncId,
      claimToken: retryClaim.claimToken,
      externalDraftId: 'r-stub-gmail-draft-42',
    });
    expect(synced.status).toBe('gmail_draft_created');
    expect(synced.externalDraftId).toBe('r-stub-gmail-draft-42');

    // Subsequent claim returns already_synced (idempotent — zero duplicate drafts!)
    const afterSynced = ledger.claimApprovedDraftForExternalSync({
      draftId: bundle.draft.draftId,
      versionNumber: 1,
      expectedContentHash: bundle.currentVersion.contentHash,
      approvalSource: 'human_draft_decision',
      workerId: 'worker-E',
      runtimeConfig: cfg,
      liveWriteAdapterAvailable: true,
      allowRetry: true,
    });
    expect(afterSynced.outcome).toBe('already_synced');
  });

  it('recovers crashed claims to sync_uncertain and preserves exact recipient/subject without duplicating Re: in ActionExecutor', async () => {
    const { ledger, bundle } = await setupApprovedDraft();

    const claim = ledger.claimApprovedDraftForExternalSync({
      draftId: bundle.draft.draftId,
      versionNumber: 1,
      expectedContentHash: bundle.currentVersion.contentHash,
      approvalSource: 'human_draft_decision',
      workerId: 'crashed-worker',
      runtimeConfig: makeLiveOptInConfig(),
      liveWriteAdapterAvailable: true,
    });
    expect(claim.outcome).toBe('claimed');

    const recovery = ledger.recoverStaleClaims({ staleAfterMs: 0 });
    expect(recovery.recoveredCount).toBe(1);
    expect(ledger.getSyncForVersion(bundle.draft.draftId, 1)?.status).toBe('sync_uncertain');

    // ActionExecutor subject formatting never duplicates Re:
    expect(formatReplySubject('Re: Q4 roadmap')).toBe('Re: Q4 roadmap');
    expect(formatReplySubject('RE: Re: Q4 roadmap')).toBe('Re: Q4 roadmap');
    expect(formatReplySubject('Q4 roadmap')).toBe('Re: Q4 roadmap');

    // verifyApprovedDraftForActionExecutor passes exact approved recipient & subject (no Re: Re:)
    const executor = new ActionExecutor({ allowUnrecordedExecution: true });
    const triage: TriageResult = {
      category: 'customer_inquiry',
      urgency: 'medium',
      suggestedAction: 'draft_reply',
      draftResponse: bundle.currentVersion.body,
      confidence: 0.9,
      reasoning: 'Pricing question requires reply',
      keyDetails: ['15 seats'],
      intent: {
        summary: 'Pricing question',
        request: 'Enterprise pricing details',
        requiredResponse: 'Reply to the sender',
      },
    };
    const auth = verifyApprovedDraftForActionExecutor({
      bundle,
      sourceEmail: { ...sampleEmail, subject: 'Re: Enterprise plan pricing question' },
      triage,
      executor,
      runId: 'run-exact-1',
    });
    expect(auth.authorized).toBe(true);
    const execRes = executor.execute('run-exact-1', 'draft_reply');
    expect(execRes.status).toBe('simulated_executed');
    expect(executor.simulatedOutbox[0].to).toBe(bundle.currentVersion.recipient);
    expect(executor.simulatedOutbox[0].subject).toBe(bundle.currentVersion.subject);
    expect(executor.simulatedOutbox[0].subject).not.toMatch(/^Re:\s*Re:/i);

    // Invalid CRLF recipient is refused safely
    const ex2 = new ActionExecutor({ allowUnrecordedExecution: true });
    ex2.authorize(
      'run-bad-rcpt',
      sampleEmail,
      { verdict: 'require_approval', action: 'draft_reply', reasons: ['side effect'] },
      { draftText: 'Hello', recipient: 'evil@example.com\r\nBcc: victim@example.com' },
    );
    ex2.recordApproval('run-bad-rcpt', 'approved');
    expect(ex2.execute('run-bad-rcpt', 'draft_reply').status).toBe('failed');
    expect(ex2.simulatedOutbox).toHaveLength(0);
  });
});

/* ============================================================================
 * 18–19. EXACT BOUND ORIGIN VALIDATION & TRUTHFUL DASHBOARD STATUS/WARNINGS
 * ========================================================================== */
describe('Phase 7B-0 Track G — Exact Bound Origin Guard & Truthful Draft Status', () => {
  it('enforces exact bound port on Origin and Host headers and rejects other local ports or spoofed hosts', async () => {
    expect(isAllowedOriginHeader('http://127.0.0.1:4173', 4173)).toBe(true);
    expect(isAllowedOriginHeader('http://localhost:4173', 4173)).toBe(true);
    expect(isAllowedOriginHeader('http://127.0.0.1:4174', 4173)).toBe(false);
    expect(isAllowedOriginHeader('http://localhost:9999', 4173)).toBe(false);
    expect(isAllowedOriginHeader('http://127.0.0.1.evil.example:4173', 4173)).toBe(false);
    expect(isAllowedOriginHeader('https://127.0.0.1:4173', 4173)).toBe(false);
    expect(isAllowedOriginHeader('http://user:pass@127.0.0.1:4173', 4173)).toBe(false);
    expect(isAllowedHostHeader('127.0.0.1:4173', 4173)).toBe(true);
    expect(isAllowedHostHeader('127.0.0.1:9999', 4173)).toBe(false);

    const dash = await startDashboardServer({ port: 0, dbPath: ':memory:' });
    activeServers.push(dash);
    const otherPort = dash.port === 49999 ? 49998 : 49999;

    // Exact bound Origin succeeds
    const samePort = await fetch(`${dash.url}/api/inbox/refresh`, {
      method: 'POST',
      headers: apiHeaders({ Origin: `http://127.0.0.1:${dash.port}` }),
      body: '{}',
    });
    expect(samePort.status).toBe(200);

    // Different local port Origin is blocked with 403 CSRF_BLOCKED
    const wrongPort = await fetch(`${dash.url}/api/inbox/refresh`, {
      method: 'POST',
      headers: apiHeaders({ Origin: `http://127.0.0.1:${otherPort}` }),
      body: '{}',
    });
    expect(wrongPort.status).toBe(403);

    // Wrong Host port is blocked with 403 FORBIDDEN_HOST
    const rawWrongHost = await sendRawHttp(
      dash.port,
      `GET /api/overview HTTP/1.1\r\nHost: 127.0.0.1:${otherPort}\r\nConnection: close\r\n\r\n`,
    );
    expect(rawWrongHost).toContain('403');
    expect(rawWrongHost).toContain('FORBIDDEN_HOST');
  });

  it('surfaces truthful externalSync state (local_only) and explicit sourceEmailWarning when source snapshot is absent', async () => {
    const dash = await startDashboardServer({
      port: 0,
      dbPath: ':memory:',
      bootstrapMockSnapshots: false,
    });
    activeServers.push(dash);

    // Generate draft for a CLI email outside the mailbox snapshot store
    const cliEmail: Email = {
      id: 'cli-only-email-99',
      from: '"Alex Morgan" <alex@client.example>',
      subject: 'Need demo scheduling',
      body: 'Can we meet next Tuesday at 3:00 PM for a 30 minute demo?',
    };
    const gen = await dash.service.draftService.generateDraft({ email: cliEmail });
    expect(gen.outcome).toBe('created');
    if (gen.outcome !== 'created') throw new Error('expected created');

    const detailRes = await fetch(`${dash.url}/api/drafts/${gen.bundle.draft.draftId}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      externalSync: { status: string; externalDraftId: string | null };
      sourceEmail: unknown;
      sourceEmailWarning: string | null;
    };
    expect(detail.externalSync.status).toBe('local_only');
    expect(detail.externalSync.externalDraftId).toBeNull();
    expect(detail.sourceEmail).toBeNull();
    expect(detail.sourceEmailWarning).toContain('cli-only-email-99');

    // Settings reports truthful dryRun + allowExternalWrites + snapshotStatus
    const settings = (await (await fetch(`${dash.url}/api/settings`)).json()) as {
      dryRun: boolean;
      allowExternalWrites: boolean;
      emailSendingEnabled: boolean;
      snapshotStatus: { state: string };
    };
    expect(settings.dryRun).toBe(true);
    expect(settings.allowExternalWrites).toBe(false);
    expect(settings.emailSendingEnabled).toBe(false);
    expect(settings.snapshotStatus.state).toBe('not_synced');
  });
});
