import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadLocalEnvFile } from '../src/config/env-loader';
import { resolveCliDbPath } from '../src/persistence/backup-cli';
import { MeteredEmailIntelligenceProvider } from '../src/ai/metered-provider';
import { MockEmailIntelligenceProvider } from '../src/ai/mock-provider';
import { BackupError, backupDatabase, diagnoseDatabase, restoreDatabase, verifyDatabaseFile } from '../src/persistence/backup';
import { SqliteMailOpsStore } from '../src/persistence/sqlite-store';

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mailops-bk-'));
  dirs.push(d);
  return d;
}
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function seed(dbPath: string): void {
  const s = new SqliteMailOpsStore(dbPath);
  s.appendAuditEvent({ idempotencyKey: null, runId: 'r', emailId: 'e', attempt: 1, eventType: 'feedback_recorded', details: { n: 1 } });
  s.close();
}

describe('backup / restore / diagnostics', () => {
  it('backs up a live WAL database, verifies it, and leaves the original untouched', () => {
    const d = tmp();
    const db = path.join(d, 'live.sqlite');
    seed(db);
    const before = fs.statSync(db).size;
    const r = backupDatabase(db, path.join(d, 'backups'));
    expect(verifyDatabaseFile(r.backupPath).ok).toBe(true);
    expect(fs.existsSync(db)).toBe(true);
    expect(fs.statSync(db).size).toBe(before);
  });

  it('never overwrites an existing file on backup or restore, and refuses same-path', () => {
    const d = tmp();
    const db = path.join(d, 'live.sqlite');
    seed(db);
    const { backupPath } = backupDatabase(db, path.join(d, 'b'));
    const existing = path.join(d, 'existing.sqlite');
    fs.writeFileSync(existing, 'precious');
    expect(() => restoreDatabase(backupPath, existing)).toThrow(BackupError);
    expect(fs.readFileSync(existing, 'utf8')).toBe('precious');
    expect(() => restoreDatabase(backupPath, backupPath)).toThrow(/same|overwrite/i);
    const fresh = path.join(d, 'restored.sqlite');
    restoreDatabase(backupPath, fresh);
    expect(diagnoseDatabase(fresh).auditEvents).toBe(1);
  });

  it('rejects a corrupt or missing backup without creating the restore target', () => {
    const d = tmp();
    const bad = path.join(d, 'bad.sqlite');
    fs.writeFileSync(bad, 'not a database at all');
    expect(verifyDatabaseFile(bad).ok).toBe(false);
    expect(() => restoreDatabase(bad, path.join(d, 'out.sqlite'))).toThrow(BackupError);
    expect(fs.existsSync(path.join(d, 'out.sqlite'))).toBe(false);
    expect(diagnoseDatabase(bad).guidance[0]).toMatch(/do not delete the original/i);
    expect(fs.readFileSync(bad, 'utf8')).toBe('not a database at all');
  });

  describe('backups never delete anything (regression: live database was once pruned)', () => {
    // Every combination from the review: live DB in the backup directory itself, with names that used to be matched.
    for (const liveName of ['mailops.sqlite', 'mailops-1.sqlite', 'mailops-prod.sqlite', 'mailops-backup-0.sqlite']) {
      it(`live database "${liveName}" in the same directory as the backups survives repeated backups`, () => {
        const d = tmp();
        const live = path.join(d, liveName);
        seed(live);
        const unrelated = path.join(d, 'notes.txt');
        fs.writeFileSync(unrelated, 'keep me');
        const lookalike = path.join(d, 'mailops-old.sqlite');
        fs.writeFileSync(lookalike, 'someone else\'s file');
        const made: string[] = [];
        for (let i = 0; i < 4; i++) made.push(backupDatabase(live, d, { now: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) }).backupPath);
        expect(verifyDatabaseFile(live).ok).toBe(true);
        expect(fs.readFileSync(unrelated, 'utf8')).toBe('keep me');
        expect(fs.readFileSync(lookalike, 'utf8')).toBe("someone else's file");
        for (const m of made) expect(fs.existsSync(m)).toBe(true);
        expect(diagnoseDatabase(live).auditEvents).toBe(1);
      });
    }

    it('ignores a legacy "keep" option instead of deleting anything', () => {
      const d = tmp();
      const live = path.join(d, 'mailops-1.sqlite');
      seed(live);
      const opts = { keep: 1, now: new Date(Date.UTC(2026, 0, 1)) } as unknown as { now: Date };
      const first = backupDatabase(live, d, opts);
      const second = backupDatabase(live, d, { ...opts, now: new Date(Date.UTC(2026, 0, 2)) });
      expect(fs.existsSync(live)).toBe(true);
      expect(fs.existsSync(first.backupPath)).toBe(true);
      expect(fs.existsSync(second.backupPath)).toBe(true);
    });

    it('backup -> restore round-trips and leaves both the original and the backup intact', () => {
      const d = tmp();
      const live = path.join(d, 'mailops-prod.sqlite');
      seed(live);
      const { backupPath } = backupDatabase(live, path.join(d, 'backups'));
      const restored = path.join(d, 'restored.sqlite');
      restoreDatabase(backupPath, restored);
      expect(diagnoseDatabase(restored).auditEvents).toBe(1);
      expect(verifyDatabaseFile(live).ok).toBe(true);
      expect(verifyDatabaseFile(backupPath).ok).toBe(true);
      expect(() => restoreDatabase(backupPath, live)).toThrow(/overwrite/i);
      expect(verifyDatabaseFile(live).ok).toBe(true);
    });

    it('the backup module contains no directory-scanning deletion', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'persistence', 'backup.ts'), 'utf8');
      expect(src).not.toMatch(/readdirSync|unlinkSync|rmdirSync|\.rmSync\(path\.join/);
      // The one permitted deletion is the just-created copy that failed verification.
      expect(src.match(/rmSync\(/g)).toHaveLength(1);
    });
  });

  it('diagnostics report counts only, never message content', () => {
    const d = tmp();
    const db = path.join(d, 'live.sqlite');
    seed(db);
    const out = JSON.stringify(diagnoseDatabase(db));
    expect(out).not.toMatch(/@/);
    expect(diagnoseDatabase(db).guidance[0]).toMatch(/No interrupted/);
  });
});

