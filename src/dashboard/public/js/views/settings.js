/**
 * Settings view — Theme preferences (Light / Dark / System), locally saved reviewer name,
 * truthful Gmail & AI connection management (strictly read-only Gmail OAuth), and safety posture.
 *
 * Strictly NO credential-entry forms and NO exposed environment variables, client secrets, or tokens.
 */
import { apiGet, apiPost } from '../api.js';
import { badge, disclosure, showFeedback } from '../components.js';
import { formatGmailAuthState, validateReviewerNameClient } from '../copy.js';
import { clearNode, el, formatDateTime } from '../dom.js';
import { navigateTo, saveReviewerName, state } from '../state.js';
import {
  getResolvedTheme,
  getThemePreference,
  onThemeChange,
  setThemePreference,
} from '../theme.js';

let activeThemeUnsub = null;

function describeOAuthCallbackError(reason) {
  if (reason === 'access_denied') {
    return 'Google sign-in was cancelled. No Gmail access was granted.';
  }
  if (reason === 'scope_rejected') {
    return 'Hazel cancelled sign-in because Google did not match the strictly read-only permission.';
  }
  if (reason === 'timeout') {
    return 'Google sign-in timed out. Please try Connect Gmail again.';
  }
  return 'Could not complete Gmail sign-in. Please check your setup and try Connect Gmail again.';
}

