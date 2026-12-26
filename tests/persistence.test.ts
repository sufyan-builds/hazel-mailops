import 'reflect-metadata';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalProvider, StaticApprovalProvider } from '../src/approval/approval';
import { SAMPLE_EMAILS } from '../src/email/samples';
import {
  computeContentHash,
  computeIdempotencyKey,
  maskEmailAddress,
  redactAuditDetails,
  redactSensitiveText,
} from '../src/persistence/redact';
import { SqliteMailOpsStore } from '../src/persistence/sqlite-store';
import type { MailOpsStore } from '../src/persistence/types';
import { EmailOperationsPipeline } from '../src/pipeline/pipeline';
import { formatAuditEvents, formatProcessingHistory, formatReport } from '../src/ui/format';
import type { Email } from '../src/types';

const sample = (id: string): Email => SAMPLE_EMAILS.find((e) => e.id === id)!;

const tempDirs: string[] = [];
const openStores: SqliteMailOpsStore[] = [];

function createTempDbPath(name = 'mailops.sqlite'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hazel-mailops-p2-'));
  tempDirs.push(dir);
  return path.join(dir, name);
}

function trackStore(store: SqliteMailOpsStore): SqliteMailOpsStore {
  openStores.push(store);
  return store;
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close();
    } catch {
      /* already closed */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SqliteMailOpsStore — records, durability, and recovery', () => {
  it('creates an in-flight processing record, transitions to completed, and supports lookups', () => {
    const store = trackStore(new SqliteMailOpsStore(':memory:'));
    const email = sample('inquiry-1');
    const key = computeIdempotencyKey(email);

    const claim = store.claimProcessing({
      idempotencyKey: key,
      runId: 'run-1',
      emailId: email.id,
      senderRedacted: maskEmailAddress(email.from),
      subjectRedacted: redactSensitiveText(email.subject),
      contentHash: computeContentHash(email),
    });

    expect(claim.outcome).toBe('claimed');
    if (claim.outcome !== 'claimed') return;
    expect(claim.isRetry).toBe(false);
    expect(claim.record.status).toBe('processing');
    expect(claim.record.completedAt).toBeNull();
    expect(claim.record.attemptCount).toBe(1);
    expect(claim.record.simulated).toBe(true);

    const finished = store.finishProcessing({
      idempotencyKey: key,
      runId: 'run-1',
      status: 'completed',
      category: 'customer_inquiry',
      urgency: 'low',
      proposedAction: 'draft_reply',
      policyVerdict: 'require_approval',
      finalAction: 'draft_reply',
      approvalStatus: 'approved',
      executionStatus: 'simulated_executed',
    });

    expect(finished.status).toBe('completed');
    expect(finished.completedAt).toBeTruthy();
    expect(store.getByIdempotencyKey(key)?.currentRunId).toBe('run-1');
    expect(store.getByRunId('run-1')?.status).toBe('completed');
    expect(store.listRecords({ status: 'completed' })).toHaveLength(1);
    expect(store.listRecords({ status: 'failed' })).toHaveLength(0);
  });

  it('persists execution records and audit history across application restarts and prevents duplicate processing', async () => {
    const dbPath = createTempDbPath();
    const email = sample('inquiry-1');

    // Session 1: process and close DB
    const store1 = new SqliteMailOpsStore(dbPath);
    const approval1 = new StaticApprovalProvider('approved');
    const pipeline1 = new EmailOperationsPipeline({ approval: approval1, store: store1, approvalTimeoutMs: 2000 });
    const first = await pipeline1.process(email);
    expect(first.execution.status).toBe('simulated_executed');
    expect(pipeline1.executor.simulatedOutbox).toHaveLength(1);
    expect(approval1.calls).toBe(1);
    store1.close();

    // Session 2 (simulated restart): reopen same SQLite file
    const store2 = trackStore(new SqliteMailOpsStore(dbPath));
    const approval2 = new StaticApprovalProvider('approved');
    const pipeline2 = new EmailOperationsPipeline({ approval: approval2, store: store2, approvalTimeoutMs: 2000 });

    const persisted = store2.getByIdempotencyKey(first.idempotencyKey);
    expect(persisted?.status).toBe('completed');
    expect(persisted?.currentRunId).toBe(first.runId);

    const second = await pipeline2.process(email);
    expect(second.duplicate?.skipped).toBe(true);
    expect(second.duplicate?.existingRunId).toBe(first.runId);
    expect(second.duplicate?.existingStatus).toBe('completed');
    expect(second.duplicate?.retryable).toBe(false);
    expect(second.execution.status).toBe('not_executed');
    expect(approval2.calls).toBe(0);
    expect(pipeline2.executor.simulatedOutbox).toHaveLength(0);

    const events = store2.listAuditEvents({ idempotencyKey: first.idempotencyKey });
    expect(events.map((e) => e.eventType)).toContain('duplicate_detected');
    expect(formatReport(second)).toContain('DUPLICATE SKIPPED');
  });

  it('prevents duplicate re-processing after explicit human rejection', async () => {
    const store = trackStore(new SqliteMailOpsStore(':memory:'));
    const approval = new StaticApprovalProvider('rejected');
    const pipeline = new EmailOperationsPipeline({ approval, store, approvalTimeoutMs: 2000 });

    const first = await pipeline.process(sample('inquiry-1'));
    expect(first.approval).toBe('rejected');
    expect(first.execution.status).toBe('not_executed');
    expect(store.getByIdempotencyKey(first.idempotencyKey)?.status).toBe('rejected');

    // Even with allowRetry: true, an explicitly rejected email is terminal and skipped.
    const second = await pipeline.process(sample('inquiry-1'), { allowRetry: true });
    expect(second.duplicate?.skipped).toBe(true);
    expect(second.duplicate?.existingStatus).toBe('rejected');
    expect(second.duplicate?.retryable).toBe(false);
    expect(approval.calls).toBe(1);
  });

  it('handles concurrent duplicate attempts safely within one pipeline (in-flight lock)', async () => {
    const store = trackStore(new SqliteMailOpsStore(':memory:'));
    let releaseApproval!: (val: 'approved' | 'rejected') => void;
    let markApprovalEntered!: () => void;
    const approvalEntered = new Promise<void>((resolve) => {
      markApprovalEntered = resolve;
    });
    let approvalCalls = 0;
    const slowApproval: ApprovalProvider = {
      reviewerLabel: 'slow reviewer',
      request: () => {
        approvalCalls++;
        markApprovalEntered();
        return new Promise<'approved' | 'rejected'>((resolve) => {
          releaseApproval = resolve;
        });
      },
    };
    const pipeline = new EmailOperationsPipeline({ approval: slowApproval, store, approvalTimeoutMs: 2000 });
    const email = sample('inquiry-1');

    const p1 = pipeline.process(email);
    const p2 = pipeline.process(email);

    // Second call returns immediately as duplicate while first is still in flight.
    const r2 = await p2;
    expect(r2.duplicate?.skipped).toBe(true);
    expect(r2.duplicate?.existingStatus).toBe('processing');
    expect(r2.duplicate?.retryable).toBe(false);
    expect(r2.execution.status).toBe('not_executed');

    await approvalEntered;
    releaseApproval('approved');
    const r1 = await p1;
    expect(r1.duplicate).toBeUndefined();
    expect(r1.execution.status).toBe('simulated_executed');
    expect(approvalCalls).toBe(1);
    expect(pipeline.executor.simulatedOutbox).toHaveLength(1);

    const events = store.listAuditEvents({ idempotencyKey: r1.idempotencyKey });
    expect(events.some((e) => e.eventType === 'duplicate_detected')).toBe(true);
    expect(events.some((e) => e.eventType === 'execution_completed')).toBe(true);
  });

  it('enforces database-level uniqueness across two separate SQLite connections racing concurrently', async () => {
    const dbPath = createTempDbPath();
    const storeA = trackStore(new SqliteMailOpsStore(dbPath));
    const storeB = trackStore(new SqliteMailOpsStore(dbPath));

    const approvalA = new StaticApprovalProvider('approved');
    const approvalB = new StaticApprovalProvider('approved');
    const pipelineA = new EmailOperationsPipeline({ approval: approvalA, store: storeA, approvalTimeoutMs: 2000 });
    const pipelineB = new EmailOperationsPipeline({ approval: approvalB, store: storeB, approvalTimeoutMs: 2000 });

    const email = sample('meeting-1');
    const [resA, resB] = await Promise.all([pipelineA.process(email), pipelineB.process(email)]);

    const executed = [resA, resB].filter((r) => r.execution.status === 'simulated_executed');
    const skipped = [resA, resB].filter((r) => r.duplicate?.skipped === true);

    expect(executed).toHaveLength(1);
    expect(skipped).toHaveLength(1);
    expect(approvalA.calls + approvalB.calls).toBe(1);
    expect(pipelineA.executor.simulatedOutbox.length + pipelineB.executor.simulatedOutbox.length).toBe(1);
  });

  it('records failed runs, blocks accidental auto-retry, and succeeds on explicit allowRetry', async () => {
    const store = trackStore(new SqliteMailOpsStore(':memory:'));
    const email = sample('inquiry-1');

    // Attempt 1 fails due to approval timeout
    const hanging: ApprovalProvider = { request: () => new Promise(() => undefined) };
    const p1 = new EmailOperationsPipeline({ approval: hanging, store, approvalTimeoutMs: 50 });
    const first = await p1.process(email);
    expect(first.approval).toBe('invalid');
    expect(p1.executor.simulatedOutbox).toHaveLength(0);

    const failedRec = store.getByIdempotencyKey(first.idempotencyKey);
    expect(failedRec?.status).toBe('failed');
    expect(failedRec?.completedAt).toBeNull();
    expect(failedRec?.attemptCount).toBe(1);

    // Re-receiving without allowRetry skips cleanly instead of retrying blindly
    const approve = new StaticApprovalProvider('approved');
    const p2 = new EmailOperationsPipeline({ approval: approve, store, approvalTimeoutMs: 2000 });
    const dup = await p2.process(email);
    expect(dup.duplicate?.skipped).toBe(true);
    expect(dup.duplicate?.existingStatus).toBe('failed');
    expect(dup.duplicate?.retryable).toBe(true);
    expect(approve.calls).toBe(0);

    // Explicit retry succeeds on attempt 2 and preserves full history
    const retried = await p2.process(email, { allowRetry: true });
    expect(retried.duplicate).toBeUndefined();
    expect(retried.attempt).toBe(2);
    expect(retried.execution.status).toBe('simulated_executed');
    expect(p2.executor.simulatedOutbox).toHaveLength(1);

    const completedRec = store.getByIdempotencyKey(first.idempotencyKey);
    expect(completedRec?.status).toBe('completed');
    expect(completedRec?.attemptCount).toBe(2);
    expect(completedRec?.currentRunId).toBe(retried.runId);

    const eventTypes = store.listAuditEvents({ idempotencyKey: first.idempotencyKey }).map((e) => e.eventType);
    expect(eventTypes).toContain('processing_started');
    expect(eventTypes).toContain('approval_failed');
    expect(eventTypes).toContain('execution_failed');
    expect(eventTypes).toContain('duplicate_detected');
    expect(eventTypes).toContain('retry_started');
    expect(eventTypes).toContain('execution_completed');

    // Once completed, even allowRetry: true cannot re-execute
    const afterDone = await p2.process(email, { allowRetry: true });
    expect(afterDone.duplicate?.skipped).toBe(true);
    expect(afterDone.duplicate?.retryable).toBe(false);
    expect(p2.executor.simulatedOutbox).toHaveLength(1);
  });

  it('recovers interrupted processing records across restarts and supports safe explicit retry', async () => {
    const dbPath = createTempDbPath();
    const email = sample('complaint-urgent-1');
    const key = computeIdempotencyKey(email);

    // Simulate a crash mid-flight: claimed as `processing`, never finished, store closed.
    const crashedStore = new SqliteMailOpsStore(dbPath);
    const claimed = crashedStore.claimProcessing({
      idempotencyKey: key,
      runId: 'crashed-run-1',
      emailId: email.id,
      senderRedacted: maskEmailAddress(email.from),
      subjectRedacted: redactSensitiveText(email.subject),
      contentHash: computeContentHash(email),
    });
    expect(claimed.outcome).toBe('claimed');
    crashedStore.close();

    // After restart, verify staleAfterMs protects fresh records, then recover with staleAfterMs=0
    const recoveredStore = trackStore(new SqliteMailOpsStore(dbPath));
    const skippedFresh = recoveredStore.recoverInterruptedRuns({ staleAfterMs: 60_000 });
    expect(skippedFresh.recoveredCount).toBe(0);
    expect(recoveredStore.getByIdempotencyKey(key)?.status).toBe('processing');

    const recovery = recoveredStore.recoverInterruptedRuns({ staleAfterMs: 0 });
    expect(recovery.recoveredCount).toBe(1);
    expect(recovery.recoveredRecords[0].status).toBe('interrupted');
    expect(recoveredStore.getByIdempotencyKey(key)?.status).toBe('interrupted');

    const pipeline = new EmailOperationsPipeline({
      approval: new StaticApprovalProvider('approved'),
      store: recoveredStore,
      approvalTimeoutMs: 2000,
    });
    const retried = await pipeline.process(email, { allowRetry: true });
    expect(retried.attempt).toBe(2);
    expect(retried.execution.status).toBe('simulated_executed');
    expect(recoveredStore.getByIdempotencyKey(key)?.status).toBe('completed');

    const eventTypes = recoveredStore.listAuditEvents({ idempotencyKey: key }).map((e) => e.eventType);
    expect(eventTypes).toEqual(
      expect.arrayContaining(['processing_started', 'recovery_performed', 'retry_started', 'execution_completed']),
    );
  });

  it('records complete structured audit timelines for approved, blocked, and rejected emails', async () => {
    const store = trackStore(new SqliteMailOpsStore(':memory:'));
    const approvePipeline = new EmailOperationsPipeline({
      approval: new StaticApprovalProvider('approved'),
      store,
      approvalTimeoutMs: 2000,
    });

    const inquiryReport = await approvePipeline.process(sample('inquiry-1'));
    const injectionReport = await approvePipeline.process(sample('injection-1'));

    const inquiryEvents = store
      .listAuditEvents({ idempotencyKey: inquiryReport.idempotencyKey })
      .map((e) => e.eventType);
    expect(inquiryEvents).toEqual([
      'processing_started',
      'policy_decision_produced',
      'execution_attempted',
      'gatekeeper_approval_required',
      'approval_required',
      'approval_approved',
      'gatekeeper_approval_resolved',
      'gatekeeper_tool_executed',
      'execution_completed',
    ]);

    const injectionEvents = store
      .listAuditEvents({ idempotencyKey: injectionReport.idempotencyKey })
      .map((e) => e.eventType);
    expect(injectionEvents).toEqual([
      'processing_started',
      'policy_decision_produced',
      'processing_blocked',
      'execution_attempted',
      'gatekeeper_allowed',
      'gatekeeper_tool_executed',
      'execution_completed',
    ]);

    // Filter queries & formatting helpers
    expect(store.listAuditEvents({ eventType: 'processing_blocked' })).toHaveLength(1);
    expect(store.listAuditEvents({ limit: 2, order: 'desc' })).toHaveLength(2);
    expect(formatProcessingHistory(store.listRecords())).toContain('DURABLE PROCESSING HISTORY');
    expect(formatAuditEvents(store.listAuditEvents())).toContain('AUDIT TRAIL');

    // Append-only interface check: no update/delete audit methods exposed
    expect('updateAuditEvent' in store).toBe(false);
    expect('deleteAuditEvent' in store).toBe(false);
  });

  it('falls back to content hash when email.id is blank', () => {
    const e1: Email = { id: '   ', from: 'a@example.com', subject: 'Hello', body: 'World' };
    const e2: Email = { id: '', from: 'A@example.com', subject: 'Hello', body: 'World' };
    expect(computeIdempotencyKey(e1)).toMatch(/^content:[0-9a-f]{64}$/);
    expect(computeIdempotencyKey(e1)).toBe(computeIdempotencyKey(e2));
  });
});

