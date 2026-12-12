/**
 * Live Google OAuth 2.0 Authorization Code + PKCE (S256) authorizer for strictly READ-ONLY Gmail.
 *
 * Security invariants:
 *  - Requests ONLY `https://www.googleapis.com/auth/gmail.readonly`.
 *  - Verifies returned scopes after token exchange and IMMEDIATELY revokes & rejects
 *    if any forbidden scope (`gmail.send`, `gmail.modify`, `mail.google.com`, `gmail.compose`)
 *    was granted or `gmail.readonly` is missing.
 *  - Uses `OAuthStateStore` (expiring, single-use state + replay detection + PKCE S256).
 *  - Uses `SingleFlightTokenRefresher` to eliminate concurrent refresh-token races.
 *  - Persists tokens exclusively via `GmailTokenStore` (encrypted local storage).
 *  - Never logs or returns raw access tokens, refresh tokens, or client secrets.
 */
import { createHash } from 'node:crypto';
import { maskEmailAddress, redactSensitiveText } from '../persistence/redact';
import type { LoadedGoogleOAuthCredentials } from './credentials-loader';
import { GmailProviderError } from './errors';
import {
  GMAIL_READONLY_SCOPE,
  OAuthStateStore,
  revokeAndClearTokens,
  SingleFlightTokenRefresher,
  validateGmailScopes,
  validateOAuthRedirectUri,
  type GmailAuthStatus,
  type GmailAuthorizationInit,
  type GmailDisconnectResult,
  type GmailOAuthAuthorizer,
  type GmailOAuthCallbackInput,
  type GmailOAuthScope,
  type GmailOAuthTokenSet,
  type GmailTokenStore,
} from './oauth';

const ACCESS_TOKEN_REFRESH_BUFFER_MS = 60_000; // refresh 60s before expiry
const GMAIL_PROFILE_ENDPOINT = 'https://gmail.googleapis.com/gmail/v1/users/me/profile';

export function deriveGmailAccountKey(accountEmail?: string | null): string | null {
  const clean = accountEmail?.trim().toLowerCase();
  if (!clean) return null;
  const hash = createHash('sha256').update(clean, 'utf8').digest('hex').slice(0, 16);
  return `gmail:${hash}`;
}

export interface GoogleGmailOAuthAuthorizerOptions {
  credentials: LoadedGoogleOAuthCredentials;
  tokenStore: GmailTokenStore;
  stateStore?: OAuthStateStore;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
  nowMs?: () => number;
}

interface GoogleTokenResponseBody {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

export class GoogleGmailOAuthAuthorizer implements GmailOAuthAuthorizer {
  readonly mode = 'live' as const;
  readonly credentials: LoadedGoogleOAuthCredentials;

  private readonly tokenStore: GmailTokenStore;
  private readonly stateStore: OAuthStateStore;
  private readonly refresher = new SingleFlightTokenRefresher<GmailOAuthTokenSet>();
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly nowMs: () => number;
  private readonly scopes: readonly GmailOAuthScope[] = [GMAIL_READONLY_SCOPE];

  private lastAuthErrorState: 'revoked' | 'expired' | 'error' | null = null;
  private lastAuthErrorMessage: string | null = null;

  constructor(opts: GoogleGmailOAuthAuthorizerOptions) {
    const redirectCheck = validateOAuthRedirectUri(opts.credentials.redirectUri);
    if (!redirectCheck.ok) {
      throw new GmailProviderError({
        code: 'UNCONFIGURED',
        providerName: 'gmail-oauth',
        message: `Invalid Gmail OAuth redirect URI: ${redirectCheck.error}`,
      });
    }
    const scopeCheck = validateGmailScopes(this.scopes, { tier: 'readonly' });
    if (!scopeCheck.ok) {
      throw new GmailProviderError({
        code: 'PERMISSION_DENIED',
        providerName: 'gmail-oauth',
        message: scopeCheck.error,
      });
    }

    this.credentials = opts.credentials;
    this.tokenStore = opts.tokenStore;
    this.stateStore = opts.stateStore ?? new OAuthStateStore();
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.requestTimeoutMs = Math.min(Math.max(opts.requestTimeoutMs ?? 15_000, 1_000), 30_000);
    this.nowMs = opts.nowMs ?? (() => Date.now());
  }

