/**
 * Security & Audit view — Understandable safety posture summary plus sanitized,
 * filterable local audit events with expandable technical metadata.
 */
import { apiGet } from '../api.js';
import { badge, disclosure, emptyState } from '../components.js';
import { formatAuditEvent } from '../copy.js';
import { clearNode, el, formatDateTime } from '../dom.js';
import { state } from '../state.js';

const SAFETY_BLOCK_EVENTS = new Set([
  'processing_blocked',
  'ai_analysis_rejected',
  'draft_approval_blocked',
  'gatekeeper_denied',
  'gatekeeper_tool_failed',
  'gmail_provider_error',
  'ai_analysis_failed',
  'draft_generation_failed',
  'execution_failed',
  'approval_failed',
]);

const HELD_FOR_REVIEW_EVENTS = new Set(['draft_validation_failed', 'ai_review_required']);

const HUMAN_DECISION_EVENTS = new Set([
  'draft_approved',
  'draft_rejected',
  'draft_revision_requested',
  'approval_approved',
  'approval_rejected',
]);

const SCOPE_TABS = [
  { key: 'all', label: 'All' },
  { key: 'errors', label: 'Blocked & Errors' },
  { key: 'draft', label: 'Replies' },
  { key: 'approval', label: 'Decisions' },
  { key: 'ai', label: 'Reading Emails' },
  { key: 'mailbox', label: 'Inbox Sync' },
  { key: 'policy', label: 'Safety Rules' },
];

