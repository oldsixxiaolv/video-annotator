/**
 * Explicit user-consent FFmpeg status banner and portable download controller.
 */
import { apiFetch, el } from './api.js';

export function createFfmpegBannerController({
  ffmpegBanner,
  showToast,
  t,
  activateSession,
  getSessionId,
  getCurrentTime,
}) {
  let lastFfmpegStatus = null;
  let ffmpegInstallRunning = false;
  let ffmpegDismissed = false;
  let ffmpegLastError = '';
  let pendingFfmpegActivate = null;

  function renderFfmpegBanner() {
    const ffStatus = lastFfmpegStatus;
    if (!ffStatus || ffStatus.ready || (ffmpegDismissed && !ffmpegInstallRunning)) {
      ffmpegBanner.classList.remove('visible', 'err');
      ffmpegBanner.replaceChildren();
      return;
    }
    const hint = ffStatus.manual_hint || 'ffmpeg';
    ffmpegBanner.classList.add('visible');
    ffmpegBanner.replaceChildren();

    if (ffmpegInstallRunning) {
      ffmpegBanner.classList.remove('err');
      ffmpegBanner.textContent = t('ffmpegAutoInstalling');
      return;
    }

    const btns = el('span', '', null, { style: 'display:inline-flex;gap:4px;flex-wrap:wrap;' });
    const copyBtn = el('button', 'btn-subtle', t('copyCmd'), {
      style: 'padding:2px 7px;font-size:11px;',
      onclick: () => { navigator.clipboard?.writeText(hint); showToast(t('copiedCmd')); },
    });
    const dismissBtn = el('button', 'btn-subtle', t('ffmpegDismiss'), {
      style: 'padding:2px 7px;font-size:11px;',
      onclick: () => { ffmpegDismissed = true; ffmpegLastError = ''; renderFfmpegBanner(); },
    });

    if (ffmpegLastError) {
      ffmpegBanner.classList.add('err');
      btns.append(copyBtn);
      if (ffStatus.auto_supported !== false) {
        btns.append(
          el('button', 'btn-primary', t('retry'), {
            style: 'padding:2px 8px;font-size:11px;',
            onclick: () => requestPortableFfmpegInstall(),
          })
        );
      }
      btns.append(dismissBtn);
      ffmpegBanner.append(el('span', '', t('ffmpegOfflineHint', hint)), btns);
      return;
    }

    ffmpegBanner.classList.remove('err');
    if (ffStatus.auto_supported !== false) {
      btns.append(
        el('button', 'btn-primary', t('ffmpegDownloadBtn'), {
          style: 'padding:2px 8px;font-size:11px;',
          onclick: () => requestPortableFfmpegInstall(),
        }),
        copyBtn,
        dismissBtn
      );
      ffmpegBanner.append(el('span', '', t('ffmpegConsentPrompt')), btns);
    } else {
      btns.append(copyBtn, dismissBtn);
      ffmpegBanner.append(el('span', '', t('ffmpegUnsupportedPrompt', hint)), btns);
    }
  }

  function requestPortableFfmpegInstall() {
    if (!lastFfmpegStatus || lastFfmpegStatus.ready || ffmpegInstallRunning) return;
    ffmpegDismissed = false;
    ffmpegLastError = '';
    ffmpegInstallRunning = true;
    renderFfmpegBanner();
    apiFetch('/api/ensure-ffmpeg', {
      method: 'POST',
      body: JSON.stringify({ confirm: true }),
      timeoutMs: 185000,
    })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.ready) throw new Error(body.error || 'ffmpeg install failed');
        lastFfmpegStatus = body;
        ffmpegLastError = '';
        ffmpegInstallRunning = false;
        renderFfmpegBanner();
        showToast(t('ffmpegAutoReady'));
        const retryTarget = pendingFfmpegActivate;
        pendingFfmpegActivate = null;
        if (retryTarget) activateSession(retryTarget);
        else if (getSessionId()) activateSession({ sid: getSessionId(), forceReload: true, restoreTime: getCurrentTime() });
      })
      .catch((err) => {
        ffmpegInstallRunning = false;
        ffmpegLastError = String(err?.message || err || 'failed');
        renderFfmpegBanner();
      });
  }

  function handleFfmpegStatus(ffStatus, { forceShow = false } = {}) {
    lastFfmpegStatus = ffStatus || null;
    if (!ffStatus || ffStatus.ready) {
      ffmpegDismissed = false;
      ffmpegLastError = '';
    } else if (forceShow) {
      ffmpegDismissed = false;
    }
    renderFfmpegBanner();
  }

  function setPendingActivate(target) {
    pendingFfmpegActivate = target || null;
  }

  return { renderFfmpegBanner, requestPortableFfmpegInstall, handleFfmpegStatus, setPendingActivate };
}
