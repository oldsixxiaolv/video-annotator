/**
 * Video Auto-QC panel controller: black-flash / freeze / silence / loudness / scene-cut scanning,
 * dismissible issue list, scene navigation, and 1-click promote-to-annotation.
 */
import { apiFetch, el } from './api.js';
import { fmtTime } from './timeline_math.js';

export function createQcController({
  dom,
  state,
  t,
  showToast,
  seekToTime,
  pushUndo,
  persistAnnotations,
  attachCommentChip,
  renderAll,
  renderPins,
  updateComposerControls,
}) {
  const { player, btnQc, qcBtnLabel, qcPanel } = dom;
  const qcDismissedIds = new Set();

  function renderQcUI() {
    const activeReport = state.qcReport && state.qcSid === state.sessionId ? state.qcReport : null;
    const visibleIssues = activeReport
      ? (activeReport.issues || []).filter((iss) => !qcDismissedIds.has(iss.id))
      : [];
    const alertCount = visibleIssues.filter((iss) => iss.severity !== 'info').length;
    btnQc.classList.remove('qc-ok', 'qc-warn');
    if (state.qcInFlight) {
      qcBtnLabel.textContent = t('qcScanning');
      btnQc.dataset.qcBadge = '…';
    } else if (activeReport) {
      qcBtnLabel.textContent =
        alertCount > 0
          ? `${t('qcBtn')} (${alertCount})`
          : visibleIssues.length > 0
            ? `${t('qcBtn')} · ${visibleIssues.length}`
            : `${t('qcBtn')} ✓`;
      btnQc.dataset.qcBadge =
        alertCount > 0 ? String(alertCount) : visibleIssues.length > 0 ? String(visibleIssues.length) : '✓';
      btnQc.classList.add(alertCount > 0 ? 'qc-warn' : 'qc-ok');
    } else {
      qcBtnLabel.textContent = t('qcBtn');
      delete btnQc.dataset.qcBadge;
    }
    btnQc.title = t('qcTitle');
    btnQc.setAttribute('aria-label', qcBtnLabel.textContent || t('qcTitle'));

    qcPanel.replaceChildren();
    if (!state.qcPanelOpen || !activeReport) {
      qcPanel.classList.remove('visible');
      return;
    }
    qcPanel.classList.add('visible');
    const sum = activeReport.summary || {};
    const head = el('div', 'qc-head');
    const metrics = el('div', 'qc-metrics');
    if (sum.loudness_status === 'no_audio') {
      metrics.appendChild(el('span', 'qc-pill', t('qcNoAudio')));
    } else if (sum.loudness_lufs !== null && sum.loudness_lufs !== undefined) {
      const lCls = sum.loudness_status === 'ok' ? 'ok' : 'warn';
      metrics.appendChild(
        el('span', `qc-pill ${lCls}`, t('qcLoudness', sum.loudness_lufs, sum.true_peak_dbtp ?? null))
      );
    }
    metrics.appendChild(el('span', 'qc-pill', t('qcScenes', sum.scene_cuts || 0)));

    const headBtns = el('div', 'qc-issue-btns');
    headBtns.append(
      el('button', 'btn-subtle', t('qcRescan'), { onclick: () => runVideoQc(true) }),
      el('button', 'btn-subtle', '×', {
        onclick: () => {
          state.qcPanelOpen = false;
          renderQcUI();
        },
      })
    );
    head.append(metrics, headBtns);
    qcPanel.appendChild(head);

    if (!visibleIssues.length) {
      qcPanel.appendChild(el('div', '', t('qcClean'), { style: 'font-size:11.5px;color:#86efac;padding:2px 2px;' }));
      return;
    }
    qcPanel.appendChild(
      el('div', '', t('qcAdvisory'), { style: 'font-size:11px;color:var(--text-3);padding:0 2px 4px;' })
    );
    const kindLabel = (k) =>
      k === 'black'
        ? t('qcKindBlack')
        : k === 'freeze'
          ? t('qcKindFreeze')
          : k === 'flicker'
            ? t('qcKindFlicker')
            : k === 'stall'
              ? t('qcKindStall')
              : k === 'jump'
                ? t('qcKindJump')
                : k === 'silence'
                  ? t('qcKindSilence')
                  : t('qcKindLoudness');
    const list = el('div', 'qc-issue-list');
    for (const iss of visibleIssues) {
      const row = el('div', 'qc-issue-row');
      const main = el('div', 'qc-issue-main');
      main.append(
        el('span', `qc-kind ${iss.kind}`, kindLabel(iss.kind)),
        el('span', 'qc-issue-text', `${iss.kind === 'loudness' ? '' : `${fmtTime(iss.time)} · `}${iss.label}`, {
          title: iss.suggested_note || iss.label,
        })
      );
      const btns = el('div', 'qc-issue-btns');
      if (iss.kind !== 'loudness') {
        btns.appendChild(
          el('button', 'btn-subtle', t('qcJump'), {
            onclick: () => {
              player.pause();
              seekToTime(iss.time, { ensureVisible: true, centerView: true });
            },
          })
        );
      }
      const issTag = `qc:${iss.kind}`;
      const issTime = Number(iss.time) || 0;
      const alreadyAdded = state.annotations.some(
        (a) => a.tag === issTag && Math.abs((Number(a.time) || 0) - issTime) <= 0.05
      );
      const addBtn = el('button', alreadyAdded ? 'btn-subtle' : 'btn-primary', alreadyAdded ? t('qcAddedBtn') : t('qcToNote'), {
        disabled: alreadyAdded,
        onclick: async () => {
          if (alreadyAdded) return;
          pushUndo();
          const fps = state.meta.fps || 30;
          const now = new Date().toISOString();
          const item = {
            id: `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            time: Number(issTime.toFixed(6)),
            frame: iss.frame ?? Math.floor(issTime * fps + 1e-4),
            end_time: iss.end_time && iss.end_time > iss.time ? Number(iss.end_time.toFixed(6)) : null,
            end_frame: iss.end_frame && iss.end_time > iss.time ? iss.end_frame : null,
            tag: issTag,
            text: iss.suggested_note || iss.label,
            box: iss.bbox_norm ? { ...iss.bbox_norm } : null,
            target_box: null,
            arrow: null,
            strokes: null,
            color_sample: null,
            ref_image: null,
            status: 'open',
            resolution_note: '',
            created_at: now,
            updated_at: now,
          };
          state.annotations.push(item);
          state.annotations.sort((a, b) => a.time - b.time);
          state.activeId = item.id;
          renderAll();
          renderQcUI();
          const ok = await persistAnnotations();
          if (ok) attachCommentChip(item);
          showToast(t('qcAddedNote'));
        },
      });
      btns.appendChild(addBtn);
      btns.appendChild(
        el('button', 'btn-subtle', '×', {
          title: t('qcDismissTitle'),
          onclick: () => {
            qcDismissedIds.add(iss.id);
            renderQcUI();
          },
        })
      );
      row.append(main, btns);
      list.appendChild(row);
    }
    qcPanel.appendChild(list);
  }

  async function runVideoQc(force = false) {
    if (!state.sessionId || state.qcInFlight) return;
    if (!force && state.qcReport && state.qcSid === state.sessionId) {
      state.qcPanelOpen = !state.qcPanelOpen;
      renderQcUI();
      return;
    }
    const targetSid = state.sessionId;
    if (force || state.qcSid !== targetSid) qcDismissedIds.clear();
    state.qcInFlight = true;
    renderQcUI();
    updateComposerControls();
    try {
      const res = await apiFetch('/api/qc', {
        method: 'POST',
        timeoutMs: 65000,
        body: JSON.stringify({ sid: targetSid, force }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
      if (targetSid !== state.sessionId) return;
      state.qcReport = body;
      state.qcSid = targetSid;
      state.qcPanelOpen = true;
      renderPins();
      renderQcUI();
    } catch (err) {
      showToast(t('qcFail', err?.message || String(err)), 3500);
    } finally {
      state.qcInFlight = false;
      renderQcUI();
      updateComposerControls();
    }
  }

  function jumpSceneRelative(dir) {
    const scenes = state.qcReport && state.qcSid === state.sessionId ? state.qcReport.scenes || [] : [];
    if (!scenes.length) {
      showToast(t('qcNoScenes'));
      return;
    }
    const curT = player.currentTime || 0;
    let target = null;
    if (dir > 0) {
      target = scenes.find((s) => s.time > curT + 0.08) || scenes[0];
    } else {
      for (let i = scenes.length - 1; i >= 0; i--) {
        if (scenes[i].time < curT - 0.08) {
          target = scenes[i];
          break;
        }
      }
      if (!target) target = scenes[scenes.length - 1];
    }
    if (target) {
      player.pause();
      seekToTime(target.time, { ensureVisible: true, centerView: true });
    }
  }

  btnQc.onclick = () => runVideoQc(false);

  return {
    renderQcUI,
    runVideoQc,
    jumpSceneRelative,
  };
}
