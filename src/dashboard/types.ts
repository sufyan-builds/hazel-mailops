/**
 * Strict Zod request schemas and sanitized response contracts for the
 * Local Operations Dashboard (127.0.0.1 only, offline mock mode).
 */
import { z } from 'zod';
import type { AiProviderStatusSummary } from '../ai/provider-factory';
import type { AiProviderMode, EmailIntelligenceOutcome } from '../ai/types';
import type { ExtractedEmailSignals, FollowUpCategory } from '../context/email-intelligence-extractor';
import type { RelatedContextSnippet } from '../context/related-context';
import { DRAFT_TONES } from '../drafts/types';
import { FEEDBACK_KINDS } from '../persistence/feedback-store';
import type { ExternalDraftStatusSummary } from '../drafts/external-draft-ledger';
import type {
  DraftBundle,
  DraftDecisionHistoryEntry,
  DraftRecord,
  DraftStatus,
} from '../drafts/types';
import type { GmailAuthStatus } from '../gmail/oauth';
import type {
  GmailMailboxMetadata,
  GmailProviderMode,
  GmailSyncStatus,
  NormalizedGmailMessage,
} from '../gmail/types';
import type { FollowUpStatus, PersistedFollowUpState } from '../persistence/followup-store';
import type { PersistedMailboxSyncState } from '../persistence/mailbox-snapshot-store';
import type { AuditEvent, ProcessingRecord } from '../persistence/types';
import type { GatekeeperPreviewSummary } from '../policy/hazel-gatekeeper';
import type { PolicyDecision } from '../types';

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export const GenerateDraftPayloadSchema = z
  .object({
    messageId: z.string().trim().regex(SAFE_ID_RE, 'Invalid messageId format.'),
    tone: z.enum(DRAFT_TONES).optional(),
  })
  .strict();

export const ApproveDraftPayloadSchema = z
  .object({
    versionNumber: z.number().int().min(1).max(10_000),
    expectedContentHash: z.string().trim().regex(SHA256_HEX_RE, 'expectedContentHash must be a valid SHA-256 hex digest.'),
    actor: z.string().trim().min(2).max(80),
    confirmedExactVersion: z.literal(true),
    expectedLockVersion: z.number().int().min(1).max(100_000).optional(),
  })
  .strict();

export const RejectDraftPayloadSchema = z
  .object({
    versionNumber: z.number().int().min(1).max(10_000),
    actor: z.string().trim().min(2).max(80),
    reason: z.string().trim().max(400).optional(),
    expectedLockVersion: z.number().int().min(1).max(100_000).optional(),
  })
  .strict();

export const RequestRevisionPayloadSchema = z
  .object({
    versionNumber: z.number().int().min(1).max(10_000),
    actor: z.string().trim().min(2).max(80),
    instructions: z.string().trim().min(3).max(400),
    expectedLockVersion: z.number().int().min(1).max(100_000).optional(),
    generateNow: z.boolean().optional(),
  })
  .strict();

export const EditDraftPayloadSchema = z
  .object({
    actor: z.string().trim().min(2).max(80),
    subject: z.string().trim().min(1).max(200),
    body: z.string().trim().min(5).max(4_000),
    note: z.string().trim().max(300).optional(),
    expectedLockVersion: z.number().int().min(1).max(100_000).optional(),
  })
  .strict();

