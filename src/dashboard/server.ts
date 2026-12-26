/**
 * Localhost-only HTTP server for the Hazel MailOps Operations Dashboard.
 *
 * Security invariants:
 *  - Strictly binds ONLY to `127.0.0.1` (refuses `0.0.0.0`, `::`, or remote hosts).
 *  - Validates `Host` header against `127.0.0.1` / `localhost` (DNS-rebinding defense).
 *  - Enforces `Origin` / `Sec-Fetch-Site` + `X-MailOps-Request: 1` + `application/json`
 *    on all state-changing `POST` routes (CSRF defense).
 *  - Strict Content-Security-Policy, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
 *    `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` on API routes.
 *  - Strict static-file allowlist + canonicalized path-traversal rejection.
 *  - Bounded JSON request body size (64 KiB) and strict Zod v4 `.strict()` validation.
 *  - Never exposes raw environment variables, credentials, stack traces, or send endpoints.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { URL } from 'node:url';
import type { ZodType } from 'zod';
import { RuntimeSafetyGuardError } from '../config/runtime-config';
import { DRAFT_STATUSES, DraftWorkflowError, type DraftStatus } from '../drafts/types';
import { GmailProviderError } from '../gmail/errors';
import { deriveDashboardCallbackUri } from '../gmail/credentials-loader';
import { DEFAULT_OAUTH_CALLBACK_PATH } from '../gmail/oauth';
import { FeedbackError } from '../persistence/feedback-store';
import { redactErrorMessage, redactSensitiveText } from '../persistence/redact';
import {
  GatekeeperApprovalRequiredError,
  GatekeeperDeniedError,
  GatekeeperExecutionError,
  GatekeeperPolicyError,
  GatekeeperValidationError,
} from '../policy/hazel-gatekeeper';
import { DashboardService, type DashboardServiceOptions } from './dashboard-service';
import {
  AnalyzeBatchPayloadSchema,
  AnalyzeMessagePayloadSchema,
  ApproveDraftPayloadSchema,
  DisconnectGmailPayloadSchema,
  EditDraftPayloadSchema,
  EmptyObjectPayloadSchema,
  GenerateDraftPayloadSchema,
  RejectDraftPayloadSchema,
  RequestRevisionPayloadSchema,
  SyncInboxPayloadSchema,
  UpdateFollowUpPayloadSchema,
  FeedbackPayloadSchema,
  type AuditLogScope,
} from './types';

export const DASHBOARD_BIND_HOST = '127.0.0.1' as const;
export const DEFAULT_DASHBOARD_PORT = 4173;
const MAX_JSON_BODY_BYTES = 64 * 1024;
const ALLOWED_AUDIT_SCOPES: ReadonlySet<string> = new Set<AuditLogScope>([
  'all',
  'mailbox',
  'ai',
  'draft',
  'approval',
  'policy',
  'errors',
]);

const STATIC_ALLOWLIST: Readonly<Record<string, { file: string; contentType: string }>> = {
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/tokens.css': { file: 'tokens.css', contentType: 'text/css; charset=utf-8' },
  '/styles.css': { file: 'styles.css', contentType: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/dom.js': { file: 'js/dom.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/api.js': { file: 'js/api.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/copy.js': { file: 'js/copy.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/theme.js': { file: 'js/theme.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/state.js': { file: 'js/state.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/components.js': { file: 'js/components.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/views/my-day.js': { file: 'js/views/my-day.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/views/inbox.js': { file: 'js/views/inbox.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/views/briefing.js': { file: 'js/views/briefing.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/views/followups.js': { file: 'js/views/followups.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/views/drafts.js': { file: 'js/views/drafts.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/views/intelligence.js': { file: 'js/views/intelligence.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/views/activity.js': { file: 'js/views/activity.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/views/security.js': { file: 'js/views/security.js', contentType: 'application/javascript; charset=utf-8' },
  '/js/views/settings.js': { file: 'js/views/settings.js', contentType: 'application/javascript; charset=utf-8' },
};

const CSP_HEADER =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
  "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const SAFE_ROUTE_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;

export interface DashboardServerOptions extends DashboardServiceOptions {
  /** Must strictly be `127.0.0.1` (default). Non-loopback hosts are rejected. */
  host?: string;
  /** Port to listen on (`0` chooses an ephemeral port). Default: `4173`. */
  port?: number;
  /** Optional pre-built DashboardService (caller owns lifecycle if provided). */
  service?: DashboardService;
  /** Optional explicit directory for static frontend files. */
  publicDir?: string;
}

