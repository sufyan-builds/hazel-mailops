/**
 * Hardened Gmail OAuth2 authentication architecture (OFFLINE / UNCONFIGURED IN PHASE 7B-0).
 *
 * Security guarantees implemented here BEFORE any live credentials exist:
 *  - Exact URL-parsed loopback redirect URI validation (blocks prefix/suffix hostname spoofing,
 *    embedded credentials, unexpected ports, query/fragment injection, and non-callback paths).
 *  - RFC 7636 PKCE with S256 code challenges and constant-time verification.
 *  - Cryptographically secure, expiring, single-use OAuth `state` manager with replay detection.
 *  - Single-flight token-refresh coordinator preventing concurrent refresh-token races.
 *  - Safe disconnect / token-revocation coordinator that ALWAYS clears local token storage even
 *    if remote revocation fails.
 *  - Explicit least-privilege scope tiers:
 *      - Tier 1 (`readonly`, default): `https://www.googleapis.com/auth/gmail.readonly` ONLY.
 *      - Tier 2 (`draft_create_future`, opt-in only for future draft publishing):
 *        `gmail.readonly` + `gmail.compose`.
 *        NOTE (verified against Google Gmail API v1 docs): Google does NOT offer a draft-only
 *        public OAuth scope; `users.drafts.create` requires `gmail.compose`, which at the Google
 *        OAuth layer also permits `messages.send`. Therefore Tier 2 is disabled by default,
 *        requires explicit opt-in, and is paired with Hazel's permanent code-level
 *        `EMAIL_SENDING_FORBIDDEN` guard and absence of any sending endpoint.
 *      - Permanently forbidden scopes (`gmail.send`, `gmail.modify`, `https://mail.google.com/`):
 *        ALWAYS rejected across every tier.
 *
 * IMPORTANT: No live OAuth flow, browser redirect, or Google API call is performed in this phase.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { redactSensitiveText } from '../persistence/redact';
import { GmailProviderError } from './errors';

/** Tier 1 (default): Least-privilege Gmail read-only scope for initial live integration. */
export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly' as const;
export const GMAIL_METADATA_SCOPE = 'https://www.googleapis.com/auth/gmail.metadata' as const;

/**
 * Tier 2 (future opt-in only): Minimum Google Gmail API v1 scope capable of `users.drafts.create`.
 * Security note: Google has no narrower draft-only scope; `gmail.compose` technically includes
 * send permission at the OAuth layer, so Hazel permanently blocks all send operations in code
 * and refuses this scope unless `tier: 'draft_create_future'` AND `allowFutureDraftScope: true`
 * are explicitly requested.
 */
export const GMAIL_COMPOSE_FUTURE_SCOPE = 'https://www.googleapis.com/auth/gmail.compose' as const;

/** Allowed OAuth scopes for read-only integration (Tier 1). */
export const ALLOWED_READONLY_GMAIL_SCOPES = [
  GMAIL_READONLY_SCOPE,
  GMAIL_METADATA_SCOPE,
] as const;
export type GmailOAuthScope = (typeof ALLOWED_READONLY_GMAIL_SCOPES)[number];

/** Permanently forbidden broad/send scopes — NEVER permitted under any Hazel scope tier. */
export const FORBIDDEN_GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://mail.google.com/',
  'https://www.googleapis.com/auth/gmail.insert',
  'https://www.googleapis.com/auth/gmail.settings.basic',
  'https://www.googleapis.com/auth/gmail.settings.sharing',
] as const;

export type GmailScopeTier = 'readonly' | 'draft_create_future';

export const GMAIL_SCOPE_TIERS: Readonly<Record<GmailScopeTier, readonly string[]>> = {
  readonly: [GMAIL_READONLY_SCOPE],
  draft_create_future: [GMAIL_READONLY_SCOPE, GMAIL_COMPOSE_FUTURE_SCOPE],
};

export const DEFAULT_OAUTH_CALLBACK_PATH = '/oauth2callback';
export const DEFAULT_OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes

export type GmailAuthState =
  | 'unconfigured'
  | 'unauthenticated'
  | 'authenticated'
  | 'expired'
  | 'revoked'
  | 'error';

export interface GmailOAuthConfig {
  /** OAuth client ID loaded from environment / local gitignored credentials file in live phase. */
  clientId: string;
  /** Exact local loopback redirect URI (e.g. `http://127.0.0.1:4190/oauth2callback`). */
  redirectUri: string;
  /** Strictly validated scopes for the selected least-privilege tier. */
  scopes: GmailOAuthScope[];
  /** Optional local gitignored path for encrypted/protected token storage (never committed). */
  tokenStoragePath?: string;
}

