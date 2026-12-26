/**
 * Human-friendly product language dictionary for Hazel.
 *
 * Translates internal backend enums, policy verdicts, and audit event types into
 * clear, calm copy for ordinary users while retaining exact technical keys inside
 * expandable Technical Details and Security & Audit drawers.
 */

export const VIEW_META = {
  'my-day': {
    title: 'Today',
    subtitle: 'What needs your attention, pending replies, and upcoming follow-ups.',
  },
  inbox: {
    title: 'Inbox',
    subtitle: 'Read emails, review key takeaways, and prepare replies safely.',
  },
  briefing: {
    title: 'Briefing',
    subtitle: 'What needs you today, what you promised, and what changed — each with its source.',
  },
  followups: {
    title: 'Follow-ups',
    subtitle: 'Keep track of unanswered questions, deadlines, and open requests.',
  },
  drafts: {
    title: 'Suggested Replies',
    subtitle: 'Read, edit, and approve replies locally — nothing is ever sent automatically.',
  },
  intelligence: {
    title: 'Insights',
    subtitle: 'How your emails are prioritized and which details need checking before replying.',
  },
  activity: {
    title: 'Activity',
    subtitle: 'A read-only record of replies you approved, edited, or rejected.',
  },
  security: {
    title: 'Security',
    subtitle: 'Active protections and a private log of safety checks.',
  },
  settings: {
    title: 'Settings',
    subtitle: 'Manage Gmail connection, appearance, and your reviewer name.',
  },
};

const CATEGORY_LABELS = {
  work: 'Work',
  personal: 'Personal',
  finance: 'Finance & Billing',
  sales: 'Sales',
  customer_support: 'Customer Support',
  marketing: 'Marketing',
  notifications: 'Notification',
  other: 'General',
};

const PRIORITY_INFO = {
  critical: { label: 'Urgent', tone: 'danger' },
  high: { label: 'High priority', tone: 'attention' },
  normal: { label: 'Normal', tone: 'neutral' },
  low: { label: 'Low priority', tone: 'neutral' },
};

const INTENT_LABELS = {
  information_request: 'Question / Request',
  meeting_request: 'Scheduling Request',
  complaint: 'Customer Complaint',
  follow_up: 'Follow-up',
  sales_inquiry: 'Sales Inquiry',
  payment_invoice: 'Billing & Invoice',
  general_update: 'General Update',
  other: 'Unclear / General',
};

const ACTION_INFO = {
  reply_needed: { label: 'Reply suggested', tone: 'brand' },
  review_required: { label: 'Needs your review', tone: 'attention' },
  follow_up_later: { label: 'Follow up later', tone: 'info' },
  no_response_required: { label: 'No action needed', tone: 'neutral' },
  escalate_human: { label: 'Requires your attention', tone: 'danger' },
};

const DRAFT_STATUS_INFO = {
  generated: { label: 'Preparing reply', tone: 'neutral' },
  pending_review: { label: 'Needs your review', tone: 'attention' },
  approved: { label: 'Approved — saved locally, not sent', tone: 'positive' },
  rejected: { label: 'Rejected', tone: 'danger' },
  revision_requested: { label: 'Changes requested', tone: 'info' },
  superseded: { label: 'Previous version', tone: 'neutral' },
  expired: { label: 'Expired', tone: 'neutral' },
};

const DECISION_INFO = {
  approved: { label: 'Approved & saved', verb: 'approved', tone: 'positive' },
  rejected: { label: 'Rejected', verb: 'rejected', tone: 'danger' },
  revision_requested: { label: 'Changes requested', verb: 'asked to change', tone: 'info' },
};

const POLICY_VERDICT_INFO = {
  allow: { label: 'Safety check passed', tone: 'positive' },
  require_approval: { label: 'Your approval required', tone: 'attention' },
  block: { label: 'Blocked for safety', tone: 'danger' },
};

