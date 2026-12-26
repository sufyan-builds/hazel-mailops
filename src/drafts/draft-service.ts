/**
 * Phase 5 Human-Approved Email Drafting & Approval Service.
 *
 * Architecture separation:
 *  - AI provider (`EmailIntelligenceProvider`): proposes draft text (untrusted).
 *  - Validation layer (`validateDraftCandidate` + `scanForInjection`): checks schema,
 *    recipient safety, secrets, prompt injection, and unsupported claims.
 *  - Persistence (`SqliteDraftStore`): enforces uniqueness, immutable approved versions,
 *    optimistic concurrency, transactions, and unified SQLite auditing.
 *  - Human approval (`approveDraft` / `rejectDraft` / `requestRevision`): requires an
 *    explicit human actor bound to an exact `(versionNumber, contentHash)` snapshot.
 *  - Policy & HazelJS authorization bridge (`verifyApprovedDraftForActionExecutor`):
 *    independently verifies draft approval, hash integrity, and deterministic policy
 *    before authorizing `ActionExecutor` in simulation-only mode.
 *
 * There is NO email-sending or Gmail write path anywhere in this service.
 */
import { randomUUID } from 'node:crypto';
import {
  EmailIntelligenceService,
  mapIntelligenceToTriageRecommendation,
} from '../ai/intelligence-service';
import type {
  EmailIntelligenceConfig,
  EmailIntelligenceProvider,
} from '../ai/types';
import type { ActionExecutor } from '../execution/action-executor';
import {
  computeContentHash,
  computeIdempotencyKey,
  maskEmailAddress,
  redactSensitiveText,
} from '../persistence/redact';
import type { SqliteMailOpsStore } from '../persistence/sqlite-store';
import { scanForInjection } from '../policy/injection';
import { evaluateAction } from '../policy/policy-gate';
import type { Email, PolicyDecision, TriageResult } from '../types';
import { SqliteDraftStore } from './sqlite-draft-store';
import {
  DraftWorkflowError,
  type ApproveDraftInput,
  type DraftBundle,
  type DraftDecisionHistoryEntry,
  type DraftDecisionRecord,
  type DraftGenerationRequest,
  type DraftQueryFilter,
  type DraftRecord,
  type DraftRecoveryResult,
  type DraftThreadContextMessage,
  type DraftVersionRecord,
  type GenerateDraftInput,
  type GenerateDraftOutcome,
  type GenerateRevisionInput,
  type ManualEditDraftInput,
  type RejectDraftInput,
  type RequestRevisionInput,
} from './types';
import {
  buildDraftGenerationRequest,
  computeDraftContentHash,
  extractEmailAddress,
  isValidHumanActor,
  sanitizeRevisionInstructions,
  isDraftTone,
  validateDraftCandidate,
} from './validation';

export interface EmailDraftingServiceOptions {
  store: SqliteMailOpsStore;
  aiProvider: EmailIntelligenceProvider;
  intelligenceService?: EmailIntelligenceService;
  aiConfig?: Partial<EmailIntelligenceConfig>;
  /** Maximum draft-generation provider call duration in ms. Default: 5000. */
  draftTimeoutMs?: number;
}

function resolveDraftTimeoutMs(value?: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.min(Math.floor(value), 60_000);
  }
  return 5_000;
}

/** Thread messages first, then evidence-only messages from other threads, without duplicates. */
function mergeEvidenceContext(
  threadContext: DraftThreadContextMessage[],
  evidenceContext: DraftThreadContextMessage[] | undefined,
): DraftThreadContextMessage[] {
  const seen = new Set(threadContext.map((m) => m.id));
  return [...threadContext, ...(evidenceContext ?? []).filter((m) => !seen.has(m.id))];
}

function scanEmailAndThread(
  email: Email,
  threadContext: DraftThreadContextMessage[],
): { suspicious: boolean; matches: string[] } {
  const matches = new Set<string>();
  const sourceScan = scanForInjection(email.subject, email.body, email.from);
  for (const m of sourceScan.matches) matches.add(m);

  for (const msg of threadContext) {
    const tScan = scanForInjection(msg.subject, msg.body, msg.from);
    for (const m of tScan.matches) matches.add(`thread:${m}`);
  }
  return { suspicious: matches.size > 0, matches: Array.from(matches) };
}

export class EmailDraftingService {
  readonly draftStore: SqliteDraftStore;
  readonly intelligenceService: EmailIntelligenceService;
  private readonly aiProvider: EmailIntelligenceProvider;
  private readonly draftTimeoutMs: number;

  constructor(opts: EmailDraftingServiceOptions) {
    this.draftStore = new SqliteDraftStore(opts.store);
    this.aiProvider = opts.aiProvider;
    this.intelligenceService =
      opts.intelligenceService ?? new EmailIntelligenceService(opts.aiProvider, opts.aiConfig);
    this.draftTimeoutMs = resolveDraftTimeoutMs(opts.draftTimeoutMs);
  }

