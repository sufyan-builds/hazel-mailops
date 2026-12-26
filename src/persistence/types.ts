/**
 * Persistence, idempotency, and audit-trail contracts.
 *
 * Kept decoupled from triage, policy, and HazelJS runtime code so storage can
 * be swapped (in-memory SQLite for unit tests/demos, file-backed SQLite for
 * durable local runs) without changing business logic.
 */
import type {
  ActionType,
  ApprovalStatus,
  Category,
  ExecutionStatus,
  PolicyVerdict,
  Urgency,
} from '../types';

/**
 * Lifecycle state of an idempotent email-processing record.
 *
 *  - `processing`  : actively claimed; never treated as completed.
 *  - `completed`   : terminal — action executed (simulated) cleanly.
 *  - `rejected`    : terminal — human explicitly rejected approval.
 *  - `blocked`     : terminal — blocked by policy with no allowed fallback.
 *  - `failed`      : retryable — error, refused execution, or failed/timed-out approval.
 *  - `interrupted` : retryable — recovered after an unexpected crash/restart mid-processing.
 */
export type ProcessingStatus =
  | 'processing'
  | 'completed'
  | 'rejected'
  | 'blocked'
  | 'failed'
  | 'interrupted';

export interface ProcessingRecord {
  idempotencyKey: string;
  currentRunId: string;
  emailId: string;
  /** Redacted/masked sender metadata (never raw credentials or full body). */
  senderRedacted: string;
  /** Sanitized, truncated, secret-redacted subject preview. */
  subjectRedacted: string;
  /** SHA-256 hex digest of normalized email fields for traceability without storing body text. */
  contentHash: string;
  status: ProcessingStatus;
  attemptCount: number;
  category: Category | null;
  urgency: Urgency | null;
  proposedAction: string | null;
  policyVerdict: PolicyVerdict | null;
  finalAction: ActionType | null;
  approvalStatus: ApprovalStatus | null;
  executionStatus: ExecutionStatus | null;
  /** Always true in Phase 2 (enforced at the persistence layer as well). */
  simulated: true;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  /** When the pipeline recorded that the action boundary was crossed for the current run (null = never reached). */
  executionStartedAt: string | null;
  /**
   * True when the run may have performed its side effect but the outcome was not durably recorded
   * (crash/restart or agent error after the action started). Such a record is never silently retried.
   */
  outcomeUncertain: boolean;
}

export interface ClaimProcessingInput {
  idempotencyKey: string;
  runId: string;
  emailId: string;
  senderRedacted: string;
  subjectRedacted: string;
  contentHash: string;
  /** When true, a previously `failed` or `interrupted` record may be atomically reclaimed. */
  allowRetry?: boolean;
  /**
   * Explicitly acknowledges that a previous run's outcome is uncertain (it may already have executed).
   * Required, in addition to `allowRetry`, to reclaim a record flagged `outcomeUncertain`.
   */
  acknowledgeUncertainOutcome?: boolean;
}

export type ClaimProcessingResult =
  | {
      outcome: 'claimed';
      record: ProcessingRecord;
      isRetry: boolean;
      previousRunId?: string;
    }
  | {
      outcome: 'duplicate';
      record: ProcessingRecord;
      retryable: boolean;
      reason: string;
      /**
       * Present when the duplicate was refused for a stronger reason than "already handled":
       *  - `payload_mismatch`: the key was reused with different content (never retryable);
       *  - `uncertain_outcome`: the previous outcome is unknown and was not acknowledged.
       */
      conflict?: 'payload_mismatch' | 'uncertain_outcome';
    };

export interface FinishProcessingInput {
  idempotencyKey: string;
  runId: string;
  status: Exclude<ProcessingStatus, 'processing' | 'interrupted'>;
  category?: Category | null;
  urgency?: Urgency | null;
  proposedAction?: string | null;
  policyVerdict?: PolicyVerdict | null;
  finalAction?: ActionType | null;
  approvalStatus?: ApprovalStatus | null;
  executionStatus?: ExecutionStatus | null;
  errorMessage?: string | null;
  /** Mark that the action may have executed but its outcome could not be confirmed. */
  outcomeUncertain?: boolean;
}

