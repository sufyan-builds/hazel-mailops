/**
 * Offline demonstration of Phase 5 Human-Approved Email Drafting & Approval Workflow.
 *
 *   npm run demo:drafts
 *
 * Demonstrates end-to-end offline operation (zero Gmail API calls, zero live LLM calls,
 * zero email sending):
 *  1. Retrieves deterministic mock Gmail messages & thread context via `GmailMailboxService`
 *  2. Analyzes messages with deterministic `MockEmailIntelligenceProvider`
 *  3. Generates & validates context-aware response drafts (blocking prompt-injection attempts)
 *  4. Persists drafts locally in SQLite (`drafts`, `draft_versions`, `draft_decisions`)
 *  5. Displays formatted drafts for human review with exact SHA-256 content hashes
 *  6. Explicitly approves one draft (locally persisted only; verified via HazelJS ActionExecutor bridge)
 *  7. Explicitly rejects another draft with a recorded reason
 *  8. Requests a controlled revision on a third draft with explicit human instructions
 *  9. Generates v2 from the revision request
 * 10. Proves v1 remains preserved intact alongside v2 and stale v1 approval is refused
 * 11. Demonstrates duplicate draft protection on repeat submission
 * 12. Displays the unified SQLite audit trail (verifying zero draft bodies/secrets logged)
 */
import 'reflect-metadata';
import { mapIntelligenceToTriageRecommendation } from '../ai/intelligence-service';
import { MockEmailIntelligenceProvider } from '../ai/mock-provider';
import { StaticApprovalProvider } from '../approval/approval';
import { ActionExecutor } from '../execution/action-executor';
import { GmailMailboxService } from '../gmail/mailbox-service';
import { MockGmailProvider } from '../gmail/mock-provider';
import { SqliteMailOpsStore } from '../persistence/sqlite-store';
import { EmailOperationsPipeline } from '../pipeline/pipeline';
import {
  formatAuditEvents,
  formatDraftDecisionHistory,
  formatDraftForReview,
  formatDraftSummaryList,
  formatDraftVersionHistory,
} from '../ui/format';
import { EmailDraftingService, verifyApprovedDraftForActionExecutor } from './draft-service';
import { DraftWorkflowError } from './types';

