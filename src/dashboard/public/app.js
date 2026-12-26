/**
 * Hazel Operations Workspace — Main ES Module Entry Point
 *
 * Security invariants:
 *  - Safe DOM creation only (textContent + createElement; zero unsafe HTML injection sinks or inline styles).
 *  - Offline local simulation mode; no external network requests or CDNs.
 *  - Hash routing (`#my-day`, `#inbox`, `#inbox/<id>`, `#drafts`, `#drafts/<id>`,
 *    `#intelligence`, `#activity`, `#security`, `#settings`) with browser Back/Forward support.
 */
import { apiGet } from './js/api.js';
import { clearFeedback, initApprovalModal, showFeedback, skeletonPane } from './js/components.js';
import { VIEW_META } from './js/copy.js';
import { clearNode, el, svgIcon } from './js/dom.js';
import { buildHash, navigateTo, parseHash, state } from './js/state.js';
import { cycleThemePreference, initTheme } from './js/theme.js';
import { renderActivity } from './js/views/activity.js';
import { isDraftsMounted, renderDrafts, selectDraftInPlace, stepDraftSelection } from './js/views/drafts.js';
import { renderBriefing } from './js/views/briefing.js';
import { renderFollowUps } from './js/views/followups.js';
import { isInboxMounted, renderInbox, selectInboxMessageInPlace, stepInboxSelection } from './js/views/inbox.js';
import { renderIntelligence } from './js/views/intelligence.js';
import { renderMyDay } from './js/views/my-day.js';
import { renderSecurity } from './js/views/security.js';
import { renderSettings } from './js/views/settings.js';

let mountedView = null;
let routeSeq = 0;

function hydrateStaticIcons() {
  for (const holder of document.querySelectorAll('[data-icon]')) {
    const iconName = holder.getAttribute('data-icon');
    if (!iconName) continue;
    clearNode(holder);
    holder.appendChild(svgIcon(iconName, 16));
  }
}