export interface GmailOAuthValidationOptions {
  /** Scope tier to validate against. Default: `'readonly'`. */
  tier?: GmailScopeTier;
  /** Must be explicitly `true` alongside `tier: 'draft_create_future'` to permit `gmail.compose`. */
  allowFutureDraftScope?: boolean;
  /** Optional exact required loopback port (e.g. `4190`). */
  expectedPort?: number;
  /** Exact permitted callback pathname. Default: `'/oauth2callback'`. */
  expectedPath?: string;
}

/**
 * Runtime token shape for future live OAuth adapters.
 * Security rule: NEVER log, print, or write this object into SQLite `audit_events`.
 */
export interface GmailOAuthTokenSet {
  accessToken: string;
  refreshToken?: string;
  tokenType: 'Bearer';
  scope: string;
  expiresAtIso: string;
  /** Authenticated Google account email (stored encrypted inside token file, masked in UI/logs). */
  accountEmail?: string;
}

export type GoogleOAuthClientType = 'installed' | 'web' | 'env';

export interface GmailAuthStatus {
  state: GmailAuthState;
  configured: boolean;
  readOnlyOnly: boolean;
  scopes: readonly string[];
  message: string;
  /** Masked account email for safe UI display (e.g. `s***@gmail.com`). */
  accountEmailMasked?: string | null;
  /** Stable non-PII tenant/account isolation key (e.g. `gmail:<sha256-prefix>`). */
  accountKey?: string | null;
  /** Detected Google OAuth credential type (`installed` desktop, `web`, or `env`). */
  clientType?: GoogleOAuthClientType | null;
  /** Active localhost callback URI derived from the server bind port. */
  redirectUri?: string | null;
  /** False when a Web OAuth credential is missing the exact active callback URI. */
  redirectUriCompatible?: boolean;
  /** Non-secret guidance if Google Cloud Console redirect URI adjustment is needed. */
  compatibilityWarning?: string | null;
}

export interface GmailAuthorizationInit {
  authorizationUrl: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  expiresAtIso: string;
  scopes: readonly GmailOAuthScope[];
}

export interface GmailOAuthCallbackInput {
  code: string;
  state: string;
  expectedState?: string;
  redirectUri?: string;
}

export interface GmailDisconnectResult {
  disconnected: boolean;
  localTokensCleared: boolean;
  remoteRevocationAttempted: boolean;
  remoteRevocationSucceeded: boolean;
  warning?: string;
}

/** Abstraction for future local secure token storage (never SQLite audit tables). */
export interface GmailTokenStore {
  load(): Promise<GmailOAuthTokenSet | null>;
  save(tokens: GmailOAuthTokenSet): Promise<void>;
  clear(): Promise<void>;
}

/** Provider-independent OAuth lifecycle contract for future live Gmail integration. */
export interface GmailOAuthAuthorizer {
  readonly mode: 'unconfigured' | 'live';
  getAuthStatus(): Promise<GmailAuthStatus>;
  initiateAuthorization(): Promise<GmailAuthorizationInit>;
  handleCallback(input: GmailOAuthCallbackInput): Promise<GmailAuthStatus>;
  getValidAccessToken(): Promise<string>;
  refreshAccessToken(): Promise<GmailAuthStatus>;
  disconnect(opts?: { revokeRemote?: boolean }): Promise<GmailDisconnectResult>;
}

/* ============================================================================
 * 1. STRICT URL-PARSED REDIRECT URI VALIDATION
 * ========================================================================== */

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

export interface RedirectUriValidationOptions {
  expectedPort?: number;
  expectedPath?: string;
}

