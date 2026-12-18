/**
 * Best-effort OS deep-link, clipboard, and optional host composer delivery helpers.
 * The primary MCP submission path (`open_video_annotator` with `wait_for_submit: true`)
 * returns annotations directly over stdio and never touches OS automation.
 */
import { spawn, spawnSync } from 'node:child_process';
import { buildCodexBrowserUrl, detectCodexEnv } from './submit_bridge.mjs';

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function spawnOsUrl(url) {
  let child;
  if (process.platform === 'darwin') {
    child = spawn('open', [url], { detached: true, stdio: 'ignore' });
  } else if (process.platform === 'win32') {
    child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  }
  child.on('error', () => {});
  child.unref();
  return true;
}

/**
 * Safely open a validated codex:// deep link (threads or browser only).
 * Uses argv-based spawn (no shell), and respects VIDEO_ANNOTATOR_NO_OPEN=1.
 */
export function openCodexDeepLink(rawDeepLink) {
  if (process.env.VIDEO_ANNOTATOR_NO_OPEN === '1') return false;
  const raw = String(rawDeepLink || '');
  if (!raw || /[\r\n\0]/.test(raw)) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'codex:') return false;
  if (parsed.host !== 'threads' && parsed.host !== 'browser') return false;
  try {
    return spawnOsUrl(parsed.href);
  } catch {
    return false;
  }
}

/**
 * Check macOS Accessibility trust without triggering a modal prompt, then post a delayed
 * Return keypress to submit the prefilled Codex Desktop composer.
 * Never blocks indefinitely and gracefully reports permissionNeeded when untrusted.
 */
