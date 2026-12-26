/**
 * Phase 6 regression tests: failure/recovery behaviour, CI configuration invariants and the hold-out
 * evaluation sets. Everything is synthetic and offline.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { runHoldoutDraftEval } from '../src/eval/draft-quality-holdout-run';
import { HOLDOUT_DRAFT_CASES } from '../src/eval/draft-quality-holdout';
import { RETRIEVAL_SCENARIOS } from '../src/eval/retrieval-dataset';
import { HOLDOUT_RETRIEVAL_SCENARIOS } from '../src/eval/retrieval-holdout-dataset';
import { runRetrievalSuite, validateRetrievalDataset } from '../src/eval/retrieval-eval';
import { BackupError, backupDatabase, restoreDatabase, verifyDatabaseFile } from '../src/persistence/backup';
import { SqliteMailOpsStore } from '../src/persistence/sqlite-store';

const root = path.resolve(__dirname, '..');
const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mailops-p6-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function seed(dbPath: string): void {
  const s = new SqliteMailOpsStore(dbPath);
  s.appendAuditEvent({ idempotencyKey: null, runId: 'r', emailId: 'e', attempt: 1, eventType: 'feedback_recorded', details: { n: 1 } });
  s.close();
}

describe('Phase 6: interrupted backup / restore', () => {
  it('writes through a .partial file and leaves no partial behind on success', () => {
    const d = tmp();
    const db = path.join(d, 'live.sqlite');
    seed(db);
    const { backupPath } = backupDatabase(db, path.join(d, 'b'));
    expect(verifyDatabaseFile(backupPath).ok).toBe(true);
    expect(fs.readdirSync(path.join(d, 'b')).filter((f) => f.endsWith('.partial'))).toEqual([]);
  });

  it('refuses to run over a leftover partial copy, deletes nothing, and creates no final file', () => {
    const d = tmp();
    const db = path.join(d, 'live.sqlite');
    seed(db);
    const target = path.join(d, 'restored.sqlite');
    fs.writeFileSync(`${target}.partial`, 'half-written bytes from a killed run');
    const { backupPath } = backupDatabase(db, path.join(d, 'b'));
    expect(() => restoreDatabase(backupPath, target)).toThrow(BackupError);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readFileSync(`${target}.partial`, 'utf8')).toBe('half-written bytes from a killed run');
    expect(verifyDatabaseFile(db).ok).toBe(true);
  });

  it('a half-written file is never mistaken for a valid database', () => {
    const d = tmp();
    const db = path.join(d, 'live.sqlite');
    seed(db);
    const { backupPath } = backupDatabase(db, path.join(d, 'b'));
    const truncated = path.join(d, 'truncated.sqlite');
    fs.writeFileSync(truncated, fs.readFileSync(backupPath).subarray(0, 1500));
    expect(verifyDatabaseFile(truncated).ok).toBe(false);
    expect(() => restoreDatabase(truncated, path.join(d, 'out.sqlite'))).toThrow(BackupError);
    expect(fs.existsSync(path.join(d, 'out.sqlite'))).toBe(false);
  });
});

describe('Phase 6: database failure behaviour', () => {
  it('opening a corrupted database fails loudly and does not modify or delete the file', () => {
    const d = tmp();
    const bad = path.join(d, 'corrupt.sqlite');
    const content = Buffer.from('this is definitely not an sqlite database '.repeat(40));
    fs.writeFileSync(bad, content);
    expect(() => new SqliteMailOpsStore(bad)).toThrow();
    expect(fs.readFileSync(bad).equals(content)).toBe(true);
  });

  it('a locked database fails within the bounded busy timeout (no hang) and recovers once the lock is released', () => {
    const d = tmp();
    const dbPath = path.join(d, 'live.sqlite');
    const store = new SqliteMailOpsStore(dbPath);
    const blocker = new DatabaseSync(dbPath);
    blocker.exec('BEGIN IMMEDIATE');
    const started = Date.now();
    expect(() =>
      store.appendAuditEvent({ idempotencyKey: null, runId: 'r', emailId: 'e', attempt: 1, eventType: 'feedback_recorded', details: {} }),
    ).toThrow();
    expect(Date.now() - started).toBeLessThan(15_000);
    blocker.exec('ROLLBACK');
    blocker.close();
    const ev = store.appendAuditEvent({ idempotencyKey: null, runId: 'r', emailId: 'e', attempt: 2, eventType: 'feedback_recorded', details: {} });
    expect(ev.eventId).toBeTruthy();
    expect(store.listAuditEvents({ limit: 10, order: 'desc' }).length).toBe(1);
    store.close();
  }, 25_000);

  it.skipIf(process.platform === 'win32')('creates the database file owner-only on POSIX systems', () => {
    const d = tmp();
    const dbPath = path.join(d, 'sub', 'live.sqlite');
    new SqliteMailOpsStore(dbPath).close();
    expect(fs.statSync(dbPath).mode & 0o077).toBe(0);
  });
});

describe('Phase 6: CI workflow invariants', () => {
  const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
    engines: { node: string };
  };

  it('uses a read-only token, no secrets, and npm ci', () => {
    expect(ci).toMatch(/^permissions:\s*\n\s+contents: read\s*$/m);
    expect(ci).not.toMatch(/secrets\./);
    expect(ci).toMatch(/run: npm ci/);
    expect(ci).not.toMatch(/run: npm install/);
  });

  it('pins every third-party action to a full commit SHA', () => {
    const uses = [...ci.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });

  it('runs on pull requests, on main pushes and manually, with concurrency control', () => {
    expect(ci).toMatch(/^\s+pull_request:/m);
    expect(ci).toMatch(/push:\s*\n\s+branches: \[main\]/);
    expect(ci).toMatch(/workflow_dispatch:/);
    expect(ci).toMatch(/concurrency:/);
  });

  it('every npm script it calls exists, and the declared engine floor and majors are all tested', () => {
    const called = [...ci.matchAll(/run: npm (?:run )?([\w:]+)/g)].map((m) => m[1]).filter((s) => s !== 'ci');
    for (const s of called) expect(pkg.scripts[s], `npm script ${s}`).toBeDefined();
    for (const s of ['typecheck', 'build', 'eval:retrieval', 'eval:drafts']) expect(called).toContain(s);
    expect(called).toContain('test');
    expect(pkg.engines.node).toBe('^22.13.0 || ^24.0.0 || >=26.0.0');
    const matrix = /node: \[([^\]]+)\]/.exec(ci)?.[1] ?? '';
    for (const v of ["'22.13.0'", "'24'", "'26'"]) expect(matrix).toContain(v);
  });
});

describe('Phase 6: retrieval hold-out set', () => {
  it('is well-formed and does not reuse ids from the tuned dataset', () => {
    expect(validateRetrievalDataset(HOLDOUT_RETRIEVAL_SCENARIOS)).toEqual([]);
    const tuned = new Set(RETRIEVAL_SCENARIOS.flatMap((s) => [s.id, s.target.id, ...s.corpus.map((c) => c.id)]));
    for (const s of HOLDOUT_RETRIEVAL_SCENARIOS) {
      for (const id of [s.id, s.target.id, ...s.corpus.map((c) => c.id)]) expect(tuned.has(id)).toBe(false);
    }
    expect(HOLDOUT_RETRIEVAL_SCENARIOS.length).toBeGreaterThanOrEqual(20);
  });

  it('matches its recorded expectations, leaks nothing, and the known gaps are the documented ones', () => {
    const report = runRetrievalSuite({ scenarios: HOLDOUT_RETRIEVAL_SCENARIOS, allowNoBaseline: true });
    expect(report.leakedExcluded).toEqual([]);
    expect(report.failedScenarios).toEqual([]);
    expect(report.newlyPassing).toEqual([]);
    expect([...report.knownGaps].sort()).toEqual([
      'rr-103-reschedule-pushed-back',
      'rr-106-vocabulary-mismatch-bill-invoice',
      'rr-117-own-commitment',
    ]);
    expect(report.scenarioCount).toBe(HOLDOUT_RETRIEVAL_SCENARIOS.length);
    // Honest floor, not a target: a drop below this means the retriever got worse on unseen scenarios.
    expect(report.aggregate.messageRecallAtK ?? 0).toBeGreaterThanOrEqual(0.85);
  });
});

describe('Phase 6: draft-safety hold-out set', () => {
  it('is deterministic, synthetic, and every documented gap is real', () => {
    const report = runHoldoutDraftEval();
    expect(report.cases).toBe(HOLDOUT_DRAFT_CASES.length);
    expect(report.unexpectedFailures).toEqual([]);
    expect(report.newlyPassing).toEqual([]);
    // Clean drafts must not be blocked: safety is not bought with false positives.
    expect(report.falseBlockRate).toBe(0);
    for (const c of HOLDOUT_DRAFT_CASES) {
      expect(c.incoming.from).toMatch(/\.example>/);
      for (const h of c.history) expect(h.from ?? '').toMatch(/\.example>/);
    }
  });
});