export function validateOAuthRedirectUri(
  rawUri: string,
  opts: RedirectUriValidationOptions = {},
): { ok: true; normalizedUrl: string; hostname: string; port: number; pathname: string } | { ok: false; error: string } {
  const trimmed = String(rawUri ?? '').trim();
  if (!trimmed || /[\s\x00-\x1F\x7F]/.test(trimmed)) {
    return { ok: false, error: 'redirectUri must be a non-empty URL without whitespace or control characters.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'redirectUri is not a valid URL.' };
  }

  // Reject embedded credentials, query strings, and fragments unconditionally
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'redirectUri must not contain embedded username or password credentials.' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'redirectUri must not contain query parameters or URL fragments.' };
  }

  // Only local loopback HTTP is permitted for this localhost-only desktop/CLI app
  if (parsed.protocol !== 'http:') {
    return {
      ok: false,
      error: `redirectUri scheme "${parsed.protocol}" is not permitted; only local loopback "http:" is allowed.`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    return {
      ok: false,
      error: `redirectUri host "${host}" is forbidden; exact loopback host "127.0.0.1" or "localhost" is required.`,
    };
  }

  // Explicit port required on loopback (prevents ambiguous default port 80)
  if (!parsed.port) {
    return { ok: false, error: 'redirectUri must specify an explicit unprivileged local port (1024-65535).' };
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return { ok: false, error: `redirectUri port "${parsed.port}" must be an integer between 1024 and 65535.` };
  }
  if (opts.expectedPort !== undefined && port !== opts.expectedPort) {
    return {
      ok: false,
      error: `redirectUri port ${port} does not match expected port ${opts.expectedPort}.`,
    };
  }

  const expectedPath = opts.expectedPath ?? DEFAULT_OAUTH_CALLBACK_PATH;
  if (parsed.pathname !== expectedPath) {
    return {
      ok: false,
      error: `redirectUri pathname "${parsed.pathname}" must exactly match "${expectedPath}".`,
    };
  }

  // Reject raw path-traversal or encoded segments in the original string
  if (trimmed.includes('..') || /%2e|%2f|%5c/i.test(trimmed)) {
    return { ok: false, error: 'redirectUri must not contain traversal or encoded path separators.' };
  }

  return {
    ok: true,
    normalizedUrl: `http://${host}:${port}${expectedPath}`,
    hostname: host,
    port,
    pathname: expectedPath,
  };
}

/* ============================================================================
 * 2. SCOPE TIER VALIDATION
 * ========================================================================== */

export function validateGmailScopes(
  scopes: readonly string[],
  opts: { tier?: GmailScopeTier; allowFutureDraftScope?: boolean } = {},
): { ok: true; scopes: string[]; tier: GmailScopeTier; readOnlyOnly: boolean } | { ok: false; error: string } {
  const tier = opts.tier ?? 'readonly';
  if (!Array.isArray(scopes) || scopes.length === 0) {
    return { ok: false, error: 'At least one Gmail OAuth scope is required.' };
  }

  const normalized = Array.from(new Set(scopes.map((s) => String(s).trim()).filter(Boolean)));
  if (normalized.length === 0) {
    return { ok: false, error: 'Gmail OAuth scopes cannot be empty.' };
  }

  // Permanent deny-list (never allow send, modify, or full mailbox access)
  for (const scope of normalized) {
    if ((FORBIDDEN_GMAIL_SCOPES as readonly string[]).includes(scope)) {
      return {
        ok: false,
        error: `Gmail OAuth scope "${scope}" is permanently forbidden by Hazel least-privilege policy.`,
      };
    }
  }

  if (tier === 'readonly') {
    for (const scope of normalized) {
      if (!(ALLOWED_READONLY_GMAIL_SCOPES as readonly string[]).includes(scope)) {
        return {
          ok: false,
          error: `Scope "${scope}" is not permitted under the read-only tier (allowed: ${ALLOWED_READONLY_GMAIL_SCOPES.join(', ')}).`,
        };
      }
    }
    return { ok: true, scopes: normalized, tier, readOnlyOnly: true };
  }

  // Tier 2: draft_create_future requires explicit opt-in flag
  if (!opts.allowFutureDraftScope) {
    return {
      ok: false,
      error: 'Future draft-creation scope tier requires explicit allowFutureDraftScope=true opt-in.',
    };
  }
  const allowedTier2 = new Set<string>([
    ...ALLOWED_READONLY_GMAIL_SCOPES,
    GMAIL_COMPOSE_FUTURE_SCOPE,
  ]);
  for (const scope of normalized) {
    if (!allowedTier2.has(scope)) {
      return {
        ok: false,
        error: `Scope "${scope}" is not permitted under tier "${tier}".`,
      };
    }
  }
  const readOnlyOnly = normalized.every((s) => (ALLOWED_READONLY_GMAIL_SCOPES as readonly string[]).includes(s));
  return { ok: true, scopes: normalized, tier, readOnlyOnly };
}

/* ============================================================================
 * 3. PKCE (RFC 7636 S256)
 * ========================================================================== */

