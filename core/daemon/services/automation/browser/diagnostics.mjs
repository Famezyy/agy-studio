/**
 * Scoped bounded ring buffers for redacted browser console & network metadata.
 * Explicitly strips query secrets, credentials, headers, cookies, request bodies,
 * and response bodies, and discloses `enabledAt` for every read.
 */
const SENSITIVE_QUERY_KEY_RE = /^(?:token|access_token|refresh_token|id_token|api_key|apikey|key|secret|password|passwd|pwd|auth|authorization|session|sid|sig|signature|jwt|cookie|csrf|xsrf|code|client_secret|bearer)$/i;
const SENSITIVE_TEXT_RE = /(?:bearer\s+[A-Za-z0-9._~+/-]+=*|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|(?:api[_-]?key|token|secret|password|cookie)\s*[:=]\s*[^\s;,&"']+)/gi;

export function sanitizeDiagnosticUrl(rawUrl) {
  const input = String(rawUrl || '').trim();
  if (!input) return '';
  try {
    const parsed = new URL(input);
    // Strip embedded URL credentials.
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';

    const cleanParams = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_KEY_RE.test(k) || /^eyJ[A-Za-z0-9_-]{8,}\./.test(v)) {
        cleanParams.append(k, '[REDACTED]');
      } else {
        cleanParams.append(k, v.length > 64 ? `${v.slice(0, 64)}...` : v);
      }
    }
    const qs = cleanParams.toString();
    const normalized = `${parsed.origin}${parsed.pathname}${qs ? `?${qs}` : ''}`;
    return normalized.length > 512 ? `${normalized.slice(0, 509)}...` : normalized;
  } catch {
    return input.replace(SENSITIVE_TEXT_RE, '[REDACTED]').slice(0, 512);
  }
}

export function sanitizeNetworkEvent(raw = {}, now = () => Date.now()) {
  const timingRaw = raw.timing && typeof raw.timing === 'object' ? raw.timing : {};
  const startMs = Number.isFinite(Number(timingRaw.startMs)) ? Number(timingRaw.startMs) : Number(raw.ts || now());
  const durationMs = Number.isFinite(Number(timingRaw.durationMs))
    ? Math.max(0, Number(timingRaw.durationMs))
    : (Number.isFinite(Number(raw.durationMs)) ? Math.max(0, Number(raw.durationMs)) : 0);

  // Explicitly construct allowlisted metadata fields ONLY:
  // excludes headers, requestHeaders, responseHeaders, cookies, requestBody, postData, responseBody.
  return {
    ts: Number.isFinite(Number(raw.ts)) ? Number(raw.ts) : now(),
    requestId: String(raw.requestId || ''),
    method: String(raw.method || 'GET').toUpperCase().slice(0, 16),
    url: sanitizeDiagnosticUrl(raw.url),
    status: Number.isInteger(Number(raw.status)) ? Number(raw.status) : null,
    resourceType: String(raw.resourceType || 'Other').slice(0, 32),
    timing: { startMs, durationMs },
  };
}

export function sanitizeConsoleEvent(raw = {}, now = () => Date.now()) {
  const rawText = String(raw.text ?? raw.message ?? '').replace(SENSITIVE_TEXT_RE, '[REDACTED]');
  return {
    ts: Number.isFinite(Number(raw.ts)) ? Number(raw.ts) : now(),
    level: String(raw.level || raw.type || 'log').toLowerCase().slice(0, 16),
    text: rawText.length > 512 ? `${rawText.slice(0, 509)}...` : rawText,
  };
}

function createRing(capacity) {
  return {
    enabled: false,
    enabledAt: null,
    capacity: Math.max(1, Number(capacity) || 100),
    droppedCount: 0,
    totalCaptured: 0,
    items: [],
  };
}

function pushRing(ring, item) {
  if (!ring.enabled) return false;
  ring.totalCaptured += 1;
  if (ring.items.length >= ring.capacity) {
    ring.items.shift();
    ring.droppedCount += 1;
  }
  ring.items.push(item);
  return true;
}

export function createDiagnosticsStore({
  maxConsole = 200,
  maxNetwork = 200,
  now = () => Date.now(),
} = {}) {
  const scopes = new Map();

  function getScope(scopeKey) {
    const key = String(scopeKey || 'default');
    if (!scopes.has(key)) {
      scopes.set(key, {
        console: createRing(maxConsole),
        network: createRing(maxNetwork),
      });
    }
    return scopes.get(key);
  }

  function enable(scopeKey, kind) {
    if (kind !== 'console' && kind !== 'network') {
      throw new Error(`Unsupported diagnostics kind: ${String(kind)}`);
    }
    const ring = getScope(scopeKey)[kind];
    if (!ring.enabled) {
      ring.enabled = true;
      ring.enabledAt = now();
    }
    return {
      enabled: true,
      enabledAt: ring.enabledAt,
      disclosure: `Capture enabled at ${new Date(ring.enabledAt).toISOString()}; events before enabledAt were not captured.`,
    };
  }

  function disable(scopeKey, kind) {
    if (kind !== 'console' && kind !== 'network') return { enabled: false };
    const ring = getScope(scopeKey)[kind];
    ring.enabled = false;
    return { enabled: false, enabledAt: ring.enabledAt };
  }

  function recordConsole(scopeKey, rawEvent) {
    const ring = getScope(scopeKey).console;
    return pushRing(ring, sanitizeConsoleEvent(rawEvent, now));
  }

  function recordNetwork(scopeKey, rawEvent) {
    const ring = getScope(scopeKey).network;
    return pushRing(ring, sanitizeNetworkEvent(rawEvent, now));
  }

  function read(scopeKey, kind, { limit = 50, since = 0 } = {}) {
    if (kind !== 'console' && kind !== 'network') {
      throw new Error(`Unsupported diagnostics kind: ${String(kind)}`);
    }
    const ring = getScope(scopeKey)[kind];
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    const filtered = since > 0 ? ring.items.filter((i) => i.ts >= since) : ring.items;
    const items = filtered.slice(-cap);
    return {
      enabled: ring.enabled,
      enabledAt: ring.enabledAt,
      droppedCount: ring.droppedCount,
      totalCaptured: ring.totalCaptured,
      disclosure: ring.enabledAt
        ? `Only events captured on or after enabledAt (${ring.enabledAt}) are included; earlier events were not captured.`
        : 'Diagnostics capture is not enabled for this scope.',
      items,
    };
  }

  function clearScope(scopeKey) {
    return scopes.delete(String(scopeKey || 'default'));
  }

  return {
    enable,
    disable,
    recordConsole,
    recordNetwork,
    read,
    clearScope,
  };
}
