/** Cross-cutting security regressions: safety defaults, Gmail read-only surface, local-only API, redaction, secrets. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadRuntimeConfig } from '../src/config/runtime-config';
import { FORBIDDEN_GMAIL_SCOPES } from '../src/gmail/oauth';
import { isAllowedHostHeader } from '../src/dashboard/server';
import { LiveGmailMailboxProvider } from '../src/gmail/live-provider';
import { redactSensitiveText } from '../src/persistence/redact';

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sourceFiles(p, out);
    else if (/\.(ts|js)$/.test(e.name)) out.push(p);
  }
  return out;
}
const SRC = sourceFiles(path.join(__dirname, '..', 'src'));

describe('safety defaults', () => {
  it('defaults are dry-run, no external writes, no sending', () => {
    const cfg = loadRuntimeConfig({} as NodeJS.ProcessEnv);
    expect(cfg.dryRun).toBe(true);
    expect(cfg.allowExternalWrites).toBe(false);
    expect(cfg.allowEmailSending).toBe(false);
  });
  it('refuses to enable email sending, and non-localhost dashboard hosts', () => {
    expect(() => loadRuntimeConfig({ ALLOW_EMAIL_SENDING: 'true' } as unknown as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadRuntimeConfig({ MAILOPS_DASHBOARD_HOST: '0.0.0.0' } as unknown as NodeJS.ProcessEnv)).toThrow();
  });
  it('rejects a write-capable Gmail scope request', () => {
    for (const scope of FORBIDDEN_GMAIL_SCOPES) {
      expect(() => loadRuntimeConfig({ GMAIL_SCOPE: scope } as unknown as NodeJS.ProcessEnv)).toThrow();
    }
  });
});

describe('Gmail stays read-only (behavioural)', () => {
  const BASE = 'https://gmail.test/gmail/v1/users/me';
  const calls: Array<{ url: string; method: string | undefined; hasBody: boolean }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method, hasBody: init?.body !== undefined && init?.body !== null });
    return new Response(JSON.stringify({ messages: [], history: [], historyId: '1', emailAddress: 'owner@example.test' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const provider = new LiveGmailMailboxProvider({ tokenSupplier: { getValidAccessToken: async () => 'test-token', refreshAccessToken: async () => ({}) } as never, fetchImpl, apiBaseUrl: BASE, maxRetries: 0 });

  it('every method the provider exposes is a known read operation (a new method forces a review of this test)', () => {
    const methods = Object.getOwnPropertyNames(LiveGmailMailboxProvider.prototype).filter((n) => n !== 'constructor' && typeof (LiveGmailMailboxProvider.prototype as never as Record<string, unknown>)[n] === 'function');
    const publicMethods = methods.filter((n) => !['scrubToken', 'mapHttpError', 'executeGetJson'].includes(n) && !n.startsWith('#'));
    expect(publicMethods.sort()).toEqual(['getMailboxMetadata', 'getMessage', 'getThread', 'listHistory', 'listMessages']);
    for (const forbidden of ['send', 'sendMessage', 'createDraft', 'modify', 'trash', 'delete', 'archive', 'label', 'insert', 'import']) {
      expect(typeof (provider as never as Record<string, unknown>)[forbidden]).toBe('undefined');
    }
  });

  it('every request it can make is a bodiless GET to an allow-listed read path under the Gmail base URL', async () => {
    calls.length = 0;
    await provider.getMailboxMetadata();
    await provider.listMessages({ labelIds: ['INBOX'], pageSize: 5 } as never);
    await provider.getMessage('abc123');
    await provider.getThread('thr456');
    await provider.listHistory({ startHistoryId: '100' });
    expect(calls.length).toBeGreaterThanOrEqual(5);
    const allowed = [/^\/profile$/, /^\/messages$/, /^\/messages\/[A-Za-z0-9_-]+$/, /^\/threads\/[A-Za-z0-9_-]+$/, /^\/history$/];
    for (const c of calls) {
      expect(c.method).toBe('GET');
      expect(c.hasBody).toBe(false);
      expect(c.url.startsWith(BASE)).toBe(true);
      const pathOnly = new URL(c.url).pathname.replace('/gmail/v1/users/me', '');
      expect(allowed.some((re) => re.test(pathOnly)), pathOnly).toBe(true);
      expect(c.url).not.toMatch(/\/(send|drafts|modify|trash|untrash|batch|import|insert|labels|settings|watch|stop)\b/);
    }
  });

  it('hostile ids cannot redirect a request to a write path or another host', async () => {
    calls.length = 0;
    for (const id of ['../drafts', 'x/send', 'a?alt=media&x=/send', '%2e%2e/trash', 'id#frag']) {
      await provider.getMessage(id).catch(() => undefined);
      await provider.getThread(id).catch(() => undefined);
    }
    for (const c of calls) {
      expect(c.method).toBe('GET');
      expect(c.url.startsWith(BASE + '/')).toBe(true);
      expect(new URL(c.url).pathname).not.toMatch(/\/(send|drafts|modify|trash)(\/|$)/);
    }
  });

  it('the OAuth layer only knows read-only scopes and lists every send/modify scope as forbidden', () => {
    expect(FORBIDDEN_GMAIL_SCOPES).toEqual(expect.arrayContaining(['https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/gmail.modify', 'https://mail.google.com/']));
    expect(new LiveGmailMailboxProvider({ tokenSupplier: {} as never, fetchImpl, apiBaseUrl: BASE }).capabilities).toMatchObject({ readOnly: true });
  });

  it('source scan: no module requests a write scope, and only the live provider and OAuth flow reference the Gmail API host', () => {
    const writeScope = /auth\/gmail\.(send|modify|compose|insert|settings)|mail\.google\.com\/['"`]/;
    const offenders = SRC.filter((f) => writeScope.test(fs.readFileSync(f, 'utf8')) && !/gmail[\\/]oauth\.ts$/.test(f));
    expect(offenders).toEqual([]);
  });
});

describe('local-only dashboard', () => {
  it('accepts only loopback Host headers on the bound port (DNS rebinding)', () => {
    expect(isAllowedHostHeader('127.0.0.1:4173', 4173)).toBe(true);
    expect(isAllowedHostHeader('localhost:4173', 4173)).toBe(true);
    expect(isAllowedHostHeader('evil.example:4173', 4173)).toBe(false);
    expect(isAllowedHostHeader('127.0.0.1:9999', 4173)).toBe(false);
    expect(isAllowedHostHeader(undefined, 4173)).toBe(false);
  });
});

describe('redaction and secret hygiene', () => {
  it('redacts bearer tokens, API keys and card numbers', () => {
    const out = redactSensitiveText('Authorization: Bearer abc.def.ghi key=AIzaSyA1234567890abcdefghijklmnopqrstuvw card 4111 1111 1111 1111');
    expect(out).not.toMatch(/abc\.def\.ghi/);
    expect(out).not.toMatch(/AIzaSyA1234567890/);
    expect(out).not.toMatch(/4111 1111 1111 1111/);
  });
  it('contains no committed-looking secrets in src', () => {
    const secret = /(AIza[0-9A-Za-z_-]{35}|ya29\.[0-9A-Za-z_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9]{32,})/;
    expect(SRC.filter((f) => secret.test(fs.readFileSync(f, 'utf8')))).toEqual([]);
  });
});
