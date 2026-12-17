/**
 * User-triggered read-only release notification banner (runs ONLY when user clicks Refresh).
 * - Never auto-downloads, never modifies plugin files, never polls in the background.
 */
import { apiFetch, el, sidecarMode } from './api.js';

const SKIP_LS_KEY = 'va_skip_release_ver';

export function createReleaseBannerController({
  releaseBanner,
  showToast,
  t,
  getLang,
}) {
  let releaseInfo = null;
  let sessionDismissed = false;
  let notesExpanded = false;
  let checkInFlight = false;

  function getSkippedVersion() {
    try {
      return localStorage.getItem(SKIP_LS_KEY) || '';
    } catch {
      return '';
    }
  }

  function setSkippedVersion(ver) {
    try {
      if (ver) localStorage.setItem(SKIP_LS_KEY, ver);
      else localStorage.removeItem(SKIP_LS_KEY);
    } catch {}
  }

  function getUpgradeCommand() {
    return sidecarMode
      ? 'agy plugin install https://github.com/oldsixxiaolv/video-annotator'
      : 'npx video-annotator@latest open';
  }

  function copyTextSafe(str, toastMsg) {
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(str).then(
        () => showToast(toastMsg),
        () => showToast(toastMsg)
      );
      return;
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    } catch {}
    showToast(toastMsg);
  }

  function renderReleaseBanner() {
    if (!releaseBanner) return;
    const info = releaseInfo;
    if (
      !info ||
      !info.ok ||
      !info.update_available ||
      sessionDismissed ||
      (info.latest_version && info.latest_version === getSkippedVersion())
    ) {
      releaseBanner.classList.remove('visible');
      releaseBanner.replaceChildren();
      return;
    }

    releaseBanner.classList.add('visible');
    releaseBanner.replaceChildren();

    const row = el('div', 'release-banner-row');
    const title = el('span', 'release-banner-title', t('releaseAvail', info.latest_version, info.current_version));
    const btns = el('div', 'release-banner-btns');

    const lang = getLang();
    const noteText =
      (lang === 'en' ? info.notes?.en || info.notes?.zh : info.notes?.zh || info.notes?.en) ||
      t('releaseNoNotes');

    const notesBtn = el('button', 'btn-subtle', notesExpanded ? t('releaseHideNotesBtn') : t('releaseNotesBtn'), {
      style: 'padding:2px 7px;font-size:11px;',
      onclick: () => {
        notesExpanded = !notesExpanded;
        renderReleaseBanner();
      },
    });

    const copyCmdBtn = el('button', 'btn-primary', t('releaseCopyUpgradeBtn'), {
      style: 'padding:2px 8px;font-size:11px;',
      title: getUpgradeCommand(),
      onclick: () => copyTextSafe(getUpgradeCommand(), t('releaseCopiedUpgradeToast')),
    });

    const relUrl = info.release_url || 'https://github.com/oldsixxiaolv/video-annotator/releases/latest';
    const openLink = el('a', 'btn-subtle', t('releasePageBtn'), {
      href: relUrl,
      target: '_blank',
      rel: 'noopener noreferrer',
      style: 'padding:2px 7px;font-size:11px;text-decoration:none;display:inline-flex;align-items:center;',
      onclick: () => {
        if (sidecarMode) copyTextSafe(relUrl, t('releaseCopiedUrlToast'));
      },
    });

    const laterBtn = el('button', 'btn-subtle', t('releaseLaterBtn'), {
      style: 'padding:2px 7px;font-size:11px;',
      onclick: () => {
        sessionDismissed = true;
        renderReleaseBanner();
      },
    });

    const skipBtn = el('button', 'btn-subtle', t('releaseSkipBtn'), {
      style: 'padding:2px 7px;font-size:11px;',
      onclick: () => {
        setSkippedVersion(info.latest_version);
        renderReleaseBanner();
      },
    });

    btns.append(copyCmdBtn, notesBtn, openLink, laterBtn, skipBtn);
    row.append(title, btns);
    releaseBanner.appendChild(row);

    if (notesExpanded) {
      releaseBanner.appendChild(el('pre', 'release-notes-box', noteText));
    }
  }

  async function checkLatestReleaseOnRefresh({ refreshedOk = true } = {}) {
    if (checkInFlight) return null;
    checkInFlight = true;
    try {
      const res = await apiFetch('/api/check-release', { timeoutMs: 6500 });
      if (!res.ok) return null;
      const body = await res.json().catch(() => null);
      if (!body || typeof body !== 'object') return null;
      releaseInfo = body;
      sessionDismissed = false;
      renderReleaseBanner();
      if (body.ok && body.update_available) {
        if (body.latest_version !== getSkippedVersion()) {
          showToast(t('releaseAvailToast', body.latest_version), 4000);
        }
      } else if (body.ok && refreshedOk && body.current_version && !window.__VA_BROWSER_PLAYGROUND__) {
        showToast(t('refreshedUpToDate', body.current_version));
      }
      return body;
    } catch {
      return null;
    } finally {
      checkInFlight = false;
    }
  }

  return { renderReleaseBanner, checkLatestReleaseOnRefresh };
}
