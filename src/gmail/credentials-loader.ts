/**
 * Server-side loader & validator for Google OAuth 2.0 client credentials.
 *
 * Supports official Google Cloud Console JSON formats:
 *  - Desktop app (`{ "installed": { client_id, client_secret?, auth_uri, token_uri, redirect_uris } }`)
 *  - Web application (`{ "web": { client_id, client_secret, auth_uri, token_uri, redirect_uris } }`)
 *  - Explicit server-side environment variables (`GMAIL_OAUTH_CLIENT_ID` + optional `GMAIL_OAUTH_CLIENT_SECRET`)
 *
 * Security invariants:
 *  - Server-side only; NEVER exposes `clientSecret` in status/diagnostic summaries or logs.
 *  - Derives the active callback redirect URI from the actual bound localhost dashboard server
 *    and verifies compatibility against the downloaded credential's `redirect_uris`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import type { EnvRecord } from '../config/runtime-config';
import {
  DEFAULT_OAUTH_CALLBACK_PATH,
  validateOAuthRedirectUri,
  type GoogleOAuthClientType,
} from './oauth';

export const DEFAULT_GOOGLE_AUTH_URI = 'https://accounts.google.com/o/oauth2/v2/auth';
export const DEFAULT_GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';
export const DEFAULT_GOOGLE_REVOKE_URI = 'https://oauth2.googleapis.com/revoke';

export interface LoadedGoogleOAuthCredentials {
  readonly clientType: GoogleOAuthClientType;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly authUri: string;
  readonly tokenUri: string;
  readonly revokeUri: string;
  /** Exact loopback callback URI used by Hazel MailOps. */
  readonly redirectUri: string;
  /** Redirect URIs declared inside the Google Cloud Console JSON (empty for env-only config). */
  readonly declaredRedirectUris: readonly string[];
  /** Whether `redirectUri` is compatible with Google's OAuth rules for this `clientType`. */
  readonly redirectUriCompatible: boolean;
  /** Actionable non-secret guidance if Google Cloud Console configuration needs a fix. */
  readonly compatibilityMessage: string;
  /** Safe display label for where credentials were loaded from (never prints raw secrets). */
  readonly sourceLabel: string;
}

export type LoadGoogleCredentialsResult =
  | { ok: true; credentials: LoadedGoogleOAuthCredentials }
  | { ok: false; reason: 'not_found' | 'invalid'; message: string; sourceLabel?: string };

const GoogleClientBlockSchema = z.object({
  client_id: z.string().trim().min(5),
  client_secret: z.string().trim().min(1).optional(),
  auth_uri: z.string().trim().url().optional(),
  token_uri: z.string().trim().url().optional(),
  redirect_uris: z.array(z.string().trim().min(1)).optional(),
});

const GoogleCredentialsFileSchema = z
  .object({
    installed: GoogleClientBlockSchema.optional(),
    web: GoogleClientBlockSchema.optional(),
  })
  .refine((doc) => Boolean(doc.installed || doc.web), {
    message: 'Google OAuth credentials JSON must contain an "installed" (Desktop) or "web" (Web application) object.',
  });

function isLoopbackBaseUri(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    return parsed.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1');
  } catch {
    return false;
  }
}

/**
 * Checks whether the active localhost callback URL is valid for the credential's `clientType`:
 *  - `installed` (Desktop): Google OAuth 2.0 loopback flow permits any local port on
 *    `http://127.0.0.1:<port>/oauth2callback` or `http://localhost:<port>/oauth2callback`
 *    when a loopback redirect URI (`http://localhost` or `http://127.0.0.1`) is registered.
 *  - `web` (Web application): Google requires an EXACT string match in `web.redirect_uris`.
 */
export function checkRedirectUriCompatibility(
  clientType: GoogleOAuthClientType,
  activeRedirectUri: string,
  declaredRedirectUris: readonly string[],
): { compatible: boolean; message: string } {
  if (clientType === 'installed') {
    const hasLoopback =
      declaredRedirectUris.length === 0 || declaredRedirectUris.some((uri) => isLoopbackBaseUri(uri));
    if (!hasLoopback) {
      return {
        compatible: false,
        message:
          'Desktop OAuth credential does not declare a loopback redirect URI (http://localhost or http://127.0.0.1). Recreate as a Desktop app credential in Google Cloud Console.',
      };
    }
    return {
      compatible: true,
      message: `Desktop OAuth credential is compatible with localhost callback ${activeRedirectUri}.`,
    };
  }

  if (clientType === 'web') {
    const exactMatch = declaredRedirectUris.some((uri) => uri.trim() === activeRedirectUri);
    if (!exactMatch) {
      return {
        compatible: false,
        message:
          `Web application OAuth credential requires exact redirect URI "${activeRedirectUri}" in Google Cloud Console ` +
          '(APIs & Services -> Credentials -> OAuth 2.0 Client -> Authorized redirect URIs), then re-download credentials.json.',
      };
    }
    return {
      compatible: true,
      message: `Web application OAuth credential matches exact authorized redirect URI ${activeRedirectUri}.`,
    };
  }

  return {
    compatible: true,
    message: `Environment OAuth client ID configured for callback ${activeRedirectUri}. Ensure this exact URI is authorized in Google Cloud Console if using a Web client.`,
  };
}

