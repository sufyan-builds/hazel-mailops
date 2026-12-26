/**
 * The end-to-end workflow:
 *
 *   receive -> triage -> validate -> policy gate -> (approval) -> agent -> result
 *
 * The pipeline never executes anything itself. It hands an authorized,
 * minimal instruction to the HazelJS agent runtime; the tools run through the
 * ActionExecutor, which re-verifies authorization.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { AgentRuntime } from '@hazeljs/agent';
import { ActionExecutor } from '../execution/action-executor';
import { AGENT_NAME, EmailOpsAgent, PlannerLLM, buildInstruction } from '../agent/email-ops-agent';
import { ApprovalProvider, askForApproval } from '../approval/approval';
import { loadRuntimeConfig, type RuntimeSafetyConfig } from '../config/runtime-config';
import {
  EmailIntelligenceService,
  mapIntelligenceToTriageRecommendation,
} from '../ai/intelligence-service';
import type {
  EmailIntelligenceConfig,
  EmailIntelligenceOutcome,
  EmailIntelligenceProvider,
} from '../ai/types';
import {
  computeContentHash,
  computeIdempotencyKey,
  maskEmailAddress,
  redactSensitiveText,
} from '../persistence/redact';
import { SqliteMailOpsStore } from '../persistence/sqlite-store';
import type {
  ClaimProcessingResult,
  MailOpsStore,
  ProcessingStatus,
} from '../persistence/types';
import {
  createMailOpsGatekeeper,
  createPipelineGatekeeperAuthorizationGate,
  type MailOpsGatekeeperBundle,
  type PipelineApprovalResolution,
} from '../policy/hazel-gatekeeper';
import { scanForInjection } from '../policy/injection';
import { evaluateAction, validateTriage } from '../policy/policy-gate';
import { RuleBasedTriage, TriageEngine } from '../triage/triage';
import {
  ACTION_TYPES,
  ActionType,
  ApprovalStatus,
  Email,
  ExecutionResult,
  PolicyDecision,
  TriageResult,
} from '../types';

export interface DuplicateSkipInfo {
  skipped: true;
  reason: string;
  existingRunId: string;
  existingStatus: ProcessingStatus;
  retryable: boolean;
}

export interface PipelineReport {
  email: Email;
  runId: string;
  idempotencyKey: string;
  attempt: number;
  triage: TriageResult | null;
  validationError?: string;
  /** What the triage engine suggested (may be absent if output was invalid). */
  proposedAction: string | null;
  policy: PolicyDecision;
  /** Present when the proposal was blocked and the safe fallback was evaluated. */
  fallbackPolicy?: PolicyDecision;
  /** The action that was actually put forward for execution (null if none). */
  finalAction: string | null;
  approval: ApprovalStatus;
  approvalNote: string;
  execution: ExecutionResult;
  /** Present when an AI intelligence provider was configured for the pipeline. */
  intelligence?: EmailIntelligenceOutcome;
  /** Present when idempotency skipped a duplicate or already-handled event. */
  duplicate?: DuplicateSkipInfo;
}

export interface ProcessOptions {
  /** Optional explicit idempotency key; defaults to `computeIdempotencyKey(email)`. */
  idempotencyKey?: string;
  /** Allow reclaiming a previously `failed` or `interrupted` record. Default false. */
  allowRetry?: boolean;
  /**
   * Required (together with `allowRetry`) to retry a record whose previous outcome is uncertain.
   * Only set this after confirming the earlier attempt did not take effect.
   */
  acknowledgeUncertainOutcome?: boolean;
}

