/**
 * Durable, account-isolated SQLite Follow-Up state store.
 *
 * Shares the existing `SqliteMailOpsStore` connection (`node:sqlite`, zero extra DBs).
 * Tracks explicit human follow-up resolution (`open`, `completed`, `dismissed`)
 * and optional user notes without mutating Gmail or sending notifications.
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { DEFAULT_ACCOUNT_KEY } from './mailbox-snapshot-store';
import { redactSensitiveText } from './redact';
import type { SqliteMailOpsStore } from './sqlite-store';

export const FOLLOWUP_STATUSES = ['open', 'completed', 'dismissed'] as const;
export type FollowUpStatus = (typeof FOLLOWUP_STATUSES)[number];

export interface PersistedFollowUpState {
  accountKey: string;
  messageId: string;
  status: FollowUpStatus;
  note: string | null;
  updatedBy: string | null;
  updatedAt: string;
}

const FOLLOWUP_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS email_followups (
  account_key TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('open', 'completed', 'dismissed')),
  note        TEXT,
  updated_by  TEXT,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (account_key, message_id)
);

CREATE INDEX IF NOT EXISTS idx_email_followups_account_status
  ON email_followups (account_key, status, updated_at DESC);
`;

type SqlRow = Record<string, SQLOutputValue>;

function rowToFollowUpState(row: SqlRow): PersistedFollowUpState {
  return {
    accountKey: String(row.account_key),
    messageId: String(row.message_id),
    status: String(row.status) as FollowUpStatus,
    note: row.note === null || row.note === undefined ? null : String(row.note),
    updatedBy: row.updated_by === null || row.updated_by === undefined ? null : String(row.updated_by),
    updatedAt: String(row.updated_at),
  };
}

export class SqliteFollowUpStore {
  private readonly db: DatabaseSync;

  constructor(mailOpsStore: SqliteMailOpsStore) {
    this.db = mailOpsStore.getDatabaseConnection();
    this.db.exec(FOLLOWUP_SCHEMA_SQL);
  }

  getState(messageId: string, accountKey = DEFAULT_ACCOUNT_KEY): PersistedFollowUpState | null {
    const row = this.db
      .prepare('SELECT * FROM email_followups WHERE account_key = ? AND message_id = ?')
      .get(accountKey, messageId) as SqlRow | undefined;
    return row ? rowToFollowUpState(row) : null;
  }

  listStateMap(accountKey = DEFAULT_ACCOUNT_KEY): Map<string, PersistedFollowUpState> {
    const rows = this.db
      .prepare('SELECT * FROM email_followups WHERE account_key = ?')
      .all(accountKey) as SqlRow[];
    const map = new Map<string, PersistedFollowUpState>();
    for (const row of rows) {
      const rec = rowToFollowUpState(row);
      map.set(rec.messageId, rec);
    }
    return map;
  }

  upsertState(input: {
    messageId: string;
    status: FollowUpStatus;
    note?: string | null;
    updatedBy?: string | null;
    accountKey?: string;
  }): PersistedFollowUpState {
    const accountKey = input.accountKey ?? DEFAULT_ACCOUNT_KEY;
    const now = new Date().toISOString();
    const safeNote =
      input.note && input.note.trim() ? redactSensitiveText(input.note.trim(), 300) : null;
    const safeActor =
      input.updatedBy && input.updatedBy.trim() ? redactSensitiveText(input.updatedBy.trim(), 80) : null;

    this.db
      .prepare(
        `INSERT INTO email_followups (account_key, message_id, status, note, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_key, message_id) DO UPDATE SET
           status = excluded.status,
           note = excluded.note,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(accountKey, input.messageId, input.status, safeNote, safeActor, now);

    return {
      accountKey,
      messageId: input.messageId,
      status: input.status,
      note: safeNote,
      updatedBy: safeActor,
      updatedAt: now,
    };
  }

  clearAccount(accountKey: string): void {
    this.db.prepare('DELETE FROM email_followups WHERE account_key = ?').run(accountKey);
  }
}
