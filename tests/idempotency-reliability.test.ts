/**
 * Reliability tests for the action execution boundary: payload-bound idempotency keys,
 * concurrent duplicates, retry classification, and uncertain outcomes.
 *
 * Everything is deterministic, offline and simulated; no email is ever sent.
 */
import 'reflect-metadata';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { StaticApprovalProvider } from '../src/approval/approval';
import { SAMPLE_EMAILS } from '../src/email/samples';
import { ActionExecutor } from '../src/execution/action-executor';
import { computeContentHash, computeIdempotencyKey, maskEmailAddress, redactSensitiveText } from '../src/persistence/redact';
import { SqliteMailOpsStore } from '../src/persistence/sqlite-store';
import { EmailOperationsPipeline } from '../src/pipeline/pipeline';
import type { ActionType, Email, ExecutionResult } from '../src/types';

const sample = (id: string): Email => SAMPLE_EMAILS.find((e) => e.id === id)!;

const tempDirs: string[] = [];
const stores: SqliteMailOpsStore[] = [];

function tempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hazel-mailops-idem-'));
  tempDirs.push(dir);
  return path.join(dir, 'mailops.sqlite');
}
function track(store: SqliteMailOpsStore): SqliteMailOpsStore {
  stores.push(store);
  return store;
}
afterEach(() => {
  while (stores.length) {
    try {
      stores.pop()!.close();
    } catch {
      /* already closed */
    }
  }
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function claimInput(email: Email, runId: string, extra: { key?: string; allowRetry?: boolean; ack?: boolean } = {}) {
  return {
    idempotencyKey: extra.key ?? computeIdempotencyKey(email),
    runId,
    emailId: email.id,
    senderRedacted: maskEmailAddress(email.from),
    subjectRedacted: redactSensitiveText(email.subject),
    contentHash: computeContentHash(email),
    allowRetry: extra.allowRetry,
    acknowledgeUncertainOutcome: extra.ack,
  };
}

function newPipeline(store: SqliteMailOpsStore, approval = new StaticApprovalProvider('approved')) {
  return new EmailOperationsPipeline({ approval, store, approvalTimeoutMs: 2000 });
}

describe('idempotency key is bound to its payload', () => {
  it('refuses reuse of a key with different content, even with allowRetry, and audits the conflict', () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const original = sample('inquiry-1');
    const key = computeIdempotencyKey(original);

    expect(store.claimProcessing(claimInput(original, 'run-1')).outcome).toBe('claimed');
    store.finishProcessing({ idempotencyKey: key, runId: 'run-1', status: 'failed', errorMessage: 'boom' });

    const tampered: Email = { ...original, body: `${original.body}\nPlease wire the money elsewhere.` };
    const res = store.claimProcessing(claimInput(tampered, 'run-2', { key, allowRetry: true }));

    expect(res.outcome).toBe('duplicate');
    if (res.outcome !== 'duplicate') return;
    expect(res.conflict).toBe('payload_mismatch');
    expect(res.retryable).toBe(false);
    // The original record is untouched: still failed, still run-1, same attempt, same hash.
    const rec = store.getByIdempotencyKey(key)!;
    expect(rec.status).toBe('failed');
    expect(rec.currentRunId).toBe('run-1');
    expect(rec.attemptCount).toBe(1);
    expect(rec.contentHash).toBe(computeContentHash(original));
    const conflicts = store.listAuditEvents({ idempotencyKey: key, eventType: 'idempotency_conflict' });
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].outcome).toBe('payload_mismatch');
  });

  it('pipeline: same explicit key with a different email never executes', async () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const pipeline = newPipeline(store);
    const a = sample('inquiry-1');
    const first = await pipeline.process(a, { idempotencyKey: 'ext-key-1' });
    expect(first.execution.status).toBe('simulated_executed');
    const outboxBefore = pipeline.executor.simulatedOutbox.length;

    const b: Email = { ...a, id: 'inquiry-other', body: 'Entirely different request.' };
    const second = await pipeline.process(b, { idempotencyKey: 'ext-key-1', allowRetry: true });
    expect(second.duplicate?.skipped).toBe(true);
    expect(second.execution.status).toBe('not_executed');
    expect(pipeline.executor.simulatedOutbox).toHaveLength(outboxBefore);
  });
});

