/**
 * Local SQLite backup, verification, restore and read-only diagnostics.
 *
 * Safety properties:
 *  - Backups use `VACUUM INTO`, which yields a consistent snapshot even for a WAL database in use.
 *  - Nothing in this module deletes a file chosen from a directory listing. The only deletion is of a just-created
 *    copy that failed verification (an exact path this call created).
 *  - Copies are written to `<target>.partial`, verified, and only then renamed into place, so an interrupted run
 *    cannot leave a half-written file that looks like a valid backup.
 *  - A backup never overwrites an existing file. A restore never overwrites an existing target either:
 *    the operator must choose a new path (or move the old database aside themselves).
 *  - The original database is never deleted by any function in this module.
 *  - Every produced file is verified (`PRAGMA integrity_check` + required tables) before it is reported as ok.
 *  - Backups contain redacted-at-write mailbox data but are still sensitive local files: they are not encrypted here.
 *  - Diagnostics are read-only and report counts only (no email text, addresses or tokens).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class BackupError extends Error {
  constructor(
    readonly code: 'SOURCE_MISSING' | 'TARGET_EXISTS' | 'VERIFY_FAILED' | 'SAME_PATH',
    message: string,
  ) {
    super(message);
    this.name = 'BackupError';
  }
}

export interface VerifyResult {
  readonly ok: boolean;
  readonly integrity: string;
  readonly missingTables: string[];
  readonly bytes: number;
}

const REQUIRED_TABLES = ['processing_records', 'audit_events'];

function sqlQuote(p: string): string {
  return `'${p.replace(/'/g, "''")}'`;
}

export function verifyDatabaseFile(file: string): VerifyResult {
  if (!fs.existsSync(file)) {
    return { ok: false, integrity: 'file missing', missingTables: REQUIRED_TABLES, bytes: 0 };
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = String(Object.values(db.prepare('PRAGMA integrity_check').get() ?? {})[0] ?? 'unknown');
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name)),
    );
    const missingTables = REQUIRED_TABLES.filter((t) => !tables.has(t));
    return { ok: integrity === 'ok' && missingTables.length === 0, integrity, missingTables, bytes: fs.statSync(file).size };
  } catch (e) {
    return { ok: false, integrity: e instanceof Error ? e.message : 'unreadable', missingTables: REQUIRED_TABLES, bytes: 0 };
  } finally {
    db.close();
  }
}

function copyConsistent(from: string, to: string): void {
  if (path.resolve(from) === path.resolve(to)) {
    throw new BackupError('SAME_PATH', 'Source and destination are the same file.');
  }
  if (!fs.existsSync(from)) throw new BackupError('SOURCE_MISSING', `Source database not found: ${from}`);
  if (fs.existsSync(to)) {
    throw new BackupError('TARGET_EXISTS', `Refusing to overwrite existing file: ${to}`);
  }
  // The copy is written to `<target>.partial` and only renamed to the final name after it verifies. A crash, power
  // loss or kill mid-copy therefore never leaves a half-written file under a name that looks like a valid backup.
  const partial = `${to}.partial`;
  if (fs.existsSync(partial)) {
    throw new BackupError(
      'TARGET_EXISTS',
      `A leftover partial copy from an interrupted run exists: ${partial}. Nothing was changed; inspect it and remove it yourself, then retry.`,
    );
  }
  fs.mkdirSync(path.dirname(path.resolve(to)), { recursive: true });
  const db = new DatabaseSync(from, { readOnly: true });
  try {
    db.exec(`VACUUM INTO ${sqlQuote(partial)}`);
  } finally {
    db.close();
  }
  const verified = verifyDatabaseFile(partial);
  if (!verified.ok) {
    // Remove only the file we just created and that failed verification — never the source.
    fs.rmSync(partial, { force: true });
    throw new BackupError('VERIFY_FAILED', `Copy failed verification (${verified.integrity}); it was discarded.`);
  }
  try {
    fs.chmodSync(partial, 0o600); // best effort; no-op semantics on Windows, where profile ACLs apply
  } catch {
    /* permissions are advisory on some filesystems */
  }
  fs.renameSync(partial, to);
}

export interface BackupResult {
  readonly backupPath: string;
  readonly bytes: number;
}

/**
 * Writes a new, verified, timestamped snapshot into `backupDir`. This function creates files only:
 * there is deliberately NO automatic pruning, because any deletion mechanism that scans a directory can
 * select the wrong file (for example a live database placed in the same folder). Remove old backups yourself.
 */
export function backupDatabase(dbPath: string, backupDir: string, options: { now?: Date } = {}): BackupResult {
  const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
  const target = path.join(backupDir, `mailops-backup-${stamp}.sqlite`);
  copyConsistent(dbPath, target);
  return { backupPath: target, bytes: fs.statSync(target).size };
}

/** Restores a verified backup to a NEW path. Refuses if the target exists. */
export function restoreDatabase(backupPath: string, targetPath: string): { targetPath: string; bytes: number } {
  const verified = verifyDatabaseFile(backupPath);
  if (!verified.ok) throw new BackupError('VERIFY_FAILED', `Backup is not a healthy database (${verified.integrity}).`);
  copyConsistent(backupPath, targetPath);
  return { targetPath, bytes: fs.statSync(targetPath).size };
}

export interface RecoveryDiagnostics {
  readonly database: VerifyResult;
  readonly processingByStatus: Record<string, number>;
  readonly executionByStatus: Record<string, number>;
  readonly uncertainOutcomes: number;
  readonly interrupted: number;
  readonly auditEvents: number;
  readonly guidance: string[];
}

/** Read-only counts to help an operator decide whether recovery is needed. Contains no message content. */
export function diagnoseDatabase(file: string): RecoveryDiagnostics {
  const database = verifyDatabaseFile(file);
  const empty = { database, processingByStatus: {}, executionByStatus: {}, uncertainOutcomes: 0, interrupted: 0, auditEvents: 0 };
  if (!database.ok) {
    return { ...empty, guidance: ['Database failed verification. Restore a verified backup to a new path; do not delete the original.'] };
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const group = (col: string): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const r of db.prepare(`SELECT ${col} AS k, COUNT(*) AS n FROM processing_records GROUP BY ${col}`).all()) {
        out[String(r.k ?? 'none')] = Number(r.n);
      }
      return out;
    };
    const processingByStatus = group('status');
    const executionByStatus = group('execution_status');
    const auditEvents = Number((db.prepare('SELECT COUNT(*) AS n FROM audit_events').get() as { n: number }).n);
    const guidance: string[] = [];
    const interrupted = (processingByStatus.processing ?? 0) + (processingByStatus.interrupted ?? 0);
    if (interrupted > 0) {
      guidance.push(`${interrupted} record(s) were mid-flight. They are recovered as 'interrupted' on next start; nothing is replayed automatically.`);
    }
    const uncertain = Number(
      (db.prepare('SELECT COUNT(*) AS n FROM processing_records WHERE outcome_uncertain = 1').get() as { n: number }).n,
    );
    if (uncertain > 0) {
      guidance.push(`${uncertain} execution(s) have an uncertain outcome. Verify the real-world result manually, then acknowledge before any retry.`);
    }
    if (guidance.length === 0) guidance.push('No interrupted or uncertain work found.');
    return { database, processingByStatus, executionByStatus, uncertainOutcomes: uncertain, interrupted, auditEvents, guidance };
  } finally {
    db.close();
  }
}
