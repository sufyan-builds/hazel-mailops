/**
 * Application state, local reviewer preference, and URL hash routing.
 *
 * Supported canonical routes (plus legacy & friendly aliases):
 *   #my-day                     (aliases: #today, #overview)
 *   #inbox                      | #inbox/<messageId>
 *   #drafts                     | #drafts/<draftId> (alias: #review-replies)
 *   #intelligence               (aliases: #insights, #ai)
 *   #activity                   (aliases: #history, #approvals)
 *   #security                   (alias: #audit)
 *   #settings
 */

const REVIEWER_STORAGE_KEY = 'hazel.reviewerName';

export const VALID_VIEWS = new Set([
  'my-day',
  'inbox',
  'followups',
  'drafts',
  'intelligence',
  'briefing',
  'activity',
  'security',
  'settings',
]);

function loadSavedReviewer() {
  try {
    return (localStorage.getItem(REVIEWER_STORAGE_KEY) || '').trim();
  } catch {
    return '';
  }
}

export const state = {
  view: 'my-day',
  selectedMessageId: null,
  selectedDraftId: null,
  inboxFilter: { q: '', quick: 'all', category: 'all', priority: 'all' },
  followUpFilter: 'open',
  aiFilter: { quick: 'all', category: 'all' },
  draftStatusFilter: 'pending_review',
  activityFilter: 'all',
  auditScope: 'all',
  reviewerName: loadSavedReviewer(),
  mobileDetailOpen: false,
};

export function saveReviewerName(name) {
  const trimmed = String(name || '').trim();
  state.reviewerName = trimmed;
  try {
    if (trimmed) localStorage.setItem(REVIEWER_STORAGE_KEY, trimmed);
    else localStorage.removeItem(REVIEWER_STORAGE_KEY);
  } catch {
    /* ignore storage errors */
  }
}

const ROUTE_ALIASES = {
  overview: 'my-day',
  today: 'my-day',
  'follow-ups': 'followups',
  'review-replies': 'drafts',
  'suggested-replies': 'drafts',
  ai: 'intelligence',
  insights: 'intelligence',
  approvals: 'activity',
  history: 'activity',
  audit: 'security',
};

export function parseHash(rawHash = window.location.hash) {
  const cleaned = String(rawHash || '').replace(/^#\/?/, '').trim();
  if (!cleaned) return { view: 'my-day', itemId: null, query: new URLSearchParams() };

  const [pathPart, queryPart = ''] = cleaned.split('?');
  const query = new URLSearchParams(queryPart);

  const [rawView, ...rest] = pathPart.split('/');
  const normalizedView = ROUTE_ALIASES[rawView] || rawView;

  const view = VALID_VIEWS.has(normalizedView) ? normalizedView : 'my-day';
  let itemId = null;
  if (rest.length > 0 && rest[0]) {
    try {
      itemId = decodeURIComponent(rest[0]);
    } catch {
      itemId = null;
    }
  }
  return { view, itemId, query };
}

export function buildHash(view, itemId = null) {
  const safeView = VALID_VIEWS.has(view) ? view : 'my-day';
  if (itemId && (safeView === 'inbox' || safeView === 'drafts')) {
    return `#${safeView}/${encodeURIComponent(itemId)}`;
  }
  return `#${safeView}`;
}

export function navigateTo(view, opts = {}) {
  if (opts.draftStatus) state.draftStatusFilter = opts.draftStatus;
  if (opts.followUpStatus) state.followUpFilter = opts.followUpStatus;
  if (opts.inboxQuick) state.inboxFilter.quick = opts.inboxQuick;
  if (opts.aiQuick) state.aiFilter.quick = opts.aiQuick;
  if (opts.auditScope) state.auditScope = opts.auditScope;

  const itemId = opts.messageId ?? opts.draftId ?? null;
  if (view === 'inbox' && opts.messageId) {
    state.selectedMessageId = opts.messageId;
    state.mobileDetailOpen = true;
  } else if (view === 'inbox' && !opts.messageId) {
    state.mobileDetailOpen = false;
  }

  if (view === 'drafts' && opts.draftId) {
    state.selectedDraftId = opts.draftId;
    state.mobileDetailOpen = true;
  } else if (view === 'drafts' && !opts.draftId) {
    state.mobileDetailOpen = false;
  }

  const targetHash = buildHash(view, itemId);
  if (window.location.hash !== targetHash) {
    if (opts.replace) {
      window.history.replaceState(null, '', targetHash);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    } else {
      window.location.hash = targetHash;
    }
  } else {
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  }
}