function setMobileDrawerOpen(open) {
  const sidebar = document.getElementById('sidebar');
  const scrim = document.getElementById('drawer-scrim');
  const openBtn = document.getElementById('mobile-nav-open');
  if (!sidebar || !scrim) return;
  sidebar.classList.toggle('open', open);
  scrim.classList.toggle('hidden', !open);
  if (openBtn) openBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function updateHeaderAndNav(view) {
  const meta = VIEW_META[view] || VIEW_META['my-day'];
  const titleEl = document.getElementById('page-title');
  const subEl = document.getElementById('page-subtitle');
  if (titleEl) titleEl.textContent = meta.title;
  if (subEl) subEl.textContent = meta.subtitle;
  document.title = `${meta.title} — Hazel`;

  for (const btn of document.querySelectorAll('.nav-item[data-view]')) {
    if (btn.dataset.view === view) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
}

function updateShellMeta(overviewData) {
  if (!overviewData) return;

  const inboxPill = document.getElementById('nav-badge-inbox');
  const followUpsPill = document.getElementById('nav-badge-followups');
  const pendingPill = document.getElementById('nav-badge-pending');

  if (inboxPill && overviewData.counts) {
    inboxPill.textContent = String(overviewData.counts.totalMockEmails ?? 0);
  }
  if (followUpsPill && overviewData.counts) {
    const openFu = overviewData.counts.openFollowUps ?? 0;
    followUpsPill.textContent = String(openFu);
    followUpsPill.classList.toggle('hidden', openFu <= 0);
  }
  if (pendingPill && overviewData.counts) {
    const pending = overviewData.counts.pendingDraftReviews ?? 0;
    pendingPill.textContent = String(pending);
    pendingPill.classList.toggle('hidden', pending <= 0);
  }

  const mode = overviewData.mode;
  const aiStatus = overviewData.aiStatus;
  const gmailAuth = overviewData.gmailAuth;
  if (mode) {
    const headerPill = document.getElementById('header-mode-pill');
    const headerDot = document.getElementById('header-mode-dot');
    const sidebarDot = document.getElementById('sidebar-mode-dot');
    const headerLabel = document.getElementById('header-mode-label');
    const sideTitle = document.getElementById('sidebar-mode-title');
    const sideSub = document.getElementById('sidebar-mode-sub');

    const applyModeTone = (tone) => {
      if (headerPill) {
        headerPill.classList.remove('mode-pill-simulated', 'mode-pill-live', 'mode-pill-error');
        headerPill.classList.add(`mode-pill-${tone}`);
      }
      for (const dot of [headerDot, sidebarDot]) {
        if (!dot) continue;
        dot.classList.remove('mode-dot-simulated', 'mode-dot-live', 'mode-dot-error');
        dot.classList.add(`mode-dot-${tone}`);
      }
    };

    if (mode.gmailMode === 'live') {
      const connected = gmailAuth?.state === 'authenticated';
      if (connected) {
        applyModeTone('live');
        const who = gmailAuth?.accountEmailMasked || 'Read-only';
        if (headerLabel) headerLabel.textContent = 'Gmail Connected (Read-Only) • No emails sent';
        if (sideTitle) sideTitle.textContent = 'Gmail Connected';
        if (sideSub) sideSub.textContent = `${who} • Nothing is sent`;
      } else {
        applyModeTone(gmailAuth?.state === 'error' || gmailAuth?.state === 'revoked' ? 'error' : 'simulated');
        if (headerLabel) headerLabel.textContent = 'Gmail Not Connected • Read-Only';
        if (sideTitle) sideTitle.textContent = gmailAuth?.configured ? 'Connect Gmail' : 'Gmail Setup';
        if (sideSub) sideSub.textContent = 'Open Settings to connect';
      }
    } else if (mode.gmailMode === 'mock' && mode.aiMode === 'live') {
      const isErr = aiStatus?.connectivityState === 'error';
      applyModeTone(isErr ? 'error' : 'simulated');
      const stateLabel =
        aiStatus?.connectivityState === 'connected_verified'
          ? 'Assistant Ready'
          : isErr
            ? 'Assistant Issue'
            : 'Assistant Configured';
      if (headerLabel) headerLabel.textContent = `Practice Mode • ${stateLabel} • No emails sent`;
      if (sideTitle) sideTitle.textContent = 'Practice Mode';
      if (sideSub) sideSub.textContent = 'Sample emails • Nothing is sent';
    } else if (mode.simulationMode || !mode.realIntegrationsConnected) {
      applyModeTone('simulated');
      if (headerLabel) headerLabel.textContent = 'Practice Mode • No emails sent';
      if (sideTitle) sideTitle.textContent = 'Practice Mode';
      if (sideSub) sideSub.textContent = 'Sample emails • Nothing is sent';
    } else {
      applyModeTone('live');
      if (headerLabel) headerLabel.textContent = 'Connected (Read-Only) • No emails sent';
      if (sideTitle) sideTitle.textContent = 'Gmail Connected';
      if (sideSub) sideSub.textContent = 'Read-only • Nothing is sent';
    }
  }
}

async function refreshShellBadges() {
  try {
    const ov = await apiGet('/api/overview');
    updateShellMeta(ov);
  } catch {
    /* non-fatal; view renderer reports errors directly */
  }
}

const viewContext = {
  updateShellMeta,
  async refreshCurrentView() {
    await renderRoute({ forceFullRender: true });
  },
};

async function renderRoute({ forceFullRender = false } = {}) {
  const parsed = parseHash(window.location.hash);
  const { view, itemId, query } = parsed;

  state.view = view;
  updateHeaderAndNav(view);
  setMobileDrawerOpen(false);

  // Flicker-free in-place detail swap when staying inside Inbox or Drafts & Approvals
  if (!forceFullRender && mountedView === view) {
    if (view === 'inbox' && isInboxMounted()) {
      state.mobileDetailOpen = Boolean(itemId);
      const ok = await selectInboxMessageInPlace(itemId || state.selectedMessageId);
      if (ok) return;
    }
    if (view === 'drafts' && isDraftsMounted()) {
      state.mobileDetailOpen = Boolean(itemId);
      const ok = await selectDraftInPlace(itemId || state.selectedDraftId);
      if (ok) return;
    }
  }

  const reqId = ++routeSeq;
  const main = document.getElementById('main-content');
  if (!main) return;

  clearNode(main);
  main.appendChild(skeletonPane());

  try {
    if (view === 'my-day') {
      await renderMyDay(main, viewContext);
    } else if (view === 'inbox') {
      state.mobileDetailOpen = Boolean(itemId);
      await renderInbox(main, viewContext, itemId);
    } else if (view === 'briefing') {
      await renderBriefing(main, viewContext);
    } else if (view === 'followups') {
      await renderFollowUps(main, viewContext);
    } else if (view === 'drafts') {
      state.mobileDetailOpen = Boolean(itemId);
      await renderDrafts(main, viewContext, itemId);
    } else if (view === 'intelligence') {
      await renderIntelligence(main, viewContext);
    } else if (view === 'activity') {
      await renderActivity(main, viewContext);
    } else if (view === 'security') {
      await renderSecurity(main, viewContext);
    } else if (view === 'settings') {
      await renderSettings(main, viewContext, query);
    }

    if (reqId !== routeSeq) return;
    mountedView = view;

    if (view !== 'my-day') {
      refreshShellBadges();
    }
  } catch (err) {
    if (reqId !== routeSeq) return;
    mountedView = null;
    clearNode(main);
    main.appendChild(
      el(
        'div',
        { className: 'card stack-sm' },
        el('h3', { className: 'card-title', text: 'Something went wrong loading this page' }),
        el('p', {
          className: 'card-sub',
          text: err.message || 'Hazel could not reach your local workspace. Try again in a moment.',
        }),
        el(
          'div',
          { className: 'row-wrap' },
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            text: 'Try Again',
            on: { click: () => renderRoute({ forceFullRender: true }) },
          }),
        ),
      ),
    );
    showFeedback('error', err.message || 'Failed to load view.');
  }
}