export function checkMacAccessibilityTrusted() {
  if (process.platform !== 'darwin') return true;
  if (process.env.VIDEO_ANNOTATOR_NO_OPEN === '1') return false;
  const check = spawnSync(
    'osascript',
    ['-l', 'JavaScript', '-e', 'ObjC.import("ApplicationServices"); $.AXIsProcessTrusted();'],
    { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  return check.status === 0 && String(check.stdout || '').trim() === 'true';
}

export function requestMacAccessibilityPermission() {
  if (process.platform !== 'darwin') return { trusted: true, opened: false };
  if (process.env.VIDEO_ANNOTATOR_NO_OPEN === '1') return { trusted: false, opened: false, skipped: true };
  if (checkMacAccessibilityTrusted()) return { trusted: true, opened: false };
  // Prompt macOS TCC to register the responsible app (Codex.app / terminal) in the Accessibility list
  // and open Privacy & Security -> Accessibility directly.
  try {
    const promptJxa = [
      'ObjC.import("ApplicationServices");',
      'ObjC.import("Foundation");',
      'const opts = $.NSDictionary.dictionaryWithObjectForKey($(true), $("AXTrustedCheckOptionPrompt"));',
      '$.AXIsProcessTrustedWithOptions(opts);',
    ].join(' ');
    const p1 = spawn('osascript', ['-l', 'JavaScript', '-e', promptJxa], { detached: true, stdio: 'ignore' });
    p1.on('error', () => {});
    p1.unref();
  } catch {}
  try {
    const p2 = spawn(
      'open',
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'],
      { detached: true, stdio: 'ignore' }
    );
    p2.on('error', () => {});
    p2.unref();
  } catch {}
  return { trusted: false, opened: true };
}

export function triggerCodexComposerReturn({ delayMs = 360 } = {}) {
  if (process.env.VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION === '1') {
    return { sent: false, permissionNeeded: false, skipped: true, reason: 'os_automation_disabled' };
  }
  if (process.env.VIDEO_ANNOTATOR_NO_OPEN === '1') {
    return { sent: false, permissionNeeded: false, skipped: true, reason: 'no_open' };
  }
  const safeDelaySec = Math.max(0.1, Math.min(2.0, (Number(delayMs) || 360) / 1000)).toFixed(3);
  if (process.platform === 'darwin') {
    const trusted = checkMacAccessibilityTrusted();
    if (!trusted) {
      return { sent: false, permissionNeeded: true };
    }
    // Note: /Applications/Codex.app reports bundleIdentifier "com.openai.codex" and localizedName "ChatGPT".
    const jxa = [
      'ObjC.import("AppKit");',
      'ObjC.import("CoreGraphics");',
      'ObjC.import("Foundation");',
      `$.NSThread.sleepForTimeInterval(${safeDelaySec});`,
      'const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;',
      'const bid = app && app.bundleIdentifier ? String(ObjC.unwrap(app.bundleIdentifier)) : "";',
      'const name = app && app.localizedName ? String(ObjC.unwrap(app.localizedName)) : "";',
      'if (bid === "com.openai.codex" || /codex/i.test(bid) || /codex/i.test(name)) {',
      '  const down = $.CGEventCreateKeyboardEvent(null, 36, true);',
      '  const up = $.CGEventCreateKeyboardEvent(null, 36, false);',
      '  $.CGEventPost($.kCGHIDEventTap, down);',
      '  $.CGEventPost($.kCGHIDEventTap, up);',
      '}',
    ].join(' ');
    try {
      const child = spawn('osascript', ['-l', 'JavaScript', '-e', jxa], {
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', () => {});
      child.unref();
      return { sent: true, permissionNeeded: false };
    } catch {
      return { sent: false, permissionNeeded: false };
    }
  }
  if (process.platform === 'win32') {
    const safeDelayMs = Math.max(100, Math.min(2000, Math.round(Number(delayMs) || 360)));
    const ps = [
      `Start-Sleep -Milliseconds ${safeDelayMs};`,
      'Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public class VaFg { [DllImport(\\"user32.dll\\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\\"user32.dll\\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); }";',
      '$h = [VaFg]::GetForegroundWindow(); [uint32]$fgPid = 0; [void][VaFg]::GetWindowThreadProcessId($h, [ref]$fgPid);',
      '$proc = Get-Process -Id $fgPid -ErrorAction SilentlyContinue;',
      'if ($proc -and ($proc.ProcessName -match "(?i)codex" -or $proc.MainWindowTitle -match "(?i)codex")) {',
      '  Add-Type -AssemblyName System.Windows.Forms;',
      '  [System.Windows.Forms.SendKeys]::SendWait("{ENTER}");',
      '}',
    ].join(' ');
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', () => {});
      child.unref();
      return { sent: true, permissionNeeded: false };
    } catch {
      return { sent: false, permissionNeeded: false };
    }
  }
  return { sent: false, permissionNeeded: false };
}

const CLAUDE_DESKTOP_BUNDLE_ID = 'com.anthropic.claudefordesktop';
const CURSOR_DESKTOP_BUNDLE_ID = 'com.todesktop.230313mzl4w4u92';
const TERMINAL_MAC_BUNDLE_IDS = new Set([
  'com.apple.Terminal',
  'com.googlecode.iterm2',
  'com.mitchellh.ghostty',
  'dev.warp.Warp-Stable',
  'com.github.wez.wezterm',
  'org.alacritty',
  'net.kovidgoyal.kitty',
  'co.zeit.hyper',
]);
const TERMINAL_PROGRAM_BUNDLE_IDS = {
  apple_terminal: 'com.apple.Terminal',
  'iterm.app': 'com.googlecode.iterm2',
  iterm2: 'com.googlecode.iterm2',
  vscode: 'com.microsoft.VSCode',
  'vscode-insiders': 'com.microsoft.VSCodeInsiders',
  cursor: 'com.todesktop.230313mzl4w4u92',
  warpterminal: 'dev.warp.Warp-Stable',
  warp: 'dev.warp.Warp-Stable',
  ghostty: 'com.mitchellh.ghostty',
  wezterm: 'com.github.wez.wezterm',
  alacritty: 'org.alacritty',
  kitty: 'net.kovidgoyal.kitty',
  hyper: 'co.zeit.hyper',
  zed: 'dev.zed.Zed',
  windsurf: 'com.exafunction.windsurf',
  antigravity: 'com.google.antigravity',
};

export function resolveClaudeMacBundleIds({ isDesktop = true, terminalApp = '' } = {}) {
  const rawTerm = String(terminalApp || '').trim();
  const key = rawTerm.toLowerCase();
  const directBid = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+){2,}$/.test(rawTerm) ? rawTerm : '';
  const termBid = TERMINAL_PROGRAM_BUNDLE_IDS[key] || directBid;
  const list = [];
  const pushUnique = (bid) => {
    if (bid && !list.includes(bid)) list.push(bid);
  };
  if (isDesktop) {
    pushUnique(CLAUDE_DESKTOP_BUNDLE_ID);
    pushUnique(termBid);
  } else {
    pushUnique(termBid);
    pushUnique(CLAUDE_DESKTOP_BUNDLE_ID);
    if (!termBid) {
      pushUnique('com.googlecode.iterm2');
      pushUnique('com.apple.Terminal');
      pushUnique('com.mitchellh.ghostty');
      pushUnique('dev.warp.Warp-Stable');
      pushUnique('com.microsoft.VSCode');
      pushUnique('com.todesktop.230313mzl4w4u92');
    }
  }
  return list;
}

function writeSystemClipboard(text) {
  const clean = String(text || '');
  if (!clean) return false;
  if (process.platform === 'darwin') {
    const r = spawnSync('pbcopy', [], { input: clean, encoding: 'utf8', timeout: 1500, stdio: ['pipe', 'ignore', 'ignore'] });
    return r.status === 0;
  }
  if (process.platform === 'win32') {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$input | Set-Clipboard'], {
      input: clean,
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    return r.status === 0;
  }
  for (const [cmd, args] of [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ]) {
    const r = spawnSync(cmd, args, { input: clean, encoding: 'utf8', timeout: 1500, stdio: ['pipe', 'ignore', 'ignore'] });
    if (r.status === 0) return true;
  }
  return false;
}

const MAC_FIND_RUNNING_JXA = [
  'ObjC.import("AppKit");',
  'ObjC.import("Foundation");',
  'const raw = String(ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey($("VA_TARGET_BUNDLES")) || $("")));',
  'let matched = "";',
  'for (const bid of raw.split(",").map((s) => s.trim()).filter(Boolean)) {',
  '  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier($(bid));',
  '  if (apps && apps.count > 0 && !apps.objectAtIndex(0).terminated) { matched = bid; break; }',
  '}',
  'matched;',
].join(' ');

function buildMacDeliverJxa(safeDelaySec) {
  return [
    'ObjC.import("AppKit");',
    'ObjC.import("ApplicationServices");',
    'ObjC.import("CoreGraphics");',
    'ObjC.import("Foundation");',
    'const env = $.NSProcessInfo.processInfo.environment;',
    'const targetBid = String(ObjC.unwrap(env.objectForKey($("VA_TARGET_BID")) || $("")));',
    'const autoSend = String(ObjC.unwrap(env.objectForKey($("VA_AUTO_SEND")) || $("0"))) === "1";',
    'const isTerminal = String(ObjC.unwrap(env.objectForKey($("VA_IS_TERMINAL")) || $("0"))) === "1";',
    'const getFrontApp = () => $.NSWorkspace.sharedWorkspace.frontmostApplication;',
    'const isFront = () => { const a = getFrontApp(); return a && a.bundleIdentifier ? String(ObjC.unwrap(a.bundleIdentifier)) === targetBid : false; };',
    'const postKey = (code, flags) => {',
    '  const d = $.CGEventCreateKeyboardEvent(null, code, true);',
    '  const u = $.CGEventCreateKeyboardEvent(null, code, false);',
    '  $.CGEventSetFlags(d, flags); $.CGEventSetFlags(u, flags);',
    '  $.CGEventPost($.kCGHIDEventTap, d); $.CGEventPost($.kCGHIDEventTap, u);',
    '};',
    'if (!isFront()) {',
    '  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier($(targetBid));',
    '  if (apps && apps.count > 0) apps.objectAtIndex(0).activateWithOptions($.NSApplicationActivateAllWindows | $.NSApplicationActivateIgnoringOtherApps);',
    '}',
    'let frontOk = false;',
    'for (let i = 0; i < 20; i++) { if (isFront()) { frontOk = true; break; } $.NSThread.sleepForTimeInterval(0.06); }',
    'if (!frontOk) {',
    '  JSON.stringify({ ok: false, activated: false, focused_input: false, pasted: false, auto_sent: false, reason: "activation_failed" });',
    '} else {',
    `  $.NSThread.sleepForTimeInterval(${safeDelaySec});`,
    '  const getAttr = (el, attr) => { const ref = Ref(); if ($.AXUIElementCopyAttributeValue(el, $(attr), ref) !== 0 || !ref[0]) return null; try { return ObjC.castRefToObject(ref[0]); } catch { return ref[0]; } };',
    '  const getStr = (el, attr) => { const v = getAttr(el, attr); return v ? String(ObjC.unwrap(v) || "") : ""; };',
    '  const parseRect = (el) => {',
    '    const p = getAttr(el, "AXPosition"), s = getAttr(el, "AXSize");',
    '    if (!p || !s) return null;',
    '    const pm = String(ObjC.unwrap(p.description) || "").match(/x:(-?[\\d.]+)\\s+y:(-?[\\d.]+)/);',
    '    const sm = String(ObjC.unwrap(s.description) || "").match(/w:(-?[\\d.]+)\\s+h:(-?[\\d.]+)/);',
    '    return pm && sm ? { x: Number(pm[1]), y: Number(pm[2]), w: Number(sm[1]), h: Number(sm[2]) } : null;',
    '  };',
    '  const isNonChatInput = (el, rect) => {',
    '    if (getStr(el, "AXSubrole") === "AXSearchField") return true;',
    '    const meta = (getStr(el, "AXDescription") + " " + getStr(el, "AXPlaceholderValue") + " " + getStr(el, "AXTitle")).toLowerCase();',
    '    return /\\b(search|find|filter|replace|go to|editor content|code editor|monaco|terminal|output|debug console|accessibility options)\\b|搜索|查找/.test(meta) || Boolean(rect && rect.h > 320);',
    '  };',
    '  const findEditableAncestor = (el) => {',
    '    for (let cur = el, d = 0; cur && d < 5; d++, cur = getAttr(cur, "AXParent")) {',
    '      const role = getStr(cur, "AXRole");',
    '      if (role === "AXTextArea" || role === "AXTextField" || role === "AXComboBox") return isNonChatInput(cur, parseRect(cur)) ? null : cur;',
    '    }',
    '    return null;',
    '  };',
    '  let focusedInput = isTerminal, composerEl = null, beforeValLen = null;',
    '  if (!isTerminal) {',
    '    const frontApp = getFrontApp(), pid = frontApp ? frontApp.processIdentifier : 0;',
    '    if (pid > 0) {',
    '      const appEl = $.AXUIElementCreateApplication(pid);',
    '      $.AXUIElementSetAttributeValue(appEl, $("AXManualAccessibility"), $(true));',
    '      $.NSThread.sleepForTimeInterval(0.08);',
    '      const existing = findEditableAncestor(getAttr(appEl, "AXFocusedUIElement"));',
    '      if (existing) { composerEl = existing; focusedInput = true; } else {',
    '        let win = getAttr(appEl, "AXFocusedWindow");',
    '        if (!win) { const wins = getAttr(appEl, "AXWindows"); if (wins && wins.count > 0) win = wins.objectAtIndex(0); }',
    '        const winRect = win ? parseRect(win) : null, q = win ? [win] : [];',
    '        let best = null, bestScore = -1e9, visited = 0;',
    '        while (q.length && visited < 3500) {',
    '          const cur = q.shift(); visited++;',
    '          const role = getStr(cur, "AXRole");',
    '          if (role === "AXTextArea" || role === "AXTextField") {',
    '            const r = parseRect(cur);',
    '            if (r && r.w >= 120 && r.h >= 18 && !isNonChatInput(cur, r)) {',
    '              const inside = !winRect || (r.x >= winRect.x - 10 && r.y >= winRect.y - 10 && r.x + r.w <= winRect.x + winRect.w + 10 && r.y + r.h <= winRect.y + winRect.h + 10);',
    '              if (inside) {',
    '                const meta = (getStr(cur, "AXDescription") + " " + getStr(cur, "AXPlaceholderValue") + " " + getStr(cur, "AXTitle")).toLowerCase();',
    '                let score = (role === "AXTextArea" ? 1000 : 0) + (r.y + r.h) + Math.min(r.w, 800) * 0.25;',
    '                if (/message|reply|prompt|ask|chat|claude|agent|composer|follow.?up|输入|发送|回复/.test(meta)) score += 600;',
    '                if (score > bestScore) { bestScore = score; best = { el: cur, rect: r }; }',
    '              }',
    '            }',
    '          }',
    '          const kids = getAttr(cur, "AXChildren");',
    '          if (kids && kids.count) for (let k = 0; k < kids.count; k++) q.push(kids.objectAtIndex(k));',
    '        }',
    '        if (best) {',
    '          $.AXUIElementSetAttributeValue(best.el, $("AXFocused"), $(true));',
    '          $.NSThread.sleepForTimeInterval(0.06);',
    '          const afterAx = findEditableAncestor(getAttr(appEl, "AXFocusedUIElement"));',
    '          if (afterAx) { composerEl = afterAx; focusedInput = true; } else if (best.rect) {',
    '            const pt = { x: best.rect.x + Math.min(48, best.rect.w * 0.25), y: best.rect.y + best.rect.h * 0.5 };',
    '            $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, pt, $.kCGMouseButtonLeft));',
    '            $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, pt, $.kCGMouseButtonLeft));',
    '            $.NSThread.sleepForTimeInterval(0.10);',
    '            composerEl = findEditableAncestor(getAttr(appEl, "AXFocusedUIElement")) || best.el;',
    '            focusedInput = true;',
    '          }',
    '        }',
    '      }',
    '      if (composerEl) { const v = getAttr(composerEl, "AXValue"); if (v !== null) beforeValLen = String(ObjC.unwrap(v) || "").length; }',
    '    }',
    '  }',
    '  if (!focusedInput || !isFront()) {',
    '    JSON.stringify({ ok: false, activated: isFront(), focused_input: false, pasted: false, auto_sent: false, reason: "composer_not_focused" });',
    '  } else {',
    '    postKey(9, $.kCGEventFlagMaskCommand);',
    '    $.NSThread.sleepForTimeInterval(0.20);',
    '    let pasteLikelyEmpty = false;',
    '    if (!isTerminal && composerEl && beforeValLen !== null) {',
    '      const vAfter = getAttr(composerEl, "AXValue");',
    '      if (vAfter !== null) { const n = String(ObjC.unwrap(vAfter) || "").length; if (n === beforeValLen && n === 0) pasteLikelyEmpty = true; }',
    '    }',
    '    if (pasteLikelyEmpty) {',
    '      JSON.stringify({ ok: false, activated: true, focused_input: true, pasted: false, auto_sent: false, reason: "paste_no_effect" });',
    '    } else {',
    '      let didAutoSend = false;',
    '      if (autoSend && isFront()) { postKey(36, 0); didAutoSend = true; }',
    '      JSON.stringify({ ok: true, activated: true, focused_input: true, pasted: true, auto_sent: didAutoSend, reason: "" });',
    '    }',
    '  }',
    '}',
  ].join(' ');
}

function deliverPromptToAppComposer(
  promptText,
  { sendMode = 'prefill', macBundleIds = [], winProcessRegex = '', delayMs = 280, isTerminal = null } = {}
) {
  const cleanPrompt = String(promptText || '').replace(/\r\n?/g, '\n').replace(/\0/g, '').trim();
  const candidates = Array.isArray(macBundleIds) ? macBundleIds.filter(Boolean) : [];
  const targetHint = candidates[0] || '';
  if (!cleanPrompt || !candidates.length) {
    return { delivered: false, autoSent: false, permissionNeeded: false, targetHint };
  }
  if (process.env.VIDEO_ANNOTATOR_NO_OPEN === '1' || process.env.VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION === '1') {
    return { delivered: false, autoSent: false, permissionNeeded: false, skipped: true, targetHint };
  }

  const copied = writeSystemClipboard(cleanPrompt);
  const wantAutoSend = sendMode === 'auto_send';
  const safeDelaySec = Math.max(0.12, Math.min(2.0, (Number(delayMs) || 280) / 1000)).toFixed(3);

  if (process.platform === 'darwin') {
    if (!copied) {
      return { delivered: false, autoSent: false, permissionNeeded: false, targetHint };
    }
    const findRes = spawnSync('osascript', ['-l', 'JavaScript', '-e', MAC_FIND_RUNNING_JXA], {
      encoding: 'utf8',
      timeout: 1800,
      env: { ...process.env, VA_TARGET_BUNDLES: candidates.join(',') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const matchedBid = findRes.status === 0 ? String(findRes.stdout || '').trim() : '';
    if (!matchedBid) {
      return { delivered: false, autoSent: false, permissionNeeded: false, reason: 'target_not_running', targetHint };
    }

    spawnSync('open', ['-b', matchedBid], { timeout: 1800, stdio: 'ignore' });

    if (!checkMacAccessibilityTrusted()) {
      return {
        delivered: false,
        autoSent: false,
        permissionNeeded: true,
        activated: true,
        reason: 'accessibility_permission_needed',
        targetBundleId: matchedBid,
        targetHint,
      };
    }

    const targetIsTerminal =
      TERMINAL_MAC_BUNDLE_IDS.has(matchedBid) ||
      (isTerminal === true && matchedBid !== CLAUDE_DESKTOP_BUNDLE_ID);
    try {
      const delRes = spawnSync('osascript', ['-l', 'JavaScript', '-e', buildMacDeliverJxa(safeDelaySec)], {
        encoding: 'utf8',
        timeout: 4500,
        env: {
          ...process.env,
          VA_TARGET_BID: matchedBid,
          VA_AUTO_SEND: wantAutoSend ? '1' : '0',
          VA_IS_TERMINAL: targetIsTerminal ? '1' : '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let parsed = null;
      if (delRes.status === 0) {
        try {
          parsed = JSON.parse(String(delRes.stdout || '').trim());
        } catch {}
      }
      if (parsed && parsed.ok) {
        return {
          delivered: true,
          autoSent: Boolean(parsed.auto_sent),
          permissionNeeded: false,
          activated: true,
          targetBundleId: matchedBid,
          targetHint,
        };
      }
      return {
        delivered: false,
        autoSent: false,
        permissionNeeded: false,
        activated: Boolean(parsed?.activated),
        reason: String(parsed?.reason || 'delivery_failed'),
        targetBundleId: matchedBid,
        targetHint,
      };
    } catch {
      return {
        delivered: false,
        autoSent: false,
        permissionNeeded: false,
        activated: false,
        reason: 'delivery_exception',
        targetBundleId: matchedBid,
        targetHint,
      };
    }
  }

  if (process.platform === 'win32') {
    if (!copied || !winProcessRegex) {
      return { delivered: false, autoSent: false, permissionNeeded: false, targetHint };
    }
    const safeDelayMs = Math.max(120, Math.min(2000, Math.round(Number(delayMs) || 280)));
    const ps = [
      'Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public class VaWin { [DllImport(\\"user32.dll\\")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport(\\"user32.dll\\")] public static extern bool ShowWindow(IntPtr h, int n); [DllImport(\\"user32.dll\\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\\"user32.dll\\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); }";',
      `$target = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.ProcessName -match "${winProcessRegex}" } | Select-Object -First 1;`,
      'if (-not $target) { exit 2 }',
      '[void][VaWin]::ShowWindow($target.MainWindowHandle, 9);',
      '[void][VaWin]::SetForegroundWindow($target.MainWindowHandle);',
      `Start-Sleep -Milliseconds ${safeDelayMs};`,
      '$h = [VaWin]::GetForegroundWindow(); [uint32]$fgPid = 0; [void][VaWin]::GetWindowThreadProcessId($h, [ref]$fgPid);',
      'if ($fgPid -ne $target.Id) { exit 3 }',
      'Add-Type -AssemblyName System.Windows.Forms;',
      '[System.Windows.Forms.SendKeys]::SendWait("^v");',
      ...(wantAutoSend
        ? [
            'Start-Sleep -Milliseconds 180;',
            '$h2 = [VaWin]::GetForegroundWindow(); [uint32]$fgPid2 = 0; [void][VaWin]::GetWindowThreadProcessId($h2, [ref]$fgPid2);',
            'if ($fgPid2 -eq $target.Id) { [System.Windows.Forms.SendKeys]::SendWait("{ENTER}"); Write-Output "auto_sent" } else { Write-Output "pasted" }',
          ]
        : ['Write-Output "pasted"']),
    ].join(' ');
    try {
      const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], {
        encoding: 'utf8',
        timeout: 3500,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      if (res.status === 0) {
        const modeOut = String(res.stdout || '').trim();
        return {
          delivered: true,
          autoSent: wantAutoSend && modeOut === 'auto_sent',
          permissionNeeded: false,
          activated: true,
          targetHint,
        };
      }
      const reason =
        res.status === 2
          ? 'target_not_running'
          : res.status === 3
            ? 'activation_failed'
            : res.error?.code === 'ETIMEDOUT'
              ? 'delivery_timeout'
              : 'delivery_failed';
      return { delivered: false, autoSent: false, permissionNeeded: false, activated: false, reason, targetHint };
    } catch {
      return {
        delivered: false,
        autoSent: false,
        permissionNeeded: false,
        activated: false,
        reason: 'delivery_exception',
        targetHint,
      };
    }
  }

  return { delivered: false, autoSent: false, permissionNeeded: false, targetHint };
}

/**
 * Deliver a prompt directly into the active Claude Desktop (`com.anthropic.claudefordesktop`)
 * or Claude Code terminal composer.
 */
export function deliverPromptToClaudeComposer(
  promptText,
  { sendMode = 'prefill', isDesktop = true, terminalApp = '', delayMs = 280 } = {}
) {
  return deliverPromptToAppComposer(promptText, {
    sendMode,
    macBundleIds: resolveClaudeMacBundleIds({ isDesktop, terminalApp }),
    winProcessRegex: isDesktop
      ? '(?i)^claude'
      : '(?i)^(claude|WindowsTerminal|Code|Cursor|wezterm-gui|alacritty|pwsh|powershell|cmd)',
    delayMs,
    isTerminal: !isDesktop,
  });
}

/**
 * Deliver a prompt directly into the active Cursor IDE (`com.todesktop.230313mzl4w4u92`) composer.
 */
export function deliverPromptToCursorComposer(promptText, { sendMode = 'prefill', delayMs = 280 } = {}) {
  return deliverPromptToAppComposer(promptText, {
    sendMode,
    macBundleIds: [CURSOR_DESKTOP_BUNDLE_ID],
    winProcessRegex: '(?i)^cursor$',
    delayMs,
  });
}

/**
 * Deliver a prompt directly into the active VS Code or Windsurf IDE composer.
 */
export function deliverPromptToIdeComposer(
  promptText,
  { host = 'VS Code', sendMode = 'prefill', delayMs = 280 } = {}
) {
  const isWindsurf = host === 'Windsurf';
  return deliverPromptToAppComposer(promptText, {
    sendMode,
    macBundleIds: isWindsurf
      ? ['com.exafunction.windsurf']
      : ['com.microsoft.VSCode', 'com.microsoft.VSCodeInsiders'],
    winProcessRegex: isWindsurf ? '(?i)^windsurf$' : '(?i)^code$',
    delayMs,
  });
}

/**
 * Safely open a local loopback workbench URL.
 * When launched from Codex Desktop (or when preferCodexBrowser/codexThreadId is set),
 * opens directly inside Codex Desktop's built-in In-App Browser via codex:// deep link
 * instead of popping an external browser window.
 */
export function openSystemBrowser(rawUrl, { codexThreadId = '', preferCodexBrowser = null } = {}) {
  if (process.env.VIDEO_ANNOTATOR_NO_OPEN === '1') return false;
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' || !ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return false;
  }
  const safeUrl = parsed.href;
  if (/[\r\n\0&|<>^%!"'`$;()]/.test(safeUrl)) {
    return false;
  }
  const envCodex = detectCodexEnv();
  const effectiveThreadId = codexThreadId || envCodex.threadId || '';
  const useCodexIab =
    preferCodexBrowser === true ||
    (preferCodexBrowser !== false && (envCodex.isCodexDesktop || Boolean(effectiveThreadId)));
  if (useCodexIab) {
    const deepLink = buildCodexBrowserUrl(safeUrl, { threadId: effectiveThreadId });
    if (deepLink && openCodexDeepLink(deepLink)) {
      return true;
    }
  }
  try {
    return spawnOsUrl(safeUrl);
  } catch {
    return false;
  }
}