export function deriveDashboardCallbackUri(port: number, host: '127.0.0.1' | 'localhost' = '127.0.0.1'): string {
  return `http://${host}:${port}${DEFAULT_OAUTH_CALLBACK_PATH}`;
}

export interface LoadGoogleCredentialsOptions {
  /** Explicit path to credentials JSON (overrides `GMAIL_CREDENTIALS_PATH`). */
  credentialsPath?: string;
  /** Active localhost callback redirect URI derived from the running server. */
  redirectUri: string;
  /** Environment record (defaults to `process.env`). */
  env?: EnvRecord;
  /** Working directory for resolving relative paths. */
  cwd?: string;
}

/**
 * Loads Google OAuth credentials from a local JSON file or server-side env vars.
 * Never throws on missing file; returns structured non-secret diagnostic result.
 */
export function loadGoogleOAuthCredentials(opts: LoadGoogleCredentialsOptions): LoadGoogleCredentialsResult {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();

  const rawRedirect = env.GMAIL_OAUTH_REDIRECT_URI?.trim() || opts.redirectUri;
  const redirectValidation = validateOAuthRedirectUri(rawRedirect, {
    expectedPath: DEFAULT_OAUTH_CALLBACK_PATH,
  });
  if (!redirectValidation.ok) {
    return {
      ok: false,
      reason: 'invalid',
      message: `Invalid Gmail OAuth redirect URI: ${redirectValidation.error}`,
    };
  }
  const activeRedirectUri = redirectValidation.normalizedUrl;

  // 1. Check explicit or default credentials JSON path
  const configuredPath = opts.credentialsPath?.trim() || env.GMAIL_CREDENTIALS_PATH?.trim();
  const candidatePaths = configuredPath
    ? [path.isAbsolute(configuredPath) ? configuredPath : path.resolve(cwd, configuredPath)]
    : [path.resolve(cwd, 'credentials.json')];

  for (const filePath of candidatePaths) {
    if (fs.existsSync(filePath)) {
      const safeLabel = path.basename(filePath);
      let parsedRaw: unknown;
      try {
        parsedRaw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch {
        return {
          ok: false,
          reason: 'invalid',
          sourceLabel: safeLabel,
          message: `Google OAuth credentials file "${safeLabel}" is not valid JSON.`,
        };
      }

      const parsed = GoogleCredentialsFileSchema.safeParse(parsedRaw);
      if (!parsed.success) {
        return {
          ok: false,
          reason: 'invalid',
          sourceLabel: safeLabel,
          message: `Google OAuth credentials file "${safeLabel}" is missing required Google OAuth fields.`,
        };
      }

      const clientType: GoogleOAuthClientType = parsed.data.installed ? 'installed' : 'web';
      const block = (parsed.data.installed ?? parsed.data.web)!;
      const declaredRedirectUris = block.redirect_uris ?? [];
      const compat = checkRedirectUriCompatibility(clientType, activeRedirectUri, declaredRedirectUris);

      return {
        ok: true,
        credentials: {
          clientType,
          clientId: block.client_id,
          ...(block.client_secret ? { clientSecret: block.client_secret } : {}),
          authUri: block.auth_uri || DEFAULT_GOOGLE_AUTH_URI,
          tokenUri: block.token_uri || DEFAULT_GOOGLE_TOKEN_URI,
          revokeUri: DEFAULT_GOOGLE_REVOKE_URI,
          redirectUri: activeRedirectUri,
          declaredRedirectUris,
          redirectUriCompatible: compat.compatible,
          compatibilityMessage: compat.message,
          sourceLabel: safeLabel,
        },
      };
    }
  }

  // 2. Fallback to explicit server-side env vars if set
  const envClientId = env.GMAIL_OAUTH_CLIENT_ID?.trim();
  if (envClientId) {
    const envClientSecret = env.GMAIL_OAUTH_CLIENT_SECRET?.trim() || undefined;
    const compat = checkRedirectUriCompatibility('env', activeRedirectUri, []);
    return {
      ok: true,
      credentials: {
        clientType: 'env',
        clientId: envClientId,
        ...(envClientSecret ? { clientSecret: envClientSecret } : {}),
        authUri: DEFAULT_GOOGLE_AUTH_URI,
        tokenUri: DEFAULT_GOOGLE_TOKEN_URI,
        revokeUri: DEFAULT_GOOGLE_REVOKE_URI,
        redirectUri: activeRedirectUri,
        declaredRedirectUris: [],
        redirectUriCompatible: compat.compatible,
        compatibilityMessage: compat.message,
        sourceLabel: 'environment variables',
      },
    };
  }

  return {
    ok: false,
    reason: 'not_found',
    message:
      'Google OAuth credentials were not found. Save your downloaded Google Cloud OAuth JSON as credentials.json in the project root (gitignored) or set GMAIL_CREDENTIALS_PATH in .env.',
  };
}