export interface PipelineOptions {
  triage?: TriageEngine;
  approval: ApprovalProvider;
  executor?: ActionExecutor;
  /** Optional durable persistence store; defaults to an in-memory SQLite store. */
  store?: MailOpsStore;
  /** Optional AI intelligence service (or supply `aiProvider` + `aiConfig`). */
  intelligence?: EmailIntelligenceService;
  /** Convenience option: provider-independent AI intelligence backend (e.g., MockEmailIntelligenceProvider). */
  aiProvider?: EmailIntelligenceProvider;
  /** Optional configuration overrides when constructing the AI service from `aiProvider`. */
  aiConfig?: Partial<EmailIntelligenceConfig>;
  /**
   * Approval timeout in ms (default 120000). Invalid values fall back to the
   * default; values above MAX_APPROVAL_TIMEOUT_MS are capped to it.
   */
  approvalTimeoutMs?: number;
  /** Optional runtime safety configuration for Gatekeeper policy enforcement. */
  runtimeConfig?: Pick<
    RuntimeSafetyConfig,
    'dryRun' | 'allowExternalWrites' | 'allowEmailSending' | 'gmailProvider'
  >;
  /** Optional pre-built Gatekeeper bundle (shared with DashboardService or injected in tests). */
  gatekeeperBundle?: MailOpsGatekeeperBundle;
}

export const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;
/**
 * The HazelJS runtime expires a pending approval after 300000 ms
 * (ToolExecutor.DEFAULT_APPROVAL_TTL_MS in @hazeljs/agent 2.0.13, not exported
 * by the package). Our own timeout must fire first so the pipeline records a
 * fail-closed "invalid" outcome instead of the runtime silently expiring the
 * request while the human is still being prompted.
 */
export const RUNTIME_APPROVAL_LIMIT_MS = 300_000;
export const MAX_APPROVAL_TIMEOUT_MS = RUNTIME_APPROVAL_LIMIT_MS - 5_000;

/** Returns a safe approval timeout: default if missing/invalid, capped below the runtime limit. */
export function resolveApprovalTimeoutMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return DEFAULT_APPROVAL_TIMEOUT_MS;
  return Math.min(value, MAX_APPROVAL_TIMEOUT_MS);
}

/**
 * Extracts what the approval handler needs from a HazelJS
 * TOOL_APPROVAL_REQUESTED event. Returns null for anything missing or
 * malformed, including a tool name that is not a known action.
 */
export function parseApprovalEvent(
  event: unknown,
): { requestId: string; runId: string; action: ActionType } | null {
  const data = (event as { data?: unknown } | null | undefined)?.data as
    | { requestId?: unknown; toolName?: unknown; input?: { runId?: unknown } | null }
    | undefined;
  if (!data || typeof data !== 'object') return null;
  const { requestId, toolName } = data;
  const runId = data.input?.runId;
  if (typeof requestId !== 'string' || !requestId) return null;
  if (typeof runId !== 'string' || !runId) return null;
  if (typeof toolName !== 'string' || !(ACTION_TYPES as readonly string[]).includes(toolName)) return null;
  return { requestId, runId, action: toolName as ActionType };
}

export class EmailOperationsPipeline {
  readonly executor: ActionExecutor;
  readonly store: MailOpsStore;
  readonly intelligence?: EmailIntelligenceService;
  readonly gatekeeperBundle: MailOpsGatekeeperBundle;
  readonly gatekeeper: MailOpsGatekeeperBundle['gatekeeper'];
  private readonly ownsStore: boolean;
  private readonly triage: TriageEngine;
  private readonly approval: ApprovalProvider;
  private readonly runtime: AgentRuntime;
  private readonly planner: PlannerLLM;
  private readonly approvalTimeoutMs: number;
  private counter = 0;
  /** runId -> info the approval handler & Gatekeeper adapter need (email, persistence keys, policy, outcome). */
  private readonly runs = new Map<
    string,
    {
      email: Email;
      idempotencyKey: string;
      attempt: number;
      policyVerdict: PolicyDecision['verdict'];
      injectionSuspicious: boolean;
      injectionMatches: string[];
      status: ApprovalStatus;
      note: string;
    }
  >();

