/**
 * Stable identity hashing and centralized sensitive-data redaction for persistence,
 * audit logs, HTTP API responses, and error messages.
 *
 * Security principles:
 *  - Never persist or expose raw email bodies, draft replies, passwords, OAuth access/refresh
 *    tokens, client secrets, API keys, JWTs, URL credentials, or authorization headers.
 *  - Recursively sanitize nested SDK/provider error objects (including `.cause`, `.response`,
 *    `.config`, headers, and query strings) with circular-reference protection.
 *  - Strip terminal control/escape/bidi sequences before writing text fields.
 *  - Mask email addresses so audit records remain debuggable without storing
 *    unnecessary personal information.
 */
import { createHash } from 'node:crypto';
import type { Email } from '../types';
import { sanitizeTerminalText } from '../ui/format';

const DEFAULT_MAX_TEXT_LEN = 160;

/**
 * Regexes targeting OAuth tokens, client secrets, API keys, JWTs, auth headers,
 * URL-embedded secrets, and key=value credential assignments.
 */
const SECRET_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  // URL-embedded user:password@host credentials
  {
    re: /(https?:\/\/)([^:@\s/]{1,120}):([^@\s/]{1,200})@/gi,
    replacement: '$1[REDACTED_USER]:[REDACTED_PASS]@',
  },
  // Sensitive URL query string parameters (?access_token=..., &key=..., &client_secret=...)
  {
    re: /([?&](?:access_token|refresh_token|id_token|api_key|apikey|key|client_secret|code|code_verifier|token|secret|password|passwd|auth|sig|signature)=)([^&#\s"']+)/gi,
    replacement: '$1[REDACTED]',
  },
  // HTTP authorization & API-key headers
  {
    re: /\b((?:proxy-)?authorization\s*[:=]\s*)(bearer|basic|token)\s+[^\s,;'"`]+/gi,
    replacement: '$1[REDACTED_AUTH]',
  },
  {
    re: /\b((?:x-api-key|x-goog-api-key|x-auth-token|set-cookie|cookie)\s*[:=]\s*)([^\r\n,;'"`]+|"[^"]*"|'[^']*')/gi,
    replacement: '$1[REDACTED]',
  },
  {
    re: /\b(bearer|basic)\s+[A-Za-z0-9\-._~+/]+=*/gi,
    replacement: '$1 [REDACTED_TOKEN]',
  },
  // JWTs (header.payload.signature)
  {
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  // Google OAuth refresh tokens (`1//...`) and client secrets (`GOCSPX-...`)
  {
    re: /\b1\/\/[0-9A-Za-z\-_]{10,}/g,
    replacement: '[REDACTED_REFRESH_TOKEN]',
  },
  {
    re: /\bGOCSPX-[0-9A-Za-z\-_]{10,}\b/g,
    replacement: '[REDACTED_CLIENT_SECRET]',
  },
  // Google OAuth access tokens (`ya29....`), OpenAI/Anthropic/Gemini/GitHub/AWS/Slack keys
  {
    re: /\b(ya29\.[0-9A-Za-z\-_.]{8,}|sk-ant-[A-Za-z0-9\-_]{12,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z\-_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,})\b/g,
    replacement: '[REDACTED_KEY]',
  },
  // Generic key=value / key: value credential assignments (including JSON `"access_token":"..."`)
  {
    re: /(["']?\b(?:gemini[_-]?api[_-]?key|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|code[_-]?verifier|token|client[_-]?secret|password|passwd|secret|private[_-]?key|cookie)\b["']?)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;'"`}\]]+)/gi,
    replacement: '$1$2[REDACTED]',
  },
];

/** 13-19 digits, optionally grouped by single spaces or hyphens. Only Luhn-valid matches are redacted. */
const CARD_NUMBER_RE = /\b(?:\d[ -]?){12,18}\d\b/g;

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

const EMAIL_IN_TEXT_RE = /\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

const SENSITIVE_KEY_RE =
  /^(body|raw|rawbody|draft|drafttext|draftresponse|password|passwd|secret|token|accesstoken|refreshtoken|idtoken|sessiontoken|codeverifier|authcode|apikey|geminiapikey|xapikey|xgoogapikey|clientsecret|authorization|proxyauthorization|cookie|setcookie|credential|credentials|privatekey|jwt)$/i;

/**
 * Computes a deterministic SHA-256 hex digest of an email's normalized fields.
 * Used for traceability without storing raw email bodies in SQLite.
 */
export function computeContentHash(email: Email): string {
  const canonical = JSON.stringify({
    id: email.id.trim(),
    from: email.from.trim().toLowerCase(),
    subject: email.subject.trim(),
    body: email.body,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Derives a stable idempotency key for an email/event.
 *
 * When `email.id` is present (e.g. a sample ID or future Gmail message ID),
 * the key is anchored to `email:<trimmed-id>` so re-deliveries of the same
 * message ID deduplicate reliably across restarts. If `email.id` is blank,
 * falls back to the content hash.
 */
export function computeIdempotencyKey(email: Email): string {
  const trimmedId = email.id.trim();
  if (trimmedId.length > 0) {
    return `email:${trimmedId}`;
  }
  return `content:${computeContentHash(email)}`;
}

/**
 * Masks an email address or RFC 5322 `From` header while preserving the domain
 * for debugging (e.g. `"Priya Sharma" <priya.sharma@example.com>` -> `p***@example.com`).
 */
export function maskEmailAddress(rawFrom: string): string {
  const clean = sanitizeTerminalText(rawFrom).trim();
  const match = clean.match(/\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/);
  if (!match) {
    return '[redacted-sender]';
  }
  const [, local, domain] = match;
  const prefix = local.slice(0, 1);
  return `${prefix}***@${domain.toLowerCase()}`;
}

/**
 * Redacts secrets, OAuth tokens, URL credentials, masks embedded email addresses,
 * strips control/escape chars, and bounds string length before persisting or displaying text.
 */
export function redactSensitiveText(text: string, maxLen = DEFAULT_MAX_TEXT_LEN): string {
  let out = text;
  for (const { re, replacement } of SECRET_PATTERNS) {
    out = out.replace(re, replacement);
  }
  out = out.replace(CARD_NUMBER_RE, (m) => {
    const digits = m.replace(/[ -]/g, '');
    return digits.length >= 13 && digits.length <= 19 && passesLuhn(digits) ? '[REDACTED_CARD]' : m;
  });
  out = out.replace(EMAIL_IN_TEXT_RE, (_m, local: string, domain: string) => {
    const prefix = local.slice(0, 1);
    return `${prefix}***@${domain.toLowerCase()}`;
  });
  out = sanitizeTerminalText(out).trim();
  if (out.length > maxLen) {
    return `${out.slice(0, Math.max(0, maxLen - 3))}...`;
  }
  return out;
}

/**
 * Extracts a safe, redacted diagnostic message from any thrown Error or SDK error object
 * (including nested `response.data.error`, `cause`, `config`, and HTTP status codes)
 * without leaking credentials, tokens, headers, or raw bodies.
 */
export function redactErrorMessage(err: unknown, maxLen = 240): string {
  if (typeof err === 'string') {
    return redactSensitiveText(err, maxLen);
  }
  if (err instanceof Error) {
    const base = err.message || err.name || 'Unknown error';
    return redactSensitiveText(base, maxLen);
  }
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === 'string' && rec.message.trim()) {
      return redactSensitiveText(rec.message, maxLen);
    }
    const resp = rec.response as Record<string, unknown> | undefined;
    if (resp && typeof resp === 'object' && resp.data && typeof resp.data === 'object') {
      const data = resp.data as Record<string, unknown>;
      if (typeof data.error_description === 'string') {
        return redactSensitiveText(data.error_description, maxLen);
      }
      if (typeof data.message === 'string') {
        return redactSensitiveText(data.message, maxLen);
      }
    }
    return redactSensitiveText(JSON.stringify(redactAuditDetails(rec)), maxLen);
  }
  return redactSensitiveText(String(err), maxLen);
}

/**
 * Produces a structured, fully redacted diagnostic representation of an unknown Error
 * or nested SDK/HTTP failure object suitable for audit logs or debug responses.
 */
export function redactErrorObject(
  err: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): Record<string, unknown> {
  if (depth > 4) return { truncated: true };
  if (err === null || err === undefined) return { message: 'Unknown error' };
  if (typeof err !== 'object') {
    return { message: redactSensitiveText(String(err), 240) };
  }
  if (seen.has(err)) {
    return { circular: true };
  }
  seen.add(err);

  const out: Record<string, unknown> = {};
  if (err instanceof Error) {
    out.name = redactSensitiveText(err.name || 'Error', 80);
    out.message = redactSensitiveText(err.message || '', 240);
    if ('code' in err && (err as { code?: unknown }).code !== undefined) {
      out.code = redactValue((err as { code?: unknown }).code, depth + 1, seen);
    }
    if ('status' in err && (err as { status?: unknown }).status !== undefined) {
      out.status = redactValue((err as { status?: unknown }).status, depth + 1, seen);
    }
    if ('statusCode' in err && (err as { statusCode?: unknown }).statusCode !== undefined) {
      out.statusCode = redactValue((err as { statusCode?: unknown }).statusCode, depth + 1, seen);
    }
    if (err.cause !== undefined) {
      out.cause = redactValue(err.cause, depth + 1, seen);
    }
  }

  for (const [key, value] of Object.entries(err as Record<string, unknown>)) {
    if (key === 'stack') continue; // Never persist raw stack traces into audit/API output
    const normalizedKey = key.replace(/[^A-Za-z0-9]/g, '');
    if (SENSITIVE_KEY_RE.test(normalizedKey)) {
      out[key] = '[REDACTED]';
      continue;
    }
    out[key] = redactValue(value, depth + 1, seen);
  }

  return out;
}

/**
 * Recursively sanitizes an audit details object:
 *  - Replaces values of sensitive keys (body, draft, token, password, secret, etc.) with `[REDACTED]`.
 *  - Redacts secrets, OAuth tokens, URL credentials, and masks email addresses inside strings.
 *  - Handles nested Error instances and circular object references safely.
 *  - Bounds nesting depth so malformed objects never cause recursion crashes.
 */
export function redactAuditDetails(
  details: Record<string, unknown>,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): Record<string, unknown> {
  if (depth > 5) return { truncated: true };
  if (seen.has(details)) return { circular: true };
  seen.add(details);

  if (details instanceof Error) {
    return redactErrorObject(details, depth, seen);
  }

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (key === 'stack') continue;
    const normalizedKey = key.replace(/[^A-Za-z0-9]/g, '');
    if (SENSITIVE_KEY_RE.test(normalizedKey)) {
      result[key] = '[REDACTED]';
      continue;
    }
    result[key] = redactValue(value, depth + 1, seen);
  }
  return result;
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveText(value, 240);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return redactErrorObject(value, depth, seen);
  }
  if (Array.isArray(value)) {
    if (depth > 5) return ['[truncated]'];
    if (seen.has(value)) return ['[circular]'];
    seen.add(value);
    return value.slice(0, 20).map((item) => redactValue(item, depth + 1, seen));
  }
  if (typeof value === 'object') {
    return redactAuditDetails(value as Record<string, unknown>, depth, seen);
  }
  return redactSensitiveText(String(value), 120);
}