export const UpdateFollowUpPayloadSchema = z
  .object({
    status: z.enum(['open', 'completed', 'dismissed']),
    actor: z.string().trim().min(2).max(80).optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export const FeedbackPayloadSchema = z
  .object({
    kind: z.enum(FEEDBACK_KINDS),
    targetId: z.string().trim().regex(/^[A-Za-z0-9._:#-]{1,160}$/, 'Invalid targetId.'),
    original: z.string().trim().max(300).optional(),
    corrected: z.string().trim().min(1).max(300),
    note: z.string().trim().max(400).optional(),
    actor: z.string().trim().min(2).max(80),
  })
  .strict();

export const EmptyObjectPayloadSchema = z.object({}).strict();

export const SyncInboxPayloadSchema = z
  .object({
    loadMore: z.boolean().optional(),
    fullSync: z.boolean().optional(),
    analyzeBatchLimit: z.number().int().min(0).max(20).optional(),
  })
  .strict();

export const AnalyzeBatchPayloadSchema = z
  .object({
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();

export const AnalyzeMessagePayloadSchema = z
  .object({
    force: z.boolean().optional(),
  })
  .strict();

export const DisconnectGmailPayloadSchema = z
  .object({
    clearLocalCache: z.boolean().optional(),
  })
  .strict();

export type AuditLogScope = 'all' | 'mailbox' | 'ai' | 'draft' | 'approval' | 'policy' | 'errors';

export interface DashboardDraftSummary extends DraftRecord {
  externalSync: ExternalDraftStatusSummary;
}

export interface DashboardOverviewResponse {
  mode: {
    gmailProvider: string;
    gmailMode: GmailProviderMode;
    gmailReadOnly: boolean;
    aiProvider: string;
    aiMode: AiProviderMode;
    dryRun: boolean;
    allowExternalWrites: boolean;
    simulationMode: boolean;
    emailSendingEnabled: false;
    realIntegrationsConnected: boolean;
  };
  aiStatus: AiProviderStatusSummary;
  gmailAuth: GmailAuthStatus;
  counts: {
    totalMockEmails: number;
    emailsProcessed: number;
    analyzedEmails: number;
    unanalyzedEmails: number;
    unreadEmails: number;
    replySuggestedEmails: number;
    pendingDraftReviews: number;
    approvedDrafts: number;
    rejectedDrafts: number;
    revisionRequestedDrafts: number;
    failedOrFlaggedMessages: number;
    securityFlaggedInboxEmails: number;
    openFollowUps: number;
    totalAuditEvents: number;
  };
  mailbox: GmailMailboxMetadata;
  syncStatus: GmailSyncStatus;
  snapshotStatus: PersistedMailboxSyncState;
  recentActivity: AuditEvent[];
}

export interface DashboardInboxItem {
  id: string;
  threadId: string;
  from: string;
  to: string[];
  subject: string;
  receivedAt: string | null;
  preview: string;
  labels: string[];
  isUnread: boolean;
  attachmentCount: number;
  bodyFormat: NormalizedGmailMessage['bodyFormat'];
  ai: {
    status: EmailIntelligenceOutcome['status'] | 'not_analyzed';
    category: string;
    priority: string;
    intent: string;
    summary: string;
    suggestedNextAction: string;
    confidence: number | null;
    reviewRequired: boolean;
    reviewReasons: string[];
  };
  securityWarnings: string[];
  processingStatus: ProcessingRecord['status'] | null;
  questionCount: number;
  deadlines: string[];
  hasFollowUp: boolean;
  followUpStatus: FollowUpStatus | null;
  draft: {
    draftId: string;
    status: DraftStatus;
    currentVersion: number;
    approvedVersion: number | null;
    externalSyncStatus: ExternalDraftStatusSummary['status'];
  } | null;
}

export interface DashboardMessageDetailResponse {
  message: NormalizedGmailMessage;
  threadMessages: NormalizedGmailMessage[];
  intelligence: EmailIntelligenceOutcome;
  analyzed: boolean;
  advisoryNotice: string;
  securityWarnings: string[];
  policyPreview: PolicyDecision;
  gatekeeperPreview?: GatekeeperPreviewSummary;
  extractedSignals: ExtractedEmailSignals;
  relatedContext: RelatedContextSnippet[];
  followUpState: PersistedFollowUpState | null;
  processingRecord: ProcessingRecord | null;
  draft: DraftRecord | null;
  externalSync: ExternalDraftStatusSummary | null;
}

export interface DashboardFollowUpItem {
  messageId: string;
  threadId: string;
  from: string;
  subject: string;
  receivedAt: string | null;
  status: FollowUpStatus;
  followUpCategory: FollowUpCategory;
  followUpReason: string;
  questionsAsked: string[];
  deadlines: string[];
  commitments: string[];
  priority: string;
  category: string;
  suggestedNextAction: string;
  note: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
  draft: {
    draftId: string;
    status: DraftStatus;
    currentVersion: number;
  } | null;
}

export interface DashboardAiAnalysisItem {
  messageId: string;
  threadId: string;
  from: string;
  subject: string;
  receivedAt: string | null;
  outcome: EmailIntelligenceOutcome;
  analyzed: boolean;
  securityWarnings: string[];
  advisoryNotice: string;
  draftStatus: DraftStatus | null;
  draftId: string | null;
}

export interface DashboardDraftDetailResponse {
  bundle: DraftBundle;
  sourceEmail: NormalizedGmailMessage | null;
  threadContext: NormalizedGmailMessage[];
  relatedContext?: RelatedContextSnippet[];
  intelligence: EmailIntelligenceOutcome | null;
  externalSync: ExternalDraftStatusSummary;
  sourceEmailWarning: string | null;
  threadContextWarning: string | null;
  localOnlyNotice: string;
}

export interface DashboardSettingsResponse {
  appName: string;
  appVersion: string;
  nodeVersion: string;
  bindHost: '127.0.0.1';
  dryRun: boolean;
  allowExternalWrites: boolean;
  gmailProviderName: string;
  gmailProviderMode: GmailProviderMode;
  gmailReadOnly: boolean;
  aiProviderName: string;
  aiProviderMode: AiProviderMode;
  aiStatus: AiProviderStatusSummary;
  simulationMode: boolean;
  emailSendingEnabled: false;
  realIntegrationsConnected: boolean;
  databaseLocationDisplay: string;
  oauthStatus: GmailAuthStatus;
  snapshotStatus: PersistedMailboxSyncState;
  statusNotice: string;
}

export type DashboardApprovalHistoryItem = DraftDecisionHistoryEntry;