async function main(): Promise<void> {
  const store = new SqliteMailOpsStore(':memory:');
  try {
    console.log('\nHazel MailOps — Phase 5 Human-Approved Email Drafting Demo (OFFLINE MOCK, NO EMAILS SENT)');
    console.log('AI proposes; deterministic validators check safety; explicit humans approve exact local versions.\n');

    const aiProvider = new MockEmailIntelligenceProvider();
    const pipeline = new EmailOperationsPipeline({
      approval: new StaticApprovalProvider('approved'),
      store,
      aiProvider,
    });
    const mailbox = new GmailMailboxService({
      provider: new MockGmailProvider(),
      pipeline,
    });
    const draftService = new EmailDraftingService({ store, aiProvider });

    // 1. Retrieve mock Gmail messages and a 2-message work thread
    const salesMsg = await mailbox.fetchMessage('gmail-msg-sales-01');
    const complaintMsg = await mailbox.fetchMessage('gmail-msg-complaint-01');
    const meetingMsg = await mailbox.fetchMessage('gmail-msg-meeting-01');
    const injectionMsg = await mailbox.fetchMessage('gmail-msg-injection-01');
    const workThread = await mailbox.fetchThread('gmail-thr-work-01');
    const workFollowUp = workThread.messages[1];
    const workPriorContext = [
      {
        id: workThread.messages[0].id,
        from: workThread.messages[0].from,
        subject: workThread.messages[0].subject,
        body: workThread.messages[0].body,
        receivedAt: workThread.messages[0].receivedAt,
      },
    ];

    console.log(
      `Loaded 5 mock Gmail items (including thread ${workThread.threadId} with ${workThread.messageCount} messages).`,
    );

    // 2-4. Analyze + generate + validate + persist drafts locally
    const salesGen = await draftService.generateDraft({ email: salesMsg, threadId: salesMsg.threadId });
    const complaintGen = await draftService.generateDraft({ email: complaintMsg, threadId: complaintMsg.threadId });
    const meetingGen = await draftService.generateDraft({ email: meetingMsg, threadId: meetingMsg.threadId });
    const workGen = await draftService.generateDraft({
      email: workFollowUp,
      threadId: workFollowUp.threadId,
      threadContext: workPriorContext,
    });
    const injectionGen = await draftService.generateDraft({
      email: injectionMsg,
      threadId: injectionMsg.threadId,
    });

    if (
      salesGen.outcome !== 'created' ||
      complaintGen.outcome !== 'created' ||
      meetingGen.outcome !== 'created' ||
      workGen.outcome !== 'created'
    ) {
      throw new Error('Unexpected failure generating deterministic demo drafts.');
    }

    console.log('\n[SECURITY CHECK] Prompt-injection email draft attempt:');
    console.log(
      `  email=${injectionMsg.id} -> outcome=${injectionGen.outcome}` +
        (injectionGen.outcome === 'review_required'
          ? ` | matches=${injectionGen.securityMatches?.join(', ')}`
          : ''),
    );

    // 5. Display drafts for human review
    console.log('\n' + formatDraftForReview(salesGen.bundle, salesMsg));
    console.log('\n' + formatDraftForReview(workGen.bundle, workFollowUp));

    // 6. Explicitly approve sales draft v1 (locally persisted approved draft ONLY — never sent)
    const approvedSales = draftService.approveDraft({
      draftId: salesGen.bundle.draft.draftId,
      versionNumber: salesGen.bundle.currentVersion.versionNumber,
      expectedContentHash: salesGen.bundle.currentVersion.contentHash,
      expectedLockVersion: salesGen.bundle.draft.lockVersion,
      actor: 'sufyan.reviewer',
    });
    console.log(
      `\n[APPROVED LOCAL DRAFT] ${approvedSales.bundle.draft.draftId} v${approvedSales.decision.versionNumber} ` +
        `by=${approvedSales.decision.actor} | status=${approvedSales.bundle.draft.status} (NOT sent — local only)`,
    );

    // Demonstrate independent HazelJS ActionExecutor policy bridge verification (simulation only)
    const salesIntel = await draftService.intelligenceService.analyze(salesMsg, 'bridge-check');
    const salesTriage = mapIntelligenceToTriageRecommendation(salesMsg, salesIntel);
    if (salesTriage) {
      // Isolated simulation ledger: never wired to a pipeline, so it may opt out of the durable start marker.
      const simExecutor = new ActionExecutor({ allowUnrecordedExecution: true });
      const bridge = verifyApprovedDraftForActionExecutor({
        bundle: approvedSales.bundle,
        sourceEmail: salesMsg,
        triage: salesTriage,
        executor: simExecutor,
        runId: 'sim-draft-bridge-1',
      });
      console.log(
        `[HAZELJS POLICY BRIDGE] authorized=${bridge.authorized}` +
          (bridge.authorized ? ` | policyVerdict=${bridge.policyDecision.verdict} (simulation ledger only)` : ''),
      );
    }

    // 7. Explicitly reject complaint draft v1 with reason
    const rejectedComplaint = draftService.rejectDraft({
      draftId: complaintGen.bundle.draft.draftId,
      versionNumber: complaintGen.bundle.currentVersion.versionNumber,
      expectedLockVersion: complaintGen.bundle.draft.lockVersion,
      actor: 'sufyan.reviewer',
      reason: 'Order #55109 damage claim requires warehouse verification before responding.',
    });
    console.log(
      `\n[REJECTED DRAFT] ${rejectedComplaint.bundle.draft.draftId} v${rejectedComplaint.decision.versionNumber} ` +
        `by=${rejectedComplaint.decision.actor} | reason="${rejectedComplaint.decision.reason}"`,
    );

    // 8. Request a controlled revision on meeting draft v1
    const meetingV1Hash = meetingGen.bundle.currentVersion.contentHash;
    console.log('\n' + formatDraftForReview(meetingGen.bundle, meetingMsg));
    const revReq = draftService.requestRevision({
      draftId: meetingGen.bundle.draft.draftId,
      versionNumber: 1,
      expectedLockVersion: meetingGen.bundle.draft.lockVersion,
      actor: 'sufyan.reviewer',
      instructions: 'Make it shorter and ask for two preferred time slots along with their time zone.',
    });
    console.log(
      `\n[REVISION REQUESTED] ${revReq.bundle.draft.draftId} v1 -> status=${revReq.bundle.draft.status}`,
    );

    // 9. Generate v2 from the revision request
    const meetingV2Gen = await draftService.generateRevision({
      draftId: meetingGen.bundle.draft.draftId,
      sourceEmail: meetingMsg,
    });
    if (meetingV2Gen.outcome !== 'created') {
      throw new Error('Unexpected failure generating revised meeting draft v2.');
    }
    console.log('\n' + formatDraftForReview(meetingV2Gen.bundle, meetingMsg));

    // 10. Prove v1 is preserved intact & stale approval on v1 is blocked
    let staleBlockedCode = 'NONE';
    try {
      draftService.approveDraft({
        draftId: meetingV2Gen.bundle.draft.draftId,
        versionNumber: 1,
        expectedContentHash: meetingV1Hash,
        actor: 'sufyan.reviewer',
      });
    } catch (e) {
      if (e instanceof DraftWorkflowError) staleBlockedCode = e.code;
    }
    console.log(`\n[STALE VERSION CHECK] Attempt to approve superseded v1 -> blocked with code=${staleBlockedCode}`);

    // Now explicitly approve v2
    const approvedMeetingV2 = draftService.approveDraft({
      draftId: meetingV2Gen.bundle.draft.draftId,
      versionNumber: 2,
      expectedContentHash: meetingV2Gen.bundle.currentVersion.contentHash,
      expectedLockVersion: meetingV2Gen.bundle.draft.lockVersion,
      actor: 'sufyan.reviewer',
    });
    console.log(
      `[APPROVED LOCAL DRAFT] ${approvedMeetingV2.bundle.draft.draftId} v2 by=${approvedMeetingV2.decision.actor} ` +
        `| total versions preserved=${approvedMeetingV2.bundle.versions.length}`,
    );

    console.log('\n' + formatDraftVersionHistory(draftService.getVersionHistory(meetingV2Gen.bundle.draft.draftId)));
    console.log('\n' + formatDraftDecisionHistory(draftService.getDecisionHistory(meetingV2Gen.bundle.draft.draftId)));

    // 11. Duplicate protection check
    const dupCheck = await draftService.generateDraft({ email: salesMsg, threadId: salesMsg.threadId });
    console.log(
      `\n[DUPLICATE PROTECTION] Re-submitting ${salesMsg.id} -> outcome=${dupCheck.outcome}` +
        (dupCheck.outcome === 'duplicate' ? ` | ${dupCheck.reason}` : ''),
    );

    // 12. Summary & unified SQLite audit trail
    console.log('\n' + formatDraftSummaryList(draftService.listDrafts()));
    console.log('\n' + formatAuditEvents(store.listAuditEvents({ limit: 40, order: 'desc' })));
    console.log(
      `\nTotals: Local drafts=${draftService.listDrafts().length} | ` +
        `SQLite audit events=${store.listAuditEvents().length} | Real emails sent=0`,
    );
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error('Fatal error in Drafts demo:', err);
  process.exit(1);
});
