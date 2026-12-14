/**
 * Drafts & Approvals view — Centerpiece editorial review workspace.
 *
 * Preserves every Phase 5 & Phase 6 safety invariant:
 *  - Explicit human reviewer name validation (client + authoritative server check)
 *  - Mandatory Approval Confirmation Modal binding exact versionNumber + SHA-256 contentHash + lockVersion
 *  - Immutable approved versions (revisions always create a new unapproved version)
 *  - Local-only drafting (never sends emails or modifies Gmail)
 */
import { apiGet, apiPost } from '../api.js';
import {
  avatar,
  badge,
  closeApprovalModal,
  disclosure,
  emptyState,
  openApprovalModal,
  showFeedback,
  skeletonPane,
} from '../components.js';
import {
  formatConfidenceBand,
  formatDecision,
  formatDraftExplanationForUser,
  formatDraftStatus,
  formatExternalSyncStatus,
  formatManualEditNote,
  validateReviewerNameClient,
} from '../copy.js';
import { clearNode, el, formatDateTime, formatShortDate, parseSender, svgIcon } from '../dom.js';
import { buildHash, navigateTo, saveReviewerName, state } from '../state.js';

const QUICK_REFINEMENTS = [
  'Make it shorter and more direct.',
  'Use a more formal and polished tone.',
  'Ask for two preferred meeting times.',
  'Make the tone warmer and more empathetic.',
];

let draftsCtx = null;
let draftsSplitEl = null;
let draftsQueueEl = null;
let draftsDetailEl = null;
let draftDetailSeq = 0;

function updateSelectedDraftHighlight(draftId) {
  if (!draftsQueueEl) return;
  for (const btn of draftsQueueEl.querySelectorAll('.queue-item')) {
    const isSel = btn.dataset.draftId === draftId;
    btn.classList.toggle('selected', isSel);
    if (isSel) btn.setAttribute('aria-current', 'true');
    else btn.removeAttribute('aria-current');
  }
}

export function isDraftsMounted() {
  return Boolean(draftsSplitEl && draftsDetailEl && document.body.contains(draftsSplitEl));
}

export async function selectDraftInPlace(draftId) {
  if (!isDraftsMounted()) return false;
  state.selectedDraftId = draftId;
  updateSelectedDraftHighlight(draftId);

  if (draftId) {
    draftsSplitEl.classList.toggle('mobile-detail-open', state.mobileDetailOpen);
    await loadDraftReviewStudio(draftId, draftsDetailEl);
  } else {
    draftsSplitEl.classList.remove('mobile-detail-open');
    clearNode(draftsDetailEl);
    draftsDetailEl.appendChild(
      emptyState({
        title: 'Choose a suggested reply',
        description: 'Pick any reply from the list to compare it with the original email and decide what to do.',
      }),
    );
  }
  return true;
}