const AUDIT_EVENT_LABELS = {
  processing_started: { title: 'Started checking email', tone: 'neutral' },
  retry_started: { title: 'Retried email check', tone: 'info' },
  duplicate_detected: { title: 'Skipped already-checked email', tone: 'neutral' },
  gmail_sync_started: { title: 'Started syncing inbox', tone: 'neutral' },
  gmail_page_fetched: { title: 'Loaded inbox page', tone: 'neutral' },
  gmail_message_normalized: { title: 'Read email safely', tone: 'neutral' },
  gmail_message_skipped: { title: 'Skipped duplicate email', tone: 'neutral' },
  gmail_provider_retry: { title: 'Retried temporary inbox error', tone: 'attention' },
  gmail_provider_error: { title: 'Could not read from inbox', tone: 'danger' },
  gmail_sync_completed: { title: 'Finished syncing inbox', tone: 'positive' },
  gmail_oauth_started: { title: 'Started Gmail sign-in (read-only)', tone: 'info' },
  gmail_oauth_connected: { title: 'Connected Gmail account (read-only)', tone: 'positive' },
  gmail_oauth_failed: { title: 'Gmail sign-in did not complete', tone: 'danger' },
  gmail_oauth_refreshed: { title: 'Refreshed Gmail session securely', tone: 'neutral' },
  gmail_oauth_disconnected: { title: 'Disconnected Gmail account', tone: 'neutral' },
  ai_analysis_started: { title: 'Started reading email', tone: 'neutral' },
  ai_analysis_completed: { title: 'Finished reading email', tone: 'positive' },
  ai_analysis_failed: { title: 'Stopped safely while reading email', tone: 'danger' },
  ai_analysis_rejected: { title: 'Blocked unsafe suggestion', tone: 'danger' },
  ai_review_required: { title: 'Flagged for your review', tone: 'attention' },
  ai_suggestion_generated: { title: 'Prepared reply idea', tone: 'brand' },
  draft_generation_started: { title: 'Started writing suggested reply', tone: 'neutral' },
  draft_generated: { title: 'Prepared suggested reply', tone: 'brand' },
  draft_validation_failed: { title: 'Held reply back for safety check', tone: 'attention' },
  draft_generation_failed: { title: 'Could not prepare reply', tone: 'danger' },
  draft_duplicate_skipped: { title: 'Kept existing suggested reply', tone: 'neutral' },
  draft_pending_review: { title: 'Suggested reply ready for review', tone: 'attention' },
  draft_approved: { title: 'Reply approved and saved locally', tone: 'positive' },
  draft_rejected: { title: 'Suggested reply rejected', tone: 'danger' },
  draft_revision_requested: { title: 'Changes requested for reply', tone: 'info' },
  draft_edited: { title: 'Suggested reply edited', tone: 'info' },
  draft_version_created: { title: 'Saved updated reply version', tone: 'info' },
  draft_approval_blocked: { title: 'Blocked reply for security reasons', tone: 'danger' },
  draft_recovered: { title: 'Recovered unfinished reply', tone: 'attention' },
  followup_status_updated: { title: 'Follow-up updated', tone: 'info' },
  feedback_recorded: { title: 'Correction recorded', tone: 'info' },
  draft_external_claim_started: { title: 'Preparing approved reply', tone: 'info' },
  draft_external_claim_blocked: { title: 'Blocked unapproved external change', tone: 'danger' },
  draft_external_sync_succeeded: { title: 'Saved draft to Gmail (not sent)', tone: 'positive' },
  draft_external_sync_failed: { title: 'Could not save draft to Gmail', tone: 'danger' },
  draft_external_sync_uncertain: { title: 'Gmail draft status unconfirmed', tone: 'attention' },
  draft_external_claim_recovered: { title: 'Recovered interrupted draft save', tone: 'attention' },
  policy_decision_produced: { title: 'Checked safety rules', tone: 'neutral' },
  processing_blocked: { title: 'Blocked suspicious content', tone: 'danger' },
  gatekeeper_allowed: { title: 'Safety check passed', tone: 'positive' },
  gatekeeper_denied: { title: 'Blocked for security reasons', tone: 'danger' },
  gatekeeper_approval_required: { title: 'Paused for your approval', tone: 'attention' },
  gatekeeper_approval_resolved: { title: 'Approval confirmed', tone: 'positive' },
  gatekeeper_tool_executed: { title: 'Completed local action', tone: 'positive' },
  gatekeeper_tool_failed: { title: 'Operation could not be completed', tone: 'danger' },
  approval_required: { title: 'Paused for your approval', tone: 'attention' },
  approval_approved: { title: 'Action approved', tone: 'positive' },
  approval_rejected: { title: 'Action declined', tone: 'neutral' },
  approval_failed: { title: 'Approval could not be completed', tone: 'danger' },
  execution_attempted: { title: 'Checked local action', tone: 'neutral' },
  execution_completed: { title: 'Recorded local result', tone: 'positive' },
  execution_failed: { title: 'Operation could not be completed', tone: 'danger' },
  recovery_performed: { title: 'Recovered unfinished check', tone: 'attention' },
};