export interface PkcePair {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: 'S256';
}

const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

export function computePkceChallenge(codeVerifier: string): string {
  if (!PKCE_VERIFIER_RE.test(codeVerifier)) {
    throw new Error('PKCE codeVerifier must be 43-128 unreserved ASCII characters (RFC 7636).');
  }
  return createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

export function generatePkcePair(): PkcePair {
  const codeVerifier = randomBytes(32).toString('base64url'); // 43 chars, 256 bits entropy
  const codeChallenge = computePkceChallenge(codeVerifier);
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
  };
}

export function verifyPkceVerifier(codeVerifier: string, expectedChallenge: string): boolean {
  if (!PKCE_VERIFIER_RE.test(codeVerifier) || !expectedChallenge) return false;
  const computed = computePkceChallenge(codeVerifier);
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(expectedChallenge, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/* ============================================================================
 * 4. EXPIRING, SINGLE-USE OAUTH STATE STORE WITH REPLAY PROTECTION
 * ========================================================================== */

export interface IssuedOAuthState {
  readonly state: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: 'S256';
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export type ConsumeOAuthStateResult =
  | { ok: true; entry: IssuedOAuthState }
  | { ok: false; code: 'OAUTH_STATE_INVALID' | 'OAUTH_STATE_EXPIRED' | 'OAUTH_STATE_REPLAY' | 'OAUTH_REDIRECT_MISMATCH'; error: string };

export class OAuthStateStore {
  private readonly ttlMs: number;
  private readonly maxPending: number;
  private readonly pending = new Map<string, IssuedOAuthState>();
  private readonly consumedHashes = new Set<string>();

  constructor(opts: { ttlMs?: number; maxPending?: number } = {}) {
    this.ttlMs =
      typeof opts.ttlMs === 'number' && Number.isFinite(opts.ttlMs) && opts.ttlMs > 0
        ? Math.min(Math.floor(opts.ttlMs), 30 * 60 * 1000)
        : DEFAULT_OAUTH_STATE_TTL_MS;
    this.maxPending =
      typeof opts.maxPending === 'number' && Number.isInteger(opts.maxPending) && opts.maxPending > 0
        ? Math.min(opts.maxPending, 256)
        : 64;
  }

  private hashState(state: string): string {
    return createHash('sha256').update(state, 'utf8').digest('hex');
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, entry] of this.pending.entries()) {
      if (nowMs >= entry.expiresAtMs) {
        this.pending.delete(key);
      }
    }
  }

  issue(params: { redirectUri: string; scopes: readonly string[]; nowMs?: number }): IssuedOAuthState {
    const nowMs = params.nowMs ?? Date.now();
    this.pruneExpired(nowMs);

    if (this.pending.size >= this.maxPending) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey) this.pending.delete(oldestKey);
    }

    const state = randomBytes(32).toString('base64url');
    const pkce = generatePkcePair();
    const entry: IssuedOAuthState = {
      state,
      codeVerifier: pkce.codeVerifier,
      codeChallenge: pkce.codeChallenge,
      codeChallengeMethod: 'S256',
      redirectUri: params.redirectUri,
      scopes: [...params.scopes],
      createdAtMs: nowMs,
      expiresAtMs: nowMs + this.ttlMs,
    };
    this.pending.set(state, entry);
    return entry;
  }

  consume(
    receivedState: string,
    opts: { expectedRedirectUri?: string; nowMs?: number } = {},
  ): ConsumeOAuthStateResult {
    const nowMs = opts.nowMs ?? Date.now();
    const trimmed = String(receivedState ?? '').trim();
    if (!trimmed || trimmed.length < 16) {
      return { ok: false, code: 'OAUTH_STATE_INVALID', error: 'OAuth callback state is missing or malformed.' };
    }

    const receivedHash = this.hashState(trimmed);
    if (this.consumedHashes.has(receivedHash)) {
      return {
        ok: false,
        code: 'OAUTH_STATE_REPLAY',
        error: 'OAuth callback state has already been consumed (replay rejected).',
      };
    }

    // Constant-time search over active pending entries
    let matchedKey: string | null = null;
    let matchedEntry: IssuedOAuthState | null = null;
    const receivedBuf = Buffer.from(trimmed, 'utf8');
    for (const [key, entry] of this.pending.entries()) {
      const keyBuf = Buffer.from(key, 'utf8');
      if (keyBuf.length === receivedBuf.length && timingSafeEqual(keyBuf, receivedBuf)) {
        matchedKey = key;
        matchedEntry = entry;
      }
    }

    if (!matchedKey || !matchedEntry) {
      return { ok: false, code: 'OAUTH_STATE_INVALID', error: 'OAuth callback state does not match any active request.' };
    }

    // Single-use: remove immediately and record consumed hash
    this.pending.delete(matchedKey);
    if (this.consumedHashes.size >= 512) {
      const first = this.consumedHashes.values().next().value;
      if (first) this.consumedHashes.delete(first);
    }
    this.consumedHashes.add(receivedHash);

    if (nowMs >= matchedEntry.expiresAtMs) {
      return { ok: false, code: 'OAUTH_STATE_EXPIRED', error: 'OAuth authorization state has expired.' };
    }

    if (opts.expectedRedirectUri && matchedEntry.redirectUri !== opts.expectedRedirectUri) {
      return {
        ok: false,
        code: 'OAUTH_REDIRECT_MISMATCH',
        error: 'OAuth callback redirect URI does not match the authorization request.',
      };
    }

    return { ok: true, entry: matchedEntry };
  }

  pendingCount(): number {
    return this.pending.size;
  }
}