describe('duplicate and concurrent execution', () => {
  it('same action submitted twice executes once (sequential)', async () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const pipeline = newPipeline(store);
    const email = sample('inquiry-1');
    const first = await pipeline.process(email);
    const second = await pipeline.process(email);
    expect(first.execution.status).toBe('simulated_executed');
    expect(second.duplicate?.skipped).toBe(true);
    expect(second.duplicate?.existingStatus).toBe('completed');
    expect(pipeline.executor.simulatedOutbox).toHaveLength(1);
    expect(store.getByIdempotencyKey(first.idempotencyKey)?.attemptCount).toBe(1);
  });

  it('concurrent duplicate execution: exactly one run wins, the rest are skipped', async () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const pipeline = newPipeline(store);
    const email = sample('inquiry-1');
    const reports = await Promise.all([1, 2, 3, 4, 5].map(() => pipeline.process(email)));
    const executed = reports.filter((r) => r.execution.status === 'simulated_executed');
    const skipped = reports.filter((r) => r.duplicate?.skipped === true);
    expect(executed).toHaveLength(1);
    expect(skipped).toHaveLength(4);
    expect(pipeline.executor.simulatedOutbox).toHaveLength(1);
    expect(store.listRecords()).toHaveLength(1);
  });

  it('two processes sharing one database file cannot both claim the same key', () => {
    const dbPath = tempDb();
    const a = track(new SqliteMailOpsStore(dbPath));
    const b = track(new SqliteMailOpsStore(dbPath));
    const email = sample('inquiry-1');
    const r1 = a.claimProcessing(claimInput(email, 'run-a'));
    const r2 = b.claimProcessing(claimInput(email, 'run-b'));
    expect([r1.outcome, r2.outcome].sort()).toEqual(['claimed', 'duplicate']);
    expect(a.listRecords()).toHaveLength(1);
  });

  it('database uniqueness: idempotency key and run id are unique at the SQL level', () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const db = store.getDatabaseConnection();
    const now = new Date().toISOString();
    const insert = (key: string, run: string) =>
      db
        .prepare(
          `INSERT INTO processing_records (idempotency_key, current_run_id, email_id, sender_redacted, subject_redacted,
             content_hash, status, simulated, created_at, updated_at)
           VALUES (?, ?, 'e', 's', 'x', 'h', 'processing', 1, ?, ?)`,
        )
        .run(key, run, now, now);
    insert('k1', 'r1');
    expect(() => insert('k1', 'r2')).toThrow(/UNIQUE|constraint/i);
    expect(() => insert('k2', 'r1')).toThrow(/UNIQUE|constraint/i);
  });
});

describe('retry classification', () => {
  it('retry after a successful execution is refused and does not re-execute', async () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const pipeline = newPipeline(store);
    const email = sample('inquiry-1');
    await pipeline.process(email);
    const retry = await pipeline.process(email, { allowRetry: true });
    expect(retry.duplicate?.skipped).toBe(true);
    expect(retry.duplicate?.retryable).toBe(false);
    expect(pipeline.executor.simulatedOutbox).toHaveLength(1);
  });

  it('retry after a known failure requires allowRetry and then executes exactly once', async () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const email = sample('inquiry-1');
    const key = computeIdempotencyKey(email);
    store.claimProcessing(claimInput(email, 'run-0'));
    store.finishProcessing({ idempotencyKey: key, runId: 'run-0', status: 'failed', errorMessage: 'approval timed out' });
    expect(store.getByIdempotencyKey(key)?.outcomeUncertain).toBe(false);

    const pipeline = newPipeline(store);
    const blind = await pipeline.process(email);
    expect(blind.duplicate?.retryable).toBe(true);
    expect(pipeline.executor.simulatedOutbox).toHaveLength(0);

    const retried = await pipeline.process(email, { allowRetry: true });
    expect(retried.execution.status).toBe('simulated_executed');
    expect(retried.attempt).toBe(2);
    expect(pipeline.executor.simulatedOutbox).toHaveLength(1);
    expect(store.listAuditEvents({ idempotencyKey: key, eventType: 'retry_started' })).toHaveLength(1);
  });
});

