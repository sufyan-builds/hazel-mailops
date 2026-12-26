/**
 * Native HazelJS Gatekeeper (`@hazeljs/agent-gatekeeper`) governance layer for Hazel MailOps.
 *
 * Security & architecture invariants:
 *  - Always runs in `mode: 'enforce'` with `defaultDecision: 'deny'` and `audit: { critical: true }`.
 *  - Every Gatekeeper decision and tool outcome is persisted to SQLite (`audit_events`) via
 *    `SqliteGatekeeperAuditSink` with strict secret/body redaction; audit write failure fails closed.
 *  - Preserves ALL existing MailOps controls as independent defense-in-depth:
 *      * `RuntimeSafetyConfig` (`DRY_RUN=true`, `ALLOW_EXTERNAL_WRITES=false`, `allowEmailSending: false`)
 *      * `scanForInjection()` and `evaluateAction()`
 *      * `EmailDraftingService` actor validation, SHA-256 hash & optimistic-lock binding, SQLite triggers
 *      * `ActionExecutor` single-use authorization ledger
 *  - Provides:
 *      1. `createMailOpsGatekeeper()` — shared default-deny `AgentGatekeeper` instance
 *      2. `executeGovernedDashboardTool()` — native `fromFunction` + `gatekeeper.execute()` helper for
 *         real state-changing `DashboardService` workflows
 *      3. `simulateDashboardPolicy()` — side-effect-free `gatekeeper.simulate()` preview for read-only GETs
 *      4. `createPipelineGatekeeperAuthorizationGate()` — `@hazeljs/agent` `ToolAuthorizationGate`
 *         adapter preserving synchronous HITL approval, fingerprint binding, and single-use consumption
 */
import { randomUUID } from 'node:crypto';
import type {
  ToolAuthorizationGate,
  ToolAuthorizationGateExecuteInput,
  ToolExecutionResult,
} from '@hazeljs/agent';
import {
  AgentGatekeeper,
  GatekeeperApprovalRequiredError,
  GatekeeperDeniedError,
  GatekeeperError,
  GatekeeperExecutionError,
  GatekeeperPolicyError,
  GatekeeperValidationError,
  InMemoryApprovalProvider,
  fromFunction,
  fromHazelTool,
  resolveLiveToolMethod,
  shortToolName,
  type AgentGatekeeperOptions,
  type AgentGatekeeperPolicy,
  type ApprovalProvider as GatekeeperApprovalProvider,
  type AuditSink,
  type GatekeeperAuditEvent,
  type GatekeeperDecision,
  type ToolClassification,
  type ToolInvocationContext,
  type ToolRiskLevel,
} from '@hazeljs/agent-gatekeeper';
import {
  evaluateExternalWriteGuard,
  type RuntimeSafetyConfig,
} from '../config/runtime-config';
import { isValidHumanActor } from '../drafts/validation';
import { redactSensitiveText } from '../persistence/redact';
import type { AuditEventType, MailOpsStore } from '../persistence/types';
import type { ActionType, PolicyVerdict } from '../types';
import { scanForInjection } from './injection';

export const DASHBOARD_AGENT_ID = 'hazel-mailops-dashboard';
export const PIPELINE_AGENT_ID = 'email-ops-agent';

export const DASHBOARD_GOVERNED_TOOLS = [
  'analyze_inbox_message',
  'generate_local_draft',
  'revise_local_draft',
  'edit_local_draft',
  'approve_local_draft',
  'reject_local_draft',
  'update_followup_status',
  'record_feedback',
] as const;

export type DashboardGovernedToolName = (typeof DASHBOARD_GOVERNED_TOOLS)[number];

const FORBIDDEN_EXTERNAL_TOOLS = new Set(['send_email', 'modify_mailbox', 'create_gmail_draft']);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export interface GatekeeperPreviewSummary {
  toolName: string;
  outcome: GatekeeperDecision['outcome'];
  policyIds: string[];
  reason: string;
  explanation: string[];
}

export interface GatekeeperAuditContextMetadata {
  emailId?: string;
  idempotencyKey?: string | null;
  attempt?: number;
  target?: 'local_only' | 'external';
  injectionSuspicious?: boolean;
  injectionMatches?: string[];
  policyVerdict?: PolicyVerdict;
  contentHashMatches?: boolean;
  actorValid?: boolean;
  confirmedExactVersion?: boolean;
  draftId?: string;
  versionNumber?: number;
  scanSubject?: string;
  scanBody?: string;
  scanFrom?: string;
}

