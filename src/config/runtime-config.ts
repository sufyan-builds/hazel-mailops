/**
 * Centralized, strictly validated runtime safety configuration for Hazel MailOps.
 *
 * Security invariants:
 *  - `dryRun` defaults to `true` (fail-safe) and is ENFORCED in runtime code.
 *  - `allowExternalWrites` defaults to `false` (default-deny).
 *  - `allowEmailSending` is permanently hardcoded to `false` and cannot be enabled
 *    through environment variables or options.
 *  - Contradictory configurations (`DRY_RUN=true` + `ALLOW_EXTERNAL_WRITES=true`)
 *    or malformed values fail loudly rather than silently enabling unsafe defaults.
 *  - Every future external write-capable operation must pass through
 *    `assertExternalWriteAllowed(config, operation)`.
 */
import * as path from 'node:path';
import { z } from 'zod';
import { ALLOWED_READONLY_GMAIL_SCOPES, GMAIL_READONLY_SCOPE, type GmailOAuthScope } from '../gmail/oauth';

export const DEFAULT_RUNTIME_DB_PATH = path.join('.data', 'mailops.sqlite');
export const DEFAULT_RUNTIME_DASHBOARD_HOST = '127.0.0.1' as const;
export const DEFAULT_RUNTIME_DASHBOARD_PORT = 4173;
export const DEFAULT_RUNTIME_APPROVAL_TIMEOUT_MS = 120_000;
export const MAX_RUNTIME_APPROVAL_TIMEOUT_MS = 295_000;
export const DEFAULT_GEMINI_MODEL_NAME = 'gemini-3.5-flash-lite';
const SAFE_MODEL_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;

export type RuntimeExternalOperation = 'create_gmail_draft' | 'send_email' | 'modify_mailbox';

export type RuntimeSafetyErrorCode =
  | 'INVALID_RUNTIME_CONFIG'
  | 'EMAIL_SENDING_FORBIDDEN'
  | 'DRY_RUN_ACTIVE'
  | 'EXTERNAL_WRITES_DISABLED'
  | 'MOCK_PROVIDER_ONLY'
  | 'UNSUPPORTED_EXTERNAL_OPERATION';

export class RuntimeSafetyGuardError extends Error {
  readonly code: RuntimeSafetyErrorCode;

  constructor(code: RuntimeSafetyErrorCode, message: string) {
    super(message);
    this.name = 'RuntimeSafetyGuardError';
    this.code = code;
  }
}

export interface RuntimeSafetyConfig {
  /** Master fail-safe barrier. When `true`, ALL external writes are blocked. */
  readonly dryRun: boolean;
  /** Explicit opt-in flag required in addition to `dryRun: false` for any future external draft write. */
  readonly allowExternalWrites: boolean;
  /** Permanently disabled invariant: Hazel MailOps never sends emails automatically or via API. */
  readonly allowEmailSending: false;
  readonly dbPath: string;
  readonly dashboardHost: '127.0.0.1';
  readonly dashboardPort: number;
  readonly approvalTimeoutMs: number;
  readonly aiProvider: 'mock' | 'gemini' | 'off';
  readonly aiTimeoutMs: number;
  readonly aiReviewConfidenceThreshold: number;
  readonly aiHighConfidenceThreshold: number;
  readonly geminiModel: string;
  readonly geminiMaxOutputTokens: number;
  readonly geminiMaxRetries: number;
  readonly geminiMaxConcurrency: number;
  readonly gmailProvider: 'mock' | 'gmail';
  readonly gmailPageSize: number;
  readonly gmailMaxPages: number;
  readonly gmailMaxMessages: number;
  readonly gmailScope: GmailOAuthScope;
  readonly gmailCredentialsPath?: string;
  readonly gmailTokenPath?: string;
  readonly gmailOAuthRedirectUri?: string;
}

const STRICT_BOOL_TRUE = new Set(['true', '1']);
const STRICT_BOOL_FALSE = new Set(['false', '0']);

