/**
 * Phase 7B-3 Deterministic Tests:
 *  - Google OAuth credentials loader & redirect URI compatibility (Desktop vs Web)
 *  - Encrypted local token storage (AES-256-GCM + Windows DPAPI & 256-bit key; zero plaintext)
 *  - GoogleGmailOAuthAuthorizer (PKCE S256, state replay, strict gmail.readonly enforcement,
 *    single-flight refresh, revocation, disconnect)
 *  - LiveGmailMailboxProvider (strictly read-only HTTP GET, 401 auto-refresh, 429/503 retries,
 *    incremental history.list + 404 full-sync fallback, base64url MIME normalization)
 *  - SQLite snapshot account/tenant isolation & legacy schema migration
 *  - Full Dashboard live Gmail + live AI mocked end-to-end flow (ZERO passive Gemini calls!)
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmailIntelligenceProvider } from '../src/ai/types';
import { MockEmailIntelligenceProvider } from '../src/ai/mock-provider';
import { loadRuntimeConfig } from '../src/config/runtime-config';
import { startDashboardServer, type RunningDashboardServer } from '../src/dashboard/server';
import {
  checkRedirectUriCompatibility,
  loadGoogleOAuthCredentials,
} from '../src/gmail/credentials-loader';
import { GmailProviderError } from '../src/gmail/errors';
import { GoogleGmailOAuthAuthorizer } from '../src/gmail/google-oauth';
import {
  decodeMimeHeaderValue,
  decodeQuotedPrintable,
  normalizeGmailMessage,
} from '../src/gmail/normalizer';
import { LiveGmailMailboxProvider } from '../src/gmail/live-provider';
import { GMAIL_READONLY_SCOPE } from '../src/gmail/oauth';
import {
  EncryptedFileGmailTokenStore,
  EnvMasterKeyProtector,
  MemoryGmailTokenStore,
  WindowsDpapiKeyProtector,
} from '../src/gmail/token-store';
import { SqliteMailboxSnapshotStore } from '../src/persistence/mailbox-snapshot-store';
import { SqliteMailOpsStore } from '../src/persistence/sqlite-store';
import type { NormalizedGmailMessage } from '../src/gmail/types';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hazel-mailops-7b3-'));
}

function toBase64Url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

const tempDirs: string[] = [];
const openServers: RunningDashboardServer[] = [];
const openStores: SqliteMailOpsStore[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await s.close();
  }
  while (openStores.length > 0) {
    const st = openStores.pop()!;
    st.close();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore cleanup */
    }
  }
});

