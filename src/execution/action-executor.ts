/**
 * ACTION EXECUTOR (simulated).
 *
 * Defense in depth: even though the pipeline only starts the agent after the
 * policy gate, this class independently refuses to run anything that has no
 * matching authorization in its ledger. An authorization is only created by
 * the pipeline from a policy decision, and approval is recorded separately.
 *
 * "Execution" here only touches in-memory arrays (a fake outbox / queues).
 * NOTHING is sent and no real mailbox or external system is touched.
 */
import { extractEmailAddress } from '../drafts/validation';
import { ActionType, Email, ExecutionResult, PolicyDecision } from '../types';

/**
 * Formats a reply subject safely: strips forbidden header control chars and
 * ensures `Re:` is never duplicated (e.g. `Re: Re: Foo` -> `Re: Foo`).
 */
export function formatReplySubject(rawSubject: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = rawSubject.replace(/[\r\n\x00-\x1F\x7F]+/g, ' ').trim();
  if (!cleaned) return 'Re: (no subject)';
  const stripped = cleaned.replace(/^(re\s*:\s*)+/i, '').trim();
  return stripped ? `Re: ${stripped}` : 'Re: (no subject)';
}

interface LedgerEntry {
  email: Email;
  decision: PolicyDecision;
  draftText?: string;
  recipient?: string;
  subject?: string;
  label?: string;
  approval: 'pending' | 'approved' | 'rejected' | 'invalid';
  consumed: boolean;
  /**
   * Synchronous hook run after every authorization check passed and immediately before the side effect.
   * The pipeline uses it to durably record that the action boundary was crossed. Bound to this
   * authorization (not to the executor) so a shared executor can never run another run's hook.
   */
  beforeExecute?: () => void;
  result?: ExecutionResult;
}

export interface ActionExecutorOptions {
  /**
   * Allow authorizations that carry no durable `beforeExecute` hook. Intended ONLY for isolated
   * simulations and unit tests of the authorization rules. EmailOperationsPipeline refuses to use an
   * executor with this enabled, so real pipeline runs can never execute without the durable start marker.
   */
  allowUnrecordedExecution?: boolean;
}

export class ActionExecutor {
  readonly allowsUnrecordedExecution: boolean;

  constructor(options: ActionExecutorOptions = {}) {
    this.allowsUnrecordedExecution = options.allowUnrecordedExecution === true;
  }

  /** Fake "sent" folder - holds drafts that were approved and "sent". */
  readonly simulatedOutbox: Array<{ to: string; subject: string; body: string }> = [];
  readonly reviewQueue: Array<{ emailId: string; reason: string }> = [];
  readonly labels: Array<{ emailId: string; label: string }> = [];
  private readonly ledger = new Map<string, LedgerEntry>();
  /** Called by the pipeline AFTER the policy gate produced a decision. */
  authorize(
    runId: string,
    email: Email,
    decision: PolicyDecision,
    extras: {
      draftText?: string;
      recipient?: string;
      subject?: string;
      label?: string;
      beforeExecute?: () => void;
    } = {},
  ): void {
    if (!extras.beforeExecute && !this.allowsUnrecordedExecution) {
      throw new Error(
        'ActionExecutor.authorize requires a durable beforeExecute hook (this executor does not allow unrecorded execution).',
      );
    }
    this.ledger.set(runId, { email, decision, ...extras, approval: 'pending', consumed: false });
  }

  /** Records the human's answer. Only the exact value "approved" counts. */
  recordApproval(runId: string, status: 'approved' | 'rejected' | 'invalid'): void {
    const entry = this.ledger.get(runId);
    if (entry) entry.approval = status;
  }

  getResult(runId: string): ExecutionResult | undefined {
    return this.ledger.get(runId)?.result;
  }

  /**
   * Drops a finished run from the ledger so it cannot grow without bound.
   * After release the runId has no authorization, so any later execute() is refused.
   */
  release(runId: string): void {
    this.ledger.delete(runId);
  }