  constructor(opts: PipelineOptions) {
    this.triage = opts.triage ?? new RuleBasedTriage();
    this.approval = opts.approval;
    if (opts.executor?.allowsUnrecordedExecution) {
      throw new Error(
        'EmailOperationsPipeline requires an ActionExecutor that enforces the durable execution-start marker; allowUnrecordedExecution executors are simulation/test only.',
      );
    }
    this.executor = opts.executor ?? new ActionExecutor();
    this.intelligence =
      opts.intelligence ??
      (opts.aiProvider ? new EmailIntelligenceService(opts.aiProvider, opts.aiConfig) : undefined);
    if (opts.store) {
      this.store = opts.store;
      this.ownsStore = false;
    } else {
      this.store = new SqliteMailOpsStore(':memory:');
      this.ownsStore = true;
    }
    this.approvalTimeoutMs = resolveApprovalTimeoutMs(opts.approvalTimeoutMs);

    const runtimeConfig =
      opts.runtimeConfig ??
      loadRuntimeConfig({
        DRY_RUN: 'true',
        ALLOW_EXTERNAL_WRITES: 'false',
      });
    this.gatekeeperBundle =
      opts.gatekeeperBundle ??
      createMailOpsGatekeeper({
        store: this.store,
        runtimeConfig,
        approvalTtlMs: RUNTIME_APPROVAL_LIMIT_MS,
      });
    this.gatekeeper = this.gatekeeperBundle.gatekeeper;

    this.planner = new PlannerLLM();
    const authorizationGate = createPipelineGatekeeperAuthorizationGate({
      bundle: this.gatekeeperBundle,
      getRunContext: (runId) => {
        const run = this.runs.get(runId);
        if (!run) return undefined;
        return {
          emailId: run.email.id,
          idempotencyKey: run.idempotencyKey,
          attempt: run.attempt,
          policyVerdict: run.policyVerdict,
          injectionSuspicious: run.injectionSuspicious,
          injectionMatches: run.injectionMatches,
        };
      },
      requestHumanApproval: (req) => this.resolvePipelineApproval(req),
    });

    this.runtime = new AgentRuntime({
      llmProvider: this.planner,
      defaultMaxSteps: 6,
      logLevel: 3 as never, // LogLevel.ERROR (enum is not exported from the package index)
      authorizationGate,
    });
    this.runtime.registerAgent(EmailOpsAgent as never);
    this.runtime.registerAgentInstance(AGENT_NAME, new EmailOpsAgent(this.executor));
  }

  private async resolvePipelineApproval(req: {
    requestId: string;
    runId: string;
    action: ActionType;
  }): Promise<PipelineApprovalResolution> {
    const { runId, action } = req;
    const reviewerLabel = this.approval.reviewerLabel ?? 'approval provider';
    const run = this.runs.get(runId);

    // Unknown run => reject. Never approve something we can't trace.
    if (!run) {
      return {
        status: 'invalid',
        note: 'Approval aborted: unknown pipeline run.',
        reviewerLabel,
      };
    }

    // Fail closed if we cannot record that approval was required.
    try {
      this.store.appendAuditEvent({
        idempotencyKey: run.idempotencyKey,
        runId,
        emailId: run.email.id,
        attempt: run.attempt,
        eventType: 'approval_required',
        outcome: 'pending',
        details: { action, gatekeeperApprovalId: req.requestId },
      });
    } catch (e) {
      const msg = redactSensitiveText(e instanceof Error ? e.message : String(e), 160);
      run.status = 'invalid';
      run.note = `Approval aborted: persistence audit failed (${msg}).`;
      this.executor.recordApproval(runId, 'invalid');
      return { status: 'invalid', note: run.note, reviewerLabel };
    }

    const outcome = await askForApproval(
      this.approval,
      {
        email: run.email,
        action,
        preview: this.executor.getDraftText(runId) ?? '(no preview available)',
      },
      this.approvalTimeoutMs,
    );

    const approvalEventType =
      outcome.status === 'approved'
        ? 'approval_approved'
        : outcome.status === 'rejected'
          ? 'approval_rejected'
          : 'approval_failed';
    try {
      this.store.appendAuditEvent({
        idempotencyKey: run.idempotencyKey,
        runId,
        emailId: run.email.id,
        attempt: run.attempt,
        eventType: approvalEventType,
        outcome: outcome.status,
        details: { action, note: outcome.note, gatekeeperApprovalId: req.requestId },
      });
    } catch (e) {
      // Fail closed: never allow an approval through if audit logging failed.
      const msg = redactSensitiveText(e instanceof Error ? e.message : String(e), 160);
      run.status = 'invalid';
      run.note = `Approval aborted: persistence audit failed (${msg}).`;
      this.executor.recordApproval(runId, 'invalid');
      return { status: 'invalid', note: run.note, reviewerLabel };
    }

    run.status = outcome.status;
    run.note = outcome.note;
    this.executor.recordApproval(runId, outcome.status);
    return { status: outcome.status, note: outcome.note, reviewerLabel };
  }