function mapGatekeeperAuditEventType(type: GatekeeperAuditEvent['type']): AuditEventType | null {
  switch (type) {
    case 'gatekeeper.decision.allowed':
      return 'gatekeeper_allowed';
    case 'gatekeeper.decision.denied':
      return 'gatekeeper_denied';
    case 'gatekeeper.decision.approval_required':
      return 'gatekeeper_approval_required';
    case 'gatekeeper.approval.resolved':
      return 'gatekeeper_approval_resolved';
    case 'gatekeeper.tool.completed':
      return 'gatekeeper_tool_executed';
    case 'gatekeeper.tool.failed':
      return 'gatekeeper_tool_failed';
    case 'gatekeeper.decision.rewritten':
      return 'gatekeeper_allowed';
    // Skip noisy start events; decisions are always emitted before tool execution (fail-closed).
    case 'gatekeeper.evaluation.started':
    case 'gatekeeper.tool.started':
      return null;
    default:
      return null;
  }
}

/**
 * SQLite-backed `AuditSink` for `@hazeljs/agent-gatekeeper`.
 *
 * Security properties:
 *  - Writes sanitized, secret-redacted records into `audit_events`.
 *  - Never persists raw email bodies, draft text, API keys, or OAuth tokens.
 *  - Propagates persistence errors so `AgentGatekeeper` (`audit.critical = true`)
 *    fails closed and blocks tool execution whenever auditing fails.
 */
export class SqliteGatekeeperAuditSink implements AuditSink {
  private readonly invocationMeta = new Map<
    string,
    { emailId: string; idempotencyKey: string | null; attempt: number; isApprovalResume?: boolean }
  >();

  constructor(private readonly store: MailOpsStore) {}

  registerInvocation(
    invocationId: string,
    meta: { emailId?: string; idempotencyKey?: string | null; attempt?: number; isApprovalResume?: boolean },
  ): void {
    this.invocationMeta.set(invocationId, {
      emailId: (meta.emailId?.trim() || 'system').slice(0, 120),
      idempotencyKey: meta.idempotencyKey ?? null,
      attempt:
        typeof meta.attempt === 'number' && Number.isInteger(meta.attempt) && meta.attempt >= 1
          ? meta.attempt
          : 1,
      isApprovalResume: meta.isApprovalResume === true,
    });
  }

  releaseInvocation(invocationId: string): void {
    this.invocationMeta.delete(invocationId);
  }

  emit(event: GatekeeperAuditEvent): void {
    const mappedType = mapGatekeeperAuditEventType(event.type);
    if (!mappedType) return;

    const tracked = this.invocationMeta.get(event.invocationId);
    // Avoid emitting a duplicate approval_required event during token-bearing resume re-evaluation
    // (gatekeeper.approval.resolved immediately follows on the same invocation).
    if (tracked?.isApprovalResume && event.type === 'gatekeeper.decision.approval_required') {
      return;
    }
    const emailId = tracked?.emailId ?? `tool:${event.toolName}`;
    const attempt = tracked?.attempt ?? 1;

    // Respect `audit_events.idempotency_key` foreign key to `processing_records` safely:
    // link to the processing record if it exists, otherwise store null.
    let safeIdempotencyKey: string | null = null;
    if (tracked?.idempotencyKey) {
      const existing = this.store.getByIdempotencyKey(tracked.idempotencyKey);
      if (existing) {
        safeIdempotencyKey = tracked.idempotencyKey;
      }
    }

    const safeDetails: Record<string, unknown> = {
      gatekeeperEvent: event.type,
      invocationId: event.invocationId,
      agentId: event.agentId,
      toolName: event.toolName,
      environment: event.environment,
      ...(event.decision ? { decision: event.decision } : {}),
      ...(event.policyIds?.length ? { policyIds: event.policyIds } : {}),
      ...(event.classification ? { classification: event.classification } : {}),
      ...(event.denialCode ? { denialCode: event.denialCode } : {}),
      ...(event.reason ? { reason: redactSensitiveText(event.reason, 220) } : {}),
      ...(typeof event.durationMs === 'number' ? { durationMs: event.durationMs } : {}),
    };

    if (event.metadata && typeof event.metadata === 'object') {
      if (typeof event.metadata.approvalId === 'string') {
        safeDetails.approvalId = event.metadata.approvalId;
      }
      if (typeof event.metadata.status === 'string') {
        safeDetails.approvalStatus = event.metadata.status;
      }
    }

    this.store.appendAuditEvent({
      idempotencyKey: safeIdempotencyKey,
      runId: event.runId || event.invocationId,
      emailId,
      attempt,
      eventType: mappedType,
      outcome: event.decision ?? event.denialCode ?? event.type,
      details: safeDetails,
    });
  }
}

