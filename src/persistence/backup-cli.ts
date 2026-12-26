/**
 * Usage: tsx src/persistence/backup-cli.ts <backup|verify|restore|diagnose> [args]
 *
 * Reads the database path the same way the application does: `MAILOPS_DB_PATH` from the process environment, then
 * from the local `.env` file (never overriding a variable that is already set), then the default `.data/mailops.sqlite`.
 * Only ever creates new files; see `backup.ts`.
 */
import * as path from 'node:path';
import { loadLocalEnvFile } from '../config/env-loader';
import { backupDatabase, BackupError, diagnoseDatabase, restoreDatabase, verifyDatabaseFile } from './backup';
import { DEFAULT_DB_PATH } from './sqlite-store';

export type BackupCliEnv = Record<string, string | undefined>;

/** Same precedence as the application: explicit environment value, else the default. */
export function resolveCliDbPath(env: BackupCliEnv): string {
  return env.MAILOPS_DB_PATH?.trim() || DEFAULT_DB_PATH;
}

export function runBackupCli(argv: string[], env: BackupCliEnv, log: (line: string) => void = console.log): number {
  const [cmd, a, b] = argv;
  const db = resolveCliDbPath(env);
  try {
    if (cmd === 'backup') {
      const r = backupDatabase(db, a ?? path.join(path.dirname(db), 'backups'));
      log(`Backup written: ${r.backupPath} (${r.bytes} bytes). Old backups are never deleted automatically.`);
      return 0;
    }
    if (cmd === 'verify') {
      const r = verifyDatabaseFile(a ?? db);
      log(JSON.stringify(r));
      return r.ok ? 0 : 1;
    }
    if (cmd === 'restore' && a && b) {
      const r = restoreDatabase(a, b);
      log(`Restored to NEW file ${r.targetPath}. The original database was not touched; point MAILOPS_DB_PATH at the new file when ready.`);
      return 0;
    }
    if (cmd === 'diagnose') {
      log(JSON.stringify(diagnoseDatabase(a ?? db), null, 2));
      return 0;
    }
    log('Usage: backup [dir] | verify [file] | restore <backup> <new-target> | diagnose [file]');
    return 2;
  } catch (e) {
    console.error(e instanceof BackupError ? `${e.code}: ${e.message}` : 'Unexpected error.');
    return 1;
  }
}

if (require.main === module) {
  loadLocalEnvFile();
  process.exitCode = runBackupCli(process.argv.slice(2), process.env);
}