  /** Close the internal store if created by this pipeline (injected stores remain caller-owned). */
  close(): void {
    if (this.ownsStore) {
      this.store.close();
    }
  }

  private tryMarkFailed(
    idempotencyKey: string,
    runId: string,
    email: Email,
    attempt: number,
    errorDetail: string,
    extras: {
      triage?: TriageResult | null;
      proposedAction?: string | null;
      policyVerdict?: PolicyDecision['verdict'] | null;
      finalAction?: ActionType | null;
      approvalStatus?: ApprovalStatus | null;
      executionStatus?: ExecutionResult['status'] | null;
    } = {},
  ): void {
    try {
      this.store.appendAuditEvent({
        idempotencyKey,
        runId,
        emailId: email.id,
        attempt,
        eventType: 'execution_failed',
        outcome: 'failed',
        details: { detail: errorDetail },
      });
    } catch {
      /* best-effort audit on failure path */
    }
    try {
      this.store.finishProcessing({
        idempotencyKey,
        runId,
        status: 'failed',
        category: extras.triage?.category ?? null,
        urgency: extras.triage?.urgency ?? null,
        proposedAction: extras.proposedAction ?? null,
        policyVerdict: extras.policyVerdict ?? null,
        finalAction: extras.finalAction ?? null,
        approvalStatus: extras.approvalStatus ?? null,
        executionStatus: extras.executionStatus ?? 'failed',
        errorMessage: errorDetail,
      });
    } catch {
      /* best-effort status transition when storage is already degraded */
    }
  }