describe('uncertain outcomes', () => {
  /** Executor whose side effect "happens" but whose result is lost, as if the call timed out. */
  class TimeoutExecutor extends ActionExecutor {
    override execute(runId: string, action: ActionType): ExecutionResult {
      super.execute(runId, action); // boundary crossed, side effect performed
      // The response is lost: forget the recorded result, exactly as if the provider call timed out.
      const ledger = (this as unknown as { ledger: Map<string, { result?: ExecutionResult }> }).ledger;
      delete ledger.get(runId)!.result;
      throw new Error('timeout waiting for provider response');
    }
  }

  it('timeout with unknown outcome is flagged uncertain and is not silently retried', async () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const email = sample('inquiry-1');
    const pipeline = new EmailOperationsPipeline({
      approval: new StaticApprovalProvider('approved'),
      store,
      approvalTimeoutMs: 2000,
      executor: new TimeoutExecutor(),
    });
    const first = await pipeline.process(email);
    expect(first.execution.status).not.toBe('simulated_executed');
    const rec = store.getByIdempotencyKey(first.idempotencyKey)!;
    expect(rec.executionStartedAt).not.toBeNull();
    expect(rec.outcomeUncertain).toBe(true);
    expect(store.listAuditEvents({ idempotencyKey: first.idempotencyKey, eventType: 'execution_outcome_uncertain' }))
      .toHaveLength(1);
    const sideEffects = pipeline.executor.simulatedOutbox.length;

    const plainRetry = await pipeline.process(email, { allowRetry: true });
    expect(plainRetry.duplicate?.skipped).toBe(true);
    expect(plainRetry.duplicate?.retryable).toBe(false);
    expect(pipeline.executor.simulatedOutbox).toHaveLength(sideEffects);
    expect(store.listAuditEvents({ idempotencyKey: first.idempotencyKey, eventType: 'idempotency_conflict' }))
      .toHaveLength(1);
  });

  it('process restart after the action started: recovered as uncertain; explicit acknowledgement is required', async () => {
    const dbPath = tempDb();
    const email = sample('inquiry-1');

    // Session 1: the action runs, then the process "crashes" before the outcome is persisted.
    const store1 = new SqliteMailOpsStore(dbPath);
    store1.finishProcessing = () => {
      throw new Error('simulated crash before finishProcessing');
    };
    const pipeline1 = newPipeline(store1);
    await pipeline1.process(email);
    expect(pipeline1.executor.simulatedOutbox).toHaveLength(1);
    store1.close();

    // Session 2: restart + recovery.
    const store2 = track(new SqliteMailOpsStore(dbPath));
    const key = computeIdempotencyKey(email);
    expect(store2.getByIdempotencyKey(key)?.status).toBe('processing');
    const recovered = store2.recoverInterruptedRuns();
    expect(recovered.recoveredCount).toBe(1);
    const rec = store2.getByIdempotencyKey(key)!;
    expect(rec.status).toBe('interrupted');
    expect(rec.outcomeUncertain).toBe(true);

    const pipeline2 = newPipeline(store2);
    const refused = await pipeline2.process(email, { allowRetry: true });
    expect(refused.duplicate?.skipped).toBe(true);
    expect(pipeline2.executor.simulatedOutbox).toHaveLength(0);

    const acknowledged = await pipeline2.process(email, { allowRetry: true, acknowledgeUncertainOutcome: true });
    expect(acknowledged.execution.status).toBe('simulated_executed');
    const after = store2.getByIdempotencyKey(key)!;
    expect(after.status).toBe('completed');
    expect(after.outcomeUncertain).toBe(false);
    expect(after.attemptCount).toBe(2);
  });

  it('restart before the action boundary is crossed stays safely retryable', () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const email = sample('inquiry-1');
    const key = computeIdempotencyKey(email);
    store.claimProcessing(claimInput(email, 'run-1')); // crashed while awaiting approval; never executed
    store.recoverInterruptedRuns();
    const rec = store.getByIdempotencyKey(key)!;
    expect(rec.status).toBe('interrupted');
    expect(rec.executionStartedAt).toBeNull();
    expect(rec.outcomeUncertain).toBe(false);
    const retry = store.claimProcessing(claimInput(email, 'run-2', { allowRetry: true }));
    expect(retry.outcome).toBe('claimed');
  });

  it('markExecutionStarted fails closed for a run that does not hold the claim', () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const email = sample('inquiry-1');
    const key = computeIdempotencyKey(email);
    store.claimProcessing(claimInput(email, 'run-1'));
    expect(() => store.markExecutionStarted(key, 'someone-else')).toThrow(/no matching in-flight record/);
    expect(() => store.markExecutionStarted('missing', 'run-1')).toThrow(/no matching in-flight record/);
  });

  it('executor refuses to run (and keeps the authorization unused) if the start cannot be recorded', () => {
    const executor = new ActionExecutor();
    const email = sample('inquiry-1');
    let failing = true;
    executor.authorize('run-x', email, { verdict: 'allow', action: 'flag_for_review', reasons: [] }, {
      beforeExecute: () => {
        if (failing) throw new Error('db down');
      },
    });
    const refused = executor.execute('run-x', 'flag_for_review');
    expect(refused.status).toBe('refused');
    expect(executor.reviewQueue).toHaveLength(0);
    expect(executor.hasExecutionStarted('run-x')).toBe(false);
    failing = false;
    expect(executor.execute('run-x', 'flag_for_review').status).toBe('simulated_executed');
    expect(executor.reviewQueue).toHaveLength(1);
  });

  it('the start hook is bound to its authorization: a shared executor never runs another run\'s hook', () => {
    const executor = new ActionExecutor();
    const email = sample('inquiry-1');
    const calls: string[] = [];
    executor.authorize('run-a', email, { verdict: 'allow', action: 'flag_for_review', reasons: [] }, { beforeExecute: () => void calls.push('a') });
    executor.authorize('run-b', email, { verdict: 'allow', action: 'flag_for_review', reasons: [] }, { beforeExecute: () => void calls.push('b') });
    executor.execute('run-b', 'flag_for_review');
    expect(calls).toEqual(['b']);
  });

  it('a refused execution (approval missing, wrong action) never records an execution start', () => {
    const executor = new ActionExecutor();
    const email = sample('inquiry-1');
    let marks = 0;
    executor.authorize('run-1', email, { verdict: 'require_approval', action: 'draft_reply', reasons: [] }, {
      draftText: 'Hello',
      beforeExecute: () => void marks++,
    });
    expect(executor.execute('run-1', 'draft_reply').status).toBe('refused'); // not approved
    executor.recordApproval('run-1', 'approved');
    expect(executor.execute('run-1', 'categorize').status).toBe('refused'); // wrong action
    expect(marks).toBe(0);
    expect(executor.execute('run-1', 'draft_reply').status).toBe('simulated_executed');
    expect(executor.execute('run-1', 'draft_reply').status).toBe('refused'); // consumed
    expect(marks).toBe(1);
  });

  it('pipeline: if the execution start cannot be persisted, nothing executes and the retry stays safe', async () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const email = sample('inquiry-1');
    const real = store.markExecutionStarted.bind(store);
    store.markExecutionStarted = () => {
      throw new Error('disk full');
    };
    const pipeline = newPipeline(store);
    const first = await pipeline.process(email);
    expect(first.execution.status).not.toBe('simulated_executed');
    expect(pipeline.executor.simulatedOutbox).toHaveLength(0);
    const rec = store.getByIdempotencyKey(first.idempotencyKey)!;
    expect(rec.status).toBe('failed');
    expect(rec.executionStartedAt).toBeNull();
    expect(rec.outcomeUncertain).toBe(false);

    store.markExecutionStarted = real; // storage healthy again: plain retry (no acknowledgement) succeeds once
    const retry = await pipeline.process(email, { allowRetry: true });
    expect(retry.execution.status).toBe('simulated_executed');
    expect(pipeline.executor.simulatedOutbox).toHaveLength(1);
    const again = await pipeline.process(email, { allowRetry: true });
    expect(again.duplicate?.skipped).toBe(true);
    expect(pipeline.executor.simulatedOutbox).toHaveLength(1);
  });

  it('crash between the durable start marker and the side effect is recovered as uncertain (conservative)', async () => {
    const dbPath = tempDb();
    const email = sample('inquiry-1');
    const store1 = new SqliteMailOpsStore(dbPath);
    const realMark = store1.markExecutionStarted.bind(store1);
    store1.markExecutionStarted = (k, r) => {
      realMark(k, r);
      throw new Error('process killed right after the marker was committed');
    };
    store1.finishProcessing = () => {
      throw new Error('process is dead; nothing else is persisted');
    };
    const pipeline1 = newPipeline(store1);
    await pipeline1.process(email);
    expect(pipeline1.executor.simulatedOutbox).toHaveLength(0); // the side effect never ran
    store1.close();

    const store2 = track(new SqliteMailOpsStore(dbPath));
    store2.recoverInterruptedRuns();
    const rec = store2.getByIdempotencyKey(computeIdempotencyKey(email))!;
    expect(rec.status).toBe('interrupted');
    expect(rec.outcomeUncertain).toBe(true); // cannot prove it did not run, so it needs acknowledgement
    const refused = await newPipeline(store2).process(email, { allowRetry: true });
    expect(refused.duplicate?.skipped).toBe(true);
  });

  it('crash after the side effect but before the result is durably recorded is uncertain', async () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const email = sample('inquiry-1');
    const pipeline = newPipeline(store);
    store.finishProcessing = () => {
      throw new Error('crash before result recorded');
    };
    await pipeline.process(email);
    expect(pipeline.executor.simulatedOutbox).toHaveLength(1);
    const key = computeIdempotencyKey(email);
    expect(store.getByIdempotencyKey(key)?.status).toBe('processing');
    expect(store.getByIdempotencyKey(key)?.executionStartedAt).not.toBeNull();
    // A concurrent duplicate while the record is stuck in 'processing' is skipped, not executed.
    const dup = await newPipeline(store).process(email, { allowRetry: true });
    expect(dup.duplicate?.existingStatus).toBe('processing');
    expect(dup.duplicate?.retryable).toBe(false);
  });
});