function parseStrictBoolean(
  raw: string | undefined,
  envName: string,
  defaultValue: boolean,
): boolean {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const normalized = raw.trim().toLowerCase();
  if (STRICT_BOOL_TRUE.has(normalized)) return true;
  if (STRICT_BOOL_FALSE.has(normalized)) return false;
  throw new RuntimeSafetyGuardError(
    'INVALID_RUNTIME_CONFIG',
    `${envName} must be a strict boolean ("true", "false", "1", or "0"); received "${raw.trim()}".`,
  );
}

function parseStrictNumber(
  raw: string | undefined,
  envName: string,
  defaultValue: number,
  opts: { integer?: boolean; min: number; max: number },
): number {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new RuntimeSafetyGuardError(
      'INVALID_RUNTIME_CONFIG',
      `${envName} must be a valid finite number; received "${trimmed}".`,
    );
  }
  if (opts.integer && !Number.isInteger(parsed)) {
    throw new RuntimeSafetyGuardError(
      'INVALID_RUNTIME_CONFIG',
      `${envName} must be an integer; received "${trimmed}".`,
    );
  }
  if (parsed < opts.min || parsed > opts.max) {
    throw new RuntimeSafetyGuardError(
      'INVALID_RUNTIME_CONFIG',
      `${envName} must be between ${opts.min} and ${opts.max}; received ${parsed}.`,
    );
  }
  return parsed;
}

const RuntimeConfigSchema = z
  .object({
    dryRun: z.boolean(),
    allowExternalWrites: z.boolean(),
    allowEmailSending: z.literal(false),
    dbPath: z.string().trim().min(1),
    dashboardHost: z.literal('127.0.0.1'),
    dashboardPort: z.number().int().min(1).max(65535),
    approvalTimeoutMs: z.number().int().min(1_000).max(MAX_RUNTIME_APPROVAL_TIMEOUT_MS),
    aiProvider: z.enum(['mock', 'gemini', 'off']),
    aiTimeoutMs: z.number().int().min(100).max(60_000),
    aiReviewConfidenceThreshold: z.number().min(0).max(1),
    aiHighConfidenceThreshold: z.number().min(0).max(1),
    geminiModel: z.string().trim().regex(SAFE_MODEL_NAME_RE, 'Invalid GEMINI_MODEL identifier.'),
    geminiMaxOutputTokens: z.number().int().min(128).max(4_096),
    geminiMaxRetries: z.number().int().min(0).max(3),
    geminiMaxConcurrency: z.number().int().min(1).max(5),
    gmailProvider: z.enum(['mock', 'gmail']),
    gmailPageSize: z.number().int().min(1).max(100),
    gmailMaxPages: z.number().int().min(1).max(100),
    gmailMaxMessages: z.number().int().min(1).max(500),
    gmailScope: z.enum(ALLOWED_READONLY_GMAIL_SCOPES),
    gmailCredentialsPath: z.string().trim().min(1).optional(),
    gmailTokenPath: z.string().trim().min(1).optional(),
    gmailOAuthRedirectUri: z.string().trim().min(1).optional(),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (cfg.dryRun && cfg.allowExternalWrites) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allowExternalWrites'],
        message: 'Contradictory safety configuration: ALLOW_EXTERNAL_WRITES=true cannot be combined with DRY_RUN=true.',
      });
    }
    if (cfg.aiReviewConfidenceThreshold > cfg.aiHighConfidenceThreshold) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['aiReviewConfidenceThreshold'],
        message: 'AI_REVIEW_CONFIDENCE_THRESHOLD must be <= AI_HIGH_CONFIDENCE_THRESHOLD.',
      });
    }
  });

export type EnvRecord = Readonly<Record<string, string | undefined>>;

/**
 * Parses and strictly validates runtime configuration from environment variables
 * (defaults to `process.env`). Throws `RuntimeSafetyGuardError` on malformed,
 * unsafe, or contradictory values.
 */