export type AuditEventType =
  | 'processing_started'
  | 'retry_started'
  | 'duplicate_detected'
  | 'idempotency_conflict'
  | 'execution_outcome_uncertain'
  | 'gmail_sync_started'
  | 'gmail_page_fetched'
  | 'gmail_message_normalized'
  | 'gmail_message_skipped'
  | 'gmail_provider_retry'
  | 'gmail_provider_error'
  | 'gmail_sync_completed'
  | 'gmail_oauth_started'
  | 'gmail_oauth_connected'
  | 'gmail_oauth_failed'
  | 'gmail_oauth_refreshed'
  | 'gmail_oauth_disconnected'
  | 'ai_analysis_started'
  | 'ai_analysis_completed'
  | 'ai_analysis_failed'
  | 'ai_analysis_rejected'
  | 'ai_review_required'
  | 'ai_suggestion_generated'
  | 'draft_generation_started'
  | 'draft_generated'
  | 'draft_validation_failed'
  | 'draft_generation_failed'
  | 'draft_duplicate_skipped'
  | 'draft_pending_review'
  | 'draft_approved'
  | 'draft_rejected'
  | 'draft_revision_requested'
  | 'draft_edited'
  | 'draft_version_created'
  | 'draft_approval_blocked'
  | 'draft_recovered'
  | 'followup_status_updated'
  | 'feedback_recorded'
  | 'draft_external_claim_started'
  | 'draft_external_claim_blocked'
  | 'draft_external_sync_succeeded'
  | 'draft_external_sync_failed'
  | 'draft_external_sync_uncertain'
  | 'draft_external_claim_recovered'
  | 'policy_decision_produced'
  | 'processing_blocked'
  | 'gatekeeper_allowed'
  | 'gatekeeper_denied'
  | 'gatekeeper_approval_required'
  | 'gatekeeper_approval_resolved'
  | 'gatekeeper_tool_executed'
  | 'gatekeeper_tool_failed'
  | 'approval_required'
  | 'approval_approved'
  | 'approval_rejected'
  | 'approval_failed'
  | 'execution_attempted'
  | 'execution_completed'
  | 'execution_failed'
  | 'recovery_performed';

export interface AuditEvent {
  id: number;
  eventId: string;
  timestamp: string;
  /** Message idempotency key (null for mailbox-level or provider-level audit events). */
  idempotencyKey: string | null;
  runId: string;
  emailId: string;
  attempt: number;
  eventType: AuditEventType;
  outcome: string | null;
  /** Sanitized, secret-redacted structured context (never email bodies or credentials). */
  details: Record<string, unknown>;
}

export interface AppendAuditEventInput {
  /** Message idempotency key, or null for mailbox/sync-level events without a processing record. */
  idempotencyKey: string | null;
  runId: string;
  emailId: string;
  attempt: number;
  eventType: AuditEventType;
  outcome?: string | null;
  details?: Record<string, unknown>;
}

export interface AuditQueryFilter {
  idempotencyKey?: string;
  runId?: string;
  emailId?: string;
  eventType?: AuditEventType;
  limit?: number;
  /** Sort direction by event sequence ID (`'asc'` default, `'desc'` for most recent). */
  order?: 'asc' | 'desc';
}

export interface RecoveryOptions {
  /**
   * Mark `processing` records whose `updatedAt` is at or before `now - staleAfterMs`
   * as `interrupted`. Defaults to `0` (appropriate at fresh single-process startup).
   */
  staleAfterMs?: number;
  /** Optional clock override for deterministic tests. */
  now?: Date;
}

export interface RecoveryResult {
  recoveredCount: number;
  recoveredRecords: ProcessingRecord[];
}

/**
 * Application persistence interface.
 *
 * Notice that audit events are intentionally append-only at the interface
 * level: no update or delete methods are exposed.
 */
export interface MailOpsStore {
  /** Atomically claim an idempotency key for processing, or report a duplicate. */
  claimProcessing(input: ClaimProcessingInput): ClaimProcessingResult;

  /**
   * Durably records that the action boundary is about to be crossed for this run. Throws (fail closed)
   * if the run does not hold the in-flight claim. Required: a store that cannot record it must not be used to execute actions. Used to tell "never started" from "may have run" on recovery.
   */
  markExecutionStarted(idempotencyKey: string, runId: string): void;

  /** Transition an active `processing` record to its final outcome. */
  finishProcessing(input: FinishProcessingInput): ProcessingRecord;

  /** Look up a processing record by its stable idempotency key. */
  getByIdempotencyKey(idempotencyKey: string): ProcessingRecord | undefined;

  /** Look up a processing record by its current run ID. */
  getByRunId(runId: string): ProcessingRecord | undefined;

  /** List recent processing records (newest first). */
  listRecords(filter?: { status?: ProcessingStatus; limit?: number }): ProcessingRecord[];

  /** Append a sanitized audit event (append-only). */
  appendAuditEvent(input: AppendAuditEventInput): AuditEvent;

  /** Read audit events in chronological order (oldest first). */
  listAuditEvents(filter?: AuditQueryFilter): AuditEvent[];

  /** Recover stale in-flight `processing` records as `interrupted` (retryable). */
  recoverInterruptedRuns(options?: RecoveryOptions): RecoveryResult;

  /** Release underlying resources (file handles, SQLite connection). */
  close(): void;
}