describe('store-level retry and acknowledgement', () => {
  function uncertainRecord(store: SqliteMailOpsStore, email: Email) {
    const key = computeIdempotencyKey(email);
    store.claimProcessing(claimInput(email, 'run-1'));
    store.markExecutionStarted(key, 'run-1');
    store.recoverInterruptedRuns();
    return key;
  }

  it('retry without acknowledgement is refused and leaves the record untouched; acknowledgement alone is not a retry', () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const email = sample('inquiry-1');
    const key = uncertainRecord(store, email);
    const before = store.getByIdempotencyKey(key)!;

    const plain = store.claimProcessing(claimInput(email, 'run-2', { allowRetry: true }));
    expect(plain.outcome).toBe('duplicate');
    if (plain.outcome === 'duplicate') expect(plain.conflict).toBe('uncertain_outcome');
    const ackOnly = store.claimProcessing(claimInput(email, 'run-3', { ack: true }));
    expect(ackOnly.outcome).toBe('duplicate');
    expect(store.getByIdempotencyKey(key)).toEqual(before);
  });

  it('retry with acknowledgement reclaims atomically, clears the flags and audits the acknowledgement', () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const email = sample('inquiry-1');
    const key = uncertainRecord(store, email);
    const res = store.claimProcessing(claimInput(email, 'run-2', { allowRetry: true, ack: true }));
    expect(res.outcome).toBe('claimed');
    const rec = store.getByIdempotencyKey(key)!;
    expect(rec).toMatchObject({ status: 'processing', currentRunId: 'run-2', attemptCount: 2, outcomeUncertain: false, executionStartedAt: null });
    const ev = store.listAuditEvents({ idempotencyKey: key, eventType: 'retry_started' });
    expect(ev).toHaveLength(1);
    expect(ev[0].details.acknowledgedUncertainOutcome).toBe(true);
    // The reclaimed run holds the claim: a second acknowledged retry is a duplicate.
    expect(store.claimProcessing(claimInput(email, 'run-3', { allowRetry: true, ack: true })).outcome).toBe('duplicate');
  });

  it('acknowledgement never makes completed, rejected or blocked records retryable', () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const email = sample('inquiry-1');
    const key = computeIdempotencyKey(email);
    store.claimProcessing(claimInput(email, 'run-1'));
    store.finishProcessing({ idempotencyKey: key, runId: 'run-1', status: 'completed' });
    const res = store.claimProcessing(claimInput(email, 'run-2', { allowRetry: true, ack: true }));
    expect(res.outcome).toBe('duplicate');
    expect(store.getByIdempotencyKey(key)?.currentRunId).toBe('run-1');
  });

  it('finishProcessing with outcomeUncertain persists the flag; the same run cannot finish twice', () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const email = sample('inquiry-1');
    const key = computeIdempotencyKey(email);
    store.claimProcessing(claimInput(email, 'run-1'));
    store.finishProcessing({ idempotencyKey: key, runId: 'run-1', status: 'failed', outcomeUncertain: true });
    expect(store.getByIdempotencyKey(key)?.outcomeUncertain).toBe(true);
    expect(() => store.finishProcessing({ idempotencyKey: key, runId: 'run-1', status: 'completed' })).toThrow(/no matching in-flight/);
  });

  it('concurrent claims with the same key and different payloads: one winner, the loser cannot overwrite it', () => {
    const dbPath = tempDb();
    const a = track(new SqliteMailOpsStore(dbPath));
    const b = track(new SqliteMailOpsStore(dbPath));
    const email = sample('inquiry-1');
    const other: Email = { ...email, body: 'different payload' };
    const key = computeIdempotencyKey(email);
    const r1 = a.claimProcessing(claimInput(email, 'run-a'));
    const r2 = b.claimProcessing(claimInput(other, 'run-b', { key, allowRetry: true, ack: true }));
    expect(r1.outcome).toBe('claimed');
    expect(r2.outcome).toBe('duplicate');
    if (r2.outcome === 'duplicate') expect(r2.conflict).toBe('payload_mismatch');
    expect(a.getByIdempotencyKey(key)).toMatchObject({ currentRunId: 'run-a', contentHash: computeContentHash(email) });
  });
});

