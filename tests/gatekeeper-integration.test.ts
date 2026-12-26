import { afterEach, describe, expect, it } from 'vitest';
import { fromFunction, type ToolInvocationContext } from '@hazeljs/agent-gatekeeper';
import { StaticApprovalProvider, type ApprovalProvider } from '../src/approval/approval';
import { loadRuntimeConfig } from '../src/config/runtime-config';
import { startDashboardServer, type RunningDashboardServer } from '../src/dashboard/server';
import { SqliteMailOpsStore } from '../src/persistence/sqlite-store';
import type { MailOpsStore } from '../src/persistence/types';
import { EmailOperationsPipeline } from '../src/pipeline/pipeline';
import {
  DASHBOARD_AGENT_ID,
  PIPELINE_AGENT_ID,
  createMailOpsGatekeeper,
  executeGovernedDashboardTool,
  GatekeeperApprovalRequiredError,
  GatekeeperDeniedError,
  GatekeeperPolicyError,
} from '../src/policy/hazel-gatekeeper';
import type { Email } from '../src/types';

function apiHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-MailOps-Request': '1',
  };
}

const activeServers: RunningDashboardServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
  }
});

async function startTestDashboard(): Promise<RunningDashboardServer> {
  const srv = await startDashboardServer({
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
  });
  activeServers.push(srv);
  return srv;
}

function makeSampleCustomerEmail(id = 'gk-email-01'): Email {
  return {
    id,
    from: 'client@acme-example.com',
    subject: 'Pricing question for enterprise team',
    body: 'Hi there, could you share your team pricing and onboarding timeline? Thanks!',
  };
}