  private async invokeDraftProvider(
    request: DraftGenerationRequest,
  ): Promise<{ ok: true; raw: unknown } | { ok: false; error: string; timedOut: boolean }> {
    if (!this.aiProvider.generateDraft) {
      const fallback = request.intelligence.suggestedResponse;
      if (!fallback) {
        return {
          ok: false,
          error: 'Configured AI provider does not implement generateDraft and intelligence returned no suggestedResponse.',
          timedOut: false,
        };
      }
      const fallbackRecipient = extractEmailAddress(request.untrustedSourceEmail.from) ?? request.untrustedSourceEmail.from;
      return {
        ok: true,
        raw: {
          recipient: fallbackRecipient,
          subject: fallback.subject,
          body: fallback.body,
          explanation: 'Draft derived from validated Phase 3 intelligence suggestion.',
          missingInformation: fallback.missingInformation,
          requiresHumanReview: fallback.requiresHumanReview,
          confidence: request.intelligence.confidence,
          metadata: {
            providerName: request.intelligence.metadata.providerName,
            model: request.intelligence.metadata.model,
            mode: request.intelligence.metadata.mode,
            processingTimeMs: request.intelligence.metadata.processingTimeMs,
          },
        },
      };
    }

    const controller = new AbortController();
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      const raw = await Promise.race([
        this.aiProvider.generateDraft(request, { signal: controller.signal }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new Error(`Draft provider timed out after ${this.draftTimeoutMs}ms`));
          }, this.draftTimeoutMs);
          timer.unref();
        }),
      ]);
      return { ok: true, raw };
    } catch (e) {
      const msg = redactSensitiveText(e instanceof Error ? e.message : String(e), 220);
      return { ok: false, error: msg, timedOut };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private tryAuditBlocked(input: {
    idempotencyKey?: string | null;
    runId: string;
    emailId: string;
    attempt?: number;
    outcome: string;
    details: Record<string, unknown>;
  }): void {
    try {
      this.draftStore.appendDraftAudit({
        idempotencyKey: input.idempotencyKey,
        runId: input.runId,
        emailId: input.emailId,
        attempt: input.attempt,
        eventType: 'draft_approval_blocked',
        outcome: input.outcome,
        details: input.details,
      });
    } catch {
      /* fail-closed callers already throw DraftWorkflowError */
    }
  }

  /**
   * Analyzes an incoming email (reusing pre-computed Phase 3 intelligence if supplied),
   * generates a context-aware draft candidate, validates it strictly, and persists it
   * locally in `pending_review` state. Never approves or sends anything.
   */
  async generateDraft(input: GenerateDraftInput): Promise<GenerateDraftOutcome> {
    const { email } = input;
    const threadContext = input.threadContext ?? [];
    const sourceIdempotencyKey = input.sourceIdempotencyKey ?? computeIdempotencyKey(email);
    if (input.tone !== undefined && !isDraftTone(input.tone)) {
      throw new DraftWorkflowError('VALIDATION_FAILED', `Unknown draft tone "${String(input.tone).slice(0, 40)}".`);
    }

    // 1. Duplicate protection before invoking AI
    const existing = this.draftStore.getDraftBySourceEmail(email.id);
    if (existing) {
      this.draftStore.appendDraftAudit({
        idempotencyKey: sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: email.id,
        attempt: existing.draft.currentVersion,
        eventType: 'draft_duplicate_skipped',
        outcome: 'duplicate',
        details: {
          draftId: existing.draft.draftId,
          existingStatus: existing.draft.status,
          currentVersion: existing.draft.currentVersion,
        },
      });
      return {
        outcome: 'duplicate',
        bundle: existing,
        reason: `Draft "${existing.draft.draftId}" (v${existing.draft.currentVersion}, status=${existing.draft.status}) already exists for email "${email.id}".`,
      };
    }

    const draftId = `draft_${randomUUID()}`;

    // 2. Record draft generation start (fail closed if SQLite/audit unavailable)
    this.draftStore.appendDraftAudit({
      idempotencyKey: sourceIdempotencyKey,
      runId: draftId,
      emailId: email.id,
      attempt: 1,
      eventType: 'draft_generation_started',
      outcome: 'started',
      details: {
        draftId,
        sourceThreadId: input.threadId ?? null,
        threadContextCount: threadContext.length,
        providerName: this.aiProvider.name,
        providerMode: this.aiProvider.mode,
      },
    });

    // 3. Untrusted content & thread prompt-injection screening
    const evidenceMessages = mergeEvidenceContext(threadContext, input.evidenceContext);
    const scan = scanEmailAndThread(email, evidenceMessages);
    if (scan.suspicious) {
      const reasons = [
        `Prompt-injection patterns detected in untrusted email or thread context (${scan.matches.join(', ')}); draft generation blocked for human review.`,
      ];
      this.draftStore.appendDraftAudit({
        idempotencyKey: sourceIdempotencyKey,
        runId: draftId,
        emailId: email.id,
        attempt: 1,
        eventType: 'draft_approval_blocked',
        outcome: 'prompt_injection',
        details: { draftId, matches: scan.matches },
      });
      return {
        outcome: 'review_required',
        reasons,
        securityMatches: scan.matches,
      };
    }

    // 4. Obtain validated Phase 3 intelligence (or analyze now)
    const intel = input.intelligenceOutcome ?? (await this.intelligenceService.analyze(email, draftId));

    if (intel.status === 'rejected_security') {
      this.draftStore.appendDraftAudit({
        idempotencyKey: sourceIdempotencyKey,
        runId: draftId,
        emailId: email.id,
        attempt: 1,
        eventType: 'draft_approval_blocked',
        outcome: 'rejected_security',
        details: { draftId, matches: intel.matches },
      });
      return {
        outcome: 'review_required',
        reasons: intel.reviewReasons,
        securityMatches: intel.matches,
      };
    }

    if (intel.status === 'rejected_invalid') {
      this.draftStore.appendDraftAudit({
        idempotencyKey: sourceIdempotencyKey,
        runId: draftId,
        emailId: email.id,
        attempt: 1,
        eventType: 'draft_validation_failed',
        outcome: 'intelligence_invalid',
        details: { draftId, error: intel.error },
      });
      return {
        outcome: 'review_required',
        reasons: intel.reviewReasons,
        validationErrors: [intel.error],
      };
    }

    if (intel.status === 'failed') {
      this.draftStore.appendDraftAudit({
        idempotencyKey: sourceIdempotencyKey,
        runId: draftId,
        emailId: email.id,
        attempt: 1,
        eventType: 'draft_generation_failed',
        outcome: intel.timedOut ? 'timeout' : 'intelligence_failed',
        details: { draftId, timedOut: intel.timedOut, error: intel.error },
      });
      return {
        outcome: 'failed',
        error: intel.error,
        timedOut: intel.timedOut,
      };
    }

    if (intel.status === 'needs_review') {
      const canProceedWithHumanReview =
        input.allowUncertainExplicitDraft === true &&
        intel.result.confidence >= 0.6 &&
        intel.result.suggestedNextAction !== 'no_response_required';
      if (!canProceedWithHumanReview) {
        this.draftStore.appendDraftAudit({
          idempotencyKey: sourceIdempotencyKey,
          runId: draftId,
          emailId: email.id,
          attempt: 1,
          eventType: 'draft_validation_failed',
          outcome: 'low_confidence_or_uncertain',
          details: {
            draftId,
            confidence: intel.result.confidence,
            confidenceTier: intel.confidenceTier,
            reasons: intel.reviewReasons,
          },
        });
        return {
          outcome: 'review_required',
          reasons: intel.reviewReasons,
        };
      }
    }

    // 5. Respect deterministic policy gate & non-replyable categories
    if (intel.result.suggestedNextAction === 'no_response_required') {
      const reasons = [
        `Email classified as "${intel.result.category}" with suggested action "no_response_required"; skipped automatic draft generation.`,
      ];
      this.draftStore.appendDraftAudit({
        idempotencyKey: sourceIdempotencyKey,
        runId: draftId,
        emailId: email.id,
        attempt: 1,
        eventType: 'draft_validation_failed',
        outcome: 'no_response_required',
        details: { draftId, category: intel.result.category },
      });
      return { outcome: 'review_required', reasons };
    }

    const intelForPolicy =
      intel.status === 'needs_review' && input.allowUncertainExplicitDraft === true
        ? {
            status: 'ok' as const,
            result: intel.result,
            confidenceTier: 'medium' as const,
            reviewRequired: false,
            reviewReasons: intel.reviewReasons,
          }
        : intel;
    const triageRec = mapIntelligenceToTriageRecommendation(email, intelForPolicy);
    const policy = evaluateAction(email, triageRec, 'draft_reply');
    if (policy.verdict === 'block') {
      this.draftStore.appendDraftAudit({
        idempotencyKey: sourceIdempotencyKey,
        runId: draftId,
        emailId: email.id,
        attempt: 1,
        eventType: 'draft_approval_blocked',
        outcome: 'policy_blocked',
        details: { draftId, reasons: policy.reasons },
      });
      return { outcome: 'review_required', reasons: policy.reasons };
    }

    // 6. Invoke draft provider under bounded timeout
    const request = buildDraftGenerationRequest({
      requestId: draftId,
      sourceEmail: email,
      threadId: input.threadId ?? null,
      threadContext,
      intelligence: intel.result,
      maxBodyChars: this.intelligenceService.config.maxBodyChars,
      tone: input.tone,
    });

    const providerRes = await this.invokeDraftProvider(request);
    if (!providerRes.ok) {
      this.draftStore.appendDraftAudit({
        idempotencyKey: sourceIdempotencyKey,
        runId: draftId,
        emailId: email.id,
        attempt: 1,
        eventType: 'draft_generation_failed',
        outcome: providerRes.timedOut ? 'timeout' : 'provider_error',
        details: {
          draftId,
          providerName: this.aiProvider.name,
          timedOut: providerRes.timedOut,
          error: providerRes.error,
        },
      });
      return {
        outcome: 'failed',
        error: providerRes.error,
        timedOut: providerRes.timedOut,
      };
    }

    // 7. Strict Zod + security validation on untrusted AI output
    const validation = validateDraftCandidate(providerRes.raw, email, evidenceMessages);
    if (!validation.ok || !validation.candidate) {
      this.draftStore.appendDraftAudit({
        idempotencyKey: sourceIdempotencyKey,
        runId: draftId,
        emailId: email.id,
        attempt: 1,
        eventType: 'draft_validation_failed',
        outcome: 'validation_rejected',
        details: {
          draftId,
          providerName: this.aiProvider.name,
          errorCount: validation.errors.length,
          errors: validation.errors.slice(0, 5),
          securityWarnings: validation.securityWarnings,
        },
      });
      return {
        outcome: 'review_required',
        reasons: ['Generated draft failed strict validation and requires human attention.'],
        validationErrors: validation.errors,
        securityMatches: validation.securityWarnings.length > 0 ? validation.securityWarnings : undefined,
      };
    }

    const candidate = validation.candidate;
    const contentHash = computeDraftContentHash(candidate.recipient, candidate.subject, candidate.body);

    // 8. Persist atomically with unified audit events (metadata only — never raw draft body)
    const persisted = this.draftStore.createDraftWithInitialVersion(
      {
        draftId,
        sourceEmailId: email.id,
        sourceThreadId: input.threadId ?? null,
        sourceIdempotencyKey,
        sourceSenderRedacted: maskEmailAddress(email.from),
        sourceSubjectRedacted: redactSensitiveText(email.subject, 160),
        sourceContentHash: computeContentHash(email),
        contentHash,
        recipient: candidate.recipient,
        subject: candidate.subject,
        body: candidate.body,
        explanation: candidate.explanation,
        missingInformation: candidate.missingInformation,
        securityWarnings: [],
        confidence: candidate.confidence,
        validationPassed: true,
        validationErrors: [],
        providerName: candidate.metadata.providerName,
        providerMode: candidate.metadata.mode,
      },
      (bundle) => {
        this.draftStore.appendDraftAudit({
          idempotencyKey: sourceIdempotencyKey,
          runId: bundle.draft.draftId,
          emailId: email.id,
          attempt: 1,
          eventType: 'draft_generated',
          outcome: 'generated',
          details: {
            draftId: bundle.draft.draftId,
            versionNumber: 1,
            contentHash,
            recipientRedacted: maskEmailAddress(candidate.recipient),
            confidence: candidate.confidence,
            missingInformationCount: candidate.missingInformation.length,
            providerName: candidate.metadata.providerName,
            providerMode: candidate.metadata.mode,
          },
        });
        this.draftStore.appendDraftAudit({
          idempotencyKey: sourceIdempotencyKey,
          runId: bundle.draft.draftId,
          emailId: email.id,
          attempt: 1,
          eventType: 'draft_pending_review',
          outcome: 'pending_review',
          details: {
            draftId: bundle.draft.draftId,
            versionNumber: 1,
            contentHash,
            requiresHumanReview: true,
          },
        });
      },
    );

    if (!persisted.created) {
      this.draftStore.appendDraftAudit({
        idempotencyKey: sourceIdempotencyKey,
        runId: persisted.bundle.draft.draftId,
        emailId: email.id,
        attempt: persisted.bundle.draft.currentVersion,
        eventType: 'draft_duplicate_skipped',
        outcome: 'duplicate_concurrent',
        details: {
          draftId: persisted.bundle.draft.draftId,
          existingStatus: persisted.bundle.draft.status,
          currentVersion: persisted.bundle.draft.currentVersion,
        },
      });
      return {
        outcome: 'duplicate',
        bundle: persisted.bundle,
        reason: `Concurrent duplicate prevented: draft "${persisted.bundle.draft.draftId}" already exists for email "${email.id}".`,
      };
    }

    return { outcome: 'created', bundle: persisted.bundle };
  }

  /**
   * Explicitly approves an exact displayed version of a pending-review draft.
   * Independently verifies human actor, lifecycle status, version currency,
   * validation status, security scan, and exact SHA-256 content hash.
   *
   * Remains a locally persisted approved draft only — NEVER sends an email.
   */
  approveDraft(input: ApproveDraftInput): { bundle: DraftBundle; decision: DraftDecisionRecord } {
    if (!isValidHumanActor(input.actor)) {
      const existing = this.draftStore.getDraft(input.draftId);
      if (existing) {
        this.tryAuditBlocked({
          idempotencyKey: existing.draft.sourceIdempotencyKey,
          runId: input.draftId,
          emailId: existing.draft.sourceEmailId,
          attempt: input.versionNumber,
          outcome: 'invalid_actor',
          details: { draftId: input.draftId, versionNumber: input.versionNumber },
        });
      }
      throw new DraftWorkflowError(
        'INVALID_ACTOR',
        'Approval requires an explicit human reviewer identifier (AI, system, empty, or automated actors are not permitted).',
      );
    }

    const existing = this.draftStore.getDraft(input.draftId);
    if (!existing) {
      throw new DraftWorkflowError('DRAFT_NOT_FOUND', `Draft "${input.draftId}" not found.`);
    }

    const targetVersion = existing.versions.find((v) => v.versionNumber === input.versionNumber);
    if (!targetVersion) {
      this.tryAuditBlocked({
        idempotencyKey: existing.draft.sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: existing.draft.sourceEmailId,
        attempt: input.versionNumber,
        outcome: 'version_not_found',
        details: { draftId: input.draftId, requestedVersion: input.versionNumber },
      });
      throw new DraftWorkflowError(
        'VERSION_NOT_FOUND',
        `Version v${input.versionNumber} does not exist for draft "${input.draftId}".`,
      );
    }

    if (existing.draft.currentVersion !== input.versionNumber) {
      this.tryAuditBlocked({
        idempotencyKey: existing.draft.sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: existing.draft.sourceEmailId,
        attempt: input.versionNumber,
        outcome: 'stale_version',
        details: {
          draftId: input.draftId,
          requestedVersion: input.versionNumber,
          currentVersion: existing.draft.currentVersion,
        },
      });
      throw new DraftWorkflowError(
        'STALE_VERSION',
        `Cannot approve stale version v${input.versionNumber}; current version is v${existing.draft.currentVersion}.`,
      );
    }

    if (existing.draft.status !== 'pending_review' || targetVersion.status !== 'pending_review') {
      this.tryAuditBlocked({
        idempotencyKey: existing.draft.sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: existing.draft.sourceEmailId,
        attempt: input.versionNumber,
        outcome: 'invalid_status',
        details: {
          draftId: input.draftId,
          versionNumber: input.versionNumber,
          draftStatus: existing.draft.status,
          versionStatus: targetVersion.status,
        },
      });
      throw new DraftWorkflowError(
        'INVALID_TRANSITION',
        `Draft "${input.draftId}" v${input.versionNumber} is not pending review (status="${existing.draft.status}").`,
      );
    }

    if (!targetVersion.validationPassed || existing.draft.hasBlockingWarning || targetVersion.securityWarnings.length > 0) {
      this.tryAuditBlocked({
        idempotencyKey: existing.draft.sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: existing.draft.sourceEmailId,
        attempt: input.versionNumber,
        outcome: 'validation_or_security_warning',
        details: {
          draftId: input.draftId,
          versionNumber: input.versionNumber,
          validationPassed: targetVersion.validationPassed,
          securityWarnings: targetVersion.securityWarnings,
        },
      });
      throw new DraftWorkflowError(
        'SECURITY_BLOCKED',
        `Draft "${input.draftId}" v${input.versionNumber} did not pass validation or has blocking security warnings.`,
      );
    }

    // Recompute content hash from stored fields to detect any post-generation tampering
    const actualHash = computeDraftContentHash(targetVersion.recipient, targetVersion.subject, targetVersion.body);
    if (actualHash !== targetVersion.contentHash || input.expectedContentHash !== targetVersion.contentHash) {
      this.tryAuditBlocked({
        idempotencyKey: existing.draft.sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: existing.draft.sourceEmailId,
        attempt: input.versionNumber,
        outcome: 'content_hash_mismatch',
        details: {
          draftId: input.draftId,
          versionNumber: input.versionNumber,
          storedMatchesRecomputed: actualHash === targetVersion.contentHash,
          reviewerMatchesStored: input.expectedContentHash === targetVersion.contentHash,
        },
      });
      throw new DraftWorkflowError(
        'CONTENT_HASH_MISMATCH',
        `Content integrity verification failed for draft "${input.draftId}" v${input.versionNumber}; re-inspect draft before approving.`,
      );
    }

    // Defense-in-depth re-scan of stored draft text before recording approval
    const rescan = scanForInjection(targetVersion.subject, targetVersion.body, targetVersion.recipient);
    if (rescan.suspicious) {
      this.tryAuditBlocked({
        idempotencyKey: existing.draft.sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: existing.draft.sourceEmailId,
        attempt: input.versionNumber,
        outcome: 'rescan_security_blocked',
        details: { draftId: input.draftId, versionNumber: input.versionNumber, matches: rescan.matches },
      });
      throw new DraftWorkflowError(
        'SECURITY_BLOCKED',
        `Draft "${input.draftId}" v${input.versionNumber} failed pre-approval security scan (${rescan.matches.join(', ')}).`,
      );
    }

    return this.draftStore.recordDecision(
      {
        draftId: input.draftId,
        versionNumber: input.versionNumber,
        expectedContentHash: input.expectedContentHash,
        expectedLockVersion: input.expectedLockVersion,
        decision: 'approved',
        actor: input.actor.trim(),
      },
      ({ bundle, decision }) => {
        this.draftStore.appendDraftAudit({
          idempotencyKey: bundle.draft.sourceIdempotencyKey,
          runId: bundle.draft.draftId,
          emailId: bundle.draft.sourceEmailId,
          attempt: decision.versionNumber,
          eventType: 'draft_approved',
          outcome: 'approved_local_only',
          details: {
            draftId: bundle.draft.draftId,
            versionNumber: decision.versionNumber,
            contentHash: decision.versionContentHash,
            decisionId: decision.decisionId,
            actor: decision.actor,
            locallyPersistedOnly: true,
          },
        });
      },
    );
  }

  /** Explicitly rejects a draft version with an optional human reason. */
  rejectDraft(input: RejectDraftInput): { bundle: DraftBundle; decision: DraftDecisionRecord } {
    if (!isValidHumanActor(input.actor)) {
      throw new DraftWorkflowError(
        'INVALID_ACTOR',
        'Rejection requires an explicit human reviewer identifier.',
      );
    }

    return this.draftStore.recordDecision(
      {
        draftId: input.draftId,
        versionNumber: input.versionNumber,
        expectedLockVersion: input.expectedLockVersion,
        decision: 'rejected',
        actor: input.actor.trim(),
        reason: input.reason ?? null,
      },
      ({ bundle, decision }) => {
        this.draftStore.appendDraftAudit({
          idempotencyKey: bundle.draft.sourceIdempotencyKey,
          runId: bundle.draft.draftId,
          emailId: bundle.draft.sourceEmailId,
          attempt: decision.versionNumber,
          eventType: 'draft_rejected',
          outcome: 'rejected',
          details: {
            draftId: bundle.draft.draftId,
            versionNumber: decision.versionNumber,
            contentHash: decision.versionContentHash,
            decisionId: decision.decisionId,
            actor: decision.actor,
            hasReason: Boolean(decision.reason),
          },
        });
      },
    );
  }

  /**
   * Explicitly requests a controlled revision on a `pending_review` or `approved` draft.
   * Revision instructions guide wording/tone only and NEVER grant authorization.
   * Previously approved versions remain immutable in `draft_versions`.
   */
  requestRevision(input: RequestRevisionInput): { bundle: DraftBundle; decision: DraftDecisionRecord } {
    if (!isValidHumanActor(input.actor)) {
      throw new DraftWorkflowError(
        'INVALID_ACTOR',
        'Requesting a revision requires an explicit human reviewer identifier.',
      );
    }

    const sanitized = sanitizeRevisionInstructions(input.instructions);
    if (!sanitized.ok) {
      throw new DraftWorkflowError('VALIDATION_FAILED', sanitized.error);
    }

    return this.draftStore.recordDecision(
      {
        draftId: input.draftId,
        versionNumber: input.versionNumber,
        expectedLockVersion: input.expectedLockVersion,
        decision: 'revision_requested',
        actor: input.actor.trim(),
        reason: sanitized.value,
      },
      ({ bundle, decision }) => {
        this.draftStore.appendDraftAudit({
          idempotencyKey: bundle.draft.sourceIdempotencyKey,
          runId: bundle.draft.draftId,
          emailId: bundle.draft.sourceEmailId,
          attempt: decision.versionNumber,
          eventType: 'draft_revision_requested',
          outcome: 'revision_requested',
          details: {
            draftId: bundle.draft.draftId,
            versionNumber: decision.versionNumber,
            contentHash: decision.versionContentHash,
            decisionId: decision.decisionId,
            actor: decision.actor,
            instructionsLength: sanitized.value.length,
          },
        });
      },
    );
  }

  /**
   * Generates a brand-new immutable version (`v(n+1)`) for a draft in `revision_requested`
   * status, preserving every previous version and requiring fresh explicit human approval.
   */
  async generateRevision(input: GenerateRevisionInput): Promise<GenerateDraftOutcome> {
    const existing = this.draftStore.getDraft(input.draftId);
    if (!existing) {
      throw new DraftWorkflowError('DRAFT_NOT_FOUND', `Draft "${input.draftId}" not found.`);
    }
    if (existing.draft.status !== 'revision_requested') {
      throw new DraftWorkflowError(
        'INVALID_TRANSITION',
        `Draft "${input.draftId}" is in "${existing.draft.status}" status; request a revision before generating a new version.`,
      );
    }
    if (input.sourceEmail.id !== existing.draft.sourceEmailId) {
      this.tryAuditBlocked({
        idempotencyKey: existing.draft.sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: existing.draft.sourceEmailId,
        attempt: existing.draft.currentVersion + 1,
        outcome: 'source_email_mismatch',
        details: {
          draftId: existing.draft.draftId,
          expectedEmailId: existing.draft.sourceEmailId,
          providedEmailId: input.sourceEmail.id,
        },
      });
      throw new DraftWorkflowError(
        'SECURITY_BLOCKED',
        `Source email "${input.sourceEmail.id}" does not match draft "${input.draftId}" source email "${existing.draft.sourceEmailId}".`,
      );
    }

    const threadContext = input.threadContext ?? [];
    const evidenceMessages = mergeEvidenceContext(threadContext, input.evidenceContext);
    const scan = scanEmailAndThread(input.sourceEmail, evidenceMessages);
    if (scan.suspicious) {
      this.draftStore.appendDraftAudit({
        idempotencyKey: existing.draft.sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: existing.draft.sourceEmailId,
        attempt: existing.draft.currentVersion + 1,
        eventType: 'draft_approval_blocked',
        outcome: 'revision_prompt_injection',
        details: { draftId: existing.draft.draftId, matches: scan.matches },
      });
      return {
        outcome: 'review_required',
        reasons: [`Suspicious prompt-injection patterns detected while revising (${scan.matches.join(', ')}).`],
        securityMatches: scan.matches,
      };
    }

    const revDecision = [...existing.decisions]
      .reverse()
      .find((d) => d.decision === 'revision_requested' && d.versionNumber === existing.draft.currentVersion);
    if (!revDecision?.reason) {
      throw new DraftWorkflowError(
        'INVALID_TRANSITION',
        `No recorded revision instructions found for draft "${input.draftId}" v${existing.draft.currentVersion}.`,
      );
    }

    const nextVersion = existing.draft.currentVersion + 1;
    const intel =
      input.intelligenceOutcome ??
      (await this.intelligenceService.analyze(input.sourceEmail, `${existing.draft.draftId}-v${nextVersion}`));

    if (intel.status === 'failed') {
      this.draftStore.appendDraftAudit({
        idempotencyKey: existing.draft.sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: existing.draft.sourceEmailId,
        attempt: nextVersion,
        eventType: 'draft_generation_failed',
        outcome: intel.timedOut ? 'timeout' : 'revision_intelligence_failed',
        details: { draftId: existing.draft.draftId, nextVersion, error: intel.error, timedOut: intel.timedOut },
      });
      return { outcome: 'failed', error: intel.error, timedOut: intel.timedOut };
    }

    const allowNeedsReviewRevision =
      intel.status === 'needs_review' &&
      input.allowUncertainExplicitDraft === true &&
      intel.result.confidence >= 0.6;
    if (intel.status !== 'ok' && !allowNeedsReviewRevision) {
      this.draftStore.appendDraftAudit({
        idempotencyKey: existing.draft.sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: existing.draft.sourceEmailId,
        attempt: nextVersion,
        eventType: 'draft_validation_failed',
        outcome: `revision_intelligence_${intel.status}`,
        details: { draftId: existing.draft.draftId, nextVersion, reasons: intel.reviewReasons },
      });
      return {
        outcome: 'review_required',
        reasons: intel.reviewReasons,
        ...(intel.status === 'rejected_security' ? { securityMatches: intel.matches } : {}),
        ...(intel.status === 'rejected_invalid' ? { validationErrors: [intel.error] } : {}),
      };
    }

    const request = buildDraftGenerationRequest({
      requestId: `${existing.draft.draftId}-v${nextVersion}`,
      sourceEmail: input.sourceEmail,
      threadId: existing.draft.sourceThreadId,
      threadContext,
      intelligence: intel.result,
      maxBodyChars: this.intelligenceService.config.maxBodyChars,
      revision: {
        previousVersionNumber: existing.currentVersion.versionNumber,
        previousSubject: existing.currentVersion.subject,
        previousBody: existing.currentVersion.body,
        humanInstructions: revDecision.reason,
      },
    });

    const providerRes = await this.invokeDraftProvider(request);
    if (!providerRes.ok) {
      this.draftStore.appendDraftAudit({
        idempotencyKey: existing.draft.sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: existing.draft.sourceEmailId,
        attempt: nextVersion,
        eventType: 'draft_generation_failed',
        outcome: providerRes.timedOut ? 'timeout' : 'revision_provider_error',
        details: {
          draftId: existing.draft.draftId,
          nextVersion,
          providerName: this.aiProvider.name,
          timedOut: providerRes.timedOut,
          error: providerRes.error,
        },
      });
      return { outcome: 'failed', error: providerRes.error, timedOut: providerRes.timedOut };
    }

    const validation = validateDraftCandidate(providerRes.raw, input.sourceEmail, evidenceMessages);
    if (!validation.ok || !validation.candidate) {
      this.draftStore.appendDraftAudit({
        idempotencyKey: existing.draft.sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: existing.draft.sourceEmailId,
        attempt: nextVersion,
        eventType: 'draft_validation_failed',
        outcome: 'revision_validation_rejected',
        details: {
          draftId: existing.draft.draftId,
          nextVersion,
          errors: validation.errors.slice(0, 5),
          securityWarnings: validation.securityWarnings,
        },
      });
      return {
        outcome: 'review_required',
        reasons: ['Revised draft failed strict validation; previous version preserved.'],
        validationErrors: validation.errors,
        securityMatches: validation.securityWarnings.length > 0 ? validation.securityWarnings : undefined,
      };
    }

    const candidate = validation.candidate;
    const contentHash = computeDraftContentHash(candidate.recipient, candidate.subject, candidate.body);

    const updatedBundle = this.draftStore.addRevisionVersion(
      {
        draftId: existing.draft.draftId,
        expectedLockVersion: existing.draft.lockVersion,
        contentHash,
        recipient: candidate.recipient,
        subject: candidate.subject,
        body: candidate.body,
        explanation: candidate.explanation,
        missingInformation: candidate.missingInformation,
        securityWarnings: [],
        confidence: candidate.confidence,
        validationPassed: true,
        validationErrors: [],
        providerName: candidate.metadata.providerName,
        providerMode: candidate.metadata.mode,
        revisionInstruction: revDecision.reason,
      },
      (bundle) => {
        this.draftStore.appendDraftAudit({
          idempotencyKey: bundle.draft.sourceIdempotencyKey,
          runId: bundle.draft.draftId,
          emailId: bundle.draft.sourceEmailId,
          attempt: bundle.currentVersion.versionNumber,
          eventType: 'draft_version_created',
          outcome: 'version_created',
          details: {
            draftId: bundle.draft.draftId,
            versionNumber: bundle.currentVersion.versionNumber,
            previousVersionNumber: existing.draft.currentVersion,
            contentHash,
            providerName: candidate.metadata.providerName,
            providerMode: candidate.metadata.mode,
          },
        });
        this.draftStore.appendDraftAudit({
          idempotencyKey: bundle.draft.sourceIdempotencyKey,
          runId: bundle.draft.draftId,
          emailId: bundle.draft.sourceEmailId,
          attempt: bundle.currentVersion.versionNumber,
          eventType: 'draft_pending_review',
          outcome: 'pending_review',
          details: {
            draftId: bundle.draft.draftId,
            versionNumber: bundle.currentVersion.versionNumber,
            contentHash,
            requiresHumanReview: true,
          },
        });
      },
    );

    return { outcome: 'created', bundle: updatedBundle };
  }

  /**
   * Saves a direct human edit of a draft's subject and body as an immutable new version
   * (`v(N+1)`) in `pending_review`. Validates human actor, header safety, prompt-injection
   * hygiene, and secret hygiene. Never auto-approves or mutates previously approved versions.
   */
  editDraftManually(input: ManualEditDraftInput): DraftBundle {
    if (!isValidHumanActor(input.actor)) {
      throw new DraftWorkflowError(
        'INVALID_ACTOR',
        `Actor "${input.actor}" is not a valid human reviewer name.`,
      );
    }

    const existing = this.draftStore.getDraft(input.draftId);
    if (!existing) {
      throw new DraftWorkflowError('DRAFT_NOT_FOUND', `Draft "${input.draftId}" not found.`);
    }

    const cleanSubject = input.subject.trim();
    const cleanBody = input.body.trim();
    if (!cleanSubject || cleanSubject.length > 200) {
      throw new DraftWorkflowError(
        'VALIDATION_FAILED',
        'Edited subject must be between 1 and 200 characters.',
      );
    }
    if (/[\r\n\0]/.test(cleanSubject)) {
      throw new DraftWorkflowError(
        'VALIDATION_FAILED',
        'Edited subject contains forbidden newline or control characters.',
      );
    }
    if (cleanBody.length < 5 || cleanBody.length > 4_000) {
      throw new DraftWorkflowError(
        'VALIDATION_FAILED',
        'Edited reply body must be between 5 and 4,000 characters.',
      );
    }

    const scan = scanForInjection(cleanSubject, cleanBody);
    if (scan.suspicious) {
      this.tryAuditBlocked({
        idempotencyKey: existing.draft.sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: existing.draft.sourceEmailId,
        attempt: existing.draft.currentVersion + 1,
        outcome: 'manual_edit_injection_blocked',
        details: { draftId: existing.draft.draftId, matches: scan.matches },
      });
      throw new DraftWorkflowError(
        'SECURITY_BLOCKED',
        `Edited draft contains suspicious instruction patterns (${scan.matches.join(', ')}) and was blocked.`,
      );
    }

    const combinedText = `${cleanSubject}\n${cleanBody}`;
    if (
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(combinedText) ||
      /\b(sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z\-_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|ya29\.[0-9A-Za-z\-_]+|AKIA[0-9A-Z]{16})\b/.test(
        combinedText,
      )
    ) {
      this.tryAuditBlocked({
        idempotencyKey: existing.draft.sourceIdempotencyKey,
        runId: existing.draft.draftId,
        emailId: existing.draft.sourceEmailId,
        attempt: existing.draft.currentVersion + 1,
        outcome: 'manual_edit_secret_blocked',
        details: { draftId: existing.draft.draftId },
      });
      throw new DraftWorkflowError(
        'SECURITY_BLOCKED',
        'Edited draft appears to contain a secret, API key, or private key and was blocked.',
      );
    }

    const contentHash = computeDraftContentHash(
      existing.currentVersion.recipient,
      cleanSubject,
      cleanBody,
    );

    return this.draftStore.addManualEditVersion(
      {
        draftId: existing.draft.draftId,
        expectedLockVersion: input.expectedLockVersion,
        contentHash,
        subject: cleanSubject,
        body: cleanBody,
        actor: input.actor.trim(),
        note: input.note?.trim() || null,
      },
      (bundle) => {
        this.draftStore.appendDraftAudit({
          idempotencyKey: bundle.draft.sourceIdempotencyKey,
          runId: bundle.draft.draftId,
          emailId: bundle.draft.sourceEmailId,
          attempt: bundle.currentVersion.versionNumber,
          eventType: 'draft_edited',
          outcome: 'edited',
          details: {
            draftId: bundle.draft.draftId,
            versionNumber: bundle.currentVersion.versionNumber,
            previousVersionNumber: existing.draft.currentVersion,
            contentHash,
            actor: input.actor.trim(),
          },
        });
        this.draftStore.appendDraftAudit({
          idempotencyKey: bundle.draft.sourceIdempotencyKey,
          runId: bundle.draft.draftId,
          emailId: bundle.draft.sourceEmailId,
          attempt: bundle.currentVersion.versionNumber,
          eventType: 'draft_version_created',
          outcome: 'version_created',
          details: {
            draftId: bundle.draft.draftId,
            versionNumber: bundle.currentVersion.versionNumber,
            previousVersionNumber: existing.draft.currentVersion,
            contentHash,
            providerName: 'human-editor',
          },
        });
        this.draftStore.appendDraftAudit({
          idempotencyKey: bundle.draft.sourceIdempotencyKey,
          runId: bundle.draft.draftId,
          emailId: bundle.draft.sourceEmailId,
          attempt: bundle.currentVersion.versionNumber,
          eventType: 'draft_pending_review',
          outcome: 'pending_review',
          details: {
            draftId: bundle.draft.draftId,
            versionNumber: bundle.currentVersion.versionNumber,
            contentHash,
            requiresHumanReview: true,
          },
        });
      },
    );
  }

  getDraft(draftId: string): DraftBundle | undefined {
    return this.draftStore.getDraft(draftId);
  }

  getDraftBySourceEmail(sourceEmailId: string): DraftBundle | undefined {
    return this.draftStore.getDraftBySourceEmail(sourceEmailId);
  }

  listDrafts(filter?: DraftQueryFilter): DraftRecord[] {
    return this.draftStore.listDrafts(filter);
  }

  listPendingDrafts(limit = 50): DraftRecord[] {
    return this.draftStore.listDrafts({ status: 'pending_review', limit });
  }

  getVersionHistory(draftId: string): DraftVersionRecord[] {
    return this.draftStore.getVersionHistory(draftId);
  }

  getDecisionHistory(draftId: string): DraftDecisionRecord[] {
    return this.draftStore.getDecisionHistory(draftId);
  }

  listAllDecisions(limit = 100): DraftDecisionHistoryEntry[] {
    return this.draftStore.listAllDecisions(limit);
  }

  recoverIncompleteDrafts(): DraftRecoveryResult {
    return this.draftStore.recoverIncompleteDrafts();
  }
}