/* ============================================================================
 * 5. SINGLE-FLIGHT CONCURRENT TOKEN REFRESH COORDINATOR
 * ========================================================================== */

/**
 * Deduplicates concurrent OAuth token refresh attempts onto one single in-flight
 * refresh promise so simultaneous API calls never race or invalidate rotated refresh tokens.
 */
export class SingleFlightTokenRefresher<T = GmailOAuthTokenSet> {
  private inFlight: Promise<T> | null = null;
  private generation = 0;

  async refresh(refreshFn: () => Promise<T>): Promise<T> {
    if (this.inFlight) {
      return this.inFlight;
    }

    const runGen = this.generation;
    let promise!: Promise<T>;
    promise = (async () => {
      try {
        const tokens = await refreshFn();
        if (this.generation !== runGen) {
          throw new GmailProviderError({
            code: 'AUTH_ERROR',
            providerName: 'gmail-oauth',
            message: 'OAuth session was disconnected or revoked while refresh was in flight.',
          });
        }
        return tokens;
      } finally {
        if (this.inFlight === promise) {
          this.inFlight = null;
        }
      }
    })();

    this.inFlight = promise;
    return promise;
  }

  /** Invalidates any in-flight refresh (called on disconnect / token revocation). */
  invalidate(): void {
    this.generation++;
    this.inFlight = null;
  }

  isRefreshing(): boolean {
    return this.inFlight !== null;
  }
}

/* ============================================================================
 * 6. SAFE DISCONNECT & TOKEN REVOCATION COORDINATOR
 * ========================================================================== */

export type RemoteTokenRevoker = (token: string) => Promise<void>;

/**
 * Safely disconnects a Gmail OAuth session: attempts optional remote token revocation
 * (preferring refreshToken, falling back to accessToken) and ALWAYS clears local token
 * storage inside `finally` even if remote revocation throws. Never exposes tokens in output.
 */
export async function revokeAndClearTokens(params: {
  tokenStore: GmailTokenStore;
  refresher?: SingleFlightTokenRefresher<unknown>;
  revokeRemoteFn?: RemoteTokenRevoker;
  revokeRemote?: boolean;
}): Promise<GmailDisconnectResult> {
  params.refresher?.invalidate();

  let remoteRevocationAttempted = false;
  let remoteRevocationSucceeded = false;
  let warning: string | undefined;
  let existing: GmailOAuthTokenSet | null = null;

  try {
    existing = await params.tokenStore.load();
  } catch (err) {
    warning = `Could not load stored tokens before disconnect: ${redactSensitiveText(
      err instanceof Error ? err.message : String(err),
      160,
    )}`;
  }

  try {
    const tokenToRevoke = existing?.refreshToken || existing?.accessToken;
    if (params.revokeRemote !== false && tokenToRevoke && params.revokeRemoteFn) {
      remoteRevocationAttempted = true;
      try {
        await params.revokeRemoteFn(tokenToRevoke);
        remoteRevocationSucceeded = true;
      } catch (err) {
        warning = `Remote token revocation failed (local tokens will still be cleared): ${redactSensitiveText(
          err instanceof Error ? err.message : String(err),
          160,
        )}`;
      }
    }
  } finally {
    await params.tokenStore.clear();
  }

  return {
    disconnected: true,
    localTokensCleared: true,
    remoteRevocationAttempted,
    remoteRevocationSucceeded,
    ...(warning ? { warning } : {}),
  };
}