const ROUTINE_PLUMBING_EVENTS = new Set([
  'gatekeeper_allowed',
  'gatekeeper_tool_executed',
  'gmail_page_fetched',
  'gmail_message_normalized',
  'gmail_message_skipped',
  'processing_started',
  'ai_analysis_started',
  'draft_generation_started',
  'policy_decision_produced',
  'duplicate_detected',
]);

export function isRoutinePlumbingEvent(eventType) {
  return ROUTINE_PLUMBING_EVENTS.has(eventType);
}

export function formatManualEditNote(instruction) {
  const raw = String(instruction || '').trim();
  if (!raw) return '';
  const stripped = raw.replace(/^Manual edit by [^:]+:\s*/i, '').trim();
  if (!stripped || /^Manual edit by /i.test(raw) && stripped === raw) {
    return raw;
  }
  return stripped;
}

export function formatDraftExplanationForUser(explanation) {
  const raw = String(explanation || '').trim();
  if (!raw) return '';
  const manualMatch = /^Edited directly by (.+?)\s*\(requires fresh human approval\)\.?$/i.exec(raw);
  if (manualMatch) {
    return `Edited directly by ${manualMatch[1]} — review and approve this version when ready.`;
  }
  return raw;
}

const RESERVED_ACTORS_RE = /^(ai|llm|model|assistant|bot|agent|system|email|auto|automatic|mock|unknown)$/i;

export function formatCategory(cat) {
  return CATEGORY_LABELS[cat] || 'General';
}

export function formatPriority(priority) {
  return PRIORITY_INFO[priority] || { label: 'Normal', tone: 'neutral' };
}

export function formatIntent(intent) {
  return INTENT_LABELS[intent] || 'General';
}

export function formatRecommendedAction(action) {
  return ACTION_INFO[action] || { label: 'Needs your review', tone: 'attention' };
}

const EXTERNAL_SYNC_INFO = {
  local_only: { label: 'Saved on this computer only (not sent)', tone: 'neutral' },
  claiming: { label: 'Saving draft to Gmail…', tone: 'info' },
  gmail_draft_created: { label: 'Saved as Gmail draft (not sent)', tone: 'positive' },
  sync_failed: { label: 'Could not save to Gmail', tone: 'danger' },
  sync_uncertain: { label: 'Gmail draft status unconfirmed', tone: 'attention' },
};

export function formatExternalSyncStatus(status) {
  return EXTERNAL_SYNC_INFO[status] || EXTERNAL_SYNC_INFO.local_only;
}

export function formatDraftStatus(status) {
  return DRAFT_STATUS_INFO[status] || { label: String(status || 'Unknown'), tone: 'neutral' };
}

export function formatDecision(decision) {
  return DECISION_INFO[decision] || { label: String(decision || 'Recorded'), verb: 'reviewed', tone: 'neutral' };
}

