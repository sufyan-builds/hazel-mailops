/**
 * Provider factory wiring mock vs strictly read-only live Google Gmail integration.
 *
 * Design principles:
 *  - `MAILOPS_GMAIL_PROVIDER=mock` (default) uses `MockGmailProvider` + `StubGmailOAuthAuthorizer`.
 *  - `MAILOPS_GMAIL_PROVIDER=gmail` loads local OAuth credentials cleanly and wires
 *    `EncryptedFileGmailTokenStore` (Windows DPAPI or explicit 256-bit key — NEVER plaintext)
 *    + `GoogleGmailOAuthAuthorizer` + `LiveGmailMailboxProvider`.
 *  - Missing/incompatible credentials or unavailable encryption fail CLOSED without crashing
 *    the dashboard, surfacing an honest `unconfigured` status with actionable guidance.
 */
import * as path from 'node:path';
import type { EnvRecord, RuntimeSafetyConfig } from '../config/runtime-config';
import {
  deriveDashboardCallbackUri,
  loadGoogleOAuthCredentials,
} from './credentials-loader';
import { GmailProviderError } from './errors';
import { GoogleGmailOAuthAuthorizer } from './google-oauth';
import { LiveGmailMailboxProvider } from './live-provider';
import { MockGmailProvider } from './mock-provider';
import {
  GMAIL_READONLY_SCOPE,
  UnconfiguredGmailOAuthAdapter,
  type GmailAuthStatus,
  type GmailAuthorizationInit,
  type GmailDisconnectResult,
  type GmailOAuthAuthorizer,
  type GmailOAuthCallbackInput,
  type GmailTokenStore,
} from './oauth';
import {
  createDefaultTokenKeyProtector,
  DEFAULT_ENCRYPTED_TOKEN_PATH,
  EncryptedFileGmailTokenStore,
  type TokenKeyProtector,
} from './token-store';
import type { GmailMailboxProvider } from './types';

export interface GmailRuntimeBundle {
  readonly mode: 'mock' | 'live';
  readonly provider: GmailMailboxProvider;
  readonly oauth: GmailOAuthAuthorizer;
  readonly redirectUri: string;
  readonly configured: boolean;
  readonly configReason?: string;
}

class UnconfiguredLiveGmailOAuthAuthorizer implements GmailOAuthAuthorizer {
  readonly mode = 'live' as const;
  private readonly reason: string;
  private readonly redirectUri: string;

  constructor(reason: string, redirectUri: string) {
    this.reason = reason;
    this.redirectUri = redirectUri;
  }

  async getAuthStatus(): Promise<GmailAuthStatus> {
    return {
      configured: false,
      state: 'unconfigured',
      readOnlyOnly: true,
      scopes: [GMAIL_READONLY_SCOPE],
      message: this.reason,
      redirectUri: this.redirectUri,
      redirectUriCompatible: false,
      compatibilityWarning: this.reason,
    };
  }

  async initiateAuthorization(): Promise<GmailAuthorizationInit> {
    throw new GmailProviderError({
      code: 'UNCONFIGURED',
      providerName: 'gmail-oauth',
      message: this.reason,
    });
  }

  async handleCallback(_input: GmailOAuthCallbackInput): Promise<GmailAuthStatus> {
    throw new GmailProviderError({
      code: 'UNCONFIGURED',
      providerName: 'gmail-oauth',
      message: this.reason,
    });
  }

  async getValidAccessToken(): Promise<string> {
    throw new GmailProviderError({
      code: 'UNCONFIGURED',
      providerName: 'gmail-oauth',
      message: this.reason,
    });
  }

  async refreshAccessToken(): Promise<GmailAuthStatus> {
    throw new GmailProviderError({
      code: 'UNCONFIGURED',
      providerName: 'gmail-oauth',
      message: this.reason,
    });
  }

  async disconnect(): Promise<GmailDisconnectResult> {
    return {
      disconnected: true,
      localTokensCleared: true,
      remoteRevocationAttempted: false,
      remoteRevocationSucceeded: false,
      warning: 'Gmail OAuth is not configured.',
    };
  }
}

class UnconfiguredLiveGmailProvider implements GmailMailboxProvider {
  readonly name = 'gmail-api-v1';
  readonly mode = 'live' as const;
  readonly capabilities = {
    readOnly: true as const,
    scopes: [GMAIL_READONLY_SCOPE] as const,
  };
  private readonly reason: string;