function isTypingContext(target) {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function bindShellEvents() {
  // Sidebar view navigation
  for (const btn of document.querySelectorAll('.nav-item[data-view]')) {
    btn.addEventListener('click', () => {
      clearFeedback();
      navigateTo(btn.dataset.view);
    });
  }

  // Brand home link
  document.getElementById('brand-home-link')?.addEventListener('click', (e) => {
    e.preventDefault();
    clearFeedback();
    navigateTo('my-day');
  });

  // Mode indicators navigate to truthful Settings view
  document.getElementById('sidebar-mode-btn')?.addEventListener('click', () => navigateTo('settings'));
  document.getElementById('header-mode-pill')?.addEventListener('click', () => navigateTo('settings'));

  // Theme toggle in top bar
  document.getElementById('theme-toggle-btn')?.addEventListener('click', () => {
    cycleThemePreference();
  });

  // Global refresh button
  document.getElementById('global-refresh-btn')?.addEventListener('click', () => {
    renderRoute({ forceFullRender: true });
  });

  // Mobile navigation drawer controls
  document.getElementById('mobile-nav-open')?.addEventListener('click', () => setMobileDrawerOpen(true));
  document.getElementById('mobile-nav-close')?.addEventListener('click', () => setMobileDrawerOpen(false));
  document.getElementById('drawer-scrim')?.addEventListener('click', () => setMobileDrawerOpen(false));

  // Keyboard shortcuts (non-intrusive; disabled while typing or modal is open)
  document.addEventListener('keydown', (e) => {
    const modal = document.getElementById('approval-modal');
    if (modal && !modal.classList.contains('hidden')) return;

    if (e.key === 'Escape') {
      setMobileDrawerOpen(false);
      for (const drawer of document.querySelectorAll('.inline-drawer:not(.hidden)')) {
        drawer.classList.add('hidden');
      }
      return;
    }

    if (e.metaKey || e.ctrlKey || e.altKey || isTypingContext(e.target)) return;

    if (e.key === '/') {
      e.preventDefault();
      const search = document.getElementById('inbox-search');
      if (search) {
        search.focus();
      } else {
        navigateTo('inbox');
        setTimeout(() => document.getElementById('inbox-search')?.focus(), 120);
      }
      return;
    }

    if (e.key === 'j' || e.key === 'k') {
      const delta = e.key === 'j' ? 1 : -1;
      if (state.view === 'inbox') {
        if (stepInboxSelection(delta)) e.preventDefault();
      } else if (state.view === 'drafts') {
        if (stepDraftSelection(delta)) e.preventDefault();
      }
    }
  });

  // Hash router (supports browser Back, Forward, deep links, and reload)
  window.addEventListener('hashchange', () => {
    renderRoute({ forceFullRender: false });
  });
}

function bootstrap() {
  hydrateStaticIcons();
  initTheme();
  initApprovalModal();
  bindShellEvents();

  if (!window.location.hash) {
    window.history.replaceState(null, '', buildHash('my-day'));
  }

  renderRoute({ forceFullRender: true });
}

bootstrap();