export interface MailOpsGatekeeperBundle {
  gatekeeper: AgentGatekeeper;
  auditSink: SqliteGatekeeperAuditSink;
  runtimeConfig: Pick<
    RuntimeSafetyConfig,
    'dryRun' | 'allowExternalWrites' | 'allowEmailSending' | 'gmailProvider'
  >;
}

export interface CreateMailOpsGatekeeperOptions {
  store: MailOpsStore;
  runtimeConfig: Pick<
    RuntimeSafetyConfig,
    'dryRun' | 'allowExternalWrites' | 'allowEmailSending' | 'gmailProvider'
  >;
  approvalProvider?: GatekeeperApprovalProvider;
  clock?: AgentGatekeeperOptions['clock'];
  approvalTtlMs?: number;
}

function readMeta(ctx: ToolInvocationContext<unknown>): GatekeeperAuditContextMetadata {
  const m = ctx.metadata;
  return m && typeof m === 'object' ? (m as GatekeeperAuditContextMetadata) : {};
}

function isSuspiciousFromContext(ctx: ToolInvocationContext<unknown>): boolean {
  const meta = readMeta(ctx);
  if (meta.injectionSuspicious === true) return true;
  if (
    typeof meta.scanSubject === 'string' ||
    typeof meta.scanBody === 'string' ||
    typeof meta.scanFrom === 'string'
  ) {
    const scan = scanForInjection(meta.scanSubject ?? '', meta.scanBody ?? '', meta.scanFrom ?? '');
    if (scan.suspicious) return true;
  }
  return false;
}

/**
 * Builds the declarative, fail-closed `AgentGatekeeperPolicy` ruleset for Hazel MailOps.
 *
 * Evaluation semantics verified against `@hazeljs/agent-gatekeeper@2.0.16`:
 *  - Precedence: `deny (4) > require_approval (3) > rewrite (2) > allow (1)`.
 *  - Any matching policy returning `deny` overrides every `require_approval` or `allow`.
 *  - Any unmatched/unknown tool falls through to `defaultDecision: 'deny'`.
 */