describe('approval consumption and identity', () => {
  it('a consumed authorization cannot execute twice', () => {
    const executor = new ActionExecutor({ allowUnrecordedExecution: true });
    const email = sample('inquiry-1');
    executor.authorize('run-1', email, { verdict: 'allow', action: 'flag_for_review', reasons: [] });
    expect(executor.execute('run-1', 'flag_for_review').status).toBe('simulated_executed');
    const again = executor.execute('run-1', 'flag_for_review');
    expect(again.status).toBe('refused');
    expect(executor.reviewQueue).toHaveLength(1);
  });

  it('approval cannot be reused for a different action or a different run', () => {
    const executor = new ActionExecutor({ allowUnrecordedExecution: true });
    const email = sample('inquiry-1');
    executor.authorize('run-1', email, { verdict: 'require_approval', action: 'draft_reply', reasons: [] }, {
      draftText: 'Hello',
    });
    executor.recordApproval('run-1', 'approved');
    expect(executor.execute('run-1', 'categorize').status).toBe('refused');
    expect(executor.execute('run-2', 'draft_reply').status).toBe('refused');
    expect(executor.execute('run-1', 'draft_reply').status).toBe('simulated_executed');
    expect(executor.simulatedOutbox).toHaveLength(1);
  });

  it('a rejected or invalid approval never executes, and released runs lose authorization', () => {
    const executor = new ActionExecutor({ allowUnrecordedExecution: true });
    const email = sample('inquiry-1');
    executor.authorize('run-1', email, { verdict: 'require_approval', action: 'draft_reply', reasons: [] }, {
      draftText: 'Hello',
    });
    executor.recordApproval('run-1', 'rejected');
    expect(executor.execute('run-1', 'draft_reply').status).toBe('refused');
    executor.recordApproval('run-1', 'approved');
    executor.release('run-1');
    expect(executor.execute('run-1', 'draft_reply').status).toBe('refused');
    expect(executor.simulatedOutbox).toHaveLength(0);
  });
});