export interface RunningDashboardServer {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly url: string;
  readonly server: http.Server;
  readonly service: DashboardService;
  close(): Promise<void>;
}

function resolvePublicDir(explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  const adjacent = path.resolve(__dirname, 'public');
  if (fs.existsSync(path.join(adjacent, 'index.html'))) {
    return adjacent;
  }
  const sourceFallback = path.resolve(process.cwd(), 'src', 'dashboard', 'public');
  if (fs.existsSync(path.join(sourceFallback, 'index.html'))) {
    return sourceFallback;
  }
  return adjacent;
}

export function assertLocalhostBindHost(host: string): '127.0.0.1' {
  if (host !== DASHBOARD_BIND_HOST) {
    throw new Error(
      `Refused to bind dashboard to "${host}". Only loopback host "${DASHBOARD_BIND_HOST}" is permitted.`,
    );
  }
  return DASHBOARD_BIND_HOST;
}

export function isAllowedHostHeader(rawHost: string | undefined, boundPort: number): boolean {
  if (!rawHost) return false;
  const trimmed = rawHost.trim().toLowerCase();
  return trimmed === `127.0.0.1:${boundPort}` || trimmed === `localhost:${boundPort}`;
}

/**
 * Validates the HTTP `Origin` header strictly against the exact bound local dashboard
 * origin (`http://127.0.0.1:<boundPort>` or `http://localhost:<boundPort>`).
 * Rejects other local ports, spoofed host prefixes/suffixes, HTTPS, credentials, and paths.
 */
export function isAllowedOriginHeader(rawOrigin: string | undefined, boundPort: number): boolean {
  if (!rawOrigin) return true;
  const trimmed = rawOrigin.trim();
  if (!trimmed || /[\s\x00-\x1F\x7F]/.test(trimmed)) return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.search || parsed.hash) return false;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return false;

  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost') return false;
  return parsed.port === String(boundPort);
}

function hasPathTraversalAttempt(rawUrl: string): boolean {
  const pathPart = rawUrl.split('?')[0] ?? rawUrl;
  if (pathPart.includes('\0') || pathPart.includes('\\')) return true;
  if (pathPart.includes('..')) return true;
  if (/%2e|%2f|%5c|%00/i.test(pathPart)) return true;
  return false;
}

function applyCommonSecurityHeaders(res: http.ServerResponse, isApi: boolean): void {
  res.setHeader('Content-Security-Policy', CSP_HEADER);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isApi) {
    res.setHeader('Cache-Control', 'no-store');
  }
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  applyCommonSecurityHeaders(res, true);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload, 'utf8'));
  res.end(payload);
}

function sendError(res: http.ServerResponse, statusCode: number, code: string, message: string, details?: unknown): void {
  sendJson(res, statusCode, {
    error: {
      code,
      message: redactSensitiveText(message, 260),
      ...(details !== undefined ? { details } : {}),
    },
  });
}

class HttpRequestError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

async function readStrictJsonBody<T>(req: http.IncomingMessage, schema: ZodType<T>): Promise<T> {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    throw new HttpRequestError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json.');
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new HttpRequestError(413, 'PAYLOAD_TOO_LARGE', `Request payload exceeds ${MAX_JSON_BODY_BYTES} byte limit.`);
    }
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks).toString('utf8').trim();
  let parsedJson: unknown = {};
  if (rawText.length > 0) {
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      throw new HttpRequestError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }
  }

  const result = schema.safeParse(parsedJson);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new HttpRequestError(400, 'INVALID_PAYLOAD', 'Request payload failed strict schema validation.', issues);
  }
  return result.data;
}