  private scrubSecret(raw: string): string {
    let out = raw;
    if (this.credentials.clientSecret) {
      out = out.split(this.credentials.clientSecret).join('[REDACTED_CLIENT_SECRET]');
    }
    return redactSensitiveText(out, 220);
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    timer.unref();
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (controller.signal.aborted) {
        throw new GmailProviderError({
          code: 'TIMEOUT',
          providerName: 'gmail-oauth',
          message: `Google OAuth request timed out after ${this.requestTimeoutMs}ms.`,
        });
      }
      throw new GmailProviderError({
        code: 'SERVICE_UNAVAILABLE',
        providerName: 'gmail-oauth',
        message: `Google OAuth network error: ${this.scrubSecret(err instanceof Error ? err.message : String(err))}`,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async revokeTokenRemote(token: string): Promise<void> {
    const body = new URLSearchParams({ token });
    const res = await this.fetchWithTimeout(this.credentials.revokeUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`Google token revocation returned HTTP ${res.status}.`);
    }
  }

  private async fetchAccountEmail(accessToken: string): Promise<string | undefined> {
    try {
      const res = await this.fetchWithTimeout(GMAIL_PROFILE_ENDPOINT, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
      });
      if (!res.ok) return undefined;
      const data = (await res.json()) as { emailAddress?: unknown };
      return typeof data.emailAddress === 'string' && data.emailAddress.trim()
        ? data.emailAddress.trim().toLowerCase()
        : undefined;
    } catch {
      return undefined;
    }
  }

  private isTokenExpired(tokens: GmailOAuthTokenSet): boolean {
    const expMs = Date.parse(tokens.expiresAtIso);
    if (!Number.isFinite(expMs)) return true;
    return this.nowMs() >= expMs - ACCESS_TOKEN_REFRESH_BUFFER_MS;
  }

  async getAuthStatus(): Promise<GmailAuthStatus> {
    const baseMeta = {
      configured: true,
      readOnlyOnly: true,
      scopes: [...this.scopes],
      clientType: this.credentials.clientType,
      redirectUri: this.credentials.redirectUri,
      redirectUriCompatible: this.credentials.redirectUriCompatible,
      compatibilityWarning: this.credentials.redirectUriCompatible
        ? null
        : this.credentials.compatibilityMessage,
    };

    let tokens: GmailOAuthTokenSet | null;
    try {
      tokens = await this.tokenStore.load();
    } catch (err) {
      return {
        ...baseMeta,
        state: 'error',
        accountEmailMasked: null,
        accountKey: null,
        message: this.scrubSecret(err instanceof Error ? err.message : 'Could not decrypt saved Gmail session.'),
      };
    }

    if (!tokens) {
      if (this.lastAuthErrorState === 'revoked') {
        return {
          ...baseMeta,
          state: 'revoked',
          accountEmailMasked: null,
          accountKey: null,
          message:
            this.lastAuthErrorMessage ||
            'Your Google authorization was revoked or expired. Connect Gmail again to resume read-only access.',
        };
      }
      return {
        ...baseMeta,
        state: 'unauthenticated',
        accountEmailMasked: null,
        accountKey: null,
        message: this.credentials.redirectUriCompatible
          ? 'Gmail is not connected yet. Click Connect Gmail to grant read-only access.'
          : this.credentials.compatibilityMessage,
      };
    }

    const accountEmailMasked = tokens.accountEmail ? maskEmailAddress(tokens.accountEmail) : null;
    const accountKey = deriveGmailAccountKey(tokens.accountEmail);

    if (this.isTokenExpired(tokens) && !tokens.refreshToken) {
      return {
        ...baseMeta,
        state: 'expired',
        accountEmailMasked,
        accountKey,
        message: 'Your Gmail session has expired and has no refresh token. Click Connect Gmail to sign in again.',
      };
    }

    if (this.lastAuthErrorState === 'error' && this.isTokenExpired(tokens)) {
      return {
        ...baseMeta,
        state: 'expired',
        accountEmailMasked,
        accountKey,
        message: this.lastAuthErrorMessage || 'Your Gmail session needs to be refreshed or reconnected.',
      };
    }

    return {
      ...baseMeta,
      state: 'authenticated',
      accountEmailMasked,
      accountKey,
      message: accountEmailMasked
        ? `Connected to ${accountEmailMasked} (read-only). Hazel can read messages but cannot send or modify Gmail.`
        : 'Connected to Gmail (read-only). Hazel can read messages but cannot send or modify Gmail.',
    };
  }

  async initiateAuthorization(): Promise<GmailAuthorizationInit> {
    if (!this.credentials.redirectUriCompatible) {
      throw new GmailProviderError({
        code: 'UNCONFIGURED',
        providerName: 'gmail-oauth',
        message: this.credentials.compatibilityMessage,
      });
    }

    const issued = this.stateStore.issue({
      redirectUri: this.credentials.redirectUri,
      scopes: this.scopes,
      nowMs: this.nowMs(),
    });

    const authUrl = new URL(this.credentials.authUri);
    authUrl.searchParams.set('client_id', this.credentials.clientId);
    authUrl.searchParams.set('redirect_uri', this.credentials.redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', this.scopes.join(' '));
    authUrl.searchParams.set('state', issued.state);
    authUrl.searchParams.set('code_challenge', issued.codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('access_type', 'offline');
    authUrl.searchParams.set('prompt', 'consent');

    this.lastAuthErrorState = null;
    this.lastAuthErrorMessage = null;

    return {
      authorizationUrl: authUrl.toString(),
      state: issued.state,
      codeChallenge: issued.codeChallenge,
      codeChallengeMethod: 'S256',
      expiresAtIso: new Date(issued.expiresAtMs).toISOString(),
      scopes: [...this.scopes],
    };
  }

  async handleCallback(input: GmailOAuthCallbackInput): Promise<GmailAuthStatus> {
    const code = String(input.code ?? '').trim();
    if (!code) {
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: 'gmail-oauth',
        message: 'Google OAuth callback did not include an authorization code.',
      });
    }

    const stateCheck = this.stateStore.consume(input.state, {
      expectedRedirectUri: input.redirectUri ?? this.credentials.redirectUri,
      nowMs: this.nowMs(),
    });
    if (!stateCheck.ok) {
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: 'gmail-oauth',
        message: stateCheck.error,
      });
    }

