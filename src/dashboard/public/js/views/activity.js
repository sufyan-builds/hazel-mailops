/**
 * Activity view — Read-only chronological feed of human approval, rejection,
 * and revision decisions recorded in local SQLite.
 */
import { apiGet } from '../api.js';
import { avatar, badge, disclosure, emptyState } from '../components.js';
import { formatDecision, formatDraftStatus, formatManualEditNote } from '../copy.js';
import { clearNode, el, formatDateTime, parseSender } from '../dom.js';
import { navigateTo, state } from '../state.js';

export async function renderActivity(container, ctx) {
  const [data, inboxData] = await Promise.all([
    apiGet('/api/approvals?limit=200'),
    apiGet('/api/inbox').catch(() => ({ items: [] })),
  ]);
  const allItems = data.items || [];
  const senderByMessageId = new Map();
  for (const m of inboxData.items || []) {
    senderByMessageId.set(m.id, parseSender(m.from).name);
  }
  const items =
    state.activityFilter === 'all'
      ? allItems
      : allItems.filter((item) => item.decision === state.activityFilter);

  clearNode(container);
  const root = el('div', { className: 'stack' });

  // Read-only immutability notice
  root.appendChild(
    el(
      'div',
      { className: 'alert alert-info' },
      el(
        'div',
        { className: 'alert-content' },
        el('strong', { text: 'Your permanent decision history' }),
        el('span', {
          text: 'Every time you approve, reject, or ask Hazel to change a reply, it is saved on this computer. Past decisions are read-only and cannot be edited or deleted.',
        }),
      ),
    ),
  );

  // Filter bar
  const tabs = [
    { key: 'all', label: `All (${allItems.length})` },
    { key: 'approved', label: `Approved (${allItems.filter((i) => i.decision === 'approved').length})` },
    { key: 'rejected', label: `Rejected (${allItems.filter((i) => i.decision === 'rejected').length})` },
    {
      key: 'revision_requested',
      label: `Changes Requested (${allItems.filter((i) => i.decision === 'revision_requested').length})`,
    },
  ];

  root.appendChild(
    el(
      'div',
      { className: 'row-between' },
      el(
        'div',
        { className: 'segmented', attrs: { role: 'group', 'aria-label': 'Filter decision history' } },
        ...tabs.map((t) =>
          el('button', {
            type: 'button',
            className: `seg-btn ${state.activityFilter === t.key ? 'active' : ''}`,
            text: t.label,
            attrs: { 'aria-pressed': state.activityFilter === t.key ? 'true' : 'false' },
            on: {
              click: () => {
                state.activityFilter = t.key;
                renderActivity(container, ctx);
              },
            },
          }),
        ),
      ),
      badge('Read-only', 'neutral'),
    ),
  );

  if (items.length === 0) {
    root.appendChild(
      emptyState({
        title: allItems.length === 0 ? 'No activity recorded yet' : 'No matching activity',
        description:
          allItems.length === 0
            ? 'Approve, edit, or reject a reply in Suggested Replies to see your activity history here.'
            : 'Try selecting a different filter above.',
        actions: [
          allItems.length === 0
            ? el('button', {
                type: 'button',
                className: 'btn btn-primary btn-sm',
                text: 'Open Suggested Replies',
                on: { click: () => navigateTo('drafts') },
              })
            : el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                text: 'Show all decisions',
                on: {
                  click: () => {
                    state.activityFilter = 'all';
                    renderActivity(container, ctx);
                  },
                },
              }),
        ],
      }),
    );
    container.appendChild(root);
    return;
  }

  const list = el('div', { className: 'feed-list' });
  for (const item of items) {
    const info = formatDecision(item.decision);
    const currentStatus = formatDraftStatus(item.currentDraftStatus);
    const senderName =
      senderByMessageId.get(item.sourceEmailId) || parseSender(item.sourceSenderRedacted).name;
    const isManualEdit = /^Manual edit by /i.test(String(item.reason || ''));
    const displayVerb = isManualEdit ? 'edited' : info.verb;
    const displayBadge = isManualEdit ? { label: 'Reply edited', tone: 'info' } : info;
    const cleanReason = item.reason ? formatManualEditNote(item.reason) : '';

    list.appendChild(
      el(
        'article',
        { className: 'feed-row' },
        el(
          'div',
          { className: 'feed-row-top' },
          el(
            'div',
            { className: 'row-wrap' },
            avatar(item.actor),
            el(
              'div',
              {},
              el('div', {
                className: 'priority-row-title',
                text: `${item.actor} ${displayVerb} Version ${item.versionNumber} for ${senderName}`,
              }),
              el('div', {
                className: 'priority-row-meta',
                text: `${item.sourceSubjectRedacted} • ${formatDateTime(item.decidedAt)}`,
              }),
            ),
          ),
          el(
            'div',
            { className: 'row-wrap' },
            item.currentDraftStatus === item.decision && !isManualEdit
              ? badge(currentStatus.label, currentStatus.tone)
              : badge(displayBadge.label, displayBadge.tone),
            item.currentDraftStatus !== item.decision || isManualEdit
              ? badge(`Now: ${currentStatus.label}`, currentStatus.tone)
              : null,
            el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-xs',
              text: 'Open Reply',
              on: {
                click: () =>
                  navigateTo('drafts', {
                    draftId: item.draftId,
                    draftStatus: item.currentDraftStatus,
                  }),
              },
            }),
          ),
        ),
        cleanReason && cleanReason !== item.reason
          ? el('div', { className: 'priority-row-meta', text: `Note: ${cleanReason}` })
          : item.reason && !isManualEdit
            ? el('div', { className: 'prose-box', text: item.reason })
            : null,
        disclosure('Technical details', [
          el(
            'dl',
            { className: 'meta-dl' },
            el('dt', { text: 'Decision ID' }),
            el('dd', { className: 'mono', text: item.decisionId }),
            el('dt', { text: 'Draft ID' }),
            el('dd', { className: 'mono', text: item.draftId }),
            el('dt', { text: 'Source message ID' }),
            el('dd', { className: 'mono', text: item.sourceEmailId }),
            el('dt', { text: 'Content hash (SHA-256)' }),
            el('dd', { className: 'mono', text: item.versionContentHash }),
          ),
        ]),
      ),
    );
  }

  root.appendChild(list);
  container.appendChild(root);
}
