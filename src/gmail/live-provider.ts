/**
 * Strictly READ-ONLY live Google Gmail REST API v1 provider.
 *
 * Security & operational invariants:
 *  - Uses ONLY HTTP GET endpoints under `https://gmail.googleapis.com/gmail/v1/users/me`:
 *      * GET /profile
 *      * GET /messages
 *      * GET /messages/{id}?format=full
 *      * GET /threads/{id}?format=full
 *      * GET /history?startHistoryId=...
 *  - ZERO write, send, draft-create, modify, archive, label, or delete methods.
 *  - Requires `https://www.googleapis.com/auth/gmail.readonly` only.
 *  - On HTTP 401, triggers ONE single-flight OAuth token refresh and retries once.
 *  - Retries transient errors (429, 403 rateLimitExceeded, 5xx, timeout) with bounded
 *    exponential backoff.
 *  - Never logs or includes raw access tokens in error messages.
 */
import { redactSensitiveText } from '../persistence/redact';
import { GmailProviderError } from './errors';
import { GMAIL_READONLY_SCOPE, type GmailAuthStatus } from './oauth';
import type {
  GmailListMessagesParams,
  GmailMailboxProvider,
  GmailRequestOptions,
} from './types';

export const GMAIL_API_V1_BASE_URL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const SAFE_GMAIL_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
const SAFE_HISTORY_ID_RE = /^[0-9]{1,32}$/;

export interface LiveGmailAccessTokenSupplier {
  getValidAccessToken(): Promise<string>;
  refreshAccessToken(): Promise<GmailAuthStatus>;
}

export interface LiveGmailHistoryListParams {
  startHistoryId: string;
  labelId?: string;
  pageToken?: string;
  maxResults?: number;
}

export interface LiveGmailHistoryResult {
  /** True when Gmail returned HTTP 404 (historyId expired/too old — caller must run full sync). */
  expired: boolean;
  historyId: string | null;
  addedMessageIds: string[];
  deletedMessageIds: string[];
  labelChangedMessageIds: string[];
  nextPageToken: string | null;
}

export interface LiveGmailMailboxProviderOptions {
  tokenSupplier: LiveGmailAccessTokenSupplier;
  fetchImpl?: typeof fetch;
  /** Override strictly for unit tests; defaults to Google Gmail API v1 endpoint. */
  apiBaseUrl?: string;
  requestTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxBackoffMs?: number;
}

interface GoogleApiErrorEnvelope {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    errors?: Array<{ reason?: string; message?: string }>;
  };
}

interface RawGmailHistoryResponse {
  history?: Array<{
    id?: string;
    messagesAdded?: Array<{ message?: { id?: string } }>;
    messagesDeleted?: Array<{ message?: { id?: string } }>;
    labelsAdded?: Array<{ message?: { id?: string } }>;
    labelsRemoved?: Array<{ message?: { id?: string } }>;
  }>;
  nextPageToken?: string;
  historyId?: string;
}

function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const trimmed = headerVal.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.floor(seconds * 1_000), 10_000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(delta, 10_000);
  }
  return undefined;
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new GmailProviderError({
      code: 'TIMEOUT',
      providerName: 'gmail-api-v1',
      message: 'Gmail API request was aborted.',
    });
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new GmailProviderError({
          code: 'TIMEOUT',
          providerName: 'gmail-api-v1',
          message: 'Gmail API request was aborted.',
        }),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function assertSafeGmailId(id: string, kind: 'messageId' | 'threadId'): string {
  const clean = id.trim();
  if (!SAFE_GMAIL_ID_RE.test(clean)) {
    throw new GmailProviderError({
      code: 'INVALID_RESPONSE',
      providerName: 'gmail-api-v1',
      message: `Invalid Gmail ${kind} format.`,
      retryable: false,
    });
  }
  return clean;
}

export class LiveGmailMailboxProvider implements GmailMailboxProvider {
  readonly name = 'gmail-api-v1';
  readonly mode = 'live' as const;
  readonly capabilities = {
    readOnly: true as const,
    scopes: [GMAIL_READONLY_SCOPE] as const,
  };