export function buildMailOpsGatekeeperPolicies(
  runtimeConfig: Pick<
    RuntimeSafetyConfig,
    'dryRun' | 'allowExternalWrites' | 'allowEmailSending' | 'gmailProvider'
  >,
): AgentGatekeeperPolicy[] {
  return [
    {
      id: 'mailops-deny-forbidden-external',
      version: '1.0.0',
      priority: 100,
      match: {
        tools: ['send_email', 'modify_mailbox', 'create_gmail_draft'],
      },
      rules: {
        denyWhen: ({ context }) => {
          if (context.toolName === 'send_email' || context.toolName === 'modify_mailbox') {
            return true;
          }
          if (context.toolName === 'create_gmail_draft') {
            return !evaluateExternalWriteGuard(runtimeConfig, 'create_gmail_draft', {
              liveWriteAdapterAvailable: false,
            }).allowed;
          }
          return true;
        },
      },
    },
    {
      id: 'mailops-deny-prompt-injection',
      version: '1.0.0',
      priority: 95,
      match: {
        tools: [
          'generate_local_draft',
          'revise_local_draft',
          'edit_local_draft',
          'approve_local_draft',
          'draft_reply',
          'categorize',
          'no_action',
        ],
      },
      rules: {
        denyWhen: ({ context }) => isSuspiciousFromContext(context),
      },
    },
    {
      id: 'mailops-deny-invalid-draft-approval',
      version: '1.0.0',
      priority: 90,
      match: {
        tools: ['approve_local_draft'],
      },
      rules: {
        denyWhen: ({ context, input }) => {
          const meta = readMeta(context);
          const payload = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
          if (runtimeConfig.allowEmailSending !== false) return true;
          if (meta.target !== 'local_only') return true;
          if (typeof payload.actor !== 'string' || !isValidHumanActor(payload.actor)) return true;
          if (payload.confirmedExactVersion !== true) return true;
          if (
            typeof payload.expectedContentHash !== 'string' ||
            !SHA256_HEX_RE.test(payload.expectedContentHash)
          ) {
            return true;
          }
          if (meta.contentHashMatches === false) return true;
          return false;
        },
      },
    },
    {
      id: 'mailops-allow-dashboard-read-analysis',
      version: '1.0.0',
      priority: 70,
      match: {
        agents: [DASHBOARD_AGENT_ID],
        tools: ['analyze_inbox_message'],
      },
      rules: {
        allowWhen: ({ context, input }) => {
          const meta = readMeta(context);
          const payload = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
          return (
            meta.target === 'local_only' &&
            typeof payload.messageId === 'string' &&
            payload.messageId.trim().length > 0
          );
        },
      },
    },
    {
      id: 'mailops-allow-dashboard-local-draft-ops',
      version: '1.0.0',
      priority: 65,
      match: {
        agents: [DASHBOARD_AGENT_ID],
        tools: ['generate_local_draft', 'revise_local_draft', 'edit_local_draft', 'reject_local_draft'],
      },
      rules: {
        allowWhen: ({ context, input }) => {
          const meta = readMeta(context);
          const payload = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
          if (meta.target !== 'local_only' || runtimeConfig.allowEmailSending !== false) {
            return false;
          }
          if (context.toolName === 'reject_local_draft' || context.toolName === 'edit_local_draft') {
            return typeof payload.actor === 'string' && isValidHumanActor(payload.actor);
          }
          return true;
        },
      },
    },
    {
      id: 'mailops-allow-dashboard-followup-ops',
      version: '1.0.0',
      priority: 63,
      match: {
        agents: [DASHBOARD_AGENT_ID],
        tools: ['update_followup_status'],
      },
      rules: {
        allowWhen: ({ context, input }) => {
          const meta = readMeta(context);
          const payload = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
          if (meta.target !== 'local_only' || runtimeConfig.allowEmailSending !== false) {
            return false;
          }
          const validStatus =
            payload.status === 'open' || payload.status === 'completed' || payload.status === 'dismissed';
          const validMsg = typeof payload.messageId === 'string' && payload.messageId.trim().length > 0;
          const validActor =
            payload.actor === undefined ||
            (typeof payload.actor === 'string' && isValidHumanActor(payload.actor));
          return validStatus && validMsg && validActor;
        },
      },
    },
    {
      id: 'mailops-allow-dashboard-feedback',
      version: '1.0.0',
      priority: 63,
      match: {
        agents: [DASHBOARD_AGENT_ID],
        tools: ['record_feedback'],
      },
      rules: {
        allowWhen: ({ context, input }) => {
          const meta = readMeta(context);
          const payload = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
          return (
            meta.target === 'local_only' &&
            runtimeConfig.allowEmailSending === false &&
            typeof payload.actor === 'string' &&
            isValidHumanActor(payload.actor) &&
            typeof payload.targetId === 'string' &&
            payload.targetId.length > 0
          );
        },
      },
    },
    {
      id: 'mailops-allow-dashboard-local-approval',
      version: '1.0.0',
      priority: 60,
      match: {
        agents: [DASHBOARD_AGENT_ID],
        tools: ['approve_local_draft'],
      },
      rules: {
        allowWhen: ({ context, input }) => {
          const meta = readMeta(context);
          const payload = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
          return (
            meta.target === 'local_only' &&
            runtimeConfig.allowEmailSending === false &&
            typeof payload.actor === 'string' &&
            isValidHumanActor(payload.actor) &&
            payload.confirmedExactVersion === true &&
            typeof payload.expectedContentHash === 'string' &&
            SHA256_HEX_RE.test(payload.expectedContentHash) &&
            meta.contentHashMatches !== false
          );
        },
      },
    },
    {
      id: 'mailops-allow-pipeline-safe-tools',
      version: '1.0.0',
      priority: 55,
      match: {
        agents: [PIPELINE_AGENT_ID],
        tools: ['flag_for_review', 'categorize', 'no_action'],
      },
      rules: {
        allowWhen: ({ context, input }) => {
          const meta = readMeta(context);
          const payload = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
          if (typeof payload.runId !== 'string' || !payload.runId.trim()) return false;
          if (context.toolName === 'flag_for_review') return true;
          return meta.policyVerdict === 'allow' && !isSuspiciousFromContext(context);
        },
      },
    },
    {
      id: 'mailops-require-approval-pipeline-reply',
      version: '1.0.0',
      priority: 50,
      match: {
        agents: [PIPELINE_AGENT_ID],
        tools: ['draft_reply'],
      },
      rules: {
        requireApprovalWhen: ({ context, input }) => {
          const meta = readMeta(context);
          const payload = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
          return (
            typeof payload.runId === 'string' &&
            payload.runId.trim().length > 0 &&
            meta.policyVerdict === 'require_approval' &&
            !isSuspiciousFromContext(context)
          );
        },
      },
    },
  ];
}