export function formatPolicyVerdict(verdict) {
  return POLICY_VERDICT_INFO[verdict] || { label: 'Checked by safety policy', tone: 'neutral' };
}

export function formatConfidenceBand(confidence, reviewRequired = false) {
  if (typeof confidence !== 'number' || Number.isNaN(confidence)) {
    return { label: 'Please double-check', tone: 'attention', pct: 0 };
  }
  const pct = Math.round(confidence * 100);
  if (reviewRequired || confidence < 0.6) {
    return { label: 'Uncertain — check closely', tone: 'attention', pct };
  }
  if (confidence >= 0.8) {
    return { label: 'Strong match', tone: 'positive', pct };
  }
  return { label: 'Good match — check details', tone: 'info', pct };
}

export function formatAuditEvent(eventType) {
  return AUDIT_EVENT_LABELS[eventType] || { title: String(eventType || 'Activity event').replace(/_/g, ' '), tone: 'neutral' };
}

export function formatEmailSummaryForUser(summary, isSecurity = false) {
  if (isSecurity) {
    return 'Suspicious hidden instructions were detected in this email. Automatic replies are blocked so you can read it safely.';
  }
  return summary || 'Please read this email directly before taking action.';
}

export function formatReviewNoteForUser(note) {
  const text = String(note || '').trim();
  if (!text) return '';
  if (/AI recommended "escalate_human"\.?/i.test(text)) {
    return 'Hazel recommends handling this message personally.';
  }
  if (/AI recommended "review_required"\.?/i.test(text)) {
    return 'Hazel flagged this message for your closer review.';
  }
  if (/Pre-AI prompt-injection check/i.test(text)) {
    return 'Suspicious hidden instructions were detected in this email.';
  }
  return text;
}

export function formatGmailAuthState(oauthStatus, gmailMode) {
  if (gmailMode !== 'live') {
    return {
      label: 'Practice mode (sample emails)',
      tone: 'attention',
      detail: 'Using built-in sample emails on this computer. Your real Gmail account is not connected.',
    };
  }
  const st = oauthStatus?.state || 'unconfigured';
  if (st === 'authenticated') {
    return {
      label: 'Connected (read-only)',
      tone: 'positive',
      detail: oauthStatus.accountEmailMasked
        ? `Connected to ${oauthStatus.accountEmailMasked} with strictly read-only permission.`
        : 'Connected to Gmail with strictly read-only permission.',
    };
  }
  if (st === 'unauthenticated') {
    return {
      label: 'Ready to connect',
      tone: 'info',
      detail: 'Click Connect Gmail to sign in with Google using read-only permission.',
    };
  }
  if (st === 'expired') {
    return {
      label: 'Session expired',
      tone: 'attention',
      detail: 'Your Gmail sign-in expired. Click Connect Gmail to sign in again.',
    };
  }
  if (st === 'revoked') {
    return {
      label: 'Access revoked',
      tone: 'danger',
      detail: 'Gmail access was revoked or rejected. Click Connect Gmail to reconnect.',
    };
  }
  if (st === 'error') {
    return {
      label: 'Connection issue',
      tone: 'danger',
      detail: oauthStatus?.message || 'There was a problem connecting to Gmail. Try again.',
    };
  }
  return {
    label: 'Setup needed',
    tone: 'attention',
    detail: 'Finish local Gmail setup before connecting your account. See Settings → Technical details for instructions.',
  };
}

export function validateReviewerNameClient(raw) {
  const clean = String(raw || '').trim();
  if (clean.length < 2) {
    return { ok: false, error: 'Please enter your name (at least 2 letters) so Hazel can record your decision.' };
  }
  if (clean.length > 80) {
    return { ok: false, error: 'Please use a name with 80 characters or fewer.' };
  }
  if (RESERVED_ACTORS_RE.test(clean)) {
    return { ok: false, error: 'Please enter your own name — labels like "AI" or "system" cannot approve replies.' };
  }
  return { ok: true, value: clean };
}
