/**
 * My Day view — Calm prioritized daily briefing derived strictly from local backend data.
 * Never fabricates commitments, deadlines, or live mailbox status.
 */
import { apiGet, apiPost } from '../api.js';
import { avatar, badge, emptyState, showFeedback } from '../components.js';
import {
  formatAuditEvent,
  formatCategory,
  formatDecision,
  formatEmailSummaryForUser,
  formatPriority,
  formatRecommendedAction,
  isRoutinePlumbingEvent,
} from '../copy.js';
import { clearNode, el, formatDateTime, formatShortDate, getTimeGreeting, parseSender } from '../dom.js';
import { navigateTo, state } from '../state.js';

const REQUEST_INTENTS = new Set([
  'meeting_request',
  'sales_inquiry',
  'information_request',
  'payment_invoice',
  'follow_up',
]);

function needsAttention(item) {
  return (
    item.securityWarnings.length > 0 ||
    item.ai.priority === 'critical' ||
    item.ai.priority === 'high' ||
    item.ai.reviewRequired ||
    item.ai.suggestedNextAction === 'escalate_human' ||
    (item.ai.status !== 'not_analyzed' && item.ai.suggestedNextAction === 'reply_needed')
  );
}

function attentionRank(item) {
  if (item.securityWarnings.length > 0) return 0;
  if (item.ai.priority === 'critical') return 1;
  if (item.ai.priority === 'high') return 2;
  if (item.ai.reviewRequired) return 3;
  if (item.ai.suggestedNextAction === 'reply_needed') return 4;
  return 5;
}