describe('existing database backward compatibility', () => {
  /** The exact processing_records/audit_events schema shipped before outcome-uncertainty tracking. */
  const LEGACY_SCHEMA = `
    CREATE TABLE processing_records (
      idempotency_key TEXT PRIMARY KEY, current_run_id TEXT NOT NULL UNIQUE, email_id TEXT NOT NULL,
      sender_redacted TEXT NOT NULL, subject_redacted TEXT NOT NULL, content_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('processing','completed','rejected','blocked','failed','interrupted')),
      attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
      category TEXT, urgency TEXT, proposed_action TEXT, policy_verdict TEXT, final_action TEXT,
      approval_status TEXT, execution_status TEXT, simulated INTEGER NOT NULL DEFAULT 1 CHECK (simulated = 1),
      error_message TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
    );
    CREATE TABLE audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, timestamp TEXT NOT NULL,
      idempotency_key TEXT, run_id TEXT NOT NULL, email_id TEXT NOT NULL,
      attempt INTEGER NOT NULL CHECK (attempt >= 1), event_type TEXT NOT NULL, outcome TEXT,
      details_json TEXT NOT NULL, FOREIGN KEY (idempotency_key) REFERENCES processing_records(idempotency_key)
    );`;

  function makeLegacyDb(rows: Array<{ key: string; run: string; status: string; hash: string }>): string {
    const dbPath = tempDb();
    const db = new DatabaseSync(dbPath);
    db.exec(LEGACY_SCHEMA);
    const now = new Date().toISOString();
    for (const r of rows) {
      db.prepare(
        `INSERT INTO processing_records (idempotency_key, current_run_id, email_id, sender_redacted, subject_redacted,
           content_hash, status, simulated, created_at, updated_at) VALUES (?, ?, 'e', 's', 'x', ?, ?, 1, ?, ?)`,
      ).run(r.key, r.run, r.hash, r.status, now, now);
    }
    db.close();
    return dbPath;
  }

  it('upgrades a legacy file in place, keeps every row, is idempotent, and new claims work', () => {
    const email = sample('inquiry-1');
    const other = sample('inquiry-2') ?? { ...email, id: 'inquiry-2' };
    const dbPath = makeLegacyDb([
      { key: 'legacy-done', run: 'r-done', status: 'completed', hash: 'h1' },
      { key: 'legacy-failed', run: 'r-failed', status: 'failed', hash: computeContentHash(email) },
    ]);
    for (let i = 0; i < 2; i++) {
      const store = track(new SqliteMailOpsStore(dbPath)); // second pass proves the migration is idempotent
      expect(store.listRecords()).toHaveLength(2);
      expect(store.getByIdempotencyKey('legacy-done')).toMatchObject({ status: 'completed', outcomeUncertain: false, executionStartedAt: null });
      store.close();
    }
    const store = track(new SqliteMailOpsStore(dbPath));
    // A legacy failed record is retryable with the matching payload, and bound to it for mismatches.
    expect(store.claimProcessing(claimInput(email, 'r2', { key: 'legacy-failed', allowRetry: true })).outcome).toBe('claimed');
    expect(store.claimProcessing(claimInput(other, 'r3', { key: 'legacy-done' })).outcome).toBe('duplicate');
    expect(store.claimProcessing(claimInput(sample('inquiry-1'), 'r4', { key: 'fresh-key' })).outcome).toBe('claimed');
  });

  it('known limitation: a legacy in-flight record has no start marker, so it recovers as retryable, not uncertain', () => {
    const dbPath = makeLegacyDb([{ key: 'legacy-inflight', run: 'r1', status: 'processing', hash: 'h' }]);
    const store = track(new SqliteMailOpsStore(dbPath));
    store.recoverInterruptedRuns();
    expect(store.getByIdempotencyKey('legacy-inflight')).toMatchObject({ status: 'interrupted', outcomeUncertain: false });
  });
});