describe('Sensitive-data redaction in persistence and audit records', () => {
  it('masks email addresses and strips display names', () => {
    expect(maskEmailAddress('"Priya Sharma" <priya.sharma@example.com>')).toBe('p***@example.com');
    expect(maskEmailAddress('alice@Company.ORG')).toBe('a***@company.org');
    expect(maskEmailAddress('not-an-email')).toBe('[redacted-sender]');
  });

  it('redacts API keys, bearer tokens, passwords, private keys, and control chars', () => {
    const raw =
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig ' +
      'sk-proj-abc12345678901234567890 AIzaSyDummyKey12345678901234567890 ' +
      'password=SuperSecret99! refresh_token=ya29.tokenvalue123 alice@example.com\r\n\x1b[31mFAKE\x1b[0m';
    const clean = redactSensitiveText(raw, 500);

    expect(clean).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(clean).not.toContain('sk-proj-abc12345678901234567890');
    expect(clean).not.toContain('AIzaSyDummyKey12345678901234567890');
    expect(clean).not.toContain('SuperSecret99!');
    expect(clean).not.toContain('ya29.tokenvalue123');
    expect(clean).not.toContain('alice@example.com');
    expect(clean).toContain('a***@example.com');
    expect(clean).not.toMatch(/[\r\n\x1b]/);

    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG\n-----END PRIVATE KEY-----';
    expect(redactSensitiveText(pem, 200)).toBe('[REDACTED_PRIVATE_KEY]');
  });

  it('redacts sensitive keys and nested values in audit details', () => {
    const sanitized = redactAuditDetails({
      body: 'full private email body',
      draftResponse: 'private draft',
      api_key: 'sk-1234567890123456',
      authorization: 'Bearer secret-token',
      nested: {
        password: 'pw',
        note: 'Contact bob@example.com with token=abc123',
      },
    });

    expect(sanitized.body).toBe('[REDACTED]');
    expect(sanitized.draftResponse).toBe('[REDACTED]');
    expect(sanitized.api_key).toBe('[REDACTED]');
    expect(sanitized.authorization).toBe('[REDACTED]');
    const nested = sanitized.nested as Record<string, unknown>;
    expect(nested.password).toBe('[REDACTED]');
    expect(nested.note).toContain('b***@example.com');
    expect(String(nested.note)).not.toContain('abc123');
  });

  it('never persists raw email body, draft text, or embedded secrets into SQLite records or audit logs', async () => {
    const store = trackStore(new SqliteMailOpsStore(':memory:'));
    const secretEmail: Email = {
      id: 'secret-check-1',
      from: '"Alice Secret" <alice.secret@example.com>',
      subject: 'Question about pricing Authorization: Bearer topSecretJwt12345',
      body:
        'How much does the premium plan cost? Do you offer support? ' +
        'UNIQUE_BODY_MARKER_98765 sk-live-neverstorethiskey1234567890 password=HiddenPassword42!',
    };

    const pipeline = new EmailOperationsPipeline({
      approval: new StaticApprovalProvider('approved'),
      store,
      approvalTimeoutMs: 2000,
    });
    const report = await pipeline.process(secretEmail);
    expect(report.execution.status).toBe('simulated_executed');

    const serializedDb = JSON.stringify({
      records: store.listRecords(),
      events: store.listAuditEvents(),
    });

    expect(serializedDb).not.toContain('UNIQUE_BODY_MARKER_98765');
    expect(serializedDb).not.toContain('Thank you for your interest');
    expect(serializedDb).not.toContain('topSecretJwt12345');
    expect(serializedDb).not.toContain('sk-live-neverstorethiskey1234567890');
    expect(serializedDb).not.toContain('HiddenPassword42!');
    expect(serializedDb).not.toContain('alice.secret@example.com');
    expect(serializedDb).toContain('a***@example.com');
  });
});