describe('Phase 7B-3 — Google OAuth Credentials Loader & Redirect URI Validation', () => {
  it('accepts Desktop (installed) credentials with loopback redirect_uris on any local port', () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const credPath = path.join(dir, 'credentials.json');
    fs.writeFileSync(
      credPath,
      JSON.stringify({
        installed: {
          client_id: '1234567890-desktop.apps.googleusercontent.com',
          client_secret: 'GOCSPX-test-desktop-secret',
          auth_uri: 'https://accounts.google.com/o/oauth2/auth',
          token_uri: 'https://oauth2.googleapis.com/token',
          redirect_uris: ['http://localhost'],
        },
      }),
    );

    const res = loadGoogleOAuthCredentials({
      credentialsPath: credPath,
      redirectUri: 'http://127.0.0.1:4173/oauth2callback',
      env: {},
      cwd: dir,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.credentials.clientType).toBe('installed');
    expect(res.credentials.redirectUri).toBe('http://127.0.0.1:4173/oauth2callback');
    expect(res.credentials.redirectUriCompatible).toBe(true);
  });

  it('requires exact redirect_uri match for Web application credentials and warns honestly on mismatch', () => {
    const mismatch = checkRedirectUriCompatibility('web', 'http://127.0.0.1:4173/oauth2callback', [
      'http://localhost:3000/callback',
    ]);
    expect(mismatch.compatible).toBe(false);
    expect(mismatch.message).toContain('http://127.0.0.1:4173/oauth2callback');

    const exact = checkRedirectUriCompatibility('web', 'http://127.0.0.1:4173/oauth2callback', [
      'http://127.0.0.1:4173/oauth2callback',
    ]);
    expect(exact.compatible).toBe(true);
  });

  it('returns not_found cleanly without throwing when credentials.json is absent', () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const res = loadGoogleOAuthCredentials({
      redirectUri: 'http://127.0.0.1:4173/oauth2callback',
      env: {},
      cwd: dir,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe('not_found');
  });
});

describe('Phase 7B-3 — Encrypted Local Token Storage (Zero Plaintext Refresh Tokens)', () => {
  it('encrypts tokens with AES-256-GCM + EnvMasterKeyProtector and never writes plaintext to disk', async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const tokenPath = path.join(dir, 'gmail-tokens.enc.json');
    const masterHex = randomBytes(32).toString('hex');
    const store = new EncryptedFileGmailTokenStore({
      filePath: tokenPath,
      protector: new EnvMasterKeyProtector(masterHex),
    });

    const sampleToken = {
      accessToken: 'ya29.super-secret-access-token-xyz123',
      refreshToken: '1//0g-super-secret-refresh-token-abc987',
      tokenType: 'Bearer' as const,
      scope: GMAIL_READONLY_SCOPE,
      expiresAtIso: new Date(Date.now() + 3_600_000).toISOString(),
      accountEmail: 'alice.test@gmail.com',
    };

    await store.save(sampleToken);

    const diskContent = fs.readFileSync(tokenPath, 'utf8');
    expect(diskContent).not.toContain(sampleToken.accessToken);
    expect(diskContent).not.toContain(sampleToken.refreshToken);
    expect(diskContent).not.toContain(sampleToken.accountEmail);
    expect(diskContent).toContain('"alg": "aes-256-gcm"');

    const loaded = await store.load();
    expect(loaded).toEqual(sampleToken);

    // Tampered ciphertext must fail closed
    const parsed = JSON.parse(diskContent) as Record<string, unknown>;
    parsed.ciphertext = toBase64Url('tampered-bytes-not-authentic');
    fs.writeFileSync(tokenPath, JSON.stringify(parsed));
    await expect(store.load()).rejects.toThrow(GmailProviderError);

    // Clear removes file completely
    await store.clear();
    expect(fs.existsSync(tokenPath)).toBe(false);
  });

  it('refuses plaintext token JSON files instead of loading them', async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const tokenPath = path.join(dir, 'plaintext.json');
    fs.writeFileSync(
      tokenPath,
      JSON.stringify({
        accessToken: 'ya29.plaintext-bad',
        refreshToken: '1//plaintext-bad',
      }),
    );

    const store = new EncryptedFileGmailTokenStore({
      filePath: tokenPath,
      protector: new EnvMasterKeyProtector(randomBytes(32).toString('hex')),
    });
    await expect(store.load()).rejects.toThrow(/encrypted format/i);
  });

  it.skipIf(process.platform !== 'win32')(
    'round-trips tokens securely using native Windows DPAPI without leaking plaintext to disk',
    async () => {
      const dir = makeTempDir();
      tempDirs.push(dir);
      const tokenPath = path.join(dir, 'dpapi-tokens.enc.json');
      const store = new EncryptedFileGmailTokenStore({
        filePath: tokenPath,
        protector: new WindowsDpapiKeyProtector(),
      });

      const tokenSet = {
        accessToken: 'ya29.dpapi-access-secret-42',
        refreshToken: '1//0g-dpapi-refresh-secret-99',
        tokenType: 'Bearer' as const,
        scope: GMAIL_READONLY_SCOPE,
        expiresAtIso: new Date(Date.now() + 3_600_000).toISOString(),
        accountEmail: 'dpapi.user@gmail.com',
      };

      await store.save(tokenSet);
      const rawDisk = fs.readFileSync(tokenPath, 'utf8');
      expect(rawDisk).toContain('"protection": "windows-dpapi"');
      expect(rawDisk).not.toContain('dpapi-access-secret-42');
      expect(rawDisk).not.toContain('dpapi-refresh-secret-99');
      expect(rawDisk).not.toContain('dpapi.user@gmail.com');

      const loaded = await store.load();
      expect(loaded).toEqual(tokenSet);

      await store.clear();
      expect(fs.existsSync(tokenPath)).toBe(false);
    },
    25_000,
  );
});

