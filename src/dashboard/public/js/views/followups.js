/**
 * Follow-Ups view — Grounded follow-up tracker derived from unanswered questions,
 * deadlines, customer requests, and AI recommendations, with durable local SQLite status.
 *
 * All status updates run through HazelJS Gatekeeper (`update_followup_status`) and
 * never modify Gmail or send external messages.
 */
import { apiGet, apiPost } from '../api.js';
import { avatar, badge, emptyState, showFeedback } from '../components.js';
import { formatCategory, formatDraftStatus, formatPriority } from '../copy.js';
import { clearNode, el, formatDateTime, formatShortDate, parseSender } from '../dom.js';
import { navigateTo, state } from '../state.js';

const CATEGORY_BADGES = {
  deadline: { label: 'Deadline mentioned', tone: 'attention' },
  unanswered_question: { label: 'Unanswered question', tone: 'brand' },
  escalation: { label: 'Urgent escalation', tone: 'danger' },
  billing_review: { label: 'Billing check', tone: 'attention' },
  reply_needed: { label: 'Reply needed', tone: 'brand' },
  follow_up_later: { label: 'Follow up', tone: 'info' },
};

const STATUS_TABS = [
  { key: 'open', label: 'Needs follow-up' },
  { key: 'completed', label: 'Completed' },
  { key: 'dismissed', label: 'Dismissed' },
  { key: 'all', label: 'All' },
];

