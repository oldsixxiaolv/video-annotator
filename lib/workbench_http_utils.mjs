/**
 * Shared loopback, origin, CORS, and response helpers for Workbench HTTP servers.
 * Pure Node.js ESM, zero runtime dependencies.
 */

export const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export const SIDECAR_EXPOSE_HEADERS =
  'X-Total-Bytes, X-Mime-Type, X-Seg-Offset, X-Seg-Pts, X-Seg-End, X-Seg-Transcoded, X-Seg-Cache';

export function stripWorkbenchPrefix(pathname) {
  const clean = String(pathname || '/');
  if (clean === '/workbench' || clean === '/workbench/') return '/';
  if (clean.startsWith('/workbench/')) return clean.slice('/workbench'.length);
  return clean;
}

export function parseHostName(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const endIdx = raw.indexOf(']');
    return endIdx !== -1 ? raw.slice(0, endIdx + 1) : raw;
  }
  return raw.split(':')[0];
}

export function isLocalOrigin(originHeader, allowNullOrigin = false) {
  const orig = String(originHeader || '').trim().toLowerCase();
  if (!orig) return true;
  if (orig === 'null') return Boolean(allowNullOrigin);
  if (
    orig.startsWith('sidecar://') ||
    orig.startsWith('plugin://') ||
    orig.startsWith('vscode-webview://') ||
    orig.startsWith('file://') ||
    orig.startsWith('app://')
  ) {
    return true;
  }
  if (orig.startsWith('blob:')) {
    const inner = orig.slice(5);
    if (inner === 'null' || inner.startsWith('null/')) return Boolean(allowNullOrigin);
    return isLocalOrigin(inner, allowNullOrigin);
  }
  try {
    const parsed = new URL(orig);
    return ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function sendJson(res, status, payload) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

export function sendBytes(res, status, body, contentType = 'application/octet-stream', extraHeaders = {}) {
  if (res.headersSent || res.destroyed) return;
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': buf.length,
    ...extraHeaders,
  });
  res.end(buf);
}

export function ensureLoopbackHost(req, res) {
  const hostName = parseHostName(req.headers.host);
  if (!ALLOWED_LOOPBACK_HOSTS.has(hostName)) {
    sendJson(res, 400, { error: 'Invalid Host header' });
    return false;
  }
  return true;
}

export function resolveAllowedCorsOrigin(originHeader, allowNullOrigin = false) {
  const raw = String(originHeader || '').trim();
  if (!raw) return '*';
  if (!isLocalOrigin(raw, allowNullOrigin)) return null;
  return raw;
}

export function applyCorsHeaders(
  res,
  originHeader,
  {
    allowNullOrigin = true,
    methods = 'GET, POST, OPTIONS',
    headers = 'Content-Type, X-Sidecar-Token',
    exposeHeaders = SIDECAR_EXPOSE_HEADERS,
  } = {}
) {
  const allowedOrigin = resolveAllowedCorsOrigin(originHeader, allowNullOrigin);
  if (!allowedOrigin) return false;
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  if (allowedOrigin !== '*') {
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', headers);
  if (exposeHeaders) {
    res.setHeader('Access-Control-Expose-Headers', exposeHeaders);
  }
  return true;
}

export function handleCorsPreflight(req, res) {
  if (req.method !== 'OPTIONS') return false;
  res.writeHead(204);
  res.end();
  return true;
}
