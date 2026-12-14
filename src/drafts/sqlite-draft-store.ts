/**
 * SQLite persistence for locally stored email drafts, immutable draft versions,
 * and explicit human review decisions.
 *
 * Shares the exact same SQLite database connection and unified `audit_events`
 * table managed by `SqliteMailOpsStore` (no second database, safe additive
 * tables preserving all Phase 2–4 records).
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';
import type { AiProviderMode } from '../ai/types';
import { redactSensitiveText } from '../persistence/redact';
import type { SqliteMailOpsStore } from '../persistence/sqlite-store';
import type { AuditEventType } from '../persistence/types';
import { assertValidDraftTransition } from './lifecycle';
import {
  DraftWorkflowError,
  type DraftBundle,
  type DraftDecisionHistoryEntry,
  type DraftDecisionRecord,
  type DraftDecisionType,
  type DraftQueryFilter,
  type DraftRecord,
  type DraftRecoveryResult,
  type DraftStatus,
  type DraftVersionRecord,
} from './types';

const DRAFT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS drafts (
  draft_id                TEXT PRIMARY KEY,
  source_email_id         TEXT NOT NULL UNIQUE,
  source_thread_id        TEXT,
  source_idempotency_key  TEXT,
  source_sender_redacted  TEXT NOT NULL,
  source_subject_redacted TEXT NOT NULL,
  source_content_hash     TEXT NOT NULL,
  status                  TEXT NOT NULL CHECK (status IN ('generated', 'pending_review', 'approved', 'rejected', 'revision_requested', 'superseded', 'expired')),
  current_version         INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  approved_version        INTEGER,
  lock_version            INTEGER NOT NULL DEFAULT 1 CHECK (lock_version >= 1),
  has_blocking_warning    INTEGER NOT NULL DEFAULT 0 CHECK (has_blocking_warning IN (0, 1)),
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drafts_status_updated
  ON drafts (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS draft_versions (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  draft_id                TEXT NOT NULL,
  version_number          INTEGER NOT NULL CHECK (version_number >= 1),
  content_hash            TEXT NOT NULL,
  recipient               TEXT NOT NULL,
  subject                 TEXT NOT NULL,
  body                    TEXT NOT NULL,
  explanation             TEXT NOT NULL,
  missing_information_json TEXT NOT NULL,
  security_warnings_json  TEXT NOT NULL,
  confidence              REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  requires_human_review   INTEGER NOT NULL DEFAULT 1 CHECK (requires_human_review = 1),
  validation_passed       INTEGER NOT NULL CHECK (validation_passed IN (0, 1)),
  validation_errors_json  TEXT NOT NULL,
  provider_name           TEXT NOT NULL,
  provider_mode           TEXT NOT NULL CHECK (provider_mode IN ('mock', 'live')),
  revision_instruction    TEXT,
  status                  TEXT NOT NULL CHECK (status IN ('generated', 'pending_review', 'approved', 'rejected', 'revision_requested', 'superseded', 'expired')),
  created_at              TEXT NOT NULL,
  UNIQUE (draft_id, version_number),
  FOREIGN KEY (draft_id) REFERENCES drafts(draft_id)
);

CREATE INDEX IF NOT EXISTS idx_draft_versions_draft_ver
  ON draft_versions (draft_id, version_number ASC);

CREATE TABLE IF NOT EXISTS draft_decisions (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  decision_id             TEXT NOT NULL UNIQUE,
  draft_id                TEXT NOT NULL,
  version_number          INTEGER NOT NULL CHECK (version_number >= 1),
  version_content_hash    TEXT NOT NULL,
  decision                TEXT NOT NULL CHECK (decision IN ('approved', 'rejected', 'revision_requested')),
  actor                   TEXT NOT NULL,
  reason                  TEXT,
  decided_at              TEXT NOT NULL,
  FOREIGN KEY (draft_id) REFERENCES drafts(draft_id)
);

CREATE INDEX IF NOT EXISTS idx_draft_decisions_draft
  ON draft_decisions (draft_id, id ASC);

CREATE TRIGGER IF NOT EXISTS trg_draft_versions_immutable_approved_update
BEFORE UPDATE ON draft_versions
WHEN OLD.status = 'approved'
BEGIN
  SELECT RAISE(ABORT, 'Approved draft version is immutable and cannot be modified.');
END;

CREATE TRIGGER IF NOT EXISTS trg_draft_versions_immutable_approved_delete
BEFORE DELETE ON draft_versions
WHEN OLD.status = 'approved'
BEGIN
  SELECT RAISE(ABORT, 'Approved draft version is immutable and cannot be deleted.');
END;
`;

type SqlRow = Record<string, SQLOutputValue>;

function parseStringArray(raw: SQLOutputValue): string[] {
  try {
    const parsed = JSON.parse(String(raw));
    if (Array.isArray(parsed)) return parsed.map((v) => String(v));
  } catch {
    /* fallback empty */
  }
  return [];
}

