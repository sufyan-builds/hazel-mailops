/**
 * Intelligence view — Plain-language analysis cards showing how Hazel categorized
 * messages, confidence bands, missing context, and explicit advisory-only boundaries.
 */
import { apiGet, apiPost } from '../api.js';
import { avatar, badge, disclosure, emptyState, showFeedback } from '../components.js';
import {
  formatCategory,
  formatConfidenceBand,
  formatDraftStatus,
  formatEmailSummaryForUser,
  formatIntent,
  formatPriority,
  formatRecommendedAction,
  formatReviewNoteForUser,
} from '../copy.js';
import { clearNode, el, formatShortDate, parseSender } from '../dom.js';
import { navigateTo, state } from '../state.js';

function matchesAiQuick(item, quick) {
  const res = item.outcome.status === 'ok' || item.outcome.status === 'needs_review' ? item.outcome.result : null;
  if (quick === 'review') return item.outcome.reviewRequired || item.securityWarnings.length > 0;
  if (quick === 'high') return res ? res.priority === 'critical' || res.priority === 'high' : item.securityWarnings.length > 0;
  if (quick === 'security') return item.securityWarnings.length > 0;
  return true;
}

function insightRank(item) {
  if (item.securityWarnings.length > 0 || item.outcome.status === 'rejected_security') return 0;
  if (item.analyzed === false) return 5;
  const res = item.outcome.status === 'ok' || item.outcome.status === 'needs_review' ? item.outcome.result : null;
  if (!res) return 4;
  if (res.priority === 'critical') return 1;
  if (res.priority === 'high' || res.suggestedNextAction === 'escalate_human') return 2;
  if (res.suggestedNextAction === 'reply_needed' || res.suggestedNextAction === 'follow_up_later') return 3;
  return 4;
}