export async function renderMyDay(container, ctx) {
  const [ov, inboxData, pendingDraftsData, approvalsData, followUpsData] = await Promise.all([
    apiGet('/api/overview'),
    apiGet('/api/inbox'),
    apiGet('/api/drafts?status=pending_review'),
    apiGet('/api/approvals?limit=8'),
    apiGet('/api/followups?status=open'),
  ]);

  ctx.updateShellMeta(ov);

  const inboxItems = inboxData.items || [];
  const pendingDrafts = pendingDraftsData.items || [];
  const recentDecisions = approvalsData.items || [];
  const openFollowUpsList = followUpsData.items || [];

  const senderByMessageId = new Map();
  for (const item of inboxItems) {
    senderByMessageId.set(item.id, parseSender(item.from).name);
  }
  const resolveSenderName = (messageId, redactedFallback) =>
    senderByMessageId.get(messageId) || parseSender(redactedFallback).name;

  const attentionItems = inboxItems.filter(needsAttention).sort((a, b) => attentionRank(a) - attentionRank(b));
  const followUpItems = inboxItems.filter(
    (item) => item.securityWarnings.length === 0 && REQUEST_INTENTS.has(item.ai.intent),
  );
  const securityCount = inboxItems.filter((i) => i.securityWarnings.length > 0).length;

  clearNode(container);

  const root = el('div', { className: 'stack' });

  const isLiveGmail = ov.mode?.gmailMode === 'live';
  const gmailConnected = isLiveGmail && ov.gmailAuth?.state === 'authenticated';
  const emailNoun = isLiveGmail ? 'email' : 'sample email';
  const emailsNoun = isLiveGmail ? 'emails' : 'sample emails';
  const analyzedCount = ov.counts?.analyzedEmails ?? inboxItems.filter((i) => i.ai.status !== 'not_analyzed').length;
  const unanalyzedCount = ov.counts?.unanalyzedEmails ?? Math.max(0, inboxItems.length - analyzedCount);
  const openFollowUpsCount = ov.counts?.openFollowUps ?? followUpItems.length;

  // Surface partial or failed mailbox snapshot sync errors honestly
  if (ov.snapshotStatus && (ov.snapshotStatus.state === 'partial_error' || ov.snapshotStatus.state === 'failed')) {
    root.appendChild(
      el(
        'div',
        { className: ov.snapshotStatus.state === 'failed' ? 'alert alert-error' : 'alert alert-warning', attrs: { role: 'alert' } },
        el(
          'div',
          { className: 'alert-content' },
          el('strong', {
            text:
              ov.snapshotStatus.state === 'failed'
                ? `Could not load ${emailsNoun}`
                : `Some ${emailsNoun} had a problem loading (${ov.snapshotStatus.failedMessages} skipped)`,
          }),
          el('span', {
            text:
              ov.snapshotStatus.lastErrorMessage ||
              'Open Security to see what went wrong, or try syncing your inbox again.',
          }),
        ),
      ),
    );
  }

  // 1. Calm daily greeting hero with obvious next actions
  const greetingText = state.reviewerName ? `${getTimeGreeting()}, ${state.reviewerName}` : getTimeGreeting();
  let focusSummary;
  const heroActions = [];

  if (isLiveGmail && !gmailConnected) {
    focusSummary =
      'Connect your Gmail account with read-only access to see what needs your attention today. Hazel can never send or change your emails.';
    heroActions.push(
      el('button', {
        className: 'btn btn-primary btn-sm',
        type: 'button',
        text: 'Connect Gmail →',
        on: { click: () => navigateTo('settings') },
      }),
    );
  } else if (isLiveGmail && inboxItems.length === 0) {
    focusSummary = `Your Gmail account (${ov.gmailAuth?.accountEmailMasked || 'read-only'}) is connected. Sync your inbox to load recent messages and run Hazel's summary.`;
    heroActions.push(
      el('button', {
        className: 'btn btn-primary btn-sm',
        type: 'button',
        text: 'Sync Inbox',
        on: {
          click: async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = 'Syncing & analyzing…';
            try {
              const res = await apiPost('/api/inbox/sync', {});
              const count = res.snapshotStatus?.messagesSynced ?? 0;
              const analyzed = res.snapshotStatus?.messagesAnalyzed ?? 0;
              showFeedback('success', `Synced ${count} emails from Gmail (${analyzed} analyzed). Read-only — nothing sent.`);
              await ctx.refreshCurrentView();
            } catch (err) {
              showFeedback('error', err.message);
            } finally {
              btn.disabled = false;
              btn.textContent = 'Sync Inbox';
            }
          },
        },
      }),
    );
  } else {
    if (pendingDrafts.length > 0) {
      focusSummary = `You have ${pendingDrafts.length} suggested ${pendingDrafts.length === 1 ? 'reply' : 'replies'} waiting for your review, plus ${attentionItems.length} ${attentionItems.length === 1 ? emailNoun : emailsNoun} needing attention.`;
      heroActions.push(
        el('button', {
          className: 'btn btn-primary btn-sm',
          type: 'button',
          text: `Review Replies (${pendingDrafts.length}) →`,
          on: { click: () => navigateTo('drafts', { draftStatus: 'pending_review' }) },
        }),
      );
    } else if (attentionItems.length > 0) {
      focusSummary = `${attentionItems.length} ${attentionItems.length === 1 ? `${emailNoun} needs` : `${emailsNoun} need`} your attention (${analyzedCount} of ${inboxItems.length} analyzed). Read them below or draft a reply.`;
    } else if (unanalyzedCount > 0) {
      focusSummary = `${inboxItems.length} ${emailsNoun} synced (${analyzedCount} analyzed, ${unanalyzedCount} not analyzed yet). Analyze the next batch so Hazel can surface urgent messages and reply suggestions.`;
    } else if (inboxItems.length > 0) {
      focusSummary = `You are all caught up across ${inboxItems.length} analyzed ${emailsNoun}.`;
    } else {
      focusSummary = 'You are all caught up.';
    }

    if (isLiveGmail && gmailConnected) {
      heroActions.push(
        el('button', {
          className: heroActions.length === 0 ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm',
          type: 'button',
          text: 'Sync Inbox',
          on: {
            click: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Syncing…';
              try {
                const res = await apiPost('/api/inbox/sync', {});
                showFeedback(
                  'success',
                  `Inbox synced (${res.snapshotStatus?.messagesSynced ?? 0} loaded, ${res.snapshotStatus?.messagesAnalyzed ?? 0} analyzed).`,
                );
                await ctx.refreshCurrentView();
              } catch (err) {
                showFeedback('error', err.message);
              } finally {
                btn.disabled = false;
                btn.textContent = 'Sync Inbox';
              }
            },
          },
        }),
      );
    }
    if (unanalyzedCount > 0 && gmailConnected) {
      heroActions.push(
        el('button', {
          className: 'btn btn-secondary btn-sm',
          type: 'button',
          text: `Analyze Next ${Math.min(10, unanalyzedCount)}`,
          on: {
            click: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Analyzing…';
              try {
                const res = await apiPost('/api/inbox/analyze-batch', { limit: 10 });
                showFeedback(
                  res.rateLimited ? 'warning' : 'success',
                  `Analyzed ${res.analyzedCount} emails (${res.remainingUnanalyzed} remaining).`,
                );
                await ctx.refreshCurrentView();
              } catch (err) {
                showFeedback('error', err.message);
              } finally {
                btn.disabled = false;
                btn.textContent = `Analyze Next ${Math.min(10, unanalyzedCount)}`;
              }
            },
          },
        }),
      );
    }
  }

  root.appendChild(
    el(
      'section',
      { className: 'briefing-hero' },
      el(
        'div',
        {},
        el('h2', { className: 'briefing-greeting', text: greetingText }),
        el('p', { className: 'briefing-sub', text: focusSummary }),
      ),
      heroActions.length > 0 ? el('div', { className: 'row-wrap' }, ...heroActions) : null,
    ),
  );

  // 2. Clickable attention summary strip (real local counts only)
  const summaryStrip = el(
    'section',
    { className: 'summary-strip', attrs: { 'aria-label': 'Today priorities summary' } },
    el(
      'button',
      {
        type: 'button',
        className: `summary-tile ${ov.counts.pendingDraftReviews > 0 ? 'summary-tile-attention' : 'summary-tile-positive'}`,
        on: { click: () => navigateTo('drafts', { draftStatus: 'pending_review' }) },
      },
      el('span', { className: 'summary-tile-label', text: 'Suggested Replies' }),
      el('span', { className: 'summary-tile-value', text: String(ov.counts.pendingDraftReviews) }),
      el('span', {
        className: 'summary-tile-note',
        text: ov.counts.pendingDraftReviews > 0 ? 'Waiting for your review' : 'None waiting right now',
      }),
    ),
    el(
      'button',
      {
        type: 'button',
        className: `summary-tile ${securityCount > 0 ? 'summary-tile-danger' : 'summary-tile-attention'}`,
        on: { click: () => navigateTo('inbox', { inboxQuick: 'attention' }) },
      },
      el('span', { className: 'summary-tile-label', text: 'Needs Attention' }),
      el('span', { className: 'summary-tile-value', text: String(attentionItems.length) }),
      el('span', {
        className: 'summary-tile-note',
        text:
          securityCount > 0
            ? `${securityCount} flagged for safety`
            : unanalyzedCount > 0
              ? `${analyzedCount} reviewed • ${unanalyzedCount} waiting`
              : 'Urgent or important emails',
      }),
    ),
    el(
      'button',
      {
        type: 'button',
        className: `summary-tile ${openFollowUpsCount > 0 ? 'summary-tile-brand' : 'summary-tile-positive'}`,
        on: { click: () => navigateTo('followups', { followUpStatus: 'open' }) },
      },
      el('span', { className: 'summary-tile-label', text: 'Open Follow-ups' }),
      el('span', { className: 'summary-tile-value', text: String(openFollowUpsCount) }),
      el('span', {
        className: 'summary-tile-note',
        text: openFollowUpsCount > 0 ? 'Questions, deadlines & requests' : 'All follow-ups completed',
      }),
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'summary-tile summary-tile-positive',
        on: { click: () => navigateTo('drafts', { draftStatus: 'approved' }) },
      },
      el('span', { className: 'summary-tile-label', text: 'Approved Locally' }),
      el('span', { className: 'summary-tile-value', text: String(ov.counts.approvedDrafts) }),
      el('span', { className: 'summary-tile-note', text: 'Saved here — not sent' }),
    ),
  );
  root.appendChild(summaryStrip);

  // 3. Two-column briefing layout
  const leftCol = el('div', { className: 'stack' });
  const rightCol = el('div', { className: 'stack' });

  // 3a. Replies Waiting for Your Review
  const pendingCard = el('section', { className: 'card' });
  pendingCard.appendChild(
    el(
      'div',
      { className: 'card-header' },
      el(
        'div',
        {},
        el('h3', { className: 'card-title', text: 'Replies Waiting for Your Review' }),
        el('p', {
          className: 'card-sub',
          text: 'Hazel prepared these suggested replies. Read each one before approving — nothing is ever sent automatically.',
        }),
      ),
      pendingDrafts.length > 0
        ? el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            text: 'See all replies →',
            on: { click: () => navigateTo('drafts', { draftStatus: 'pending_review' }) },
          })
        : null,
    ),
  );

  if (pendingDrafts.length === 0) {
    const emptyActions = [];
    if (!isLiveGmail) {
      emptyActions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-sm',
          text: 'Prepare Suggested Replies',
          on: {
            click: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Preparing replies…';
              try {
                const res = await apiPost('/api/drafts/generate-inbox', {});
                const heldNote =
                  res.reviewRequired > 0 ? ` (${res.reviewRequired} held back for safety)` : '';
                showFeedback(
                  'success',
                  `Prepared ${res.created} suggested ${res.created === 1 ? 'reply' : 'replies'} for your review${heldNote}. Nothing was sent.`,
                );
                await ctx.refreshCurrentView();
              } catch (err) {
                showFeedback('error', err.message);
              } finally {
                btn.disabled = false;
                btn.textContent = 'Prepare Suggested Replies';
              }
            },
          },
        }),
      );
    }
    emptyActions.push(
      el('button', {
        type: 'button',
        className: isLiveGmail ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm',
        text: 'Open Inbox',
        on: { click: () => navigateTo('inbox') },
      }),
    );

    pendingCard.appendChild(
      emptyState({
        title: 'No replies waiting for your review',
        description: isLiveGmail
          ? 'Open any synced email in Inbox to ask Hazel to summarize it or draft a suggested reply.'
          : 'Ask Hazel to prepare suggested replies from your sample inbox, or open any email in Inbox to draft one yourself.',
        actions: emptyActions,
      }),
    );
  } else {
    const list = el('div', { className: 'stack-sm' });
    for (const d of pendingDrafts.slice(0, 5)) {
      const senderName = resolveSenderName(d.sourceEmailId, d.sourceSenderRedacted);
      list.appendChild(
        el(
          'div',
          { className: 'priority-row priority-row-attention' },
          avatar(senderName),
          el(
            'div',
            { className: 'priority-row-body' },
            el(
              'div',
              { className: 'row-wrap' },
              el('span', { className: 'priority-row-title', text: d.sourceSubjectRedacted }),
              d.currentVersion > 1 ? badge(`Version ${d.currentVersion}`, 'neutral') : null,
              badge('Needs your review', 'attention'),
            ),
            el('div', {
              className: 'priority-row-meta',
              text: `Reply to ${senderName} • Updated ${formatDateTime(d.updatedAt)}`,
            }),
          ),
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            text: 'Review Reply →',
            on: { click: () => navigateTo('drafts', { draftId: d.draftId, draftStatus: 'pending_review' }) },
          }),
        ),
      );
    }
    pendingCard.appendChild(list);
  }
  leftCol.appendChild(pendingCard);

  // 3b. Emails Needing Your Attention
  const attentionCard = el('section', { className: 'card' });
  attentionCard.appendChild(
    el(
      'div',
      { className: 'card-header' },
      el(
        'div',
        {},
        el('h3', { className: 'card-title', text: 'Emails Needing Your Attention' }),
        el('p', {
          className: 'card-sub',
          text: 'Safety warnings, urgent emails, and open questions.',
        }),
      ),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        text: 'Open Inbox →',
        on: { click: () => navigateTo('inbox') },
      }),
    ),
  );

  const highlightPool = attentionItems.length > 0 ? attentionItems : followUpItems;
  if (highlightPool.length === 0) {
    attentionCard.appendChild(
      emptyState({
        title: unanalyzedCount > 0 ? `${unanalyzedCount} emails have not been analyzed yet` : 'No urgent emails right now',
        description:
          unanalyzedCount > 0
            ? `Hazel has analyzed ${analyzedCount} of ${inboxItems.length} synced emails so far. Analyze the next batch to find urgent requests and pending replies.`
            : `None of your ${analyzedCount} analyzed ${emailsNoun} need urgent attention at the moment.`,
        actions:
          unanalyzedCount > 0
            ? [
                el('button', {
                  type: 'button',
                  className: 'btn btn-primary btn-sm',
                  text: `Analyze Next ${Math.min(10, unanalyzedCount)} Emails`,
                  on: {
                    click: async (e) => {
                      const btn = e.currentTarget;
                      btn.disabled = true;
                      btn.textContent = 'Analyzing…';
                      try {
                        const res = await apiPost('/api/inbox/analyze-batch', { limit: 10 });
                        showFeedback('success', `Analyzed ${res.analyzedCount} emails (${res.remainingUnanalyzed} remaining).`);
                        await ctx.refreshCurrentView();
                      } catch (err) {
                        showFeedback('error', err.message);
                        btn.disabled = false;
                        btn.textContent = `Analyze Next ${Math.min(10, unanalyzedCount)} Emails`;
                      }
                    },
                  },
                }),
              ]
            : [],
      }),
    );
  } else {
    const list = el('div', { className: 'stack-sm' });
    for (const item of highlightPool.slice(0, 6)) {
      const sender = parseSender(item.from);
      const isSecurity = item.securityWarnings.length > 0;
      const prio = formatPriority(item.ai.priority);
      const actionInfo = formatRecommendedAction(item.ai.suggestedNextAction);

      const actionButtons = [
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-xs',
          text: isSecurity ? 'Inspect Warning' : 'Read',
          on: { click: () => navigateTo('inbox', { messageId: item.id }) },
        }),
      ];

      if (!isSecurity) {
        if (item.draft) {
          actionButtons.push(
            el('button', {
              type: 'button',
              className: 'btn btn-primary btn-xs',
              text: item.draft.status === 'pending_review' ? 'Review Reply' : 'View Reply',
              on: {
                click: () =>
                  navigateTo('drafts', { draftId: item.draft.draftId, draftStatus: item.draft.status }),
              },
            }),
          );
        } else if (item.ai.suggestedNextAction === 'reply_needed' || item.ai.suggestedNextAction === 'follow_up_later') {
          actionButtons.push(
            el('button', {
              type: 'button',
              className: 'btn btn-primary btn-xs',
              text: 'Draft Reply',
              on: {
                click: async (e) => {
                  const btn = e.currentTarget;
                  btn.disabled = true;
                  btn.textContent = 'Writing reply…';
                  try {
                    const out = await apiPost('/api/drafts/generate', { messageId: item.id });
                    if (out.outcome === 'created' || out.outcome === 'duplicate') {
                      showFeedback(
                        'success',
                        'Suggested reply is ready for your review. Approving saves it locally and never sends an email.',
                      );
                      navigateTo('drafts', {
                        draftId: out.bundle.draft.draftId,
                        draftStatus: out.bundle.draft.status,
                      });
                    } else if (out.outcome === 'review_required') {
                      showFeedback('warning', `Held back for your review: ${(out.reasons || []).join(' ')}`);
                      navigateTo('inbox', { messageId: item.id });
                    } else {
                      showFeedback('error', out.error || 'Could not write a suggested reply.');
                    }
                  } catch (err) {
                    showFeedback('error', err.message);
                  } finally {
                    btn.disabled = false;
                    btn.textContent = 'Draft Reply';
                  }
                },
              },
            }),
          );
        }
      }

      list.appendChild(
        el(
          'div',
          {
            className: isSecurity
              ? 'priority-row priority-row-danger'
              : item.ai.priority === 'critical' || item.ai.priority === 'high'
                ? 'priority-row priority-row-attention'
                : 'priority-row',
          },
          avatar(sender.name, isSecurity),
          el(
            'div',
            { className: 'priority-row-body' },
            el(
              'div',
              { className: 'row-wrap' },
              el('span', { className: 'priority-row-title', text: item.subject }),
              isSecurity ? badge('Suspicious content', 'danger', 'shield') : null,
              !isSecurity && (item.ai.priority === 'critical' || item.ai.priority === 'high')
                ? badge(prio.label, prio.tone)
                : null,
              !isSecurity && (item.deadlines || []).length > 0
                ? badge(item.deadlines[0], 'attention')
                : !isSecurity && item.questionCount > 0
                  ? badge(`${item.questionCount} ${item.questionCount === 1 ? 'question' : 'questions'}`, 'info')
                  : !isSecurity
                    ? badge(actionInfo.label, actionInfo.tone)
                    : null,
            ),
            el('div', {
              className: 'priority-row-meta',
              text: `${sender.name}${!isSecurity ? ` • ${formatCategory(item.ai.category)}` : ''} • ${formatShortDate(item.receivedAt)}`,
            }),
            el('div', {
              className: 'priority-row-excerpt',
              text: formatEmailSummaryForUser(item.ai.summary || item.preview, isSecurity),
            }),
          ),
          el('div', { className: 'row-wrap' }, ...actionButtons),
        ),
      );
    }
    attentionCard.appendChild(list);
  }
  leftCol.appendChild(attentionCard);

  // 3c. Right rail: Open Follow-ups (live commitments & unanswered questions)
  const followUpCard = el('section', { className: 'card card-compact stack-sm' });
  followUpCard.appendChild(
    el(
      'div',
      { className: 'card-header' },
      el(
        'div',
        {},
        el('h3', { className: 'card-title', text: 'Open Follow-ups' }),
        el('p', { className: 'card-sub', text: 'Questions, deadlines, and commitments to close.' }),
      ),
      openFollowUpsList.length > 0
        ? el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            text: 'See all →',
            on: { click: () => navigateTo('followups', { followUpStatus: 'open' }) },
          })
        : null,
    ),
  );

  if (openFollowUpsList.length === 0) {
    followUpCard.appendChild(
      el('p', {
        className: 'card-sub',
        text: 'All caught up — no open follow-ups right now.',
      }),
    );
  } else {
    const fuList = el('div', { className: 'stack-sm' });
    for (const fu of openFollowUpsList.slice(0, 4)) {
      const fuSender = parseSender(fu.from);
      fuList.appendChild(
        el(
          'div',
          { className: 'priority-row' },
          el(
            'div',
            { className: 'priority-row-body' },
            el('div', { className: 'priority-row-title', text: fu.subject }),
            el('div', {
              className: 'priority-row-meta',
              text: `${fuSender.name}${(fu.deadlines || []).length > 0 ? ` • ${fu.deadlines[0]}` : ''}`,
            }),
          ),
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            text: 'Open',
            on: { click: () => navigateTo('inbox', { messageId: fu.messageId }) },
          }),
        ),
      );
    }
    followUpCard.appendChild(fuList);
  }
  rightCol.appendChild(followUpCard);

  // 3d. Right rail: Recent Activity (user decisions & meaningful milestones only — never internal telemetry)
  const activityCard = el('section', { className: 'card card-compact stack-sm' });
  activityCard.appendChild(
    el(
      'div',
      { className: 'card-header' },
      el(
        'div',
        {},
        el('h3', { className: 'card-title', text: 'Recent Activity' }),
        el('p', { className: 'card-sub', text: 'Your latest completed work and decisions.' }),
      ),
    ),
  );

  const meaningfulEvents = (ov.recentActivity || []).filter((ev) => !isRoutinePlumbingEvent(ev.eventType));
  const feed = el('div', { className: 'stack-sm' });
  if (recentDecisions.length > 0) {
    for (const dec of recentDecisions.slice(0, 4)) {
      const info = formatDecision(dec.decision);
      const senderName = resolveSenderName(dec.sourceEmailId, dec.sourceSenderRedacted);
      feed.appendChild(
        el(
          'div',
          { className: 'priority-row' },
          el(
            'div',
            { className: 'priority-row-body' },
            el(
              'div',
              { className: 'row-wrap' },
              badge(info.label, info.tone),
              el('span', { className: 'priority-row-meta', text: formatDateTime(dec.decidedAt) }),
            ),
            el('div', {
              className: 'priority-row-title',
              text: `${dec.actor} ${info.verb} a reply to ${senderName}`,
            }),
            el('div', { className: 'priority-row-meta', text: dec.sourceSubjectRedacted }),
          ),
        ),
      );
    }
  } else if (meaningfulEvents.length > 0) {
    for (const ev of meaningfulEvents.slice(0, 4)) {
      const info = formatAuditEvent(ev.eventType);
      feed.appendChild(
        el(
          'div',
          { className: 'priority-row' },
          el(
            'div',
            { className: 'priority-row-body' },
            el(
              'div',
              { className: 'row-wrap' },
              badge(info.title, info.tone),
              el('span', { className: 'priority-row-meta', text: formatDateTime(ev.timestamp || ev.createdAt) }),
            ),
          ),
        ),
      );
    }
  } else {
    feed.appendChild(
      el('p', {
        className: 'card-sub',
        text: 'No activity yet. Review a suggested reply or complete a follow-up to see your recent work here.',
      }),
    );
  }

  activityCard.appendChild(feed);
  activityCard.appendChild(
    el(
      'div',
      { className: 'row-wrap' },
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        text: 'View Activity →',
        on: { click: () => navigateTo('activity') },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        text: 'Security →',
        on: { click: () => navigateTo('security') },
      }),
    ),
  );
  rightCol.appendChild(activityCard);

  // 3d. Right rail: Practice Mode / Gmail Connection & Safety Status (plain language)
  const isMockInbox = !isLiveGmail;
  const aiStatus = ov.aiStatus;
  const aiTone =
    aiStatus?.connectivityState === 'connected_verified'
      ? 'positive'
      : aiStatus?.connectivityState === 'error'
        ? 'danger'
        : 'attention';
  const lastSyncLabel = ov.snapshotStatus?.lastSyncedAt
    ? formatDateTime(ov.snapshotStatus.lastSyncedAt)
    : 'Not synced yet';

  const statusCard = el(
    'section',
    { className: 'card card-compact stack-sm' },
    el('h3', { className: 'card-title', text: isMockInbox ? 'Practice Mode Status' : 'Connection & Safety' }),
    el('p', {
      className: 'card-sub',
      text: isMockInbox
        ? 'You are working with offline sample emails. Your real inbox is untouched.'
        : gmailConnected
          ? 'Connected to Gmail with strictly read-only permission. Hazel never sends or changes emails.'
          : 'Live Gmail mode is enabled. Open Settings to connect your Google account.',
    }),
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'Inbox source' }),
      el('dd', {
        text: isMockInbox
          ? `Sample emails (${ov.counts.totalMockEmails})`
          : gmailConnected
            ? `${ov.gmailAuth?.accountEmailMasked || 'Connected Gmail'} (${ov.counts.totalMockEmails})`
            : 'Gmail (not connected)',
      }),
      el('dt', { text: 'Last synced' }),
      el('dd', { text: lastSyncLabel }),
      el('dt', { text: 'Reply assistant' }),
      el('dd', {}, badge(aiStatus?.statusLabel || 'Offline practice mode', aiTone)),
      el('dt', { text: 'Email sending' }),
      el('dd', {}, badge('Off — never sends', 'positive')),
    ),
    el(
      'div',
      { className: 'row-wrap' },
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-xs',
        text: isLiveGmail && !gmailConnected ? 'Connect Gmail' : 'Settings',
        on: { click: () => navigateTo('settings') },
      }),
      !isLiveGmail || gmailConnected
        ? el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            text: isLiveGmail ? 'Sync Inbox' : 'Refresh Sample Inbox',
            on: {
              click: async (e) => {
                const btn = e.currentTarget;
                btn.disabled = true;
                btn.textContent = isLiveGmail ? 'Syncing…' : 'Refreshing…';
                try {
                  const res = await apiPost('/api/inbox/sync', {});
                  const r = res.syncResult;
                  showFeedback(
                    'success',
                    isLiveGmail
                      ? `Gmail inbox synced: ${res.snapshotStatus?.messagesSynced ?? r.messagesProcessed} emails available (read-only).`
                      : `Sample inbox checked: ${r.messagesProcessed} newly processed, ${r.duplicatesSkipped} already up to date. Nothing was sent.`,
                  );
                  await ctx.refreshCurrentView();
                } catch (err) {
                  showFeedback('error', err.message);
                } finally {
                  btn.disabled = false;
                  btn.textContent = isLiveGmail ? 'Sync Inbox' : 'Refresh Sample Inbox';
                }
              },
            },
          })
        : null,
    ),
  );
  rightCol.appendChild(statusCard);

  root.appendChild(el('div', { className: 'myday-grid' }, leftCol, rightCol));
  container.appendChild(root);
}
