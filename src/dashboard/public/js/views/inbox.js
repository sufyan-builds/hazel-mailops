/**
 * Inbox view — Flicker-free conversation queue + calm reading pane with thread context,
 * plain-language AI guidance, security callouts, and 1-click draft handoff.
 */
import { apiGet, apiPost } from '../api.js';
import { avatar, badge, disclosure, emptyState, showFeedback, skeletonPane } from '../components.js';
import {
  formatCategory,
  formatConfidenceBand,
  formatDraftStatus,
  formatEmailSummaryForUser,
  formatIntent,
  formatPolicyVerdict,
  formatPriority,
  formatRecommendedAction,
  formatReviewNoteForUser,
} from '../copy.js';
import { clearNode, el, formatDateTime, formatShortDate, parseSender, svgIcon } from '../dom.js';
import { buildHash, navigateTo, state } from '../state.js';

let activeInboxCtx = null;
let inboxSplitEl = null;
let inboxQueueEl = null;
let inboxDetailEl = null;
let inboxDetailSeq = 0;
let inboxIsLiveGmail = false;

const FRIENDLY_GMAIL_LABELS = {
  INBOX: 'Inbox',
  SENT: 'Sent',
  STARRED: 'Starred',
  IMPORTANT: 'Important',
  CATEGORY_PERSONAL: 'Primary',
  CATEGORY_UPDATES: 'Updates',
  CATEGORY_PROMOTIONS: 'Promotions',
  CATEGORY_SOCIAL: 'Social',
  CATEGORY_FORUMS: 'Forums',
};

function formatGmailLabelsForUser(labels = []) {
  const out = [];
  for (const raw of labels) {
    if (raw === 'UNREAD') continue;
    const mapped = FRIENDLY_GMAIL_LABELS[raw];
    if (mapped && !out.includes(mapped)) out.push(mapped);
  }
  return out;
}

function matchesQuickFilter(item, quick) {
  if (quick === 'unread') {
    return Boolean(item.isUnread);
  }
  if (quick === 'attention') {
    return (
      item.securityWarnings.length > 0 ||
      item.ai.priority === 'critical' ||
      item.ai.priority === 'high' ||
      item.ai.reviewRequired
    );
  }
  if (quick === 'reply') {
    return (
      item.securityWarnings.length === 0 &&
      (item.hasFollowUp || item.ai.suggestedNextAction === 'reply_needed' || item.ai.suggestedNextAction === 'follow_up_later')
    );
  }
  if (quick === 'security') {
    return item.securityWarnings.length > 0;
  }
  return true;
}

function updateSelectedQueueHighlight(messageId) {
  if (!inboxQueueEl) return;
  for (const btn of inboxQueueEl.querySelectorAll('.queue-item')) {
    const isSel = btn.dataset.messageId === messageId;
    btn.classList.toggle('selected', isSel);
    if (isSel) btn.setAttribute('aria-current', 'true');
    else btn.removeAttribute('aria-current');
  }
}

export function isInboxMounted() {
  return Boolean(inboxSplitEl && inboxDetailEl && document.body.contains(inboxSplitEl));
}

export async function selectInboxMessageInPlace(messageId) {
  if (!isInboxMounted()) return false;
  state.selectedMessageId = messageId;
  updateSelectedQueueHighlight(messageId);

  if (messageId) {
    inboxSplitEl.classList.toggle('mobile-detail-open', state.mobileDetailOpen);
    await loadMessageDetail(messageId, inboxDetailEl);
  } else {
    inboxSplitEl.classList.remove('mobile-detail-open');
    clearNode(inboxDetailEl);
    inboxDetailEl.appendChild(
      emptyState({
        title: 'Choose an email to read',
        description: 'Pick any sample email from the list to read it, see what Hazel noticed, and draft a reply.',
      }),
    );
  }
  return true;
}