export function createMailOpsGatekeeper(opts: CreateMailOpsGatekeeperOptions): MailOpsGatekeeperBundle {
  const auditSink = new SqliteGatekeeperAuditSink(opts.store);
  const clock: NonNullable<AgentGatekeeperOptions['clock']> = opts.clock ?? { now: () => new Date() };
  const idGenerator = () => `gk_${randomUUID()}`;
  const approvalProvider =
    opts.approvalProvider ??
    new InMemoryApprovalProvider({
      clock,
      idGenerator,
      defaultTtlMs: opts.approvalTtlMs ?? 300_000,
    });

  const gatekeeper = new AgentGatekeeper({
    mode: 'enforce',
    defaultDecision: 'deny',
    policies: buildMailOpsGatekeeperPolicies(opts.runtimeConfig),
    approvalProvider,
    auditSink,
    audit: { critical: true },
    clock,
    idGenerator,
  });

  return {
    gatekeeper,
    auditSink,
    runtimeConfig: opts.runtimeConfig,
  };
}

export interface ExecuteDashboardToolOptions<TInput extends Record<string, unknown>, TOutput> {
  bundle: MailOpsGatekeeperBundle;
  toolName: DashboardGovernedToolName | string;
  classification: ToolClassification;
  riskLevel: ToolRiskLevel;
  runId: string;
  input: TInput;
  metadata: GatekeeperAuditContextMetadata;
  tenantId?: string;
  delegatedUserId?: string;
  execute: (input: TInput) => Promise<TOutput> | TOutput;
}

/**
 * Executes a real `DashboardService` operation through native `AgentGatekeeper.execute()`
 * wrapped via `fromFunction()`.
 *
 * If the underlying business function throws a typed domain error (e.g. `DraftWorkflowError`,
 * `GmailProviderError`, `RuntimeSafetyGuardError`), Gatekeeper records `gatekeeper_tool_failed`
 * in SQLite and wraps it in `GatekeeperExecutionError(cause)`; callers may unwrap `.cause`
 * while preserving the recorded Gatekeeper failure audit event.
 */
export async function executeGovernedDashboardTool<
  TInput extends Record<string, unknown>,
  TOutput,
>(opts: ExecuteDashboardToolOptions<TInput, TOutput>): Promise<TOutput> {
  const invocationId = `inv_${randomUUID()}`;
  const environment = opts.bundle.runtimeConfig.dryRun ? 'local-dry-run' : 'local';

  // Ensure forbidden external tools can never accidentally slip through a caller typo
  const tool = fromFunction<TInput, TOutput>(opts.toolName, opts.execute, {
    classification: FORBIDDEN_EXTERNAL_TOOLS.has(opts.toolName) ? 'destructive' : opts.classification,
    riskLevel: FORBIDDEN_EXTERNAL_TOOLS.has(opts.toolName) ? 'critical' : opts.riskLevel,
  });

  const context: ToolInvocationContext<TInput> = {
    invocationId,
    runId: opts.runId,
    agentId: DASHBOARD_AGENT_ID,
    tenantId: opts.tenantId ?? 'local-workspace',
    delegatedUserId: opts.delegatedUserId,
    toolName: opts.toolName,
    input: opts.input,
    environment,
    timestamp: new Date(),
    metadata: opts.metadata as Readonly<Record<string, unknown>>,
    idempotencyKey: opts.metadata.idempotencyKey ?? opts.runId,
  };

  opts.bundle.auditSink.registerInvocation(invocationId, {
    emailId: opts.metadata.emailId,
    idempotencyKey: opts.metadata.idempotencyKey ?? null,
    attempt: opts.metadata.attempt ?? 1,
  });

  try {
    const result = await opts.bundle.gatekeeper.execute({ context, tool });
    return result.output as TOutput;
  } finally {
    opts.bundle.auditSink.releaseInvocation(invocationId);
  }
}