describe('Phase 7B-3 — GoogleGmailOAuthAuthorizer Security & Lifecycle', () => {
  const baseCreds = {
    clientType: 'installed' as const,
    clientId: 'test-client-id.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-fake-client-secret-do-not-leak',
    authUri: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUri: 'https://oauth2.googleapis.com/token',
    revokeUri: 'https://oauth2.googleapis.com/revoke',
    redirectUri: 'http://127.0.0.1:4173/oauth2callback',
    declaredRedirectUris: ['http://localhost'],
    redirectUriCompatible: true,
    compatibilityMessage: 'OK',
    sourceLabel: 'credentials.json',
  };

  it('enforces PKCE S256, single-use state replay protection, and strictly gmail.readonly scope', async () => {
    const tokenStore = new MemoryGmailTokenStore();
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/token')) {
        const body = String(init?.body ?? '');
        expect(body).toContain('code_verifier=');
        expect(body).toContain('grant_type=authorization_code');
        return jsonResponse({
          access_token: 'ya29.fresh-access-1',
          refresh_token: '1//0g-fresh-refresh-1',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: GMAIL_READONLY_SCOPE,
        });
      }
      if (url.includes('/profile')) {
        return jsonResponse({ emailAddress: 'owner.test@gmail.com', messagesTotal: 5, threadsTotal: 4, historyId: '9001' });
      }
      return jsonResponse({}, 404);
    });

    const auth = new GoogleGmailOAuthAuthorizer({
      credentials: baseCreds,
      tokenStore,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const init = await auth.initiateAuthorization();
    const parsedUrl = new URL(init.authorizationUrl);
    expect(parsedUrl.searchParams.get('scope')).toBe(GMAIL_READONLY_SCOPE);
    expect(parsedUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsedUrl.searchParams.get('code_challenge')).toBeTruthy();
    expect(parsedUrl.searchParams.get('access_type')).toBe('offline');
    expect(parsedUrl.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:4173/oauth2callback');

    const status = await auth.handleCallback({ code: 'auth-code-123', state: init.state });
    expect(status.state).toBe('authenticated');
    expect(status.readOnlyOnly).toBe(true);
    expect(status.accountEmailMasked).toBe('o***@gmail.com');
    expect(status.accountKey).toMatch(/^gmail:[a-f0-9]{16}$/);

    // Replaying the exact same state MUST be rejected
    await expect(auth.handleCallback({ code: 'auth-code-123', state: init.state })).rejects.toThrow(
      GmailProviderError,
    );
  });

  it('rejects and revokes overly broad scopes (gmail.send / gmail.modify / gmail.compose) if returned by Google', async () => {
    const tokenStore = new MemoryGmailTokenStore();
    let revokedCalled = false;
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/token')) {
        return jsonResponse({
          access_token: 'ya29.too-broad',
          refresh_token: '1//0g-too-broad',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: `${GMAIL_READONLY_SCOPE} https://www.googleapis.com/auth/gmail.send`,
        });
      }
      if (url.includes('/revoke')) {
        revokedCalled = true;
        return new Response('', { status: 200 });
      }
      return jsonResponse({}, 404);
    });

    const auth = new GoogleGmailOAuthAuthorizer({
      credentials: baseCreds,
      tokenStore,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const init = await auth.initiateAuthorization();
    await expect(auth.handleCallback({ code: 'code-broad', state: init.state })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    expect(revokedCalled).toBe(true);
    expect(await tokenStore.load()).toBeNull();
  });

  it('deduplicates concurrent token refreshes (single-flight) and handles revoked refresh tokens cleanly', async () => {
    const tokenStore = new MemoryGmailTokenStore();
    await tokenStore.save({
      accessToken: 'ya29.expired-token',
      refreshToken: '1//0g-refresh-token',
      tokenType: 'Bearer',
      scope: GMAIL_READONLY_SCOPE,
      expiresAtIso: new Date(Date.now() - 10_000).toISOString(),
      accountEmail: 'owner@gmail.com',
    });

    let refreshCalls = 0;
    const fetchMock = vi.fn(async () => {
      refreshCalls++;
      await new Promise((r) => setTimeout(r, 25));
      return jsonResponse({
        access_token: 'ya29.refreshed-token-single-flight',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: GMAIL_READONLY_SCOPE,
      });
    });

    const auth = new GoogleGmailOAuthAuthorizer({
      credentials: baseCreds,
      tokenStore,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const tokens = await Promise.all([
      auth.getValidAccessToken(),
      auth.getValidAccessToken(),
      auth.getValidAccessToken(),
      auth.getValidAccessToken(),
    ]);
    expect(refreshCalls).toBe(1);
    expect(tokens).toEqual([
      'ya29.refreshed-token-single-flight',
      'ya29.refreshed-token-single-flight',
      'ya29.refreshed-token-single-flight',
      'ya29.refreshed-token-single-flight',
    ]);

    // Now simulate invalid_grant revocation on next refresh
    const revokedFetch = vi.fn(async () =>
      jsonResponse({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400),
    );
    const auth2 = new GoogleGmailOAuthAuthorizer({
      credentials: baseCreds,
      tokenStore,
      fetchImpl: revokedFetch as unknown as typeof fetch,
    });

    await expect(auth2.refreshAccessToken()).rejects.toMatchObject({ code: 'AUTH_ERROR' });
    expect(await tokenStore.load()).toBeNull();
    const st = await auth2.getAuthStatus();
    expect(st.state).toBe('revoked');
  });

  it('clears local tokens on disconnect even when remote Google revocation fails', async () => {
    const tokenStore = new MemoryGmailTokenStore();
    await tokenStore.save({
      accessToken: 'ya29.to-clear',
      refreshToken: '1//0g-to-clear',
      tokenType: 'Bearer',
      scope: GMAIL_READONLY_SCOPE,
      expiresAtIso: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const failingRevoke = vi.fn(async () => new Response('service unavailable', { status: 503 }));
    const auth = new GoogleGmailOAuthAuthorizer({
      credentials: baseCreds,
      tokenStore,
      fetchImpl: failingRevoke as unknown as typeof fetch,
    });

    const res = await auth.disconnect({ revokeRemote: true });
    expect(res.disconnected).toBe(true);
    expect(res.localTokensCleared).toBe(true);
    expect(res.remoteRevocationAttempted).toBe(true);
    expect(res.remoteRevocationSucceeded).toBe(false);
    expect(await tokenStore.load()).toBeNull();
  });
});

describe('Phase 7B-3 — LiveGmailMailboxProvider (Strictly Read-Only API v1)', () => {
  it('uses HTTP GET only, auto-refreshes once on 401, retries 429/503, and handles history.list 404 expiry', async () => {
    let activeToken = 'ya29.stale-bearer-token';
    let refreshCount = 0;
    const methodsSeen: string[] = [];

    const tokenSupplier = {
      getValidAccessToken: async () => activeToken,
      refreshAccessToken: async () => {
        refreshCount++;
        activeToken = 'ya29.fresh-bearer-token';
        return {
          state: 'authenticated' as const,
          configured: true,
          readOnlyOnly: true,
          scopes: [GMAIL_READONLY_SCOPE],
          message: 'ok',
        };
      },
    };

    let msgGetAttempt = 0;
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      methodsSeen.push(String(init?.method ?? 'GET'));
      const url = String(input);
      const authHeader = new Headers(init?.headers).get('authorization');

      if (url.endsWith('/profile')) {
        if (authHeader === 'Bearer ya29.stale-bearer-token') {
          return jsonResponse({ error: { code: 401, message: 'Invalid Credentials' } }, 401);
        }
        return jsonResponse({
          emailAddress: 'live.test@gmail.com',
          messagesTotal: 2,
          threadsTotal: 2,
          historyId: '50010',
        });
      }

      if (url.includes('/messages/m1?format=full')) {
        msgGetAttempt++;
        if (msgGetAttempt === 1) {
          return jsonResponse(
            { error: { code: 429, message: 'Rate limit exceeded' } },
            429,
            { 'Retry-After': '0' },
          );
        }
        return jsonResponse({
          id: 'm1',
          threadId: 't1',
          labelIds: ['INBOX', 'UNREAD'],
          internalDate: '1772000000000',
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: '"Ada Lovelace" <ada@example.com>' },
              { name: 'Subject', value: 'Quarterly plan' },
            ],
            body: { data: toBase64Url('Hello from live Gmail API v1!') },
          },
        });
      }

      if (url.includes('/history?startHistoryId=40000')) {
        return jsonResponse({ error: { code: 404, message: 'Requested entity was not found.' } }, 404);
      }

      if (url.includes('/history?startHistoryId=50010')) {
        return jsonResponse({
          historyId: '50025',
          history: [
            { messagesAdded: [{ message: { id: 'm2' } }] },
            { messagesDeleted: [{ message: { id: 'm0' } }] },
          ],
        });
      }

      return jsonResponse({}, 404);
    });

    const provider = new LiveGmailMailboxProvider({
      tokenSupplier,
      fetchImpl: fetchMock as unknown as typeof fetch,
      retryBaseDelayMs: 10,
      maxBackoffMs: 25,
    });

    const profile = (await provider.getMailboxMetadata()) as { historyId: string };
    expect(profile.historyId).toBe('50010');
    expect(refreshCount).toBe(1);

    const msg = (await provider.getMessage('m1')) as { id: string };
    expect(msg.id).toBe('m1');
    expect(msgGetAttempt).toBe(2);

    const expiredHist = await provider.listHistory({ startHistoryId: '40000' });
    expect(expiredHist.expired).toBe(true);

    const validHist = await provider.listHistory({ startHistoryId: '50010' });
    expect(validHist.expired).toBe(false);
    expect(validHist.historyId).toBe('50025');
    expect(validHist.addedMessageIds).toEqual(['m2']);
    expect(validHist.deletedMessageIds).toEqual(['m0']);

    // Reject path traversal IDs before network call
    await expect(provider.getMessage('../settings/sendAs')).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });

    // Strictly HTTP GET only
    expect(methodsSeen.every((m) => m === 'GET')).toBe(true);
  });

  it('decodes RFC 2047 encoded headers and quoted-printable MIME bodies cleanly without HTML artifacts', () => {
    expect(decodeMimeHeaderValue('=?UTF-8?B?VVJHRU5UOiBXb3JrIHN0YXR1cz8=?=')).toBe('URGENT: Work status?');
    expect(decodeMimeHeaderValue('=?UTF-8?Q?Caf=C3=A9_Update?=')).toBe('Café Update');
    expect(decodeQuotedPrintable('Hello =\r\nworld=21 Link=3Dhttps://example.com')).toBe(
      'Hello world! Link=https://example.com',
    );

    const normalized = normalizeGmailMessage({
      id: 'qp-msg-1',
      threadId: 'qp-thr-1',
      labelIds: ['INBOX', 'UNREAD'],
      internalDate: '1797073429000',
      payload: {
        mimeType: 'text/plain',
        headers: [
          { name: 'From', value: '=?UTF-8?Q?Alex_Sender?= <alex@sender.example>' },
          { name: 'To', value: 'owner@gmail.com' },
          { name: 'Subject', value: '=?UTF-8?B?VXJnZW50OiBXb3JrIENvbXBsZXRpb24=?=' },
          { name: 'Content-Transfer-Encoding', value: 'quoted-printable' },
        ],
        body: {
          data: toBase64Url('Hi, did you finish the =\r\nwork=3F Please reply=21'),
        },
      },
    });
    expect(normalized.from).toBe('Alex Sender <alex@sender.example>');
    expect(normalized.subject).toBe('Urgent: Work Completion');
    expect(normalized.body).toBe('Hi, did you finish the work? Please reply!');
    expect(normalized.to).toEqual(['owner@gmail.com']);
  });
});