async function loadMessageDetail(messageId, detailPane) {
  const reqId = ++inboxDetailSeq;
  clearNode(detailPane);
  detailPane.appendChild(skeletonPane());

  let data;
  try {
    data = await apiGet(`/api/inbox/${encodeURIComponent(messageId)}`);
  } catch (err) {
    if (reqId !== inboxDetailSeq) return;
    clearNode(detailPane);
    detailPane.appendChild(
      emptyState({
        title: 'Conversation unavailable',
        description: err.message,
      }),
    );
    return;
  }

  if (reqId !== inboxDetailSeq) return;
  clearNode(detailPane);

  const msg = data.message;
  const sender = parseSender(msg.from);
  const warnings = data.securityWarnings || [];
  const isSecurity = warnings.length > 0;
  const isAnalyzed = data.analyzed !== false;
  const intel = data.intelligence;
  const hasResult = isAnalyzed && (intel.status === 'ok' || intel.status === 'needs_review');
  const result = hasResult ? intel.result : null;

  const card = el('article', { className: 'card stack' });

  // Mobile back bar
  card.appendChild(
    el('button', {
      type: 'button',
      className: 'btn btn-ghost btn-xs mobile-back-btn',
      text: '← Back to Inbox',
      on: {
        click: () => {
          state.mobileDetailOpen = false;
          if (inboxSplitEl) inboxSplitEl.classList.remove('mobile-detail-open');
        },
      },
    }),
  );

  // Header & Primary CTA
  let primaryCta;
  if (data.draft) {
    const versionSuffix = data.draft.currentVersion > 1 ? ` (Version ${data.draft.currentVersion})` : '';
    primaryCta = el('button', {
      type: 'button',
      className: 'btn btn-primary btn-sm',
      text:
        data.draft.status === 'pending_review'
          ? `Review Suggested Reply${versionSuffix}`
          : data.draft.status === 'approved'
            ? 'View Approved Reply'
            : `Open Reply (${formatDraftStatus(data.draft.status).label})`,
      on: {
        click: () =>
          navigateTo('drafts', {
            draftId: data.draft.draftId,
            draftStatus: data.draft.status,
          }),
      },
    });
  } else if (isSecurity) {
    primaryCta = badge('Reply blocked for safety', 'danger', 'shield');
  } else {
    primaryCta = el('button', {
      type: 'button',
      className: 'btn btn-primary btn-sm',
      text: 'Draft a Reply',
      on: {
        click: async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          btn.textContent = 'Writing reply…';
          try {
            const out = await apiPost('/api/drafts/generate', { messageId: msg.id });
            if (out.outcome === 'created' || out.outcome === 'duplicate') {
              showFeedback(
                'success',
                'Suggested reply is ready for your review. Approving saves it locally — no email is sent.',
              );
              navigateTo('drafts', {
                draftId: out.bundle.draft.draftId,
                draftStatus: out.bundle.draft.status,
              });
            } else if (out.outcome === 'review_required') {
              showFeedback('warning', `Held back for your review: ${(out.reasons || []).join(' ')}`);
              await loadMessageDetail(msg.id, detailPane);
            } else {
              showFeedback('error', out.error || 'Could not write a suggested reply.');
            }
          } catch (err) {
            showFeedback('error', err.message);
          } finally {
            btn.disabled = false;
            btn.textContent = 'Draft a Reply';
          }
        },
      },
    });
  }

  const headerRow = el(
    'div',
    { className: 'card-header' },
    el(
      'div',
      { className: 'stack-sm' },
      el(
        'div',
        { className: 'row-wrap' },
        el('h3', { className: 'card-title', text: msg.subject }),
        msg.isUnread ? badge('Unread', 'brand') : badge('Read', 'neutral'),
        ...formatGmailLabelsForUser(msg.labels).map((lbl) => badge(lbl, 'neutral')),
      ),
      el(
        'div',
        { className: 'row-wrap' },
        avatar(sender.name, isSecurity),
        el(
          'div',
          {},
          el('div', { className: 'priority-row-title', text: sender.name }),
          el('div', {
            className: 'priority-row-meta',
            text: `From: ${sender.email} • Received ${formatDateTime(msg.receivedAt)}`,
          }),
          (msg.to || []).length > 0
            ? el('div', {
                className: 'priority-row-meta',
                text: `To: ${msg.to.join(', ')}${(msg.cc || []).length > 0 ? ` • Cc: ${msg.cc.join(', ')}` : ''}`,
              })
            : null,
        ),
      ),
    ),
    el('div', { className: 'row-wrap' }, primaryCta),
  );
  card.appendChild(headerRow);

  // Attachment chips (never downloaded)
  if ((msg.attachments || []).length > 0) {
    const attRow = el('div', { className: 'row-wrap' });
    for (const att of msg.attachments) {
      const kb = typeof att.size === 'number' ? `${Math.max(1, Math.round(att.size / 1024))} KB` : '';
      attRow.appendChild(
        badge(`${att.filename}${kb ? ` (${kb})` : ''} • file info only`, 'neutral', 'paperclip'),
      );
    }
    card.appendChild(attRow);
  }

  // Crimson Security Alert if suspicious instructions detected
  if (isSecurity) {
    const sigList = el('ul', {});
    for (const sig of warnings) sigList.appendChild(el('li', { text: sig }));
    card.appendChild(
      el(
        'div',
        { className: 'alert alert-error', attrs: { role: 'alert' } },
        el(
          'div',
          { className: 'alert-content' },
          el('strong', { text: 'Suspicious instructions found — automatic replies blocked' }),
          el('span', {
            text: 'This email appears to contain hidden commands trying to change how Hazel behaves. Hazel blocked automatic replies so you can inspect it safely.',
          }),
          disclosure(`View technical safety details (${warnings.length})`, [sigList]),
        ),
      ),
    );
  }

  // Calm Hazel Summary Callout (clearly separated from verified email facts)
  const summaryBox = el('section', { className: 'summary-callout', attrs: { 'aria-label': 'What Hazel found' } });

  if (!isAnalyzed && !isSecurity) {
    summaryBox.appendChild(
      el(
        'div',
        { className: 'row-between' },
        el('strong', { text: 'Understand this email with Hazel' }),
        el('span', { className: 'priority-row-meta', text: 'Runs only when you ask' }),
      ),
    );
    summaryBox.appendChild(
      el('div', {
        text: 'Hazel has not analyzed this email yet. Click below to get a plain-language summary, priority, and suggested next step.',
      }),
    );
    summaryBox.appendChild(
      el(
        'div',
        { className: 'row-wrap' },
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-xs',
          text: 'Analyze This Email',
          on: {
            click: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Analyzing…';
              try {
                await apiPost(`/api/inbox/${encodeURIComponent(msg.id)}/analyze`, {});
                showFeedback('success', 'Hazel finished analyzing this email. Recommendations are advisory only.');
                await loadMessageDetail(msg.id, detailPane);
              } catch (err) {
                showFeedback('error', err.message);
                btn.disabled = false;
                btn.textContent = 'Analyze This Email';
              }
            },
          },
        }),
      ),
    );
  } else {
    const pillRow = el('div', { className: 'row-wrap' });
    if (result) {
      const prio = formatPriority(result.priority);
      const act = formatRecommendedAction(result.suggestedNextAction);
      const conf = formatConfidenceBand(result.confidence, intel.reviewRequired);
      pillRow.appendChild(badge(formatCategory(result.category), 'brand'));
      if (result.priority === 'critical' || result.priority === 'high') {
        pillRow.appendChild(badge(prio.label, prio.tone));
      }
      pillRow.appendChild(badge(formatIntent(result.intent), 'neutral'));
      pillRow.appendChild(badge(act.label, act.tone));
      if (conf.tone === 'attention') {
        pillRow.appendChild(badge(conf.label, conf.tone));
      }
    } else {
      pillRow.appendChild(badge('Needs your review', 'attention'));
    }

    summaryBox.appendChild(
      el(
        'div',
        { className: 'row-between' },
        el('strong', { text: 'What Hazel found (AI suggestion)' }),
        el('span', { className: 'priority-row-meta', text: 'Suggestion only — you decide what to do' }),
      ),
    );
    summaryBox.appendChild(pillRow);
    summaryBox.appendChild(
      el('div', {
        text: isSecurity
          ? formatEmailSummaryForUser('', true)
          : result
            ? result.summary
            : (intel.reviewReasons || []).map(formatReviewNoteForUser).filter(Boolean).join(' ') ||
              'Please read this email directly before taking action.',
      }),
    );

    if (result && result.priorityReason) {
      summaryBox.appendChild(el('div', { className: 'priority-row-meta', text: `Why it matters: ${result.priorityReason}` }));
    }

    if (result?.suggestedResponse?.body && !isSecurity && !data.draft) {
      summaryBox.appendChild(
        el(
          'div',
          { className: 'checklist-callout' },
          el('strong', { text: 'Suggested reply idea (advisory draft preview — never sent automatically)' }),
          el('div', { className: 'priority-row-meta', text: result.suggestedResponse.body.slice(0, 280) }),
        ),
      );
    }

    const missingItems = [
      ...(result?.uncertainty?.missingContext || []),
      ...(result?.suggestedResponse?.missingInformation || []),
    ].filter((v, idx, arr) => v && arr.indexOf(v) === idx);

    if (missingItems.length > 0) {
      const ul = el('ul', {});
      for (const m of missingItems) ul.appendChild(el('li', { text: m }));
      summaryBox.appendChild(
        el('div', { className: 'checklist-callout' }, el('strong', { text: 'Details to check before replying' }), ul),
      );
    }

    const signals = data.extractedSignals;
    if (signals && !isSecurity) {
      if (signals.threadSummary) {
        summaryBox.appendChild(
          el('div', { className: 'priority-row-meta', text: `Thread overview: ${signals.threadSummary}` }),
        );
      }

      if ((signals.deadlines || []).length > 0 || (signals.commitments || []).length > 0) {
        const signalPills = el('div', { className: 'row-wrap' });
        for (const dl of signals.deadlines || []) {
          signalPills.appendChild(badge(`Timing: ${dl}`, 'attention'));
        }
        for (const cm of (signals.commitments || []).slice(0, 3)) {
          signalPills.appendChild(badge(cm, 'info'));
        }
        summaryBox.appendChild(signalPills);
      }

      if ((signals.questionsAsked || []).length > 0) {
        const qUl = el('ul', {});
        for (const q of signals.questionsAsked) qUl.appendChild(el('li', { text: q }));
        summaryBox.appendChild(
          el(
            'div',
            { className: 'checklist-callout' },
            el('strong', {
              text:
                signals.questionsAsked.length === 1
                  ? 'Question asked in this email'
                  : `${signals.questionsAsked.length} questions asked in this email`,
            }),
            qUl,
          ),
        );
      }

      // Grounded Follow-Up status bar (persisted locally via Gatekeeper)
      const fuState = data.followUpState;
      const effFuStatus = fuState?.status ?? (signals.needsFollowUp ? 'open' : null);
      if (effFuStatus) {
        const fuRow = el('div', { className: 'row-between' });
        fuRow.appendChild(
          el(
            'div',
            { className: 'row-wrap' },
            badge(
              effFuStatus === 'completed'
                ? 'Follow-up done'
                : effFuStatus === 'dismissed'
                  ? 'Follow-up dismissed'
                  : 'Follow-up open',
              effFuStatus === 'completed' ? 'positive' : effFuStatus === 'open' ? 'attention' : 'neutral',
            ),
            el('span', {
              className: 'priority-row-meta',
              text: signals.followUpReason || 'Tracked locally in Follow-Ups.',
            }),
          ),
        );
        const toggleStatus = effFuStatus === 'open' ? 'completed' : 'open';
        fuRow.appendChild(
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            text: effFuStatus === 'open' ? 'Mark Follow-Up Done' : 'Reopen Follow-Up',
            on: {
              click: async (e) => {
                const btn = e.currentTarget;
                btn.disabled = true;
                try {
                  await apiPost(`/api/followups/${encodeURIComponent(msg.id)}/status`, {
                    status: toggleStatus,
                    ...(state.reviewerName ? { actor: state.reviewerName } : {}),
                  });
                  showFeedback(
                    'success',
                    toggleStatus === 'completed' ? 'Follow-up marked done locally.' : 'Follow-up reopened.',
                  );
                  await loadMessageDetail(msg.id, detailPane);
                  if (activeInboxCtx?.refreshCurrentView) {
                    /* update sidebar badges asynchronously */
                    apiGet('/api/overview').then((ov) => activeInboxCtx.updateShellMeta?.(ov)).catch(() => {});
                  }
                } catch (err) {
                  showFeedback('error', err.message);
                  btn.disabled = false;
                }
              },
            },
          }),
        );
        summaryBox.appendChild(fuRow);
      }
    }

    // Transparent governance boundary line (HazelJS Gatekeeper preview)
    if (data.gatekeeperPreview) {
      const gk = data.gatekeeperPreview;
      const gkTone = gk.outcome === 'deny' ? 'danger' : gk.outcome === 'require_approval' ? 'attention' : 'positive';
      const gkLabel =
        gk.outcome === 'deny'
          ? 'Gatekeeper: Blocked'
          : gk.outcome === 'require_approval'
            ? 'Gatekeeper: Approval required'
            : 'Gatekeeper: Local draft permitted (your approval required)';
      summaryBox.appendChild(
        el(
          'div',
          { className: 'row-wrap' },
          badge(gkLabel, gkTone, 'shield'),
          el('span', {
            className: 'priority-row-meta',
            text: 'Gmail is read-only — emails are never sent automatically.',
          }),
        ),
      );
    }
  }
  card.appendChild(summaryBox);

  // Related Local History (powered by @hazeljs/rag BM25 over safe non-injected local messages)
  const related = data.relatedContext || [];
  if (related.length > 0 && !isSecurity) {
    const relCard = el('section', { className: 'card card-compact stack-sm', attrs: { 'aria-label': 'Related local history' } });
    relCard.appendChild(
      el(
        'div',
        { className: 'row-between' },
        el('strong', { text: `Related local context (${related.length})` }),
        el('span', { className: 'priority-row-meta', text: 'Retrieved locally via HazelJS RAG • Reference only' }),
      ),
    );
    for (const rel of related) {
      const relSender = parseSender(rel.from);
      relCard.appendChild(
        el(
          'div',
          { className: 'thread-card stack-sm' },
          el(
            'div',
            { className: 'row-between' },
            el(
              'div',
              { className: 'row-wrap' },
              el('strong', { text: rel.subject }),
              badge(rel.matchType === 'same_thread' ? 'Same thread' : 'Related history', 'info'),
            ),
            el('button', {
              type: 'button',
              className: 'btn btn-ghost btn-xs',
              text: 'Open →',
              on: { click: () => navigateTo('inbox', { messageId: rel.messageId }) },
            }),
          ),
          el('div', {
            className: 'priority-row-meta',
            text: `${relSender.name} • ${formatShortDate(rel.receivedAt)}`,
          }),
          el('div', { className: 'priority-row-excerpt', text: rel.snippet }),
        ),
      );
    }
    card.appendChild(relCard);
  }

  // Conversation Thread (chronological — verified email content)
  const threadMsgs = data.threadMessages && data.threadMessages.length > 0 ? data.threadMessages : [msg];
  const threadSection = el('section', { className: 'stack-sm' });
  const threadHeaderRight = el(
    'div',
    { className: 'row-wrap' },
    el('span', { className: 'priority-row-meta', text: 'Original email • Read-only' }),
  );
  if (inboxIsLiveGmail) {
    threadHeaderRight.appendChild(
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        text: 'Load full thread',
        on: {
          click: async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = 'Loading thread…';
            try {
              await apiPost(`/api/inbox/${encodeURIComponent(msg.id)}/thread`, {});
              await loadMessageDetail(msg.id, detailPane);
            } catch (err) {
              showFeedback('error', err.message);
              btn.disabled = false;
              btn.textContent = 'Load full thread';
            }
          },
        },
      }),
    );
  }
  threadSection.appendChild(
    el(
      'div',
      { className: 'row-between' },
      el('h4', {
        className: 'card-title',
        text: threadMsgs.length > 1 ? `Conversation (${threadMsgs.length} messages)` : 'Email message',
      }),
      threadHeaderRight,
    ),
  );

  for (const tm of threadMsgs) {
    const tmSender = parseSender(tm.from);
    const isCurrent = tm.id === msg.id;
    threadSection.appendChild(
      el(
        'div',
        { className: 'thread-card' },
        el(
          'div',
          { className: 'row-between' },
          el(
            'div',
            { className: 'row-wrap' },
            el('strong', { text: tmSender.name }),
            el('span', { className: 'priority-row-meta', text: tmSender.email }),
            isCurrent && threadMsgs.length > 1 ? badge('Current message', 'brand') : null,
          ),
          el('span', { className: 'priority-row-meta', text: formatDateTime(tm.receivedAt) }),
        ),
        el('div', { className: 'prose-box', text: tm.body }),
      ),
    );
  }
  card.appendChild(threadSection);

  // Collapsed Advanced Details (internal identifiers & safety check code)
  const policyInfo = formatPolicyVerdict(data.policyPreview?.verdict);
  card.appendChild(
    disclosure('Advanced details', [
      el(
        'dl',
        { className: 'meta-dl' },
        el('dt', { text: 'Message ID' }),
        el('dd', { className: 'mono', text: msg.id }),
        el('dt', { text: 'Thread ID' }),
        el('dd', { className: 'mono', text: msg.threadId }),
        el('dt', { text: 'Message format' }),
        el('dd', { text: `${msg.bodyFormat}${msg.bodyTruncated ? ' (shortened to safe limit)' : ''}` }),
        el('dt', { text: 'Safety check' }),
        el('dd', {}, badge(policyInfo.label, policyInfo.tone), ' ', el('span', { className: 'mono', text: `(${data.policyPreview?.verdict || 'unknown'})` })),
        el('dt', { text: 'Gatekeeper preview' }),
        el('dd', {
          className: 'mono',
          text: data.gatekeeperPreview
            ? `${data.gatekeeperPreview.toolName} -> ${data.gatekeeperPreview.outcome} [${(data.gatekeeperPreview.policyIds || []).join(', ') || 'default'}]`
            : '—',
        }),
        el('dt', { text: 'Safety note' }),
        el('dd', { text: data.policyPreview?.reason || '—' }),
        el('dt', { text: 'Local record' }),
        el('dd', { text: data.processingRecord ? data.processingRecord.status : 'Not checked yet' }),
      ),
    ]),
  );

  detailPane.appendChild(card);
}