  constructor(reason: string) {
    this.reason = reason;
  }

  private fail(): never {
    throw new GmailProviderError({
      code: 'UNCONFIGURED',
      providerName: this.name,
      message: this.reason,
    });
  }

  async getMailboxMetadata(): Promise<unknown> {
    this.fail();
  }

  async listMessages(): Promise<unknown> {
    this.fail();
  }

  async getMessage(): Promise<unknown> {
    this.fail();
  }

  async getThread(): Promise<unknown> {
    this.fail();
  }
}

export interface CreateGmailRuntimeOptions {
  runtimeConfig: Pick<
    RuntimeSafetyConfig,
    'gmailProvider' | 'dashboardPort' | 'gmailCredentialsPath' | 'gmailTokenPath' | 'gmailOAuthRedirectUri'
  >;
  env?: EnvRecord;
  cwd?: string;
  /** Override active localhost callback URI (defaults to runtimeConfig.gmailOAuthRedirectUri or dashboard port). */
  callbackUri?: string;
  /** Optional injected mock provider when `gmailProvider === 'mock'`. */
  mockProvider?: GmailMailboxProvider;
  /** Optional injected token store (used in deterministic tests). */
  tokenStore?: GmailTokenStore;
  /** Optional injected fetch implementation (used in deterministic tests). */
  fetchImpl?: typeof fetch;
}

export function createGmailRuntime(opts: CreateGmailRuntimeOptions): GmailRuntimeBundle {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const callbackUri =
    opts.callbackUri ??
    opts.runtimeConfig.gmailOAuthRedirectUri ??
    deriveDashboardCallbackUri(opts.runtimeConfig.dashboardPort);

  if (opts.runtimeConfig.gmailProvider === 'mock') {
    const provider = opts.mockProvider ?? new MockGmailProvider();
    const oauth = new UnconfiguredGmailOAuthAdapter([GMAIL_READONLY_SCOPE]);
    return {
      mode: 'mock',
      provider,
      oauth,
      redirectUri: callbackUri,
      configured: false,
    };
  }

  // Live Gmail mode (`MAILOPS_GMAIL_PROVIDER=gmail`)
  const loaded = loadGoogleOAuthCredentials({
    env,
    cwd,
    credentialsPath: opts.runtimeConfig.gmailCredentialsPath,
    redirectUri: callbackUri,
  });

  if (!loaded.ok) {
    return {
      mode: 'live',
      provider: new UnconfiguredLiveGmailProvider(loaded.message),
      oauth: new UnconfiguredLiveGmailOAuthAuthorizer(loaded.message, callbackUri),
      redirectUri: callbackUri,
      configured: false,
      configReason: loaded.message,
    };
  }

  let tokenStore = opts.tokenStore;
  if (!tokenStore) {
    let protector: TokenKeyProtector;
    try {
      protector = createDefaultTokenKeyProtector(env);
    } catch (err) {
      const encReason =
        err instanceof Error
          ? err.message
          : 'Encrypted local token storage is unavailable and plaintext storage is disabled.';
      return {
        mode: 'live',
        provider: new UnconfiguredLiveGmailProvider(encReason),
        oauth: new UnconfiguredLiveGmailOAuthAuthorizer(encReason, loaded.credentials.redirectUri),
        redirectUri: loaded.credentials.redirectUri,
        configured: false,
        configReason: encReason,
      };
    }

    const tokenFilePath = path.resolve(
      cwd,
      opts.runtimeConfig.gmailTokenPath || DEFAULT_ENCRYPTED_TOKEN_PATH,
    );
    tokenStore = new EncryptedFileGmailTokenStore({
      filePath: tokenFilePath,
      protector,
    });
  }

  const oauth = new GoogleGmailOAuthAuthorizer({
    credentials: loaded.credentials,
    tokenStore,
    fetchImpl: opts.fetchImpl,
  });

  const provider = new LiveGmailMailboxProvider({
    tokenSupplier: oauth,
    fetchImpl: opts.fetchImpl,
  });

  return {
    mode: 'live',
    provider,
    oauth,
    redirectUri: loaded.credentials.redirectUri,
    configured: true,
    ...(!loaded.credentials.redirectUriCompatible
      ? { configReason: loaded.credentials.compatibilityMessage }
      : {}),
  };
}