export function loadRuntimeConfig(env: EnvRecord = process.env): RuntimeSafetyConfig {
  // Explicitly reject any attempt to turn on email sending via environment variables.
  const forbiddenSend = env.ALLOW_EMAIL_SENDING?.trim().toLowerCase();
  if (forbiddenSend && forbiddenSend !== 'false' && forbiddenSend !== '0') {
    throw new RuntimeSafetyGuardError(
      'EMAIL_SENDING_FORBIDDEN',
      'Email sending is permanently disabled in Hazel MailOps and cannot be enabled via ALLOW_EMAIL_SENDING.',
    );
  }

  const dryRun = parseStrictBoolean(env.DRY_RUN, 'DRY_RUN', true);
  const allowExternalWrites = parseStrictBoolean(env.ALLOW_EXTERNAL_WRITES, 'ALLOW_EXTERNAL_WRITES', false);

  const rawHost = env.MAILOPS_DASHBOARD_HOST?.trim();
  if (rawHost && rawHost !== DEFAULT_RUNTIME_DASHBOARD_HOST) {
    throw new RuntimeSafetyGuardError(
      'INVALID_RUNTIME_CONFIG',
      `MAILOPS_DASHBOARD_HOST must be "${DEFAULT_RUNTIME_DASHBOARD_HOST}" (localhost only); received "${rawHost}".`,
    );
  }

  const rawAiProvider = (env.MAILOPS_AI_PROVIDER?.trim().toLowerCase() || 'mock') as string;
  const normalizedAiProvider =
    rawAiProvider === 'none' || rawAiProvider === 'disabled' ? 'off' : rawAiProvider;

  const rawGmailProvider = (env.MAILOPS_GMAIL_PROVIDER?.trim().toLowerCase() || 'mock') as string;
  const rawGmailScope = env.GMAIL_SCOPE?.trim() || GMAIL_READONLY_SCOPE;

  const candidate = {
    dryRun,
    allowExternalWrites,
    allowEmailSending: false as const,
    dbPath: env.MAILOPS_DB_PATH?.trim() || DEFAULT_RUNTIME_DB_PATH,
    dashboardHost: DEFAULT_RUNTIME_DASHBOARD_HOST,
    dashboardPort: parseStrictNumber(env.MAILOPS_DASHBOARD_PORT, 'MAILOPS_DASHBOARD_PORT', DEFAULT_RUNTIME_DASHBOARD_PORT, {
      integer: true,
      min: 1,
      max: 65535,
    }),
    approvalTimeoutMs: parseStrictNumber(
      env.APPROVAL_TIMEOUT_MS,
      'APPROVAL_TIMEOUT_MS',
      DEFAULT_RUNTIME_APPROVAL_TIMEOUT_MS,
      { integer: true, min: 1_000, max: MAX_RUNTIME_APPROVAL_TIMEOUT_MS },
    ),
    aiProvider: normalizedAiProvider,
    aiTimeoutMs: parseStrictNumber(
      env.AI_TIMEOUT_MS,
      'AI_TIMEOUT_MS',
      normalizedAiProvider === 'gemini' ? 15_000 : 5_000,
      {
        integer: true,
        min: 100,
        max: 60_000,
      },
    ),
    aiReviewConfidenceThreshold: parseStrictNumber(
      env.AI_REVIEW_CONFIDENCE_THRESHOLD,
      'AI_REVIEW_CONFIDENCE_THRESHOLD',
      0.6,
      { min: 0, max: 1 },
    ),
    aiHighConfidenceThreshold: parseStrictNumber(
      env.AI_HIGH_CONFIDENCE_THRESHOLD,
      'AI_HIGH_CONFIDENCE_THRESHOLD',
      0.75,
      { min: 0, max: 1 },
    ),
    geminiModel: env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL_NAME,
    geminiMaxOutputTokens: parseStrictNumber(
      env.GEMINI_MAX_OUTPUT_TOKENS,
      'GEMINI_MAX_OUTPUT_TOKENS',
      1_024,
      { integer: true, min: 128, max: 4_096 },
    ),
    geminiMaxRetries: parseStrictNumber(
      env.GEMINI_MAX_RETRIES,
      'GEMINI_MAX_RETRIES',
      2,
      { integer: true, min: 0, max: 3 },
    ),
    geminiMaxConcurrency: parseStrictNumber(
      env.GEMINI_MAX_CONCURRENCY,
      'GEMINI_MAX_CONCURRENCY',
      2,
      { integer: true, min: 1, max: 5 },
    ),
    gmailProvider: rawGmailProvider,
    gmailPageSize: parseStrictNumber(env.GMAIL_PAGE_SIZE, 'GMAIL_PAGE_SIZE', 10, {
      integer: true,
      min: 1,
      max: 100,
    }),
    gmailMaxPages: parseStrictNumber(env.GMAIL_MAX_PAGES, 'GMAIL_MAX_PAGES', 10, {
      integer: true,
      min: 1,
      max: 100,
    }),
    gmailMaxMessages: parseStrictNumber(env.GMAIL_MAX_MESSAGES, 'GMAIL_MAX_MESSAGES', 50, {
      integer: true,
      min: 1,
      max: 500,
    }),
    gmailScope: rawGmailScope,
    ...(env.GMAIL_CREDENTIALS_PATH?.trim() ? { gmailCredentialsPath: env.GMAIL_CREDENTIALS_PATH.trim() } : {}),
    ...(env.GMAIL_TOKEN_PATH?.trim() ? { gmailTokenPath: env.GMAIL_TOKEN_PATH.trim() } : {}),
    ...(env.GMAIL_OAUTH_REDIRECT_URI?.trim() ? { gmailOAuthRedirectUri: env.GMAIL_OAUTH_REDIRECT_URI.trim() } : {}),
  };

  const parsed = RuntimeConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new RuntimeSafetyGuardError('INVALID_RUNTIME_CONFIG', `Invalid runtime safety configuration: ${details}`);
  }
  return Object.freeze(parsed.data);
}