  async process(email: Email, opts?: ProcessOptions): Promise<PipelineReport> {
    const safeEmailId = email.id.replace(/[^A-Za-z0-9_-]/g, '_') || 'email';
    const runId = `${safeEmailId}-${++this.counter}-${randomUUID().slice(0, 8)}`;
    const idempotencyKey = opts?.idempotencyKey?.trim() || computeIdempotencyKey(email);

    // 0) Atomic persistence claim (idempotency enforced at the database layer).
    let claim: ClaimProcessingResult;
    try {
      claim = this.store.claimProcessing({
        idempotencyKey,
        runId,
        emailId: email.id,
        senderRedacted: maskEmailAddress(email.from),
        subjectRedacted: redactSensitiveText(email.subject, 160),
        contentHash: computeContentHash(email),
        allowRetry: opts?.allowRetry === true,
        acknowledgeUncertainOutcome: opts?.acknowledgeUncertainOutcome === true,
      });
    } catch (e) {
      const msg = redactSensitiveText(e instanceof Error ? e.message : String(e), 200);
      return {
        email,
        runId,
        idempotencyKey,
        attempt: 0,
        triage: null,
        proposedAction: null,
        policy: {
          verdict: 'block',
          action: null,
          reasons: [`Persistence layer unavailable (${msg}); failing safe without executing.`],
        },
        finalAction: null,
        approval: 'not_requested',
        approvalNote: 'Aborted before approval: persistence claim failed.',
        execution: {
          status: 'failed',
          simulated: true,
          detail: `Persistence failed safely before processing: ${msg}`,
        },
      };
    }

    if (claim.outcome === 'duplicate') {
      return {
        email,
        runId,
        idempotencyKey,
        attempt: claim.record.attemptCount,
        triage: null,
        proposedAction: null,
        policy: {
          verdict: 'block',
          action: null,
          reasons: [`Duplicate event skipped: ${claim.reason}`],
        },
        finalAction: null,
        approval: 'not_requested',
        approvalNote: 'Duplicate event skipped; no approval requested.',
        execution: {
          status: 'not_executed',
          simulated: true,
          detail: `Duplicate skipped (${claim.record.status}): ${claim.reason}`,
        },
        duplicate: {
          skipped: true,
          reason: claim.reason,
          existingRunId: claim.record.currentRunId,
          existingStatus: claim.record.status,
          retryable: claim.retryable,
        },
      };
    }

    const attempt = claim.record.attemptCount;

    // 1) Triage / AI Intelligence (untrusted recommendation only)
    let raw: unknown;
    let triageError: string | undefined;
    let intelligenceOutcome: EmailIntelligenceOutcome | undefined;

    if (this.intelligence) {
      // Record AI analysis start BEFORE invoking provider (fail-closed on audit failure).
      try {
        this.store.appendAuditEvent({
          idempotencyKey,
          runId,
          emailId: email.id,
          attempt,
          eventType: 'ai_analysis_started',
          outcome: 'started',
          details: {
            providerName: this.intelligence.provider.name,
            mode: this.intelligence.provider.mode,
          },
        });
      } catch (e) {
        const msg = redactSensitiveText(e instanceof Error ? e.message : String(e), 200);
        this.tryMarkFailed(idempotencyKey, runId, email, attempt, `Audit write failed before AI analysis: ${msg}`, {
          approvalStatus: 'not_requested',
        });
        return {
          email,
          runId,
          idempotencyKey,
          attempt,
          triage: null,
          proposedAction: null,
          policy: {
            verdict: 'block',
            action: null,
            reasons: [`Persistence audit write failed before AI analysis (${msg}); failing safe.`],
          },
          finalAction: null,
          approval: 'not_requested',
          approvalNote: 'Aborted before AI analysis: persistence audit write failed.',
          execution: {
            status: 'failed',
            simulated: true,
            detail: `Persistence failed safely before AI analysis: ${msg}`,
          },
        };
      }

      intelligenceOutcome = await this.intelligence.analyze(email, runId);

      // Record AI outcome & review/suggestion audit events (fail-closed on audit failure; never stores body/draft).
      try {
        if (intelligenceOutcome.status === 'rejected_security') {
          this.store.appendAuditEvent({
            idempotencyKey,
            runId,
            emailId: email.id,
            attempt,
            eventType: 'ai_analysis_rejected',
            outcome: 'rejected_security',
            details: {
              matches: intelligenceOutcome.matches,
              reasons: intelligenceOutcome.reviewReasons,
            },
          });
          this.store.appendAuditEvent({
            idempotencyKey,
            runId,
            emailId: email.id,
            attempt,
            eventType: 'ai_review_required',
            outcome: 'review_required',
            details: { reasons: intelligenceOutcome.reviewReasons },
          });
          triageError = intelligenceOutcome.reviewReasons.join(' ');
        } else if (intelligenceOutcome.status === 'rejected_invalid') {
          this.store.appendAuditEvent({
            idempotencyKey,
            runId,
            emailId: email.id,
            attempt,
            eventType: 'ai_analysis_rejected',
            outcome: 'rejected_invalid',
            details: {
              providerName: intelligenceOutcome.providerName,
              processingTimeMs: intelligenceOutcome.processingTimeMs,
              error: intelligenceOutcome.error,
            },
          });
          this.store.appendAuditEvent({
            idempotencyKey,
            runId,
            emailId: email.id,
            attempt,
            eventType: 'ai_review_required',
            outcome: 'review_required',
            details: { reasons: intelligenceOutcome.reviewReasons },
          });
          triageError = `AI output rejected: ${intelligenceOutcome.error}`;
        } else if (intelligenceOutcome.status === 'failed') {
          this.store.appendAuditEvent({
            idempotencyKey,
            runId,
            emailId: email.id,
            attempt,
            eventType: 'ai_analysis_failed',
            outcome: intelligenceOutcome.timedOut ? 'timeout' : 'error',
            details: {
              providerName: intelligenceOutcome.providerName,
              processingTimeMs: intelligenceOutcome.processingTimeMs,
              timedOut: intelligenceOutcome.timedOut,
              error: intelligenceOutcome.error,
            },
          });
          this.store.appendAuditEvent({
            idempotencyKey,
            runId,
            emailId: email.id,
            attempt,
            eventType: 'ai_review_required',
            outcome: 'review_required',
            details: { reasons: intelligenceOutcome.reviewReasons },
          });
          triageError = `AI provider failed: ${intelligenceOutcome.error}`;
        } else {
          const { result, confidenceTier, reviewRequired, reviewReasons } = intelligenceOutcome;
          this.store.appendAuditEvent({
            idempotencyKey,
            runId,
            emailId: email.id,
            attempt,
            eventType: 'ai_analysis_completed',
            outcome: intelligenceOutcome.status,
            details: {
              providerName: result.metadata.providerName,
              model: result.metadata.model,
              mode: result.metadata.mode,
              processingTimeMs: result.metadata.processingTimeMs,
              category: result.category,
              priority: result.priority,
              intent: result.intent,
              suggestedNextAction: result.suggestedNextAction,
              confidence: result.confidence,
              confidenceTier,
              isUncertain: result.uncertainty.isUncertain,
            },
          });
          if (reviewRequired) {
            this.store.appendAuditEvent({
              idempotencyKey,
              runId,
              emailId: email.id,
              attempt,
              eventType: 'ai_review_required',
              outcome: 'review_required',
              details: {
                confidence: result.confidence,
                confidenceTier,
                reasons: reviewReasons,
                missingContextCount: result.uncertainty.missingContext.length,
              },
            });
          }
          if (result.suggestedResponse) {
            // Log recommendation metadata only — never store the suggested draft body in SQLite.
            this.store.appendAuditEvent({
              idempotencyKey,
              runId,
              emailId: email.id,
              attempt,
              eventType: 'ai_suggestion_generated',
              outcome: 'draft_recommendation',
              details: {
                suggestedNextAction: result.suggestedNextAction,
                requiresHumanReview: result.suggestedResponse.requiresHumanReview,
                missingInformationCount: result.suggestedResponse.missingInformation.length,
              },
            });
          }
          raw = mapIntelligenceToTriageRecommendation(email, intelligenceOutcome);
        }
      } catch (e) {
        const msg = redactSensitiveText(e instanceof Error ? e.message : String(e), 200);
        this.tryMarkFailed(idempotencyKey, runId, email, attempt, `Audit write failed after AI analysis: ${msg}`, {
          approvalStatus: 'not_requested',
        });
        return {
          email,
          runId,
          idempotencyKey,
          attempt,
          triage: null,
          proposedAction: null,
          policy: {
            verdict: 'block',
            action: null,
            reasons: [`Persistence audit write failed after AI analysis (${msg}); failing safe.`],
          },
          finalAction: null,
          approval: 'not_requested',
          approvalNote: 'Aborted after AI analysis: persistence audit write failed.',
          execution: {
            status: 'failed',
            simulated: true,
            detail: `Persistence failed safely after AI analysis: ${msg}`,
          },
          intelligence: intelligenceOutcome,
        };
      }
    } else {
      try {
        raw = await this.triage.triage(email);
      } catch (e) {
        triageError = `triage engine threw: ${(e as Error).message}`;
      }
    }

    // 2) Validate before anything else sees it
    const validation = triageError ? { ok: false as const, error: triageError } : validateTriage(raw);
    const triage = validation.ok ? validation.triage : null;

    // 3) Policy gate on the proposed action
    const proposed = triage ? triage.suggestedAction : null;
    const policy: PolicyDecision = triage
      ? evaluateAction(email, triage, proposed)
      : {
          verdict: 'block',
          action: null,
          reasons: [`Triage output invalid or missing (${validation.ok ? 'unknown' : validation.error}); failing safe.`],
          fallbackAction: 'flag_for_review',
        };

    // 4) If blocked, the only thing we may do is the safe fallback - which also goes through the gate.
    let effective = policy;
    let fallbackPolicy: PolicyDecision | undefined;
    if (policy.verdict === 'block' && policy.fallbackAction) {
      fallbackPolicy = evaluateAction(email, triage, policy.fallbackAction);
      effective = { ...fallbackPolicy, reasons: [...policy.reasons, ...fallbackPolicy.reasons] };
    }

    const base = {
      email,
      runId,
      idempotencyKey,
      attempt,
      triage,
      validationError: validation.ok ? undefined : validation.error,
      proposedAction: proposed,
      policy,
      fallbackPolicy,
      finalAction: effective.verdict === 'block' ? null : effective.action,
      ...(intelligenceOutcome ? { intelligence: intelligenceOutcome } : {}),
    };

    // Record policy audit events BEFORE any execution or approval occurs (fail-closed).
    try {
      this.store.appendAuditEvent({
        idempotencyKey,
        runId,
        emailId: email.id,
        attempt,
        eventType: 'policy_decision_produced',
        outcome: policy.verdict,
        details: {
          category: triage?.category ?? null,
          urgency: triage?.urgency ?? null,
          proposedAction: proposed,
          policyVerdict: policy.verdict,
          effectiveVerdict: effective.verdict,
          finalAction: base.finalAction,
          reasons: policy.reasons,
          validationError: base.validationError ?? null,
        },
      });
      if (policy.verdict === 'block') {
        this.store.appendAuditEvent({
          idempotencyKey,
          runId,
          emailId: email.id,
          attempt,
          eventType: 'processing_blocked',
          outcome: effective.verdict === 'block' ? 'blocked' : 'fallback_review',
          details: {
            proposedAction: proposed,
            fallbackAction: fallbackPolicy?.action ?? null,
            reasons: policy.reasons,
          },
        });
      }
    } catch (e) {
      const msg = redactSensitiveText(e instanceof Error ? e.message : String(e), 200);
      this.tryMarkFailed(idempotencyKey, runId, email, attempt, `Audit write failed before execution: ${msg}`, {
        triage,
        proposedAction: proposed,
        policyVerdict: policy.verdict,
        finalAction: null,
        approvalStatus: 'not_requested',
      });
      return {
        ...base,
        finalAction: null,
        approval: 'not_requested',
        approvalNote: 'Aborted before execution: persistence audit write failed.',
        execution: {
          status: 'failed',
          simulated: true,
          detail: `Persistence failed safely before execution: ${msg}`,
        },
      };
    }

    if (effective.verdict === 'block' || !effective.action) {
      try {
        this.store.finishProcessing({
          idempotencyKey,
          runId,
          status: 'blocked',
          category: triage?.category ?? null,
          urgency: triage?.urgency ?? null,
          proposedAction: proposed,
          policyVerdict: policy.verdict,
          finalAction: null,
          approvalStatus: 'not_requested',
          executionStatus: 'not_executed',
          errorMessage: policy.reasons.join(' '),
        });
      } catch (e) {
        const msg = redactSensitiveText(e instanceof Error ? e.message : String(e), 200);
        return {
          ...base,
          approval: 'not_requested',
          approvalNote: 'Blocked by policy; persistence finalization failed.',
          execution: {
            status: 'failed',
            simulated: true,
            detail: `Persistence failed while recording blocked outcome: ${msg}`,
          },
        };
      }
      return {
        ...base,
        approval: 'not_requested',
        approvalNote: 'Blocked by policy; nobody was asked to approve.',
        execution: { status: 'not_executed', simulated: true, detail: 'Blocked by policy gate.' },
      };
    }

    // Record execution attempt BEFORE authorizing executor or invoking HazelJS agent (fail-closed).
    try {
      this.store.appendAuditEvent({
        idempotencyKey,
        runId,
        emailId: email.id,
        attempt,
        eventType: 'execution_attempted',
        outcome: 'started',
        details: {
          action: effective.action,
          requiresApproval: effective.verdict === 'require_approval',
        },
      });
    } catch (e) {
      const msg = redactSensitiveText(e instanceof Error ? e.message : String(e), 200);
      this.tryMarkFailed(idempotencyKey, runId, email, attempt, `Audit write failed before execution: ${msg}`, {
        triage,
        proposedAction: proposed,
        policyVerdict: policy.verdict,
        finalAction: effective.action,
        approvalStatus: 'not_requested',
      });
      return {
        ...base,
        approval: 'not_requested',
        approvalNote: 'Aborted before execution: persistence audit write failed.',
        execution: {
          status: 'failed',
          simulated: true,
          detail: `Persistence failed safely before execution: ${msg}`,
        },
      };
    }

    // 5) Register the authorization, then run the agent.
    this.executor.authorize(runId, email, effective, {
      draftText: effective.action === 'draft_reply' ? triage?.draftResponse : undefined,
      label: triage?.category,
      // Durably record the moment the action boundary is crossed, so crash recovery can tell
      // "never started" (safe to retry) from "may have executed" (outcome uncertain).
      beforeExecute: () => this.store.markExecutionStarted(idempotencyKey, runId),
    });
    const injectionScan = scanForInjection(email.subject, email.body, email.from);
    this.runs.set(runId, {
      email,
      idempotencyKey,
      attempt,
      policyVerdict: effective.verdict,
      injectionSuspicious: injectionScan.suspicious,
      injectionMatches: injectionScan.matches,
      status: effective.verdict === 'require_approval' ? 'invalid' : 'not_required',
      note: effective.verdict === 'require_approval' ? 'No approval was recorded.' : 'No approval required.',
    });

    let agentError: string | undefined;
    try {
      try {
        await this.runtime.execute(AGENT_NAME, buildInstruction(runId, effective.action), {
          sessionId: runId,
          enableMemory: false,
        });
      } catch (e) {
        agentError = (e as Error).message;
      }

      const run = this.runs.get(runId)!;
      // The one-shot authorization was consumed (the action boundary was crossed) but no result was
      // recorded: the side effect may or may not have happened. Never report this as a plain retryable failure.
      const outcomeUncertain =
        this.executor.getResult(runId) === undefined && this.executor.hasExecutionStarted(runId);
      const execution: ExecutionResult =
        this.executor.getResult(runId) ??
        (outcomeUncertain
          ? {
              status: 'failed',
              simulated: true,
              detail: `Outcome UNCERTAIN: the action started but no result was recorded; it will not be retried automatically${agentError ? `: ${agentError}` : '.'}`,
            }
          : agentError
            ? { status: 'failed', simulated: true, detail: `Agent run failed safely: ${agentError}` }
            : {
                status: 'not_executed',
                simulated: true,
                detail:
                  effective.verdict === 'require_approval'
                    ? `Not executed: approval ${run.status}.`
                    : 'Agent finished without executing an action.',
              });

      if (outcomeUncertain) {
        try {
          this.store.appendAuditEvent({
            idempotencyKey,
            runId,
            emailId: email.id,
            attempt,
            eventType: 'execution_outcome_uncertain',
            outcome: 'uncertain',
            details: { action: effective.action, detail: redactSensitiveText(agentError ?? '', 160) },
          });
        } catch {
          /* the uncertain flag below is still persisted by finishProcessing */
        }
      }

      const finalStatus: Exclude<ProcessingStatus, 'processing' | 'interrupted'> =
        execution.status === 'simulated_executed'
          ? 'completed'
          : run.status === 'rejected' && execution.status === 'not_executed'
            ? 'rejected'
            : 'failed';

      try {
        if (finalStatus === 'completed') {
          this.store.appendAuditEvent({
            idempotencyKey,
            runId,
            emailId: email.id,
            attempt,
            eventType: 'execution_completed',
            outcome: execution.status,
            details: {
              action: effective.action,
              simulated: execution.simulated,
              detail: execution.detail,
            },
          });
        } else if (finalStatus === 'failed') {
          this.store.appendAuditEvent({
            idempotencyKey,
            runId,
            emailId: email.id,
            attempt,
            eventType: 'execution_failed',
            outcome: execution.status,
            details: {
              action: effective.action,
              approval: run.status,
              detail: execution.detail,
            },
          });
        }

        this.store.finishProcessing({
          idempotencyKey,
          runId,
          status: finalStatus,
          category: triage?.category ?? null,
          urgency: triage?.urgency ?? null,
          proposedAction: proposed,
          policyVerdict: policy.verdict,
          finalAction: effective.action,
          approvalStatus: run.status,
          executionStatus: execution.status,
          errorMessage: finalStatus === 'failed' ? execution.detail : null,
          outcomeUncertain,
        });
      } catch (e) {
        const msg = redactSensitiveText(e instanceof Error ? e.message : String(e), 200);
        return {
          ...base,
          approval: run.status,
          approvalNote: run.note,
          execution: {
            status: 'failed',
            simulated: true,
            detail: `Persistence failed while finalizing run: ${msg}`,
          },
        };
      }

      return { ...base, approval: run.status, approvalNote: run.note, execution };
    } finally {
      // Per-run state is only needed while the run is in flight.
      this.runs.delete(runId);
      this.planner.forget(runId);
      this.executor.release(runId);
    }
  }
}