describe('AI latency metrics', () => {
  const req = { requestId: 'x', systemInstructions: '', metadata: { receivedAt: '2026-01-01T00:00:00Z', contentHash: 'h', promptVersion: 'v' }, untrustedEmail: { id: 'm1', from: 'a@example.test', subject: 's', body: 'secret body text', bodyTruncated: false } } as never;

  it('records latency and outcome without bodies, and shows no cost without configured pricing', async () => {
    const p = new MeteredEmailIntelligenceProvider(new MockEmailIntelligenceProvider());
    await p.analyzeEmail(req);
    const s = p.summarize();
    expect(s.calls).toBe(1);
    expect(s.estimatedCost).toBeNull();
    expect(JSON.stringify([s, p.listMetrics()])).not.toContain('secret body text');
  });

  it('counts failures by error class only, and rethrows', async () => {
    const failing = { name: 'f', mode: 'mock', analyzeEmail: async () => { throw new TypeError('leaks secret body text'); } } as never;
    const p = new MeteredEmailIntelligenceProvider(failing);
    await expect(p.analyzeEmail(req)).rejects.toThrow(TypeError);
    expect(p.summarize().failures).toBe(1);
    expect(JSON.stringify(p.listMetrics())).not.toContain('secret body text');
    expect(p.listMetrics()[0].errorClass).toBe('TypeError');
  });

  it('computes cost only from operator-supplied pricing and token usage', async () => {
    const inner = Object.assign(new MockEmailIntelligenceProvider(), {
      getUsageSnapshot: () => ({ promptTokens: 2_000_000, candidatesTokens: 1_000_000 }),
    });
    const p = new MeteredEmailIntelligenceProvider(inner, { pricing: { promptPerMillion: 1, outputPerMillion: 2, currency: 'TEST' } });
    await p.analyzeEmail(req);
    expect(p.summarize().estimatedCost).toEqual({ amount: 4, currency: 'TEST' });
  });
});

describe('backup CLI reads the database path like the application', () => {
  it('resolves MAILOPS_DB_PATH from .env, and lets a real environment variable win', () => {
    const d = tmp();
    const envFile = path.join(d, '.env');
    fs.writeFileSync(envFile, 'MAILOPS_DB_PATH=./from-env-file.sqlite\n');
    const env: Record<string, string | undefined> = {};
    loadLocalEnvFile(envFile, env);
    expect(resolveCliDbPath(env)).toBe('./from-env-file.sqlite');
    const explicit: Record<string, string | undefined> = { MAILOPS_DB_PATH: './explicit.sqlite' };
    loadLocalEnvFile(envFile, explicit);
    expect(resolveCliDbPath(explicit)).toBe('./explicit.sqlite');
    expect(resolveCliDbPath({})).toMatch(/mailops\.sqlite$/);
  });

  it('the real command line verifies the database named in .env (and would fail if .env were ignored)', () => {
    const d = tmp();
    seed(path.join(d, 'from-env-file.sqlite'));
    fs.writeFileSync(path.join(d, '.env'), 'MAILOPS_DB_PATH=./from-env-file.sqlite\n');
    const root = path.join(__dirname, '..');
    const env = { ...process.env } as Record<string, string | undefined>;
    delete env.MAILOPS_DB_PATH;
    const out = execFileSync(process.execPath, [path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(root, 'src', 'persistence', 'backup-cli.ts'), 'verify'], {
      cwd: d,
      env: env as NodeJS.ProcessEnv,
      encoding: 'utf8',
    });
    expect(JSON.parse(out.trim().split('\n').pop()!)).toMatchObject({ ok: true, integrity: 'ok' });
  });
});
