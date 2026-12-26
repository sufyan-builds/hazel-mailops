/**
 * Briefing view — daily briefing, commitments, thread timeline, mailbox questions and human feedback.
 *
 * Everything shown is derived locally from the cached mailbox and carries a quoted source.
 * Feedback is stored as a visible correction record; it never changes Gmail and is never applied as an automatic rule.
 * All content is rendered with textContent (via el()).
 */
import { apiGet, apiPost } from '../api.js';
import { badge, emptyState, showFeedback } from '../components.js';
import { clearNode, el, formatShortDate } from '../dom.js';
import { state } from '../state.js';

const KIND_LABEL = {
  due_soon: ['Due soon', 'danger'],
  needs_reply: ['Needs your reply', 'attention'],
  you_promised: ['You promised', 'brand'],
  waiting_on_them: ['Waiting on them', 'info'],
};
const FEEDBACK_KINDS = [
  ['classification', 'Wrong category'],
  ['extracted_date', 'Wrong date'],
  ['commitment_owner', 'Wrong owner of a promise'],
  ['missing_context', 'Missing context'],
  ['draft_quality', 'Draft quality'],
  ['followup_recommendation', 'Follow-up advice'],
];

function citations(list) {
  return el(
    'div',
    { className: 'priority-row-meta' },
    ...(list || []).slice(0, 2).map((c) =>
      el('div', {}, `“${c.quote}”`, c.receivedAt ? ` — ${formatShortDate(c.receivedAt)}` : ''),
    ),
  );
}

function feedbackForm(targetId, original, onDone) {
  const kind = el('select', { attrs: { 'aria-label': 'What is wrong?' } },
    ...FEEDBACK_KINDS.map(([v, l]) => el('option', { text: l, attrs: { value: v } })));
  const corrected = el('input', { type: 'text', placeholder: 'What should it say?', attrs: { 'aria-label': 'Correction', maxlength: 300 } });
  const send = el('button', {
    type: 'button',
    className: 'btn btn-secondary btn-xs',
    text: 'Save correction',
    on: {
      click: async () => {
        if (!state.reviewerName) {
          showFeedback('warning', 'Add your reviewer name under Suggested Replies first — corrections are attributed to a person.');
          return;
        }
        if (!corrected.value.trim()) return;
        send.disabled = true;
        try {
          await apiPost('/api/feedback', {
            kind: kind.value, targetId, original: String(original || '').slice(0, 300),
            corrected: corrected.value.trim(), actor: state.reviewerName,
          });
          showFeedback('success', 'Saved locally as a correction. It does not change future results by itself.');
          onDone?.();
        } catch (e) {
          showFeedback('error', e.message);
        } finally {
          send.disabled = false;
        }
      },
    },
  });
  return el('div', { className: 'row-wrap' }, kind, corrected, send);
}

async function showTimeline(host, threadId) {
  clearNode(host);
  try {
    const t = await apiGet(`/api/timeline?threadId=${encodeURIComponent(threadId)}`);
    if (!t.items.length) {
      host.appendChild(el('div', { className: 'priority-row-meta', text: 'Nothing notable was recognised in this conversation.' }));
      return;
    }
    for (const e of t.items) {
      host.appendChild(el('div', { className: 'priority-row-meta' },
        el('strong', { text: `${String(e.kind).replace('_', ' ')}: ` }), e.text || '',
        e.at ? ` (${formatShortDate(e.at)})` : ''));
    }
  } catch (err) {
    host.appendChild(el('div', { className: 'priority-row-meta', text: err.message }));
  }
}

function briefingCard(item) {
  const [label, tone] = KIND_LABEL[item.kind] || [item.kind, 'neutral'];
  const timeline = el('div', { className: 'stack-sm' });
  const fb = el('div', { className: 'hidden' });
  return el('section', { className: 'card card-compact stack-sm' },
    el('div', { className: 'row-between' }, el('strong', { text: item.title }), badge(label, tone)),
    el('div', { text: item.why }),
    item.dueDate ? el('div', { className: 'priority-row-meta', text: `${item.overdue ? 'Overdue — ' : 'Due '}${item.dueDate}` }) : null,
    citations(item.evidence),
    el('div', { className: 'row-wrap' },
      el('button', { type: 'button', className: 'btn btn-ghost btn-xs', text: 'Show timeline', on: { click: () => showTimeline(timeline, item.threadId) } }),
      el('button', { type: 'button', className: 'btn btn-ghost btn-xs', text: 'This looks wrong', on: { click: () => fb.classList.toggle('hidden') } }),
    ),
    timeline,
    (() => { fb.appendChild(feedbackForm(item.messageId, item.title)); return fb; })(),
  );
}