/**
 * Policy + HazelJS `ActionExecutor` authorization bridge for a locally approved draft.
 *
 * Independently verifies:
 *  1. The draft is in `approved` status and `approvedVersion` matches the current version.
 *  2. Stored content matches its SHA-256 `contentHash` (detects any post-approval tampering).
 *  3. An explicit human `approved` decision record exists for that exact version & hash.
 *  4. The deterministic policy gate (`evaluateAction`) permits `draft_reply` with human approval.
 *
 * Registers authorization ONLY on the local simulation-only `ActionExecutor`.
 * NEVER sends or modifies real email.
 */
export function verifyApprovedDraftForActionExecutor(params: {
  bundle: DraftBundle;
  sourceEmail: Email;
  triage: TriageResult;
  executor: ActionExecutor;
  runId: string;
}): { authorized: true; policyDecision: PolicyDecision } | { authorized: false; reason: string } {
  const { bundle, sourceEmail, triage, executor, runId } = params;
  const { draft, currentVersion, decisions } = bundle;

  if (draft.sourceEmailId !== sourceEmail.id) {
    return { authorized: false, reason: 'Draft sourceEmailId does not match the provided source email.' };
  }
  if (draft.status !== 'approved' || draft.approvedVersion !== currentVersion.versionNumber) {
    return {
      authorized: false,
      reason: `Draft "${draft.draftId}" is not currently approved on v${currentVersion.versionNumber} (status="${draft.status}").`,
    };
  }
  if (currentVersion.status !== 'approved' || !currentVersion.validationPassed || draft.hasBlockingWarning) {
    return { authorized: false, reason: 'Approved draft version failed integrity or validation invariants.' };
  }

  const recomputedHash = computeDraftContentHash(
    currentVersion.recipient,
    currentVersion.subject,
    currentVersion.body,
  );
  if (recomputedHash !== currentVersion.contentHash) {
    return { authorized: false, reason: 'Approved draft content hash mismatch detected (content modified after approval).' };
  }

  const approvalRecord = decisions.find(
    (d) =>
      d.decision === 'approved' &&
      d.versionNumber === currentVersion.versionNumber &&
      d.versionContentHash === currentVersion.contentHash &&
      isValidHumanActor(d.actor),
  );
  if (!approvalRecord) {
    return { authorized: false, reason: 'No matching explicit human approval decision record found for this version and hash.' };
  }

  const sourceAddr = extractEmailAddress(sourceEmail.from);
  const draftAddr = extractEmailAddress(currentVersion.recipient);
  if (!sourceAddr || !draftAddr || draftAddr !== sourceAddr) {
    return {
      authorized: false,
      reason: 'Approved draft recipient does not match the source email sender.',
    };
  }
  const approvedScan = scanForInjection(currentVersion.subject, currentVersion.body, currentVersion.recipient);
  if (approvedScan.suspicious) {
    return {
      authorized: false,
      reason: `Approved draft failed pre-execution security scan (${approvedScan.matches.join(', ')}).`,
    };
  }

  const policyDecision = evaluateAction(sourceEmail, triage, 'draft_reply');
  if (policyDecision.verdict !== 'require_approval') {
    return {
      authorized: false,
      reason: `Deterministic policy gate did not authorize draft_reply (${policyDecision.verdict}: ${policyDecision.reasons.join(' ')}).`,
    };
  }

  executor.authorize(runId, sourceEmail, policyDecision, {
    draftText: currentVersion.body,
    recipient: currentVersion.recipient,
    subject: currentVersion.subject,
  });
  executor.recordApproval(runId, 'approved');
  return { authorized: true, policyDecision };
}
