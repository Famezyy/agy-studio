/**
 * GLM / OpenAI-Compatible Cross-Model Review Config & Connection Test Service (L2).
 * Persists credentials separately from `studio-prefs.json` in `STATE_DIR/glm-review-config.json`
 * (POSIX 0o600, never included in config exports, never returned as plaintext over RPC).
 */
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR, readJsonOrFallback, writeJsonAtomic } from '../env.mjs';

export const GLM_CONFIG_FILENAME = 'glm-review-config.json';
export const DEFAULT_GLM_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';
export const DEFAULT_GLM_MODEL = 'glm-4.7';

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function resolveGlmConfigPath(opts = {}) {
  const direct = opts.glmConfigFile || opts.configFile;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const stateDir = opts.stateDir || process.env.ANTI_CLAUDE_STATE_DIR || STATE_DIR;
  return path.join(stateDir, GLM_CONFIG_FILENAME);
}

export function normalizeGlmBaseUrl(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return DEFAULT_GLM_BASE_URL;
  if (s.length > 512 || /[\s\x00-\x1f\x7f]/.test(s)) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.username || u.password) return null;
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname.toLowerCase()))) {
    return null;
  }
  const cleanPath = u.pathname.replace(/\/chat\/completions\/?$/i, '').replace(/\/+$/, '');
  return `${u.origin}${cleanPath}`;
}

export function normalizeGlmModel(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return DEFAULT_GLM_MODEL;
  if (!MODEL_RE.test(s) || s.includes('..')) return null;
  return s;
}

export function normalizeGlmApiKey(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s) return '';
  if (s.length > 512 || /[\s\x00-\x1f\x7f]/.test(s)) return null;
  return s;
}

export function maskApiKey(key) {
  const s = typeof key === 'string' ? key.trim() : '';
  if (!s) return '';
  if (s.length <= 8) return `${s.slice(0, 2)}****`;
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

export function readRawGlmConfig(opts = {}) {
  const file = resolveGlmConfigPath(opts);
  const raw = readJsonOrFallback(file, null);
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const baseUrl = normalizeGlmBaseUrl(src.baseUrl) || DEFAULT_GLM_BASE_URL;
  const model = normalizeGlmModel(src.model) || DEFAULT_GLM_MODEL;
  const apiKey = typeof src.apiKey === 'string' && !/[\s\x00-\x1f\x7f]/.test(src.apiKey.trim()) ? src.apiKey.trim() : '';
  const updatedAt = Number.isFinite(Number(src.updatedAt)) && Number(src.updatedAt) > 0 ? Math.floor(Number(src.updatedAt)) : 0;
  return { baseUrl, model, apiKey, updatedAt };
}

function toPublicConfig(raw) {
  const masked = maskApiKey(raw.apiKey);
  return {
    baseUrl: raw.baseUrl || DEFAULT_GLM_BASE_URL,
    model: raw.model || DEFAULT_GLM_MODEL,
    hasApiKey: Boolean(raw.apiKey),
    apiKeyMasked: masked,
    apiKeyPreview: masked,
    updatedAt: raw.updatedAt || 0,
  };
}

export function getGlmReviewConfig(opts = {}) {
  const config = toPublicConfig(readRawGlmConfig(opts));
  return { ok: true, ...config, config };
}

export function saveGlmReviewConfig(payload = {}, opts = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const prev = readRawGlmConfig(opts);

  const baseUrl = src.baseUrl !== undefined ? normalizeGlmBaseUrl(src.baseUrl) : prev.baseUrl;
  if (!baseUrl) return { ok: false, error: 'invalid_base_url' };

  const model = src.model !== undefined ? normalizeGlmModel(src.model) : prev.model;
  if (!model) return { ok: false, error: 'invalid_model' };

  let apiKey = prev.apiKey;
  if (src.clearApiKey === true) {
    apiKey = '';
  } else if (typeof src.apiKey === 'string' && src.apiKey.trim()) {
    const cleaned = normalizeGlmApiKey(src.apiKey);
    if (cleaned === null) return { ok: false, error: 'invalid_api_key' };
    apiKey = cleaned;
  }

  const next = {
    schema: 1,
    baseUrl,
    model,
    apiKey,
    updatedAt: Date.now(),
  };
  const file = resolveGlmConfigPath(opts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, next);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600); } catch {}
  }
  const config = toPublicConfig(next);
  return { ok: true, ...config, config };
}

export async function testGlmReviewConfig(payload = {}, opts = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const prev = readRawGlmConfig(opts);
  const baseUrl = src.baseUrl !== undefined ? normalizeGlmBaseUrl(src.baseUrl) : prev.baseUrl;
  if (!baseUrl) return { ok: false, error: 'invalid_base_url' };

  const model = src.model !== undefined ? normalizeGlmModel(src.model) : prev.model;
  if (!model) return { ok: false, error: 'invalid_model' };

  let apiKey = prev.apiKey;
  if (typeof src.apiKey === 'string' && src.apiKey.trim()) {
    const cleaned = normalizeGlmApiKey(src.apiKey);
    if (cleaned === null) return { ok: false, error: 'invalid_api_key' };
    apiKey = cleaned;
  }
  if (!apiKey) return { ok: false, error: 'api_key_required' };

  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch_unavailable' };

  const endpoint = `${baseUrl}/chat/completions`;
  const startedAt = Date.now();
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'Reply with OK only.' }],
        max_tokens: 16,
        temperature: 0,
      }),
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(12000) : undefined,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (!res.ok) {
      let detail = '';
      try {
        const errJson = await res.json();
        detail = String(errJson?.error?.message || errJson?.message || '').trim().slice(0, 180);
      } catch {}
      return {
        ok: false,
        error: res.status === 401 || res.status === 403 ? 'auth_failed' : `http_${res.status}`,
        status: res.status,
        latencyMs,
        message: detail || `HTTP ${res.status}`,
      };
    }
    const data = await res.json().catch(() => null);
    const reply = String(data?.choices?.[0]?.message?.content || '').trim().slice(0, 64);
    return {
      ok: true,
      status: res.status,
      latencyMs,
      model: String(data?.model || model),
      baseUrl,
      reply,
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.name === 'TimeoutError' ? 'network_timeout' : 'network_error',
      message: String(err?.message || err).slice(0, 180),
    };
  }
}

export async function handleGlmReviewRpc(action, payload = {}, opts = {}) {
  switch (action) {
    case 'opus.glmConfig.get':
      return getGlmReviewConfig(opts);
    case 'opus.glmConfig.save':
      return saveGlmReviewConfig(payload, opts);
    case 'opus.glmConfig.test':
      return testGlmReviewConfig(payload, opts);
    default:
      return { ok: false, error: 'unknown_glm_review_action' };
  }
}
