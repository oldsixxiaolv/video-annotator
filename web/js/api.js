/**
 * Lightweight DOM builders and Sidecar / Standalone HTTP API client.
 */

export const $ = (id) => document.getElementById(id);

export function el(tag, cls = '', text = null, props = null) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== null && text !== undefined) n.textContent = text;
  if (props) {
    const { style, ...rest } = props;
    if (style) n.style.cssText = style;
    Object.assign(n, rest);
  }
  return n;
}

export const sidecarMode = Boolean(typeof window !== 'undefined' && window.sidecar && typeof window.sidecar.fetch === 'function');

const INITIAL_SIDECAR_TOKEN = (() => {
  if (typeof window === 'undefined') return '';
  const fromQuery = new URLSearchParams(window.location.search).get('token') || '';
  if (fromQuery) return fromQuery;
  const hash = String(window.location.hash || '').replace(/^#/, '');
  const fromHash = new URLSearchParams(hash).get('token') || '';
  if (fromHash && window.history?.replaceState) {
    try {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    } catch {}
  }
  return fromHash;
})();

export function getSidecarToken() {
  if (typeof window === 'undefined') return INITIAL_SIDECAR_TOKEN;
  return INITIAL_SIDECAR_TOKEN || new URLSearchParams(window.location.search).get('token') || '';
}

export function createRequestSignal(callerSignal, timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) return { signal: callerSignal, cleanup: () => {} };
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(new Error('timeout')), timeoutMs);
  if (!callerSignal) {
    return { signal: timeoutCtrl.signal, cleanup: () => clearTimeout(timer) };
  }
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return {
      signal: AbortSignal.any([callerSignal, timeoutCtrl.signal]),
      cleanup: () => clearTimeout(timer),
    };
  }
  const onCallerAbort = () => timeoutCtrl.abort(callerSignal.reason);
  if (callerSignal.aborted) onCallerAbort();
  else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  return {
    signal: timeoutCtrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal.removeEventListener('abort', onCallerAbort);
    },
  };
}

export function apiFetch(url, options = {}) {
  const { timeoutMs = 8000, ...rest } = options;
  const headers = new Headers(rest.headers || {});
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const tok = getSidecarToken();
  if (tok && !headers.has('X-Sidecar-Token')) headers.set('X-Sidecar-Token', tok);
  const invoke = (opts) => (sidecarMode ? window.sidecar.fetch(url, opts) : fetch(url, { credentials: 'same-origin', ...opts }));
  const { signal, cleanup } = createRequestSignal(rest.signal, timeoutMs);
  return invoke({ ...rest, headers, ...(signal ? { signal } : {}) }).finally(cleanup);
}

export async function apiFetchBuffer(url, options = {}) {
  const { timeoutMs = 15000, ...rest } = options;
  const headers = new Headers(rest.headers || {});
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const tok = getSidecarToken();
  if (tok && !headers.has('X-Sidecar-Token')) headers.set('X-Sidecar-Token', tok);
  const invoke = (opts) => (sidecarMode ? window.sidecar.fetch(url, opts) : fetch(url, { credentials: 'same-origin', ...opts }));
  const { signal, cleanup } = createRequestSignal(rest.signal, timeoutMs);
  try {
    const res = await invoke({ ...rest, headers, ...(signal ? { signal } : {}) });
    const ab = res.ok ? await res.arrayBuffer() : null;
    return { res, ab };
  } finally {
    cleanup();
  }
}
