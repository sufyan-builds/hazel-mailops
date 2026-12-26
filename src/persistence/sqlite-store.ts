/**
 * Local durable SQLite persistence layer built on Node.js's built-in `node:sqlite`.
 *
 * Design choices:
 *  - Zero external native dependencies (no node-gyp or database server required).
 *  - Enforces idempotency uniqueness at the database layer via `UNIQUE(idempotency_key)`
 *    and atomic `BEGIN IMMEDIATE` transactions so concurrent duplicates cannot both win.
 *  - Enforces simulation-only records (`CHECK (simulated = 1)`) in Phase 2.
 *  - Exposes an append-only audit log interface (`appendAuditEvent`, `listAuditEvents`).
 *  - Uses portable SQLite `PRAGMA` statements (WAL for file-backed DBs, `busy_timeout`,
 *    and `foreign_keys`) compatible across Node 22.13+, 24+, and 26+.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import type {
  ActionType,
  ApprovalStatus,
  Category,
  ExecutionStatus,
  PolicyVerdict,
  Urgency,
} from '../types';
import { redactAuditDetails, redactSensitiveText } from './redact';
import type {
  AppendAuditEventInput,
  AuditEvent,
  AuditEventType,
  AuditQueryFilter,
  ClaimProcessingInput,
  ClaimProcessingResult,
  FinishProcessingInput,
  MailOpsStore,
  ProcessingRecord,
  ProcessingStatus,
  RecoveryOptions,
  RecoveryResult,
} from './types';

export const DEFAULT_DB_PATH = path.join('.data', 'mailops.sqlite');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS processing_records (
  idempotency_key   TEXT PRIMARY KEY,
  current_run_id    TEXT NOT NULL UNIQUE,
  email_id          TEXT NOT NULL,
  sender_redacted   TEXT NOT NULL,
  subject_redacted  TEXT NOT NULL,
  content_hash      TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('processing', 'completed', 'rejected', 'blocked', 'failed', 'interrupted')),
  attempt_count     INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  category          TEXT,
  urgency           TEXT,
  proposed_action   TEXT,
  policy_verdict    TEXT,
  final_action      TEXT,
  approval_status   TEXT,
  execution_status  TEXT,
  simulated         INTEGER NOT NULL DEFAULT 1 CHECK (simulated = 1),
  error_message     TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  completed_at      TEXT,
  execution_started_at TEXT,
  outcome_uncertain INTEGER NOT NULL DEFAULT 0 CHECK (outcome_uncertain IN (0, 1))
);

CREATE INDEX IF NOT EXISTS idx_processing_records_status_updated
  ON processing_records (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id          TEXT NOT NULL UNIQUE,
  timestamp         TEXT NOT NULL,
  idempotency_key   TEXT,
  run_id            TEXT NOT NULL,
  email_id          TEXT NOT NULL,
  attempt           INTEGER NOT NULL CHECK (attempt >= 1),
  event_type        TEXT NOT NULL,
  outcome           TEXT,
  details_json      TEXT NOT NULL,
  FOREIGN KEY (idempotency_key) REFERENCES processing_records(idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_audit_events_key_id
  ON audit_events (idempotency_key, id ASC);

CREATE INDEX IF NOT EXISTS idx_audit_events_run_id
  ON audit_events (run_id, id ASC);
`;

type SqlRow = Record<string, SQLOutputValue>;

function rowToProcessingRecord(row: SqlRow): ProcessingRecord {
  return {
    idempotencyKey: String(row.idempotency_key),
    currentRunId: String(row.current_run_id),
    emailId: String(row.email_id),
    senderRedacted: String(row.sender_redacted),
    subjectRedacted: String(row.subject_redacted),
    contentHash: String(row.content_hash),
    status: String(row.status) as ProcessingStatus,
    attemptCount: Number(row.attempt_count),
    category: (row.category as Category | null) ?? null,
    urgency: (row.urgency as Urgency | null) ?? null,
    proposedAction: (row.proposed_action as string | null) ?? null,
    policyVerdict: (row.policy_verdict as PolicyVerdict | null) ?? null,
    finalAction: (row.final_action as ActionType | null) ?? null,
    approvalStatus: (row.approval_status as ApprovalStatus | null) ?? null,
    executionStatus: (row.execution_status as ExecutionStatus | null) ?? null,
    simulated: true,
    errorMessage: (row.error_message as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: (row.completed_at as string | null) ?? null,
    executionStartedAt: (row.execution_started_at as string | null) ?? null,
    outcomeUncertain: Number(row.outcome_uncertain ?? 0) === 1,
  };
}

function rowToAuditEvent(row: SqlRow): AuditEvent {
  let details: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row.details_json));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      details = parsed as Record<string, unknown>;
    }
  } catch {
    details = { parseError: true };
  }
  return {
    id: Number(row.id),
    eventId: String(row.event_id),
    timestamp: String(row.timestamp),
    idempotencyKey: row.idempotency_key === null || row.idempotency_key === undefined ? null : String(row.idempotency_key),
    runId: String(row.run_id),
    emailId: String(row.email_id),
    attempt: Number(row.attempt),
    eventType: String(row.event_type) as AuditEventType,
    outcome: (row.outcome as string | null) ?? null,
    details,
  };
}

function describeDuplicateReason(record: ProcessingRecord): { reason: string; retryable: boolean } {
  switch (record.status) {
    case 'completed':
      return {
        reason: `Already completed in run ${record.currentRunId} (attempt ${record.attemptCount}).`,
        retryable: false,
      };
    case 'rejected':
      return {
        reason: `Previously rejected by reviewer in run ${record.currentRunId}.`,
        retryable: false,
      };
    case 'blocked':
      return {
        reason: `Previously blocked by policy gate in run ${record.currentRunId}.`,
        retryable: false,
      };
    case 'processing':
      return {
        reason: `Currently in flight under run ${record.currentRunId}; concurrent duplicate skipped.`,
        retryable: false,
      };
    case 'failed':
      return {
        reason: `Previous run ${record.currentRunId} failed; explicit retry (allowRetry: true) required to re-process.`,
        retryable: true,
      };
    case 'interrupted':
      return {
        reason: `Previous run ${record.currentRunId} was interrupted and recovered; explicit retry (allowRetry: true) required to re-process.`,
        retryable: true,
      };
  }
}

export class SqliteMailOpsStore implements MailOpsStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string = DEFAULT_DB_PATH) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const parentDir = path.dirname(dbPath);
      if (parentDir && parentDir !== '.') {
        fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      }
    }
    const existedBefore = dbPath !== ':memory:' && fs.existsSync(dbPath);
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.db.exec('PRAGMA foreign_keys = ON;');
      if (dbPath !== ':memory:') {
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA synchronous = NORMAL;');
      }
      this.db.exec(SCHEMA_SQL);
      this.migrateProcessingRecordsUncertaintyColumnsIfNeeded();
      this.migrateAuditEventsNullableKeyIfNeeded();
      if (dbPath !== ':memory:' && !existedBefore) {
        try {
          // Mailbox excerpts live here: owner-only on POSIX. On Windows chmod is a no-op and the profile ACL applies.
          fs.chmodSync(dbPath, 0o600);
        } catch {
          /* advisory on some filesystems */
        }
      }
    } catch (e) {
      this.db.close();
      this.closed = true;
      throw e;
    }
  }

  /** Adds the execution-boundary columns to databases created before outcome-uncertainty tracking. */
  private migrateProcessingRecordsUncertaintyColumnsIfNeeded(): void {
    const cols = this.db.prepare('PRAGMA table_info(processing_records)').all();
    const names = new Set(cols.map((c) => String(c.name)));
    if (!names.has('execution_started_at')) {
      this.db.exec('ALTER TABLE processing_records ADD COLUMN execution_started_at TEXT;');
    }
    if (!names.has('outcome_uncertain')) {
      this.db.exec(
        'ALTER TABLE processing_records ADD COLUMN outcome_uncertain INTEGER NOT NULL DEFAULT 0 CHECK (outcome_uncertain IN (0, 1));',
      );
    }
  }

  /**
   * Seamlessly upgrades earlier Phase 2/3 SQLite files where `audit_events.idempotency_key`
   * had a NOT NULL constraint so mailbox-level audit events can be recorded without losing rows.
   */
  private migrateAuditEventsNullableKeyIfNeeded(): void {
    const cols = this.db.prepare('PRAGMA table_info(audit_events)').all();
    const keyCol = cols.find((c) => String(c.name) === 'idempotency_key');
    if (!keyCol || Number(keyCol.notnull) !== 1) return;

    this.db.exec('PRAGMA foreign_keys = OFF;');
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db.exec(`
        CREATE TABLE audit_events_v2 (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id          TEXT NOT NULL UNIQUE,
          timestamp         TEXT NOT NULL,
          idempotency_key   TEXT,
          run_id            TEXT NOT NULL,
          email_id          TEXT NOT NULL,
          attempt           INTEGER NOT NULL CHECK (attempt >= 1),
          event_type        TEXT NOT NULL,
          outcome           TEXT,
          details_json      TEXT NOT NULL,
          FOREIGN KEY (idempotency_key) REFERENCES processing_records(idempotency_key)
        );
        INSERT INTO audit_events_v2
          (id, event_id, timestamp, idempotency_key, run_id, email_id, attempt, event_type, outcome, details_json)
        SELECT id, event_id, timestamp, idempotency_key, run_id, email_id, attempt, event_type, outcome, details_json
          FROM audit_events;
        DROP TABLE audit_events;
        ALTER TABLE audit_events_v2 RENAME TO audit_events;
        CREATE INDEX IF NOT EXISTS idx_audit_events_key_id ON audit_events (idempotency_key, id ASC);
        CREATE INDEX IF NOT EXISTS idx_audit_events_run_id ON audit_events (run_id, id ASC);
      `);
      this.db.exec('COMMIT;');
    } catch (e) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        /* ignore rollback failure */
      }
      throw e;
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('SqliteMailOpsStore is closed.');
    }
  }

  private inImmediateTransaction<T>(fn: () => T): T {
    this.assertOpen();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const value = fn();
      this.db.exec('COMMIT;');
      return value;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        /* rollback best-effort if already aborted */
      }
      throw e;
    }
  }

  private insertAuditRow(input: AppendAuditEventInput, timestamp = new Date().toISOString()): AuditEvent {
    const eventId = `evt_${randomUUID()}`;
    const sanitizedDetails = redactAuditDetails(input.details ?? {});
    const sanitizedOutcome =
      input.outcome === undefined || input.outcome === null
        ? null
        : redactSensitiveText(input.outcome, 120);
    const detailsJson = JSON.stringify(sanitizedDetails);

    const res = this.db
      .prepare(
        `INSERT INTO audit_events (
           event_id, timestamp, idempotency_key, run_id, email_id, attempt, event_type, outcome, details_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        timestamp,
        input.idempotencyKey,
        input.runId,
        redactSensitiveText(input.emailId, 120),
        input.attempt,
        input.eventType,
        sanitizedOutcome,
        detailsJson,
      );

    return {
      id: Number(res.lastInsertRowid),
      eventId,
      timestamp,
      idempotencyKey: input.idempotencyKey,
      runId: input.runId,
      emailId: redactSensitiveText(input.emailId, 120),
      attempt: input.attempt,
      eventType: input.eventType,
      outcome: sanitizedOutcome,
      details: sanitizedDetails,
    };
  }

  claimProcessing(input: ClaimProcessingInput): ClaimProcessingResult {
    return this.inImmediateTransaction(() => {
      const now = new Date().toISOString();
      const safeEmailId = redactSensitiveText(input.emailId, 120);
      const safeSender = redactSensitiveText(input.senderRedacted, 120);
      const safeSubject = redactSensitiveText(input.subjectRedacted, 160);

      // Atomic insert enforced by PRIMARY KEY (idempotency_key).
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO processing_records (
             idempotency_key, current_run_id, email_id, sender_redacted, subject_redacted,
             content_hash, status, attempt_count, simulated, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'processing', 1, 1, ?, ?)`,
        )
        .run(
          input.idempotencyKey,
          input.runId,
          safeEmailId,
          safeSender,
          safeSubject,
          input.contentHash,
          now,
          now,
        );

      if (Number(inserted.changes) === 1) {
        const row = this.db
          .prepare('SELECT * FROM processing_records WHERE idempotency_key = ?')
          .get(input.idempotencyKey);
        if (!row) throw new Error(`Failed to read newly claimed record for ${input.idempotencyKey}`);
        const record = rowToProcessingRecord(row);
        this.insertAuditRow(
          {
            idempotencyKey: record.idempotencyKey,
            runId: record.currentRunId,
            emailId: record.emailId,
            attempt: record.attemptCount,
            eventType: 'processing_started',
            outcome: 'processing',
            details: {
              sender: record.senderRedacted,
              contentHash: record.contentHash,
            },
          },
          now,
        );
        return { outcome: 'claimed', record, isRetry: false };
      }

      // Existing record found — check whether retry is explicitly allowed and valid.
      const existingRow = this.db
        .prepare('SELECT * FROM processing_records WHERE idempotency_key = ?')
        .get(input.idempotencyKey);
      if (!existingRow) {
        throw new Error(`Idempotency conflict without existing row for ${input.idempotencyKey}`);
      }
      const existing = rowToProcessingRecord(existingRow);

      // An idempotency key is bound to the payload that first claimed it. Reuse with different
      // content is a conflict, never a duplicate or a retry (even with allowRetry).
      if (existing.contentHash !== input.contentHash) {
        const reason = `Idempotency key reused with different content (existing run ${existing.currentRunId}); refused.`;
        this.insertAuditRow(
          {
            idempotencyKey: existing.idempotencyKey,
            runId: input.runId,
            emailId: existing.emailId,
            attempt: existing.attemptCount,
            eventType: 'idempotency_conflict',
            outcome: 'payload_mismatch',
            details: { existingRunId: existing.currentRunId, existingStatus: existing.status, reason },
          },
          now,
        );
        return { outcome: 'duplicate', record: existing, retryable: false, reason, conflict: 'payload_mismatch' };
      }

      const retryEligible = existing.status === 'failed' || existing.status === 'interrupted';
      if (input.allowRetry && retryEligible && existing.outcomeUncertain && !input.acknowledgeUncertainOutcome) {
        const reason = `Previous run ${existing.currentRunId} may already have executed and its outcome is unknown; retry refused until the outcome is reconciled and acknowledged (acknowledgeUncertainOutcome: true).`;
        this.insertAuditRow(
          {
            idempotencyKey: existing.idempotencyKey,
            runId: input.runId,
            emailId: existing.emailId,
            attempt: existing.attemptCount,
            eventType: 'idempotency_conflict',
            outcome: 'uncertain_outcome',
            details: { existingRunId: existing.currentRunId, existingStatus: existing.status, reason },
          },
          now,
        );
        return { outcome: 'duplicate', record: existing, retryable: false, reason, conflict: 'uncertain_outcome' };
      }

      if (input.allowRetry && retryEligible) {
        const previousRunId = existing.currentRunId;
        const previousStatus = existing.status;
        const updated = this.db
          .prepare(
            `UPDATE processing_records
                SET current_run_id = ?,
                    status = 'processing',
                    attempt_count = attempt_count + 1,
                    error_message = NULL,
                    completed_at = NULL,
                    execution_started_at = NULL,
                    outcome_uncertain = 0,
                    updated_at = ?
              WHERE idempotency_key = ?
                AND content_hash = ?
                AND status IN ('failed', 'interrupted')`,
          )
          .run(input.runId, now, input.idempotencyKey, input.contentHash);

        if (Number(updated.changes) === 1) {
          const refreshedRow = this.db
            .prepare('SELECT * FROM processing_records WHERE idempotency_key = ?')
            .get(input.idempotencyKey);
          if (!refreshedRow) throw new Error(`Failed to read retried record for ${input.idempotencyKey}`);
          const record = rowToProcessingRecord(refreshedRow);
          this.insertAuditRow(
            {
              idempotencyKey: record.idempotencyKey,
              runId: record.currentRunId,
              emailId: record.emailId,
              attempt: record.attemptCount,
              eventType: 'retry_started',
              outcome: 'processing',
              details: {
                previousRunId,
                previousStatus,
                attempt: record.attemptCount,
                acknowledgedUncertainOutcome: existing.outcomeUncertain,
              },
            },
            now,
          );
          return { outcome: 'claimed', record, isRetry: true, previousRunId };
        }
      }

      const { reason, retryable } = describeDuplicateReason(existing);
      this.insertAuditRow(
        {
          idempotencyKey: existing.idempotencyKey,
          runId: input.runId,
          emailId: existing.emailId,
          attempt: existing.attemptCount,
          eventType: 'duplicate_detected',
          outcome: 'skipped',
          details: {
            existingRunId: existing.currentRunId,
            existingStatus: existing.status,
            retryable,
            reason,
          },
        },
        now,
      );
      return { outcome: 'duplicate', record: existing, retryable, reason };
    });
  }

  markExecutionStarted(idempotencyKey: string, runId: string): void {
    this.inImmediateTransaction(() => {
      const now = new Date().toISOString();
      const res = this.db
        .prepare(
          `UPDATE processing_records
              SET execution_started_at = ?, updated_at = ?
            WHERE idempotency_key = ?
              AND current_run_id = ?
              AND status = 'processing'`,
        )
        .run(now, now, idempotencyKey, runId);
      if (Number(res.changes) !== 1) {
        throw new Error(
          `Cannot mark execution started for key="${idempotencyKey}" run="${runId}": no matching in-flight record.`,
        );
      }
    });
  }

  finishProcessing(input: FinishProcessingInput): ProcessingRecord {
    return this.inImmediateTransaction(() => {
      const now = new Date().toISOString();
      const safeError =
        input.errorMessage === undefined || input.errorMessage === null
          ? null
          : redactSensitiveText(input.errorMessage, 240);
      const completedAt = input.status === 'failed' ? null : now;

      const updated = this.db
        .prepare(
          `UPDATE processing_records
              SET status = ?,
                  category = ?,
                  urgency = ?,
                  proposed_action = ?,
                  policy_verdict = ?,
                  final_action = ?,
                  approval_status = ?,
                  execution_status = ?,
                  error_message = ?,
                  outcome_uncertain = ?,
                  updated_at = ?,
                  completed_at = ?
            WHERE idempotency_key = ?
              AND current_run_id = ?
              AND status = 'processing'`,
        )
        .run(
          input.status,
          input.category ?? null,
          input.urgency ?? null,
          input.proposedAction ?? null,
          input.policyVerdict ?? null,
          input.finalAction ?? null,
          input.approvalStatus ?? null,
          input.executionStatus ?? null,
          safeError,
          input.outcomeUncertain === true ? 1 : 0,
          now,
          completedAt,
          input.idempotencyKey,
          input.runId,
        );

      if (Number(updated.changes) !== 1) {
        throw new Error(
          `Cannot finish processing record for key="${input.idempotencyKey}" run="${input.runId}": no matching in-flight record.`,
        );
      }

      const row = this.db
        .prepare('SELECT * FROM processing_records WHERE idempotency_key = ?')
        .get(input.idempotencyKey);
      if (!row) throw new Error(`Record disappeared after update for ${input.idempotencyKey}`);
      return rowToProcessingRecord(row);
    });
  }

  getByIdempotencyKey(idempotencyKey: string): ProcessingRecord | undefined {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM processing_records WHERE idempotency_key = ?')
      .get(idempotencyKey);
    return row ? rowToProcessingRecord(row) : undefined;
  }

  getByRunId(runId: string): ProcessingRecord | undefined {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM processing_records WHERE current_run_id = ?')
      .get(runId);
    return row ? rowToProcessingRecord(row) : undefined;
  }

  listRecords(filter?: { status?: ProcessingStatus; limit?: number }): ProcessingRecord[] {
    this.assertOpen();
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
      .prepare(`SELECT * FROM processing_records ${where} ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(...params);
    return rows.map(rowToProcessingRecord);
  }

  appendAuditEvent(input: AppendAuditEventInput): AuditEvent {
    this.assertOpen();
    return this.insertAuditRow(input);
  }

  listAuditEvents(filter?: AuditQueryFilter): AuditEvent[] {
    this.assertOpen();
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.idempotencyKey) {
      clauses.push('idempotency_key = ?');
      params.push(filter.idempotencyKey);
    }
    if (filter?.runId) {
      clauses.push('run_id = ?');
      params.push(filter.runId);
    }
    if (filter?.emailId) {
      clauses.push('email_id = ?');
      params.push(filter.emailId);
    }
    if (filter?.eventType) {
      clauses.push('event_type = ?');
      params.push(filter.eventType);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit =
      typeof filter?.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0
        ? Math.floor(filter.limit)
        : 200;
    params.push(limit);
    const direction = filter?.order === 'desc' ? 'DESC' : 'ASC';
    const rows = this.db
      .prepare(`SELECT * FROM audit_events ${where} ORDER BY id ${direction} LIMIT ?`)
      .all(...params);
    return rows.map(rowToAuditEvent);
  }

  recoverInterruptedRuns(options: RecoveryOptions = {}): RecoveryResult {
    const staleAfterMs =
      typeof options.staleAfterMs === 'number' && Number.isFinite(options.staleAfterMs) && options.staleAfterMs >= 0
        ? options.staleAfterMs
        : 0;
    const nowDate = options.now ?? new Date();
    const nowIso = nowDate.toISOString();
    const cutoffIso = new Date(nowDate.getTime() - staleAfterMs).toISOString();

    return this.inImmediateTransaction(() => {
      const staleRows = this.db
        .prepare(
          `SELECT * FROM processing_records
            WHERE status = 'processing'
              AND updated_at <= ?
            ORDER BY updated_at ASC`,
        )
        .all(cutoffIso);

      const recoveredRecords: ProcessingRecord[] = [];
      for (const staleRow of staleRows) {
        const record = rowToProcessingRecord(staleRow);
        const startedExecution = record.executionStartedAt !== null;
        const recoveryMsg = startedExecution
          ? 'Processing interrupted after the action boundary was crossed; outcome is uncertain and retry requires explicit acknowledgement.'
          : 'Processing interrupted before completion; recovered as retryable.';
        const res = this.db
          .prepare(
            `UPDATE processing_records
                SET status = 'interrupted',
                    error_message = ?,
                    outcome_uncertain = CASE WHEN execution_started_at IS NOT NULL THEN 1 ELSE 0 END,
                    updated_at = ?
              WHERE idempotency_key = ?
                AND status = 'processing'`,
          )
          .run(recoveryMsg, nowIso, record.idempotencyKey);

        if (Number(res.changes) === 1) {
          const updatedRow = this.db
            .prepare('SELECT * FROM processing_records WHERE idempotency_key = ?')
            .get(record.idempotencyKey);
          if (updatedRow) {
            const recovered = rowToProcessingRecord(updatedRow);
            recoveredRecords.push(recovered);
            this.insertAuditRow(
              {
                idempotencyKey: recovered.idempotencyKey,
                runId: recovered.currentRunId,
                emailId: recovered.emailId,
                attempt: recovered.attemptCount,
                eventType: 'recovery_performed',
                outcome: 'interrupted',
                details: {
                  previousStatus: 'processing',
                  staleAfterMs,
                  outcomeUncertain: startedExecution,
                  reason: recoveryMsg,
                },
              },
              nowIso,
            );
          }
        }
      }

      return {
        recoveredCount: recoveredRecords.length,
        recoveredRecords,
      };
    });
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  /**
   * Internal handle accessor so companion stores (such as `SqliteDraftStore`) share the
   * exact same SQLite connection, WAL journal, and transaction boundary without opening
   * a second database or duplicating audit storage.
   */
  getDatabaseConnection(): DatabaseSync {
    this.assertOpen();
    return this.db;
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
