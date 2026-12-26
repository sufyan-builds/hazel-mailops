/**
 * Local Operations Dashboard Service.
 *
 * Thin, zero-duplication orchestration layer over existing Hazel MailOps services:
 *  - `SqliteMailOpsStore` (single SQLite DB + unified audit log)
 *  - `SqliteMailboxSnapshotStore` (account-isolated persistent mailbox & AI snapshots — ZERO provider calls on GET!)
 *  - `SqliteExternalDraftLedger` (atomic pre-write approval revalidation & external-sync idempotency ledger)
 *  - `EmailOperationsPipeline` (HazelJS AgentRuntime + deterministic policy gate)
 *  - `GmailMailboxService` + `MockGmailProvider` or strictly read-only `LiveGmailMailboxProvider`
 *  - `EmailIntelligenceService` + `MockEmailIntelligenceProvider` or `GeminiEmailIntelligenceProvider`
 *  - `EmailDraftingService` (strict draft validation, versioning, and explicit human approval)
 *
 * Performance & Security Invariants:
 *  - Dashboard `GET` endpoints read strictly from persisted SQLite snapshots and NEVER
 *    invoke `GmailMailboxProvider` or `EmailIntelligenceProvider`.
 *  - Live Gmail synchronization NEVER automatically triggers Gemini across the inbox;
 *    real emails are analyzed ONLY on explicit user request (`analyzeInboxMessage` / `generateDraftForMessage`).
 *  - Strict account/tenant isolation prevents cross-account or mock/live snapshot leakage.
 *  - Runtime safety configuration (`DRY_RUN`, `ALLOW_EXTERNAL_WRITES`, `allowEmailSending: false`)
 *    is loaded centrally and surfaced truthfully.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  EmailIntelligenceService,
  mapIntelligenceToTriageRecommendation,
} from '../ai/intelligence-service';
import { MeteredEmailIntelligenceProvider, type AiMetricsSummary } from '../ai/metered-provider';
import { createAiProviderFromConfig, describeAiProviderStatus } from '../ai/provider-factory';
import type {
  EmailIntelligenceConfig,
  EmailIntelligenceOutcome,
  EmailIntelligenceProvider,
} from '../ai/types';
import type { ApprovalProvider } from '../approval/approval';
import { loadRuntimeConfig, RuntimeSafetyGuardError, type RuntimeSafetyConfig } from '../config/runtime-config';
import { extractEmailSignals } from '../context/email-intelligence-extractor';
import { retrieveRelatedEmailContext, type RelatedContextSnippet } from '../context/related-context';
import { EmailDraftingService } from '../drafts/draft-service';
import { isValidHumanActor } from '../drafts/validation';
import {
  SqliteExternalDraftLedger,
  toExternalDraftStatusSummary,
} from '../drafts/external-draft-ledger';
import {
  DraftWorkflowError,
  type DraftTone,
  type DraftDecisionHistoryEntry,
  type DraftStatus,
  type DraftThreadContextMessage,
  type GenerateDraftOutcome,
} from '../drafts/types';
import { GmailProviderError, normalizeProviderError } from '../gmail/errors';
import { isLiveGmailMailboxProvider } from '../gmail/live-provider';
import { GmailMailboxService } from '../gmail/mailbox-service';
import type {
  GmailAuthStatus,
  GmailDisconnectResult,
  GmailOAuthAuthorizer,
  GmailTokenStore,
} from '../gmail/oauth';
import { createGmailRuntime } from '../gmail/provider-factory';
import type {
  GmailMailboxMetadata,
  GmailMailboxProvider,
  GmailSyncResult,
  NormalizedGmailMessage,
} from '../gmail/types';
import {
  SqliteFollowUpStore,
  type FollowUpStatus,
  type PersistedFollowUpState,
} from '../persistence/followup-store';
import {
  DEFAULT_ACCOUNT_KEY,
  SqliteMailboxSnapshotStore,
  type PersistedMailboxSyncState,
} from '../persistence/mailbox-snapshot-store';
import {
  computeContentHash,
  computeIdempotencyKey,
  redactErrorMessage,
  redactSensitiveText,
} from '../persistence/redact';
import { DEFAULT_DB_PATH, SqliteMailOpsStore } from '../persistence/sqlite-store';
import type { AuditEvent, AuditEventType } from '../persistence/types';
import { EmailOperationsPipeline } from '../pipeline/pipeline';
import {
  createMailOpsGatekeeper,
  executeGovernedDashboardTool,
  GatekeeperDeniedError,
  GatekeeperExecutionError,
  simulateDashboardPolicy,
  type MailOpsGatekeeperBundle,
} from '../policy/hazel-gatekeeper';
import { scanForInjection } from '../policy/injection';
import { buildDailyBriefing, inferSelfAddresses, type DailyBriefing } from '../inbox/attention';
import { extractCommitments, type Commitment, type CommitmentAdjuster, type InboxMessage } from '../inbox/commitments';
import { answerMailboxQuestion, type MailboxAnswer } from '../inbox/mailbox-search';
import { buildThreadTimeline, type TimelineEntry } from '../inbox/timeline';
import {
  applyCommitmentCorrections,
  FeedbackError,
  SqliteFeedbackStore,
  summarizeFeedback,
  type FeedbackRecord,
  type FeedbackSuggestion,
} from '../persistence/feedback-store';
import { evaluateAction } from '../policy/policy-gate';
import type {
  AuditLogScope,
  DashboardAiAnalysisItem,
  DashboardDraftDetailResponse,
  DashboardDraftSummary,
  DashboardFollowUpItem,
  DashboardInboxItem,
  DashboardMessageDetailResponse,
  DashboardOverviewResponse,
  DashboardSettingsResponse,
} from './types';

const AI_ADVISORY_NOTICE =
  'AI analysis is advisory only — recommendations never authorize actions or bypass human approval.';
const LOCAL_DRAFT_NOTICE =
  'Locally persisted draft ONLY. Approving records an immutable local decision and never writes to Gmail or sends an email.';
const UNAUTHENTICATED_LIVE_ACCOUNT_KEY = 'gmail:unauthenticated';
const LIVE_MESSAGE_FETCH_CONCURRENCY = 4;
const DEFAULT_LIVE_AUTO_ANALYZE_BATCH = 10;
const MAX_DISPLAY_BODY_CHARS = 20_000;
const MAX_THREADS_HYDRATED_PER_SYNC = 10;

/**
 * Pipeline approval provider used during dashboard mock-inbox sync.
 * Never auto-approves outward-facing actions; replies are always deferred to explicit
 * human review in the Draft Review workspace.
 */
class DeferredDashboardApprovalProvider implements ApprovalProvider {
  readonly reviewerLabel = 'dashboard-deferred-to-draft-review';

  async request(): Promise<'rejected'> {
    return 'rejected';
  }
}

function formatSafeDbLocation(dbPath: string): string {
  if (dbPath === ':memory:') return 'In-memory SQLite (:memory:)';
  const resolved = path.resolve(dbPath);
  const rel = path.relative(process.cwd(), resolved);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, '/');
  }
  return `${path.basename(resolved)} (local SQLite file)`;
}

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(process.cwd(), 'package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below */
  }
  return '1.0.0';
}

function matchesAuditScope(eventType: AuditEventType, scope: AuditLogScope): boolean {
  if (scope === 'all') return true;
  if (scope === 'mailbox') return eventType.startsWith('gmail_');
  if (scope === 'ai') return eventType.startsWith('ai_');
  if (scope === 'draft') return eventType.startsWith('draft_');
  if (scope === 'approval') {
    return (
      eventType.startsWith('approval_') ||
      eventType === 'draft_approved' ||
      eventType === 'draft_rejected' ||
      eventType === 'draft_revision_requested' ||
      eventType === 'draft_approval_blocked' ||
      eventType.startsWith('draft_external_')
    );
  }
  if (scope === 'policy') {
    return (
      eventType === 'policy_decision_produced' ||
      eventType === 'processing_blocked' ||
      eventType.startsWith('gatekeeper_')
    );
  }
  if (scope === 'errors') {
    return (
      eventType.endsWith('_failed') ||
      eventType === 'gmail_provider_error' ||
      eventType === 'ai_analysis_rejected' ||
      eventType === 'draft_approval_blocked' ||
      eventType === 'draft_external_claim_blocked' ||
      eventType === 'draft_external_sync_uncertain' ||
      eventType === 'gatekeeper_denied'
    );
  }
  return true;
}