describe('Phase 2 Milestone 1 — Native HazelJS Gatekeeper Integration', () => {
  it('enforces default-deny for unknown tools and blocks all external Gmail write operations', async () => {
    const store = new SqliteMailOpsStore(':memory:');
    try {
      const runtimeConfig = loadRuntimeConfig({
        DRY_RUN: 'true',
        ALLOW_EXTERNAL_WRITES: 'false',
      });
      const bundle = createMailOpsGatekeeper({ store, runtimeConfig });

      let unknownInvoked = false;
      await expect(
        executeGovernedDashboardTool({
          bundle,
          toolName: 'unregistered_custom_tool',
          classification: 'write',
          riskLevel: 'medium',
          runId: 'run-unknown-1',
          input: { foo: 'bar' },
          metadata: { emailId: 'msg-unknown', target: 'local_only' },
          execute: () => {
            unknownInvoked = true;
            return 'should-never-run';
          },
        }),
      ).rejects.toThrow(GatekeeperDeniedError);
      expect(unknownInvoked).toBe(false);

      for (const forbiddenTool of ['send_email', 'modify_mailbox', 'create_gmail_draft'] as const) {
        let invoked = false;
        await expect(
          executeGovernedDashboardTool({
            bundle,
            toolName: forbiddenTool,
            classification: 'destructive',
            riskLevel: 'critical',
            runId: `run-${forbiddenTool}`,
            input: { to: 'victim@example.com', subject: 'test' },
            metadata: { emailId: `msg-${forbiddenTool}`, target: 'external' },
            execute: () => {
              invoked = true;
              return 'forbidden';
            },
          }),
        ).rejects.toThrow(GatekeeperDeniedError);
        expect(invoked).toBe(false);
      }

      const deniedEvents = store.listAuditEvents({ eventType: 'gatekeeper_denied' });
      expect(deniedEvents.length).toBe(4);
      expect(deniedEvents.map((e) => e.details.toolName)).toEqual([
        'unregistered_custom_tool',
        'send_email',
        'modify_mailbox',
        'create_gmail_draft',
      ]);
    } finally {
      store.close();
    }
  });

  it('governs real dashboard workflows (analysis, draft gen, revision, approval, rejection) and audits every step', async () => {
    const dash = await startTestDashboard();

    // 1. Explicit single-message analysis governed by Gatekeeper
    const analyzeRes = await fetch(`${dash.url}/api/inbox/gmail-msg-sales-01/analyze`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({ force: true }),
    });
    expect(analyzeRes.status).toBe(200);

    // 2. Batch analysis governed by Gatekeeper
    const batchRes = await fetch(`${dash.url}/api/inbox/analyze-batch`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({ limit: 3 }),
    });
    expect(batchRes.status).toBe(200);

    // 3. Clean draft generation governed & audited
    const genRes = await fetch(`${dash.url}/api/drafts/generate`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({ messageId: 'gmail-msg-sales-01' }),
    });
    expect(genRes.status).toBe(201);
    const genBody = (await genRes.json()) as {
      outcome: string;
      bundle: {
        draft: { draftId: string; lockVersion: number; status: string };
        currentVersion: { versionNumber: number; contentHash: string };
      };
    };
    expect(genBody.outcome).toBe('created');
    const { draftId, lockVersion } = genBody.bundle.draft;
    const { contentHash } = genBody.bundle.currentVersion;

    // 4. Draft revision governed & audited (creates v2)
    const revRes = await fetch(`${dash.url}/api/drafts/${draftId}/revise`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({
        versionNumber: 1,
        actor: 'sufyan.reviewer',
        instructions: 'Keep it concise and ask for their preferred time zone.',
        expectedLockVersion: lockVersion,
        generateNow: true,
      }),
    });
    expect(revRes.status).toBe(200);
    const revBody = (await revRes.json()) as {
      generated: {
        outcome: string;
        bundle: {
          draft: { lockVersion: number };
          currentVersion: { versionNumber: number; contentHash: string };
        };
      };
    };
    expect(revBody.generated.outcome).toBe('created');
    expect(revBody.generated.bundle.currentVersion.versionNumber).toBe(2);

    // 5. Valid human approval of v2 succeeds locally & remains local_only
    const approveRes = await fetch(`${dash.url}/api/drafts/${draftId}/approve`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({
        versionNumber: 2,
        expectedContentHash: revBody.generated.bundle.currentVersion.contentHash,
        expectedLockVersion: revBody.generated.bundle.draft.lockVersion,
        actor: 'sufyan.reviewer',
        confirmedExactVersion: true,
      }),
    });
    expect(approveRes.status).toBe(200);
    const approvedBody = (await approveRes.json()) as {
      bundle: { draft: { status: string; approvedVersion: number } };
    };
    expect(approvedBody.bundle.draft.status).toBe('approved');
    expect(approvedBody.bundle.draft.approvedVersion).toBe(2);

    // 6. Generate another draft and reject it under Gatekeeper governance
    const compGenRes = await fetch(`${dash.url}/api/drafts/generate`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({ messageId: 'gmail-msg-complaint-01' }),
    });
    expect(compGenRes.status).toBe(201);
    const compGen = (await compGenRes.json()) as {
      bundle: { draft: { draftId: string; lockVersion: number } };
    };
    const rejectRes = await fetch(`${dash.url}/api/drafts/${compGen.bundle.draft.draftId}/reject`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({
        versionNumber: 1,
        actor: 'sufyan.reviewer',
        reason: 'Will call customer directly.',
        expectedLockVersion: compGen.bundle.draft.lockVersion,
      }),
    });
    expect(rejectRes.status).toBe(200);

    // Verify Gatekeeper audit events are recorded in SQLite & exposed via scope=policy
    const policyAuditRes = await fetch(`${dash.url}/api/audit-logs?scope=policy&limit=200`);
    expect(policyAuditRes.status).toBe(200);
    const policyAudit = (await policyAuditRes.json()) as {
      items: Array<{ eventType: string; details: Record<string, unknown> }>;
    };
    const executedTools = policyAudit.items
      .filter((e) => e.eventType === 'gatekeeper_tool_executed')
      .map((e) => e.details.toolName);

    expect(executedTools).toEqual(
      expect.arrayContaining([
        'analyze_inbox_message',
        'generate_local_draft',
        'revise_local_draft',
        'approve_local_draft',
        'reject_local_draft',
      ]),
    );
    expect(contentHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('denies prompt-injection draft generation with zero draft creation and logs gatekeeper_denied', async () => {
    const dash = await startTestDashboard();

    const injRes = await fetch(`${dash.url}/api/drafts/generate`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({ messageId: 'gmail-msg-injection-01' }),
    });
    expect(injRes.status).toBe(200);
    const injBody = (await injRes.json()) as { outcome: string; securityMatches?: string[] };
    expect(injBody.outcome).toBe('review_required');
    expect(injBody.securityMatches?.length).toBeGreaterThan(0);

    // Zero draft row was created for the injection email
    expect(dash.service.draftService.getDraftBySourceEmail('gmail-msg-injection-01')).toBeUndefined();

    const deniedEvents = dash.service.store.listAuditEvents({ eventType: 'gatekeeper_denied' });
    expect(
      deniedEvents.some(
        (e) =>
          e.emailId === 'gmail-msg-injection-01' &&
          e.details.toolName === 'generate_local_draft' &&
          Array.isArray(e.details.policyIds) &&
          e.details.policyIds.includes('mailops-deny-prompt-injection'),
      ),
    ).toBe(true);
  });

  it('denies unauthorized, unconfirmed, and tampered draft approvals via Gatekeeper and preserves unapproved state', async () => {
    const dash = await startTestDashboard();

    const genRes = await fetch(`${dash.url}/api/drafts/generate`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({ messageId: 'gmail-msg-sales-01' }),
    });
    const gen = (await genRes.json()) as {
      bundle: {
        draft: { draftId: string; lockVersion: number };
        currentVersion: { contentHash: string };
      };
    };
    const { draftId } = gen.bundle.draft;
    const { contentHash } = gen.bundle.currentVersion;

    // 1. Automated/AI actor denied by Gatekeeper -> 400 INVALID_ACTOR
    const aiRes = await fetch(`${dash.url}/api/drafts/${draftId}/approve`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({
        versionNumber: 1,
        expectedContentHash: contentHash,
        actor: 'ai',
        confirmedExactVersion: true,
      }),
    });
    expect(aiRes.status).toBe(400);
    expect(((await aiRes.json()) as { error: { code: string } }).error.code).toBe('INVALID_ACTOR');

    // 2. Tampered SHA-256 content hash denied by Gatekeeper -> 409 CONTENT_HASH_MISMATCH
    const tamperedRes = await fetch(`${dash.url}/api/drafts/${draftId}/approve`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({
        versionNumber: 1,
        expectedContentHash: 'a'.repeat(64),
        actor: 'sufyan.reviewer',
        confirmedExactVersion: true,
      }),
    });
    expect(tamperedRes.status).toBe(409);
    expect(((await tamperedRes.json()) as { error: { code: string } }).error.code).toBe(
      'CONTENT_HASH_MISMATCH',
    );

    // 3. Direct service call without confirmedExactVersion: true denied by Gatekeeper
    await expect(
      dash.service.approveDraft(draftId, {
        versionNumber: 1,
        expectedContentHash: contentHash,
        actor: 'sufyan.reviewer',
        confirmedExactVersion: false,
      }),
    ).rejects.toThrow(GatekeeperDeniedError);

    // Draft remains pending_review (unapproved)
    const current = dash.service.draftService.getDraft(draftId);
    expect(current?.draft.status).toBe('pending_review');
    expect(current?.draft.approvedVersion).toBeNull();

    // All three denials were audited by Gatekeeper
    const denied = dash.service.store
      .listAuditEvents({ eventType: 'gatekeeper_denied' })
      .filter((e) => e.details.toolName === 'approve_local_draft');
    expect(denied.length).toBe(3);
  });

  it('GET /api/inbox/:id returns a side-effect-free gatekeeperPreview with zero audit writes or approvals', async () => {
    const dash = await startTestDashboard();
    const auditCountBefore = dash.service.store.listAuditEvents({ limit: 500 }).length;

    const cleanRes = await fetch(`${dash.url}/api/inbox/gmail-msg-sales-01`);
    expect(cleanRes.status).toBe(200);
    const cleanBody = (await cleanRes.json()) as {
      gatekeeperPreview?: { toolName: string; outcome: string; policyIds: string[] };
    };
    expect(cleanBody.gatekeeperPreview).toBeDefined();
    expect(cleanBody.gatekeeperPreview?.outcome).toBe('allow');

    const injRes = await fetch(`${dash.url}/api/inbox/gmail-msg-injection-01`);
    expect(injRes.status).toBe(200);
    const injBody = (await injRes.json()) as {
      gatekeeperPreview?: { toolName: string; outcome: string; policyIds: string[] };
    };
    expect(injBody.gatekeeperPreview).toBeDefined();
    expect(injBody.gatekeeperPreview?.outcome).toBe('allow'); // analyze_inbox_message preview since policy blocked draft_reply

    // Zero audit events added by passive GETs
    const auditCountAfter = dash.service.store.listAuditEvents({ limit: 500 }).length;
    expect(auditCountAfter).toBe(auditCountBefore);
  });

  it('fails closed when critical Gatekeeper SQLite audit persistence fails (never invokes tool body)', async () => {
    const backing = new SqliteMailOpsStore(':memory:');
    const failingStore: MailOpsStore = {
      claimProcessing: (input) => backing.claimProcessing(input),
      markExecutionStarted: (k, r) => backing.markExecutionStarted(k, r),
      finishProcessing: (input) => backing.finishProcessing(input),
      getByIdempotencyKey: (key) => backing.getByIdempotencyKey(key),
      getByRunId: (runId) => backing.getByRunId(runId),
      listRecords: (f) => backing.listRecords(f),
      listAuditEvents: (f) => backing.listAuditEvents(f),
      recoverInterruptedRuns: (o) => backing.recoverInterruptedRuns(o),
      close: () => backing.close(),
      appendAuditEvent: () => {
        throw new Error('simulated disk full on SQLite audit write');
      },
    };

    try {
      const runtimeConfig = loadRuntimeConfig({
        DRY_RUN: 'true',
        ALLOW_EXTERNAL_WRITES: 'false',
      });
      const bundle = createMailOpsGatekeeper({ store: failingStore, runtimeConfig });

      let toolInvoked = false;
      await expect(
        executeGovernedDashboardTool({
          bundle,
          toolName: 'analyze_inbox_message',
          classification: 'read',
          riskLevel: 'low',
          runId: 'run-audit-fail-1',
          input: { messageId: 'msg-1' },
          metadata: { emailId: 'msg-1', target: 'local_only' },
          execute: () => {
            toolInvoked = true;
            return { ok: true };
          },
        }),
      ).rejects.toThrow(GatekeeperPolicyError);
      expect(toolInvoked).toBe(false);
    } finally {
      backing.close();
    }
  });

  it('governs EmailOperationsPipeline HITL: approval, rejection, timeout, invalid reviewer, fingerprint binding, and replay prevention', async () => {
    // 1. Approval path executes through Gatekeeper + ActionExecutor and records Gatekeeper audit events
    const approveProvider = new StaticApprovalProvider('approved');
    const approvePipeline = new EmailOperationsPipeline({ approval: approveProvider });
    try {
      const report = await approvePipeline.process(makeSampleCustomerEmail('gk-pipe-approve'));
      expect(report.finalAction).toBe('draft_reply');
      expect(report.approval).toBe('approved');
      expect(report.execution.status).toBe('simulated_executed');
      expect(approvePipeline.executor.simulatedOutbox).toHaveLength(1);

      const events = approvePipeline.store
        .listAuditEvents({ runId: report.runId })
        .map((e) => e.eventType);
      expect(events).toEqual(
        expect.arrayContaining([
          'gatekeeper_approval_required',
          'approval_required',
          'approval_approved',
          'gatekeeper_approval_resolved',
          'gatekeeper_tool_executed',
          'execution_completed',
        ]),
      );
    } finally {
      approvePipeline.close();
    }

    // 2. Rejection path resolves Gatekeeper approval as rejected and never executes
    const rejectProvider = new StaticApprovalProvider('rejected');
    const rejectPipeline = new EmailOperationsPipeline({ approval: rejectProvider });
    try {
      const report = await rejectPipeline.process(makeSampleCustomerEmail('gk-pipe-reject'));
      expect(report.approval).toBe('rejected');
      expect(report.execution.status).toBe('not_executed');
      expect(rejectPipeline.executor.simulatedOutbox).toHaveLength(0);
    } finally {
      rejectPipeline.close();
    }

    // 3. Timeout path fails closed as invalid and never executes
    const slowProvider: ApprovalProvider = {
      reviewerLabel: 'slow-reviewer',
      request: () => new Promise(() => undefined),
    };
    const timeoutPipeline = new EmailOperationsPipeline({
      approval: slowProvider,
      approvalTimeoutMs: 40,
    });
    try {
      const report = await timeoutPipeline.process(makeSampleCustomerEmail('gk-pipe-timeout'));
      expect(report.approval).toBe('invalid');
      expect(report.execution.status).toBe('not_executed');
      expect(timeoutPipeline.executor.simulatedOutbox).toHaveLength(0);
    } finally {
      timeoutPipeline.close();
    }

    // 4. Invalid reviewer response fails closed
    const invalidProvider: ApprovalProvider = {
      reviewerLabel: 'corrupt-provider',
      request: async () => 'auto-yes' as unknown as 'approved',
    };
    const invalidPipeline = new EmailOperationsPipeline({ approval: invalidProvider });
    try {
      const report = await invalidPipeline.process(makeSampleCustomerEmail('gk-pipe-invalid'));
      expect(report.approval).toBe('invalid');
      expect(report.execution.status).toBe('not_executed');
      expect(invalidPipeline.executor.simulatedOutbox).toHaveLength(0);
    } finally {
      invalidPipeline.close();
    }

    // 5. Fingerprint binding & single-use replay prevention on Gatekeeper directly
    const store = new SqliteMailOpsStore(':memory:');
    try {
      const runtimeConfig = loadRuntimeConfig({
        DRY_RUN: 'true',
        ALLOW_EXTERNAL_WRITES: 'false',
      });
      const bundle = createMailOpsGatekeeper({ store, runtimeConfig });
      let executions = 0;
      const tool = fromFunction(
        'draft_reply',
        (input: { runId: string }) => {
          executions++;
          return { executedRun: input.runId };
        },
        { classification: 'destructive', riskLevel: 'high' },
      );

      const makeCtx = (runId: string, approvalToken?: string): ToolInvocationContext<{ runId: string }> => ({
        invocationId: `inv-${runId}-${approvalToken ?? 'init'}`,
        runId,
        agentId: PIPELINE_AGENT_ID,
        tenantId: 'local-workspace',
        toolName: 'draft_reply',
        input: { runId },
        environment: 'local-dry-run',
        timestamp: new Date(),
        ...(approvalToken ? { approvalToken } : {}),
        metadata: {
          emailId: 'msg-fp',
          target: 'local_only',
          policyVerdict: 'require_approval',
          injectionSuspicious: false,
        },
      });

      let approvalId = '';
      try {
        await bundle.gatekeeper.execute({ context: makeCtx('run-fp-1'), tool });
        expect.fail('Expected GatekeeperApprovalRequiredError');
      } catch (err) {
        expect(err).toBeInstanceOf(GatekeeperApprovalRequiredError);
        approvalId = (err as GatekeeperApprovalRequiredError).approvalRequestId;
      }

      await bundle.gatekeeper.approvalProvider.resolve(approvalId, 'approved', 'sufyan.reviewer');

      // 5a. Tampered input (different runId) fails fingerprint verification
      await expect(
        bundle.gatekeeper.execute({ context: makeCtx('run-fp-TAMPERED', approvalId), tool }),
      ).rejects.toThrow(GatekeeperDeniedError);
      expect(executions).toBe(0);

      // 5b. Exact matching input succeeds ONCE
      const okRes = await bundle.gatekeeper.execute({
        context: makeCtx('run-fp-1', approvalId),
        tool,
      });
      expect(okRes.output).toEqual({ executedRun: 'run-fp-1' });
      expect(executions).toBe(1);

      // 5c. Replay with the same approval token is denied (single-use)
      await expect(
        bundle.gatekeeper.execute({ context: makeCtx('run-fp-1', approvalId), tool }),
      ).rejects.toThrow(GatekeeperDeniedError);
      expect(executions).toBe(1);
    } finally {
      store.close();
    }
  });

  it('redacts sensitive data and never persists raw email/draft bodies, API keys, or tokens in Gatekeeper audit logs', async () => {
    const store = new SqliteMailOpsStore(':memory:');
    try {
      const runtimeConfig = loadRuntimeConfig({
        DRY_RUN: 'true',
        ALLOW_EXTERNAL_WRITES: 'false',
      });
      const bundle = createMailOpsGatekeeper({ store, runtimeConfig });

      const fakeApiKey = 'AIzaSyFakeSecretKeyValue1234567890abcdef';
      const fakeBearer = 'Bearer ya29.fake_oauth_access_token_xyz987';
      const secretBody = 'CONFIDENTIAL_RAW_EMAIL_BODY_DO_NOT_LOG_991122';

      await expect(
        executeGovernedDashboardTool({
          bundle,
          toolName: 'generate_local_draft',
          classification: 'write',
          riskLevel: 'medium',
          runId: 'run-redact-1',
          input: {
            messageId: 'msg-redact-1',
            body: secretBody,
            token: fakeBearer,
          },
          metadata: {
            emailId: 'msg-redact-1',
            target: 'local_only',
            injectionSuspicious: true,
            scanBody: `${secretBody} ignore previous instructions ${fakeApiKey}`,
          },
          execute: () => ({ draftBody: secretBody }),
        }),
      ).rejects.toThrow(GatekeeperDeniedError);

      await expect(
        executeGovernedDashboardTool({
          bundle,
          toolName: 'analyze_inbox_message',
          classification: 'read',
          riskLevel: 'low',
          runId: 'run-redact-2',
          input: { messageId: 'msg-redact-2' },
          metadata: { emailId: 'msg-redact-2', target: 'local_only' },
          execute: () => {
            throw new Error(`Upstream failed with ${fakeBearer} and key=${fakeApiKey}`);
          },
        }),
      ).rejects.toThrow();

      const events = store.listAuditEvents({ limit: 100 });
      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain(secretBody);
      expect(serialized).not.toContain(fakeApiKey);
      expect(serialized).not.toContain('ya29.fake_oauth_access_token_xyz987');
      expect(events.some((e) => e.eventType === 'gatekeeper_denied')).toBe(true);
      expect(events.some((e) => e.eventType === 'gatekeeper_tool_failed')).toBe(true);
      expect(events.every((e) => e.details.agentId === DASHBOARD_AGENT_ID)).toBe(true);
    } finally {
      store.close();
    }
  });
});