export async function renderBriefing(container, ctx) {
  const [briefing, commitments, ov, ai] = await Promise.all([
    apiGet('/api/briefing'), apiGet('/api/commitments'), apiGet('/api/overview'), apiGet('/api/ai-metrics'),
  ]);
  if (ctx?.updateShellMeta) ctx.updateShellMeta(ov);
  clearNode(container);
  const root = el('div', { className: 'stack' });

  root.appendChild(el('section', { className: 'card card-compact' },
    el('strong', { text: 'Today’s briefing' }),
    el('div', { className: 'priority-row-meta', text: briefing.note }),
    el('div', { className: 'priority-row-meta',
      text: `Left out on purpose: ${briefing.omitted.informational} informational, ${briefing.omitted.completed} completed, ${briefing.omitted.unsafeMessages} flagged as unsafe.` })));

  if (!briefing.items.length) {
    root.appendChild(emptyState({ title: 'Nothing needs you right now', description: 'No recognised requests, promises or deadlines are waiting. Sync the inbox to refresh.' }));
  } else {
    for (const item of briefing.items) root.appendChild(briefingCard(item));
  }

  const open = commitments.items.filter((c) => c.status !== 'completed' && c.status !== 'suggested');
  root.appendChild(el('section', { className: 'card stack-sm' },
    el('div', { className: 'row-between' }, el('strong', { text: 'Commitments' }), badge(`${open.length} open`, open.length ? 'attention' : 'neutral')),
    ...open.slice(0, 15).map((c) => el('div', { className: 'stack-sm' },
      el('div', {}, el('strong', { text: `${c.ownerName}: ` }), c.description,
        ' ', badge(`${c.status} · ${c.confidence} confidence`, c.status === 'confirmed' ? 'brand' : 'neutral'),
        c.correction ? badge(`corrected by ${c.correction.actor} — a person’s statement, not email evidence`, 'info') : null),
      c.dueDate ? el('div', { className: 'priority-row-meta', text: `Due ${c.dueDate}` }) : null,
      citations(c.evidence),
      feedbackForm(c.id, c.description))),
    open.length ? null : el('div', { className: 'priority-row-meta', text: 'No open commitments recognised.' })));

  const out = el('div', { className: 'stack-sm' });
  const q = el('input', { type: 'text', placeholder: 'e.g. Which customers are waiting for a response?', attrs: { 'aria-label': 'Ask about the local mailbox', maxlength: 300 } });
  const ask = el('button', { type: 'button', className: 'btn btn-primary btn-sm', text: 'Ask',
    on: { click: async () => {
      clearNode(out);
      if (q.value.trim().length < 3) return;
      try {
        const r = await apiGet(`/api/mailbox-question?q=${encodeURIComponent(q.value.trim())}`);
        out.appendChild(el('div', { className: 'priority-row-meta', text: r.notice || '' }));
        for (const x of r.results || []) {
          out.appendChild(el('div', { className: 'stack-sm' }, el('div', {}, el('strong', { text: x.title || '' }), ' ', x.detail || ''), citations(x.evidence)));
        }
        if (!r.answerable) out.appendChild(el('div', { className: 'priority-row-meta', text: 'Supported questions: ' + (r.supportedQuestions || []).join(' · ') }));
      } catch (e) { out.appendChild(el('div', { text: e.message })); }
    } } });
  root.appendChild(el('section', { className: 'card stack-sm' },
    el('strong', { text: 'Ask about your mailbox' }),
    el('div', { className: 'priority-row-meta', text: 'Not a chatbot: it answers a fixed set of question types from the local cache and says when it cannot.' }),
    el('div', { className: 'row-wrap' }, q, ask), out));

  root.appendChild(el('div', { className: 'priority-row-meta',
    text: `Assistant calls this session: ${ai.calls} (${ai.failures} failed)${ai.latencyMs.p95 !== null ? `, p95 ${ai.latencyMs.p95} ms` : ''}. ${ai.note}` }));

  container.appendChild(root);
}