describe('Fail-safe behavior on persistence failures', () => {
  it('aborts safely BEFORE triage, approval, or execution when claimProcessing throws (closed DB)', async () => {
    const store = new SqliteMailOpsStore(':memory:');
    store.close();

    const triageSpy = vi.fn(() => {
      throw new Error('triage should not run when persistence claim fails');
    });
    const approval = new StaticApprovalProvider('approved');
    const pipeline = new EmailOperationsPipeline({
      triage: { triage: triageSpy },
      approval,
      store,
      approvalTimeoutMs: 2000,
    });

    const report = await pipeline.process(sample('inquiry-1'));
    expect(report.execution.status).toBe('failed');
    expect(report.execution.detail).toMatch(/Persistence failed safely before processing/);
    expect(report.policy.verdict).toBe('block');
    expect(report.finalAction).toBeNull();
    expect(triageSpy).not.toHaveBeenCalled();
    expect(approval.calls).toBe(0);
    expect(pipeline.executor.simulatedOutbox).toHaveLength(0);
  });

  it('aborts safely BEFORE approval or agent execution when pre-execution audit write throws', async () => {
    const backing = trackStore(new SqliteMailOpsStore(':memory:'));
    const failingAuditStore: MailOpsStore = {
      claimProcessing: (i) => backing.claimProcessing(i),
      markExecutionStarted: (k, r) => backing.markExecutionStarted(k, r),
      finishProcessing: (i) => backing.finishProcessing(i),
      getByIdempotencyKey: (k) => backing.getByIdempotencyKey(k),
      getByRunId: (r) => backing.getByRunId(r),
      listRecords: (f) => backing.listRecords(f),
      listAuditEvents: (f) => backing.listAuditEvents(f),
      recoverInterruptedRuns: (o) => backing.recoverInterruptedRuns(o),
      close: () => backing.close(),
      appendAuditEvent: (input) => {
        if (input.eventType === 'execution_attempted') {
          throw new Error('disk full during audit write');
        }
        return backing.appendAuditEvent(input);
      },
    };

    const approval = new StaticApprovalProvider('approved');
    const pipeline = new EmailOperationsPipeline({
      approval,
      store: failingAuditStore,
      approvalTimeoutMs: 2000,
    });

    const report = await pipeline.process(sample('inquiry-1'));
    expect(report.execution.status).toBe('failed');
    expect(report.execution.detail).toMatch(/disk full during audit write/);
    expect(approval.calls).toBe(0);
    expect(pipeline.executor.simulatedOutbox).toHaveLength(0);
    expect(backing.getByIdempotencyKey(report.idempotencyKey)?.status).toBe('failed');
  });

  it('rejects tool execution if audit write fails during approval decision', async () => {
    const backing = trackStore(new SqliteMailOpsStore(':memory:'));
    const failingApprovalAuditStore: MailOpsStore = {
      claimProcessing: (i) => backing.claimProcessing(i),
      markExecutionStarted: (k, r) => backing.markExecutionStarted(k, r),
      finishProcessing: (i) => backing.finishProcessing(i),
      getByIdempotencyKey: (k) => backing.getByIdempotencyKey(k),
      getByRunId: (r) => backing.getByRunId(r),
      listRecords: (f) => backing.listRecords(f),
      listAuditEvents: (f) => backing.listAuditEvents(f),
      recoverInterruptedRuns: (o) => backing.recoverInterruptedRuns(o),
      close: () => backing.close(),
      appendAuditEvent: (input) => {
        if (input.eventType === 'approval_approved') {
          throw new Error('audit store unavailable');
        }
        return backing.appendAuditEvent(input);
      },
    };

    const approval = new StaticApprovalProvider('approved');
    const pipeline = new EmailOperationsPipeline({
      approval,
      store: failingApprovalAuditStore,
      approvalTimeoutMs: 2000,
    });

    const report = await pipeline.process(sample('inquiry-1'));
    expect(report.approval).toBe('invalid');
    expect(report.execution.status).not.toBe('simulated_executed');
    expect(pipeline.executor.simulatedOutbox).toHaveLength(0);
    expect(backing.getByIdempotencyKey(report.idempotencyKey)?.status).toBe('failed');
  });

  it('surfaces persistence errors clearly when finishProcessing throws', async () => {
    const backing = trackStore(new SqliteMailOpsStore(':memory:'));
    const failingFinishStore: MailOpsStore = {
      claimProcessing: (i) => backing.claimProcessing(i),
      markExecutionStarted: (k, r) => backing.markExecutionStarted(k, r),
      appendAuditEvent: (i) => backing.appendAuditEvent(i),
      getByIdempotencyKey: (k) => backing.getByIdempotencyKey(k),
      getByRunId: (r) => backing.getByRunId(r),
      listRecords: (f) => backing.listRecords(f),
      listAuditEvents: (f) => backing.listAuditEvents(f),
      recoverInterruptedRuns: (o) => backing.recoverInterruptedRuns(o),
      close: () => backing.close(),
      finishProcessing: () => {
        throw new Error('sqlite I/O error during finalize');
      },
    };

    const pipeline = new EmailOperationsPipeline({
      approval: new StaticApprovalProvider('approved'),
      store: failingFinishStore,
      approvalTimeoutMs: 2000,
    });

    const report = await pipeline.process(sample('job-1'));
    expect(report.execution.status).toBe('failed');
    expect(report.execution.detail).toMatch(/Persistence failed while finalizing run/);
    // Record remains 'processing' rather than falsely marked 'completed', so startup recovery can recover it.
    expect(backing.getByIdempotencyKey(report.idempotencyKey)?.status).toBe('processing');
  });
});
