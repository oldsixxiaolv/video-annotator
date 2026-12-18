/**
 * Multi-host Send-to-AI split button, prefill/auto-send preference persistence,
 * and batch submission / approval delivery controller.
 */
import { apiFetch, sidecarMode } from './api.js';

const HOST_SEND_LS_KEYS = {
  Codex: 'va.codexSendMode',
  Claude: 'va.claudeSendMode',
  Cursor: 'va.cursorSendMode',
  'VS Code': 'va.vscodeSendMode',
  Windsurf: 'va.windsurfSendMode',
};

export function createHostSendController({
  dom,
  state,
  t,
  getLang,
  showToast,
  getCurrentConvId,
  persistAnnotations,
  fmtAnnRef,
  closeExportMenu,
  onAfterSend,
}) {
  const {
    sendWrap,
    btnSendToAI,
    sendAILabel,
    btnSendModeCaret,
    sendModeMenu,
    codexModePrefillLabel,
    codexModeAutoLabel,
  } = dom;

  const hostSendModes = Object.fromEntries(
    Object.entries(HOST_SEND_LS_KEYS).map(([host, lsKey]) => [
      host,
      (() => {
        try {
          return localStorage.getItem(lsKey) === 'auto_send' ? 'auto_send' : 'prefill';
        } catch {
          return 'prefill';
        }
      })(),
    ])
  );

  function getActiveHostSendMode(host = state.hostTarget?.host) {
    return hostSendModes[host] === 'auto_send' ? 'auto_send' : 'prefill';
  }

  function setActiveHostSendMode(host, mode) {
    const clean = mode === 'auto_send' ? 'auto_send' : 'prefill';
    const key = HOST_SEND_LS_KEYS[host] ? host : 'Codex';
    hostSendModes[key] = clean;
    try {
      localStorage.setItem(HOST_SEND_LS_KEYS[key], clean);
    } catch {}
  }

  function hasDirectHostTarget() {
    const hostTarget = state.hostTarget;
    if (sidecarMode || !hostTarget || !hostTarget.host) return false;
    if (hostTarget.host === 'Codex') return Boolean(hostTarget.thread_id);
    if (hostTarget.host === 'Claude') return hostTarget.mode === 'claude_composer';
    if (hostTarget.host === 'Cursor') return hostTarget.mode === 'cursor_composer';
    if (hostTarget.host === 'VS Code') return hostTarget.mode === 'vscode_composer';
    if (hostTarget.host === 'Windsurf') return hostTarget.mode === 'windsurf_composer';
    return false;
  }

  function isHostSendMenuActive() {
    return hasDirectHostTarget();
  }

  function closeSendModeMenu() {
    if (!sendModeMenu) return;
    sendModeMenu.classList.remove('open');
    btnSendModeCaret?.setAttribute('aria-expanded', 'false');
  }

  function renderHostSendModeMenu() {
    const show = isHostSendMenuActive();
    const host = state.hostTarget?.host || 'AI';
    const currentMode = getActiveHostSendMode(host);
    sendWrap.classList.toggle('codex-split', show);
    if (!show) closeSendModeMenu();
    const caretTitle = t('codexModeCaretTitle', host);
    btnSendModeCaret.title = caretTitle;
    btnSendModeCaret.setAttribute('aria-label', caretTitle);
    codexModePrefillLabel.textContent = t('codexModePrefill');
    codexModeAutoLabel.textContent = t('codexModeAuto');
    sendModeMenu.querySelectorAll('button[data-codex-mode]').forEach((btn) => {
      const active = btn.dataset.codexMode === currentMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      const dot = btn.querySelector('.send-mode-dot');
      if (dot) dot.textContent = active ? '●' : '○';
    });
  }

  function canNotifyAllApproved(openCount = state.annotations.filter((a) => a.status === 'open').length) {
    if (!state.sessionId || openCount > 0) return false;
    const needsReviewCount = state.annotations.filter((a) => a.status === 'needs_review').length;
    const resolvedCount = state.annotations.filter((a) => a.status === 'resolved').length;
    const parentPending = Boolean(state.parentReview?.items?.length);
    return resolvedCount > 0 && needsReviewCount === 0 && !parentPending;
  }

  function updateSendButtonUI(openCount = state.annotations.filter((a) => a.status === 'open').length) {
    const allApproved = canNotifyAllApproved(openCount);
    const hasDirectTarget = hasDirectHostTarget();
    const aiWaiter = state.aiWaiter;
    const hostTarget = state.hostTarget;
    const canFinishReview =
      Boolean(state.sessionId) &&
      ((!sidecarMode && Boolean(aiWaiter && aiWaiter.active)) ||
        (sidecarMode && allApproved) ||
        (hasDirectTarget && allApproved));
    btnSendToAI.disabled = Boolean(state.sidecarCorruptMsg) || (openCount === 0 && !canFinishReview);
    renderHostSendModeMenu();
    if (sidecarMode) {
      if (openCount === 0 && allApproved) {
        sendAILabel.textContent = t('sendAIApproved');
        btnSendToAI.title = t('sendAIApprovedTitle');
      } else {
        sendAILabel.textContent = openCount > 0 ? t('sendAICount', openCount) : t('sendAI');
        btnSendToAI.title = t('sendAITitle');
      }
    } else if (aiWaiter && aiWaiter.active) {
      const host = aiWaiter.host || 'AI';
      sendAILabel.textContent = openCount > 0 ? t('sendHostCount', host, openCount) : t('sendHost', host);
      btnSendToAI.title = openCount > 0 ? t('sendHostTitle', host) : t('sendHostDoneTitle', host);
    } else if (hasDirectTarget) {
      const host = hostTarget.host;
      const mode = getActiveHostSendMode(host);
      if (openCount === 0 && allApproved) {
        sendAILabel.textContent = t('sendTargetApproved', host);
        btnSendToAI.title = t('sendTargetApprovedTitle', host);
      } else {
        sendAILabel.textContent = openCount > 0 ? t('sendTargetCount', host, openCount) : t('sendTarget', host);
        btnSendToAI.title = mode === 'auto_send' ? t('sendTargetAutoTitle', host) : t('sendTargetTitle', host);
      }
    } else {
      sendAILabel.textContent = openCount > 0 ? t('copyAICount', openCount) : t('copyAI');
      btnSendToAI.title = t('copyAITitle');
    }
  }

  function syncAiWaiter(next) {
    if (sidecarMode) return;
    const active = Boolean(next && next.active);
    const host = active ? String(next.host || 'AI') : '';
    if (state.aiWaiter.active !== active || state.aiWaiter.host !== host) {
      state.aiWaiter = { active, host };
      updateSendButtonUI();
    }
  }

  function syncHostTarget(next) {
    if (sidecarMode) return;
    const host = String(next?.host || '');
    const threadId = String(next?.thread_id || '');
    const isDesktop = Boolean(next?.is_desktop);
    const terminalApp = String(next?.terminal_app || '');
    const mode = String(next?.mode || 'none');
    const cur = state.hostTarget;
    if (
      cur.host !== host ||
      cur.thread_id !== threadId ||
      cur.is_desktop !== isDesktop ||
      cur.terminal_app !== terminalApp ||
      cur.mode !== mode
    ) {
      state.hostTarget = { host, thread_id: threadId, is_desktop: isDesktop, terminal_app: terminalApp, mode };
      updateSendButtonUI();
    }
  }

  async function sendBatchToAI() {
    const openItems = state.annotations.filter((a) => a.status === 'open');
    const allApproved = canNotifyAllApproved(openItems.length);
    const hasDirectTarget = hasDirectHostTarget();
    const finishOnly =
      openItems.length === 0 &&
      Boolean(state.sessionId) &&
      ((!sidecarMode && Boolean(state.aiWaiter?.active)) ||
        (sidecarMode && allApproved) ||
        (hasDirectTarget && allApproved));
    if ((!openItems.length && !finishOnly) || !state.sessionId) return;
    btnSendToAI.disabled = true;
    sendAILabel.textContent = t('sending');
    try {
      const saved = await persistAnnotations();
      if (!saved) throw new Error('persist failed');

      const curLang = getLang();
      const lines = openItems.map((a, i) => `${i + 1}. [${fmtAnnRef(a)}] ${a.text}`);
      const resolvedTotal = state.annotations.filter((a) => a.status === 'resolved').length;
      const approvalMsg =
        curLang === 'en'
          ? `Review approved for \`${state.meta.path || state.meta.name}\` (${resolvedTotal} annotation${resolvedTotal === 1 ? '' : 's'} verified & resolved). No further edits needed.`
          : `视频 \`${state.meta.path || state.meta.name}\` 已验收通过（共 ${resolvedTotal} 条批注全部确认解决），本轮无需继续修改。`;
      const leanMode = Boolean(state.mcpLean);
      const inspectInstructionEn = leanMode
        ? 'Please call `inspect_video_frames` at those timestamps (with `crop_box` when boxed) to inspect the marked frames, apply the requested edits, verify with `compare_videos`, mark fixed items `needs_review` via `update_annotation_status`, and if you render a new video file pass `parent_video_path` to `open_video_annotator`.'
        : 'Please call `list_annotations` and `extract_annotation_frames` to inspect the marked frames, apply the requested edits, mark fixed items `needs_review` via `update_annotation_status`, and if you render a new video file pass `parent_video_path` to `open_video_annotator`.';
      const inspectInstructionZh = leanMode
        ? '请调用 `inspect_video_frames` 查看对应时间点帧图（有框选时传入 `crop_box`），逐项修改后用 `compare_videos` 自检并用 `update_annotation_status` 标为 `needs_review`（待我验收）；若渲染生成了新视频文件，请调用 `open_video_annotator` 并传入 `parent_video_path` 关联旧版。'
        : '请调用 `list_annotations` 和 `extract_annotation_frames` 查看对应帧截图，逐项修改后用 `update_annotation_status` 标为 `needs_review`（待我验收）；若渲染生成了新视频文件，请调用 `open_video_annotator` 并传入 `parent_video_path` 关联旧版。';
      const msg =
        openItems.length > 0
          ? curLang === 'en'
            ? `Please address the video annotations (${openItems.length} item${openItems.length === 1 ? '' : 's'}):\n` +
              `- Video file: \`${state.meta.path || state.meta.name}\`\n` +
              lines.join('\n') +
              `\n\n${inspectInstructionEn}`
            : `请处理我在视频中提交的 ${openItems.length} 条批注：\n` +
              `- 视频文件：\`${state.meta.path || state.meta.name}\`\n` +
              lines.join('\n') +
              `\n\n${inspectInstructionZh}`
          : approvalMsg;

      const activeConvId = getCurrentConvId();
      const activeSendMode = isHostSendMenuActive() ? getActiveHostSendMode() : 'prefill';
      const res = await apiFetch('/api/session-submit', {
        method: 'POST',
        body: JSON.stringify({
          sid: state.sessionId,
          conversationId: activeConvId,
          message: openItems.length > 0 || (hasDirectTarget && allApproved) ? msg : '',
          host_send_mode: activeSendMode,
          codex_send_mode: activeSendMode,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (body.rev) state.lastKnownRev = body.rev;

      const hostTarget = state.hostTarget;
      if (sidecarMode && window.sidecar) {
        const agentApi = window.sidecar.agent || window.sidecar;
        if (activeConvId && typeof agentApi.sendMessage === 'function') {
          await agentApi.sendMessage(msg, activeConvId);
        } else if (typeof agentApi.startConversation === 'function') {
          await agentApi.startConversation(msg, `Video Annotations: ${state.meta.name}`);
        }
        showToast(openItems.length > 0 ? t('sentToAI', openItems.length) : t('approvedSent', 'AI'));
      } else if (
        body.delivered &&
        ['codex_auto_send', 'claude_auto_send', 'cursor_auto_send', 'vscode_auto_send', 'windsurf_auto_send'].includes(
          body.delivery_mode
        )
      ) {
        const host = body.delivery_host || hostTarget?.host || 'AI';
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(msg).catch(() => {});
        }
        showToast(openItems.length > 0 ? t('sentAutoCodex', host, openItems.length) : t('approvedSent', host));
      } else if (
        body.delivered &&
        ['codex_deeplink', 'claude_composer', 'cursor_composer', 'vscode_composer', 'windsurf_composer'].includes(
          body.delivery_mode
        )
      ) {
        const isAppComposer = body.delivery_mode !== 'codex_deeplink';
        const host = body.delivery_host || hostTarget?.host || 'AI';
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(msg).catch(() => {});
        }
        if (body.auto_send_permission_needed) {
          if (!state.accessibilitySettingsPrompted) {
            state.accessibilitySettingsPrompted = true;
            apiFetch('/api/open-accessibility-settings', { method: 'POST', body: '{}' }).catch(() => {});
          }
          showToast(
            t(isAppComposer ? 'sentClaudePermNeeded' : 'sentAutoPermNeeded', host, openItems.length || resolvedTotal),
            6500
          );
        } else {
          showToast(openItems.length > 0 ? t('sentToComposer', host, openItems.length) : t('approvedSent', host));
        }
      } else if (body.delivered) {
        const host = body.delivery_host || 'AI';
        syncAiWaiter({ active: false, host: '' });
        showToast(openItems.length > 0 ? t('sentToHost', host, openItems.length) : t('sentHostDone', host));
      } else if (!finishOnly || body.activated_host) {
        let copied = false;
        if (navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(msg);
            copied = true;
          } catch {}
        }
        if (!copied) {
          const ta = document.createElement('textarea');
          ta.value = msg;
          ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;left:-9999px;';
          document.body.appendChild(ta);
          ta.select();
          try { document.execCommand('copy'); } catch {}
          ta.remove();
        }
        showToast(
          body.activated_host
            ? t('copiedFocusedFallback', body.activated_host)
            : hostTarget && hostTarget.host === 'Claude'
              ? t('savedForClaudeHook', openItems.length)
              : t('copiedToAI', openItems.length),
          body.activated_host ? 5500 : 3500
        );
      }
    } catch {
      showToast(t('sendFailed'));
    } finally {
      onAfterSend();
    }
  }

  btnSendToAI.onclick = sendBatchToAI;
  btnSendModeCaret.onclick = (e) => {
    e.stopPropagation();
    closeExportMenu();
    const open = !sendModeMenu.classList.contains('open');
    sendModeMenu.classList.toggle('open', open);
    btnSendModeCaret.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  sendModeMenu.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-codex-mode]');
    if (!btn) return;
    const host = state.hostTarget?.host || 'Codex';
    const next = btn.dataset.codexMode === 'auto_send' ? 'auto_send' : 'prefill';
    setActiveHostSendMode(host, next);
    closeSendModeMenu();
    updateSendButtonUI();
    showToast(next === 'auto_send' ? t('codexModeSwitchedAuto', host) : t('codexModeSwitchedPrefill', host));
  });
  document.addEventListener('click', (e) => {
    if (sendModeMenu.classList.contains('open') && !sendWrap.contains(e.target)) closeSendModeMenu();
  });

  return {
    updateSendButtonUI,
    syncAiWaiter,
    syncHostTarget,
    sendBatchToAI,
    closeSendModeMenu,
  };
}