function rowToDraft(row: SqlRow): DraftRecord {
  return {
    draftId: String(row.draft_id),
    sourceEmailId: String(row.source_email_id),
    sourceThreadId: row.source_thread_id === null || row.source_thread_id === undefined ? null : String(row.source_thread_id),
    sourceIdempotencyKey:
      row.source_idempotency_key === null || row.source_idempotency_key === undefined
        ? null
        : String(row.source_idempotency_key),
    sourceSenderRedacted: String(row.source_sender_redacted),
    sourceSubjectRedacted: String(row.source_subject_redacted),
    sourceContentHash: String(row.source_content_hash),
    status: String(row.status) as DraftStatus,
    currentVersion: Number(row.current_version),
    approvedVersion:
      row.approved_version === null || row.approved_version === undefined ? null : Number(row.approved_version),
    lockVersion: Number(row.lock_version),
    hasBlockingWarning: Number(row.has_blocking_warning) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToVersion(row: SqlRow): DraftVersionRecord {
  return {
    id: Number(row.id),
    draftId: String(row.draft_id),
    versionNumber: Number(row.version_number),
    contentHash: String(row.content_hash),
    recipient: String(row.recipient),
    subject: String(row.subject),
    body: String(row.body),
    explanation: String(row.explanation),
    missingInformation: parseStringArray(row.missing_information_json),
    securityWarnings: parseStringArray(row.security_warnings_json),
    confidence: Number(row.confidence),
    requiresHumanReview: true,
    validationPassed: Number(row.validation_passed) === 1,
    validationErrors: parseStringArray(row.validation_errors_json),
    providerName: String(row.provider_name),
    providerMode: String(row.provider_mode) as AiProviderMode,
    revisionInstruction:
      row.revision_instruction === null || row.revision_instruction === undefined
        ? null
        : String(row.revision_instruction),
    status: String(row.status) as DraftStatus,
    createdAt: String(row.created_at),
  };
}

function rowToDecision(row: SqlRow): DraftDecisionRecord {
  return {
    id: Number(row.id),
    decisionId: String(row.decision_id),
    draftId: String(row.draft_id),
    versionNumber: Number(row.version_number),
    versionContentHash: String(row.version_content_hash),
    decision: String(row.decision) as DraftDecisionType,
    actor: String(row.actor),
    reason: row.reason === null || row.reason === undefined ? null : String(row.reason),
    decidedAt: String(row.decided_at),
  };
}

export interface CreateDraftWithVersionInput {
  draftId: string;
  sourceEmailId: string;
  sourceThreadId: string | null;
  sourceIdempotencyKey: string | null;
  sourceSenderRedacted: string;
  sourceSubjectRedacted: string;
  sourceContentHash: string;
  contentHash: string;
  recipient: string;
  subject: string;
  body: string;
  explanation: string;
  missingInformation: string[];
  securityWarnings: string[];
  confidence: number;
  validationPassed: boolean;
  validationErrors: string[];
  providerName: string;
  providerMode: AiProviderMode;
}

export interface AddRevisionVersionInput {
  draftId: string;
  expectedLockVersion: number;
  contentHash: string;
  recipient: string;
  subject: string;
  body: string;
  explanation: string;
  missingInformation: string[];
  securityWarnings: string[];
  confidence: number;
  validationPassed: boolean;
  validationErrors: string[];
  providerName: string;
  providerMode: AiProviderMode;
  revisionInstruction: string;
}

export interface AddManualEditVersionInput {
  draftId: string;
  expectedLockVersion?: number;
  contentHash: string;
  subject: string;
  body: string;
  actor: string;
  note?: string | null;
}

export interface RecordDraftDecisionInput {
  draftId: string;
  versionNumber: number;
  expectedContentHash?: string;
  expectedLockVersion?: number;
  decision: DraftDecisionType;
  actor: string;
  reason?: string | null;
}

export class SqliteDraftStore {
  private readonly mailOpsStore: SqliteMailOpsStore;
  private readonly db: DatabaseSync;

  constructor(mailOpsStore: SqliteMailOpsStore) {
    this.mailOpsStore = mailOpsStore;
    this.db = mailOpsStore.getDatabaseConnection();
    this.db.exec(DRAFT_SCHEMA_SQL);
  }

  private inImmediateTransaction<T>(fn: () => T): T {
    // Verify connection is still open via parent store
    this.mailOpsStore.getDatabaseConnection();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        /* best-effort rollback */
      }
      throw e;
    }
  }

  /** Appends to the unified SQLite `audit_events` table (fails closed if audit fails). */
  appendDraftAudit(input: {
    idempotencyKey?: string | null;
    runId: string;
    emailId: string;
    attempt?: number;
    eventType: AuditEventType;
    outcome: string;
    details: Record<string, unknown>;
  }): void {
    // Only bind idempotencyKey FK if a matching processing_record actually exists
    let safeKey: string | null = null;
    if (input.idempotencyKey) {
      const existing = this.mailOpsStore.getByIdempotencyKey(input.idempotencyKey);
      if (existing) safeKey = input.idempotencyKey;
    }
    this.mailOpsStore.appendAuditEvent({
      idempotencyKey: safeKey,
      runId: input.runId,
      emailId: input.emailId,
      attempt: input.attempt ?? 1,
      eventType: input.eventType,
      outcome: input.outcome,
      details: input.details,
    });
  }

  /**
   * Atomically creates a new draft (`v1`) for `sourceEmailId`, transitioning
   * `generated -> pending_review` when validation passed with no blocking warnings.
   * Returns `{ created: false, bundle }` if a draft already exists for `sourceEmailId`.
   */
  createDraftWithInitialVersion(
    input: CreateDraftWithVersionInput,
    onInTransaction?: (bundle: DraftBundle) => void,
  ): { created: true; bundle: DraftBundle } | { created: false; bundle: DraftBundle } {
    return this.inImmediateTransaction(() => {
      const now = new Date().toISOString();
      const hasBlocking = !input.validationPassed || input.securityWarnings.length > 0;

      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO drafts (
             draft_id, source_email_id, source_thread_id, source_idempotency_key,
             source_sender_redacted, source_subject_redacted, source_content_hash,
             status, current_version, approved_version, lock_version, has_blocking_warning,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'generated', 1, NULL, 1, ?, ?, ?)`,
        )
        .run(
          input.draftId,
          input.sourceEmailId,
          input.sourceThreadId,
          input.sourceIdempotencyKey,
          input.sourceSenderRedacted,
          input.sourceSubjectRedacted,
          input.sourceContentHash,
          hasBlocking ? 1 : 0,
          now,
          now,
        );

      if (Number(inserted.changes) === 0) {
        const existing = this.getBundleBySourceEmailInternal(input.sourceEmailId);
        if (!existing) {
          throw new DraftWorkflowError('PERSISTENCE_ERROR', `Duplicate conflict without draft for ${input.sourceEmailId}`);
        }
        return { created: false, bundle: existing };
      }

      const targetStatus: DraftStatus = hasBlocking ? 'generated' : 'pending_review';
      if (targetStatus !== 'generated') {
        assertValidDraftTransition('generated', targetStatus, input.draftId);
      }

      this.db
        .prepare(
          `INSERT INTO draft_versions (
             draft_id, version_number, content_hash, recipient, subject, body, explanation,
             missing_information_json, security_warnings_json, confidence, requires_human_review,
             validation_passed, validation_errors_json, provider_name, provider_mode,
             revision_instruction, status, created_at
           ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          input.draftId,
          input.contentHash,
          input.recipient,
          input.subject,
          input.body,
          redactSensitiveText(input.explanation, 300),
          JSON.stringify(input.missingInformation.map((m) => redactSensitiveText(m, 240))),
          JSON.stringify(input.securityWarnings.map((w) => redactSensitiveText(w, 120))),
          input.confidence,
          input.validationPassed ? 1 : 0,
          JSON.stringify(input.validationErrors.map((e) => redactSensitiveText(e, 240))),
          input.providerName,
          input.providerMode,
          targetStatus,
          now,
        );

      if (targetStatus === 'pending_review') {
        this.db
          .prepare(`UPDATE drafts SET status = 'pending_review', updated_at = ? WHERE draft_id = ?`)
          .run(now, input.draftId);
      }

      const bundle = this.getBundleInternal(input.draftId);
      if (!bundle) {
        throw new DraftWorkflowError('PERSISTENCE_ERROR', `Created draft ${input.draftId} could not be read back.`);
      }
      onInTransaction?.(bundle);
      return { created: true, bundle };
    });
  }

  /**
   * Atomically creates `versionNumber + 1` for a draft in `revision_requested` state.
   * Preserves all previous versions intact (marking non-approved previous version `superseded`
   * while NEVER mutating a previously `approved` version row's content or decision history).
   */
  addRevisionVersion(
    input: AddRevisionVersionInput,
    onInTransaction?: (bundle: DraftBundle) => void,
  ): DraftBundle {
    return this.inImmediateTransaction(() => {
      const draftRow = this.db.prepare('SELECT * FROM drafts WHERE draft_id = ?').get(input.draftId);
      if (!draftRow) {
        throw new DraftWorkflowError('DRAFT_NOT_FOUND', `Draft "${input.draftId}" not found.`);
      }
      const draft = rowToDraft(draftRow);
      if (draft.lockVersion !== input.expectedLockVersion) {
        throw new DraftWorkflowError(
          'CONCURRENT_MODIFICATION',
          `Draft "${input.draftId}" was modified concurrently (expected lock ${input.expectedLockVersion}, found ${draft.lockVersion}).`,
        );
      }
      if (draft.status !== 'revision_requested') {
        throw new DraftWorkflowError(
          'INVALID_TRANSITION',
          `Draft "${input.draftId}" must be in "revision_requested" status before generating a new version (found "${draft.status}").`,
        );
      }

      const hasBlocking = !input.validationPassed || input.securityWarnings.length > 0;
      if (hasBlocking) {
        throw new DraftWorkflowError(
          'VALIDATION_FAILED',
          `Revised draft failed validation: ${input.validationErrors.join('; ') || input.securityWarnings.join(', ')}`,
        );
      }

      assertValidDraftTransition('revision_requested', 'pending_review', input.draftId);

      const now = new Date().toISOString();
      const nextVersion = draft.currentVersion + 1;

      // Mark previous version superseded ONLY if it was not already an immutable approved version.
      this.db
        .prepare(
          `UPDATE draft_versions
              SET status = 'superseded'
            WHERE draft_id = ?
              AND version_number = ?
              AND status != 'approved'`,
        )
        .run(input.draftId, draft.currentVersion);

      this.db
        .prepare(
          `INSERT INTO draft_versions (
             draft_id, version_number, content_hash, recipient, subject, body, explanation,
             missing_information_json, security_warnings_json, confidence, requires_human_review,
             validation_passed, validation_errors_json, provider_name, provider_mode,
             revision_instruction, status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'pending_review', ?)`,
        )
        .run(
          input.draftId,
          nextVersion,
          input.contentHash,
          input.recipient,
          input.subject,
          input.body,
          redactSensitiveText(input.explanation, 300),
          JSON.stringify(input.missingInformation.map((m) => redactSensitiveText(m, 240))),
          JSON.stringify(input.securityWarnings.map((w) => redactSensitiveText(w, 120))),
          input.confidence,
          1,
          '[]',
          input.providerName,
          input.providerMode,
          redactSensitiveText(input.revisionInstruction, 400),
          now,
        );

      const updated = this.db
        .prepare(
          `UPDATE drafts
              SET status = 'pending_review',
                  current_version = ?,
                  approved_version = NULL,
                  lock_version = lock_version + 1,
                  has_blocking_warning = 0,
                  updated_at = ?
            WHERE draft_id = ?
              AND lock_version = ?`,
        )
        .run(nextVersion, now, input.draftId, input.expectedLockVersion);

      if (Number(updated.changes) !== 1) {
        throw new DraftWorkflowError(
          'CONCURRENT_MODIFICATION',
          `Concurrent update prevented adding revision v${nextVersion} to draft "${input.draftId}".`,
        );
      }

      const bundle = this.getBundleInternal(input.draftId);
      if (!bundle) {
        throw new DraftWorkflowError('PERSISTENCE_ERROR', `Failed to load revised draft ${input.draftId}.`);
      }
      onInTransaction?.(bundle);
      return bundle;
    });
  }

  /**
   * Atomically creates `versionNumber + 1` from a direct human edit of subject/body.
   * Preserves all previous versions intact (NEVER mutates an `approved` version row),
   * transitions the draft into `pending_review` with `approved_version = NULL` so the
   * edited text requires explicit fresh approval against its new SHA-256 `contentHash`.
   */
  addManualEditVersion(
    input: AddManualEditVersionInput,
    onInTransaction?: (bundle: DraftBundle) => void,
  ): DraftBundle {
    return this.inImmediateTransaction(() => {
      const draftRow = this.db.prepare('SELECT * FROM drafts WHERE draft_id = ?').get(input.draftId);
      if (!draftRow) {
        throw new DraftWorkflowError('DRAFT_NOT_FOUND', `Draft "${input.draftId}" not found.`);
      }
      const draft = rowToDraft(draftRow);
      if (input.expectedLockVersion !== undefined && draft.lockVersion !== input.expectedLockVersion) {
        throw new DraftWorkflowError(
          'CONCURRENT_MODIFICATION',
          `Draft "${input.draftId}" was modified concurrently (expected lock ${input.expectedLockVersion}, found ${draft.lockVersion}).`,
        );
      }
      if (
        draft.status !== 'pending_review' &&
        draft.status !== 'revision_requested' &&
        draft.status !== 'approved'
      ) {
        throw new DraftWorkflowError(
          'INVALID_TRANSITION',
          `Draft "${input.draftId}" cannot be edited while in "${draft.status}" status.`,
        );
      }

      const prevVerRow = this.db
        .prepare('SELECT * FROM draft_versions WHERE draft_id = ? AND version_number = ?')
        .get(input.draftId, draft.currentVersion) as SqlRow | undefined;
      if (!prevVerRow) {
        throw new DraftWorkflowError(
          'VERSION_NOT_FOUND',
          `Current version v${draft.currentVersion} not found for draft "${input.draftId}".`,
        );
      }
      const prevVer = rowToVersion(prevVerRow);

      const now = new Date().toISOString();
      const nextVersion = draft.currentVersion + 1;
      const editNote = input.note?.trim()
        ? redactSensitiveText(`Manual edit by ${input.actor}: ${input.note.trim()}`, 400)
        : redactSensitiveText(`Manual edit by ${input.actor}`, 400);

      // Mark previous version superseded ONLY if not already an immutable approved version.
      this.db
        .prepare(
          `UPDATE draft_versions
              SET status = 'superseded'
            WHERE draft_id = ?
              AND version_number = ?
              AND status != 'approved'`,
        )
        .run(input.draftId, draft.currentVersion);

      this.db
        .prepare(
          `INSERT INTO draft_versions (
             draft_id, version_number, content_hash, recipient, subject, body, explanation,
             missing_information_json, security_warnings_json, confidence, requires_human_review,
             validation_passed, validation_errors_json, provider_name, provider_mode,
             revision_instruction, status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, 1, 1, '[]', 'human-editor', ?, ?, 'pending_review', ?)`,
        )
        .run(
          input.draftId,
          nextVersion,
          input.contentHash,
          prevVer.recipient,
          input.subject,
          input.body,
          redactSensitiveText(`Edited directly by ${input.actor} (requires fresh human approval).`, 300),
          JSON.stringify(prevVer.missingInformation),
          prevVer.confidence,
          prevVer.providerMode,
          editNote,
          now,
        );

      const decisionId = `dec_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO draft_decisions (
             decision_id, draft_id, version_number, version_content_hash,
             decision, actor, reason, decided_at
           ) VALUES (?, ?, ?, ?, 'revision_requested', ?, ?, ?)`,
        )
        .run(
          decisionId,
          input.draftId,
          draft.currentVersion,
          prevVer.contentHash,
          input.actor,
          editNote,
          now,
        );

      const updated = this.db
        .prepare(
          `UPDATE drafts
              SET status = 'pending_review',
                  current_version = ?,
                  approved_version = NULL,
                  lock_version = lock_version + 1,
                  has_blocking_warning = 0,
                  updated_at = ?
            WHERE draft_id = ?
              AND lock_version = ?`,
        )
        .run(nextVersion, now, input.draftId, draft.lockVersion);

      if (Number(updated.changes) !== 1) {
        throw new DraftWorkflowError(
          'CONCURRENT_MODIFICATION',
          `Concurrent update prevented saving edited version v${nextVersion} for draft "${input.draftId}".`,
        );
      }

      const bundle = this.getBundleInternal(input.draftId);
      if (!bundle) {
        throw new DraftWorkflowError('PERSISTENCE_ERROR', `Failed to load edited draft ${input.draftId}.`);
      }
      onInTransaction?.(bundle);
      return bundle;
    });
  }

  /**
   * Atomically validates and records an explicit human decision (`approved`, `rejected`,
   * or `revision_requested`) using optimistic concurrency and exact version/hash binding.
   */
  recordDecision(
    input: RecordDraftDecisionInput,
    onInTransaction?: (result: { bundle: DraftBundle; decision: DraftDecisionRecord }) => void,
  ): { bundle: DraftBundle; decision: DraftDecisionRecord } {
    return this.inImmediateTransaction(() => {
      const draftRow = this.db.prepare('SELECT * FROM drafts WHERE draft_id = ?').get(input.draftId);
      if (!draftRow) {
        throw new DraftWorkflowError('DRAFT_NOT_FOUND', `Draft "${input.draftId}" not found.`);
      }
      const draft = rowToDraft(draftRow);

      if (input.expectedLockVersion !== undefined && draft.lockVersion !== input.expectedLockVersion) {
        throw new DraftWorkflowError(
          'CONCURRENT_MODIFICATION',
          `Draft "${input.draftId}" changed concurrently (expected lock ${input.expectedLockVersion}, found ${draft.lockVersion}).`,
        );
      }

      const versionRow = this.db
        .prepare('SELECT * FROM draft_versions WHERE draft_id = ? AND version_number = ?')
        .get(input.draftId, input.versionNumber);
      if (!versionRow) {
        throw new DraftWorkflowError(
          'VERSION_NOT_FOUND',
          `Version v${input.versionNumber} not found for draft "${input.draftId}".`,
        );
      }
      const version = rowToVersion(versionRow);

      if (draft.currentVersion !== input.versionNumber) {
        throw new DraftWorkflowError(
          'STALE_VERSION',
          `Version v${input.versionNumber} is stale; current version of draft "${input.draftId}" is v${draft.currentVersion}.`,
        );
      }

      assertValidDraftTransition(draft.status, input.decision, `draft=${input.draftId} v${input.versionNumber}`);

      if (input.decision === 'approved') {
        if (draft.status !== 'pending_review' || version.status !== 'pending_review') {
          throw new DraftWorkflowError(
            'INVALID_TRANSITION',
            `Draft "${input.draftId}" v${input.versionNumber} is not pending review (status="${draft.status}").`,
          );
        }
        if (!input.expectedContentHash || input.expectedContentHash !== version.contentHash) {
          throw new DraftWorkflowError(
            'CONTENT_HASH_MISMATCH',
            `Approval content hash mismatch for draft "${input.draftId}" v${input.versionNumber}; displayed content does not match stored version.`,
          );
        }
        if (!version.validationPassed || draft.hasBlockingWarning || version.securityWarnings.length > 0) {
          throw new DraftWorkflowError(
            'SECURITY_BLOCKED',
            `Draft "${input.draftId}" v${input.versionNumber} failed validation or has blocking security warnings and cannot be approved.`,
          );
        }
      }

      const now = new Date().toISOString();
      const decisionId = `dec_${randomUUID()}`;
      const safeActor = redactSensitiveText(input.actor, 80);
      const safeReason =
        input.reason === undefined || input.reason === null || input.reason.trim() === ''
          ? null
          : redactSensitiveText(input.reason, 400);

      const res = this.db
        .prepare(
          `INSERT INTO draft_decisions (
             decision_id, draft_id, version_number, version_content_hash, decision, actor, reason, decided_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          decisionId,
          input.draftId,
          input.versionNumber,
          version.contentHash,
          input.decision,
          safeActor,
          safeReason,
          now,
        );

      // Update version status — NEVER overwrite an already-approved version row's status!
      if (version.status !== 'approved') {
        this.db
          .prepare(`UPDATE draft_versions SET status = ? WHERE draft_id = ? AND version_number = ?`)
          .run(input.decision, input.draftId, input.versionNumber);
      }

      const nextApprovedVersion =
        input.decision === 'approved'
          ? input.versionNumber
          : input.decision === 'revision_requested'
            ? null
            : draft.approvedVersion;

      const updated = this.db
        .prepare(
          `UPDATE drafts
              SET status = ?,
                  approved_version = ?,
                  lock_version = lock_version + 1,
                  updated_at = ?
            WHERE draft_id = ?
              AND lock_version = ?
              AND current_version = ?`,
        )
        .run(
          input.decision,
          nextApprovedVersion,
          now,
          input.draftId,
          draft.lockVersion,
          input.versionNumber,
        );

      if (Number(updated.changes) !== 1) {
        throw new DraftWorkflowError(
          'CONCURRENT_MODIFICATION',
          `Concurrent update detected while recording "${input.decision}" on draft "${input.draftId}".`,
        );
      }

      const bundle = this.getBundleInternal(input.draftId);
      if (!bundle) {
        throw new DraftWorkflowError('PERSISTENCE_ERROR', `Failed to load draft ${input.draftId} after decision.`);
      }

      const outcome = {
        bundle,
        decision: {
          id: Number(res.lastInsertRowid),
          decisionId,
          draftId: input.draftId,
          versionNumber: input.versionNumber,
          versionContentHash: version.contentHash,
          decision: input.decision,
          actor: safeActor,
          reason: safeReason,
          decidedAt: now,
        },
      };
      onInTransaction?.(outcome);
      return outcome;
    });
  }

  /**
   * Startup recovery: marks any draft stranded in `generated` (never transitioned to
   * `pending_review`) as `expired` and records a `draft_recovered` audit event.
   */
  recoverIncompleteDrafts(): DraftRecoveryResult {
    return this.inImmediateTransaction(() => {
      const stranded = this.db
        .prepare(`SELECT * FROM drafts WHERE status = 'generated' ORDER BY created_at ASC`)
        .all();
      const recoveredDraftIds: string[] = [];
      const now = new Date().toISOString();

      for (const row of stranded) {
        const draft = rowToDraft(row);
        assertValidDraftTransition('generated', 'expired', draft.draftId);
        const res = this.db
          .prepare(
            `UPDATE drafts
                SET status = 'expired',
                    lock_version = lock_version + 1,
                    updated_at = ?
              WHERE draft_id = ?
                AND status = 'generated'`,
          )
          .run(now, draft.draftId);

        if (Number(res.changes) === 1) {
          this.db
            .prepare(`UPDATE draft_versions SET status = 'expired' WHERE draft_id = ? AND status = 'generated'`)
            .run(draft.draftId);
          recoveredDraftIds.push(draft.draftId);
          this.appendDraftAudit({
            idempotencyKey: draft.sourceIdempotencyKey,
            runId: draft.draftId,
            emailId: draft.sourceEmailId,
            attempt: draft.currentVersion,
            eventType: 'draft_recovered',
            outcome: 'expired',
            details: {
              draftId: draft.draftId,
              previousStatus: 'generated',
              reason: 'Stranded unreviewed draft recovered on startup as expired.',
            },
          });
        }
      }

      return {
        recoveredCount: recoveredDraftIds.length,
        recoveredDraftIds,
      };
    });
  }

  private getBundleInternal(draftId: string): DraftBundle | undefined {
    const draftRow = this.db.prepare('SELECT * FROM drafts WHERE draft_id = ?').get(draftId);
    if (!draftRow) return undefined;
    const draft = rowToDraft(draftRow);
    const versionRows = this.db
      .prepare('SELECT * FROM draft_versions WHERE draft_id = ? ORDER BY version_number ASC')
      .all(draftId);
    const versions = versionRows.map(rowToVersion);
    const currentVersion = versions.find((v) => v.versionNumber === draft.currentVersion) ?? versions[versions.length - 1];
    if (!currentVersion) return undefined;

    const decisionRows = this.db
      .prepare('SELECT * FROM draft_decisions WHERE draft_id = ? ORDER BY id ASC')
      .all(draftId);
    return {
      draft,
      currentVersion,
      versions,
      decisions: decisionRows.map(rowToDecision),
    };
  }

  private getBundleBySourceEmailInternal(sourceEmailId: string): DraftBundle | undefined {
    const row = this.db
      .prepare('SELECT draft_id FROM drafts WHERE source_email_id = ?')
      .get(sourceEmailId);
    if (!row) return undefined;
    return this.getBundleInternal(String(row.draft_id));
  }

  getDraft(draftId: string): DraftBundle | undefined {
    this.mailOpsStore.getDatabaseConnection();
    return this.getBundleInternal(draftId);
  }

  getDraftBySourceEmail(sourceEmailId: string): DraftBundle | undefined {
    this.mailOpsStore.getDatabaseConnection();
    return this.getBundleBySourceEmailInternal(sourceEmailId);
  }

  listDrafts(filter?: DraftQueryFilter): DraftRecord[] {
    this.mailOpsStore.getDatabaseConnection();
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit =
      typeof filter?.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0
        ? Math.floor(filter.limit)
        : 100;
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM drafts ${where} ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(...params);
    return rows.map(rowToDraft);
  }

  getVersionHistory(draftId: string): DraftVersionRecord[] {
    this.mailOpsStore.getDatabaseConnection();
    const rows = this.db
      .prepare('SELECT * FROM draft_versions WHERE draft_id = ? ORDER BY version_number ASC')
      .all(draftId);
    return rows.map(rowToVersion);
  }

  getDecisionHistory(draftId: string): DraftDecisionRecord[] {
    this.mailOpsStore.getDatabaseConnection();
    const rows = this.db
      .prepare('SELECT * FROM draft_decisions WHERE draft_id = ? ORDER BY id ASC')
      .all(draftId);
    return rows.map(rowToDecision);
  }

  /** Read-only global decision history across all drafts, newest first (no edit/delete API). */
  listAllDecisions(limit = 100): DraftDecisionHistoryEntry[] {
    this.mailOpsStore.getDatabaseConnection();
    const bounded =
      typeof limit === 'number' && Number.isFinite(limit) && limit > 0
        ? Math.min(Math.floor(limit), 500)
        : 100;
    const rows = this.db
      .prepare(
        `SELECT dd.*, d.source_email_id, d.source_thread_id, d.source_sender_redacted,
                d.source_subject_redacted, d.status AS current_draft_status, d.current_version
           FROM draft_decisions dd
           JOIN drafts d ON d.draft_id = dd.draft_id
          ORDER BY dd.id DESC
          LIMIT ?`,
      )
      .all(bounded);
    return rows.map((row) => ({
      ...rowToDecision(row),
      sourceEmailId: String(row.source_email_id),
      sourceThreadId:
        row.source_thread_id === null || row.source_thread_id === undefined
          ? null
          : String(row.source_thread_id),
      sourceSenderRedacted: String(row.source_sender_redacted),
      sourceSubjectRedacted: String(row.source_subject_redacted),
      currentDraftStatus: String(row.current_draft_status) as DraftStatus,
      currentVersion: Number(row.current_version),
    }));
  }
}
