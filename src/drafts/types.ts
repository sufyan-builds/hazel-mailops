/**
 * Types, contracts, and error model for Phase 5 Human-Approved Email Drafting.
 *
 * Security invariants:
 *  - Drafts are locally persisted draft recommendations ONLY — there is no email-sending
 *    capability anywhere in this workflow.
 *  - AI providers propose draft text; deterministic validators check safety; explicit human
 *    reviewers approve exact immutable versions bound by `versionNumber` and `contentHash`.
 */
import type { AiProviderMode, EmailIntelligenceOutcome, EmailIntelligenceOutput } from '../ai/types';
import { redactSensitiveText } from '../persistence/redact';
import type { Email } from '../types';

export const DRAFT_STATUSES = [
  'generated',
  'pending_review',
  'approved',
  'rejected',
  'revision_requested',
  'superseded',
  'expired',
] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

export const DRAFT_DECISION_TYPES = ['approved', 'rejected', 'revision_requested'] as const;
export type DraftDecisionType = (typeof DRAFT_DECISION_TYPES)[number];

export type DraftErrorCode =
  | 'DRAFT_NOT_FOUND'
  | 'VERSION_NOT_FOUND'
  | 'DUPLICATE_DRAFT'
  | 'INVALID_TRANSITION'
  | 'STALE_VERSION'
  | 'CONTENT_HASH_MISMATCH'
  | 'CONCURRENT_MODIFICATION'
  | 'VALIDATION_FAILED'
  | 'SECURITY_BLOCKED'
  | 'INVALID_ACTOR'
  | 'PERSISTENCE_ERROR';

export class DraftWorkflowError extends Error {
  readonly code: DraftErrorCode;