async function loadDraftReviewStudio(draftId, detailPane) {
  const reqId = ++draftDetailSeq;
  clearNode(detailPane);
  detailPane.appendChild(skeletonPane());

  let data;
  try {
    data = await apiGet(`/api/drafts/${encodeURIComponent(draftId)}`);
  } catch (err) {
    if (reqId !== draftDetailSeq) return;
    clearNode(detailPane);
    detailPane.appendChild(
      emptyState({
        title: 'Draft could not be loaded',
        description: err.message,
      }),
    );
    return;
  }

  if (reqId !== draftDetailSeq) return;
  clearNode(detailPane);

  const bundle = data.bundle;
  const draft = bundle.draft;
  const ver = bundle.currentVersion;
  const statusInfo = formatDraftStatus(draft.status);
  const extSync = data.externalSync || { status: 'local_only' };
  const extSyncInfo = formatExternalSyncStatus(extSync.status);
  const confBand = formatConfidenceBand(ver.confidence, false);
  const sourceSender = parseSender(data.sourceEmail?.from || draft.sourceSenderRedacted);

  const studio = el('article', { className: 'card stack' });

  // Mobile Back button
  studio.appendChild(
    el('button', {
      type: 'button',
      className: 'btn btn-ghost btn-xs mobile-back-btn',
      text: '← Back to Replies',
      on: {
        click: () => {
          state.mobileDetailOpen = false;
          if (draftsSplitEl) draftsSplitEl.classList.remove('mobile-detail-open');
        },
      },
    }),
  );

  // Studio Header (clean, focused status pills — technical details stay below)
  const headerPills = [badge(statusInfo.label, statusInfo.tone)];
  if (bundle.versions.length > 1) {
    headerPills.push(badge(`Version ${ver.versionNumber} of ${bundle.versions.length}`, 'neutral'));
  }
  if (draft.status === 'approved' && extSync.status !== 'local_only') {
    headerPills.push(badge(extSyncInfo.label, extSyncInfo.tone));
  } else if (draft.status !== 'approved') {
    headerPills.push(badge('Never sent automatically', 'info'));
  }
  headerPills.push(
    ver.validationPassed
      ? badge('Safety check passed', 'positive', 'check')
      : badge('Needs attention', 'danger', 'alert'),
  );
  if (confBand.tone === 'attention') {
    headerPills.push(badge(confBand.label, confBand.tone));
  }

  studio.appendChild(
    el(
      'div',
      { className: 'card-header' },
      el(
        'div',
        { className: 'stack-sm' },
        el('h3', { className: 'card-title', text: ver.subject }),
        el('div', { className: 'row-wrap' }, ...headerPills),
      ),
      data.sourceEmail
        ? el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            text: 'Open Original Email →',
            on: { click: () => navigateTo('inbox', { messageId: data.sourceEmail.id }) },
          })
        : null,
    ),
  );

  // Side-by-side comparison: Original Email vs Suggested Reply
  const originalPanel = el('section', { className: 'reply-card-surface' });
  originalPanel.appendChild(
    el(
      'div',
      { className: 'row-wrap' },
      avatar(sourceSender.name),
      el(
        'div',
        {},
        el('div', { className: 'priority-row-title', text: 'Original email' }),
        el('div', {
          className: 'priority-row-meta',
          text: `${sourceSender.name}${sourceSender.email && sourceSender.email !== sourceSender.name ? ` <${sourceSender.email}>` : ''}`,
        }),
      ),
    ),
  );

  if (data.sourceEmail) {
    originalPanel.appendChild(
      el('div', {
        className: 'priority-row-meta',
        text: `Subject: ${data.sourceEmail.subject} • ${formatDateTime(data.sourceEmail.receivedAt)}`,
      }),
    );
    originalPanel.appendChild(el('div', { className: 'prose-box', text: data.sourceEmail.body }));
  } else {
    originalPanel.appendChild(
      el(
        'div',
        { className: 'alert alert-warning' },
        el('div', {
          className: 'alert-content',
          text:
            data.sourceEmailWarning ||
            `Source email "${draft.sourceSubjectRedacted}" was not found in the local mailbox snapshot.`,
        }),
      ),
    );
  }

  if (data.threadContextWarning) {
    originalPanel.appendChild(
      el(
        'div',
        { className: 'alert alert-warning' },
        el('div', { className: 'alert-content', text: data.threadContextWarning }),
      ),
    );
  }

  if ((data.threadContext || []).length > 0) {
    const priorNodes = data.threadContext.map((tm) => {
      const tmSender = parseSender(tm.from);
      return el(
        'div',
        { className: 'thread-card' },
        el(
          'div',
          { className: 'row-between' },
          el('strong', { text: tmSender.name }),
          el('span', { className: 'priority-row-meta', text: formatDateTime(tm.receivedAt) }),
        ),
        el('div', { className: 'prose-box', text: tm.body }),
      );
    });
    originalPanel.appendChild(
      disclosure(`Earlier in this conversation (${data.threadContext.length})`, priorNodes, false),
    );
  }

  const relatedHistory = (data.relatedContext || []).filter((r) => r.matchType === 'related_history');
  if (relatedHistory.length > 0) {
    const relNodes = relatedHistory.map((rel) => {
      const rs = parseSender(rel.from);
      return el(
        'div',
        { className: 'related-row' },
        el(
          'div',
          { className: 'priority-row-body' },
          el(
            'div',
            { className: 'row-wrap' },
            el('strong', { text: `${rs.name} — ${rel.subject}` }),
            badge('Earlier email', 'neutral'),
          ),
          el('div', { className: 'priority-row-meta', text: rel.snippet }),
        ),
      );
    });
    originalPanel.appendChild(
      disclosure(`Related emails (${relatedHistory.length})`, relNodes, false),
    );
  }

  const replyPanel = el('section', { className: 'reply-card-surface reply-card-surface-primary' });
  replyPanel.appendChild(
    el(
      'div',
      { className: 'row-between' },
      el('strong', {
        text: bundle.versions.length > 1 ? `Suggested reply (Version ${ver.versionNumber})` : 'Suggested reply',
      }),
      el('span', { className: 'priority-row-meta', text: formatDateTime(ver.createdAt) }),
    ),
  );
  replyPanel.appendChild(
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'To' }),
      el('dd', { text: ver.recipient }),
      el('dt', { text: 'Subject' }),
      el('dd', { text: ver.subject }),
    ),
  );
  replyPanel.appendChild(el('div', { className: 'prose-box-reply', text: ver.body }));

  if (ver.explanation) {
    const cleanExpl = formatDraftExplanationForUser(ver.explanation);
    replyPanel.appendChild(
      el('div', { className: 'priority-row-meta', text: cleanExpl }),
    );
  }

  if (ver.revisionInstruction) {
    const cleanNote = formatManualEditNote(ver.revisionInstruction);
    replyPanel.appendChild(
      el('div', {
        className: 'alert alert-info',
        text: `Your note: “${cleanNote}”`,
      }),
    );
  }

  if ((ver.missingInformation || []).length > 0) {
    const ul = el('ul', {});
    for (const item of ver.missingInformation) ul.appendChild(el('li', { text: item }));
    replyPanel.appendChild(
      el('div', { className: 'checklist-callout' }, el('strong', { text: 'Double-check before approving' }), ul),
    );
  }

  if ((ver.securityWarnings || []).length > 0 || (ver.validationErrors || []).length > 0) {
    const issues = [...(ver.securityWarnings || []), ...(ver.validationErrors || [])];
    const ul = el('ul', {});
    for (const issue of issues) ul.appendChild(el('li', { text: issue }));
    replyPanel.appendChild(
      el(
        'div',
        { className: 'alert alert-error', attrs: { role: 'alert' } },
        el('div', { className: 'alert-content' }, el('strong', { text: 'Needs attention before approving' }), ul),
      ),
    );
  }

  studio.appendChild(el('div', { className: 'review-compare' }, originalPanel, replyPanel));

  // Decision Bar (Reviewer Identity + Explicit Actions + Inline Drawers)
  const decisionBar = el('section', { className: 'decision-bar', attrs: { 'aria-label': 'Human review actions' } });

  const inlineErr = el('div', { className: 'alert alert-error hidden', attrs: { role: 'alert' } });
  const setInlineError = (msg) => {
    if (!msg) {
      inlineErr.classList.add('hidden');
      inlineErr.textContent = '';
    } else {
      inlineErr.classList.remove('hidden');
      inlineErr.textContent = msg;
    }
  };

  // Reviewer identity widget
  const reviewerStrip = el('div', { className: 'reviewer-strip' });
  let editingReviewer = !state.reviewerName;
  let reviewerInputEl = null;

  const renderReviewerStrip = () => {
    clearNode(reviewerStrip);
    if (!editingReviewer && state.reviewerName) {
      reviewerInputEl = null;
      reviewerStrip.appendChild(
        el(
          'div',
          { className: 'row-wrap' },
          el('span', { className: 'priority-row-meta', text: 'Your name:' }),
          el('strong', { text: state.reviewerName }),
        ),
      );
      reviewerStrip.appendChild(
        el('button', {
          type: 'button',
          className: 'btn btn-ghost btn-xs',
          text: 'Change name',
          on: {
            click: () => {
              editingReviewer = true;
              renderReviewerStrip();
              reviewerInputEl?.focus();
            },
          },
        }),
      );
    } else {
      reviewerInputEl = el('input', {
        id: 'draft-reviewer-input',
        type: 'text',
        className: 'input',
        placeholder: 'e.g. Alex Rivera',
        value: state.reviewerName,
        attrs: { 'aria-label': 'Your name for activity history' },
      });
      const saveBtn = el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-xs',
        text: 'Save',
        on: {
          click: () => {
            const v = validateReviewerNameClient(reviewerInputEl.value);
            if (!v.ok) {
              setInlineError(v.error);
              return;
            }
            setInlineError('');
            saveReviewerName(v.value);
            editingReviewer = false;
            renderReviewerStrip();
          },
        },
      });
      reviewerStrip.appendChild(
        el(
          'div',
          { className: 'row-wrap' },
          el('label', { attrs: { for: 'draft-reviewer-input' }, text: 'Your name:' }),
          reviewerInputEl,
          saveBtn,
        ),
      );
      reviewerStrip.appendChild(
        el('span', { className: 'priority-row-meta', text: 'Saved with your decision in Activity' }),
      );
    }
  };

  const resolveValidatedActor = () => {
    const raw = reviewerInputEl ? reviewerInputEl.value : state.reviewerName;
    const v = validateReviewerNameClient(raw);
    if (!v.ok) {
      setInlineError(v.error);
      if (!reviewerInputEl) {
        editingReviewer = true;
        renderReviewerStrip();
      }
      reviewerInputEl?.focus();
      return null;
    }
    setInlineError('');
    if (v.value !== state.reviewerName) {
      saveReviewerName(v.value);
      editingReviewer = false;
      renderReviewerStrip();
    }
    return v.value;
  };

  const canAct =
    draft.status === 'pending_review' ||
    draft.status === 'approved' ||
    draft.status === 'revision_requested';

  if (canAct) {
    renderReviewerStrip();
    decisionBar.appendChild(reviewerStrip);
  }
  decisionBar.appendChild(inlineErr);

  // Direct Manual Edit inline drawer (creates immutable new version pending fresh approval)
  const editDrawer = el('div', { className: 'inline-drawer hidden' });
  const editSubjectInput = el('input', {
    id: 'edit-draft-subject-input',
    type: 'text',
    className: 'input',
    value: ver.subject,
    attrs: { 'aria-label': 'Edit reply subject', maxlength: '200' },
  });
  const editBodyTextarea = el('textarea', {
    id: 'edit-draft-body-input',
    className: 'textarea',
    value: ver.body,
    attrs: { 'aria-label': 'Edit reply body', rows: '7' },
  });
  const editNoteInput = el('input', {
    id: 'edit-draft-note-input',
    type: 'text',
    className: 'input',
    placeholder: 'Optional note on what you edited (saved in History)…',
    attrs: { 'aria-label': 'Optional edit note', maxlength: '300' },
  });
  editDrawer.appendChild(el('strong', { text: 'Edit this reply directly' }));
  editDrawer.appendChild(
    el('p', {
      className: 'card-sub',
      text: `Saving creates Version ${draft.currentVersion + 1} locally for your review and fresh approval. Previous versions stay preserved in history.`,
    }),
  );
  editDrawer.appendChild(el('label', { attrs: { for: 'edit-draft-subject-input' }, text: 'Subject' }));
  editDrawer.appendChild(editSubjectInput);
  editDrawer.appendChild(el('label', { attrs: { for: 'edit-draft-body-input' }, text: 'Reply text' }));
  editDrawer.appendChild(editBodyTextarea);
  editDrawer.appendChild(editNoteInput);
  editDrawer.appendChild(
    el(
      'div',
      { className: 'row-wrap' },
      el('button', {
        id: 'save-edited-draft-btn',
        type: 'button',
        className: 'btn btn-primary btn-sm',
        text: `Save Edited Reply (Version ${draft.currentVersion + 1})`,
        on: {
          click: async (e) => {
            const actor = resolveValidatedActor();
            if (!actor) return;
            const subject = editSubjectInput.value.trim();
            const body = editBodyTextarea.value.trim();
            const note = editNoteInput.value.trim();
            if (!subject) {
              setInlineError('Please enter a subject line before saving.');
              editSubjectInput.focus();
              return;
            }
            if (body.length < 5) {
              setInlineError('Reply text must be at least 5 characters.');
              editBodyTextarea.focus();
              return;
            }
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = 'Saving edited version…';
            try {
              const res = await apiPost(`/api/drafts/${encodeURIComponent(draft.draftId)}/edit`, {
                actor,
                subject,
                body,
                ...(note ? { note } : {}),
                expectedLockVersion: draft.lockVersion,
              });
              const nextVer = res.bundle?.draft?.currentVersion ?? draft.currentVersion + 1;
              showFeedback(
                'success',
                `Saved your edits as Version ${nextVer} locally. Review and approve Version ${nextVer} when ready (nothing was sent).`,
              );
              state.draftStatusFilter = 'pending_review';
              state.selectedDraftId = draft.draftId;
              window.history.replaceState(null, '', buildHash('drafts', draft.draftId));
              if (draftsCtx) await draftsCtx.refreshCurrentView();
            } catch (err) {
              setInlineError(err.message);
            } finally {
              btn.disabled = false;
              btn.textContent = `Save Edited Reply (Version ${draft.currentVersion + 1})`;
            }
          },
        },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        text: 'Cancel',
        on: { click: () => editDrawer.classList.add('hidden') },
      }),
    ),
  );

  // Revision inline drawer (shared by pending_review and approved-revise)
  const revisionDrawer = el('div', { className: 'inline-drawer hidden' });
  const revTextarea = el('textarea', {
    id: 'revision-instructions-input',
    className: 'textarea',
    placeholder: 'Tell Hazel how to adjust this reply (e.g. shorter, warmer, ask for two preferred times)…',
    attrs: { 'aria-label': 'Revision instructions' },
  });

  const chipsRow = el(
    'div',
    { className: 'row-wrap' },
    ...QUICK_REFINEMENTS.map((promptText) =>
      el('button', {
        type: 'button',
        className: 'chip',
        text: promptText,
        on: {
          click: () => {
            revTextarea.value = revTextarea.value.trim()
              ? `${revTextarea.value.trim()} ${promptText}`
              : promptText;
            revTextarea.focus();
          },
        },
      }),
    ),
  );

  revisionDrawer.appendChild(el('strong', { text: 'Tell Hazel what to change' }));
  revisionDrawer.appendChild(
    el('p', {
      className: 'card-sub',
      text: 'Your previous version stays safely saved in history. The updated reply will come back here for your review before it can be approved.',
    }),
  );
  revisionDrawer.appendChild(chipsRow);
  revisionDrawer.appendChild(revTextarea);
  revisionDrawer.appendChild(
    el(
      'div',
      { className: 'row-wrap' },
      el('button', {
        type: 'button',
        className: 'btn btn-primary btn-sm',
        text: `Write Updated Reply (Version ${draft.currentVersion + 1})`,
        on: {
          click: async (e) => {
            const actor = resolveValidatedActor();
            if (!actor) return;
            const instructions = revTextarea.value.trim();
            if (instructions.length < 3) {
              setInlineError('Please tell Hazel briefly what to change (at least 3 characters).');
              revTextarea.focus();
              return;
            }
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = 'Writing updated reply…';
            try {
              const res = await apiPost(`/api/drafts/${encodeURIComponent(draft.draftId)}/revise`, {
                versionNumber: ver.versionNumber,
                expectedLockVersion: draft.lockVersion,
                actor,
                instructions,
                generateNow: true,
              });
              const nextVer = res.generated?.bundle?.draft?.currentVersion;
              showFeedback(
                'success',
                nextVer
                  ? `Updated reply ready (Version ${nextVer}). Version ${ver.versionNumber} is kept safely in history.`
                  : 'Your change request was saved.',
              );
              state.draftStatusFilter = 'pending_review';
              state.selectedDraftId = draft.draftId;
              window.history.replaceState(null, '', buildHash('drafts', draft.draftId));
              if (draftsCtx) await draftsCtx.refreshCurrentView();
            } catch (err) {
              setInlineError(err.message);
            } finally {
              btn.disabled = false;
              btn.textContent = `Write Updated Reply (Version ${draft.currentVersion + 1})`;
            }
          },
        },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        text: 'Cancel',
        on: { click: () => revisionDrawer.classList.add('hidden') },
      }),
    ),
  );

  // Reject inline drawer
  const rejectDrawer = el('div', { className: 'inline-drawer hidden' });
  const rejectTextarea = el('textarea', {
    id: 'reject-reason-input',
    className: 'textarea',
    placeholder: 'Optional note on why you rejected this reply (saved in History)…',
    attrs: { 'aria-label': 'Rejection reason (optional)' },
  });
  rejectDrawer.appendChild(el('strong', { text: 'Reject this reply' }));
  rejectDrawer.appendChild(rejectTextarea);
  rejectDrawer.appendChild(
    el(
      'div',
      { className: 'row-wrap' },
      el('button', {
        type: 'button',
        className: 'btn btn-danger-outline btn-sm',
        text: 'Reject Reply',
        on: {
          click: async (e) => {
            const actor = resolveValidatedActor();
            if (!actor) return;
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = 'Rejecting…';
            try {
              const reason = rejectTextarea.value.trim();
              await apiPost(`/api/drafts/${encodeURIComponent(draft.draftId)}/reject`, {
                versionNumber: ver.versionNumber,
                expectedLockVersion: draft.lockVersion,
                actor,
                ...(reason ? { reason } : {}),
              });
              showFeedback('warning', `Reply rejected (Version ${ver.versionNumber}). Saved in your History.`);
              state.draftStatusFilter = 'rejected';
              state.selectedDraftId = draft.draftId;
              window.history.replaceState(null, '', buildHash('drafts', draft.draftId));
              if (draftsCtx) await draftsCtx.refreshCurrentView();
            } catch (err) {
              setInlineError(err.message);
            } finally {
              btn.disabled = false;
              btn.textContent = 'Reject Reply';
            }
          },
        },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        text: 'Cancel',
        on: { click: () => rejectDrawer.classList.add('hidden') },
      }),
    ),
  );

  // Status-specific decision controls
  if (draft.status === 'pending_review') {
    const blocked = draft.hasBlockingWarning || !ver.validationPassed;
    const approveBtn = el('button', {
      type: 'button',
      className: 'btn btn-primary',
      disabled: blocked,
      text: bundle.versions.length > 1 ? `Approve Version ${ver.versionNumber}` : 'Approve This Reply',
      on: {
        click: () => {
          const actor = resolveValidatedActor();
          if (!actor) return;
          openApprovalModal({
            draft,
            version: ver,
            actor,
            onConfirm: async () => {
              try {
                await apiPost(`/api/drafts/${encodeURIComponent(draft.draftId)}/approve`, {
                  versionNumber: ver.versionNumber,
                  expectedContentHash: ver.contentHash,
                  expectedLockVersion: draft.lockVersion,
                  actor,
                  confirmedExactVersion: true,
                });
                closeApprovalModal();
                showFeedback(
                  'success',
                  `Approved and saved locally by ${actor} (Version ${ver.versionNumber}). No email was sent and nothing was added to Gmail.`,
                );
                state.draftStatusFilter = 'approved';
                state.selectedDraftId = draft.draftId;
                window.history.replaceState(null, '', buildHash('drafts', draft.draftId));
                if (draftsCtx) await draftsCtx.refreshCurrentView();
              } catch (err) {
                closeApprovalModal();
                if (err.status === 409) {
                  const reloadBtn = el('button', {
                    type: 'button',
                    className: 'btn btn-secondary btn-xs',
                    text: 'Reload Latest Version',
                    on: { click: () => loadDraftReviewStudio(draft.draftId, detailPane) },
                  });
                  showFeedback(
                    'warning',
                    'This reply changed before your approval could be saved. Reload and review the latest version first.',
                    reloadBtn,
                  );
                } else {
                  setInlineError(err.message);
                }
              }
            },
          });
        },
      },
    });

    const editToggle = el('button', {
      id: 'edit-draft-toggle-btn',
      type: 'button',
      className: 'btn btn-secondary',
      text: 'Edit Reply',
      on: {
        click: () => {
          revisionDrawer.classList.add('hidden');
          rejectDrawer.classList.add('hidden');
          editDrawer.classList.toggle('hidden');
          if (!editDrawer.classList.contains('hidden')) editBodyTextarea.focus();
        },
      },
    });

    const reviseToggle = el('button', {
      type: 'button',
      className: 'btn btn-secondary',
      text: 'Ask for Changes',
      on: {
        click: () => {
          editDrawer.classList.add('hidden');
          rejectDrawer.classList.add('hidden');
          revisionDrawer.classList.toggle('hidden');
          if (!revisionDrawer.classList.contains('hidden')) revTextarea.focus();
        },
      },
    });

    const rejectToggle = el('button', {
      type: 'button',
      className: 'btn btn-danger-outline',
      text: 'Reject',
      on: {
        click: () => {
          editDrawer.classList.add('hidden');
          revisionDrawer.classList.add('hidden');
          rejectDrawer.classList.toggle('hidden');
          if (!rejectDrawer.classList.contains('hidden')) rejectTextarea.focus();
        },
      },
    });

    decisionBar.appendChild(el('div', { className: 'row-wrap' }, approveBtn, editToggle, reviseToggle, rejectToggle));
    decisionBar.appendChild(editDrawer);
    decisionBar.appendChild(revisionDrawer);
    decisionBar.appendChild(rejectDrawer);
  } else if (draft.status === 'approved') {
    const syncAlertClass =
      extSync.status === 'sync_failed'
        ? 'alert alert-error'
        : extSync.status === 'sync_uncertain'
          ? 'alert alert-warning'
          : 'alert alert-success';
    const syncHeading =
      extSync.status === 'gmail_draft_created'
        ? `Approved (Version ${draft.approvedVersion}) — saved as a Gmail draft, not sent`
        : extSync.status === 'sync_failed'
          ? `Approved locally (Version ${draft.approvedVersion}) — could not save to Gmail`
          : extSync.status === 'sync_uncertain'
            ? `Approved locally (Version ${draft.approvedVersion}) — Gmail draft status unconfirmed`
            : `Approved and saved locally (not sent)`;
    const syncDetail =
      extSync.status === 'gmail_draft_created'
        ? `Saved in your Gmail Drafts folder (ID: ${extSync.externalDraftId}). Hazel never sends emails automatically.`
        : extSync.status === 'sync_failed' || extSync.status === 'sync_uncertain'
          ? extSync.lastErrorMessage || 'You can check or retry saving to Gmail once a live account is connected.'
          : 'This reply is saved on this computer only. It has not been added to Gmail and no email has been sent. If you want edits, write a new version to review and approve.';
    decisionBar.appendChild(
      el(
        'div',
        { className: syncAlertClass },
        el(
          'div',
          { className: 'alert-content' },
          el('strong', { text: syncHeading }),
          el('span', { text: syncDetail }),
        ),
        el(
          'div',
          { className: 'row-wrap' },
          el('button', {
            id: 'copy-approved-reply-btn',
            type: 'button',
            className: 'btn btn-primary btn-sm',
            on: {
              click: async (e) => {
                const btn = e.currentTarget;
                try {
                  if (navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(ver.body);
                    const originalNodes = Array.from(btn.childNodes);
                    clearNode(btn);
                    btn.appendChild(svgIcon('check', 14));
                    btn.appendChild(document.createTextNode('Copied reply'));
                    setTimeout(() => {
                      if (document.body.contains(btn)) {
                        clearNode(btn);
                        for (const n of originalNodes) btn.appendChild(n);
                      }
                    }, 2200);
                    showFeedback(
                      'success',
                      'Copied approved reply to clipboard. Paste it into Gmail whenever you choose to send it manually.',
                    );
                  } else {
                    showFeedback('info', 'Select the reply text above to copy it manually.');
                  }
                } catch {
                  showFeedback('info', 'Select the reply text above to copy it manually.');
                }
              },
            },
          }, svgIcon('copy', 14), 'Copy Reply'),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            text: `Edit as Version ${draft.currentVersion + 1}`,
            on: {
              click: () => {
                revisionDrawer.classList.add('hidden');
                editDrawer.classList.toggle('hidden');
                if (!editDrawer.classList.contains('hidden')) editBodyTextarea.focus();
              },
            },
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-sm',
            text: `Ask Hazel to Revise`,
            on: {
              click: () => {
                editDrawer.classList.add('hidden');
                revisionDrawer.classList.toggle('hidden');
                if (!revisionDrawer.classList.contains('hidden')) revTextarea.focus();
              },
            },
          }),
        ),
      ),
    );
    decisionBar.appendChild(editDrawer);
    decisionBar.appendChild(revisionDrawer);
  } else if (draft.status === 'revision_requested') {
    decisionBar.appendChild(
      el(
        'div',
        { className: 'alert alert-info' },
        el(
          'div',
          { className: 'alert-content' },
          el('strong', { text: 'Changes requested — ready to write an updated reply' }),
          el('span', { text: 'Hazel will create a new version based on your instructions so you can review it.' }),
        ),
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-sm',
          text: `Write Version ${draft.currentVersion + 1}`,
          on: {
            click: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Writing…';
              try {
                await apiPost(`/api/drafts/${encodeURIComponent(draft.draftId)}/generate-revision`, {});
                showFeedback('success', `Version ${draft.currentVersion + 1} is ready for your review.`);
                state.draftStatusFilter = 'pending_review';
                state.selectedDraftId = draft.draftId;
                window.history.replaceState(null, '', buildHash('drafts', draft.draftId));
                if (draftsCtx) await draftsCtx.refreshCurrentView();
              } catch (err) {
                setInlineError(err.message);
              } finally {
                btn.disabled = false;
                btn.textContent = `Write Version ${draft.currentVersion + 1}`;
              }
            },
          },
        }),
      ),
    );
  } else {
    decisionBar.appendChild(
      el(
        'div',
        { className: 'alert alert-info' },
        el('div', {
          className: 'alert-content',
          text: `This reply is marked as "${statusInfo.label.toLowerCase()}" and kept in your read-only History.`,
        }),
      ),
    );
  }

  studio.appendChild(decisionBar);

  // Version history disclosure
  const versionCards = [...bundle.versions]
    .sort((a, b) => b.versionNumber - a.versionNumber)
    .map((v) => {
      const vs = formatDraftStatus(v.status);
      return el(
        'div',
        { className: 'thread-card' },
        el(
          'div',
          { className: 'row-between' },
          el(
            'div',
            { className: 'row-wrap' },
            el('strong', { text: `Version ${v.versionNumber}` }),
            badge(vs.label, vs.tone),
            v.versionNumber === draft.approvedVersion ? badge('Locked approved version', 'positive') : null,
          ),
          el('span', { className: 'priority-row-meta', text: formatDateTime(v.createdAt) }),
        ),
        v.revisionInstruction
          ? el('div', { className: 'priority-row-meta', text: `Your note: “${v.revisionInstruction}”` })
          : null,
        el('div', { className: 'prose-box', text: v.body }),
      );
    });
  studio.appendChild(
    disclosure(
      `Version history (${bundle.versions.length} ${bundle.versions.length === 1 ? 'version' : 'versions'} saved)`,
      versionCards,
    ),
  );

  // Decision history disclosure
  if ((bundle.decisions || []).length > 0) {
    const decisionRows = bundle.decisions.map((dec) => {
      const di = formatDecision(dec.decision);
      return el(
        'div',
        { className: 'thread-card' },
        el(
          'div',
          { className: 'row-between' },
          el('div', { className: 'row-wrap' }, badge(di.label, di.tone), el('strong', { text: dec.actor }), el('span', { className: 'priority-row-meta', text: `Version ${dec.versionNumber}` })),
          el('span', { className: 'priority-row-meta', text: formatDateTime(dec.decidedAt) }),
        ),
        dec.reason ? el('div', { className: 'priority-row-meta', text: `Note: ${dec.reason}` }) : null,
      );
    });
    studio.appendChild(disclosure(`Past decisions (${bundle.decisions.length})`, decisionRows));
  }

  // Collapsed Technical Details
  studio.appendChild(
    disclosure('Technical details', [
      el(
        'dl',
        { className: 'meta-dl' },
        el('dt', { text: 'Draft ID' }),
        el('dd', { className: 'mono', text: draft.draftId }),
        el('dt', { text: 'Source email ID' }),
        el('dd', { className: 'mono', text: draft.sourceEmailId }),
        el('dt', { text: 'Confidence estimate' }),
        el('dd', { text: `${confBand.label} (${confBand.pct}%)` }),
        el('dt', { text: 'Lock version' }),
        el('dd', { className: 'mono', text: String(draft.lockVersion) }),
        el('dt', { text: 'Content hash (SHA-256)' }),
        el('dd', { className: 'mono', text: ver.contentHash }),
        el('dt', { text: 'Assistant mode' }),
        el('dd', { text: `${ver.providerName} (${ver.providerMode} mode)` }),
        el('dt', { text: 'Local boundary' }),
        el('dd', { text: data.localOnlyNotice }),
      ),
    ]),
  );

  detailPane.appendChild(studio);
}