function mapDomainError(err: unknown): { statusCode: number; code: string; message: string; details?: unknown } {
  if (err instanceof GatekeeperExecutionError && err.cause) {
    return mapDomainError(err.cause);
  }
  if (err instanceof GatekeeperDeniedError) {
    return { statusCode: 403, code: err.code, message: redactSensitiveText(err.message, 240) };
  }
  if (err instanceof GatekeeperValidationError) {
    return { statusCode: 400, code: err.code, message: redactSensitiveText(err.message, 240) };
  }
  if (err instanceof GatekeeperApprovalRequiredError) {
    return { statusCode: 409, code: err.code, message: redactSensitiveText(err.message, 240) };
  }
  if (err instanceof GatekeeperPolicyError) {
    return { statusCode: 500, code: err.code, message: redactSensitiveText(err.message, 240) };
  }
  if (err instanceof HttpRequestError) {
    return { statusCode: err.statusCode, code: err.code, message: err.message, details: err.details };
  }
  if (err instanceof FeedbackError) {
    return { statusCode: 400, code: 'FEEDBACK_INVALID', message: err.message };
  }
  if (err instanceof RuntimeSafetyGuardError) {
    return { statusCode: 403, code: err.code, message: redactSensitiveText(err.message, 240) };
  }
  if (err instanceof DraftWorkflowError) {
    const statusByCode: Record<DraftWorkflowError['code'], number> = {
      DRAFT_NOT_FOUND: 404,
      VERSION_NOT_FOUND: 404,
      DUPLICATE_DRAFT: 409,
      INVALID_TRANSITION: 409,
      STALE_VERSION: 409,
      CONTENT_HASH_MISMATCH: 409,
      CONCURRENT_MODIFICATION: 409,
      VALIDATION_FAILED: 400,
      INVALID_ACTOR: 400,
      SECURITY_BLOCKED: 422,
      PERSISTENCE_ERROR: 500,
    };
    return { statusCode: statusByCode[err.code] ?? 400, code: err.code, message: err.message };
  }
  if (err instanceof GmailProviderError) {
    const status =
      err.code === 'MESSAGE_NOT_FOUND'
        ? 404
        : err.code === 'AUTH_ERROR'
          ? 401
          : err.code === 'PERMISSION_DENIED'
            ? 403
            : err.code === 'UNCONFIGURED'
              ? 400
              : err.code === 'RATE_LIMITED'
                ? 429
                : 502;
    return { statusCode: status, code: err.code, message: err.message };
  }
  return {
    statusCode: 500,
    code: 'INTERNAL_ERROR',
    message: redactErrorMessage(err, 220) || 'Unexpected local server error.',
  };
}

function decodeSafePathSegment(raw: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new HttpRequestError(400, 'INVALID_PATH', 'Malformed URL path encoding.');
  }
  if (!SAFE_ROUTE_ID_RE.test(decoded)) {
    throw new HttpRequestError(400, 'INVALID_IDENTIFIER', 'Invalid identifier format in URL path.');
  }
  return decoded;
}

