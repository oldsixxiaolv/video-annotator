/**
 * Video picker modal, allowlisted directory browser, native file dialog, and drag-and-drop loader.
 */
import { apiFetch, el } from './api.js';

const DROP_VIDEO_RE = /\.(mp4|mov|webm|mkv|m4v|avi)$/i;

export function extractDroppedVideoPath(dt) {
  if (!dt) return '';
  if (dt.files && dt.files.length) {
    for (const f of dt.files) {
      if (f && typeof f.path === 'string' && DROP_VIDEO_RE.test(f.path.trim())) {
        return f.path.trim();
      }
    }
  }
  const uriList = dt.getData ? dt.getData('text/uri-list') : '';
  if (uriList) {
    for (const raw of uriList.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      if (DROP_VIDEO_RE.test(line.split('?')[0])) return line;
    }
  }
  const plain = dt.getData ? dt.getData('text/plain').trim().replace(/^['"]+|['"]+$/g, '') : '';
  if (plain && DROP_VIDEO_RE.test(plain.split('?')[0])) return plain;
  return '';
}

export function createPickerController({
  dom,
  t,
  showToast,
  activateSession,
  activateCompareVideo,
  getCurrentConvId,
  getMeta,
  nextCompareSeq,
  getCompareSeq,
}) {
  const {
    btnOpenPicker, btnBrowseFinder, browseNativeLabel, btnClosePicker,
    pickerBackdrop, pickerTitleText, tabRecentVideos, tabBrowseFolders,
    folderShortcuts, pickerPathInput, btnLoadPath, pickerSubhead, pickerList,
    dropOverlay, dropOverlayLabel,
  } = dom;
  let pickerAbort = null;
  let finderAbort = null;

  let pickerMode = 'recent';
  let pickerTarget = 'main';
  let currentBrowseDir = '';

  async function getWorkspaceUrisFast() {
    if (!window.sidecar?.getWorkspaceUris) {
      return Array.isArray(window.__VA_WORKSPACES__) ? window.__VA_WORKSPACES__ : [];
    }
    try {
      return await Promise.race([
        window.sidecar.getWorkspaceUris(),
        new Promise((r) => setTimeout(() => r([]), 250)),
      ]);
    } catch { return []; }
  }

  function setPickerMessage(text, isErr = false) {
    pickerList.replaceChildren();
    const d = document.createElement('div');
    d.style.cssText = `padding:14px;color:${isErr ? '#fda4af' : 'var(--text-3)'};font-size:12px;`;
    d.textContent = text;
    pickerList.appendChild(d);
  }

  function appendPickerRow(title, sub, onClick, color = '', id = '') {
    const b = document.createElement('button');
    b.className = 'picker-item';
    if (id) b.id = id;
    const ns = document.createElement('span');
    ns.className = 'picker-item-name';
    if (color) ns.style.color = color;
    ns.textContent = title;
    b.appendChild(ns);
    if (sub) {
      const ss = document.createElement('span');
      ss.className = 'picker-item-sub';
      ss.textContent = sub;
      b.appendChild(ss);
    }
    b.onclick = onClick;
    pickerList.appendChild(b);
  }

  function closePicker() {
    if (pickerAbort) { pickerAbort.abort(); pickerAbort = null; }
    pickerTarget = 'main';
    pickerBackdrop.classList.remove('open');
  }

  async function selectVideoFromPicker(vpath) {
    const clean = (vpath || '').trim().replace(/^['"]+|['"]+$/g, '');
    if (!clean) return;
    const isCompare = pickerTarget === 'compare';
    closePicker();
    const ok = await activateSession({ videoPath: clean, forCompare: isCompare });
    if (ok && !isCompare) showToast(getMeta().name || clean);
  }

  async function loadBuiltInDemoFromPicker() {
    try {
      const res = await apiFetch('/api/load-demo', {
        method: 'POST',
        body: JSON.stringify({ conversationId: getCurrentConvId() }),
        timeoutMs: 10000,
      });
      const data = await res.json();
      if (!res.ok || data.error || !data.session_id) {
        showToast(data.error || t('openVideoFail'));
        return;
      }
      closePicker();
      const ok = await activateSession({ sid: data.session_id, autoCompareParent: true });
      if (ok) showToast(t('demoLoadedToast'));
    } catch {
      showToast(t('openVideoFail'));
    }
  }

  async function loadRecentVideosList() {
    if (pickerAbort) pickerAbort.abort();
    const ctrl = new AbortController();
    pickerAbort = ctrl;
    pickerMode = 'recent';
    tabRecentVideos.className = 'btn-primary';
    tabBrowseFolders.className = 'btn-subtle';
    folderShortcuts.style.display = 'none';
    pickerSubhead.textContent = t('recentSubhead');
    setPickerMessage(t('scanning'));
    try {
      const workspaceUris = await getWorkspaceUrisFast();
      const res = await apiFetch('/api/discover', {
        method: 'POST',
        body: JSON.stringify({ workspaceUris }),
        signal: ctrl.signal,
        timeoutMs: 5000,
      });
      if (ctrl.signal.aborted) return;
      const data = await res.json();
      const videos = Array.isArray(data.videos) ? data.videos : [];
      if (!videos.length) {
        setPickerMessage(t('noRecent'));
        if (pickerTarget !== 'compare') {
          const demoBtn = el('button', 'btn-primary btn-demo-cta', t('loadDemoBtn'), {
            id: 'btnLoadBuiltInDemo',
            onclick: () => loadBuiltInDemoFromPicker(),
          });
          pickerList.appendChild(demoBtn);
        }
        return;
      }
      pickerList.replaceChildren();
      for (const v of videos) {
        const mb = (Number(v.size_bytes || 0) / 1048576).toFixed(1);
        appendPickerRow(`🎬 ${v.name}`, `${mb} MB · ${v.parent}`, () => selectVideoFromPicker(v.path));
      }
      if (pickerTarget !== 'compare') {
        appendPickerRow(t('loadDemoBtn'), t('loadDemoSub'), () => loadBuiltInDemoFromPicker(), '#38bdf8', 'btnLoadBuiltInDemo');
      }
    } catch {
      if (ctrl.signal.aborted) return;
      setPickerMessage(t('scanFailed'), true);
    }
  }

  async function loadFolderBrowser(targetDir = '') {
    if (pickerAbort) pickerAbort.abort();
    const ctrl = new AbortController();
    pickerAbort = ctrl;
    pickerMode = 'folders';
    tabRecentVideos.className = 'btn-subtle';
    tabBrowseFolders.className = 'btn-primary';
    folderShortcuts.style.display = 'flex';
    setPickerMessage(t('readingDir'));
    try {
      const workspaceUris = await getWorkspaceUrisFast();
      const res = await apiFetch('/api/browse-dir', {
        method: 'POST',
        body: JSON.stringify({ dir: targetDir || currentBrowseDir, workspaceUris }),
        signal: ctrl.signal,
        timeoutMs: 5000,
      });
      if (ctrl.signal.aborted) return;
      const data = await res.json();
      if (!res.ok || data.error) { setPickerMessage(data.error || t('readDirFailed'), true); return; }
      currentBrowseDir = data.current_dir || '';
      pickerSubhead.textContent = currentBrowseDir;

      folderShortcuts.replaceChildren();
      for (const sc of data.shortcuts || []) {
        folderShortcuts.appendChild(el('button', 'btn-subtle', sc.label, { style: 'padding:2px 8px;font-size:11px;', onclick: () => loadFolderBrowser(sc.path) }));
      }

      pickerList.replaceChildren();
      if (data.parent_dir) appendPickerRow('⬆️ ..', data.parent_dir, () => loadFolderBrowser(data.parent_dir));
      for (const v of data.videos || []) {
        const mb = (Number(v.size_bytes || 0) / 1048576).toFixed(1);
        appendPickerRow(`🎬 ${v.name}`, `${mb} MB`, () => selectVideoFromPicker(v.path), '#60a5fa');
      }
      for (const d of data.dirs || []) {
        appendPickerRow(`📁 ${d.name}`, '', () => loadFolderBrowser(d.path));
      }
      if (!(data.videos || []).length && !(data.dirs || []).length) {
        setPickerMessage(t('emptyDir'));
      }
    } catch {
      if (ctrl.signal.aborted) return;
      setPickerMessage(t('readDirFailed'), true);
    }
  }

  async function browseNativeDialog() {
    if (finderAbort) {
      finderAbort.abort();
      finderAbort = null;
      browseNativeLabel.textContent = t('nativeDialog');
      return;
    }
    const isCompare = pickerTarget === 'compare';
    const ctrl = new AbortController();
    finderAbort = ctrl;
    browseNativeLabel.textContent = t('cancelDialog');
    try {
      const myCmpSeq = isCompare ? nextCompareSeq() : 0;
      const res = await apiFetch('/api/pick-file', {
        method: 'POST',
        body: JSON.stringify({ conversationId: isCompare ? '' : getCurrentConvId(), forCompare: isCompare }),
        signal: ctrl.signal,
        timeoutMs: 0,
      });
      const data = await res.json();
      if (data.cancelled) return;
      if (!res.ok || data.error) { showToast(data.error || t('openVideoFail')); return; }
      closePicker();
      if (isCompare) {
        if (myCmpSeq !== getCompareSeq()) return;
        activateCompareVideo(data.session_id, data.meta?.name || 'B', data.meta || {});
        showToast(t('compareBToast', data.meta?.name || 'B'));
      } else {
        await activateSession({ sid: data.session_id });
        showToast(getMeta().name || t('loadedVideo'));
      }
    } catch (err) {
      if (err?.name !== 'AbortError') showToast(t('dialogFail'));
    } finally {
      finderAbort = null;
      browseNativeLabel.textContent = t('nativeDialog');
    }
  }

  function openVideoPicker() {
    pickerTitleText.textContent = pickerTarget === 'compare' ? t('pickerCompareTitle') : t('pickerMainTitle');
    pickerBackdrop.classList.add('open');
    if (pickerMode === 'folders') loadFolderBrowser(currentBrowseDir);
    else loadRecentVideosList();
  }

  btnOpenPicker.onclick = () => { pickerTarget = 'main'; openVideoPicker(); };
  btnBrowseFinder.onclick = browseNativeDialog;
  tabRecentVideos.onclick = () => loadRecentVideosList();
  tabBrowseFolders.onclick = () => loadFolderBrowser(currentBrowseDir);
  btnClosePicker.onclick = closePicker;
  pickerBackdrop.addEventListener('click', (e) => {
    if (e.target === pickerBackdrop) closePicker();
  });
  btnLoadPath.onclick = () => {
    const val = (pickerPathInput.value || '').trim();
    if (!val) return;
    if (/\.(mp4|mov|webm|m4v|mkv|avi)$/i.test(val.replace(/['"]/g, ''))) selectVideoFromPicker(val);
    else loadFolderBrowser(val);
  };
  pickerPathInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); btnLoadPath.click(); }
    else if (e.key === 'Escape') closePicker();
  });

  let dropDepth = 0;
  window.addEventListener('dragenter', (e) => {
    const types = Array.from(e.dataTransfer?.types || []);
    if (!types.includes('Files') && !types.includes('text/uri-list')) return;
    e.preventDefault();
    dropDepth += 1;
    dropOverlayLabel.textContent = t('dropToOpen');
    dropOverlay.classList.add('visible');
  });
  window.addEventListener('dragover', (e) => {
    if (dropDepth > 0 || Array.from(e.dataTransfer?.types || []).includes('Files')) {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    }
  });
  window.addEventListener('dragleave', () => {
    dropDepth = Math.max(0, dropDepth - 1);
    if (dropDepth === 0) dropOverlay.classList.remove('visible');
  });
  window.addEventListener('drop', async (e) => {
    const hadOverlay = dropOverlay.classList.contains('visible');
    dropDepth = 0;
    dropOverlay.classList.remove('visible');
    if (typeof window !== 'undefined' && typeof window.__VA_HANDLE_BROWSER_DROP__ === 'function') {
      const files = Array.from(e.dataTransfer?.files || []);
      const videoFile = files.find((f) => /\.(mp4|mov|webm|m4v|mkv|avi)$/i.test(f.name) || /^video\//i.test(f.type || ''));
      if (videoFile) {
        e.preventDefault();
        closePicker();
        const virtualPath = await window.__VA_HANDLE_BROWSER_DROP__(videoFile);
        if (virtualPath) await activateSession({ videoPath: virtualPath });
        return;
      }
    }
    const candidate = extractDroppedVideoPath(e.dataTransfer);
    if (!candidate) {
      if (hadOverlay) {
        e.preventDefault();
        showToast(t('dropUnsupported'), 3200);
      }
      return;
    }
    e.preventDefault();
    closePicker();
    await activateSession({ videoPath: candidate });
  });

  return {
    openVideoPicker(target = null) {
      if (target) pickerTarget = target;
      openVideoPicker();
    },
    closePicker,
    isFinderBusy: () => Boolean(finderAbort),
  };
}