export async function renderSecurity(container, ctx) {
  const [settingsData, allData, scopedData] = await Promise.all([
    apiGet('/api/settings'),
    apiGet('/api/audit-logs?scope=all&limit=500'),
    state.auditScope === 'all'
      ? Promise.resolve(null)
      : apiGet(`/api/audit-logs?scope=${encodeURIComponent(state.auditScope)}&limit=200`),
  ]);

  const allEvents = allData.items || [];
  const visibleEvents = scopedData ? scopedData.items || [] : allEvents.slice(0, 200);

  const blockCount = allEvents.filter((e) => SAFETY_BLOCK_EVENTS.has(e.eventType)).length;
  const heldCount = allEvents.filter((e) => HELD_FOR_REVIEW_EVENTS.has(e.eventType)).length;
  const decisionCount = allEvents.filter((e) => HUMAN_DECISION_EVENTS.has(e.eventType)).length;

  clearNode(container);
  const root = el('div', { className: 'stack' });

  // Plain-language protection & connection overview
  const isPractice = !settingsData.realIntegrationsConnected;
  root.appendChild(
    el(
      'section',
      { className: 'card stack-sm', attrs: { 'aria-label': 'Current protections' } },
      el(
        'div',
        {},
        el('h3', { className: 'card-title', text: 'How Hazel protects you right now' }),
        el('p', {
          className: 'card-sub',
          text: 'Every safety guardrail below runs on this computer. Passwords, private keys, and full email or reply text are never saved in this log.',
        }),
      ),
      el(
        'div',
        { className: 'protection-grid' },
        el(
          'div',
          { className: 'protection-item' },
          el('span', { className: 'protection-item-label', text: 'Email sending' }),
          el('div', {}, badge('Turned off', 'positive')),
          el('span', { className: 'protection-item-note', text: 'Hazel never sends emails automatically.' }),
        ),
        el(
          'div',
          { className: 'protection-item' },
          el('span', { className: 'protection-item-label', text: 'Gmail account' }),
          el(
            'div',
            {},
            badge(isPractice ? 'Not connected' : 'Connected (read-only)', isPractice ? 'attention' : 'positive'),
          ),
          el('span', {
            className: 'protection-item-note',
            text: isPractice
              ? 'Using offline sample emails only.'
              : 'Read-only access with human approval required.',
          }),
        ),
        el(
          'div',
          { className: 'protection-item' },
          el('span', { className: 'protection-item-label', text: 'HazelJS Gatekeeper' }),
          el('div', {}, badge('Default-deny enforce', 'positive')),
          el('span', { className: 'protection-item-note', text: 'Authorizes every action and fails closed if audit fails.' }),
        ),
        el(
          'div',
          { className: 'protection-item' },
          el('span', { className: 'protection-item-label', text: 'Suspicious command filter' }),
          el('div', {}, badge('Active', 'positive')),
          el('span', { className: 'protection-item-note', text: 'Blocks hidden instructions inside emails.' }),
        ),
        el(
          'div',
          { className: 'protection-item' },
          el('span', { className: 'protection-item-label', text: 'Private activity log' }),
          el('div', {}, badge('Local only', 'positive')),
          el('span', { className: 'protection-item-note', text: 'Sensitive details are stripped automatically.' }),
        ),
      ),
    ),
  );

  // Live security posture strip (actual local counts only)
  root.appendChild(
    el(
      'section',
      { className: 'summary-strip', attrs: { 'aria-label': 'Safety check summary' } },
      el(
        'button',
        {
          type: 'button',
          className: `summary-tile ${blockCount > 0 ? 'summary-tile-danger' : 'summary-tile-positive'}`,
          on: {
            click: () => {
              state.auditScope = 'errors';
              renderSecurity(container, ctx);
            },
          },
        },
        el('span', { className: 'summary-tile-label', text: 'Blocked for Safety' }),
        el('span', { className: 'summary-tile-value', text: String(blockCount) }),
        el('span', { className: 'summary-tile-note', text: 'Suspicious commands or errors stopped' }),
      ),
      el(
        'button',
        {
          type: 'button',
          className: `summary-tile ${heldCount > 0 ? 'summary-tile-attention' : 'summary-tile-positive'}`,
          on: {
            click: () => {
              state.auditScope = 'ai';
              renderSecurity(container, ctx);
            },
          },
        },
        el('span', { className: 'summary-tile-label', text: 'Held for Your Review' }),
        el('span', { className: 'summary-tile-value', text: String(heldCount) }),
        el('span', { className: 'summary-tile-note', text: 'Uncertain or held-back items' }),
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'summary-tile summary-tile-positive',
          on: {
            click: () => {
              state.auditScope = 'approval';
              renderSecurity(container, ctx);
            },
          },
        },
        el('span', { className: 'summary-tile-label', text: 'Your Decisions' }),
        el('span', { className: 'summary-tile-value', text: String(decisionCount) }),
        el('span', { className: 'summary-tile-note', text: 'Approvals, rejections, and changes' }),
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'summary-tile summary-tile-brand',
          on: {
            click: () => {
              state.auditScope = 'all';
              renderSecurity(container, ctx);
            },
          },
        },
        el('span', { className: 'summary-tile-label', text: 'Total Checks Logged' }),
        el('span', { className: 'summary-tile-value', text: String(allEvents.length) }),
        el('span', { className: 'summary-tile-note', text: 'Saved locally on this computer' }),
      ),
    ),
  );

  // Scope filter tabs
  root.appendChild(
    el(
      'div',
      { className: 'row-between' },
      el(
        'div',
        { className: 'segmented', attrs: { role: 'group', 'aria-label': 'Filter activity details' } },
        ...SCOPE_TABS.map((t) =>
          el('button', {
            type: 'button',
            className: `seg-btn ${state.auditScope === t.key ? 'active' : ''}`,
            text: t.label,
            attrs: { 'aria-pressed': state.auditScope === t.key ? 'true' : 'false' },
            on: {
              click: () => {
                state.auditScope = t.key;
                renderSecurity(container, ctx);
              },
            },
          }),
        ),
      ),
      badge(`Showing ${visibleEvents.length} ${visibleEvents.length === 1 ? 'record' : 'records'}`, 'neutral'),
    ),
  );

  if (visibleEvents.length === 0) {
    root.appendChild(
      emptyState({
        title: allEvents.length === 0 ? 'No safety checks recorded yet' : 'No matching records in this filter',
        description:
          allEvents.length === 0
            ? 'Prepare suggested replies or review a reply to see safety checks and decisions recorded here.'
            : 'Switch back to All to see every safety check saved on this computer.',
        actions:
          state.auditScope !== 'all'
            ? [
                el('button', {
                  type: 'button',
                  className: 'btn btn-secondary btn-sm',
                  text: 'Show all records',
                  on: {
                    click: () => {
                      state.auditScope = 'all';
                      renderSecurity(container, ctx);
                    },
                  },
                }),
              ]
            : [],
      }),
    );
    container.appendChild(root);
    return;
  }

  const list = el('div', { className: 'feed-list' });
  for (const ev of visibleEvents) {
    const info = formatAuditEvent(ev.eventType);
    const contextBits = [];
    if (ev.details && typeof ev.details.actor === 'string') contextBits.push(`By: ${ev.details.actor}`);
    if (ev.details && typeof ev.details.reason === 'string') contextBits.push(ev.details.reason);

    list.appendChild(
      el(
        'article',
        { className: 'feed-row' },
        el(
          'div',
          { className: 'feed-row-top' },
          el('div', { className: 'row-wrap' }, badge(info.title, info.tone)),
          el('span', { className: 'priority-row-meta', text: formatDateTime(ev.timestamp || ev.createdAt) }),
        ),
        contextBits.length > 0
          ? el('div', { className: 'priority-row-meta', text: contextBits.join(' • ') })
          : null,
        disclosure('Advanced activity details', [
          el(
            'dl',
            { className: 'meta-dl' },
            el('dt', { text: 'Event type' }),
            el('dd', { className: 'mono', text: ev.eventType }),
            el('dt', { text: 'Event ID' }),
            el('dd', { className: 'mono', text: String(ev.id) }),
            el('dt', { text: 'Run ID' }),
            el('dd', { className: 'mono', text: ev.runId || '—' }),
            el('dt', { text: 'Email ID' }),
            el('dd', { className: 'mono', text: ev.emailId || '—' }),
          ),
          el('pre', { className: 'code-block', text: JSON.stringify(ev.details || {}, null, 2) }),
        ]),
      ),
    );
  }

  root.appendChild(list);
  container.appendChild(root);
}