export async function startDashboardServer(opts: DashboardServerOptions = {}): Promise<RunningDashboardServer> {
  const bindHost = assertLocalhostBindHost(opts.host ?? DASHBOARD_BIND_HOST);
  const requestedPort =
    typeof opts.port === 'number' && Number.isInteger(opts.port) && opts.port >= 0 && opts.port <= 65535
      ? opts.port
      : DEFAULT_DASHBOARD_PORT;

  const publicDir = resolvePublicDir(opts.publicDir);
  const ownsService = !opts.service;
  const service =
    opts.service ??
    new DashboardService({
      ...opts,
      callbackUri:
        opts.callbackUri ??
        (requestedPort > 0 ? deriveDashboardCallbackUri(requestedPort) : undefined),
    });
  let activePort = requestedPort;

  const server = http.createServer(async (req, res) => {
    try {
      const rawUrl = req.url ?? '/';
      const method = (req.method ?? 'GET').toUpperCase();

      // 1. Strict bound Host header validation (DNS-rebinding defense)
      if (!isAllowedHostHeader(req.headers.host, activePort)) {
        return sendError(
          res,
          403,
          'FORBIDDEN_HOST',
          `Requests are accepted only via 127.0.0.1:${activePort} or localhost:${activePort}.`,
        );
      }

      // 2. Reject path traversal attempts early before routing
      if (hasPathTraversalAttempt(rawUrl)) {
        return sendError(res, 400, 'INVALID_PATH', 'Path traversal or disallowed path encoding is forbidden.');
      }

      const url = new URL(rawUrl, `http://${bindHost}:${activePort}`);
      const pathname = url.pathname;

      // 3. Method enforcement & CSRF protection on state-changing requests
      if (method !== 'GET' && method !== 'POST' && method !== 'HEAD') {
        return sendError(res, 405, 'METHOD_NOT_ALLOWED', `HTTP method "${method}" is not allowed.`);
      }

      if (method === 'POST') {
        if (!pathname.startsWith('/api/')) {
          return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'POST is permitted only on /api/* endpoints.');
        }
        if (String(req.headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') {
          return sendError(res, 403, 'CSRF_BLOCKED', 'Cross-site requests are blocked.');
        }
        if (!isAllowedOriginHeader(req.headers.origin, activePort)) {
          return sendError(
            res,
            403,
            'CSRF_BLOCKED',
            `Cross-origin or non-matching local port request blocked (expected bound port ${activePort}).`,
          );
        }
        if (req.headers['x-mailops-request'] !== '1') {
          return sendError(
            res,
            403,
            'CSRF_HEADER_REQUIRED',
            'State-changing requests require the X-MailOps-Request: 1 header.',
          );
        }
      }

      // 3b. Google OAuth 2.0 loopback callback (`GET /oauth2callback`)
      if (method === 'GET' && pathname === DEFAULT_OAUTH_CALLBACK_PATH) {
        const result = await service.completeGmailOAuthCallback({
          code: url.searchParams.get('code'),
          state: url.searchParams.get('state'),
          error: url.searchParams.get('error'),
          errorDescription: url.searchParams.get('error_description'),
        });
        const location = result.ok
          ? '/#settings?gmail=connected'
          : `/#settings?gmail=error&reason=${encodeURIComponent(result.code)}`;
        applyCommonSecurityHeaders(res, true);
        res.statusCode = 302;
        res.setHeader('Location', location);
        res.end();
        return;
      }

      // 4. API routes
      if (pathname.startsWith('/api/')) {
        if (method === 'GET' && pathname === '/api/overview') {
          return sendJson(res, 200, await service.getOverview());
        }

        if (method === 'GET' && pathname === '/api/gmail/status') {
          return sendJson(res, 200, await service.getGmailStatus());
        }

        if (method === 'POST' && pathname === '/api/gmail/connect') {
          await readStrictJsonBody(req, EmptyObjectPayloadSchema);
          return sendJson(res, 200, await service.initiateGmailConnect());
        }

        if (method === 'POST' && pathname === '/api/gmail/disconnect') {
          const payload = await readStrictJsonBody(req, DisconnectGmailPayloadSchema);
          return sendJson(res, 200, await service.disconnectGmail(payload));
        }

        if (method === 'GET' && pathname === '/api/inbox') {
          const items = await service.listInbox({
            q: url.searchParams.get('q') ?? undefined,
            category: url.searchParams.get('category') ?? undefined,
            priority: url.searchParams.get('priority') ?? undefined,
          });
          return sendJson(res, 200, { items, total: items.length });
        }

        const inboxAnalyzeMatch = /^\/api\/inbox\/([^/]+)\/analyze$/.exec(pathname);
        if (method === 'POST' && inboxAnalyzeMatch) {
          const messageId = decodeSafePathSegment(inboxAnalyzeMatch[1]);
          const payload = await readStrictJsonBody(req, AnalyzeMessagePayloadSchema);
          return sendJson(res, 200, await service.analyzeInboxMessage(messageId, payload));
        }

        const inboxThreadMatch = /^\/api\/inbox\/([^/]+)\/thread$/.exec(pathname);
        if (method === 'POST' && inboxThreadMatch) {
          const messageId = decodeSafePathSegment(inboxThreadMatch[1]);
          await readStrictJsonBody(req, EmptyObjectPayloadSchema);
          return sendJson(res, 200, await service.loadMessageThread(messageId));
        }

        if (method === 'POST' && pathname === '/api/inbox/analyze-batch') {
          const payload = await readStrictJsonBody(req, AnalyzeBatchPayloadSchema);
          return sendJson(res, 200, await service.analyzeInboxBatch(payload));
        }

        const inboxMatch = /^\/api\/inbox\/([^/]+)$/.exec(pathname);
        if (method === 'GET' && inboxMatch) {
          const messageId = decodeSafePathSegment(inboxMatch[1]);
          return sendJson(res, 200, await service.getInboxMessage(messageId));
        }

        if (method === 'POST' && pathname === '/api/inbox/sync') {
          const payload = await readStrictJsonBody(req, SyncInboxPayloadSchema);
          const result = await service.syncMockInbox(payload);
          return sendJson(res, 200, result);
        }

        if (method === 'POST' && pathname === '/api/inbox/refresh') {
          await readStrictJsonBody(req, EmptyObjectPayloadSchema);
          const snapshotStatus = await service.refreshMailboxSnapshot({
            analyze: service.aiProvider.mode === 'mock' && service.mailbox.provider.mode === 'mock',
          });
          return sendJson(res, 200, { snapshotStatus });
        }

        if (method === 'GET' && pathname === '/api/followups') {
          const rawStatus = (url.searchParams.get('status') ?? 'open').trim().toLowerCase();
          if (!['open', 'completed', 'dismissed', 'all'].includes(rawStatus)) {
            throw new HttpRequestError(400, 'INVALID_STATUS', `Unsupported follow-up status "${rawStatus}".`);
          }
          const items = await service.listFollowUps({
            status: rawStatus as 'open' | 'completed' | 'dismissed' | 'all',
          });
          return sendJson(res, 200, { items, total: items.length });
        }

        const followUpStatusMatch = /^\/api\/followups\/([^/]+)\/status$/.exec(pathname);
        if (method === 'POST' && followUpStatusMatch) {
          const messageId = decodeSafePathSegment(followUpStatusMatch[1]);
          const payload = await readStrictJsonBody(req, UpdateFollowUpPayloadSchema);
          return sendJson(res, 200, await service.updateFollowUpStatus(messageId, payload));
        }

        if (method === 'GET' && pathname === '/api/ai-metrics') {
          return sendJson(res, 200, service.getAiMetrics());
        }

        if (method === 'GET' && pathname === '/api/briefing') {
          return sendJson(res, 200, await service.getDailyBriefing());
        }

        if (method === 'GET' && pathname === '/api/commitments') {
          const items = await service.listCommitments();
          return sendJson(res, 200, { items, total: items.length });
        }

        if (method === 'GET' && pathname === '/api/timeline') {
          const threadId = decodeSafePathSegment(url.searchParams.get('threadId') ?? '');
          const items = await service.getThreadTimeline(threadId);
          return sendJson(res, 200, { threadId, items, total: items.length });
        }

        if (method === 'GET' && pathname === '/api/mailbox-question') {
          const q = (url.searchParams.get('q') ?? '').trim();
          if (q.length < 3 || q.length > 300) {
            throw new HttpRequestError(400, 'INVALID_QUESTION', 'Question must be 3 to 300 characters.');
          }
          const rawThread = url.searchParams.get('threadId');
          const threadId = rawThread ? decodeSafePathSegment(rawThread) : undefined;
          return sendJson(res, 200, await service.askMailbox(q, threadId));
        }

        if (method === 'GET' && pathname === '/api/feedback') {
          return sendJson(res, 200, await service.listFeedback());
        }

        if (method === 'POST' && pathname === '/api/feedback') {
          const payload = await readStrictJsonBody(req, FeedbackPayloadSchema);
          return sendJson(res, 201, await service.recordFeedback(payload));
        }

        if (method === 'GET' && pathname === '/api/ai-analyses') {
          const reviewOnly = url.searchParams.get('reviewOnly') === 'true';
          const items = await service.listAiAnalyses({
            category: url.searchParams.get('category') ?? undefined,
            priority: url.searchParams.get('priority') ?? undefined,
            reviewOnly,
          });
          return sendJson(res, 200, { items, total: items.length });
        }

        if (method === 'GET' && pathname === '/api/drafts') {
          const rawStatus = url.searchParams.get('status')?.trim();
          let statusFilter: DraftStatus | undefined;
          if (rawStatus && rawStatus !== 'all') {
            if (!(DRAFT_STATUSES as readonly string[]).includes(rawStatus)) {
              throw new HttpRequestError(400, 'INVALID_STATUS', `Unsupported draft status "${rawStatus}".`);
            }
            statusFilter = rawStatus as DraftStatus;
          }
          const items = service.listDrafts(statusFilter);
          return sendJson(res, 200, { items, total: items.length });
        }

        if (method === 'POST' && pathname === '/api/drafts/generate') {
          const payload = await readStrictJsonBody(req, GenerateDraftPayloadSchema);
          const outcome = await service.generateDraftForMessage(payload.messageId, {
            explicitHumanRequest: true,
            tone: payload.tone,
          });
          const status = outcome.outcome === 'created' ? 201 : outcome.outcome === 'failed' ? 502 : 200;
          return sendJson(res, status, outcome);
        }

        if (method === 'POST' && pathname === '/api/drafts/generate-inbox') {
          await readStrictJsonBody(req, EmptyObjectPayloadSchema);
          const summary = await service.generateDraftsForMockInbox();
          return sendJson(res, 200, summary);
        }

        const draftDetailMatch = /^\/api\/drafts\/([^/]+)$/.exec(pathname);
        if (method === 'GET' && draftDetailMatch) {
          const draftId = decodeSafePathSegment(draftDetailMatch[1]);
          return sendJson(res, 200, await service.getDraftDetail(draftId));
        }

        const draftApproveMatch = /^\/api\/drafts\/([^/]+)\/approve$/.exec(pathname);
        if (method === 'POST' && draftApproveMatch) {
          const draftId = decodeSafePathSegment(draftApproveMatch[1]);
          const payload = await readStrictJsonBody(req, ApproveDraftPayloadSchema);
          const result = await service.approveDraft(draftId, payload);
          return sendJson(res, 200, {
            ...result,
            localOnlyNotice:
              'Draft approved locally in SQLite only. No email was sent and no Gmail draft was created.',
          });
        }

        const draftRejectMatch = /^\/api\/drafts\/([^/]+)\/reject$/.exec(pathname);
        if (method === 'POST' && draftRejectMatch) {
          const draftId = decodeSafePathSegment(draftRejectMatch[1]);
          const payload = await readStrictJsonBody(req, RejectDraftPayloadSchema);
          return sendJson(res, 200, await service.rejectDraft(draftId, payload));
        }

        const draftEditMatch = /^\/api\/drafts\/([^/]+)\/edit$/.exec(pathname);
        if (method === 'POST' && draftEditMatch) {
          const draftId = decodeSafePathSegment(draftEditMatch[1]);
          const payload = await readStrictJsonBody(req, EditDraftPayloadSchema);
          const bundle = await service.editDraft(draftId, payload);
          return sendJson(res, 200, {
            bundle,
            localOnlyNotice:
              'Edited reply saved as a new local version pending your review and approval. Nothing was sent.',
          });
        }

        const draftReviseMatch = /^\/api\/drafts\/([^/]+)\/revise$/.exec(pathname);
        if (method === 'POST' && draftReviseMatch) {
          const draftId = decodeSafePathSegment(draftReviseMatch[1]);
          const payload = await readStrictJsonBody(req, RequestRevisionPayloadSchema);
          return sendJson(res, 200, await service.requestAndOptionallyGenerateRevision(draftId, payload));
        }

        const draftGenRevMatch = /^\/api\/drafts\/([^/]+)\/generate-revision$/.exec(pathname);
        if (method === 'POST' && draftGenRevMatch) {
          const draftId = decodeSafePathSegment(draftGenRevMatch[1]);
          await readStrictJsonBody(req, EmptyObjectPayloadSchema);
          const outcome = await service.generateRevisionForDraft(draftId);
          return sendJson(res, outcome.outcome === 'created' ? 201 : 200, outcome);
        }

        if (method === 'GET' && pathname === '/api/approvals') {
          const limitParam = Number(url.searchParams.get('limit') ?? '150');
          const items = service.listApprovalHistory(Number.isFinite(limitParam) ? limitParam : 150);
          return sendJson(res, 200, { items, total: items.length });
        }

        if (method === 'GET' && pathname === '/api/audit-logs') {
          const rawScope = (url.searchParams.get('scope') ?? 'all').trim().toLowerCase();
          if (!ALLOWED_AUDIT_SCOPES.has(rawScope)) {
            throw new HttpRequestError(400, 'INVALID_SCOPE', `Unsupported audit scope "${rawScope}".`);
          }
          const limitParam = Number(url.searchParams.get('limit') ?? '150');
          const items = service.listAuditLogs({
            scope: rawScope as AuditLogScope,
            eventType: url.searchParams.get('eventType') ?? undefined,
            limit: Number.isFinite(limitParam) ? limitParam : 150,
          });
          return sendJson(res, 200, { items, total: items.length });
        }

        if (method === 'GET' && pathname === '/api/settings') {
          return sendJson(res, 200, await service.getSettings());
        }

        return sendError(res, 404, 'NOT_FOUND', `Unknown API route "${pathname}".`);
      }

      // 5. Strict allowlisted static asset serving (prevent path traversal & arbitrary file reads)
      if (pathname === '/favicon.ico') {
        applyCommonSecurityHeaders(res, false);
        res.statusCode = 204;
        res.end();
        return;
      }

      const asset = STATIC_ALLOWLIST[pathname];
      if (!asset) {
        return sendError(res, 404, 'NOT_FOUND', 'Resource not found.');
      }

      const resolvedFile = path.resolve(publicDir, asset.file);
      const canonicalPrefix = publicDir.endsWith(path.sep) ? publicDir : publicDir + path.sep;
      if (!resolvedFile.startsWith(canonicalPrefix)) {
        return sendError(res, 403, 'FORBIDDEN_PATH', 'Resolved asset path escapes static directory.');
      }

      const content = fs.readFileSync(resolvedFile);
      applyCommonSecurityHeaders(res, false);
      res.statusCode = 200;
      res.setHeader('Content-Type', asset.contentType);
      res.setHeader('Content-Length', content.length);
      if (method === 'HEAD') {
        res.end();
      } else {
        res.end(content);
      }
    } catch (err) {
      const mapped = mapDomainError(err);
      if (!res.headersSent) {
        sendError(res, mapped.statusCode, mapped.code, mapped.message, mapped.details);
      } else {
        res.end();
      }
    }
  });

  // Seed offline mock snapshots ONCE at startup (never on GET; skipped for live providers)
  await service.ensureInitialMockSnapshotIfConfigured();

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(requestedPort, bindHost);
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to determine bound TCP address for dashboard server.');
  }
  if (addr.address !== DASHBOARD_BIND_HOST) {
    server.close();
    throw new Error(`Dashboard server bound to unexpected address "${addr.address}".`);
  }

  const boundPort = addr.port;
  activePort = boundPort;
  return {
    host: DASHBOARD_BIND_HOST,
    port: boundPort,
    url: `http://${DASHBOARD_BIND_HOST}:${boundPort}`,
    server,
    service,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      if (ownsService) {
        service.close();
      }
    },
  };
}