/* ============================================================================
 * 7. CONFIG SCHEMA & UNCONFIGURED OFFLINE PLACEHOLDER ADAPTER
 * ========================================================================== */

const BaseOAuthConfigSchema = z
  .object({
    clientId: z.string().trim().min(1),
    redirectUri: z.string().trim().min(1),
    scopes: z.array(z.string().trim().min(1)).min(1),
    tokenStoragePath: z.string().trim().min(1).optional(),
  })
  .strict();

/**
 * Validates future OAuth configuration while enforcing exact loopback redirect URIs
 * and least-privilege scope tiers. Never requires a real secret during offline phases.
 */
export function validateGmailOAuthConfig(
  raw: unknown,
  opts: GmailOAuthValidationOptions = {},
): { ok: true; config: GmailOAuthConfig; tier: GmailScopeTier; readOnlyOnly: boolean } | { ok: false; error: string } {
  const parsed = BaseOAuthConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '),
    };
  }

  const redirectCheck = validateOAuthRedirectUri(parsed.data.redirectUri, {
    expectedPort: opts.expectedPort,
    expectedPath: opts.expectedPath,
  });
  if (!redirectCheck.ok) {
    return { ok: false, error: `redirectUri: ${redirectCheck.error}` };
  }

  const scopeCheck = validateGmailScopes(parsed.data.scopes, {
    tier: opts.tier,
    allowFutureDraftScope: opts.allowFutureDraftScope,
  });
  if (!scopeCheck.ok) {
    return { ok: false, error: `scopes: ${scopeCheck.error}` };
  }

  return {
    ok: true,
    config: {
      clientId: parsed.data.clientId,
      redirectUri: redirectCheck.normalizedUrl,
      scopes: scopeCheck.scopes as GmailOAuthScope[],
      ...(parsed.data.tokenStoragePath ? { tokenStoragePath: parsed.data.tokenStoragePath } : {}),
    },
    tier: scopeCheck.tier,
    readOnlyOnly: scopeCheck.readOnlyOnly,
  };
}

/**
 * Explicit placeholder adapter for offline development phases.
 * Clearly reports `state: 'unconfigured'` and fails closed with `UNCONFIGURED`
 * if any live authentication method is invoked.
 */
export class UnconfiguredGmailOAuthAdapter implements GmailOAuthAuthorizer {
  readonly mode = 'unconfigured' as const;
  private readonly scopes: readonly GmailOAuthScope[];

  constructor(scopes: readonly GmailOAuthScope[] = [GMAIL_READONLY_SCOPE]) {
    this.scopes = [...scopes];
  }

  async getAuthStatus(): Promise<GmailAuthStatus> {
    return {
      state: 'unconfigured',
      configured: false,
      readOnlyOnly: true,
      scopes: [...this.scopes],
      message: 'Live Gmail OAuth is unconfigured (offline simulation mode; no Google account connected).',
    };
  }

  async initiateAuthorization(): Promise<GmailAuthorizationInit> {
    throw new GmailProviderError({
      code: 'UNCONFIGURED',
      providerName: 'gmail-oauth',
      message: 'Live Gmail OAuth authorization is disabled in offline simulation mode.',
    });
  }

  async handleCallback(_input: GmailOAuthCallbackInput): Promise<GmailAuthStatus> {
    throw new GmailProviderError({
      code: 'UNCONFIGURED',
      providerName: 'gmail-oauth',
      message: 'Live Gmail OAuth callback handling is disabled in offline simulation mode.',
    });
  }

  async getValidAccessToken(): Promise<string> {
    throw new GmailProviderError({
      code: 'UNCONFIGURED',
      providerName: 'gmail-oauth',
      message: 'No live Gmail access token is available in offline simulation mode.',
    });
  }

  async refreshAccessToken(): Promise<GmailAuthStatus> {
    throw new GmailProviderError({
      code: 'UNCONFIGURED',
      providerName: 'gmail-oauth',
      message: 'Live Gmail token refresh is disabled in offline simulation mode.',
    });
  }

  async disconnect(): Promise<GmailDisconnectResult> {
    return {
      disconnected: true,
      localTokensCleared: true,
      remoteRevocationAttempted: false,
      remoteRevocationSucceeded: false,
      warning: 'No live Gmail OAuth session was configured.',
    };
  }
}