export async function renderDrafts(container, ctx, targetDraftId = null) {
  draftsCtx = ctx;
  if (targetDraftId) {
    state.selectedDraftId = targetDraftId;
  }

  const query =
    state.draftStatusFilter && state.draftStatusFilter !== 'all'
      ? `?status=${encodeURIComponent(state.draftStatusFilter)}`
      : '';
  const [initialData, inboxData] = await Promise.all([
    apiGet(`/api/drafts${query}`),
    apiGet('/api/inbox').catch(() => ({ items: [] })),
  ]);
  let data = initialData;
  let items = data.items || [];

  const senderByMessageId = new Map();
  for (const m of inboxData.items || []) {
    senderByMessageId.set(m.id, parseSender(m.from).name);
  }

  // If a specific draftId was requested via deep link or hash, make sure we find it even if in another status tab
  if (targetDraftId && !items.some((d) => d.draftId === targetDraftId) && state.draftStatusFilter !== 'all') {
    const allData = await apiGet('/api/drafts');
    const match = (allData.items || []).find((d) => d.draftId === targetDraftId);
    if (match) {
      state.draftStatusFilter = match.status;
      data = await apiGet(`/api/drafts?status=${encodeURIComponent(match.status)}`);
      items = data.items || [];
    }
  }

  clearNode(container);
  const root = el('div', { className: 'stack' });

  const statusTabs = [
    { key: 'pending_review', label: 'Needs Your Review' },
    { key: 'approved', label: 'Approved' },
    { key: 'revision_requested', label: 'Changes Requested' },
    { key: 'rejected', label: 'Rejected' },
    { key: 'all', label: 'All' },
  ];

  const segmented = el(
    'div',
    { className: 'segmented', attrs: { role: 'tablist', 'aria-label': 'Filter suggested replies by status' } },
    ...statusTabs.map((tab) =>
      el('button', {
        type: 'button',
        className: `seg-btn ${state.draftStatusFilter === tab.key ? 'active' : ''}`,
        text: tab.label,
        attrs: {
          role: 'tab',
          'aria-selected': state.draftStatusFilter === tab.key ? 'true' : 'false',
        },
        on: {
          click: () => {
            state.draftStatusFilter = tab.key;
            state.selectedDraftId = null;
            state.mobileDetailOpen = false;
            window.history.replaceState(null, '', buildHash('drafts'));
            renderDrafts(container, ctx, null);
          },
        },
      }),
    ),
  );

  const toolbar = el(
    'div',
    { className: 'row-between' },
    segmented,
    el(
      'div',
      { className: 'row-wrap' },
      badge(`${items.length} ${items.length === 1 ? 'reply' : 'replies'}`, 'neutral'),
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        text: 'Prepare Suggested Replies',
        on: {
          click: async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = 'Preparing replies…';
            try {
              const res = await apiPost('/api/drafts/generate-inbox', {});
              const heldNote =
                res.reviewRequired > 0 ? ` ${res.reviewRequired} held back for safety.` : '';
              showFeedback(
                'success',
                `Prepared ${res.created} suggested ${res.created === 1 ? 'reply' : 'replies'}.${heldNote} Nothing was sent.`,
              );
              state.draftStatusFilter = 'pending_review';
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
    ),
  );
  root.appendChild(toolbar);

  if (items.length === 0) {
    draftsSplitEl = null;
    draftsQueueEl = null;
    draftsDetailEl = null;
    root.appendChild(
      emptyState({
        title:
          state.draftStatusFilter === 'pending_review'
            ? 'No replies waiting for your review'
            : 'No replies in this list yet',
        description:
          state.draftStatusFilter === 'pending_review'
            ? 'Prepare suggested replies from your inbox, or open any email in Inbox to draft one.'
            : 'Switch tabs to check other replies, or open any email in Inbox to draft a new reply.',
        actions: [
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
                  showFeedback(
                    'success',
                    `Prepared ${res.created} suggested ${res.created === 1 ? 'reply' : 'replies'} for your review. Nothing was sent.`,
                  );
                  state.draftStatusFilter = 'pending_review';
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
          state.draftStatusFilter !== 'all'
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                text: 'Show all replies',
                on: {
                  click: () => {
                    state.draftStatusFilter = 'all';
                    renderDrafts(container, ctx, null);
                  },
                },
              })
            : null,
        ].filter(Boolean),
      }),
    );
    container.appendChild(root);
    return;
  }

  if (!state.selectedDraftId || !items.some((d) => d.draftId === state.selectedDraftId)) {
    state.selectedDraftId = items[0].draftId;
  }

  const queuePanel = el('div', { className: 'queue-panel', attrs: { role: 'listbox', 'aria-label': 'Draft queue' } });
  const detailPane = el('div', { className: 'detail-pane' });
  const split = el(
    'div',
    { className: `split-workspace ${state.mobileDetailOpen ? 'mobile-detail-open' : ''}` },
    queuePanel,
    detailPane,
  );

  draftsSplitEl = split;
  draftsQueueEl = queuePanel;
  draftsDetailEl = detailPane;

  for (const d of items) {
    const senderName =
      senderByMessageId.get(d.sourceEmailId) || parseSender(d.sourceSenderRedacted).name;
    const st = formatDraftStatus(d.status);
    const isSel = d.draftId === state.selectedDraftId;

    queuePanel.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: `queue-item ${isSel ? 'selected' : ''}`,
          attrs: {
            'data-draft-id': d.draftId,
            'aria-current': isSel ? 'true' : null,
          },
          on: {
            click: () => {
              state.mobileDetailOpen = true;
              const targetHash = buildHash('drafts', d.draftId);
              if (window.location.hash !== targetHash) {
                window.location.hash = targetHash;
              } else {
                selectDraftInPlace(d.draftId);
              }
            },
          },
        },
        el(
          'div',
          { className: 'queue-item-top' },
          el('span', { className: 'queue-item-sender', text: senderName }),
          el('span', { text: formatShortDate(d.updatedAt) }),
        ),
        el('div', { className: 'queue-item-subject', text: d.sourceSubjectRedacted }),
        el(
          'div',
          { className: 'row-wrap' },
          badge(st.label, st.tone),
          d.currentVersion > 1 ? badge(`Version ${d.currentVersion}`, 'neutral') : null,
        ),
      ),
    );
  }

  root.appendChild(split);
  container.appendChild(root);

  await loadDraftReviewStudio(state.selectedDraftId, detailPane);
}

export function stepDraftSelection(delta) {
  if (!isDraftsMounted() || !draftsQueueEl) return false;
  const items = Array.from(draftsQueueEl.querySelectorAll('.queue-item'));
  if (items.length === 0) return false;
  const idx = items.findIndex((b) => b.dataset.draftId === state.selectedDraftId);
  const nextIdx = Math.min(Math.max((idx === -1 ? 0 : idx) + delta, 0), items.length - 1);
  const nextId = items[nextIdx]?.dataset.draftId;
  if (nextId && nextId !== state.selectedDraftId) {
    items[nextIdx].scrollIntoView({ block: 'nearest' });
    window.location.hash = buildHash('drafts', nextId);
    return true;
  }
  return false;
}