export interface ExternalWriteGuardResult {
  allowed: boolean;
  code?: RuntimeSafetyErrorCode;
  reason?: string;
}

/**
 * Non-throwing check for whether a specific external write operation is permitted
 * under the active runtime safety configuration.
 *
 * Default-deny:
 *  - `send_email` and `modify_mailbox` are ALWAYS denied.
 *  - `create_gmail_draft` is denied whenever `dryRun !== false`, `allowExternalWrites !== true`,
 *    or the configured Gmail provider is `'mock'` (offline mode).
 */
export function evaluateExternalWriteGuard(
  config: Pick<RuntimeSafetyConfig, 'dryRun' | 'allowExternalWrites' | 'allowEmailSending' | 'gmailProvider'>,
  operation: RuntimeExternalOperation,
  opts: { liveWriteAdapterAvailable?: boolean } = {},
): ExternalWriteGuardResult {
  if (operation === 'send_email' || config.allowEmailSending !== false) {
    return {
      allowed: false,
      code: 'EMAIL_SENDING_FORBIDDEN',
      reason: 'Email sending is permanently forbidden in Hazel MailOps.',
    };
  }
  if (operation !== 'create_gmail_draft') {
    return {
      allowed: false,
      code: 'UNSUPPORTED_EXTERNAL_OPERATION',
      reason: `External mailbox operation "${operation}" is not permitted.`,
    };
  }
  if (config.dryRun !== false) {
    return {
      allowed: false,
      code: 'DRY_RUN_ACTIVE',
      reason: 'DRY_RUN=true is active; all external writes are blocked by the centralized safety guard.',
    };
  }
  if (config.allowExternalWrites !== true) {
    return {
      allowed: false,
      code: 'EXTERNAL_WRITES_DISABLED',
      reason: 'ALLOW_EXTERNAL_WRITES is false; external draft creation is disabled by default.',
    };
  }
  if (config.gmailProvider === 'mock' || !opts.liveWriteAdapterAvailable) {
    return {
      allowed: false,
      code: 'MOCK_PROVIDER_ONLY',
      reason: 'Offline mock Gmail provider is active (no live Gmail draft write adapter is enabled).',
    };
  }
  return { allowed: true };
}

/**
 * Centralized fail-closed runtime guard. Every future external write-capable path
 * must invoke this before touching any external API.
 */
export function assertExternalWriteAllowed(
  config: Pick<RuntimeSafetyConfig, 'dryRun' | 'allowExternalWrites' | 'allowEmailSending' | 'gmailProvider'>,
  operation: RuntimeExternalOperation,
  opts: { liveWriteAdapterAvailable?: boolean } = {},
): void {
  const verdict = evaluateExternalWriteGuard(config, operation, opts);
  if (!verdict.allowed) {
    throw new RuntimeSafetyGuardError(
      verdict.code ?? 'EXTERNAL_WRITES_DISABLED',
      verdict.reason ?? 'External write blocked by runtime safety guard.',
    );
  }
}