export async function renderFollowUps(container, ctx) {
  const activeStatus = state.followUpFilter || 'open';
  const [data, ov] = await Promise.all([
    apiGet(`/api/followups?status=${encodeURIComponent(activeStatus)}`),
    apiGet('/api/overview'),
  ]);
  if (ctx?.updateShellMeta) ctx.updateShellMeta(ov);

  const items = data.items || [];
  clearNode(container);
  const root = el('div', { className: 'stack' });

  // Calm explanation strip
  root.appendChild(
    el(
      'section',
      { className: 'card card-compact row-between' },
      el(
        'div',
        {},
        el('strong', { text: 'Conversations needing follow-up' }),
        el('div', {
          className: 'priority-row-meta',
          text: 'Unanswered questions, deadlines, and customer requests found in your inbox. Completing a follow-up saves locally — Gmail is never changed.',
        }),
      ),
      badge(`${items.length} ${items.length === 1 ? 'item' : 'items'}`, items.length > 0 && activeStatus === 'open' ? 'attention' : 'neutral'),
    ),
  );

  // Status filter tabs
  const tabs = el(
    'div',
    { className: 'segmented', attrs: { role: 'tablist', 'aria-label': 'Filter follow-ups by status' } },
    ...STATUS_TABS.map((t) =>
      el('button', {
        type: 'button',
        className: `seg-btn ${activeStatus === t.key ? 'active' : ''}`,
        text: t.label,
        attrs: { role: 'tab', 'aria-selected': activeStatus === t.key ? 'true' : 'false' },
        on: {
          click: () => {
            state.followUpFilter = t.key;
            renderFollowUps(container, ctx);
          },
        },
      }),
    ),
  );
  root.appendChild(el('div', { className: 'row-between' }, tabs));

  if (items.length === 0) {
    root.appendChild(
      emptyState({
        title: activeStatus === 'open' ? 'No open follow-ups right now' : `No ${activeStatus} follow-ups yet`,
        description:
          activeStatus === 'open'
            ? 'You are caught up on detected questions, deadlines, and customer requests.'
            : 'Switch tabs or open Inbox to review other emails.',
        actions: [
          activeStatus !== 'open'
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                text: 'Show needs follow-up',
                on: {
                  click: () => {
                    state.followUpFilter = 'open';
                    renderFollowUps(container, ctx);
                  },
                },
              })
            : el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                text: 'Open Inbox',
                on: { click: () => navigateTo('inbox') },
              }),
        ],
      }),
    );
    container.appendChild(root);
    return;
  }

  const updateStatus = async (messageId, nextStatus, btn, busyText) => {
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = busyText;
    try {
      await apiPost(`/api/followups/${encodeURIComponent(messageId)}/status`, {
        status: nextStatus,
        ...(state.reviewerName ? { actor: state.reviewerName } : {}),
      });
      const label =
        nextStatus === 'completed'
          ? 'Follow-up marked complete.'
          : nextStatus === 'dismissed'
            ? 'Follow-up dismissed.'
            : 'Follow-up reopened.';
      showFeedback('success', label);
      await renderFollowUps(container, ctx);
    } catch (err) {
      showFeedback('error', err.message);
      btn.disabled = false;
      btn.textContent = origText;
    }
  };

  const list = el('div', { className: 'stack-sm' });
  for (const item of items) {
    const sender = parseSender(item.from);
    const catMeta = CATEGORY_BADGES[item.followUpCategory] || CATEGORY_BADGES.follow_up_later;
    const prio = formatPriority(item.priority);

    const pills = [badge(catMeta.label, catMeta.tone)];
    if (item.priority === 'critical' || item.priority === 'high') {
      pills.push(badge(prio.label, prio.tone));
    }
    if ((item.deadlines || []).length > 0) {
      pills.push(badge(`Timing: ${item.deadlines[0]}`, 'attention'));
    }
    if (item.draft) {
      const ds = formatDraftStatus(item.draft.status);
      pills.push(badge(`Reply: ${ds.label}`, ds.tone));
    }
    if (item.status === 'completed') pills.push(badge('Completed', 'positive', 'check'));
    if (item.status === 'dismissed') pills.push(badge('Dismissed', 'neutral'));

    const detailsNodes = [
      el('div', { className: 'priority-row-excerpt', text: item.followUpReason }),
    ];

    if ((item.questionsAsked || []).length > 0) {
      const qList = el('ul', { className: 'signal-list' });
      for (const q of item.questionsAsked.slice(0, 3)) {
        qList.appendChild(el('li', { text: q }));
      }
      detailsNodes.push(
        el(
          'div',
          {},
          el('div', {
            className: 'section-kicker',
            text:
              item.questionsAsked.length === 1
                ? 'Question asked in email'
                : `${item.questionsAsked.length} questions asked in email`,
          }),
          qList,
        ),
      );
    }

    if (item.updatedAt) {
      detailsNodes.push(
        el('div', {
          className: 'priority-row-meta',
          text: `Updated ${formatDateTime(item.updatedAt)}${item.updatedBy ? ` by ${item.updatedBy}` : ''}`,
        }),
      );
    }

    const actions = [
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-xs',
        text: 'Open email',
        on: { click: () => navigateTo('inbox', { messageId: item.messageId }) },
      }),
    ];

    if (item.draft) {
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-xs',
          text: item.draft.status === 'pending_review' ? 'Review reply' : 'View reply',
          on: {
            click: () =>
              navigateTo('drafts', { draftId: item.draft.draftId, draftStatus: item.draft.status }),
          },
        }),
      );
    } else if (item.status === 'open') {
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-xs',
          text: 'Draft reply',
          on: {
            click: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Writing…';
              try {
                const out = await apiPost('/api/drafts/generate', { messageId: item.messageId });
                if (out.outcome === 'created' || out.outcome === 'duplicate') {
                  showFeedback('success', 'Suggested reply is ready for your review (saved locally only).');
                  navigateTo('drafts', {
                    draftId: out.bundle.draft.draftId,
                    draftStatus: out.bundle.draft.status,
                  });
                } else {
                  showFeedback('warning', (out.reasons || [out.error]).filter(Boolean).join(' '));
                  navigateTo('inbox', { messageId: item.messageId });
                }
              } catch (err) {
                showFeedback('error', err.message);
                btn.disabled = false;
                btn.textContent = 'Draft reply';
              }
            },
          },
        }),
      );
    }

    if (item.status === 'open') {
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-ghost btn-xs',
          text: 'Complete follow-up',
          on: { click: (e) => updateStatus(item.messageId, 'completed', e.currentTarget, 'Saving…') },
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-ghost btn-xs',
          text: 'Dismiss',
          on: { click: (e) => updateStatus(item.messageId, 'dismissed', e.currentTarget, 'Saving…') },
        }),
      );
    } else {
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-ghost btn-xs',
          text: 'Reopen',
          on: { click: (e) => updateStatus(item.messageId, 'open', e.currentTarget, 'Saving…') },
        }),
      );
    }

    list.appendChild(
      el(
        'article',
        {
          className: `card card-compact stack-sm`,
        },
        el(
          'div',
          { className: 'row-between' },
          el(
            'div',
            { className: 'row-wrap' },
            avatar(sender.name),
            el(
              'div',
              {},
              el('div', { className: 'priority-row-title', text: item.subject }),
              el('div', {
                className: 'priority-row-meta',
                text: `${sender.name} • ${formatCategory(item.category)} • ${formatShortDate(item.receivedAt)}`,
              }),
            ),
          ),
          el('div', { className: 'row-wrap' }, ...actions),
        ),
        el('div', { className: 'row-wrap' }, ...pills),
        ...detailsNodes,
      ),
    );
  }

  root.appendChild(list);
  container.appendChild(root);
}