export async function renderSettings(container, ctx, queryParams = null) {
  if (activeThemeUnsub) {
    activeThemeUnsub();
    activeThemeUnsub = null;
  }

  // Handle OAuth loopback callback redirect feedback (`#settings?gmail=connected` or `?gmail=error`)
  if (queryParams && queryParams.has('gmail')) {
    const status = queryParams.get('gmail');
    const reason = queryParams.get('reason') || '';
    if (status === 'connected') {
      showFeedback(
        'success',
        'Connected your Gmail account in read-only mode. Click "Sync Inbox" to load your recent emails.',
      );
    } else if (status === 'error') {
      showFeedback('error', describeOAuthCallbackError(reason));
    }
    try {
      window.history.replaceState(null, '', '#settings');
    } catch {
      /* ignore history replace errors */
    }
  }

  const data = await apiGet('/api/settings');
  clearNode(container);

  const root = el('div', { className: 'stack' });
  const oauth = data.oauthStatus || {};
  const aiStatus = data.aiStatus;
  const isLiveGmail = data.gmailProviderMode === 'live';
  const gmailConnected = isLiveGmail && oauth.state === 'authenticated';
  const gmailStateInfo = formatGmailAuthState(oauth, data.gmailProviderMode);

  // Top truthful mode banner
  const isLiveAiOnly = !isLiveGmail && data.aiProviderMode === 'live';
  const bannerClass =
    aiStatus?.connectivityState === 'error' || oauth.state === 'revoked' || oauth.state === 'error'
      ? 'alert alert-error'
      : gmailConnected || isLiveAiOnly
        ? 'alert alert-info'
        : 'alert alert-warning';

  let bannerHeading;
  if (gmailConnected) {
    bannerHeading = `Gmail connected (${oauth.accountEmailMasked || 'read-only'}) — no emails are ever sent`;
  } else if (isLiveGmail && oauth.configured) {
    bannerHeading = 'Gmail ready to connect (read-only)';
  } else if (isLiveGmail) {
    bannerHeading = 'Gmail setup needed before connecting';
  } else if (isLiveAiOnly) {
    bannerHeading = `${aiStatus?.statusLabel || 'Gemini configured'} — sample inbox only`;
  } else {
    bannerHeading = 'Practice mode — no real accounts connected';
  }

  const bannerText =
    isLiveAiOnly
      ? aiStatus?.statusDetail || data.statusNotice
      : data.statusNotice || gmailStateInfo.detail;

  root.appendChild(
    el(
      'div',
      { className: bannerClass },
      el(
        'div',
        { className: 'alert-content' },
        el('strong', { text: bannerHeading }),
        el('span', { text: bannerText }),
      ),
    ),
  );

  // Redirect URI compatibility warning if Web OAuth client needs Google Cloud Console fix
  if (isLiveGmail && oauth.configured && oauth.redirectUriCompatible === false && oauth.compatibilityWarning) {
    root.appendChild(
      el(
        'div',
        { className: 'alert alert-warning', attrs: { role: 'alert' } },
        el(
          'div',
          { className: 'alert-content' },
          el('strong', { text: 'Google Cloud Console redirect URL update required' }),
          el('span', { text: oauth.compatibilityWarning }),
        ),
      ),
    );
  }

  const grid = el('div', { className: 'settings-grid' });

  // 1. Gmail & Assistant Connection Card (primary action card for ordinary users)
  const snapCount = data.snapshotStatus ? data.snapshotStatus.messagesSynced : 0;
  const snapErrors = data.snapshotStatus ? data.snapshotStatus.failedMessages : 0;
  const lastSynced = data.snapshotStatus?.lastSyncedAt
    ? formatDateTime(data.snapshotStatus.lastSyncedAt)
    : 'Not synced yet';
  const aiBadgeTone =
    aiStatus?.connectivityState === 'connected_verified'
      ? 'positive'
      : aiStatus?.connectivityState === 'error'
        ? 'danger'
        : 'attention';

  const gmailActionRow = el('div', { className: 'row-wrap' });
  if (isLiveGmail) {
    if (!gmailConnected) {
      const canStartConnect = Boolean(oauth.configured && oauth.redirectUriCompatible !== false);
      gmailActionRow.appendChild(
        el('button', {
          id: 'btn-connect-gmail',
          type: 'button',
          className: 'btn btn-primary btn-sm',
          text: oauth.state === 'expired' || oauth.state === 'revoked' ? 'Reconnect Gmail' : 'Connect Gmail',
          disabled: !canStartConnect,
          on: {
            click: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Opening Google sign-in…';
              try {
                const res = await apiPost('/api/gmail/connect', {});
                if (res.authorizationUrl) {
                  window.location.assign(res.authorizationUrl);
                  return;
                }
                showFeedback('error', 'Could not start Google sign-in.');
              } catch (err) {
                showFeedback('error', err.message);
                btn.disabled = false;
                btn.textContent = 'Connect Gmail';
              }
            },
          },
        }),
      );
    } else {
      gmailActionRow.appendChild(
        el('button', {
          id: 'btn-sync-gmail',
          type: 'button',
          className: 'btn btn-primary btn-sm',
          text: 'Sync Inbox',
          on: {
            click: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Syncing Gmail…';
              try {
                const res = await apiPost('/api/inbox/sync', {});
                const synced = res.snapshotStatus?.messagesSynced ?? 0;
                showFeedback(
                  'success',
                  `Synced ${synced} ${synced === 1 ? 'email' : 'emails'} from Gmail (read-only). Open Inbox to read or analyze any email.`,
                );
                await ctx.refreshCurrentView();
              } catch (err) {
                showFeedback('error', err.message);
              } finally {
                btn.disabled = false;
                btn.textContent = 'Sync Inbox';
              }
            },
          },
        }),
      );
      gmailActionRow.appendChild(
        el('button', {
          id: 'btn-open-inbox-settings',
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          text: 'Open Inbox',
          on: { click: () => navigateTo('inbox') },
        }),
      );
      gmailActionRow.appendChild(
        el('button', {
          id: 'btn-disconnect-gmail',
          type: 'button',
          className: 'btn btn-ghost btn-sm',
          text: 'Disconnect Gmail',
          on: {
            click: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Disconnecting…';
              try {
                const res = await apiPost('/api/gmail/disconnect', { clearLocalCache: true });
                const note = res.disconnect?.remoteRevocationSucceeded
                  ? 'Disconnected Gmail, revoked access with Google, and cleared cached inbox emails from this computer.'
                  : 'Disconnected Gmail and cleared local tokens and cached inbox emails from this computer.';
                showFeedback('info', note);
                await ctx.refreshCurrentView();
              } catch (err) {
                showFeedback('error', err.message);
              } finally {
                btn.disabled = false;
                btn.textContent = 'Disconnect Gmail';
              }
            },
          },
        }),
      );
    }
  }

  const providerCard = el(
    'section',
    { className: 'card stack-sm' },
    el('h3', { className: 'card-title', text: 'Gmail & Assistant Connection' }),
    el('p', {
      className: 'card-sub',
      text: isLiveGmail
        ? 'Read-only access: Hazel can read emails you sync and prepare local reply drafts, and can never send, edit, or delete emails in Gmail.'
        : 'Currently using built-in sample emails. Credentials and API keys stay strictly on your computer and are never shown here.',
    }),
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'Gmail status' }),
      el('dd', {}, badge(gmailStateInfo.label, gmailStateInfo.tone)),
      el('dt', { text: 'Account' }),
      el('dd', {
        text: gmailConnected
          ? oauth.accountEmailMasked || 'Connected Gmail account'
          : isLiveGmail
            ? 'Not signed in'
            : 'Practice mode (sample inbox)',
      }),
      el('dt', { text: 'Permission' }),
      el('dd', {}, badge('Read-only (cannot send or modify)', 'positive')),
      el('dt', { text: 'Last synced' }),
      el('dd', { text: lastSynced }),
      el('dt', { text: 'Loaded emails' }),
      el('dd', {
        text:
          snapErrors > 0
            ? `${snapCount} ready (${snapErrors} had loading issues)`
            : isLiveGmail
              ? `${snapCount} ${snapCount === 1 ? 'email' : 'emails'} synced`
              : `${snapCount} sample ${snapCount === 1 ? 'email' : 'emails'} ready`,
      }),
      el('dt', { text: 'Reply assistant' }),
      el('dd', {}, badge(aiStatus?.statusLabel || 'Offline practice mode', aiBadgeTone)),
    ),
    gmailActionRow.childNodes.length > 0 ? gmailActionRow : null,
  );
  grid.appendChild(providerCard);

  // 2. Safety Protections (plain language everyday guarantees)
  const safetyCard = el(
    'section',
    { className: 'card stack-sm' },
    el('h3', { className: 'card-title', text: 'Safety Protections' }),
    el('p', {
      className: 'card-sub',
      text: 'Built-in rules that keep you in control. Passwords, OAuth secrets, and API keys are never shown here.',
    }),
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'Sending emails' }),
      el('dd', {}, badge('Turned off — never sends', 'positive')),
      el('dt', { text: 'Your approval' }),
      el('dd', {}, badge('Required for every reply', 'positive')),
      el('dt', { text: 'AI analysis' }),
      el(
        'dd',
        {},
        badge(
          data.aiProviderMode === 'live' ? 'Only when you click Analyze' : 'Local practice mode',
          'positive',
        ),
      ),
      el('dt', { text: 'Gmail changes' }),
      el(
        'dd',
        {},
        badge(
          data.dryRun || !data.allowExternalWrites ? 'Blocked (stays on this computer)' : 'Guarded by approval',
          data.dryRun || !data.allowExternalWrites ? 'positive' : 'attention',
        ),
      ),
      el('dt', { text: 'Where data lives' }),
      el('dd', { text: 'Only on this computer (encrypted tokens + private local session)' }),
    ),
  );
  grid.appendChild(safetyCard);

  // 3. Appearance (Light / Dark / System)
  const themeCard = el('section', { className: 'card stack-sm' });
  const themeHint = el('p', { className: 'card-sub' });
  const themeBtns = new Map();

  const updateThemeUi = () => {
    const pref = getThemePreference();
    const resolved = getResolvedTheme();
    for (const [mode, btn] of themeBtns.entries()) {
      const active = pref === mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    themeHint.textContent =
      pref === 'system'
        ? `Following your operating system preference (currently ${resolved}). Saved automatically in this browser.`
        : `Using ${pref} theme. Saved automatically across reloads.`;
  };

  const themeGroup = el(
    'div',
    { className: 'segmented', attrs: { role: 'group', 'aria-label': 'Color theme preference' } },
    ...[
      { key: 'light', label: 'Light' },
      { key: 'dark', label: 'Dark' },
      { key: 'system', label: 'System' },
    ].map((opt) => {
      const btn = el('button', {
        type: 'button',
        className: 'seg-btn',
        text: opt.label,
        attrs: { 'data-theme-choice': opt.key },
        on: {
          click: () => {
            setThemePreference(opt.key);
            updateThemeUi();
          },
        },
      });
      themeBtns.set(opt.key, btn);
      return btn;
    }),
  );

  themeCard.appendChild(el('h3', { className: 'card-title', text: 'Appearance' }));
  themeCard.appendChild(
    el('p', {
      className: 'card-sub',
      text: 'Choose how Hazel looks on this device.',
    }),
  );
  themeCard.appendChild(themeGroup);
  themeCard.appendChild(themeHint);
  updateThemeUi();

  activeThemeUnsub = onThemeChange(() => {
    if (document.body.contains(themeCard)) {
      updateThemeUi();
    } else if (activeThemeUnsub) {
      activeThemeUnsub();
      activeThemeUnsub = null;
    }
  });
  grid.appendChild(themeCard);

  // 4. Your Name (local browser preference)
  const reviewerCard = el('section', { className: 'card stack-sm' });
  const reviewerInput = el('input', {
    id: 'settings-reviewer-input',
    type: 'text',
    className: 'input',
    placeholder: 'e.g. Sufyan',
    value: state.reviewerName,
    attrs: { 'aria-label': 'Your name for approval history' },
  });
  const reviewerErr = el('div', { className: 'alert alert-error hidden', attrs: { role: 'alert' } });

  reviewerCard.appendChild(el('h3', { className: 'card-title', text: 'Your Name' }));
  reviewerCard.appendChild(
    el('p', {
      className: 'card-sub',
      text: 'Save your name on this device so you do not have to retype it when approving replies.',
    }),
  );
  reviewerCard.appendChild(
    el(
      'div',
      { className: 'field' },
      el('label', { attrs: { for: 'settings-reviewer-input' }, text: 'Name shown in your approval history' }),
      reviewerInput,
    ),
  );
  reviewerCard.appendChild(reviewerErr);
  reviewerCard.appendChild(
    el(
      'div',
      { className: 'row-wrap' },
      el('button', {
        type: 'button',
        className: 'btn btn-primary btn-sm',
        text: 'Save Name',
        on: {
          click: () => {
            const v = validateReviewerNameClient(reviewerInput.value);
            if (!v.ok) {
              reviewerErr.textContent = v.error;
              reviewerErr.classList.remove('hidden');
              reviewerInput.focus();
              return;
            }
            reviewerErr.classList.add('hidden');
            reviewerErr.textContent = '';
            saveReviewerName(v.value);
            showFeedback('success', `Saved "${v.value}" on this device for your approval history.`);
          },
        },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        text: 'Clear',
        on: {
          click: () => {
            reviewerInput.value = '';
            reviewerErr.classList.add('hidden');
            reviewerErr.textContent = '';
            saveReviewerName('');
            showFeedback('info', 'Cleared your saved name from this browser.');
          },
        },
      }),
    ),
  );
  grid.appendChild(reviewerCard);

  root.appendChild(grid);

  // 5. Progressive Disclosure: Advanced technical & connection details
  root.appendChild(
    disclosure('Advanced technical & connection details', [
      el(
        'dl',
        { className: 'meta-dl' },
        el('dt', { text: 'Mailbox provider' }),
        el('dd', { text: `${data.gmailProviderName} (${data.gmailProviderMode} mode)` }),
        el('dt', { text: 'AI provider' }),
        el('dd', { text: `${data.aiProviderName} (${data.aiProviderMode} mode • ${aiStatus?.model || 'default'})` }),
        el('dt', { text: 'AI connectivity' }),
        el('dd', { text: `${aiStatus?.connectivityState || 'offline_mock'} (API key configured: ${aiStatus?.apiKeyConfigured ? 'yes' : 'no'})` }),
        el('dt', { text: 'AI session usage' }),
        el('dd', {
          text: aiStatus?.usage
            ? `${aiStatus.usage.totalCalls} calls (${aiStatus.usage.succeededCalls} ok, ${aiStatus.usage.failedCalls} failed) • ${aiStatus.usage.totalTokens} tokens`
            : '0 calls • 0 tokens',
        }),
        el('dt', { text: 'Google OAuth state' }),
        el('dd', { className: 'mono', text: oauth.state || 'unconfigured' }),
        el('dt', { text: 'OAuth client type' }),
        el('dd', { className: 'mono', text: oauth.clientType || 'none' }),
        el('dt', { text: 'OAuth callback URI' }),
        el('dd', { className: 'mono', text: oauth.redirectUri || 'http://127.0.0.1:4173/oauth2callback' }),
        el('dt', { text: 'OAuth detail' }),
        el('dd', { text: oauth.message || '—' }),
        el('dt', { text: 'Requested Gmail scope' }),
        el('dd', { className: 'mono', text: (oauth.scopes || []).join(', ') || 'gmail.readonly' }),
        el('dt', { text: 'Snapshot cache' }),
        el('dd', {
          text: data.snapshotStatus
            ? `${data.snapshotStatus.state} (${data.snapshotStatus.messagesSynced} messages cached, ${data.snapshotStatus.failedMessages} errors)`
            : 'Unavailable',
        }),
        el('dt', { text: 'DRY_RUN guard' }),
        el('dd', { text: data.dryRun ? 'Enabled (blocks external writes)' : 'Disabled' }),
        el('dt', { text: 'External draft writes' }),
        el('dd', { text: data.allowExternalWrites ? 'Opted in (guarded)' : 'Disabled by default' }),
        el('dt', { text: 'Network binding' }),
        el('dd', { className: 'mono', text: `${data.bindHost} (localhost only)` }),
        el('dt', { text: 'Local database' }),
        el('dd', { className: 'mono', text: data.databaseLocationDisplay }),
        el('dt', { text: 'Application version' }),
        el('dd', { className: 'mono', text: `v${data.appVersion}` }),
        el('dt', { text: 'Node.js runtime' }),
        el('dd', { className: 'mono', text: data.nodeVersion }),
      ),
    ]),
  );

  container.appendChild(root);
}
