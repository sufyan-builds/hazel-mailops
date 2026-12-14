/**
 * Reusable Hazel UI primitives: badges, avatars, disclosures, empty/skeleton states,
 * feedback banners, and the focus-trapped Approval Confirmation Modal.
 */
import { clearNode, el, initialsFor, svgIcon } from './dom.js';

export function badge(label, tone = 'neutral', iconName = null) {
  const cls = tone && tone !== 'neutral' ? `badge badge-${tone}` : 'badge';
  return el('span', { className: cls }, iconName ? svgIcon(iconName, 12) : null, label);
}

export function avatar(name, danger = false) {
  return el('span', {
    className: danger ? 'avatar avatar-danger' : 'avatar',
    text: initialsFor(name),
    attrs: { 'aria-hidden': 'true' },
  });
}

export function disclosure(summaryLabel, contentNodes, openByDefault = false) {
  const details = el('details', { className: 'disclosure' });
  if (openByDefault) details.open = true;
  details.appendChild(el('summary', { text: summaryLabel }));
  details.appendChild(el('div', { className: 'disclosure-body' }, ...contentNodes));
  return details;
}

export function emptyState({ title, description, actions = [] }) {
  return el(
    'div',
    { className: 'empty-state' },
    el('h3', { text: title }),
    el('p', { text: description }),
    actions.length > 0 ? el('div', { className: 'row-wrap row-center' }, ...actions) : null,
  );
}

export function skeletonPane() {
  return el(
    'div',
    { className: 'skeleton-stack', attrs: { 'aria-busy': 'true', 'aria-label': 'Loading content' } },
    el('div', { className: 'skeleton skeleton-hero' }),
    el('div', { className: 'skeleton skeleton-pane' }),
  );
}

export function showFeedback(type, message, actionBtn = null) {
  const region = document.getElementById('global-feedback');
  if (!region) return;
  clearNode(region);

  const alertType = type === 'error' ? 'alert-error' : type === 'warning' ? 'alert-warning' : type === 'success' ? 'alert-success' : 'alert-info';
  const role = type === 'error' ? 'alert' : 'status';
  const dismiss = el('button', {
    className: 'btn btn-ghost btn-xs',
    type: 'button',
    text: 'Dismiss',
    on: { click: () => clearNode(region) },
  });

  region.appendChild(
    el(
      'div',
      { className: `alert ${alertType}`, attrs: { role } },
      el('div', { className: 'alert-content', text: message }),
      el('div', { className: 'row-wrap' }, actionBtn, dismiss),
    ),
  );
}

export function clearFeedback() {
  const region = document.getElementById('global-feedback');
  if (region) clearNode(region);
}

/* ============================================================================
 * FOCUS-TRAPPED APPROVAL CONFIRMATION MODAL
 * ========================================================================== */
let activeModalConfirm = null;
let previousFocusEl = null;

function getFocusableInModal(modal) {
  return Array.from(
    modal.querySelectorAll('button:not([disabled]), input:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'),
  ).filter((node) => node.offsetParent !== null);
}

function handleModalKeydown(e) {
  const modal = document.getElementById('approval-modal');
  if (!modal || modal.classList.contains('hidden')) return;

  if (e.key === 'Escape') {
    e.preventDefault();
    closeApprovalModal();
    return;
  }

  if (e.key === 'Tab') {
    const focusable = getFocusableInModal(modal);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
}

export function initApprovalModal() {
  document.getElementById('modal-close-btn')?.addEventListener('click', closeApprovalModal);
  document.getElementById('modal-cancel-btn')?.addEventListener('click', closeApprovalModal);
  document.getElementById('approval-modal')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeApprovalModal();
  });
  document.getElementById('modal-confirm-btn')?.addEventListener('click', async () => {
    if (typeof activeModalConfirm !== 'function') return;
    const confirmBtn = document.getElementById('modal-confirm-btn');
    if (confirmBtn) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Saving approval…';
    }
    try {
      await activeModalConfirm();
    } finally {
      if (confirmBtn) confirmBtn.textContent = 'Approve & Save Locally';
    }
  });
  document.addEventListener('keydown', handleModalKeydown);
}

export function openApprovalModal({ draft, version, actor, onConfirm }) {
  const modal = document.getElementById('approval-modal');
  const body = document.getElementById('approval-modal-body');
  const confirmBtn = document.getElementById('modal-confirm-btn');
  if (!modal || !body || !confirmBtn) return;

  previousFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  clearNode(body);
  confirmBtn.disabled = true;
  confirmBtn.textContent = 'Approve & Save Locally';

  const checkbox = el('input', { type: 'checkbox', id: 'approval-exact-confirm' });
  checkbox.addEventListener('change', () => {
    confirmBtn.disabled = !checkbox.checked;
  });

  body.appendChild(
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'To' }),
      el('dd', { text: version.recipient }),
      el('dt', { text: 'Subject' }),
      el('dd', { text: version.subject }),
      el('dt', { text: 'Reply version' }),
      el('dd', { text: `Version ${version.versionNumber}` }),
      el('dt', { text: 'Approved by' }),
      el('dd', { text: actor }),
    ),
  );

  body.appendChild(
    el(
      'div',
      { className: 'approval-boundary-box' },
      el(
        'ul',
        {},
        el(
          'li',
          {},
          el('strong', { text: 'What approving does: ' }),
          `Locks and saves this exact reply (Version ${version.versionNumber}) on this computer under your name.`,
        ),
        el(
          'li',
          {},
          el('strong', { text: 'What approving does NOT do: ' }),
          'It does not send an email and does not add a draft to Gmail. Hazel never sends emails automatically.',
        ),
      ),
    ),
  );

  body.appendChild(
    el(
      'label',
      { className: 'confirm-check', attrs: { for: 'approval-exact-confirm' } },
      checkbox,
      el('span', {
        text: `I have read this exact reply (Version ${version.versionNumber}) and want to approve and save it locally. I understand no email will be sent.`,
      }),
    ),
  );

  body.appendChild(
    disclosure('Technical details', [
      el(
        'dl',
        { className: 'meta-dl' },
        el('dt', { text: 'Draft ID' }),
        el('dd', { className: 'mono', text: draft.draftId }),
        el('dt', { text: 'Lock version' }),
        el('dd', { className: 'mono', text: String(draft.lockVersion) }),
        el('dt', { text: 'Content hash (SHA-256)' }),
        el('dd', { className: 'mono', text: version.contentHash }),
      ),
    ]),
  );

  activeModalConfirm = onConfirm;
  modal.classList.remove('hidden');
  checkbox.focus();
}

export function closeApprovalModal() {
  const modal = document.getElementById('approval-modal');
  if (!modal) return;
  modal.classList.add('hidden');
  activeModalConfirm = null;
  if (previousFocusEl && typeof previousFocusEl.focus === 'function') {
    previousFocusEl.focus();
  }
  previousFocusEl = null;
}