/**
 * Side-effect-free `AgentGatekeeper.simulate()` preview for passive `GET` endpoints.
 * Creates NO approvals, emits NO audit events, and executes NO tools.
 */
export async function simulateDashboardPolicy(params: {
  bundle: MailOpsGatekeeperBundle;
  toolName: string;
  classification: ToolClassification;
  input: Record<string, unknown>;
  metadata: GatekeeperAuditContextMetadata;
  tenantId?: string;
}): Promise<GatekeeperPreviewSummary> {
  const context: ToolInvocationContext<Record<string, unknown>> = {
    invocationId: 'sim_preview',
    runId: 'sim_preview',
    agentId: DASHBOARD_AGENT_ID,
    tenantId: params.tenantId ?? 'local-workspace',
    toolName: params.toolName,
    input: params.input,
    environment: params.bundle.runtimeConfig.dryRun ? 'local-dry-run' : 'local',
    timestamp: new Date(),
    metadata: params.metadata as Readonly<Record<string, unknown>>,
  };

  const sim = await params.bundle.gatekeeper.simulate(context, params.classification);
  return {
    toolName: params.toolName,
    outcome: sim.decision.outcome,
    policyIds: sim.decision.policyIds,
    reason: ('reason' in sim.decision && sim.decision.reason) ? sim.decision.reason : sim.decision.outcome,
    explanation: sim.explanation,
  };
}

export interface PipelineGatekeeperRunContext {
  emailId: string;
  idempotencyKey: string;
  attempt: number;
  policyVerdict: PolicyVerdict;
  injectionSuspicious: boolean;
  injectionMatches: string[];
}

export interface PipelineApprovalResolution {
  status: 'approved' | 'rejected' | 'invalid';
  note: string;
  reviewerLabel: string;
}

export interface PipelineGatekeeperAdapterOptions {
  bundle: MailOpsGatekeeperBundle;
  getRunContext: (runId: string) => PipelineGatekeeperRunContext | undefined;
  requestHumanApproval: (params: {
    requestId: string;
    runId: string;
    action: ActionType;
  }) => Promise<PipelineApprovalResolution>;
}

/**
 * Synchronous-HITL `ToolAuthorizationGate` adapter for `@hazeljs/agent`'s `AgentRuntime`.
 *
 * Why a dedicated adapter instead of bare `createToolExecutorGate`:
 *  - In `@hazeljs/agent@2.0.16`, `ToolExecutor.executeInternal()` immediately returns
 *    `{ success: false, pendingApproval: true }` when `authorizationGate` returns
 *    `pendingApproval`, bypassing `ToolExecutor`'s internal approval-wait loop.
 *  - This adapter delegates all policy enforcement, approval creation, fingerprint binding
 *    (`invocationFingerprint`), single-use approval consumption, and critical auditing to
 *    native `AgentGatekeeper.execute()`, while driving the pipeline's synchronous human
 *    approval step inline and re-executing ONLY with a resolved, valid `approvalToken`.
 */