  constructor(code: DraftErrorCode, message: string, cause?: unknown) {
    super(redactSensitiveText(message, 260));
    this.name = 'DraftWorkflowError';
    this.code = code;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

/** Optional thread message context passed into context-aware drafting (treated as untrusted). */
export interface DraftThreadContextMessage {
  id: string;
  from: string;
  subject: string;
  body: string;
  receivedAt?: string | null;
}

/** Communication styles a reviewer can ask for. Tone changes wording only; it never relaxes factual checks. */
export const DRAFT_TONES = ['professional', 'friendly', 'formal', 'concise', 'apologetic', 'follow_up'] as const;
export type DraftTone = (typeof DRAFT_TONES)[number];

/** Provider-independent request for generating or revising a draft response. */
export interface DraftGenerationRequest {
  requestId: string;
  systemInstructions: string;
  untrustedSourceEmail: {
    id: string;
    threadId?: string | null;
    from: string;
    subject: string;
    body: string;
  };
  untrustedThreadContext: DraftThreadContextMessage[];
  intelligence: EmailIntelligenceOutput;
  /** Requested communication style. Wording only: facts are validated independently of tone. */
  tone?: DraftTone;
  /** Present only when generating a controlled revision from an existing version. */
  revision?: {
    previousVersionNumber: number;
    previousSubject: string;
    previousBody: string;
    /** Explicit human guidance for tone/content changes; NEVER grants authorization. */
    humanInstructions: string;
  };
}

/** Strict validated output produced by any draft generation provider. */
export interface ValidatedDraftCandidate {
  recipient: string;
  subject: string;
  body: string;
  explanation: string;
  missingInformation: string[];
  requiresHumanReview: true;
  confidence: number;
  metadata: {
    providerName: string;
    model: string;
    mode: AiProviderMode;
    processingTimeMs: number;
  };
}

/** Top-level persistent draft record (one per source email). */
export interface DraftRecord {
  draftId: string;
  sourceEmailId: string;
  sourceThreadId: string | null;
  sourceIdempotencyKey: string | null;
  sourceSenderRedacted: string;
  sourceSubjectRedacted: string;
  sourceContentHash: string;
  status: DraftStatus;
  currentVersion: number;
  approvedVersion: number | null;
  /** Monotonic optimistic-concurrency counter incremented on every state change. */
  lockVersion: number;
  hasBlockingWarning: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Immutable version snapshot of a locally persisted draft. */
export interface DraftVersionRecord {
  id: number;
  draftId: string;
  versionNumber: number;
  /** SHA-256 hex digest of canonical `{ recipient, subject, body }`. */
  contentHash: string;
  recipient: string;
  subject: string;
  body: string;
  explanation: string;
  missingInformation: string[];
  securityWarnings: string[];
  confidence: number;
  requiresHumanReview: true;
  validationPassed: boolean;
  validationErrors: string[];
  providerName: string;
  providerMode: AiProviderMode;
  revisionInstruction: string | null;
  status: DraftStatus;
  createdAt: string;
}

/** Immutable record of an explicit human decision on a specific draft version. */
export interface DraftDecisionRecord {
  id: number;
  decisionId: string;
  draftId: string;
  versionNumber: number;
  versionContentHash: string;
  decision: DraftDecisionType;
  actor: string;
  reason: string | null;
  decidedAt: string;
}

/** Read-only enriched decision row joined with source draft metadata for Approval History views. */
export interface DraftDecisionHistoryEntry extends DraftDecisionRecord {
  sourceEmailId: string;
  sourceThreadId: string | null;
  sourceSenderRedacted: string;
  sourceSubjectRedacted: string;
  currentDraftStatus: DraftStatus;
  currentVersion: number;
}

/** Full review bundle presented to a human reviewer. */
export interface DraftBundle {
  draft: DraftRecord;
  currentVersion: DraftVersionRecord;
  versions: DraftVersionRecord[];
  decisions: DraftDecisionRecord[];
}

export interface GenerateDraftInput {
  email: Email;
  threadId?: string | null;
  threadContext?: DraftThreadContextMessage[];
  /**
   * Related messages from OTHER threads, used ONLY to check the draft's claims (they are not sent to the AI provider).
   * Lets the evidence layer see conflicts such as two senders quoting different prices.
   */
  evidenceContext?: DraftThreadContextMessage[];
  /** Optional pre-computed Phase 3 intelligence outcome; if omitted, analyzed automatically. */
  intelligenceOutcome?: EmailIntelligenceOutcome;
  sourceIdempotencyKey?: string | null;
  /** Optional communication style for the generated reply (default: professional). */
  tone?: DraftTone;
  /**
   * When true (explicit human "Draft a Reply" click), allows generating a local `pending_review`
   * draft even when AI flagged benign missing context (`needs_review` with confidence >= 0.60),
   * while STILL strictly blocking prompt injection, invalid output, and policy blocks.
   */
  allowUncertainExplicitDraft?: boolean;
}

export type GenerateDraftOutcome =
  | {
      outcome: 'created';
      bundle: DraftBundle;
    }
  | {
      outcome: 'duplicate';
      bundle: DraftBundle;
      reason: string;
    }
  | {
      outcome: 'review_required';
      reasons: string[];
      validationErrors?: string[];
      securityMatches?: string[];
    }
  | {
      outcome: 'failed';
      error: string;
      timedOut: boolean;
    };

export interface ApproveDraftInput {
  draftId: string;
  versionNumber: number;
  /** Must match the exact SHA-256 content hash of the version shown to the human reviewer. */
  expectedContentHash: string;
  /** Explicit human reviewer identifier (never empty, AI, or email-derived). */
  actor: string;
  /** Optional optimistic-concurrency lock version check. */
  expectedLockVersion?: number;
}

export interface RejectDraftInput {
  draftId: string;
  versionNumber: number;
  actor: string;
  reason?: string;
  expectedLockVersion?: number;
}

export interface RequestRevisionInput {
  draftId: string;
  versionNumber: number;
  actor: string;
  instructions: string;
  expectedLockVersion?: number;
}

export interface GenerateRevisionInput {
  draftId: string;
  sourceEmail: Email;
  threadContext?: DraftThreadContextMessage[];
  /** See `GenerateDraftInput.evidenceContext`. */
  evidenceContext?: DraftThreadContextMessage[];
  intelligenceOutcome?: EmailIntelligenceOutcome;
  allowUncertainExplicitDraft?: boolean;
}

export interface ManualEditDraftInput {
  draftId: string;
  actor: string;
  subject: string;
  body: string;
  note?: string;
  expectedLockVersion?: number;
}

export interface DraftRecoveryResult {
  recoveredCount: number;
  recoveredDraftIds: string[];
}

export interface DraftQueryFilter {
  status?: DraftStatus;
  limit?: number;
}