  private readonly tokenSupplier: LiveGmailAccessTokenSupplier;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBaseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxBackoffMs: number;

  constructor(opts: LiveGmailMailboxProviderOptions) {
    this.tokenSupplier = opts.tokenSupplier;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.apiBaseUrl = (opts.apiBaseUrl ?? GMAIL_API_V1_BASE_URL).replace(/\/+$/, '');
    this.requestTimeoutMs = Math.min(Math.max(opts.requestTimeoutMs ?? 15_000, 500), 60_000);
    this.maxRetries = Math.min(Math.max(opts.maxRetries ?? 2, 0), 4);
    this.retryBaseDelayMs = Math.min(Math.max(opts.retryBaseDelayMs ?? 150, 10), 2_000);
    this.maxBackoffMs = Math.min(Math.max(opts.maxBackoffMs ?? 3_000, 100), 15_000);
  }

  private scrubToken(message: string, token: string): string {
    const withoutToken = token ? message.split(token).join('[REDACTED_TOKEN]') : message;
    return redactSensitiveText(withoutToken, 240);
  }

  private mapHttpError(
    status: number,
    rawBody: string,
    headers: Headers,
    token: string,
    context: 'profile' | 'messages_list' | 'message_get' | 'thread_get' | 'history_list',
  ): GmailProviderError {
    let parsed: GoogleApiErrorEnvelope | null = null;
    try {
      parsed = JSON.parse(rawBody) as GoogleApiErrorEnvelope;
    } catch {
      /* non-JSON body */
    }
    const reasons = (parsed?.error?.errors ?? []).map((e) => (e.reason ?? '').toLowerCase());
    const apiMessage = parsed?.error?.message
      ? this.scrubToken(parsed.error.message, token)
      : `Gmail API returned HTTP ${status}.`;

    if (status === 401) {
      return new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: this.name,
        statusCode: 401,
        retryable: false,
        message: 'Gmail authorization expired or was rejected. Please reconnect Gmail.',
      });
    }

    if (status === 429) {
      return new GmailProviderError({
        code: 'RATE_LIMITED',
        providerName: this.name,
        statusCode: 429,
        retryAfterMs: parseRetryAfterMs(headers.get('retry-after')),
        message: 'Gmail API rate limit reached. Please try again shortly.',
      });
    }

    if (status === 403) {
      const isQuota = reasons.some(
        (r) =>
          r.includes('ratelimitexceeded') ||
          r.includes('userratelimitexceeded') ||
          r.includes('quotaexceeded') ||
          r.includes('dailylimitexceeded'),
      );
      if (isQuota) {
        return new GmailProviderError({
          code: 'RATE_LIMITED',
          providerName: this.name,
          statusCode: 403,
          retryAfterMs: parseRetryAfterMs(headers.get('retry-after')),
          message: 'Gmail API quota or rate limit exceeded. Please wait before syncing again.',
        });
      }
      return new GmailProviderError({
        code: 'PERMISSION_DENIED',
        providerName: this.name,
        statusCode: 403,
        retryable: false,
        message: `Gmail read permission was denied (${apiMessage}).`,
      });
    }

    if (status === 404) {
      return new GmailProviderError({
        code: 'MESSAGE_NOT_FOUND',
        providerName: this.name,
        statusCode: 404,
        retryable: false,
        message:
          context === 'thread_get'
            ? 'Requested Gmail conversation thread was not found.'
            : 'Requested Gmail message was not found.',
      });
    }

    if (status >= 500) {
      return new GmailProviderError({
        code: 'SERVICE_UNAVAILABLE',
        providerName: this.name,
        statusCode: status,
        message: `Gmail service is temporarily unavailable (HTTP ${status}).`,
      });
    }

    return new GmailProviderError({
      code: 'INVALID_RESPONSE',
      providerName: this.name,
      statusCode: status,
      retryable: false,
      message: `Gmail API request failed (HTTP ${status}): ${apiMessage}`,
    });
  }

  private async executeGetJson(
    pathAndQuery: string,
    context: 'profile' | 'messages_list' | 'message_get' | 'thread_get' | 'history_list',
    options?: GmailRequestOptions,
    allowNotFoundNull = false,
  ): Promise<unknown> {
    const url = `${this.apiBaseUrl}${pathAndQuery}`;
    let attemptedRefresh = false;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const token = await this.tokenSupplier.getValidAccessToken();
      const controller = new AbortController();
      const onOuterAbort = () => controller.abort();
      if (options?.signal) {
        if (options.signal.aborted) {
          throw new GmailProviderError({
            code: 'TIMEOUT',
            providerName: this.name,
            message: 'Gmail API request was aborted.',
          });
        }
        options.signal.addEventListener('abort', onOuterAbort, { once: true });
      }

      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      timer.unref();

      let res: Response;
      try {
        // Strictly HTTP GET only — read-only invariant.
        res = await this.fetchImpl(url, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
          },
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onOuterAbort);

        const isAbort = controller.signal.aborted;
        const providerErr = new GmailProviderError({
          code: isAbort ? 'TIMEOUT' : 'SERVICE_UNAVAILABLE',
          providerName: this.name,
          message: isAbort
            ? `Gmail API request timed out after ${this.requestTimeoutMs}ms.`
            : `Network error calling Gmail API: ${this.scrubToken(err instanceof Error ? err.message : String(err), token)}`,
        });

        if (attempt < this.maxRetries && !options?.signal?.aborted) {
          const delay = Math.min(this.retryBaseDelayMs * 2 ** attempt, this.maxBackoffMs);
          await sleep(delay, options?.signal);
          continue;
        }
        throw providerErr;
      } finally {
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onOuterAbort);
      }

      if (res.status === 404 && allowNotFoundNull) {
        return null;
      }

      if (res.status === 401 && !attemptedRefresh) {
        attemptedRefresh = true;
        await this.tokenSupplier.refreshAccessToken();
        // Retry immediately with refreshed token (does not consume transient retry budget)
        attempt -= 1;
        continue;
      }

      const rawText = await res.text();
      if (!res.ok) {
        const mapped = this.mapHttpError(res.status, rawText, res.headers, token, context);
        if (mapped.retryable && attempt < this.maxRetries) {
          const delay = Math.min(
            mapped.retryAfterMs ?? this.retryBaseDelayMs * 2 ** attempt,
            this.maxBackoffMs,
          );
          await sleep(delay, options?.signal);
          continue;
        }
        throw mapped;
      }

      try {
        return JSON.parse(rawText) as unknown;
      } catch {
        throw new GmailProviderError({
          code: 'INVALID_RESPONSE',
          providerName: this.name,
          retryable: false,
          message: 'Gmail API returned malformed JSON response.',
        });
      }
    }

    throw new GmailProviderError({
      code: 'SERVICE_UNAVAILABLE',
      providerName: this.name,
      message: 'Gmail API request failed after retries.',
    });
  }

  async getMailboxMetadata(options?: GmailRequestOptions): Promise<unknown> {
    return this.executeGetJson('/profile', 'profile', options);
  }

  async listMessages(
    params: GmailListMessagesParams = {},
    options?: GmailRequestOptions,
  ): Promise<unknown> {
    const query = new URLSearchParams();
    if (params.maxResults !== undefined) {
      const bounded = Math.min(Math.max(Math.floor(params.maxResults), 1), 500);
      query.set('maxResults', String(bounded));
    }
    if (params.pageToken) {
      query.set('pageToken', params.pageToken);
    }
    if (params.labelIds && params.labelIds.length > 0) {
      for (const labelId of params.labelIds) {
        if (labelId.trim()) query.append('labelIds', labelId.trim());
      }
    }
    if (params.query?.trim()) {
      query.set('q', params.query.trim());
    }
    if (params.includeSpamTrash === true) {
      query.set('includeSpamTrash', 'true');
    }
    const qs = query.toString();
    return this.executeGetJson(qs ? `/messages?${qs}` : '/messages', 'messages_list', options);
  }

  async getMessage(messageId: string, options?: GmailRequestOptions): Promise<unknown> {
    const safeId = assertSafeGmailId(messageId, 'messageId');
    return this.executeGetJson(`/messages/${encodeURIComponent(safeId)}?format=full`, 'message_get', options);
  }

  async getThread(threadId: string, options?: GmailRequestOptions): Promise<unknown> {
    const safeId = assertSafeGmailId(threadId, 'threadId');
    return this.executeGetJson(`/threads/${encodeURIComponent(safeId)}?format=full`, 'thread_get', options);
  }

  /**
   * Read-only incremental sync via Gmail `users.history.list`.
   * Per official Gmail API v1 documentation, HTTP 404 indicates `startHistoryId`
   * is expired/out of range and the caller must fall back to a bounded full sync.
   */
  async listHistory(
    params: LiveGmailHistoryListParams,
    options?: GmailRequestOptions,
  ): Promise<LiveGmailHistoryResult> {
    const startId = params.startHistoryId.trim();
    if (!SAFE_HISTORY_ID_RE.test(startId)) {
      return {
        expired: true,
        historyId: null,
        addedMessageIds: [],
        deletedMessageIds: [],
        labelChangedMessageIds: [],
        nextPageToken: null,
      };
    }

    const query = new URLSearchParams();
    query.set('startHistoryId', startId);
    query.append('historyTypes', 'messageAdded');
    query.append('historyTypes', 'messageDeleted');
    query.append('historyTypes', 'labelAdded');
    query.append('historyTypes', 'labelRemoved');
    if (params.labelId?.trim()) {
      query.set('labelId', params.labelId.trim());
    }
    if (params.pageToken) {
      query.set('pageToken', params.pageToken);
    }
    if (params.maxResults !== undefined) {
      query.set('maxResults', String(Math.min(Math.max(Math.floor(params.maxResults), 1), 500)));
    }

    const raw = await this.executeGetJson(`/history?${query.toString()}`, 'history_list', options, true);
    if (raw === null) {
      return {
        expired: true,
        historyId: null,
        addedMessageIds: [],
        deletedMessageIds: [],
        labelChangedMessageIds: [],
        nextPageToken: null,
      };
    }

    const body = raw as RawGmailHistoryResponse;
    const added = new Set<string>();
    const deleted = new Set<string>();
    const labelChanged = new Set<string>();

    for (const record of body.history ?? []) {
      for (const item of record.messagesAdded ?? []) {
        if (item.message?.id && SAFE_GMAIL_ID_RE.test(item.message.id)) {
          added.add(item.message.id);
        }
      }
      for (const item of record.messagesDeleted ?? []) {
        if (item.message?.id && SAFE_GMAIL_ID_RE.test(item.message.id)) {
          deleted.add(item.message.id);
        }
      }
      for (const item of record.labelsAdded ?? []) {
        if (item.message?.id && SAFE_GMAIL_ID_RE.test(item.message.id)) {
          labelChanged.add(item.message.id);
        }
      }
      for (const item of record.labelsRemoved ?? []) {
        if (item.message?.id && SAFE_GMAIL_ID_RE.test(item.message.id)) {
          labelChanged.add(item.message.id);
        }
      }
    }

    // If a message was added and then deleted in the same window, keep it in deleted only
    for (const delId of deleted) {
      added.delete(delId);
      labelChanged.delete(delId);
    }

    return {
      expired: false,
      historyId: typeof body.historyId === 'string' && body.historyId.trim() ? body.historyId.trim() : null,
      addedMessageIds: [...added],
      deletedMessageIds: [...deleted],
      labelChangedMessageIds: [...labelChanged],
      nextPageToken: typeof body.nextPageToken === 'string' && body.nextPageToken.trim() ? body.nextPageToken.trim() : null,
    };
  }
}

export function isLiveGmailMailboxProvider(
  provider: GmailMailboxProvider,
): provider is LiveGmailMailboxProvider {
  return provider instanceof LiveGmailMailboxProvider;
}