export function createPipelineGatekeeperAuthorizationGate(
  opts: PipelineGatekeeperAdapterOptions,
): ToolAuthorizationGate {
  const { bundle, getRunContext, requestHumanApproval } = opts;

  return {
    async execute(gateInput: ToolAuthorizationGateExecuteInput): Promise<ToolExecutionResult> {
      const start = Date.now();
      const toolName = shortToolName(gateInput.tool.name);
      const rawRunId =
        typeof gateInput.input?.runId === 'string' && gateInput.input.runId.trim()
          ? gateInput.input.runId.trim()
          : gateInput.runId ?? gateInput.sessionId;

      const runCtx = getRunContext(rawRunId);
      const environment = bundle.runtimeConfig.dryRun ? 'local-dry-run' : 'local';

      const liveMethod = resolveLiveToolMethod(gateInput.tool as Parameters<typeof resolveLiveToolMethod>[0]);
      const protectedTool = fromHazelTool({
        name: toolName,
        description: gateInput.tool.description,
        schema: gateInput.tool.schema,
        requiresApproval: gateInput.tool.requiresApproval,
        riskLevel: gateInput.tool.riskLevel,
        readOnly: gateInput.tool.readOnly,
        method: liveMethod,
        target: gateInput.tool.target,
      });

      const buildContext = (approvalToken?: string): ToolInvocationContext<Record<string, unknown>> => ({
        invocationId: `inv_${randomUUID()}`,
        runId: rawRunId,
        agentId: gateInput.agentId || PIPELINE_AGENT_ID,
        tenantId: 'local-workspace',
        delegatedUserId: gateInput.userId,
        sessionId: gateInput.sessionId,
        toolName,
        input: gateInput.input,
        environment,
        timestamp: new Date(),
        ...(approvalToken ? { approvalToken } : {}),
        idempotencyKey: runCtx?.idempotencyKey ?? rawRunId,
        metadata: {
          emailId: runCtx?.emailId,
          idempotencyKey: runCtx?.idempotencyKey ?? null,
          attempt: runCtx?.attempt ?? 1,
          target: 'local_only',
          policyVerdict: runCtx?.policyVerdict,
          injectionSuspicious: runCtx?.injectionSuspicious ?? false,
          injectionMatches: runCtx?.injectionMatches ?? [],
        },
      });

      const firstContext = buildContext();
      bundle.auditSink.registerInvocation(firstContext.invocationId, {
        emailId: runCtx?.emailId,
        idempotencyKey: runCtx?.idempotencyKey ?? null,
        attempt: runCtx?.attempt ?? 1,
      });

      try {
        const res = await bundle.gatekeeper.execute({
          context: firstContext,
          tool: protectedTool,
        });
        return {
          success: true,
          output: res.output,
          duration: Date.now() - start,
        };
      } catch (err) {
        if (err instanceof GatekeeperApprovalRequiredError) {
          const approvalId = err.approvalRequestId;
          // Unknown run => fail closed, permanently reject approval request.
          if (!runCtx) {
            await bundle.gatekeeper.approvalProvider.resolve(approvalId, 'rejected', 'system-unknown-run');
            return {
              success: false,
              error: new GatekeeperDeniedError('Approval rejected: unknown pipeline run.', {
                invocationId: firstContext.invocationId,
                toolName,
              }),
              duration: Date.now() - start,
            };
          }

          let resolution: PipelineApprovalResolution;
          try {
            resolution = await requestHumanApproval({
              requestId: approvalId,
              runId: rawRunId,
              action: toolName as ActionType,
            });
          } catch (approvalErr) {
            await bundle.gatekeeper.approvalProvider.resolve(approvalId, 'rejected', 'system-approval-error');
            return {
              success: false,
              error:
                approvalErr instanceof Error
                  ? approvalErr
                  : new Error(`Approval failed: ${String(approvalErr)}`),
              duration: Date.now() - start,
            };
          }

          if (resolution.status !== 'approved') {
            await bundle.gatekeeper.approvalProvider.resolve(
              approvalId,
              'rejected',
              resolution.reviewerLabel,
            );
            return {
              success: false,
              error: new GatekeeperDeniedError(resolution.note || `Approval ${resolution.status}.`, {
                invocationId: firstContext.invocationId,
                toolName,
              }),
              duration: Date.now() - start,
            };
          }

          await bundle.gatekeeper.approvalProvider.resolve(
            approvalId,
            'approved',
            resolution.reviewerLabel,
          );

          const resumedContext = buildContext(approvalId);
          bundle.auditSink.registerInvocation(resumedContext.invocationId, {
            emailId: runCtx.emailId,
            idempotencyKey: runCtx.idempotencyKey,
            attempt: runCtx.attempt,
            isApprovalResume: true,
          });
          try {
            const resumed = await bundle.gatekeeper.execute({
              context: resumedContext,
              tool: protectedTool,
            });
            return {
              success: true,
              output: resumed.output,
              duration: Date.now() - start,
            };
          } catch (resumeErr) {
            return {
              success: false,
              error: resumeErr instanceof Error ? resumeErr : new Error(String(resumeErr)),
              duration: Date.now() - start,
            };
          } finally {
            bundle.auditSink.releaseInvocation(resumedContext.invocationId);
          }
        }

        return {
          success: false,
          error: err instanceof Error ? err : new Error(String(err)),
          duration: Date.now() - start,
        };
      } finally {
        bundle.auditSink.releaseInvocation(firstContext.invocationId);
      }
    },
  };
}

export {
  GatekeeperApprovalRequiredError,
  GatekeeperDeniedError,
  GatekeeperError,
  GatekeeperExecutionError,
  GatekeeperPolicyError,
  GatekeeperValidationError,
};