export async function renderInbox(container, ctx, targetMessageId = null) {
  activeInboxCtx = ctx;
  if (targetMessageId) {
    state.selectedMessageId = targetMessageId;
  }

  const params = new URLSearchParams();
  if (state.inboxFilter.q) params.set('q', state.inboxFilter.q);
  if (state.inboxFilter.category !== 'all') params.set('category', state.inboxFilter.category);
  if (state.inboxFilter.priority !== 'all') params.set('priority', state.inboxFilter.priority);

  const [data, ov] = await Promise.all([
    apiGet(`/api/inbox?${params.toString()}`),
    apiGet('/api/overview'),
  ]);
  if (ctx?.updateShellMeta) ctx.updateShellMeta(ov);

  const isLiveGmail = ov.mode?.gmailMode === 'live';
  const gmailConnected = isLiveGmail && ov.gmailAuth?.state === 'authenticated';
  inboxIsLiveGmail = isLiveGmail;

  const allReturned = data.items || [];
  const items = allReturned.filter((item) => matchesQuickFilter(item, state.inboxFilter.quick));

  clearNode(container);
  const root = el('div', { className: 'stack' });

  // Live Gmail sync & coverage bar so users always know scope and can sync or analyze in 1 click
  if (isLiveGmail) {
    const syncedCount = ov.counts?.totalMockEmails ?? allReturned.length;
    const analyzedCount = ov.counts?.analyzedEmails ?? 0;
    const unanalyzedCount = ov.counts?.unanalyzedEmails ?? 0;
    const totalGmail = ov.mailbox?.messagesTotal ?? 0;
    const hasMore = Boolean(ov.snapshotStatus?.nextPageToken);
    const scopeText = gmailConnected
      ? `${ov.snapshotStatus?.scopeLabel || 'Recent Inbox (INBOX)'}: ${syncedCount} synced${totalGmail > syncedCount ? ` of ${totalGmail.toLocaleString()} in Gmail` : ''} • ${analyzedCount} analyzed${unanalyzedCount > 0 ? ` (${unanalyzedCount} waiting)` : ''}`
      : 'Gmail is not connected yet. Open Settings to connect your account (read-only).';

    const syncBarActions = el('div', { className: 'row-wrap' });
    if (!gmailConnected) {
      syncBarActions.appendChild(
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-xs',
          text: 'Connect Gmail →',
          on: { click: () => navigateTo('settings') },
        }),
      );
    } else {
      syncBarActions.appendChild(
        el('button', {
          id: 'inbox-sync-btn',
          type: 'button',
          className: 'btn btn-primary btn-xs',
          text: 'Sync Inbox',
          on: {
            click: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Syncing & analyzing…';
              try {
                const res = await apiPost('/api/inbox/sync', {});
                const snap = res.snapshotStatus;
                showFeedback(
                  'success',
                  `Synced Inbox (${snap?.messagesSynced ?? 0} emails loaded, ${snap?.messagesAnalyzed ?? 0} analyzed). Read-only — nothing sent.`,
                );
                await renderInbox(container, ctx, null);
              } catch (err) {
                showFeedback('error', err.message);
                btn.disabled = false;
                btn.textContent = 'Sync Inbox';
              }
            },
          },
        }),
      );
      if (unanalyzedCount > 0) {
        syncBarActions.appendChild(
          el('button', {
            id: 'inbox-analyze-batch-btn',
            type: 'button',
            className: 'btn btn-secondary btn-xs',
            text: `Analyze Next ${Math.min(10, unanalyzedCount)}`,
            on: {
              click: async (e) => {
                const btn = e.currentTarget;
                btn.disabled = true;
                btn.textContent = 'Analyzing batch…';
                try {
                  const res = await apiPost('/api/inbox/analyze-batch', { limit: 10 });
                  showFeedback(
                    res.rateLimited ? 'warning' : 'success',
                    res.rateLimited
                      ? `Analyzed ${res.analyzedCount} emails before hitting rate limit (${res.remainingUnanalyzed} remaining).`
                      : `Analyzed ${res.analyzedCount} emails with Hazel (${res.remainingUnanalyzed} remaining).`,
                  );
                  await renderInbox(container, ctx, state.selectedMessageId);
                } catch (err) {
                  showFeedback('error', err.message);
                  btn.disabled = false;
                  btn.textContent = `Analyze Next ${Math.min(10, unanalyzedCount)}`;
                }
              },
            },
          }),
        );
      }
      if (hasMore) {
        syncBarActions.appendChild(
          el('button', {
            id: 'inbox-load-more-btn',
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            text: 'Load Older Emails',
            on: {
              click: async (e) => {
                const btn = e.currentTarget;
                btn.disabled = true;
                btn.textContent = 'Loading older…';
                try {
                  const res = await apiPost('/api/inbox/sync', { loadMore: true, analyzeBatchLimit: 5 });
                  showFeedback(
                    'success',
                    `Loaded older Inbox emails (${res.snapshotStatus?.messagesSynced ?? 0} total synced).`,
                  );
                  await renderInbox(container, ctx, state.selectedMessageId);
                } catch (err) {
                  showFeedback('error', err.message);
                  btn.disabled = false;
                  btn.textContent = 'Load Older Emails';
                }
              },
            },
          }),
        );
      }
    }

    root.appendChild(
      el(
        'div',
        { className: 'card card-compact row-between' },
        el(
          'div',
          {},
          el('strong', { text: gmailConnected ? 'Connected Gmail Inbox (Read-Only)' : 'Gmail Inbox' }),
          el('div', { className: 'priority-row-meta', text: scopeText }),
        ),
        syncBarActions,
      ),
    );
  }

  // Toolbar: Search + Quick Segmented Filter + Category & Priority Selects
  const searchInput = el('input', {
    id: 'inbox-search',
    type: 'search',
    className: 'input search-input',
    placeholder: 'Search emails, people, or topics…',
    value: state.inboxFilter.q,
    attrs: { 'aria-label': 'Search sample emails' },
  });

  let searchTimer = null;
  searchInput.addEventListener('input', () => {
    state.inboxFilter.q = searchInput.value;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      renderInbox(container, ctx, state.selectedMessageId);
    }, 180);
  });

  const quickTabs = [
    { key: 'all', label: 'All' },
    { key: 'unread', label: 'Unread' },
    { key: 'attention', label: 'Needs Attention' },
    { key: 'reply', label: 'Needs Reply' },
    { key: 'security', label: 'Safety Warnings' },
  ];

  const segmented = el(
    'div',
    { className: 'segmented', attrs: { role: 'group', 'aria-label': 'Quick inbox filters' } },
    ...quickTabs.map((t) =>
      el('button', {
        type: 'button',
        className: `seg-btn ${state.inboxFilter.quick === t.key ? 'active' : ''}`,
        text: t.label,
        attrs: { 'aria-pressed': state.inboxFilter.quick === t.key ? 'true' : 'false' },
        on: {
          click: () => {
            state.inboxFilter.quick = t.key;
            renderInbox(container, ctx, state.selectedMessageId);
          },
        },
      }),
    ),
  );

  const catSelect = el(
    'select',
    {
      className: 'select',
      attrs: { 'aria-label': 'Filter by category' },
      on: {
        change: (e) => {
          state.inboxFilter.category = e.target.value;
          renderInbox(container, ctx, state.selectedMessageId);
        },
      },
    },
    ...[
      ['all', 'All categories'],
      ['work', 'Work'],
      ['customer_support', 'Customer Support'],
      ['sales', 'Sales'],
      ['finance', 'Finance & Billing'],
      ['personal', 'Personal'],
      ['marketing', 'Marketing'],
      ['notifications', 'Notifications'],
      ['other', 'General'],
    ].map(([val, label]) => {
      const o = el('option', { value: val, text: label });
      if (state.inboxFilter.category === val) o.selected = true;
      return o;
    }),
  );

  const prioSelect = el(
    'select',
    {
      className: 'select',
      attrs: { 'aria-label': 'Filter by priority' },
      on: {
        change: (e) => {
          state.inboxFilter.priority = e.target.value;
          renderInbox(container, ctx, state.selectedMessageId);
        },
      },
    },
    ...[
      ['all', 'All priorities'],
      ['critical', 'Urgent'],
      ['high', 'High priority'],
      ['normal', 'Normal'],
      ['low', 'Low priority'],
    ].map(([val, label]) => {
      const o = el('option', { value: val, text: label });
      if (state.inboxFilter.priority === val) o.selected = true;
      return o;
    }),
  );

  const toolbar = el(
    'div',
    { className: 'toolbar' },
    el('div', { className: 'search-wrap' }, searchInput, el('span', { className: 'search-kbd', text: '/' })),
    segmented,
    catSelect,
    prioSelect,
    badge(`${items.length} ${items.length === 1 ? 'email' : 'emails'}`, 'neutral'),
  );
  root.appendChild(toolbar);

  if (items.length === 0) {
    inboxSplitEl = null;
    inboxQueueEl = null;
    inboxDetailEl = null;
    root.appendChild(
      emptyState({
        title: 'No matching emails',
        description: 'No sample emails match your current search or filter. Clear your filters to see everything.',
        actions: [
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            text: 'Show all emails',
            on: {
              click: () => {
                state.inboxFilter = { q: '', quick: 'all', category: 'all', priority: 'all' };
                renderInbox(container, ctx, null);
              },
            },
          }),
        ],
      }),
    );
    container.appendChild(root);
    return;
  }

  // Ensure a valid active selection
  if (!state.selectedMessageId || !items.some((i) => i.id === state.selectedMessageId)) {
    state.selectedMessageId = items[0].id;
  }

  const queuePanel = el('div', { className: 'queue-panel', attrs: { role: 'listbox', 'aria-label': 'Inbox messages' } });
  const detailPane = el('div', { className: 'detail-pane' });
  const split = el(
    'div',
    { className: `split-workspace ${state.mobileDetailOpen ? 'mobile-detail-open' : ''}` },
    queuePanel,
    detailPane,
  );

  inboxSplitEl = split;
  inboxQueueEl = queuePanel;
  inboxDetailEl = detailPane;

  for (const item of items) {
    const sender = parseSender(item.from);
    const isSecurity = item.securityWarnings.length > 0;
    const isSelected = item.id === state.selectedMessageId;
    const prio = formatPriority(item.ai.priority);

    const pillLine = el('div', { className: 'row-wrap' });
    if (item.isUnread) {
      pillLine.appendChild(badge('Unread', 'brand'));
    }
    if (item.ai.status !== 'not_analyzed') {
      pillLine.appendChild(badge(formatCategory(item.ai.category), 'neutral'));
    }
    if (isSecurity) {
      pillLine.appendChild(badge('Safety warning', 'danger', 'shield'));
    } else if (item.ai.priority === 'critical' || item.ai.priority === 'high') {
      pillLine.appendChild(badge(prio.label, prio.tone));
    }
    if (!isSecurity && item.hasFollowUp) {
      pillLine.appendChild(badge('Follow-up', 'info'));
    }
    if (!isSecurity && (item.deadlines || []).length > 0) {
      pillLine.appendChild(badge(item.deadlines[0], 'attention'));
    }
    if (item.draft) {
      const ds = formatDraftStatus(item.draft.status);
      pillLine.appendChild(badge(ds.label, ds.tone));
    }

    const previewCopy =
      item.ai.status === 'not_analyzed'
        ? item.preview || 'Open this email to read or ask Hazel to summarize it.'
        : formatEmailSummaryForUser(item.ai.summary || item.preview, isSecurity);

    const rowBtn = el(
      'button',
      {
        type: 'button',
        className: `queue-item ${isSelected ? 'selected' : ''} ${item.isUnread ? 'queue-item-unread' : ''} ${isSecurity ? 'queue-item-danger' : ''}`,
        attrs: {
          'data-message-id': item.id,
          'aria-current': isSelected ? 'true' : null,
        },
        on: {
          click: () => {
            state.mobileDetailOpen = true;
            const targetHash = buildHash('inbox', item.id);
            if (window.location.hash !== targetHash) {
              window.location.hash = targetHash;
            } else {
              selectInboxMessageInPlace(item.id);
            }
          },
        },
      },
      el(
        'div',
        { className: 'queue-item-top' },
        el(
          'span',
          { className: 'queue-item-sender' },
          item.isUnread ? el('span', { className: 'unread-dot', attrs: { 'aria-hidden': 'true' } }) : null,
          sender.name,
        ),
        el('span', { text: formatShortDate(item.receivedAt) }),
      ),
      el('div', { className: 'queue-item-subject', text: item.subject }),
      el('div', {
        className: 'queue-item-preview',
        text: previewCopy,
      }),
      pillLine,
    );
    queuePanel.appendChild(rowBtn);
  }

  root.appendChild(split);
  container.appendChild(root);

  await loadMessageDetail(state.selectedMessageId, detailPane);
}

export function stepInboxSelection(delta) {
  if (!isInboxMounted() || !inboxQueueEl) return false;
  const items = Array.from(inboxQueueEl.querySelectorAll('.queue-item'));
  if (items.length === 0) return false;
  const idx = items.findIndex((b) => b.dataset.messageId === state.selectedMessageId);
  const nextIdx = Math.min(Math.max((idx === -1 ? 0 : idx) + delta, 0), items.length - 1);
  const nextId = items[nextIdx]?.dataset.messageId;
  if (nextId && nextId !== state.selectedMessageId) {
    items[nextIdx].scrollIntoView({ block: 'nearest' });
    window.location.hash = buildHash('inbox', nextId);
    return true;
  }
  return false;
}