describe('Phase 7B-3 — SQLite Account Isolation & Legacy Schema Migration', () => {
  it('isolates snapshots strictly by accountKey and migrates pre-7B-3 tables without losing data', () => {
    const store = new SqliteMailOpsStore(':memory:');
    openStores.push(store);
    const db = store.getDatabaseConnection();

    // Simulate legacy pre-7B-3 tables without account_key column
    db.exec(`
      CREATE TABLE mailbox_messages (
        message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, from_header TEXT NOT NULL,
        to_json TEXT NOT NULL, cc_json TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
        received_at TEXT, labels_json TEXT NOT NULL, is_unread INTEGER NOT NULL DEFAULT 0,
        attachments_json TEXT NOT NULL, headers_json TEXT NOT NULL, body_truncated INTEGER NOT NULL DEFAULT 0,
        body_format TEXT NOT NULL, normalization_warnings_json TEXT NOT NULL, content_hash TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0, synced_at TEXT NOT NULL
      );
      CREATE TABLE mailbox_analyses (
        message_id TEXT PRIMARY KEY, content_hash TEXT NOT NULL, outcome_json TEXT NOT NULL,
        security_warnings_json TEXT NOT NULL, analyzed_at TEXT NOT NULL
      );
      INSERT INTO mailbox_messages VALUES (
        'legacy-1', 't-leg', 'a@b.com', '[]', '[]', 'Legacy Subject', 'Legacy Body',
        NULL, '["INBOX"]', 1, '[]', '{}', 0, 'plain', '[]', 'abc', 0, '2026-01-01T00:00:00.000Z'
      );
    `);

    const snap = new SqliteMailboxSnapshotStore(store);
    expect(snap.getMessage('legacy-1')?.subject).toBe('Legacy Subject');

    const msgA: NormalizedGmailMessage = {
      source: 'gmail',
      id: 'shared-msg-id',
      threadId: 'thr-1',
      from: 'senderA@example.com',
      to: ['acctA@gmail.com'],
      cc: [],
      subject: 'Account A Confidential',
      body: 'Private message for Account A',
      receivedAt: '2026-06-01T10:00:00.000Z',
      labels: ['INBOX', 'UNREAD'],
      isUnread: true,
      attachments: [],
      headers: {},
      bodyTruncated: false,
      bodyFormat: 'plain',
      normalizationWarnings: [],
    };
    const msgB: NormalizedGmailMessage = {
      ...msgA,
      subject: 'Account B Confidential',
      body: 'Private message for Account B',
    };

    snap.upsertMessagesBatch([msgA], 'gmail:acctA');
    snap.upsertMessagesBatch([msgB], 'gmail:acctB');

    expect(snap.getMessage('shared-msg-id', 'gmail:acctA')?.subject).toBe('Account A Confidential');
    expect(snap.getMessage('shared-msg-id', 'gmail:acctB')?.subject).toBe('Account B Confidential');
    expect(snap.getMessage('shared-msg-id', 'default')).toBeNull();
    expect(snap.listMessages(10, 'gmail:acctA').map((m) => m.subject)).toEqual(['Account A Confidential']);

    snap.clearAccount('gmail:acctA');
    expect(snap.listMessages(10, 'gmail:acctA')).toHaveLength(0);
    expect(snap.getMessage('shared-msg-id', 'gmail:acctB')?.subject).toBe('Account B Confidential');
  });
});