  /**
   * True once the one-shot authorization for this run has been consumed, i.e. the action boundary was
   * crossed. Lets the pipeline tell "refused before running" from "may have run" after an agent error.
   */
  hasExecutionStarted(runId: string): boolean {
    return this.ledger.get(runId)?.consumed === true;
  }

  /** The text that would be sent if approved (used for the approval preview). */
  getDraftText(runId: string): string | undefined {
    return this.ledger.get(runId)?.draftText;
  }

  /**
   * Run one action. Every call is checked against the ledger; the content of
   * the side effect always comes from the ledger, never from caller input.
   */
  execute(runId: string, action: ActionType): ExecutionResult {
    const refuse = (detail: string): ExecutionResult => {
      const result: ExecutionResult = { status: 'refused', simulated: true, detail };
      const entry = this.ledger.get(runId);
      if (entry) entry.result = result;
      return result;
    };

    const entry = this.ledger.get(runId);
    if (!entry) return refuse('No authorization on record for this run.');
    if (entry.consumed) return refuse('Authorization already used (one execution per decision).');
    if (entry.decision.action !== action) {
      return refuse(`Requested "${action}" but policy authorized "${entry.decision.action}".`);
    }

    const verdict = entry.decision.verdict;
    if (verdict === 'block') return refuse('Policy verdict is "block".');
    if (verdict === 'require_approval' && entry.approval !== 'approved') {
      return refuse(`Approval required but status is "${entry.approval}".`);
    }
    if (verdict !== 'allow' && verdict !== 'require_approval') return refuse('Unknown policy verdict.');

    // Fail closed: if the action boundary cannot be durably recorded, nothing runs and the
    // authorization is NOT consumed (no side effect has happened, so a retry is still safe).
    if (entry.beforeExecute) {
      try {
        entry.beforeExecute();
      } catch (e) {
        return refuse(`Could not record execution start; refusing to run: ${(e as Error).message}`);
      }
    }

    entry.consumed = true;
    try {
      let detail: string;
      switch (action) {
        case 'draft_reply': {
          if (!entry.draftText) throw new Error('no draft text available');
          const rawRecipient = entry.recipient !== undefined ? entry.recipient : entry.email.from;
          if (/[\r\n\x00-\x1F\x7F]/.test(rawRecipient) || !extractEmailAddress(rawRecipient)) {
            throw new Error('invalid or unsafe reply recipient');
          }
          const resolvedSubject =
            entry.subject !== undefined
              ? (() => {
                  if (/[\r\n\x00-\x1F\x7F]/.test(entry.subject) || !entry.subject.trim()) {
                    throw new Error('invalid or unsafe reply subject');
                  }
                  return entry.subject.trim().replace(/^(re\s*:\s*){2,}/i, 'Re: ');
                })()
              : formatReplySubject(entry.email.subject);
          this.simulatedOutbox.push({
            to: rawRecipient.trim(),
            subject: resolvedSubject,
            body: entry.draftText,
          });
          detail = `SIMULATED: reply to ${rawRecipient.trim()} placed in simulated outbox (not really sent).`;
          break;
        }
        case 'flag_for_review':
          this.reviewQueue.push({ emailId: entry.email.id, reason: entry.decision.reasons.join(' ') });
          detail = 'SIMULATED: email added to the human review queue.';
          break;
        case 'categorize':
          this.labels.push({ emailId: entry.email.id, label: entry.label ?? 'uncategorized' });
          detail = `SIMULATED: label "${entry.label ?? 'uncategorized'}" recorded (no real mailbox modified).`;
          break;
        case 'no_action':
          detail = 'No action taken.';
          break;
        default:
          throw new Error('unsupported action');
      }
      const result: ExecutionResult = { status: 'simulated_executed', simulated: true, detail };
      entry.result = result;
      return result;
    } catch (e) {
      const result: ExecutionResult = {
        status: 'failed',
        simulated: true,
        detail: `Execution failed safely: ${(e as Error).message}`,
      };
      entry.result = result;
      return result;
    }
  }
}