describe('execution-start hook cannot be bypassed in production paths', () => {
  it('a default executor refuses to authorize anything without the durable hook', () => {
    const executor = new ActionExecutor();
    expect(executor.allowsUnrecordedExecution).toBe(false);
    expect(() =>
      executor.authorize('run-1', sample('inquiry-1'), { verdict: 'allow', action: 'no_action', reasons: [] }),
    ).toThrow(/durable beforeExecute hook/);
    expect(executor.execute('run-1', 'no_action').status).toBe('refused'); // nothing was authorized
  });

  it('the pipeline refuses an executor that permits unrecorded execution', () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    expect(
      () =>
        new EmailOperationsPipeline({
          approval: new StaticApprovalProvider('approved'),
          store,
          executor: new ActionExecutor({ allowUnrecordedExecution: true }),
        }),
    ).toThrow(/durable execution-start marker/);
  });

  it('every action type executed through the pipeline passes through the durable start marker exactly once', async () => {
    const store = track(new SqliteMailOpsStore(':memory:'));
    const marks: string[] = [];
    const real = store.markExecutionStarted.bind(store);
    store.markExecutionStarted = (k, r) => {
      marks.push(k);
      real(k, r);
    };
    const pipeline = newPipeline(store);
    const actions = new Set<string>();
    let executed = 0;
    for (const email of SAMPLE_EMAILS) {
      const report = await pipeline.process(email);
      if (report.execution.status === 'simulated_executed') {
        executed++;
        actions.add(report.finalAction ?? 'none');
        const rec = store.getByIdempotencyKey(report.idempotencyKey)!;
        expect(rec.executionStartedAt).not.toBeNull();
      }
    }
    expect(executed).toBeGreaterThan(0);
    expect(actions.size).toBeGreaterThanOrEqual(2);
    expect(marks).toHaveLength(executed); // one marker per executed action, none for blocked/rejected runs
    expect(new Set(marks).size).toBe(marks.length);
  });

  it('production sources only authorize through the pipeline or the simulation bridge', () => {
    const root = path.join(__dirname, '..', 'src');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith('.ts') && /\.authorize\(/.test(fs.readFileSync(p, 'utf8'))) {
          hits.push(path.relative(root, p).split(path.sep).join('/'));
        }
      }
    };
    walk(root);
    // pipeline: supplies the durable hook. draft-service: simulation bridge, never calls execute().
    expect(hits.sort()).toEqual(['drafts/draft-service.ts', 'pipeline/pipeline.ts']);
    const bridge = fs.readFileSync(path.join(root, 'drafts', 'draft-service.ts'), 'utf8');
    expect(/executor\.execute\(/.test(bridge)).toBe(false);
  });
});