describe('Phase 7B-3 — Dashboard End-to-End Mocked Live Gmail + Explicit-Only AI Flow', () => {
  it('completes OAuth callback -> read-only sync (0 AI calls) -> explicit single-email analyze (1 AI call, cached) -> draft -> disconnect', async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const credPath = path.join(dir, 'credentials.json');
    fs.writeFileSync(
      credPath,
      JSON.stringify({
        installed: {
          client_id: 'e2e-client.apps.googleusercontent.com',
          client_secret: 'GOCSPX-e2e-secret-never-logged',
          redirect_uris: ['http://localhost'],
        },
      }),
    );

    const tokenStore = new MemoryGmailTokenStore();
    let historyCalls = 0;
    const gmailFetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return jsonResponse({
          access_token: 'ya29.e2e-live-token-secret',
          refresh_token: '1//0g-e2e-refresh-secret',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: GMAIL_READONLY_SCOPE,
        });
      }
      if (url.includes('oauth2.googleapis.com/revoke')) {
        return new Response('', { status: 200 });
      }
      if (url.endsWith('/profile')) {
        return jsonResponse({
          emailAddress: 'sufyan.test@gmail.com',
          messagesTotal: 2,
          threadsTotal: 2,
          historyId: '7001',
        });
      }
      if (url.includes('/messages?')) {
        return jsonResponse({
          messages: [
            { id: 'live-msg-1', threadId: 'live-thr-1' },
            { id: 'live-msg-2', threadId: 'live-thr-2' },
          ],
          resultSizeEstimate: 2,
        });
      }
      if (url.includes('/messages/live-msg-1?format=full')) {
        return jsonResponse({
          id: 'live-msg-1',
          threadId: 'live-thr-1',
          labelIds: ['INBOX', 'UNREAD'],
          internalDate: '1772000100000',
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: '"Maya Lin" <maya@partner.example>' },
              { name: 'To', value: 'sufyan.test@gmail.com' },
              { name: 'Subject', value: 'Can we meet Thursday at 3pm?' },
            ],
            body: { data: toBase64Url('Hi Sufyan, can we meet Thursday at 3pm to review the launch checklist?') },
          },
        });
      }
      if (url.includes('/messages/live-msg-2?format=full')) {
        return jsonResponse({
          id: 'live-msg-2',
          threadId: 'live-thr-2',
          labelIds: ['INBOX'],
          internalDate: '1772000200000',
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: '"Billing Team" <billing@vendor.example>' },
              { name: 'To', value: 'sufyan.test@gmail.com' },
              { name: 'Subject', value: 'Invoice #9012 receipt' },
            ],
            body: { data: toBase64Url('Your monthly receipt for $49 is attached. No action needed.') },
          },
        });
      }
      if (url.includes('/history?startHistoryId=7001')) {
        historyCalls++;
        return jsonResponse({ historyId: '7002', history: [] });
      }
      return jsonResponse({}, 404);
    });

    // Spy AI provider simulating live Gemini mode to prove ZERO passive calls happen
    const mockAi = new MockEmailIntelligenceProvider();
    let aiAnalyzeCalls = 0;
    const liveLikeAi: EmailIntelligenceProvider = {
      name: 'gemini-spy',
      mode: 'live',
      async analyzeEmail(req, opts) {
        aiAnalyzeCalls++;
        return mockAi.analyzeEmail(req, opts);
      },
      async generateDraft(req, opts) {
        return mockAi.generateDraft(req, opts);
      },
    };

    const runtimeConfig = loadRuntimeConfig({
      DRY_RUN: 'true',
      ALLOW_EXTERNAL_WRITES: 'false',
      MAILOPS_GMAIL_PROVIDER: 'gmail',
      GMAIL_CREDENTIALS_PATH: credPath,
    });

    const running = await startDashboardServer({
      port: 0,
      dbPath: ':memory:',
      runtimeConfig,
      aiProvider: liveLikeAi,
      tokenStore,
      gmailFetchImpl: gmailFetch as unknown as typeof fetch,
      callbackUri: 'http://127.0.0.1:4173/oauth2callback',
    });
    openServers.push(running);

    const postHeaders = {
      'Content-Type': 'application/json',
      'X-MailOps-Request': '1',
      Origin: running.url,
    };

    // 1. On startup: ZERO Gmail API calls, ZERO AI calls, empty inbox
    expect(gmailFetch).not.toHaveBeenCalled();
    expect(aiAnalyzeCalls).toBe(0);
    const initialInbox = (await (await fetch(`${running.url}/api/inbox`)).json()) as { items: unknown[] };
    expect(initialInbox.items).toHaveLength(0);

    // 2. Initiate OAuth connect
    const connectRes = await fetch(`${running.url}/api/gmail/connect`, {
      method: 'POST',
      headers: postHeaders,
      body: '{}',
    });
    expect(connectRes.status).toBe(200);
    const connectData = (await connectRes.json()) as { authorizationUrl: string };
    const authUrl = new URL(connectData.authorizationUrl);
    const stateParam = authUrl.searchParams.get('state')!;
    expect(authUrl.searchParams.get('scope')).toBe(GMAIL_READONLY_SCOPE);

    // 3. Complete OAuth loopback callback
    const cbRes = await fetch(
      `${running.url}/oauth2callback?code=e2e-code&state=${encodeURIComponent(stateParam)}`,
      { redirect: 'manual' },
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get('location')).toBe('/#settings?gmail=connected');

    // Verify zero secret tokens leaked in SQLite audit logs
    const auditRes = (await (await fetch(`${running.url}/api/audit-logs?limit=50`)).json()) as {
      items: Array<{ eventType: string; details: unknown }>;
    };
    const auditSerialized = JSON.stringify(auditRes.items);
    expect(auditSerialized).toContain('gmail_oauth_started');
    expect(auditSerialized).toContain('gmail_oauth_connected');
    expect(auditSerialized).not.toContain('ya29.e2e-live-token-secret');
    expect(auditSerialized).not.toContain('1//0g-e2e-refresh-secret');
    expect(auditSerialized).not.toContain('GOCSPX-e2e-secret-never-logged');

    // 4. Sync Gmail inbox with analyzeBatchLimit: 0 -> MUST make ZERO AI calls!
    const syncRes = await fetch(`${running.url}/api/inbox/sync`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ analyzeBatchLimit: 0 }),
    });
    expect(syncRes.status).toBe(200);
    expect(aiAnalyzeCalls).toBe(0);

    const syncedInbox = (await (await fetch(`${running.url}/api/inbox`)).json()) as {
      items: Array<{ id: string; isUnread: boolean; ai: { status: string } }>;
    };
    expect(syncedInbox.items).toHaveLength(2);
    // Live inbox is sorted newest-first (live-msg-2 has newer internalDate than live-msg-1)
    expect(syncedInbox.items[0]?.id).toBe('live-msg-2');
    expect(syncedInbox.items.find((i) => i.id === 'live-msg-1')?.isUnread).toBe(true);
    expect(syncedInbox.items.find((i) => i.id === 'live-msg-1')?.ai.status).toBe('not_analyzed');
    expect(aiAnalyzeCalls).toBe(0);

    // 5. Explicit per-email analysis -> EXACTLY 1 AI call, then cached on repeat!
    const analyzeRes = await fetch(`${running.url}/api/inbox/live-msg-1/analyze`, {
      method: 'POST',
      headers: postHeaders,
      body: '{}',
    });
    expect(analyzeRes.status).toBe(200);
    const analyzed1 = (await analyzeRes.json()) as { analyzed: boolean; cached: boolean };
    expect(analyzed1.analyzed).toBe(true);
    expect(analyzed1.cached).toBe(false);
    expect(aiAnalyzeCalls).toBe(1);

    const analyzeAgain = (await (
      await fetch(`${running.url}/api/inbox/live-msg-1/analyze`, {
        method: 'POST',
        headers: postHeaders,
        body: '{}',
      })
    ).json()) as { cached: boolean };
    expect(analyzeAgain.cached).toBe(true);
    expect(aiAnalyzeCalls).toBe(1);

    // 6. Second sync uses incremental history.list AND auto-analyzes ONLY the 1 remaining unanalyzed email!
    const sync2Res = await fetch(`${running.url}/api/inbox/sync`, {
      method: 'POST',
      headers: postHeaders,
      body: '{}',
    });
    expect(sync2Res.status).toBe(200);
    expect(historyCalls).toBe(1);
    expect(aiAnalyzeCalls).toBe(2);

    // 6b. Third sync with all emails cached makes ZERO additional AI calls!
    const sync3Res = await fetch(`${running.url}/api/inbox/sync`, {
      method: 'POST',
      headers: postHeaders,
      body: '{}',
    });
    expect(sync3Res.status).toBe(200);
    expect(aiAnalyzeCalls).toBe(2);

    // 7. Generate draft & approve locally (never sends!)
    const genRes = await fetch(`${running.url}/api/drafts/generate`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ messageId: 'live-msg-1' }),
    });
    expect(genRes.status).toBe(201);
    const genBody = (await genRes.json()) as {
      bundle: { draft: { draftId: string; lockVersion: number }; currentVersion: { versionNumber: number; contentHash: string } };
    };
    const approveRes = await fetch(`${running.url}/api/drafts/${genBody.bundle.draft.draftId}/approve`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        versionNumber: genBody.bundle.currentVersion.versionNumber,
        expectedContentHash: genBody.bundle.currentVersion.contentHash,
        actor: 'Sufyan',
        confirmedExactVersion: true,
        expectedLockVersion: genBody.bundle.draft.lockVersion,
      }),
    });
    expect(approveRes.status).toBe(200);

    // 8. Disconnect Gmail with cache clear -> inbox immediately empty & unauthenticated
    const discRes = await fetch(`${running.url}/api/gmail/disconnect`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ clearLocalCache: true }),
    });
    expect(discRes.status).toBe(200);
    const afterDiscInbox = (await (await fetch(`${running.url}/api/inbox`)).json()) as { items: unknown[] };
    expect(afterDiscInbox.items).toHaveLength(0);
  });
});
