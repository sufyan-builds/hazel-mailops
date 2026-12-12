/**
 * Persistent SQLite mailbox snapshot & AI analysis store.
 *
 * Shares the exact same `SqliteMailOpsStore` connection (zero second database;
 * safe additive migrations preserving all existing tables and data).
 *
 * Purpose:
 *  - Dashboard `GET` endpoints read strictly from these SQLite snapshots and NEVER
 *    invoke `GmailMailboxProvider` or `EmailIntelligenceProvider`.
 *  - Synchronization and AI analysis are explicit, bounded operations that persist
 *    results durably across restarts and record partial failures honestly.
 *  - Phase 7B-3: Strict account/tenant isolation via `account_key` across metadata,
 *    messages, analyses, and sync state (e.g. `'mock:default'` vs `'gmail:<sha256>'`).
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { EmailIntelligenceOutcome } from '../ai/types';
import type {
  GmailAttachmentMetadata,
  GmailMailboxMetadata,
  GmailProviderMode,
  NormalizedGmailMessage,
} from '../gmail/types';
import { computeContentHash, redactSensitiveText } from './redact';
import type { SqliteMailOpsStore } from './sqlite-store';

export type PersistedSyncStateKind = 'not_synced' | 'syncing' | 'completed' | 'partial_error' | 'failed';

export interface PersistedMailboxSyncState {
  state: PersistedSyncStateKind;
  lastSyncId: string | null;
  lastSyncedAt: string | null;
  pagesFetched: number;
  messagesSynced: number;
  messagesAnalyzed: number;
  failedMessages: number;
  failedMessageIds: string[];
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  /** Opaque Gmail pagination token for loading older Inbox pages on demand. */
  nextPageToken?: string | null;
  /** Explicit human-readable coverage scope (e.g. "Recent Inbox (INBOX)"). */
  scopeLabel?: string | null;
}

export interface PersistedMessageAnalysis {
  messageId: string;
  contentHash: string;
  outcome: EmailIntelligenceOutcome;
  securityWarnings: string[];
  analyzedAt: string;
}

export const DEFAULT_ACCOUNT_KEY = 'default';