    const form = new URLSearchParams({
      code,
      client_id: this.credentials.clientId,
      redirect_uri: stateCheck.entry.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: stateCheck.entry.codeVerifier,
    });
    if (this.credentials.clientSecret) {
      form.set('client_secret', this.credentials.clientSecret);
    }

    const res = await this.fetchWithTimeout(this.credentials.tokenUri, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    });

    const rawText = await res.text();
    let payload: GoogleTokenResponseBody = {};
    try {
      payload = JSON.parse(rawText) as GoogleTokenResponseBody;
    } catch {
      /* handled below */
    }

    if (!res.ok || !payload.access_token) {
      const detail = payload.error_description || payload.error || `HTTP ${res.status}`;
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: 'gmail-oauth',
        statusCode: res.status,
        message: `Google token exchange failed: ${this.scrubSecret(detail)}`,
      });
    }

    // Strict post-exchange scope verification: reject & revoke if any broader/forbidden scope was granted
    const grantedScopes = (payload.scope ?? '')
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const scopeCheck = validateGmailScopes(grantedScopes, { tier: 'readonly' });
    if (!scopeCheck.ok || !grantedScopes.includes(GMAIL_READONLY_SCOPE)) {
      try {
        await this.revokeTokenRemote(payload.refresh_token || payload.access_token);
      } catch {
        /* best effort revocation of overly broad token */
      }
      throw new GmailProviderError({
        code: 'PERMISSION_DENIED',
        providerName: 'gmail-oauth',
        message: scopeCheck.ok
          ? 'Google did not grant the required gmail.readonly permission. Connection was cancelled.'
          : `Refused overly broad Google permissions: ${scopeCheck.error}`,
      });
    }

    const expiresInSec =
      typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) && payload.expires_in > 0
        ? payload.expires_in
        : 3600;
    const expiresAtIso = new Date(this.nowMs() + expiresInSec * 1_000).toISOString();
    const accountEmail = await this.fetchAccountEmail(payload.access_token);

    const tokenSet: GmailOAuthTokenSet = {
      accessToken: payload.access_token,
      ...(payload.refresh_token ? { refreshToken: payload.refresh_token } : {}),
      tokenType: 'Bearer',
      scope: grantedScopes.join(' '),
      expiresAtIso,
      ...(accountEmail ? { accountEmail } : {}),
    };

    await this.tokenStore.save(tokenSet);
    this.lastAuthErrorState = null;
    this.lastAuthErrorMessage = null;
    return this.getAuthStatus();
  }

  async getValidAccessToken(): Promise<string> {
    const existing = await this.tokenStore.load();
    if (!existing) {
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: 'gmail-oauth',
        message: 'Gmail is not connected. Connect your Google account in Settings first.',
      });
    }

    if (!this.isTokenExpired(existing)) {
      return existing.accessToken;
    }

    const refreshed = await this.refreshTokensSingleFlight(existing);
    return refreshed.accessToken;
  }

  async refreshAccessToken(): Promise<GmailAuthStatus> {
    const existing = await this.tokenStore.load();
    if (!existing) {
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: 'gmail-oauth',
        message: 'No Gmail session found to refresh. Connect your Google account first.',
      });
    }
    await this.refreshTokensSingleFlight(existing);
    return this.getAuthStatus();
  }

  private async refreshTokensSingleFlight(current: GmailOAuthTokenSet): Promise<GmailOAuthTokenSet> {
    return this.refresher.refresh(async () => {
      if (!current.refreshToken) {
        this.lastAuthErrorState = 'expired';
        this.lastAuthErrorMessage = 'Your Gmail session expired without a refresh token. Please reconnect Gmail.';
        throw new GmailProviderError({
          code: 'AUTH_ERROR',
          providerName: 'gmail-oauth',
          message: this.lastAuthErrorMessage,
        });
      }

      const form = new URLSearchParams({
        client_id: this.credentials.clientId,
        refresh_token: current.refreshToken,
        grant_type: 'refresh_token',
      });
      if (this.credentials.clientSecret) {
        form.set('client_secret', this.credentials.clientSecret);
      }

      const res = await this.fetchWithTimeout(this.credentials.tokenUri, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
      });

      const rawText = await res.text();
      let payload: GoogleTokenResponseBody = {};
      try {
        payload = JSON.parse(rawText) as GoogleTokenResponseBody;
      } catch {
        /* handled below */
      }

      if (!res.ok || !payload.access_token) {
        const isRevoked =
          payload.error === 'invalid_grant' ||
          res.status === 400 ||
          res.status === 401;
        if (isRevoked) {
          await this.tokenStore.clear();
          this.lastAuthErrorState = 'revoked';
          this.lastAuthErrorMessage =
            'Your Gmail authorization expired or was revoked in Google Account settings. Click Connect Gmail to reconnect.';
          throw new GmailProviderError({
            code: 'AUTH_ERROR',
            providerName: 'gmail-oauth',
            statusCode: res.status,
            message: this.lastAuthErrorMessage,
          });
        }

        this.lastAuthErrorState = 'error';
        this.lastAuthErrorMessage = `Temporary error refreshing Gmail session (HTTP ${res.status}).`;
        throw new GmailProviderError({
          code: 'SERVICE_UNAVAILABLE',
          providerName: 'gmail-oauth',
          statusCode: res.status,
          message: this.lastAuthErrorMessage,
        });
      }

      // Re-verify scopes if Google returned them on refresh
      const returnedScopes = (payload.scope ?? current.scope)
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const scopeCheck = validateGmailScopes(returnedScopes, { tier: 'readonly' });
      if (!scopeCheck.ok || !returnedScopes.includes(GMAIL_READONLY_SCOPE)) {
        await this.tokenStore.clear();
        this.lastAuthErrorState = 'revoked';
        this.lastAuthErrorMessage = 'Refreshed Google token did not match required read-only Gmail scope.';
        throw new GmailProviderError({
          code: 'PERMISSION_DENIED',
          providerName: 'gmail-oauth',
          message: this.lastAuthErrorMessage,
        });
      }

      const expiresInSec =
        typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) && payload.expires_in > 0
          ? payload.expires_in
          : 3600;

      const updated: GmailOAuthTokenSet = {
        accessToken: payload.access_token,
        refreshToken: payload.refresh_token || current.refreshToken,
        tokenType: 'Bearer',
        scope: returnedScopes.join(' '),
        expiresAtIso: new Date(this.nowMs() + expiresInSec * 1_000).toISOString(),
        ...(current.accountEmail ? { accountEmail: current.accountEmail } : {}),
      };

      await this.tokenStore.save(updated);
      this.lastAuthErrorState = null;
      this.lastAuthErrorMessage = null;
      return updated;
    });
  }

  async disconnect(opts: { revokeRemote?: boolean } = {}): Promise<GmailDisconnectResult> {
    this.lastAuthErrorState = null;
    this.lastAuthErrorMessage = null;
    return revokeAndClearTokens({
      tokenStore: this.tokenStore,
      refresher: this.refresher,
      revokeRemoteFn: (token) => this.revokeTokenRemote(token),
      revokeRemote: opts.revokeRemote !== false,
    });
  }
}