function fallbackNotAnalyzedOutcome(): EmailIntelligenceOutcome {
  return {
    status: 'failed',
    error: 'This email has not been analyzed yet. Click "Analyze This Email" to ask Hazel for a summary and suggestions.',
    timedOut: false,
    providerName: 'not-analyzed',
    processingTimeMs: 0,
    reviewRequired: true,
    reviewReasons: ['This email has not been analyzed yet.'],
  };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

export interface DashboardServiceOptions {
  /** Path to SQLite file or `:memory:`. Ignored if `store` is injected. */
  dbPath?: string;
  /** Optional injected store (caller owns lifecycle if provided). */
  store?: SqliteMailOpsStore;
  /** Optional injected Gmail provider (mock or live; used in tests). */
  gmailProvider?: GmailMailboxProvider;
  /** Optional injected Gmail OAuth authorizer (used in tests). */
  gmailOAuth?: GmailOAuthAuthorizer;
  /** Optional active localhost OAuth callback URI. */
  callbackUri?: string;
  /** Optional injected encrypted/memory token store (used in tests). */
  tokenStore?: GmailTokenStore;
  /** Optional injected fetch implementation for Gmail OAuth/API (used in tests). */
  gmailFetchImpl?: typeof fetch;
  /** Optional injected AI provider (defaults to runtimeConfig.aiProvider: mock or gemini). */
  aiProvider?: EmailIntelligenceProvider;
  /** Optional AI intelligence config overrides. */
  aiConfig?: Partial<EmailIntelligenceConfig>;
  /** Optional validated runtime safety config (defaults to `loadRuntimeConfig()`). */
  runtimeConfig?: RuntimeSafetyConfig;
  /** Optional injected Gatekeeper bundle (primarily for deterministic/failure tests). */
  gatekeeperBundle?: MailOpsGatekeeperBundle;
  /**
   * When true (default in offline mock mode only), `startDashboardServer` seeds initial
   * SQLite snapshots once if the snapshot table is empty. Set `false` to enforce strictly
   * empty state until explicit `POST /api/inbox/sync` (always `false` for live Gmail mode).
   */
  bootstrapMockSnapshots?: boolean;
}

export class DashboardService {
  readonly store: SqliteMailOpsStore;
  readonly snapshotStore: SqliteMailboxSnapshotStore;
  readonly followUpStore: SqliteFollowUpStore;
  readonly feedbackStore: SqliteFeedbackStore;
  readonly externalDraftLedger: SqliteExternalDraftLedger;
  readonly pipeline: EmailOperationsPipeline;
  readonly mailbox: GmailMailboxService;
  readonly aiProvider: EmailIntelligenceProvider;
  /** Wraps `aiProvider` to record latency/outcome only (no prompts, bodies or keys). */
  private readonly meteredAi: MeteredEmailIntelligenceProvider;
  readonly intelligence: EmailIntelligenceService;
  readonly draftService: EmailDraftingService;
  readonly runtimeConfig: RuntimeSafetyConfig;
  readonly gatekeeperBundle: MailOpsGatekeeperBundle;
  readonly gatekeeper: MailOpsGatekeeperBundle['gatekeeper'];

  private readonly ownsStore: boolean;
  private readonly dbLocationDisplay: string;
  private readonly appVersion: string;
  private readonly bootstrapMockSnapshots: boolean;
  private inFlightSnapshotRefresh: Promise<PersistedMailboxSyncState> | null = null;

  constructor(opts: DashboardServiceOptions = {}) {
    this.runtimeConfig = opts.runtimeConfig ?? loadRuntimeConfig();

    if (opts.store) {
      this.store = opts.store;
      this.ownsStore = false;
      this.dbLocationDisplay = formatSafeDbLocation(opts.dbPath ?? opts.store.dbPath ?? ':memory:');
    } else {
      const targetPath = opts.dbPath?.trim() || DEFAULT_DB_PATH;
      this.store = new SqliteMailOpsStore(targetPath);
      this.ownsStore = true;
      this.dbLocationDisplay = formatSafeDbLocation(targetPath);
    }

    this.snapshotStore = new SqliteMailboxSnapshotStore(this.store);
    this.followUpStore = new SqliteFollowUpStore(this.store);
    this.feedbackStore = new SqliteFeedbackStore(this.store);
    this.externalDraftLedger = new SqliteExternalDraftLedger(this.store);

    this.aiProvider = opts.aiProvider ?? createAiProviderFromConfig(this.runtimeConfig);
    this.meteredAi = new MeteredEmailIntelligenceProvider(this.aiProvider);
    this.intelligence = new EmailIntelligenceService(this.meteredAi, {
      timeoutMs: this.runtimeConfig.aiTimeoutMs,
      reviewConfidenceThreshold: this.runtimeConfig.aiReviewConfidenceThreshold,
      highConfidenceThreshold: this.runtimeConfig.aiHighConfidenceThreshold,
      ...opts.aiConfig,
    });
    this.gatekeeperBundle =
      opts.gatekeeperBundle ??
      createMailOpsGatekeeper({
        store: this.store,
        runtimeConfig: this.runtimeConfig,
      });
    this.gatekeeper = this.gatekeeperBundle.gatekeeper;

    this.pipeline = new EmailOperationsPipeline({
      approval: new DeferredDashboardApprovalProvider(),
      store: this.store,
      intelligence: this.intelligence,
      approvalTimeoutMs: this.runtimeConfig.approvalTimeoutMs,
      runtimeConfig: this.runtimeConfig,
      gatekeeperBundle: this.gatekeeperBundle,
    });

    const gmailRuntime = opts.gmailProvider
      ? {
          provider: opts.gmailProvider,
          oauth: opts.gmailOAuth,
        }
      : createGmailRuntime({
          runtimeConfig: this.runtimeConfig,
          callbackUri: opts.callbackUri,
          tokenStore: opts.tokenStore,
          fetchImpl: opts.gmailFetchImpl,
        });

    this.mailbox = new GmailMailboxService({
      provider: gmailRuntime.provider,
      oauth: opts.gmailOAuth ?? gmailRuntime.oauth,
      pipeline: this.pipeline,
      config: {
        pageSize:
          gmailRuntime.provider.mode === 'live'
            ? Math.min(Math.max(this.runtimeConfig.gmailPageSize, 25), 50)
            : 25,
        maxPages: Math.min(this.runtimeConfig.gmailMaxPages, 10),
        maxMessages: Math.min(this.runtimeConfig.gmailMaxMessages, 100),
        maxBodyChars: MAX_DISPLAY_BODY_CHARS,
        requestTimeoutMs: gmailRuntime.provider.mode === 'live' ? 15_000 : 5_000,
        retryBaseDelayMs: gmailRuntime.provider.mode === 'live' ? 150 : 5,
        ...(gmailRuntime.provider.mode === 'live' ? { labelIds: ['INBOX'] } : {}),
      },
    });

    this.draftService = new EmailDraftingService({
      store: this.store,
      aiProvider: this.meteredAi,
      intelligenceService: this.intelligence,
      draftTimeoutMs: this.runtimeConfig.aiTimeoutMs,
    });

    this.appVersion = readPackageVersion();
    this.bootstrapMockSnapshots =
      opts.bootstrapMockSnapshots !== undefined
        ? opts.bootstrapMockSnapshots && this.mailbox.provider.mode === 'mock'
        : this.mailbox.provider.mode === 'mock';

    // Run startup crash recovery on processing runs, stranded drafts, and stale external draft claims
    this.store.recoverInterruptedRuns();
    this.draftService.recoverIncompleteDrafts();
    this.externalDraftLedger.recoverStaleClaims();
  }

  close(): void {
    if (this.ownsStore) {
      this.store.close();
    }
  }

  private async resolveActiveAccountKey(providedStatus?: GmailAuthStatus): Promise<{
    accountKey: string;
    oauthStatus: GmailAuthStatus;
  }> {
    const oauthStatus = providedStatus ?? (await this.mailbox.getAuthStatus());
    if (this.mailbox.provider.mode === 'mock') {
      return { accountKey: DEFAULT_ACCOUNT_KEY, oauthStatus };
    }
    if (oauthStatus.state === 'authenticated' && oauthStatus.accountKey) {
      return { accountKey: oauthStatus.accountKey, oauthStatus };
    }
    return { accountKey: UNAUTHENTICATED_LIVE_ACCOUNT_KEY, oauthStatus };
  }

  private recordAuditSafe(
    eventType: AuditEventType,
    details: Record<string, unknown>,
    emailId = 'gmail-oauth',
  ): void {
    try {
      this.store.appendAuditEvent({
        runId: `oauth_${randomUUID().slice(0, 12)}`,
        attempt: 1,
        eventType,
        emailId,
        idempotencyKey: null,
        details,
      });
    } catch {
      /* never fail OAuth/UI flow on auxiliary audit write */
    }
  }

  /**
   * Seeds SQLite snapshots ONCE at server startup in offline mock mode if empty.
   * When live Gmail OR live Gemini is active, never makes live API calls on startup.
   */
  async ensureInitialMockSnapshotIfConfigured(): Promise<void> {
    if (!this.bootstrapMockSnapshots) return;
    if (this.snapshotStore.hasMessages(DEFAULT_ACCOUNT_KEY)) return;
    await this.refreshMailboxSnapshot({ analyze: this.aiProvider.mode === 'mock' });
  }

  /* --------------------------------------------------------------------------
   * Gmail OAuth Connect / Callback / Disconnect / Status (strictly read-only)
   * -------------------------------------------------------------------------- */

  async getGmailStatus(): Promise<{
    mode: 'mock' | 'live';
    providerName: string;
    readOnly: true;
    oauthStatus: GmailAuthStatus;
    snapshotStatus: PersistedMailboxSyncState;
  }> {
    const { accountKey, oauthStatus } = await this.resolveActiveAccountKey();
    return {
      mode: this.mailbox.provider.mode,
      providerName: this.mailbox.provider.name,
      readOnly: true,
      oauthStatus,
      snapshotStatus: this.snapshotStore.getSyncState(accountKey),
    };
  }

  async initiateGmailConnect(): Promise<{
    authorizationUrl: string;
    redirectUri: string;
    scopes: readonly string[];
    expiresAtIso: string;
  }> {
    const status = await this.mailbox.getAuthStatus();
    if (this.mailbox.provider.mode !== 'live') {
      throw new GmailProviderError({
        code: 'UNCONFIGURED',
        providerName: this.mailbox.provider.name,
        message:
          'Practice mode is active. Set MAILOPS_GMAIL_PROVIDER=gmail in .env and add credentials.json to connect a real Gmail account.',
      });
    }
    if (!status.configured) {
      throw new GmailProviderError({
        code: 'UNCONFIGURED',
        providerName: this.mailbox.provider.name,
        message:
          status.message ||
          'Google OAuth credentials are not configured yet. Save credentials.json in the project folder and restart Hazel.',
      });
    }
    if (status.redirectUriCompatible === false) {
      throw new GmailProviderError({
        code: 'UNCONFIGURED',
        providerName: this.mailbox.provider.name,
        message:
          status.compatibilityWarning ||
          `Redirect URI ${status.redirectUri ?? ''} is not registered in your Google Cloud OAuth client.`,
      });
    }

    this.recordAuditSafe('gmail_oauth_started', {
      provider: this.mailbox.provider.name,
      clientType: status.clientType ?? 'unknown',
      redirectUri: status.redirectUri ?? '',
      readOnly: true,
    });

    const init = await this.mailbox.oauth.initiateAuthorization();
    return {
      authorizationUrl: init.authorizationUrl,
      redirectUri: status.redirectUri ?? '',
      scopes: init.scopes,
      expiresAtIso: init.expiresAtIso,
    };
  }

  async completeGmailOAuthCallback(input: {
    code?: string | null;
    state?: string | null;
    error?: string | null;
    errorDescription?: string | null;
  }): Promise<
    | { ok: true; status: GmailAuthStatus }
    | { ok: false; code: string; message: string }
  > {
    if (input.error) {
      const safeErr = redactSensitiveText(input.error, 60);
      const userMsg =
        safeErr === 'access_denied'
          ? 'Google sign-in was cancelled. No Gmail access was granted.'
          : `Google sign-in did not complete (${safeErr}).`;
      this.recordAuditSafe('gmail_oauth_failed', {
        reason: safeErr,
      });
      return { ok: false, code: safeErr === 'access_denied' ? 'access_denied' : 'oauth_error', message: userMsg };
    }

    if (!input.code || !input.state) {
      this.recordAuditSafe('gmail_oauth_failed', { reason: 'missing_code_or_state' });
      return {
        ok: false,
        code: 'invalid_callback',
        message: 'OAuth callback was missing required authorization parameters. Please try Connect Gmail again.',
      };
    }

    try {
      const status = await this.mailbox.oauth.handleCallback({
        code: input.code,
        state: input.state,
      });
      this.recordAuditSafe('gmail_oauth_connected', {
        accountEmailMasked: status.accountEmailMasked ?? '(connected)',
        accountKey: status.accountKey ?? 'unknown',
        scopes: status.scopes,
        readOnly: true,
      });
      return { ok: true, status };
    } catch (err) {
      const norm = normalizeProviderError(err, 'gmail-oauth');
      this.recordAuditSafe('gmail_oauth_failed', {
        errorCode: norm.code,
        reason: norm.message,
      });
      const shortCode =
        norm.code === 'PERMISSION_DENIED'
          ? 'scope_rejected'
          : norm.code === 'TIMEOUT'
            ? 'timeout'
            : 'auth_failed';
      return { ok: false, code: shortCode, message: norm.message };
    }
  }

  async disconnectGmail(opts: { clearLocalCache?: boolean } = {}): Promise<{
    disconnect: GmailDisconnectResult;
    oauthStatus: GmailAuthStatus;
    cacheCleared: boolean;
  }> {
    const before = await this.resolveActiveAccountKey();
    const disconnect = await this.mailbox.oauth.disconnect({ revokeRemote: true });

    let cacheCleared = false;
    if (opts.clearLocalCache && before.accountKey.startsWith('gmail:') && before.accountKey !== UNAUTHENTICATED_LIVE_ACCOUNT_KEY) {
      this.snapshotStore.clearAccount(before.accountKey);
      this.followUpStore.clearAccount(before.accountKey);
      cacheCleared = true;
    }

    const oauthStatus = await this.mailbox.getAuthStatus();
    this.recordAuditSafe('gmail_oauth_disconnected', {
      remoteRevocationAttempted: disconnect.remoteRevocationAttempted,
      remoteRevocationSucceeded: disconnect.remoteRevocationSucceeded,
      localTokensCleared: disconnect.localTokensCleared,
      cacheCleared,
    });
    return { disconnect, oauthStatus, cacheCleared };
  }

  /* --------------------------------------------------------------------------
   * Explicit Mailbox Synchronization (Bounded Full + Incremental history.list)
   * -------------------------------------------------------------------------- */

  /**
   * Explicit, bounded, single-flight snapshot synchronization operation.
   * Persists normalized messages, mailbox metadata, pagination cursor, and bounded AI analyses into SQLite.
   *
   * Cost & privacy safeguard:
   *  - NEVER invoked on passive GET requests or dashboard startup for live providers.
   *  - After explicit sync in live mode, analyzes ONLY a bounded, resumable batch of
   *    newly synced / unanalyzed emails (default 10; 0 to skip), prioritizing new & unread
   *    personal emails first and never re-analyzing already cached emails.
   */
  async refreshMailboxSnapshot(
    opts: {
      analyze?: boolean;
      analyzeBatchLimit?: number;
      forceReanalyze?: boolean;
      fullSync?: boolean;
      loadMore?: boolean;
    } = {},
  ): Promise<PersistedMailboxSyncState> {
    if (this.inFlightSnapshotRefresh) {
      return this.inFlightSnapshotRefresh;
    }

    const run = this.executeSnapshotRefresh(opts).finally(() => {
      this.inFlightSnapshotRefresh = null;
    });
    this.inFlightSnapshotRefresh = run;
    return run;
  }

  private rankUnanalyzedPriority(msg: NormalizedGmailMessage, newlyFetchedIds: ReadonlySet<string>): number {
    if (newlyFetchedIds.has(msg.id)) return 0;
    const isPromoOrSocial =
      msg.labels.includes('CATEGORY_PROMOTIONS') || msg.labels.includes('CATEGORY_SOCIAL');
    if (msg.isUnread && !isPromoOrSocial) return 1;
    if (msg.isUnread) return 2;
    if (!isPromoOrSocial) return 3;
    return 4;
  }

  private async runBoundedAiAnalysisBatch(params: {
    accountKey: string;
    syncId: string;
    limit: number;
    newlyFetchedIds?: ReadonlySet<string>;
    forceReanalyze?: boolean;
  }): Promise<{
    analyzedCount: number;
    skippedCached: number;
    failedCount: number;
    rateLimited: boolean;
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
  }> {
    if (params.limit <= 0) {
      return {
        analyzedCount: 0,
        skippedCached: 0,
        failedCount: 0,
        rateLimited: false,
        lastErrorCode: null,
        lastErrorMessage: null,
      };
    }

    const allMessages = this.snapshotStore
      .listMessages(500, params.accountKey)
      .filter((m) => this.mailbox.provider.mode !== 'live' || m.labels.length === 0 || m.labels.includes('INBOX'));
    const existingAnalyses = this.snapshotStore.listAnalysesMap(params.accountKey);
    const preferred = params.newlyFetchedIds ?? new Set<string>();

    let skippedCached = 0;
    const candidates: NormalizedGmailMessage[] = [];
    for (const msg of allMessages) {
      const contentHash = computeContentHash(msg);
      const existing = existingAnalyses.get(msg.id);
      if (
        !params.forceReanalyze &&
        existing &&
        existing.contentHash === contentHash &&
        existing.outcome.status !== 'failed'
      ) {
        skippedCached++;
        continue;
      }
      candidates.push(msg);
    }

    candidates.sort((a, b) => {
      const rankDiff = this.rankUnanalyzedPriority(a, preferred) - this.rankUnanalyzedPriority(b, preferred);
      if (rankDiff !== 0) return rankDiff;
      return (b.receivedAt ?? '').localeCompare(a.receivedAt ?? '');
    });

    const batch = candidates.slice(0, params.limit);
    let analyzedCount = 0;
    let failedCount = 0;
    let rateLimited = false;
    let lastErrorCode: string | null = null;
    let lastErrorMessage: string | null = null;

    const concurrency =
      this.aiProvider.mode === 'live'
        ? Math.min(Math.max(this.runtimeConfig.geminiMaxConcurrency, 1), 2)
        : 1;

    await mapWithConcurrency(batch, concurrency, async (msg) => {
      if (rateLimited) return;
      const contentHash = computeContentHash(msg);
      const idempotencyKey = computeIdempotencyKey(msg);
      try {
        const outcome = await executeGovernedDashboardTool({
          bundle: this.gatekeeperBundle,
          toolName: 'analyze_inbox_message',
          classification: 'read',
          riskLevel: 'low',
          runId: `${params.syncId}-${msg.id}`,
          input: { messageId: msg.id, force: params.forceReanalyze === true },
          metadata: {
            emailId: msg.id,
            idempotencyKey,
            target: 'local_only',
          },
          execute: async () => this.intelligence.analyze(msg, `${params.syncId}-${msg.id}`),
        });
        const scan = scanForInjection(msg.subject, msg.body, msg.from);
        const warnings = [
          ...scan.matches,
          ...(outcome.status === 'rejected_security'
            ? outcome.matches.filter((m) => !scan.matches.includes(m))
            : []),
        ];
        this.snapshotStore.upsertAnalysis(msg.id, contentHash, outcome, warnings, params.accountKey);
        if (outcome.status === 'failed') {
          failedCount++;
          lastErrorCode = outcome.timedOut ? 'AI_TIMEOUT' : 'AI_PROVIDER_ERROR';
          lastErrorMessage = outcome.error;
          if (/rate limit|quota|429/i.test(outcome.error)) {
            rateLimited = true;
          }
        } else {
          analyzedCount++;
        }
      } catch (err) {
        failedCount++;
        lastErrorCode = err instanceof GatekeeperDeniedError ? err.code : 'AI_PROVIDER_ERROR';
        lastErrorMessage = redactErrorMessage(err, 220);
        if (/rate limit|quota|429/i.test(lastErrorMessage)) {
          rateLimited = true;
        }
      }
    });

    return {
      analyzedCount,
      skippedCached,
      failedCount,
      rateLimited,
      lastErrorCode,
      lastErrorMessage,
    };
  }

  private async executeSnapshotRefresh(opts: {
    analyze?: boolean;
    analyzeBatchLimit?: number;
    forceReanalyze?: boolean;
    fullSync?: boolean;
    loadMore?: boolean;
  }): Promise<PersistedMailboxSyncState> {
    const { accountKey, oauthStatus } = await this.resolveActiveAccountKey();
    if (this.mailbox.provider.mode === 'live' && oauthStatus.state !== 'authenticated') {
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: this.mailbox.provider.name,
        message:
          oauthStatus.message ||
          'Gmail is not connected yet. Click "Connect Gmail" in Settings first.',
      });
    }

    const syncId = `snap_${randomUUID().slice(0, 12)}`;
    const startedAt = new Date().toISOString();
    const prevSyncState = this.snapshotStore.getSyncState(accountKey);
    const scopeLabel =
      this.mailbox.provider.mode === 'live'
        ? 'Recent Inbox (INBOX)'
        : 'Sample Inbox (offline practice)';

    const isMockAi = this.aiProvider.mode === 'mock';
    const analyzeLimit =
      opts.analyze === false
        ? 0
        : opts.analyzeBatchLimit !== undefined
          ? opts.analyzeBatchLimit
          : opts.analyze === true
            ? isMockAi
              ? 500
              : DEFAULT_LIVE_AUTO_ANALYZE_BATCH
            : isMockAi && this.mailbox.provider.mode === 'mock'
              ? 500
              : DEFAULT_LIVE_AUTO_ANALYZE_BATCH;

    this.snapshotStore.saveSyncState(
      {
        ...prevSyncState,
        state: 'syncing',
        lastSyncId: syncId,
        lastErrorCode: null,
        lastErrorMessage: null,
        scopeLabel,
      },
      accountKey,
    );

    const prevMeta = this.snapshotStore.getMailboxMetadata(accountKey);
    const fetchedMessages: NormalizedGmailMessage[] = [];
    const failedMessageIds: string[] = [];
    const seenIds = new Set<string>();
    let pagesFetched = 0;
    let lastErrorCode: string | null = null;
    let lastErrorMessage: string | null = null;
    let fatalListError = false;
    let latestMeta: GmailMailboxMetadata | null = null;
    let nextPageTokenToSave: string | null = prevSyncState.nextPageToken ?? null;

    try {
      latestMeta = await this.mailbox.getMailboxMetadata(syncId);
      this.snapshotStore.upsertMailboxMetadata(latestMeta, accountKey);
    } catch (err) {
      const norm = normalizeProviderError(err, this.mailbox.provider.name);
      lastErrorCode = norm.code;
      lastErrorMessage = norm.message;
      if (norm.code === 'AUTH_ERROR' || norm.code === 'PERMISSION_DENIED') {
        fatalListError = true;
      }
    }

    const maxPages = this.mailbox.config.maxPages;
    const maxMessages = this.mailbox.config.maxMessages;
    let usedIncremental = false;

    // 1. Try incremental Gmail history sync when live provider + previous historyId + existing snapshot
    if (
      !fatalListError &&
      !opts.fullSync &&
      !opts.loadMore &&
      isLiveGmailMailboxProvider(this.mailbox.provider) &&
      prevMeta?.historyId &&
      this.snapshotStore.hasMessages(accountKey)
    ) {
      try {
        const addedOrChanged = new Set<string>();
        const deletedIds = new Set<string>();
        let historyPageToken: string | undefined;
        let historyExpired = false;
        let newestHistoryId = latestMeta?.historyId ?? prevMeta.historyId;

        for (let page = 0; page < maxPages; page++) {
          const hist = await this.mailbox.provider.listHistory({
            startHistoryId: prevMeta.historyId,
            labelId: 'INBOX',
            pageToken: historyPageToken,
            maxResults: this.mailbox.config.pageSize,
          });
          pagesFetched++;

          if (hist.expired) {
            historyExpired = true;
            break;
          }
          if (hist.historyId) {
            newestHistoryId = hist.historyId;
          }
          for (const id of hist.addedMessageIds) addedOrChanged.add(id);
          for (const id of hist.labelChangedMessageIds) addedOrChanged.add(id);
          for (const id of hist.deletedMessageIds) {
            deletedIds.add(id);
            addedOrChanged.delete(id);
          }

          if (!hist.nextPageToken) break;
          historyPageToken = hist.nextPageToken;
        }

        if (!historyExpired) {
          usedIncremental = true;
          if (deletedIds.size > 0) {
            this.snapshotStore.deleteMessages([...deletedIds], accountKey);
          }
          const idsToFetch = [...addedOrChanged].slice(0, maxMessages);
          if (idsToFetch.length > 0) {
            await mapWithConcurrency(idsToFetch, LIVE_MESSAGE_FETCH_CONCURRENCY, async (id) => {
              try {
                const msg = await this.mailbox.fetchMessage(id, syncId);
                fetchedMessages.push(msg);
              } catch (err) {
                const norm = normalizeProviderError(err, this.mailbox.provider.name);
                if (norm.code === 'MESSAGE_NOT_FOUND') {
                  this.snapshotStore.deleteMessages([id], accountKey);
                  return;
                }
                failedMessageIds.push(id);
                lastErrorCode = norm.code;
                lastErrorMessage = norm.message;
              }
            });
          }
          if (latestMeta && newestHistoryId && newestHistoryId !== latestMeta.historyId) {
            this.snapshotStore.upsertMailboxMetadata(
              { ...latestMeta, historyId: newestHistoryId },
              accountKey,
            );
          }
        }
      } catch (err) {
        const norm = normalizeProviderError(err, this.mailbox.provider.name);
        if (norm.code === 'AUTH_ERROR' || norm.code === 'PERMISSION_DENIED') {
          lastErrorCode = norm.code;
          lastErrorMessage = norm.message;
          fatalListError = true;
        }
        // Otherwise fall back cleanly to bounded full sync below
      }
    }

    // 2. Bounded inbox sync (initial sync, loadMore older page, mock mode, or expired historyId fallback)
    if (!fatalListError && !usedIncremental) {
      let pageToken: string | undefined =
        opts.loadMore && prevSyncState.nextPageToken ? prevSyncState.nextPageToken : undefined;
      const seenPageTokens = new Set<string>();
      const concurrency = this.mailbox.provider.mode === 'live' ? LIVE_MESSAGE_FETCH_CONCURRENCY : 1;
      const effectiveMaxMessages = opts.loadMore ? Math.min(maxMessages, 25) : maxMessages;
      const effectiveMaxPages = opts.loadMore ? 2 : maxPages;
      let finalNextToken: string | null = null;

      try {
        for (let page = 0; page < effectiveMaxPages && fetchedMessages.length < effectiveMaxMessages; page++) {
          const res = await this.mailbox.listInboxPage(
            {
              maxResults: this.mailbox.config.pageSize,
              pageToken,
              ...(this.mailbox.config.labelIds ? { labelIds: this.mailbox.config.labelIds } : {}),
            },
            syncId,
          );
          pagesFetched++;

          const pageRefs = res.messages.filter((ref) => {
            if (seenIds.has(ref.id)) return false;
            seenIds.add(ref.id);
            return true;
          });
          const remainingBudget = effectiveMaxMessages - fetchedMessages.length;
          const batchRefs = pageRefs.slice(0, Math.max(0, remainingBudget));

          const fetchedBatch = await mapWithConcurrency(batchRefs, concurrency, async (ref) => {
            try {
              const msg = await this.mailbox.fetchMessage(ref.id, syncId);
              return { ok: true as const, msg };
            } catch (err) {
              const norm = normalizeProviderError(err, this.mailbox.provider.name);
              return { ok: false as const, id: ref.id, norm };
            }
          });

          for (const item of fetchedBatch) {
            if (item.ok) {
              fetchedMessages.push(item.msg);
            } else {
              failedMessageIds.push(item.id);
              lastErrorCode = item.norm.code;
              lastErrorMessage = item.norm.message;
            }
          }

          finalNextToken = res.nextPageToken;
          if (!res.nextPageToken) break;
          if (seenPageTokens.has(res.nextPageToken)) {
            lastErrorCode = 'PAGINATION_ERROR';
            lastErrorMessage = 'Detected repeated pagination cursor during snapshot refresh.';
            fatalListError = true;
            break;
          }
          seenPageTokens.add(res.nextPageToken);
          pageToken = res.nextPageToken;
        }
        nextPageTokenToSave = finalNextToken;
      } catch (err) {
        const norm = normalizeProviderError(err, this.mailbox.provider.name);
        lastErrorCode = norm.code;
        lastErrorMessage = norm.message;
        fatalListError = true;
      }
    }

    // 2b. Hydrate multi-message conversation threads for newly synced live replies (bounded)
    const extraThreadMessages: NormalizedGmailMessage[] = [];
    if (!fatalListError && this.mailbox.provider.mode === 'live' && fetchedMessages.length > 0) {
      const fetchedById = new Set(fetchedMessages.map((m) => m.id));
      const candidateThreadIds = Array.from(
        new Set(fetchedMessages.filter((m) => m.threadId && m.threadId !== m.id).map((m) => m.threadId)),
      ).slice(0, MAX_THREADS_HYDRATED_PER_SYNC);

      if (candidateThreadIds.length > 0) {
        await mapWithConcurrency(candidateThreadIds, 2, async (tid) => {
          try {
            const thread = await this.mailbox.fetchThread(tid, syncId);
            for (const tm of thread.messages) {
              if (!fetchedById.has(tm.id)) {
                fetchedById.add(tm.id);
                extraThreadMessages.push(tm);
              }
            }
          } catch {
            /* best-effort thread hydration — never fail inbox sync */
          }
        });
      }
    }

    if (fetchedMessages.length > 0 || extraThreadMessages.length > 0) {
      this.snapshotStore.upsertMessagesBatch(
        [...fetchedMessages, ...extraThreadMessages],
        accountKey,
        usedIncremental ? -fetchedMessages.length : 0,
      );
    }

    // 3. Bounded automatic AI analysis (prioritizes newly fetched & unread personal emails; skips cached)
    const newlyFetchedIds = new Set(fetchedMessages.map((m) => m.id));
    let messagesAnalyzed = 0;
    if (!fatalListError && analyzeLimit > 0) {
      const aiBatch = await this.runBoundedAiAnalysisBatch({
        accountKey,
        syncId,
        limit: analyzeLimit,
        newlyFetchedIds,
        forceReanalyze: opts.forceReanalyze,
      });
      messagesAnalyzed = aiBatch.analyzedCount;
      if (aiBatch.lastErrorCode && !lastErrorCode) {
        lastErrorCode = aiBatch.lastErrorCode;
        lastErrorMessage = aiBatch.lastErrorMessage;
      }
    }

    const totalInboxInSnapshot = this.listStoredInboxMessages(accountKey).length;
    const totalAnalyzedInSnapshot = this.snapshotStore.listAnalysesMap(accountKey).size;
    const finalState: PersistedMailboxSyncState['state'] =
      fatalListError && fetchedMessages.length === 0
        ? 'failed'
        : fatalListError || failedMessageIds.length > 0 || lastErrorCode !== null
          ? 'partial_error'
          : 'completed';

    const syncState: PersistedMailboxSyncState = {
      state: finalState,
      lastSyncId: syncId,
      lastSyncedAt: startedAt,
      pagesFetched,
      messagesSynced: totalInboxInSnapshot,
      messagesAnalyzed: Math.max(messagesAnalyzed, totalAnalyzedInSnapshot),
      failedMessages: failedMessageIds.length,
      failedMessageIds,
      lastErrorCode,
      lastErrorMessage,
      nextPageToken: nextPageTokenToSave,
      scopeLabel,
    };
    this.snapshotStore.saveSyncState(syncState, accountKey);
    return syncState;
  }

  private listStoredInboxMessages(accountKey: string): NormalizedGmailMessage[] {
    const all = this.snapshotStore.listMessages(500, accountKey);
    if (this.mailbox.provider.mode !== 'live') return all;
    return all.filter((m) => m.labels.length === 0 || m.labels.includes('INBOX'));
  }

  /**
   * Explicit bounded batch analysis (`POST /api/inbox/analyze-batch`).
   * Analyzes up to `limit` (1..20, default 10) unanalyzed Inbox messages in smart priority
   * order (unread personal first), skipping already-cached emails.
   */
  async analyzeInboxBatch(opts: { limit?: number } = {}): Promise<{
    analyzedCount: number;
    skippedCached: number;
    failedCount: number;
    rateLimited: boolean;
    remainingUnanalyzed: number;
    lastErrorMessage: string | null;
  }> {
    const { accountKey } = await this.resolveActiveAccountKey();
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? DEFAULT_LIVE_AUTO_ANALYZE_BATCH), 1), 20);
    const syncId = `batch_${randomUUID().slice(0, 12)}`;
    const res = await this.runBoundedAiAnalysisBatch({
      accountKey,
      syncId,
      limit,
    });

    const inboxMsgs = this.listStoredInboxMessages(accountKey);
    const analyses = this.snapshotStore.listAnalysesMap(accountKey);
    const remainingUnanalyzed = inboxMsgs.filter((m) => !analyses.has(m.id)).length;
    const prevState = this.snapshotStore.getSyncState(accountKey);
    this.snapshotStore.saveSyncState(
      {
        ...prevState,
        messagesAnalyzed: analyses.size,
      },
      accountKey,
    );

    return {
      analyzedCount: res.analyzedCount,
      skippedCached: res.skippedCached,
      failedCount: res.failedCount,
      rateLimited: res.rateLimited,
      remainingUnanalyzed,
      lastErrorMessage: res.lastErrorMessage,
    };
  }

  /**
   * Explicit full-thread hydration (`POST /api/inbox/:messageId/thread`).
   * Fetches all messages in the conversation (including sent replies) from Gmail read-only API
   * and persists them into SQLite for complete conversation context.
   */
  async loadMessageThread(messageId: string): Promise<DashboardMessageDetailResponse> {
    const { accountKey } = await this.resolveActiveAccountKey();
    const message = this.snapshotStore.getMessage(messageId, accountKey);
    if (!message) {
      throw new GmailProviderError({
        code: 'MESSAGE_NOT_FOUND',
        providerName: this.mailbox.provider.name,
        statusCode: 404,
        message: `Message "${messageId}" was not found in the active mailbox snapshot.`,
      });
    }

    if (this.mailbox.provider.mode === 'live') {
      const thread = await this.mailbox.fetchThread(message.threadId, `thr_${randomUUID().slice(0, 8)}`);
      if (thread.messages.length > 0) {
        this.snapshotStore.upsertMessagesBatch(thread.messages, accountKey);
      }
    }
    return this.getInboxMessage(message.id);
  }

  /**
   * Explicit single-email AI analysis (`POST /api/inbox/:messageId/analyze`).
   * Analyzes ONLY the selected email on explicit user request, caches by content hash
   * so repeated clicks don't waste Gemini tokens unless `force: true`.
   */
  async analyzeInboxMessage(
    messageId: string,
    opts: { force?: boolean } = {},
  ): Promise<DashboardMessageDetailResponse & { cached: boolean }> {
    const { accountKey } = await this.resolveActiveAccountKey();
    const message = this.snapshotStore.getMessage(messageId, accountKey);
    if (!message) {
      throw new GmailProviderError({
        code: 'MESSAGE_NOT_FOUND',
        providerName: this.mailbox.provider.name,
        statusCode: 404,
        message: `Message "${messageId}" was not found in the active mailbox snapshot.`,
      });
    }

    const contentHash = computeContentHash(message);
    const existing = this.snapshotStore.getAnalysis(message.id, accountKey);
    if (!opts.force && existing && existing.contentHash === contentHash && existing.outcome.status !== 'failed') {
      const detail = await this.getInboxMessage(message.id);
      return { ...detail, cached: true };
    }

    const outcome = await executeGovernedDashboardTool({
      bundle: this.gatekeeperBundle,
      toolName: 'analyze_inbox_message',
      classification: 'read',
      riskLevel: 'low',
      runId: `explicit-ai-${message.id}`,
      input: { messageId: message.id, force: opts.force === true },
      metadata: {
        emailId: message.id,
        idempotencyKey: computeIdempotencyKey(message),
        target: 'local_only',
      },
      execute: async () => this.intelligence.analyze(message, `explicit-ai-${message.id}`),
    });
    const scan = scanForInjection(message.subject, message.body, message.from);
    const warnings = [
      ...scan.matches,
      ...(outcome.status === 'rejected_security'
        ? outcome.matches.filter((m) => !scan.matches.includes(m))
        : []),
    ];
    this.snapshotStore.upsertAnalysis(message.id, contentHash, outcome, warnings, accountKey);

    const detail = await this.getInboxMessage(message.id);
    return { ...detail, cached: false };
  }

  private getSnapshotMailboxMetadata(accountKey: string, oauthStatus: GmailAuthStatus): GmailMailboxMetadata {
    const persisted = this.snapshotStore.getMailboxMetadata(accountKey);
    if (persisted) return persisted;
    const msgCount = this.snapshotStore.countMessages(accountKey);
    return {
      mailboxLabel:
        this.mailbox.provider.mode === 'live'
          ? oauthStatus.accountEmailMasked ?? '(Gmail not connected)'
          : '(not synced yet)',
      messagesTotal: msgCount,
      threadsTotal: 0,
      historyId: null,
      mode: this.mailbox.provider.mode,
      providerName: this.mailbox.provider.name,
      readOnly: true,
    };
  }

  /**
   * Read-only Overview endpoint: reads 100% from SQLite snapshots & stores.
   * NEVER calls `GmailMailboxProvider` or `EmailIntelligenceProvider`.
   */
  async getOverview(): Promise<DashboardOverviewResponse> {
    const { accountKey, oauthStatus } = await this.resolveActiveAccountKey();
    const messages = this.listStoredInboxMessages(accountKey);
    const analysesById = this.snapshotStore.listAnalysesMap(accountKey);
    const mailboxMeta = this.getSnapshotMailboxMetadata(accountKey, oauthStatus);
    const snapshotStatus = this.snapshotStore.getSyncState(accountKey);
    const records = this.store.listRecords({ limit: 500 });
    const drafts = this.draftService.listDrafts({ limit: 500 });
    const allAudit = this.store.listAuditEvents({ limit: 500, order: 'desc' });

    const securityFlaggedInboxEmails = messages.filter(
      (m) => scanForInjection(m.subject, m.body, m.from).suspicious,
    ).length;

    let analyzedEmails = 0;
    let replySuggestedEmails = 0;
    const unreadEmails = messages.filter((m) => m.isUnread).length;
    const allMessages = this.snapshotStore.listMessages(500, accountKey);
    const followUpStates = this.followUpStore.listStateMap(accountKey);
    const threadMap = new Map<string, NormalizedGmailMessage[]>();
    for (const m of allMessages) {
      if (!m.threadId) continue;
      const arr = threadMap.get(m.threadId);
      if (arr) arr.push(m);
      else threadMap.set(m.threadId, [m]);
    }

    let openFollowUps = 0;
    for (const msg of messages) {
      const a = analysesById.get(msg.id);
      const signals = extractEmailSignals(msg, threadMap.get(msg.threadId) ?? [msg], a?.outcome ?? null);
      const persistedState = followUpStates.get(msg.id);
      if (signals.needsFollowUp) {
        const effStatus: FollowUpStatus = persistedState?.status ?? 'open';
        if (effStatus === 'open') openFollowUps++;
      } else if (persistedState?.status === 'open') {
        openFollowUps++;
      }
      if (a && a.outcome.status !== 'failed') {
        analyzedEmails++;
        if (a.outcome.status === 'ok' || a.outcome.status === 'needs_review') {
          const act = a.outcome.result.suggestedNextAction;
          if (act === 'reply_needed' || act === 'follow_up_later' || act === 'escalate_human') {
            replySuggestedEmails++;
          }
        }
      }
    }
    const unanalyzedEmails = Math.max(0, messages.length - analyzedEmails);

    const failedOrFlaggedMessages = records.filter(
      (r) =>
        r.status === 'failed' ||
        r.status === 'blocked' ||
        r.status === 'interrupted' ||
        r.finalAction === 'flag_for_review',
    ).length;

    const gmailConnected = this.mailbox.provider.mode === 'live' && oauthStatus.state === 'authenticated';
    const isMockOnly = this.mailbox.provider.mode === 'mock' && this.aiProvider.mode === 'mock';
    const realIntegrationsConnected = gmailConnected || this.aiProvider.mode === 'live';
    const aiStatus = describeAiProviderStatus(this.aiProvider, this.runtimeConfig);

    return {
      mode: {
        gmailProvider: this.mailbox.provider.name,
        gmailMode: this.mailbox.provider.mode,
        gmailReadOnly: this.mailbox.provider.capabilities.readOnly,
        aiProvider: this.aiProvider.name,
        aiMode: this.aiProvider.mode,
        dryRun: this.runtimeConfig.dryRun,
        allowExternalWrites: this.runtimeConfig.allowExternalWrites,
        simulationMode: isMockOnly || this.mailbox.provider.mode === 'mock' || this.runtimeConfig.dryRun,
        emailSendingEnabled: false,
        realIntegrationsConnected,
      },
      aiStatus,
      gmailAuth: oauthStatus,
      counts: {
        totalMockEmails: messages.length,
        emailsProcessed: records.length,
        analyzedEmails,
        unanalyzedEmails,
        unreadEmails,
        replySuggestedEmails,
        pendingDraftReviews: drafts.filter((d) => d.status === 'pending_review').length,
        approvedDrafts: drafts.filter((d) => d.status === 'approved').length,
        rejectedDrafts: drafts.filter((d) => d.status === 'rejected').length,
        revisionRequestedDrafts: drafts.filter((d) => d.status === 'revision_requested').length,
        failedOrFlaggedMessages,
        securityFlaggedInboxEmails,
        openFollowUps,
        totalAuditEvents: allAudit.length,
      },
      mailbox: mailboxMeta,
      syncStatus: this.mailbox.getSyncStatus(),
      snapshotStatus,
      recentActivity: allAudit.slice(0, 15),
    };
  }

  /**
   * Read-only Inbox list: reads 100% from SQLite snapshots & analyses.
   * NEVER calls `GmailMailboxProvider` or `EmailIntelligenceProvider`.
   */
  async listInbox(filter: { q?: string; category?: string; priority?: string } = {}): Promise<DashboardInboxItem[]> {
    const { accountKey } = await this.resolveActiveAccountKey();
    const messages = this.listStoredInboxMessages(accountKey);
    const allMessages = this.snapshotStore.listMessages(500, accountKey);
    const analysesById = this.snapshotStore.listAnalysesMap(accountKey);
    const followUpStates = this.followUpStore.listStateMap(accountKey);
    const recordsByEmailId = new Map(this.store.listRecords({ limit: 500 }).map((r) => [r.emailId, r]));
    const draftsByEmailId = new Map(this.draftService.listDrafts({ limit: 500 }).map((d) => [d.sourceEmailId, d]));
    const syncByDraftId = this.externalDraftLedger.listLatestSyncByDraftMap();
    const threadMap = new Map<string, NormalizedGmailMessage[]>();
    for (const m of allMessages) {
      if (!m.threadId) continue;
      const arr = threadMap.get(m.threadId);
      if (arr) arr.push(m);
      else threadMap.set(m.threadId, [m]);
    }

    const items: DashboardInboxItem[] = [];
    for (const msg of messages) {
      const persisted = analysesById.get(msg.id);
      const outcome = persisted?.outcome ?? null;
      const scan = scanForInjection(msg.subject, msg.body, msg.from);
      const rec = recordsByEmailId.get(msg.id);
      const draft = draftsByEmailId.get(msg.id);

      const aiSummary: DashboardInboxItem['ai'] =
        outcome && (outcome.status === 'ok' || outcome.status === 'needs_review')
          ? {
              status: outcome.status,
              category: outcome.result.category,
              priority: outcome.result.priority,
              intent: outcome.result.intent,
              summary: outcome.result.summary,
              suggestedNextAction: outcome.result.suggestedNextAction,
              confidence: outcome.result.confidence,
              reviewRequired: outcome.reviewRequired,
              reviewReasons: outcome.reviewReasons,
            }
          : outcome
            ? {
                status: outcome.status,
                category: 'other',
                priority: outcome.status === 'rejected_security' ? 'high' : 'normal',
                intent: 'other',
                summary: outcome.reviewReasons.join(' '),
                suggestedNextAction: 'review_required',
                confidence: null,
                reviewRequired: true,
                reviewReasons: outcome.reviewReasons,
              }
            : {
                status: 'not_analyzed',
                category: 'other',
                priority: scan.suspicious ? 'high' : 'normal',
                intent: 'other',
                summary: 'Not analyzed yet — open this email and click "Analyze This Email" when you want Hazel\'s help.',
                suggestedNextAction: 'review_required',
                confidence: null,
                reviewRequired: false,
                reviewReasons: [],
              };

      const warnings = Array.from(
        new Set([
          ...scan.matches,
          ...(persisted?.securityWarnings ?? []),
          ...(outcome?.status === 'rejected_security' ? outcome.matches : []),
        ]),
      );

      const extSync = draft ? syncByDraftId.get(draft.draftId) : undefined;
      const signals = extractEmailSignals(msg, threadMap.get(msg.threadId) ?? [msg], outcome);
      const persistedFollowUp = followUpStates.get(msg.id);
      const hasFollowUp = signals.needsFollowUp || persistedFollowUp?.status === 'open';
      const followUpStatus: FollowUpStatus | null = hasFollowUp
        ? (persistedFollowUp?.status ?? 'open')
        : (persistedFollowUp?.status ?? null);

      items.push({
        id: msg.id,
        threadId: msg.threadId,
        from: msg.from,
        to: msg.to,
        subject: msg.subject,
        receivedAt: msg.receivedAt,
        preview: msg.body.slice(0, 160),
        labels: msg.labels,
        isUnread: msg.isUnread,
        attachmentCount: msg.attachments.length,
        bodyFormat: msg.bodyFormat,
        ai: aiSummary,
        securityWarnings: warnings,
        processingStatus: rec?.status ?? null,
        questionCount: signals.questionsAsked.length,
        deadlines: signals.deadlines,
        hasFollowUp: followUpStatus === 'open',
        followUpStatus,
        draft: draft
          ? {
              draftId: draft.draftId,
              status: draft.status,
              currentVersion: draft.currentVersion,
              approvedVersion: draft.approvedVersion,
              externalSyncStatus: extSync?.status ?? 'local_only',
            }
          : null,
      });
    }

    const q = filter.q?.trim().toLowerCase() ?? '';
    const cat = filter.category?.trim().toLowerCase() ?? '';
    const prio = filter.priority?.trim().toLowerCase() ?? '';

    return items.filter((item) => {
      if (cat && cat !== 'all' && item.ai.category.toLowerCase() !== cat) return false;
      if (prio && prio !== 'all' && item.ai.priority.toLowerCase() !== prio) return false;
      if (q) {
        const hay = `${item.id} ${item.from} ${item.subject} ${item.preview} ${item.ai.summary}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  /**
   * Read-only Inbox detail: reads 100% from SQLite snapshots & analyses.
   * NEVER calls `GmailMailboxProvider` or `EmailIntelligenceProvider`.
   */
  async getInboxMessage(messageId: string): Promise<DashboardMessageDetailResponse> {
    const { accountKey } = await this.resolveActiveAccountKey();
    const message = this.snapshotStore.getMessage(messageId, accountKey);
    if (!message) {
      throw new GmailProviderError({
        code: 'MESSAGE_NOT_FOUND',
        providerName: this.mailbox.provider.name,
        statusCode: 404,
        message: `Message "${messageId}" was not found in the local mailbox snapshot.`,
      });
    }

    const threadMessages = this.snapshotStore.getThreadMessages(message.threadId, accountKey);
    const allAccountMessages = this.snapshotStore.listMessages(500, accountKey);
    const persistedAnalysis = this.snapshotStore.getAnalysis(message.id, accountKey);
    const analyzed = persistedAnalysis !== null;
    const intelligence = persistedAnalysis?.outcome ?? fallbackNotAnalyzedOutcome();
    const scan = scanForInjection(message.subject, message.body, message.from);
    const triage = mapIntelligenceToTriageRecommendation(message, intelligence);
    const proposed = triage?.suggestedAction ?? 'flag_for_review';
    const policyPreview = evaluateAction(message, triage, proposed);
    const previewToolName = proposed === 'draft_reply' ? 'generate_local_draft' : 'analyze_inbox_message';
    const gatekeeperPreview = await simulateDashboardPolicy({
      bundle: this.gatekeeperBundle,
      toolName: previewToolName,
      classification: previewToolName === 'generate_local_draft' ? 'write' : 'read',
      input: { messageId: message.id },
      metadata: {
        emailId: message.id,
        target: 'local_only',
        injectionSuspicious: scan.suspicious,
        injectionMatches: scan.matches,
        policyVerdict: policyPreview.verdict,
      },
    });
    const extractedSignals = extractEmailSignals(
      message,
      threadMessages.length > 0 ? threadMessages : [message],
      analyzed ? intelligence : null,
    );
    const relatedContext = scan.suspicious
      ? []
      : retrieveRelatedEmailContext(message, allAccountMessages, { maxResults: 3 });
    const followUpState = this.followUpStore.getState(message.id, accountKey);
    const processingRecord = this.store.getByIdempotencyKey(computeIdempotencyKey(message)) ?? null;
    const draftBundle = this.draftService.getDraftBySourceEmail(message.id);
    const externalSync = draftBundle
      ? toExternalDraftStatusSummary(this.externalDraftLedger.getLatestSyncForDraft(draftBundle.draft.draftId))
      : null;

    return {
      message,
      threadMessages: threadMessages.length > 0 ? threadMessages : [message],
      intelligence,
      analyzed,
      advisoryNotice: AI_ADVISORY_NOTICE,
      securityWarnings: scan.matches,
      policyPreview,
      gatekeeperPreview,
      extractedSignals,
      relatedContext,
      followUpState,
      processingRecord,
      draft: draftBundle?.draft ?? null,
      externalSync,
    };
  }

  /** Locally cached messages as plain inputs for the inbox-intelligence rules. Never calls Gmail or a model. */
  private async loadInboxIntelligenceInput(): Promise<{ accountKey: string; messages: InboxMessage[]; selfAddresses: string[]; adjustCommitments: CommitmentAdjuster }> {
    const { accountKey } = await this.resolveActiveAccountKey();
    const messages: InboxMessage[] = this.snapshotStore.listMessages(500, accountKey).map((m) => ({
      id: m.id,
      threadId: m.threadId || m.id,
      from: m.from,
      to: m.to,
      subject: m.subject,
      body: m.body,
      receivedAt: m.receivedAt,
      labels: m.labels,
    }));
    // One shared overlay: briefing, commitments, timeline and mailbox questions all see the same corrections.
    const adjustCommitments: CommitmentAdjuster = (list) =>
      applyCommitmentCorrections(list, this.feedbackStore.list({ accountKey, limit: 1000 }));
    return { accountKey, messages, selfAddresses: inferSelfAddresses(messages), adjustCommitments };
  }

  getAiMetrics(): AiMetricsSummary {
    return this.meteredAi.summarize();
  }

  async getDailyBriefing(now: Date = new Date()): Promise<DailyBriefing> {
    const { messages, selfAddresses, adjustCommitments } = await this.loadInboxIntelligenceInput();
    return buildDailyBriefing(messages, { now, selfAddresses, adjustCommitments });
  }

  async listCommitments(): Promise<Commitment[]> {
    const { messages, selfAddresses, adjustCommitments } = await this.loadInboxIntelligenceInput();
    const safe = messages.filter((m) => !scanForInjection(m.subject, m.body, m.from).suspicious);
    return adjustCommitments(extractCommitments(safe, { selfAddresses }));
  }

  async getThreadTimeline(threadId: string): Promise<TimelineEntry[]> {
    const { messages, selfAddresses, adjustCommitments } = await this.loadInboxIntelligenceInput();
    return buildThreadTimeline(messages.filter((m) => m.threadId === threadId), { selfAddresses, adjustCommitments });
  }

  async askMailbox(question: string, threadId?: string): Promise<MailboxAnswer> {
    const { messages, selfAddresses, adjustCommitments } = await this.loadInboxIntelligenceInput();
    return answerMailboxQuestion(question, messages, { now: new Date(), selfAddresses, threadId, adjustCommitments });
  }

  async recordFeedback(input: Parameters<SqliteFeedbackStore['record']>[0]): Promise<FeedbackRecord> {
    const { accountKey } = await this.resolveActiveAccountKey();
    try {
      return await executeGovernedDashboardTool({
        bundle: this.gatekeeperBundle,
        toolName: 'record_feedback',
        classification: 'write',
        riskLevel: 'low',
        runId: `feedback-${randomUUID().slice(0, 12)}`,
        delegatedUserId: input.actor,
        input: { kind: input.kind, targetId: input.targetId, actor: input.actor },
        metadata: { target: 'local_only' },
        execute: () => {
          const rec = this.feedbackStore.record(input, accountKey);
          this.recordAuditSafe('feedback_recorded', { feedbackId: rec.feedbackId, kind: rec.kind, targetId: rec.targetId, actor: rec.actor });
          return rec;
        },
      });
    } catch (err) {
      if (err instanceof GatekeeperDeniedError && !isValidHumanActor(input.actor)) {
        throw new FeedbackError('Feedback must name a human actor.');
      }
      this.unwrapGatekeeperDomainError(err);
    }
  }

  async listFeedback(): Promise<{ items: FeedbackRecord[]; suggestions: FeedbackSuggestion[] }> {
    const { accountKey } = await this.resolveActiveAccountKey();
    const items = this.feedbackStore.list({ accountKey, limit: 200 });
    return { items, suggestions: summarizeFeedback(items) };
  }

  /**
   * Read-only Follow-Ups list derived deterministically from SQLite snapshots, cached AI
   * analyses, grounded signal extraction, and persisted follow-up states.
   * NEVER invokes Gmail or Gemini providers.
   */
  async listFollowUps(filter: {
    status?: FollowUpStatus | 'all';
  } = {}): Promise<DashboardFollowUpItem[]> {
    const { accountKey } = await this.resolveActiveAccountKey();
    const messages = this.listStoredInboxMessages(accountKey);
    const allMessages = this.snapshotStore.listMessages(500, accountKey);
    const analysesById = this.snapshotStore.listAnalysesMap(accountKey);
    const followUpStates = this.followUpStore.listStateMap(accountKey);
    const draftsByEmailId = new Map(this.draftService.listDrafts({ limit: 500 }).map((d) => [d.sourceEmailId, d]));

    const threadMap = new Map<string, NormalizedGmailMessage[]>();
    for (const m of allMessages) {
      if (!m.threadId) continue;
      const arr = threadMap.get(m.threadId);
      if (arr) arr.push(m);
      else threadMap.set(m.threadId, [m]);
    }

    const wantedStatus = filter.status ?? 'open';
    const items: DashboardFollowUpItem[] = [];

    for (const msg of messages) {
      const persistedAnalysis = analysesById.get(msg.id);
      const outcome = persistedAnalysis?.outcome ?? null;
      const signals = extractEmailSignals(msg, threadMap.get(msg.threadId) ?? [msg], outcome);
      const persistedState = followUpStates.get(msg.id);

      if (!signals.needsFollowUp && !persistedState) continue;

      const status: FollowUpStatus = persistedState?.status ?? 'open';
      if (wantedStatus !== 'all' && status !== wantedStatus) continue;

      const aiRes = outcome && (outcome.status === 'ok' || outcome.status === 'needs_review') ? outcome.result : null;
      const draft = draftsByEmailId.get(msg.id);

      items.push({
        messageId: msg.id,
        threadId: msg.threadId,
        from: msg.from,
        subject: msg.subject,
        receivedAt: msg.receivedAt,
        status,
        followUpCategory: signals.followUpCategory ?? 'follow_up_later',
        followUpReason: signals.followUpReason ?? 'Tracked manually for follow-up.',
        questionsAsked: signals.questionsAsked,
        deadlines: signals.deadlines,
        commitments: signals.commitments,
        priority: aiRes?.priority ?? (signals.deadlines.length > 0 ? 'high' : 'normal'),
        category: aiRes?.category ?? 'other',
        suggestedNextAction: aiRes?.suggestedNextAction ?? 'follow_up_later',
        note: persistedState?.note ?? null,
        updatedAt: persistedState?.updatedAt ?? null,
        updatedBy: persistedState?.updatedBy ?? null,
        draft: draft
          ? {
              draftId: draft.draftId,
              status: draft.status,
              currentVersion: draft.currentVersion,
            }
          : null,
      });
    }

    const prioRank: Record<string, number> = { critical: 0, high: 1, normal: 2, low: 3 };
    items.sort((a, b) => {
      const pd = (prioRank[a.priority] ?? 2) - (prioRank[b.priority] ?? 2);
      if (pd !== 0) return pd;
      if (a.deadlines.length !== b.deadlines.length) return b.deadlines.length - a.deadlines.length;
      return (b.receivedAt ?? '').localeCompare(a.receivedAt ?? '');
    });
    return items;
  }

  /**
   * Updates local SQLite follow-up status (`open` | `completed` | `dismissed`) under native
   * HazelJS Gatekeeper governance (`update_followup_status`). Never modifies Gmail.
   */
  async updateFollowUpStatus(
    messageId: string,
    payload: { status: FollowUpStatus; actor?: string; note?: string },
  ): Promise<PersistedFollowUpState> {
    const { accountKey } = await this.resolveActiveAccountKey();
    const message = this.snapshotStore.getMessage(messageId, accountKey);
    if (!message) {
      throw new GmailProviderError({
        code: 'MESSAGE_NOT_FOUND',
        providerName: this.mailbox.provider.name,
        statusCode: 404,
        message: `Message "${messageId}" was not found in the active mailbox snapshot.`,
      });
    }

    const actor = payload.actor?.trim() || undefined;
    try {
      return await executeGovernedDashboardTool({
        bundle: this.gatekeeperBundle,
        toolName: 'update_followup_status',
        classification: 'write',
        riskLevel: 'low',
        runId: `followup-${messageId}-${randomUUID().slice(0, 8)}`,
        delegatedUserId: actor,
        input: {
          messageId,
          status: payload.status,
          ...(actor ? { actor } : {}),
        },
        metadata: {
          emailId: messageId,
          idempotencyKey: computeIdempotencyKey(message),
          target: 'local_only',
        },
        execute: () => {
          const updated = this.followUpStore.upsertState({
            messageId,
            status: payload.status,
            note: payload.note ?? null,
            updatedBy: actor ?? null,
            accountKey,
          });
          this.recordAuditSafe('followup_status_updated', {
            messageId,
            status: payload.status,
            ...(actor ? { actor } : {}),
          });
          return updated;
        },
      });
    } catch (err) {
      if (err instanceof GatekeeperDeniedError && actor && !isValidHumanActor(actor)) {
        throw new DraftWorkflowError(
          'INVALID_ACTOR',
          `Follow-up update denied by HazelJS Gatekeeper: actor "${actor}" is not a valid human name.`,
        );
      }
      this.unwrapGatekeeperDomainError(err);
    }
  }

  /**
   * Read-only AI Analyses list: reads 100% from SQLite snapshots & persisted analyses.
   * NEVER calls `GmailMailboxProvider` or `EmailIntelligenceProvider`.
   */
  async listAiAnalyses(filter: {
    category?: string;
    priority?: string;
    reviewOnly?: boolean;
  } = {}): Promise<DashboardAiAnalysisItem[]> {
    const { accountKey } = await this.resolveActiveAccountKey();
    const messages = this.listStoredInboxMessages(accountKey);
    const analysesById = this.snapshotStore.listAnalysesMap(accountKey);
    const draftsByEmailId = new Map(this.draftService.listDrafts({ limit: 500 }).map((d) => [d.sourceEmailId, d]));

    const items: DashboardAiAnalysisItem[] = [];
    for (const msg of messages) {
      const persisted = analysesById.get(msg.id);
      const analyzed = persisted !== null && persisted !== undefined;
      const outcome = persisted?.outcome ?? fallbackNotAnalyzedOutcome();
      const scan = scanForInjection(msg.subject, msg.body, msg.from);
      const draft = draftsByEmailId.get(msg.id);

      const category = outcome.status === 'ok' || outcome.status === 'needs_review' ? outcome.result.category : 'other';
      const priority =
        outcome.status === 'ok' || outcome.status === 'needs_review'
          ? outcome.result.priority
          : outcome.status === 'rejected_security'
            ? 'high'
            : 'normal';

      if (filter.category && filter.category !== 'all' && category !== filter.category) continue;
      if (filter.priority && filter.priority !== 'all' && priority !== filter.priority) continue;
      if (filter.reviewOnly && (!analyzed ? scan.matches.length === 0 : !outcome.reviewRequired && scan.matches.length === 0)) {
        continue;
      }

      items.push({
        messageId: msg.id,
        threadId: msg.threadId,
        from: msg.from,
        subject: msg.subject,
        receivedAt: msg.receivedAt,
        outcome,
        analyzed,
        securityWarnings: scan.matches,
        advisoryNotice: AI_ADVISORY_NOTICE,
        draftStatus: draft?.status ?? null,
        draftId: draft?.draftId ?? null,
      });
    }
    return items;
  }

  /**
   * Explicit mailbox sync (`POST /api/inbox/sync`):
   *  - In offline mock + mock AI mode: runs full mock pipeline + snapshot + analysis.
   *  - In live Gmail OR live Gemini mode: syncs mailbox read-only (incremental history or
   *    bounded recent Inbox / loadMore page) AND automatically runs a bounded, cached
   *    AI analysis batch on newly synced / unanalyzed emails (default 10; 0 to skip).
   */
  async syncMockInbox(
    opts: { loadMore?: boolean; fullSync?: boolean; analyzeBatchLimit?: number } = {},
  ): Promise<{ syncResult: GmailSyncResult; snapshotStatus: PersistedMailboxSyncState }> {
    const isFullMock = this.mailbox.provider.mode === 'mock' && this.aiProvider.mode === 'mock';
    if (isFullMock && !opts.loadMore) {
      const syncResult = await this.mailbox.syncAndProcessInbox();
      const snapshotStatus = await this.refreshMailboxSnapshot({ analyze: true });
      return { syncResult, snapshotStatus };
    }

    const batchLimit = opts.analyzeBatchLimit ?? DEFAULT_LIVE_AUTO_ANALYZE_BATCH;
    const snapshotStatus = await this.refreshMailboxSnapshot({
      analyze: batchLimit > 0,
      analyzeBatchLimit: batchLimit,
      fullSync: opts.fullSync,
      loadMore: opts.loadMore,
    });
    const syncResult: GmailSyncResult = {
      syncId: snapshotStatus.lastSyncId ?? `snap_${randomUUID().slice(0, 12)}`,
      providerName: this.mailbox.provider.name,
      mode: this.mailbox.provider.mode,
      pagesFetched: snapshotStatus.pagesFetched,
      messagesSeen: snapshotStatus.messagesSynced + snapshotStatus.failedMessages,
      messagesProcessed: snapshotStatus.messagesSynced,
      duplicatesSkipped: 0,
      messagesFailed: snapshotStatus.failedMessages,
      stoppedReason: snapshotStatus.state === 'failed' ? 'provider_error' : 'exhausted',
      lastPageToken: snapshotStatus.nextPageToken ?? null,
      outcomes: [],
      ...(snapshotStatus.lastErrorCode
        ? {
            fatalError: {
              code: snapshotStatus.lastErrorCode,
              message: snapshotStatus.lastErrorMessage ?? 'Mailbox sync encountered an error.',
              retryable: true,
            },
          }
        : {}),
    };
    return { syncResult, snapshotStatus };
  }

  listDrafts(status?: DraftStatus): DashboardDraftSummary[] {
    const drafts = this.draftService.listDrafts(status ? { status, limit: 200 } : { limit: 200 });
    const syncMap = this.externalDraftLedger.listLatestSyncByDraftMap();
    return drafts.map((d) => ({
      ...d,
      externalSync: toExternalDraftStatusSummary(syncMap.get(d.draftId)),
    }));
  }

  /**
   * Read-only Draft detail: reads strictly from SQLite draft store, external-sync ledger,
   * and persisted mailbox snapshots. Surfaces explicit warnings instead of silently
   * swallowing missing source/thread data.
   */
  async getDraftDetail(draftId: string): Promise<DashboardDraftDetailResponse> {
    const bundle = this.draftService.getDraft(draftId);
    if (!bundle) {
      throw new DraftWorkflowError('DRAFT_NOT_FOUND', `Draft "${draftId}" not found.`);
    }

    const { accountKey } = await this.resolveActiveAccountKey();
    const externalSync = toExternalDraftStatusSummary(
      this.externalDraftLedger.getSyncForVersion(bundle.draft.draftId, bundle.currentVersion.versionNumber) ??
        this.externalDraftLedger.getLatestSyncForDraft(bundle.draft.draftId),
    );

    const sourceEmail = this.snapshotStore.getMessage(bundle.draft.sourceEmailId, accountKey);
    let threadContext: NormalizedGmailMessage[] = [];
    let relatedContext: RelatedContextSnippet[] = [];
    let intelligence: EmailIntelligenceOutcome | null = null;
    let sourceEmailWarning: string | null = null;
    let threadContextWarning: string | null = null;

    if (sourceEmail) {
      const threadMsgs = this.snapshotStore.getThreadMessages(sourceEmail.threadId, accountKey);
      threadContext = threadMsgs.filter((m) => m.id !== sourceEmail.id);
      if (bundle.draft.sourceThreadId && threadMsgs.length === 0) {
        threadContextWarning = 'Thread snapshot is currently unavailable; run an inbox sync to refresh thread context.';
      }
      intelligence = this.snapshotStore.getAnalysis(sourceEmail.id, accountKey)?.outcome ?? null;
      const allMsgs = this.snapshotStore.listMessages(500, accountKey);
      relatedContext = retrieveRelatedEmailContext(sourceEmail, allMsgs, { maxResults: 3 });
    } else {
      sourceEmailWarning =
        `Source message "${bundle.draft.sourceEmailId}" is not present in the active mailbox snapshot ` +
        '(it may belong to another account/mode or has not been synced yet).';
    }

    return {
      bundle,
      sourceEmail,
      threadContext,
      relatedContext,
      intelligence,
      externalSync,
      sourceEmailWarning,
      threadContextWarning,
      localOnlyNotice: LOCAL_DRAFT_NOTICE,
    };
  }

  private async resolveMessageAndAnalysisForWrite(messageId: string): Promise<{
    msg: NormalizedGmailMessage;
    priorContext: DraftThreadContextMessage[];
    /** Related messages from other threads; checked against the draft but never sent to the AI provider. */
    evidenceContext: DraftThreadContextMessage[];
    intelligenceOutcome: EmailIntelligenceOutcome;
  }> {
    const { accountKey } = await this.resolveActiveAccountKey();
    let msg = this.snapshotStore.getMessage(messageId, accountKey);
    if (!msg) {
      msg = await this.mailbox.fetchMessage(messageId);
      this.snapshotStore.upsertMessagesBatch([msg], accountKey);
    }
    const threadMsgs = this.snapshotStore.getThreadMessages(msg.threadId, accountKey);
    const priorContext: DraftThreadContextMessage[] = threadMsgs
      .filter((m) => m.id !== msg!.id)
      .map((m) => ({
        id: m.id,
        from: m.from,
        subject: m.subject,
        body: m.body,
        receivedAt: m.receivedAt,
      }));

    const inThread = new Set(priorContext.map((m) => m.id));
    const accountMessages = this.snapshotStore.listMessages(500, accountKey);
    const byId = new Map(accountMessages.map((m) => [m.id, m]));
    const evidenceContext: DraftThreadContextMessage[] = retrieveRelatedEmailContext(msg, accountMessages, { maxResults: 5 })
      .filter((h) => !inThread.has(h.messageId) && byId.has(h.messageId))
      .map((h) => {
        const m = byId.get(h.messageId)!;
        return { id: m.id, from: m.from, subject: m.subject, body: m.body, receivedAt: m.receivedAt };
      });

    let persisted = this.snapshotStore.getAnalysis(msg.id, accountKey);
    if (!persisted) {
      const outcome = await executeGovernedDashboardTool({
        bundle: this.gatekeeperBundle,
        toolName: 'analyze_inbox_message',
        classification: 'read',
        riskLevel: 'low',
        runId: `dash-ai-${msg.id}`,
        input: { messageId: msg.id },
        metadata: {
          emailId: msg.id,
          idempotencyKey: computeIdempotencyKey(msg),
          target: 'local_only',
        },
        execute: async () => this.intelligence.analyze(msg, `dash-ai-${msg.id}`),
      });
      const scan = scanForInjection(msg.subject, msg.body, msg.from);
      const warnings = [
        ...scan.matches,
        ...(outcome.status === 'rejected_security' ? outcome.matches.filter((m) => !scan.matches.includes(m)) : []),
      ];
      this.snapshotStore.upsertAnalysis(msg.id, computeContentHash(msg), outcome, warnings, accountKey);
      persisted = this.snapshotStore.getAnalysis(msg.id, accountKey);
    }

    return {
      msg,
      priorContext,
      evidenceContext,
      intelligenceOutcome: persisted!.outcome,
    };
  }

  private scanMessageAndThreadForGatekeeper(
    msg: NormalizedGmailMessage,
    priorContext: DraftThreadContextMessage[],
  ): string[] {
    const matches = new Set<string>(scanForInjection(msg.subject, msg.body, msg.from).matches);
    for (const tm of priorContext) {
      for (const m of scanForInjection(tm.subject, tm.body, tm.from).matches) {
        matches.add(`thread:${m}`);
      }
    }
    return Array.from(matches);
  }

  private unwrapGatekeeperDomainError(err: unknown): never {
    if (
      err instanceof GatekeeperExecutionError &&
      (err.cause instanceof DraftWorkflowError ||
        err.cause instanceof GmailProviderError ||
        err.cause instanceof RuntimeSafetyGuardError)
    ) {
      throw err.cause;
    }
    throw err;
  }

  async generateDraftForMessage(
    messageId: string,
    opts: { explicitHumanRequest?: boolean; tone?: DraftTone } = {},
  ): Promise<GenerateDraftOutcome> {
    const { msg, priorContext, evidenceContext, intelligenceOutcome } = await this.resolveMessageAndAnalysisForWrite(messageId);
    const sourceIdempotencyKey = computeIdempotencyKey(msg);
    const injectionMatches = this.scanMessageAndThreadForGatekeeper(msg, [...priorContext, ...evidenceContext]);

    try {
      return await executeGovernedDashboardTool({
        bundle: this.gatekeeperBundle,
        toolName: 'generate_local_draft',
        classification: 'write',
        riskLevel: 'medium',
        runId: `draft-gen-${msg.id}-${randomUUID().slice(0, 8)}`,
        input: {
          messageId: msg.id,
          threadId: msg.threadId,
          explicitHumanRequest: opts.explicitHumanRequest === true,
        },
        metadata: {
          emailId: msg.id,
          idempotencyKey: sourceIdempotencyKey,
          target: 'local_only',
          injectionSuspicious: injectionMatches.length > 0,
          injectionMatches,
        },
        execute: async () =>
          this.draftService.generateDraft({
            email: msg,
            threadId: msg.threadId,
            threadContext: priorContext,
            evidenceContext,
            intelligenceOutcome,
            sourceIdempotencyKey,
            allowUncertainExplicitDraft: opts.explicitHumanRequest === true,
            tone: opts.tone,
          }),
      });
    } catch (err) {
      if (err instanceof GatekeeperDeniedError && injectionMatches.length > 0) {
        return {
          outcome: 'review_required',
          reasons: [
            `Blocked by HazelJS Gatekeeper: prompt-injection patterns detected in untrusted email or thread context (${injectionMatches.join(', ')}); draft generation refused.`,
          ],
          securityMatches: injectionMatches,
        };
      }
      this.unwrapGatekeeperDomainError(err);
    }
  }

  async generateDraftsForMockInbox(): Promise<{
    created: number;
    duplicates: number;
    reviewRequired: number;
    failed: number;
    results: Array<{ messageId: string; outcome: GenerateDraftOutcome['outcome']; draftId?: string; reason?: string }>;
  }> {
    const { accountKey } = await this.resolveActiveAccountKey();
    let messages = this.snapshotStore.listMessages(500, accountKey);
    if (messages.length === 0 && this.mailbox.provider.mode === 'mock') {
      await this.refreshMailboxSnapshot({ analyze: this.aiProvider.mode === 'mock' });
      messages = this.snapshotStore.listMessages(500, accountKey);
    }

    let created = 0;
    let duplicates = 0;
    let reviewRequired = 0;
    let failed = 0;
    const results: Array<{
      messageId: string;
      outcome: GenerateDraftOutcome['outcome'];
      draftId?: string;
      reason?: string;
    }> = [];

    for (const msg of messages) {
      const outcome = await this.generateDraftForMessage(msg.id);
      if (outcome.outcome === 'created') {
        created++;
        results.push({ messageId: msg.id, outcome: 'created', draftId: outcome.bundle.draft.draftId });
      } else if (outcome.outcome === 'duplicate') {
        duplicates++;
        results.push({
          messageId: msg.id,
          outcome: 'duplicate',
          draftId: outcome.bundle.draft.draftId,
          reason: outcome.reason,
        });
      } else if (outcome.outcome === 'review_required') {
        reviewRequired++;
        results.push({ messageId: msg.id, outcome: 'review_required', reason: outcome.reasons.join(' ') });
      } else {
        failed++;
        results.push({ messageId: msg.id, outcome: 'failed', reason: outcome.error });
      }
    }
    return { created, duplicates, reviewRequired, failed, results };
  }

  async approveDraft(
    draftId: string,
    payload: {
      versionNumber: number;
      expectedContentHash: string;
      actor: string;
      confirmedExactVersion?: boolean;
      expectedLockVersion?: number;
    },
  ) {
    const existing = this.draftService.getDraft(draftId);
    const confirmedExactVersion = payload.confirmedExactVersion === true;
    const contentHashMatches =
      existing && existing.currentVersion.versionNumber === payload.versionNumber
        ? existing.currentVersion.contentHash === payload.expectedContentHash
        : undefined;
    const draftInjection = existing
      ? scanForInjection(
          existing.currentVersion.subject,
          existing.currentVersion.body,
          existing.currentVersion.recipient,
        )
      : { suspicious: false, matches: [] };

    try {
      return await executeGovernedDashboardTool({
        bundle: this.gatekeeperBundle,
        toolName: 'approve_local_draft',
        classification: 'write',
        riskLevel: 'high',
        runId: `draft-approve-${draftId}-v${payload.versionNumber}`,
        delegatedUserId: payload.actor,
        input: {
          draftId,
          versionNumber: payload.versionNumber,
          expectedContentHash: payload.expectedContentHash,
          actor: payload.actor,
          confirmedExactVersion,
          ...(payload.expectedLockVersion !== undefined
            ? { expectedLockVersion: payload.expectedLockVersion }
            : {}),
        },
        metadata: {
          emailId: existing?.draft.sourceEmailId ?? draftId,
          idempotencyKey: existing?.draft.sourceIdempotencyKey ?? null,
          attempt: payload.versionNumber,
          target: 'local_only',
          draftId,
          versionNumber: payload.versionNumber,
          contentHashMatches,
          confirmedExactVersion,
          injectionSuspicious: draftInjection.suspicious,
          injectionMatches: draftInjection.matches,
        },
        execute: () =>
          this.draftService.approveDraft({
            draftId,
            versionNumber: payload.versionNumber,
            expectedContentHash: payload.expectedContentHash,
            actor: payload.actor,
            expectedLockVersion: payload.expectedLockVersion,
          }),
      });
    } catch (err) {
      if (err instanceof GatekeeperDeniedError) {
        if (!isValidHumanActor(payload.actor)) {
          throw new DraftWorkflowError(
            'INVALID_ACTOR',
            `Approval denied by HazelJS Gatekeeper: actor "${payload.actor}" is not a valid human reviewer.`,
          );
        }
        if (contentHashMatches === false) {
          throw new DraftWorkflowError(
            'CONTENT_HASH_MISMATCH',
            'Approval denied by HazelJS Gatekeeper: expectedContentHash does not match the current draft version.',
          );
        }
        throw err;
      }
      this.unwrapGatekeeperDomainError(err);
    }
  }

  async rejectDraft(
    draftId: string,
    payload: {
      versionNumber: number;
      actor: string;
      reason?: string;
      expectedLockVersion?: number;
    },
  ) {
    const existing = this.draftService.getDraft(draftId);
    try {
      return await executeGovernedDashboardTool({
        bundle: this.gatekeeperBundle,
        toolName: 'reject_local_draft',
        classification: 'write',
        riskLevel: 'low',
        runId: `draft-reject-${draftId}-v${payload.versionNumber}`,
        delegatedUserId: payload.actor,
        input: {
          draftId,
          versionNumber: payload.versionNumber,
          actor: payload.actor,
          ...(payload.expectedLockVersion !== undefined
            ? { expectedLockVersion: payload.expectedLockVersion }
            : {}),
        },
        metadata: {
          emailId: existing?.draft.sourceEmailId ?? draftId,
          idempotencyKey: existing?.draft.sourceIdempotencyKey ?? null,
          attempt: payload.versionNumber,
          target: 'local_only',
          draftId,
          versionNumber: payload.versionNumber,
        },
        execute: () =>
          this.draftService.rejectDraft({
            draftId,
            versionNumber: payload.versionNumber,
            actor: payload.actor,
            reason: payload.reason,
            expectedLockVersion: payload.expectedLockVersion,
          }),
      });
    } catch (err) {
      if (err instanceof GatekeeperDeniedError && !isValidHumanActor(payload.actor)) {
        throw new DraftWorkflowError(
          'INVALID_ACTOR',
          `Rejection denied by HazelJS Gatekeeper: actor "${payload.actor}" is not a valid human reviewer.`,
        );
      }
      this.unwrapGatekeeperDomainError(err);
    }
  }

  async requestAndOptionallyGenerateRevision(
    draftId: string,
    payload: {
      versionNumber: number;
      actor: string;
      instructions: string;
      expectedLockVersion?: number;
      generateNow?: boolean;
    },
  ): Promise<{
    revisionRequest: ReturnType<EmailDraftingService['requestRevision']>;
    generated?: GenerateDraftOutcome;
  }> {
    const existing = this.draftService.getDraft(draftId);
    let revisionRequest: ReturnType<EmailDraftingService['requestRevision']>;
    try {
      revisionRequest = await executeGovernedDashboardTool({
        bundle: this.gatekeeperBundle,
        toolName: 'revise_local_draft',
        classification: 'write',
        riskLevel: 'medium',
        runId: `draft-revise-req-${draftId}-v${payload.versionNumber}`,
        delegatedUserId: payload.actor,
        input: {
          draftId,
          versionNumber: payload.versionNumber,
          actor: payload.actor,
          phase: 'request',
        },
        metadata: {
          emailId: existing?.draft.sourceEmailId ?? draftId,
          idempotencyKey: existing?.draft.sourceIdempotencyKey ?? null,
          attempt: payload.versionNumber,
          target: 'local_only',
          draftId,
          versionNumber: payload.versionNumber,
        },
        execute: () =>
          this.draftService.requestRevision({
            draftId,
            versionNumber: payload.versionNumber,
            actor: payload.actor,
            instructions: payload.instructions,
            expectedLockVersion: payload.expectedLockVersion,
          }),
      });
    } catch (err) {
      this.unwrapGatekeeperDomainError(err);
    }

    if (payload.generateNow === false) {
      return { revisionRequest };
    }

    const generated = await this.generateRevisionForDraft(draftId);
    return { revisionRequest, generated };
  }

  /**
   * Direct human editing of a local draft (`POST /api/drafts/:id/edit`), governed by
   * native HazelJS Gatekeeper (`edit_local_draft`). Saves as a new immutable version
   * requiring fresh human approval; never auto-approves or modifies Gmail.
   */
  async editDraft(
    draftId: string,
    payload: {
      actor: string;
      subject: string;
      body: string;
      note?: string;
      expectedLockVersion?: number;
    },
  ) {
    const existing = this.draftService.getDraft(draftId);
    const editScan = scanForInjection(payload.subject, payload.body);

    try {
      return await executeGovernedDashboardTool({
        bundle: this.gatekeeperBundle,
        toolName: 'edit_local_draft',
        classification: 'write',
        riskLevel: 'medium',
        runId: `draft-edit-${draftId}-v${(existing?.draft.currentVersion ?? 0) + 1}`,
        delegatedUserId: payload.actor,
        input: {
          draftId,
          actor: payload.actor,
          subjectLength: payload.subject.trim().length,
          bodyLength: payload.body.trim().length,
          ...(payload.expectedLockVersion !== undefined
            ? { expectedLockVersion: payload.expectedLockVersion }
            : {}),
        },
        metadata: {
          emailId: existing?.draft.sourceEmailId ?? draftId,
          idempotencyKey: existing?.draft.sourceIdempotencyKey ?? null,
          attempt: (existing?.draft.currentVersion ?? 0) + 1,
          target: 'local_only',
          draftId,
          injectionSuspicious: editScan.suspicious,
          injectionMatches: editScan.matches,
        },
        execute: () =>
          this.draftService.editDraftManually({
            draftId,
            actor: payload.actor,
            subject: payload.subject,
            body: payload.body,
            note: payload.note,
            expectedLockVersion: payload.expectedLockVersion,
          }),
      });
    } catch (err) {
      if (err instanceof GatekeeperDeniedError) {
        if (!isValidHumanActor(payload.actor)) {
          throw new DraftWorkflowError(
            'INVALID_ACTOR',
            `Edit denied by HazelJS Gatekeeper: actor "${payload.actor}" is not a valid human reviewer.`,
          );
        }
        if (editScan.suspicious) {
          throw new DraftWorkflowError(
            'SECURITY_BLOCKED',
            `Edit denied by HazelJS Gatekeeper: suspicious instruction patterns detected (${editScan.matches.join(', ')}).`,
          );
        }
        throw err;
      }
      this.unwrapGatekeeperDomainError(err);
    }
  }

  async generateRevisionForDraft(draftId: string): Promise<GenerateDraftOutcome> {
    const bundle = this.draftService.getDraft(draftId);
    if (!bundle) {
      throw new DraftWorkflowError('DRAFT_NOT_FOUND', `Draft "${draftId}" not found.`);
    }
    const { msg, priorContext, evidenceContext, intelligenceOutcome } = await this.resolveMessageAndAnalysisForWrite(
      bundle.draft.sourceEmailId,
    );
    const injectionMatches = this.scanMessageAndThreadForGatekeeper(msg, [...priorContext, ...evidenceContext]);

    try {
      return await executeGovernedDashboardTool({
        bundle: this.gatekeeperBundle,
        toolName: 'revise_local_draft',
        classification: 'write',
        riskLevel: 'medium',
        runId: `draft-revise-gen-${draftId}-v${bundle.draft.currentVersion + 1}`,
        input: {
          draftId,
          sourceEmailId: msg.id,
          nextVersion: bundle.draft.currentVersion + 1,
          phase: 'generate',
        },
        metadata: {
          emailId: msg.id,
          idempotencyKey: bundle.draft.sourceIdempotencyKey,
          attempt: bundle.draft.currentVersion + 1,
          target: 'local_only',
          draftId,
          injectionSuspicious: injectionMatches.length > 0,
          injectionMatches,
        },
        execute: async () =>
          this.draftService.generateRevision({
            draftId,
            sourceEmail: msg,
            threadContext: priorContext,
            evidenceContext,
            intelligenceOutcome,
            allowUncertainExplicitDraft: true,
          }),
      });
    } catch (err) {
      if (err instanceof GatekeeperDeniedError && injectionMatches.length > 0) {
        return {
          outcome: 'review_required',
          reasons: [
            `Blocked by HazelJS Gatekeeper: prompt-injection patterns detected in untrusted email or thread context (${injectionMatches.join(', ')}); revision generation refused.`,
          ],
          securityMatches: injectionMatches,
        };
      }
      this.unwrapGatekeeperDomainError(err);
    }
  }

  listApprovalHistory(limit = 150): DraftDecisionHistoryEntry[] {
    return this.draftService.listAllDecisions(limit);
  }

  listAuditLogs(filter: { eventType?: string; scope?: AuditLogScope; limit?: number } = {}): AuditEvent[] {
    const scope = filter.scope ?? 'all';
    const rawLimit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) ? filter.limit : 150;
    const boundedLimit = Math.min(Math.max(Math.floor(rawLimit), 1), 500);
    const events = this.store.listAuditEvents({ limit: 500, order: 'desc' });
    const exactType = filter.eventType?.trim() || '';

    return events
      .filter((ev) => {
        if (exactType && exactType !== 'all' && ev.eventType !== exactType) return false;
        return matchesAuditScope(ev.eventType, scope);
      })
      .slice(0, boundedLimit);
  }

  async getSettings(): Promise<DashboardSettingsResponse> {
    const { accountKey, oauthStatus } = await this.resolveActiveAccountKey();
    const snapshotStatus = this.snapshotStore.getSyncState(accountKey);
    const gmailConnected = this.mailbox.provider.mode === 'live' && oauthStatus.state === 'authenticated';
    const isMockOnly = this.mailbox.provider.mode === 'mock' && this.aiProvider.mode === 'mock';
    const realIntegrationsConnected = gmailConnected || this.aiProvider.mode === 'live';
    const aiStatus = describeAiProviderStatus(this.aiProvider, this.runtimeConfig);

    let statusNotice: string;
    if (isMockOnly) {
      statusNotice =
        'Practice mode is active. Sample emails and built-in offline AI are used — real Gmail is not connected and emails are never sent.';
    } else if (this.mailbox.provider.mode === 'mock') {
      statusNotice = `${aiStatus.statusLabel} (${aiStatus.model}) with offline sample emails. Real Gmail is not connected and emails are never sent.`;
    } else if (gmailConnected) {
      statusNotice =
        `Connected to Gmail (${oauthStatus.accountEmailMasked ?? 'read-only'}) with strictly read-only permission. ` +
        'Hazel can read your inbox and prepare local reply drafts, and can never send, edit, or delete your emails.';
    } else if (!oauthStatus.configured) {
      statusNotice =
        oauthStatus.message ||
        'Live Gmail mode is selected, but Google OAuth credentials are not configured yet.';
    } else {
      statusNotice =
        'Gmail is configured in read-only mode and waiting for you to sign in. Click Connect Gmail below to authorize read-only inbox access.';
    }

    return {
      appName: 'Hazel MailOps — Local Operations Dashboard',
      appVersion: this.appVersion,
      nodeVersion: process.version,
      bindHost: '127.0.0.1',
      dryRun: this.runtimeConfig.dryRun,
      allowExternalWrites: this.runtimeConfig.allowExternalWrites,
      gmailProviderName: this.mailbox.provider.name,
      gmailProviderMode: this.mailbox.provider.mode,
      gmailReadOnly: this.mailbox.provider.capabilities.readOnly,
      aiProviderName: this.aiProvider.name,
      aiProviderMode: this.aiProvider.mode,
      aiStatus,
      simulationMode: isMockOnly || this.mailbox.provider.mode === 'mock' || this.runtimeConfig.dryRun,
      emailSendingEnabled: false,
      realIntegrationsConnected,
      databaseLocationDisplay: this.dbLocationDisplay,
      oauthStatus,
      snapshotStatus,
      statusNotice,
    };
  }
}