export async function renderIntelligence(container, ctx) {
  const params = new URLSearchParams();
  if (state.aiFilter.category !== 'all') params.set('category', state.aiFilter.category);
  const data = await apiGet(`/api/ai-analyses?${params.toString()}`);
  const allItems = data.items || [];
  const analyzedTotal = allItems.filter((i) => i.analyzed !== false).length;
  const unanalyzedTotal = Math.max(0, allItems.length - analyzedTotal);
  const items = allItems
    .filter((item) => matchesAiQuick(item, state.aiFilter.quick))
    .sort((a, b) => insightRank(a) - insightRank(b));

  clearNode(container);
  const root = el('div', { className: 'stack' });

  // Explicit advisory-only callout
  root.appendChild(
    el(
      'div',
      { className: 'alert alert-info' },
      el(
        'div',
        { className: 'alert-content' },
        el('strong', { text: 'Suggestions only — Hazel never acts without you' }),
        el('span', {
          text: 'Here is how Hazel grouped your sample emails and what details are missing. Nothing is sent or changed without your approval.',
        }),
      ),
    ),
  );

  // Toolbar
  const quickTabs = [
    { key: 'all', label: 'All Emails' },
    { key: 'review', label: 'Needs Review' },
    { key: 'high', label: 'High Priority' },
    { key: 'security', label: 'Safety Warnings' },
  ];

  const segmented = el(
    'div',
    { className: 'segmented', attrs: { role: 'group', 'aria-label': 'Filter email insights' } },
    ...quickTabs.map((t) =>
      el('button', {
        type: 'button',
        className: `seg-btn ${state.aiFilter.quick === t.key ? 'active' : ''}`,
        text: t.label,
        attrs: { 'aria-pressed': state.aiFilter.quick === t.key ? 'true' : 'false' },
        on: {
          click: () => {
            state.aiFilter.quick = t.key;
            renderIntelligence(container, ctx);
          },
        },
      }),
    ),
  );

  const catSelect = el(
    'select',
    {
      className: 'select',
      attrs: { 'aria-label': 'Filter insights by category' },
      on: {
        change: (e) => {
          state.aiFilter.category = e.target.value;
          renderIntelligence(container, ctx);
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
      if (state.aiFilter.category === val) o.selected = true;
      return o;
    }),
  );

  root.appendChild(
    el(
      'div',
      { className: 'toolbar' },
      segmented,
      catSelect,
      badge(`${analyzedTotal} analyzed • ${items.length} shown`, 'neutral'),
      unanalyzedTotal > 0
        ? el('button', {
            type: 'button',
            className: 'btn btn-primary btn-xs',
            text: `Analyze Next ${Math.min(10, unanalyzedTotal)} Unanalyzed`,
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
                  await renderIntelligence(container, ctx);
                } catch (err) {
                  showFeedback('error', err.message);
                  btn.disabled = false;
                  btn.textContent = `Analyze Next ${Math.min(10, unanalyzedTotal)} Unanalyzed`;
                }
              },
            },
          })
        : null,
    ),
  );

  if (items.length === 0) {
    root.appendChild(
      emptyState({
        title: 'No emails match this filter',
        description: 'Reset your filters to see insights for all sample emails.',
        actions: [
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            text: 'Show all emails',
            on: {
              click: () => {
                state.aiFilter = { quick: 'all', category: 'all' };
                renderIntelligence(container, ctx);
              },
            },
          }),
        ],
      }),
    );
    container.appendChild(root);
    return;
  }

  const grid = el('div', { className: 'intel-grid' });

  for (const item of items) {
    const sender = parseSender(item.from);
    const isAnalyzed = item.analyzed !== false;
    const hasResult = isAnalyzed && (item.outcome.status === 'ok' || item.outcome.status === 'needs_review');
    const res = hasResult ? item.outcome.result : null;
    const isSecurity = item.securityWarnings.length > 0 || item.outcome.status === 'rejected_security';

    const card = el('article', { className: 'card card-compact stack-sm' });

    card.appendChild(
      el(
        'div',
        { className: 'row-between' },
        el(
          'div',
          { className: 'row-wrap' },
          avatar(sender.name, isSecurity),
          el(
            'div',
            {},
            el('div', { className: 'priority-row-title', text: sender.name }),
            el('div', { className: 'priority-row-meta', text: formatShortDate(item.receivedAt) }),
          ),
        ),
        isSecurity ? badge('Safety warning', 'danger', 'shield') : null,
      ),
    );

    card.appendChild(el('h3', { className: 'card-title', text: item.subject }));

    const pills = el('div', { className: 'row-wrap' });
    if (!isAnalyzed && !isSecurity) {
      pills.appendChild(badge('Not analyzed yet', 'neutral'));
    } else if (res) {
      const prio = formatPriority(res.priority);
      const act = formatRecommendedAction(res.suggestedNextAction);
      pills.appendChild(badge(formatCategory(res.category), 'brand'));
      if (res.priority === 'critical' || res.priority === 'high') {
        pills.appendChild(badge(prio.label, prio.tone));
      }
      pills.appendChild(badge(formatIntent(res.intent), 'neutral'));
      pills.appendChild(badge(act.label, act.tone));
    } else {
      pills.appendChild(badge('Needs your review', 'attention'));
    }
    card.appendChild(pills);

    card.appendChild(
      el('div', {
        text: isSecurity
          ? formatEmailSummaryForUser('', true)
          : !isAnalyzed
            ? 'Hazel only analyzes synced emails when you ask. Click "Analyze This Email" to generate a summary and recommendation.'
            : res
              ? res.summary
              : (item.outcome.reviewReasons || []).map(formatReviewNoteForUser).filter(Boolean).join(' ') ||
                'Please read this email directly before taking action.',
      }),
    );

    if (res && res.priorityReason) {
      card.appendChild(el('div', { className: 'priority-row-meta', text: `Why it matters: ${res.priorityReason}` }));
    }

    // Accessible match indicator (zero inline style attributes; hidden when not analyzed yet)
    const confBand = formatConfidenceBand(res ? res.confidence : null, item.outcome.reviewRequired);
    if (isAnalyzed || isSecurity) {
      const meter = el('progress', {
        className: 'confidence-meter',
        value: confBand.pct,
        attrs: { max: '100', 'aria-label': `Match certainty: ${confBand.label}` },
      });
      card.appendChild(
        el(
          'div',
          { className: 'confidence-row' },
          meter,
          badge(confBand.label, confBand.tone),
        ),
      );
    }

    const missingList = isAnalyzed
      ? [
          ...(res?.uncertainty?.missingContext || []),
          ...(res?.suggestedResponse?.missingInformation || []),
          ...(item.outcome.reviewRequired ? (item.outcome.reviewReasons || []).map(formatReviewNoteForUser) : []),
        ].filter((v, idx, arr) => v && arr.indexOf(v) === idx)
      : [];

    if (missingList.length > 0 && !isSecurity) {
      const ul = el('ul', {});
      for (const m of missingList) ul.appendChild(el('li', { text: m }));
      card.appendChild(
        el('div', { className: 'checklist-callout' }, el('strong', { text: 'Details to check before replying' }), ul),
      );
    }

    if (isSecurity) {
      card.appendChild(
        el(
          'div',
          { className: 'alert alert-error' },
          el('div', {
            className: 'alert-content',
            text: 'Blocked for safety — suspicious hidden commands were found in this email, so Hazel will not suggest a reply.',
          }),
        ),
      );
    }

    // Actions row
    const actions = [
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-xs',
        text: isSecurity ? 'Inspect Email' : 'Read Email',
        on: { click: () => navigateTo('inbox', { messageId: item.messageId }) },
      }),
    ];

    if (!isAnalyzed && !isSecurity) {
      actions.push(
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
                await apiPost(`/api/inbox/${encodeURIComponent(item.messageId)}/analyze`, {});
                showFeedback('success', 'Hazel analyzed this email. Suggestions are advisory only.');
                await renderIntelligence(container, ctx);
              } catch (err) {
                showFeedback('error', err.message);
                btn.disabled = false;
                btn.textContent = 'Analyze This Email';
              }
            },
          },
        }),
      );
    } else if (item.draftId) {
      const ds = formatDraftStatus(item.draftStatus);
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-xs',
          text:
            item.draftStatus === 'pending_review'
              ? 'Review Suggested Reply'
              : item.draftStatus === 'approved'
                ? 'View Approved Reply'
                : `Open Reply (${ds.label})`,
          on: { click: () => navigateTo('drafts', { draftId: item.draftId, draftStatus: item.draftStatus }) },
        }),
      );
    } else if (!isSecurity && res && (res.suggestedNextAction === 'reply_needed' || res.suggestedNextAction === 'follow_up_later')) {
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-xs',
          text: 'Draft a Reply',
          on: {
            click: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Writing reply…';
              try {
                const out = await apiPost('/api/drafts/generate', { messageId: item.messageId });
                if (out.outcome === 'created' || out.outcome === 'duplicate') {
                  showFeedback('success', 'Suggested reply is ready for your review. Nothing was sent.');
                  navigateTo('drafts', { draftId: out.bundle.draft.draftId, draftStatus: out.bundle.draft.status });
                } else {
                  showFeedback('warning', (out.reasons || [out.error]).join(' '));
                }
              } catch (err) {
                showFeedback('error', err.message);
              } finally {
                btn.disabled = false;
                btn.textContent = 'Draft a Reply';
              }
            },
          },
        }),
      );
    }

    card.appendChild(el('div', { className: 'row-wrap' }, ...actions));

    const detailRows = [
      el('dt', { text: 'Message ID' }),
      el('dd', { className: 'mono', text: item.messageId }),
    ];
    if (res) {
      detailRows.push(
        el('dt', { text: 'Confidence score' }),
        el('dd', { text: `${confBand.pct}% (${confBand.label})` }),
      );
    }
    if (isSecurity) {
      detailRows.push(
        el('dt', { text: 'Safety signals' }),
        el('dd', { text: `${item.securityWarnings.length} detected` }),
      );
    }
    if (res?.metadata) {
      detailRows.push(
        el('dt', { text: 'Provider' }),
        el('dd', { text: `${res.metadata.providerName} (${res.metadata.mode} mode)` }),
        el('dt', { text: 'Model' }),
        el('dd', { className: 'mono', text: res.metadata.model }),
        el('dt', { text: 'Raw action key' }),
        el('dd', { className: 'mono', text: res.suggestedNextAction }),
      );
    }
    card.appendChild(disclosure('Advanced details', [el('dl', { className: 'meta-dl' }, ...detailRows)]));

    grid.appendChild(card);
  }

  root.appendChild(grid);
  container.appendChild(root);
}