const SNAPSHOT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mailbox_metadata_snapshots (
  provider_key    TEXT PRIMARY KEY,
  mailbox_label   TEXT NOT NULL,
  messages_total  INTEGER NOT NULL DEFAULT 0 CHECK (messages_total >= 0),
  threads_total   INTEGER NOT NULL DEFAULT 0 CHECK (threads_total >= 0),
  history_id      TEXT,
  mode            TEXT NOT NULL CHECK (mode IN ('mock', 'live')),
  provider_name   TEXT NOT NULL,
  read_only       INTEGER NOT NULL DEFAULT 1 CHECK (read_only = 1),
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mailbox_messages (
  account_key                 TEXT NOT NULL DEFAULT 'default',
  message_id                  TEXT NOT NULL,
  thread_id                   TEXT NOT NULL,
  from_header                 TEXT NOT NULL,
  to_json                     TEXT NOT NULL,
  cc_json                     TEXT NOT NULL,
  subject                     TEXT NOT NULL,
  body                        TEXT NOT NULL,
  received_at                 TEXT,
  labels_json                 TEXT NOT NULL,
  is_unread                   INTEGER NOT NULL DEFAULT 0 CHECK (is_unread IN (0, 1)),
  attachments_json            TEXT NOT NULL,
  headers_json                TEXT NOT NULL,
  body_truncated              INTEGER NOT NULL DEFAULT 0 CHECK (body_truncated IN (0, 1)),
  body_format                 TEXT NOT NULL CHECK (body_format IN ('plain', 'html_converted', 'snippet', 'empty')),
  normalization_warnings_json TEXT NOT NULL,
  content_hash                TEXT NOT NULL,
  sort_order                  INTEGER NOT NULL DEFAULT 0,
  synced_at                   TEXT NOT NULL,
  PRIMARY KEY (account_key, message_id)
);

CREATE TABLE IF NOT EXISTS mailbox_analyses (
  account_key             TEXT NOT NULL DEFAULT 'default',
  message_id              TEXT NOT NULL,
  content_hash            TEXT NOT NULL,
  outcome_json            TEXT NOT NULL,
  security_warnings_json  TEXT NOT NULL,
  analyzed_at             TEXT NOT NULL,
  PRIMARY KEY (account_key, message_id),
  FOREIGN KEY (account_key, message_id) REFERENCES mailbox_messages(account_key, message_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS mailbox_sync_state (
  provider_key            TEXT PRIMARY KEY,
  state                   TEXT NOT NULL CHECK (state IN ('not_synced', 'syncing', 'completed', 'partial_error', 'failed')),
  last_sync_id            TEXT,
  last_synced_at          TEXT,
  pages_fetched           INTEGER NOT NULL DEFAULT 0 CHECK (pages_fetched >= 0),
  messages_synced         INTEGER NOT NULL DEFAULT 0 CHECK (messages_synced >= 0),
  messages_analyzed       INTEGER NOT NULL DEFAULT 0 CHECK (messages_analyzed >= 0),
  failed_messages         INTEGER NOT NULL DEFAULT 0 CHECK (failed_messages >= 0),
  failed_message_ids_json TEXT NOT NULL DEFAULT '[]',
  last_error_code         TEXT,
  last_error_message      TEXT,
  next_page_token         TEXT,
  scope_label             TEXT
);
`;

const SNAPSHOT_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_mailbox_messages_account_thread
  ON mailbox_messages (account_key, thread_id, received_at ASC, sort_order ASC);

CREATE INDEX IF NOT EXISTS idx_mailbox_messages_account_order
  ON mailbox_messages (account_key, sort_order ASC, received_at DESC, message_id ASC);
`;

type SqlRow = Record<string, SQLOutputValue>;

function parseJsonSafe<T>(raw: SQLOutputValue, fallback: T): T {
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

function normalizeAccountKey(accountKey?: string): string {
  const clean = accountKey?.trim();
  return clean && clean.length > 0 ? clean : DEFAULT_ACCOUNT_KEY;
}

function rowToNormalizedMessage(row: SqlRow): NormalizedGmailMessage {
  return {
    source: 'gmail',
    id: String(row.message_id),
    threadId: String(row.thread_id),
    from: String(row.from_header),
    to: parseJsonSafe<string[]>(row.to_json, []),
    cc: parseJsonSafe<string[]>(row.cc_json, []),
    subject: String(row.subject),
    body: String(row.body),
    receivedAt: row.received_at === null || row.received_at === undefined ? null : String(row.received_at),
    labels: parseJsonSafe<string[]>(row.labels_json, []),
    isUnread: Number(row.is_unread) === 1,
    attachments: parseJsonSafe<GmailAttachmentMetadata[]>(row.attachments_json, []),
    headers: parseJsonSafe<Record<string, string>>(row.headers_json, {}),
    bodyTruncated: Number(row.body_truncated) === 1,
    bodyFormat: String(row.body_format) as NormalizedGmailMessage['bodyFormat'],
    normalizationWarnings: parseJsonSafe<string[]>(row.normalization_warnings_json, []),
  };
}

function rowToMailboxMetadata(row: SqlRow): GmailMailboxMetadata {
  return {
    mailboxLabel: String(row.mailbox_label),
    messagesTotal: Number(row.messages_total),
    threadsTotal: Number(row.threads_total),
    historyId: row.history_id === null || row.history_id === undefined ? null : String(row.history_id),
    mode: String(row.mode) as GmailProviderMode,
    providerName: String(row.provider_name),
    readOnly: true,
  };
}

function rowToSyncState(row: SqlRow): PersistedMailboxSyncState {
  return {
    state: String(row.state) as PersistedSyncStateKind,
    lastSyncId: row.last_sync_id === null || row.last_sync_id === undefined ? null : String(row.last_sync_id),
    lastSyncedAt: row.last_synced_at === null || row.last_synced_at === undefined ? null : String(row.last_synced_at),
    pagesFetched: Number(row.pages_fetched),
    messagesSynced: Number(row.messages_synced),
    messagesAnalyzed: Number(row.messages_analyzed),
    failedMessages: Number(row.failed_messages),
    failedMessageIds: parseJsonSafe<string[]>(row.failed_message_ids_json, []),
    lastErrorCode: row.last_error_code === null || row.last_error_code === undefined ? null : String(row.last_error_code),
    lastErrorMessage:
      row.last_error_message === null || row.last_error_message === undefined ? null : String(row.last_error_message),
    nextPageToken:
      row.next_page_token === null || row.next_page_token === undefined ? null : String(row.next_page_token),
    scopeLabel:
      row.scope_label === null || row.scope_label === undefined ? null : String(row.scope_label),
  };
}

export class SqliteMailboxSnapshotStore {
  private readonly mailOpsStore: SqliteMailOpsStore;
  private readonly db: DatabaseSync;

  constructor(mailOpsStore: SqliteMailOpsStore) {
    this.mailOpsStore = mailOpsStore;
    this.db = mailOpsStore.getDatabaseConnection();
    this.db.exec(SNAPSHOT_SCHEMA_SQL);
    this.migrateLegacyTablesIfNeeded();
    this.db.exec(SNAPSHOT_INDEXES_SQL);
  }

  private migrateLegacyTablesIfNeeded(): void {
    const syncCols = this.db.prepare('PRAGMA table_info(mailbox_sync_state)').all() as SqlRow[];
    if (!syncCols.some((c) => String(c.name) === 'next_page_token')) {
      this.db.exec('ALTER TABLE mailbox_sync_state ADD COLUMN next_page_token TEXT;');
    }
    if (!syncCols.some((c) => String(c.name) === 'scope_label')) {
      this.db.exec('ALTER TABLE mailbox_sync_state ADD COLUMN scope_label TEXT;');
    }

    const msgCols = this.db.prepare('PRAGMA table_info(mailbox_messages)').all() as SqlRow[];
    const hasAccountCol = msgCols.some((c) => String(c.name) === 'account_key');
    if (hasAccountCol) return;

    this.inImmediateTransaction(() => {
      this.db.exec(`
        CREATE TABLE mailbox_messages_v2 (
          account_key                 TEXT NOT NULL DEFAULT 'default',
          message_id                  TEXT NOT NULL,
          thread_id                   TEXT NOT NULL,
          from_header                 TEXT NOT NULL,
          to_json                     TEXT NOT NULL,
          cc_json                     TEXT NOT NULL,
          subject                     TEXT NOT NULL,
          body                        TEXT NOT NULL,
          received_at                 TEXT,
          labels_json                 TEXT NOT NULL,
          is_unread                   INTEGER NOT NULL DEFAULT 0 CHECK (is_unread IN (0, 1)),
          attachments_json            TEXT NOT NULL,
          headers_json                TEXT NOT NULL,
          body_truncated              INTEGER NOT NULL DEFAULT 0 CHECK (body_truncated IN (0, 1)),
          body_format                 TEXT NOT NULL CHECK (body_format IN ('plain', 'html_converted', 'snippet', 'empty')),
          normalization_warnings_json TEXT NOT NULL,
          content_hash                TEXT NOT NULL,
          sort_order                  INTEGER NOT NULL DEFAULT 0,
          synced_at                   TEXT NOT NULL,
          PRIMARY KEY (account_key, message_id)
        );

        INSERT INTO mailbox_messages_v2 (
          account_key, message_id, thread_id, from_header, to_json, cc_json, subject, body,
          received_at, labels_json, is_unread, attachments_json, headers_json,
          body_truncated, body_format, normalization_warnings_json, content_hash,
          sort_order, synced_at
        )
        SELECT
          'default', message_id, thread_id, from_header, to_json, cc_json, subject, body,
          received_at, labels_json, is_unread, attachments_json, headers_json,
          body_truncated, body_format, normalization_warnings_json, content_hash,
          sort_order, synced_at
        FROM mailbox_messages;

        CREATE TABLE mailbox_analyses_v2 (
          account_key             TEXT NOT NULL DEFAULT 'default',
          message_id              TEXT NOT NULL,
          content_hash            TEXT NOT NULL,
          outcome_json            TEXT NOT NULL,
          security_warnings_json  TEXT NOT NULL,
          analyzed_at             TEXT NOT NULL,
          PRIMARY KEY (account_key, message_id),
          FOREIGN KEY (account_key, message_id) REFERENCES mailbox_messages_v2(account_key, message_id) ON DELETE CASCADE
        );

        INSERT INTO mailbox_analyses_v2 (
          account_key, message_id, content_hash, outcome_json, security_warnings_json, analyzed_at
        )
        SELECT
          'default', message_id, content_hash, outcome_json, security_warnings_json, analyzed_at
        FROM mailbox_analyses;

        DROP TABLE mailbox_analyses;
        DROP TABLE mailbox_messages;
        ALTER TABLE mailbox_messages_v2 RENAME TO mailbox_messages;
        ALTER TABLE mailbox_analyses_v2 RENAME TO mailbox_analyses;
      `);
    });
  }

  private inImmediateTransaction<T>(fn: () => T): T {
    this.mailOpsStore.getDatabaseConnection();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const value = fn();
      this.db.exec('COMMIT;');
      return value;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        /* ignore rollback failure */
      }
      throw err;
    }
  }

  countMessages(accountKey: string = DEFAULT_ACCOUNT_KEY): number {
    this.mailOpsStore.getDatabaseConnection();
    const key = normalizeAccountKey(accountKey);
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM mailbox_messages WHERE account_key = ?')
      .get(key);
    return Number(row?.cnt ?? 0);
  }

  hasMessages(accountKey: string = DEFAULT_ACCOUNT_KEY): boolean {
    return this.countMessages(accountKey) > 0;
  }

  getMailboxMetadata(accountKey: string = DEFAULT_ACCOUNT_KEY): GmailMailboxMetadata | null {
    this.mailOpsStore.getDatabaseConnection();
    const key = normalizeAccountKey(accountKey);
    const row = this.db
      .prepare('SELECT * FROM mailbox_metadata_snapshots WHERE provider_key = ?')
      .get(key);
    return row ? rowToMailboxMetadata(row) : null;
  }

  upsertMailboxMetadata(meta: GmailMailboxMetadata, accountKey: string = DEFAULT_ACCOUNT_KEY): void {
    const key = normalizeAccountKey(accountKey);
    const now = new Date().toISOString();
    this.inImmediateTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO mailbox_metadata_snapshots (
             provider_key, mailbox_label, messages_total, threads_total, history_id,
             mode, provider_name, read_only, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT(provider_key) DO UPDATE SET
             mailbox_label = excluded.mailbox_label,
             messages_total = excluded.messages_total,
             threads_total = excluded.threads_total,
             history_id = excluded.history_id,
             mode = excluded.mode,
             provider_name = excluded.provider_name,
             updated_at = excluded.updated_at`,
        )
        .run(
          key,
          meta.mailboxLabel,
          meta.messagesTotal,
          meta.threadsTotal,
          meta.historyId,
          meta.mode,
          meta.providerName,
          now,
        );
    });
  }

  upsertMessagesBatch(
    messages: readonly NormalizedGmailMessage[],
    accountKey: string = DEFAULT_ACCOUNT_KEY,
    sortOrderOffset = 0,
  ): void {
    const key = normalizeAccountKey(accountKey);
    const now = new Date().toISOString();
    this.inImmediateTransaction(() => {
      const stmt = this.db.prepare(
        `INSERT INTO mailbox_messages (
           account_key, message_id, thread_id, from_header, to_json, cc_json, subject, body,
           received_at, labels_json, is_unread, attachments_json, headers_json,
           body_truncated, body_format, normalization_warnings_json, content_hash,
           sort_order, synced_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_key, message_id) DO UPDATE SET
           thread_id = excluded.thread_id,
           from_header = excluded.from_header,
           to_json = excluded.to_json,
           cc_json = excluded.cc_json,
           subject = excluded.subject,
           body = excluded.body,
           received_at = excluded.received_at,
           labels_json = excluded.labels_json,
           is_unread = excluded.is_unread,
           attachments_json = excluded.attachments_json,
           headers_json = excluded.headers_json,
           body_truncated = excluded.body_truncated,
           body_format = excluded.body_format,
           normalization_warnings_json = excluded.normalization_warnings_json,
           content_hash = excluded.content_hash,
           sort_order = excluded.sort_order,
           synced_at = excluded.synced_at`,
      );
      messages.forEach((msg, index) => {
        stmt.run(
          key,
          msg.id,
          msg.threadId,
          msg.from,
          JSON.stringify(msg.to),
          JSON.stringify(msg.cc),
          msg.subject,
          msg.body,
          msg.receivedAt,
          JSON.stringify(msg.labels),
          msg.isUnread ? 1 : 0,
          JSON.stringify(msg.attachments),
          JSON.stringify(msg.headers),
          msg.bodyTruncated ? 1 : 0,
          msg.bodyFormat,
          JSON.stringify(msg.normalizationWarnings),
          computeContentHash(msg),
          sortOrderOffset + index,
          now,
        );
      });
    });
  }

  deleteMessages(messageIds: readonly string[], accountKey: string = DEFAULT_ACCOUNT_KEY): number {
    if (messageIds.length === 0) return 0;
    const key = normalizeAccountKey(accountKey);
    let removed = 0;
    this.inImmediateTransaction(() => {
      const delAnalysis = this.db.prepare(
        'DELETE FROM mailbox_analyses WHERE account_key = ? AND message_id = ?',
      );
      const delMsg = this.db.prepare(
        'DELETE FROM mailbox_messages WHERE account_key = ? AND message_id = ?',
      );
      for (const id of messageIds) {
        delAnalysis.run(key, id);
        const res = delMsg.run(key, id);
        removed += Number(res.changes ?? 0);
      }
    });
    return removed;
  }

  clearAccount(accountKey: string = DEFAULT_ACCOUNT_KEY): void {
    const key = normalizeAccountKey(accountKey);
    this.inImmediateTransaction(() => {
      this.db.prepare('DELETE FROM mailbox_analyses WHERE account_key = ?').run(key);
      this.db.prepare('DELETE FROM mailbox_messages WHERE account_key = ?').run(key);
      this.db.prepare('DELETE FROM mailbox_metadata_snapshots WHERE provider_key = ?').run(key);
      this.db.prepare('DELETE FROM mailbox_sync_state WHERE provider_key = ?').run(key);
    });
  }

  listMessages(limit = 500, accountKey: string = DEFAULT_ACCOUNT_KEY): NormalizedGmailMessage[] {
    this.mailOpsStore.getDatabaseConnection();
    const key = normalizeAccountKey(accountKey);
    const bounded = Math.min(Math.max(Math.floor(limit), 1), 1000);
    const sql = key.startsWith('gmail:')
      ? "SELECT * FROM mailbox_messages WHERE account_key = ? ORDER BY COALESCE(received_at, '') DESC, message_id DESC LIMIT ?"
      : 'SELECT * FROM mailbox_messages WHERE account_key = ? ORDER BY sort_order ASC, received_at DESC, message_id ASC LIMIT ?';
    const rows = this.db.prepare(sql).all(key, bounded);
    return rows.map(rowToNormalizedMessage);
  }

  getMessage(messageId: string, accountKey: string = DEFAULT_ACCOUNT_KEY): NormalizedGmailMessage | null {
    this.mailOpsStore.getDatabaseConnection();
    const key = normalizeAccountKey(accountKey);
    const row = this.db
      .prepare('SELECT * FROM mailbox_messages WHERE account_key = ? AND message_id = ?')
      .get(key, messageId);
    return row ? rowToNormalizedMessage(row) : null;
  }

  getThreadMessages(threadId: string, accountKey: string = DEFAULT_ACCOUNT_KEY): NormalizedGmailMessage[] {
    this.mailOpsStore.getDatabaseConnection();
    const key = normalizeAccountKey(accountKey);
    const rows = this.db
      .prepare(
        'SELECT * FROM mailbox_messages WHERE account_key = ? AND thread_id = ? ORDER BY received_at ASC, sort_order ASC, message_id ASC',
      )
      .all(key, threadId);
    return rows.map(rowToNormalizedMessage);
  }

  getAnalysis(messageId: string, accountKey: string = DEFAULT_ACCOUNT_KEY): PersistedMessageAnalysis | null {
    this.mailOpsStore.getDatabaseConnection();
    const key = normalizeAccountKey(accountKey);
    const row = this.db
      .prepare('SELECT * FROM mailbox_analyses WHERE account_key = ? AND message_id = ?')
      .get(key, messageId);
    if (!row) return null;
    const outcome = parseJsonSafe<EmailIntelligenceOutcome | null>(row.outcome_json, null);
    if (!outcome) return null;
    return {
      messageId: String(row.message_id),
      contentHash: String(row.content_hash),
      outcome,
      securityWarnings: parseJsonSafe<string[]>(row.security_warnings_json, []),
      analyzedAt: String(row.analyzed_at),
    };
  }

  listAnalysesMap(accountKey: string = DEFAULT_ACCOUNT_KEY): Map<string, PersistedMessageAnalysis> {
    this.mailOpsStore.getDatabaseConnection();
    const key = normalizeAccountKey(accountKey);
    const rows = this.db
      .prepare('SELECT * FROM mailbox_analyses WHERE account_key = ?')
      .all(key);
    const map = new Map<string, PersistedMessageAnalysis>();
    for (const row of rows) {
      const outcome = parseJsonSafe<EmailIntelligenceOutcome | null>(row.outcome_json, null);
      if (!outcome) continue;
      const entry: PersistedMessageAnalysis = {
        messageId: String(row.message_id),
        contentHash: String(row.content_hash),
        outcome,
        securityWarnings: parseJsonSafe<string[]>(row.security_warnings_json, []),
        analyzedAt: String(row.analyzed_at),
      };
      map.set(entry.messageId, entry);
    }
    return map;
  }

  upsertAnalysis(
    messageId: string,
    contentHash: string,
    outcome: EmailIntelligenceOutcome,
    securityWarnings: readonly string[],
    accountKey: string = DEFAULT_ACCOUNT_KEY,
  ): void {
    const key = normalizeAccountKey(accountKey);
    const now = new Date().toISOString();
    this.inImmediateTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO mailbox_analyses (
             account_key, message_id, content_hash, outcome_json, security_warnings_json, analyzed_at
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(account_key, message_id) DO UPDATE SET
             content_hash = excluded.content_hash,
             outcome_json = excluded.outcome_json,
             security_warnings_json = excluded.security_warnings_json,
             analyzed_at = excluded.analyzed_at`,
        )
        .run(
          key,
          messageId,
          contentHash,
          JSON.stringify(outcome),
          JSON.stringify(securityWarnings),
          now,
        );
    });
  }

  getSyncState(accountKey: string = DEFAULT_ACCOUNT_KEY): PersistedMailboxSyncState {
    this.mailOpsStore.getDatabaseConnection();
    const key = normalizeAccountKey(accountKey);
    const row = this.db
      .prepare('SELECT * FROM mailbox_sync_state WHERE provider_key = ?')
      .get(key);
    if (!row) {
      return {
        state: 'not_synced',
        lastSyncId: null,
        lastSyncedAt: null,
        pagesFetched: 0,
        messagesSynced: 0,
        messagesAnalyzed: 0,
        failedMessages: 0,
        failedMessageIds: [],
        lastErrorCode: null,
        lastErrorMessage: null,
        nextPageToken: null,
        scopeLabel: null,
      };
    }
    return rowToSyncState(row);
  }

  saveSyncState(state: PersistedMailboxSyncState, accountKey: string = DEFAULT_ACCOUNT_KEY): void {
    const key = normalizeAccountKey(accountKey);
    this.inImmediateTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO mailbox_sync_state (
             provider_key, state, last_sync_id, last_synced_at, pages_fetched,
             messages_synced, messages_analyzed, failed_messages, failed_message_ids_json,
             last_error_code, last_error_message, next_page_token, scope_label
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(provider_key) DO UPDATE SET
             state = excluded.state,
             last_sync_id = excluded.last_sync_id,
             last_synced_at = excluded.last_synced_at,
             pages_fetched = excluded.pages_fetched,
             messages_synced = excluded.messages_synced,
             messages_analyzed = excluded.messages_analyzed,
             failed_messages = excluded.failed_messages,
             failed_message_ids_json = excluded.failed_message_ids_json,
             last_error_code = excluded.last_error_code,
             last_error_message = excluded.last_error_message,
             next_page_token = excluded.next_page_token,
             scope_label = excluded.scope_label`,
        )
        .run(
          key,
          state.state,
          state.lastSyncId,
          state.lastSyncedAt,
          state.pagesFetched,
          state.messagesSynced,
          state.messagesAnalyzed,
          state.failedMessages,
          JSON.stringify(state.failedMessageIds.slice(0, 100)),
          state.lastErrorCode,
          state.lastErrorMessage ? redactSensitiveText(state.lastErrorMessage, 240) : null,
          state.nextPageToken ?? null,
          state.scopeLabel ?? null,
        );
    });
  }
}
