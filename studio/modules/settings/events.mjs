/**
 * Delegated DOM Click & Change Event Wiring for AGY Studio Unified Settings Root.
 */
import { resolveActiveWorkspacePath } from '../../core/env.mjs';
import { isSameRepoAllowlistPath, normalizeRepoAllowlistPath } from '../../shared/prefs-schema.mjs';
import { desktopRpc } from '../../shared/rpc-client.mjs';
import { setAppearanceRangeVar } from '../appearance.mjs';
import { PREVIEW_SAMPLE_GROUPS, buildDefaultPreviewSelectionMap } from './constants.mjs';
import {
  handleRemoteSettingsClick,
  handleRemoteSettingsInput,
  loadRemoteControlStatusIfNeeded,
  stopRemotePairingTimer,
} from './remote-events.mjs';
import {
  handleUpdateSettingsClick,
  loadStudioVersionInfoIfNeeded,
  stopUpdateStatusPolling,
} from './update-events.mjs';

export {
  loadRemoteControlStatusIfNeeded,
  loadStudioVersionInfoIfNeeded,
  stopRemotePairingTimer,
  stopUpdateStatusPolling,
};

const MAX_AP_BYTES = 8 * 1024 * 1024;
const AP_MIME_RE = /^image\/(?:png|jpe?g|webp)$/i;
const AP_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const AP_DROP_SELECTOR = '.agy-ap-preview, .agy-ap-grid';
const RADIO_NAV_KEYS = new Set(['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End']);
const TAB_NAV_KEYS = new Set(['ArrowRight', 'ArrowLeft', 'Home', 'End']);
const AI_FIELDS = ['apiKey', 'model', 'baseUrl'];
const SINGLE_FOCUS_ATTRS = [
  'data-ms-wp',
  'data-ms-profile',
  'data-ms-fx-model',
  'data-ms-studio-tab',
  'data-ms-codex-mode',
  'data-ms-codex-model',
  'data-ms-codex-effort',
  'data-ms-remote-transport',
  'data-ms-remote-proxy-loc',
  'data-ms-remote-pair-role',
  'data-ms-remote-pair-ttl',
  'data-ms-gl-scope',
];
const CODEX_ERR = {
  api_key_required: ['请先输入 API Key（尚未保存密钥）', 'Enter an API Key first (no saved key found)'],
  invalid_base_url: ['Base URL 无效（需 https:// 或本机 http://localhost）', 'Invalid Base URL (requires https:// or http://localhost)'],
  invalid_api_key: ['API Key 格式无效（不可含换行或空格）', 'Invalid API Key format (no whitespace/control chars)'],
  invalid_model: ['模型名称格式无效', 'Invalid model name'],
  invalid_provider_id: ['Provider ID 格式无效', 'Invalid provider ID'],
  env_base_url_override: ['环境变量 OPENAI_BASE_URL 覆盖了官方通道，请先取消', 'OPENAI_BASE_URL overrides official transport; unset it first'],
  unsupported_inline_provider_toml: ['config.toml 内联 provider 块格式不受支持', 'Unsupported inline provider syntax in config.toml'],
};

const cssEsc = (v) => String(v).replace(/["\\]/g, '\\$&');
const qAi = (root, k) => root?.querySelector?.(`[data-ms-ai-input="${k}"]`) || null;
const isZhLangDoc = () => /^zh/i.test(String(document.documentElement?.getAttribute?.('data-ag-ux-lang') || ''));

function readFileDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('read_failed'));
    r.readAsDataURL(file);
  });
}

function buildRadioFocusSelector(el) {
  if (!el?.getAttribute) return '';
  for (const attr of SINGLE_FOCUS_ATTRS) {
    const v = el.getAttribute(attr);
    if (v) return `[${attr}="${cssEsc(v)}"]`;
  }
  const segKey = el.getAttribute('data-ms-seg-key');
  const segVal = el.getAttribute('data-ms-seg-val');
  if (segKey && segVal !== null) {
    const kind = el.getAttribute('data-ms-seg-kind');
    return `${kind ? `[data-ms-seg-kind="${cssEsc(kind)}"]` : ''}[data-ms-seg-key="${cssEsc(segKey)}"][data-ms-seg-val="${cssEsc(segVal)}"]`;
  }
  const dir = el.getAttribute('data-ms-wf-proj-dir');
  if (dir !== null) {
    for (const k of ['data-ms-wf-proj-mode', 'data-ms-wf-proj-remote-kill']) {
      const v = el.getAttribute(k);
      if (v !== null) return `[data-ms-wf-proj-dir="${cssEsc(dir)}"][${k}="${cssEsc(v)}"]`;
    }
  }
  return '';
}

function stepNavIndex(key, cur, len, allowVert) {
  if (key === 'ArrowRight' || (allowVert && key === 'ArrowDown')) return (cur + 1) % len;
  if (key === 'ArrowLeft' || (allowVert && key === 'ArrowUp')) return (cur - 1 + len) % len;
  if (key === 'Home') return 0;
  if (key === 'End') return len - 1;
  return cur;
}

function isEditableTarget(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.isContentEditable) return true;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') return !['range', 'button', 'checkbox', 'radio', 'file', 'submit', 'reset'].includes(String(el.type || 'text').toLowerCase());
  return Boolean(el.closest?.('[contenteditable="true"], [contenteditable=""], [role="textbox"]'));
}

function isAppearanceViewActive(root) {
  if (!root?.isConnected || !root.querySelector?.('[data-ap-preview]')) return false;
  const drawer = root.closest?.('#agy-maga-settings-drawer');
  if (drawer && drawer.getAttribute('data-open') !== '1') return false;
  const panel = root.closest?.('#ag-claude-ux-settings-panel');
  return !(panel && panel.hidden);
}

function extractTransferFile(transfer, { imageOnly = false } = {}) {
  if (!transfer) return null;
  const files = [];
  for (const f of transfer.files || []) if (f) files.push(f);
  if (!files.length) {
    for (const it of transfer.items || []) {
      const f = it?.kind === 'file' ? it.getAsFile?.() : null;
      if (f) files.push(f);
    }
  }
  if (!files.length) return null;
  const ok = files.find((f) => (f.type ? AP_MIME_RE.test(f.type) : AP_EXT_RE.test(f.name || '')));
  if (ok) return ok;
  return imageOnly ? files.find((f) => /^image\//i.test(f.type || '') || /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i.test(f.name || '')) || null : files[0];
}

export function loadAppearancePresetsIfNeeded(state, viewName, appearance, onLoaded) {
  if (!state || viewName !== 'appearance-studio' || state.appearanceLoading || !appearance?.loadAllPresets) return;
  const cached = appearance.getCacheState?.();
  if (cached?.loaded || cached?.loading) return;
  state.appearanceLoading = true;
  appearance.loadAllPresets().then(
    (next) => {
      state.appearanceLoading = false;
      if (next) { state.appearanceCache = next; onLoaded?.(); }
    },
    () => { state.appearanceLoading = false; }
  );
}

function loadOnce(state, flagKey, dataKey, callFn, onLoaded) {
  if (!state || state[dataKey] || state[flagKey] || !desktopRpc.isAvailable()) return;
  state[flagKey] = true;
  callFn().then(
    (res) => {
      state[flagKey] = false;
      if (res?.ok) { state[dataKey] = res; onLoaded?.(); }
    },
    () => { state[flagKey] = false; }
  );
}

export function loadAiSuggestionsConfigIfNeeded(state, viewName, onLoaded) {
  if (!state || (viewName !== 'workspace' && viewName !== 'workspace-ai-suggestions')) return;
  if (state.aiSuggestionsCfg || state.aiSuggestionsLoading || state._aiCfgPending > 0 || !desktopRpc.isAvailable()) return;
  state.aiSuggestionsLoading = true;
  const seq = (state._aiCfgSeq = (state._aiCfgSeq || 0) + 1);
  desktopRpc.project.suggestionsConfig.get().then(
    (res) => {
      state.aiSuggestionsLoading = false;
      if (res?.ok && seq === state._aiCfgSeq) { state.aiSuggestionsCfg = res; onLoaded?.(); }
    },
    () => { state.aiSuggestionsLoading = false; }
  );
}

export function loadGitWorkflowStatusIfNeeded(state, viewName, onLoaded) {
  if (viewName === 'workspace' || viewName === 'workspace-git-workflow') {
    loadOnce(state, 'gitWorkflowLoading', 'gitWorkflowStatus', () => desktopRpc.git.policy.get(), onLoaded);
  }
}

function callGuidelinesRpc(method, payload = {}, opts = {}) {
  const fn = desktopRpc?.studio?.guidelines?.[method];
  if (typeof fn === 'function') return fn(payload, opts);
  if (typeof desktopRpc?.call === 'function' && desktopRpc.isAvailable?.()) {
    return desktopRpc.call(`studio.guidelines.${method}`, payload, opts);
  }
  return Promise.resolve({ ok: false, error: 'rpc_unavailable' });
}

function resolveGuidelinesRepoRoot(state) {
  const override = typeof state?.guidelinesRepoOverride === 'string' ? state.guidelinesRepoOverride.trim() : '';
  return override || resolveActiveWorkspacePath() || '';
}

export function loadWorkingGuidelinesIfNeeded(state, viewName, onLoaded, { force = false } = {}) {
  if (!state || viewName !== 'working-guidelines') return;
  const scope = state.guidelinesScope === 'global' ? 'global' : 'project';
  const repoRoot = resolveGuidelinesRepoRoot(state);
  const loadKey = `${scope}|${repoRoot}`;
  if (!force && (state._guidelinesLoadedKey === loadKey || (state.guidelinesLoading && state._guidelinesLoadingKey === loadKey))) return;
  if (scope === 'project' && repoRoot && state.guidelinesData?.repoRoot && state.guidelinesData.repoRoot !== repoRoot) {
    state.guidelinesData = null;
    state.guidelinesUndo = null;
  }
  if (!desktopRpc.isAvailable?.()) return;
  state.guidelinesLoading = true;
  state._guidelinesLoadingKey = loadKey;
  const seq = (state._guidelinesSeq = (state._guidelinesSeq || 0) + 1);
  callGuidelinesRpc('get', { scope, repoRoot }, { timeoutMs: 8000 }).then(
    (res) => {
      if (seq !== state._guidelinesSeq) return;
      state.guidelinesLoading = false;
      state._guidelinesLoadingKey = '';
      state._guidelinesLoadedKey = loadKey;
      if (res?.ok) {
        state.guidelinesData = res;
        if (scope === 'project' && !repoRoot && res.scope === 'global') state.guidelinesScope = 'global';
        if (res.lastUndoable?.id) state.guidelinesUndo = res.lastUndoable;
      }
      onLoaded?.();
    },
    () => {
      if (seq !== state._guidelinesSeq) return;
      state.guidelinesLoading = false;
      state._guidelinesLoadingKey = '';
      state._guidelinesLoadedKey = loadKey;
      onLoaded?.();
    }
  );
}

async function copyTextSafe(text, doc) {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    if (doc?.createElement && doc.body) {
      const ta = doc.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      doc.body.appendChild(ta);
      ta.select();
      const ok = Boolean(doc.execCommand?.('copy'));
      ta.remove();
      return ok;
    }
  } catch {}
  return false;
}

function buildCodexFormDraft(ch) {
  if (!ch || typeof ch !== 'object') return null;
  const providerId = ch.providerId && ch.providerId !== 'openai' ? ch.providerId : ch.savedRelayProviderId || 'custom_relay';
  return { authMode: ch.authMode === 'api_key' ? 'api_key' : 'oauth', model: ch.model || 'gpt-6.2-sol', reasoningEffort: ch.reasoningEffort || 'high', providerId, baseUrl: ch.baseUrl || '', apiKey: '' };
}

function ensureCodexForm(state) {
  if (!state.codexForm) {
    state.codexForm = buildCodexFormDraft(state.codexStatus?.channel) || {
      authMode: state.codexStatus?.isThirdPartyRelay ? 'api_key' : 'oauth',
      model: 'gpt-6.2-sol', reasoningEffort: 'high', providerId: 'custom_relay',
      baseUrl: state.codexStatus?.transport?.baseUrl || '', apiKey: '',
    };
  }
  return state.codexForm;
}

function captureCodexFormInputs(root, state) {
  const form = ensureCodexForm(state);
  const baseEl = root.querySelector('[data-ms-codex-input="baseUrl"]');
  const keyEl = root.querySelector('[data-ms-codex-input="apiKey"]');
  if (baseEl) { form.baseUrl = baseEl.value.trim(); form.baseUrlCleared = !form.baseUrl; }
  if (keyEl) form.apiKey = keyEl.value;
  return form;
}

function restoreCodexApiKey(root, state) {
  const key = state?.codexForm?.apiKey;
  const el = key ? root?.querySelector?.('[data-ms-codex-input="apiKey"]') : null;
  if (el && el.value !== key) el.value = key;
}

export function clearSensitiveSettingsDrafts(state, root = null) {
  if (state) {
    state._aiFormGen = (state._aiFormGen || 0) + 1;
    state.aiSuggestionsDraft = null;
    state.aiSuggestionsDirty = null;
    state._aiPostSaveDirty = null;
    state.aiSuggestionsTesting = false;
    state.aiSuggestionsTestStatus = null;
    state.codexForm = null;
    state.codexFormDirty = false;
    state.codexConfigSaving = false;
    state.codexLoginBusy = false;
    state.codexConfigMsg = null;
    state._codexRetryPaused = false;
  }
  if (root?.querySelectorAll) {
    for (const el of root.querySelectorAll('input[type="password"], [data-ms-sensitive="1"], [data-ms-ai-input="apiKey"], [data-ms-codex-input="apiKey"], [data-ms-remote-input="proxyToken"]')) {
      el.value = '';
      el.removeAttribute?.('value');
    }
  }
}

function emitWindowEvent(name) {
  const Ctor = typeof window !== 'undefined' && (window.CustomEvent || (typeof CustomEvent === 'function' ? CustomEvent : null));
  if (Ctor && typeof window.dispatchEvent === 'function') window.dispatchEvent(new Ctor(name));
}

function formatCodexSaveError(errCode, isZh) {
  const hit = CODEX_ERR[errCode];
  if (hit) return isZh ? hit[0] : hit[1];
  return isZh ? '保存渠道配置失败，请检查后重试' : 'Failed to save channel settings. Check inputs and try again.';
}

export function loadCodexStatusIfNeeded(state, viewName, onLoaded, { force = false } = {}) {
  if (!state || (viewName !== 'models' && viewName !== 'models-codex')) return;
  if (!force && (state.codexStatus || state.codexLoading || state._codexRetryPaused)) return;
  if (!desktopRpc.isAvailable()) return;
  state._codexRetryPaused = false;
  state.codexLoading = true;
  const reqId = (state._codexLoadId = (state._codexLoadId || 0) + 1);
  const epoch = state._codexEpoch || 0;
  desktopRpc.codex.status({ includeQuota: true, forceRefresh: force }, { timeoutMs: 15000 }).then(
    (res) => {
      if (reqId !== state._codexLoadId) return;
      state.codexLoading = false;
      if (epoch === (state._codexEpoch || 0) && res?.ok) {
        state.codexStatus = res;
        if (!state.codexFormDirty && res.channel) state.codexForm = buildCodexFormDraft(res.channel);
      } else {
        state._codexRetryPaused = true;
      }
      onLoaded?.();
    },
    () => {
      if (reqId !== state._codexLoadId) return;
      state.codexLoading = false;
      state._codexRetryPaused = true;
      onLoaded?.();
    }
  );
}

function captureAiDraft(root, state, dirtyField = null) {
  const cur = state?.aiSuggestionsDraft || {};
  const next = {};
  for (const k of AI_FIELDS) {
    const el = qAi(root, k);
    next[k] = el ? el.value : cur[k] ?? '';
  }
  if (state) {
    state.aiSuggestionsDraft = next;
    if (dirtyField) {
      state.aiSuggestionsDirty = { ...(state.aiSuggestionsDirty || {}), [dirtyField]: true };
      if (state._aiPostSaveDirty) state._aiPostSaveDirty[dirtyField] = true;
    }
  }
  return next;
}

function readAiInputs(root, state) {
  const d = state?.aiSuggestionsDraft || {};
  const out = {};
  for (const k of AI_FIELDS) {
    const el = qAi(root, k);
    out[k] = (el ? el.value : String(d[k] || '')).trim();
  }
  return out;
}

function restoreAiDraft(root, state) {
  if (!root?.querySelector) return;
  const d = state?.aiSuggestionsDraft;
  if (d) {
    for (const k of AI_FIELDS) {
      const el = qAi(root, k);
      if (el && typeof d[k] === 'string' && el.value !== d[k]) el.value = d[k];
    }
    if (typeof d.model === 'string') {
      const m = d.model.trim();
      for (const b of root.querySelectorAll('[data-ms-ai-model-preset]')) {
        b.setAttribute('aria-checked', b.getAttribute('data-ms-ai-model-preset') === m ? 'true' : 'false');
      }
    }
  }
  const btn = root.querySelector('[data-ms-action="ai-sugg-test"]');
  if (btn) btn.disabled = Boolean(state?.aiSuggestionsTesting);
}

const syncFleet = (on) => (desktopRpc.isAvailable() ? desktopRpc.fleet.plugin.sync({ remove: on === false }, { timeoutMs: 5000 }).catch(() => null) : Promise.resolve(null));
const syncFastIo = (on) => {
  if (!desktopRpc.isAvailable()) return Promise.resolve(null);
  const f = on !== false;
  return desktopRpc.studio.fastIo.sync({ remove: !f, enabled: f }, { timeoutMs: 5000 }).catch(() => null);
};
const isFastIoOk = (res, on) => Boolean(res?.ok && (on ? res.installed !== false : res.installed === false));

async function syncChangedPlugins(prev, after, { includeRemovals = false } = {}) {
  if (!desktopRpc.isAvailable()) return { attempted: 0, failed: 0 };
  const checks = [];
  if (prev?.opusGateMode === 'off' && after?.opusGateMode !== 'off') checks.push(desktopRpc.opus.plugin.sync().then((r) => Boolean(r?.ok), () => false));
  if (prev?.autoCompactMode === 'off' && after?.autoCompactMode !== 'off') checks.push(desktopRpc.compact.plugin.sync().then((r) => Boolean(r?.ok), () => false));
  if ((prev?.anchorsMode === 'off' && after?.anchorsMode !== 'off') || (prev?.conversationMemoryEnabled === false && after?.conversationMemoryEnabled !== false)) {
    checks.push((desktopRpc.anchors?.plugin?.sync?.() || Promise.resolve(null)).then((r) => Boolean(r?.ok), () => false));
  }
  const pFleet = prev?.fleetDelegationEnabled !== false;
  const aFleet = after?.fleetDelegationEnabled !== false;
  if ((includeRemovals && pFleet !== aFleet) || (prev?.autonomyProfile === 'solo' && after?.autonomyProfile !== 'solo' && aFleet)) {
    checks.push(syncFleet(aFleet).then((r) => Boolean(r?.ok), () => false));
  }
  if (includeRemovals && (prev?.fastIoRulesEnabled !== false) !== (after?.fastIoRulesEnabled !== false)) {
    const aFast = after?.fastIoRulesEnabled !== false;
    checks.push(syncFastIo(aFast).then((r) => isFastIoOk(r, aFast), () => false));
  }
  if (!checks.length) return { attempted: 0, failed: 0 };
  const results = await Promise.all(checks);
  return { attempted: checks.length, failed: results.filter((ok) => !ok).length };
}

function isWriteFailed(res) {
  if (res === false) return true;
  if (!res || typeof res !== 'object') return false;
  return Boolean(res.ok === false || res.hostOk === false || res.partial || res.hostWriteFailed || res.failedHostKeys?.length || res.failedHostPrefs?.length);
}

export function bindSettingsRootEvents(root, { studioPrefs, state, appearance, pushView, popView, closeDrawer, renderActiveHost, flashToast }) {
  if (!root || root.__agyMsBound) return root?.__agyMsDispose;
  root.__agyMsBound = true;

  const doc = root.ownerDocument || (typeof document === 'object' ? document : null);
  const rootGen = (state._eventsRootGen = (state._eventsRootGen || 0) + 1);
  let rootDisposed = false;
  const isRootActive = () => !rootDisposed && state._eventsRootGen === rootGen;
  const formGuard = () => {
    const g = state._aiFormGen || 0;
    return () => isRootActive() && (state._aiFormGen || 0) === g;
  };
  const hasRpc = () => desktopRpc.isAvailable();
  const rerender = () => renderActiveHost(true);
  const attr = (el, k) => el.getAttribute(k);
  const qs = (s) => root.querySelector(s);
  const getP = () => studioPrefs.get();
  const patchP = (o, opt) => studioPrefs.patch(o, opt);
  const reconcileAiDraft = (res) => {
    if (!state.aiSuggestionsDraft || !res) return;
    const dirty = state.aiSuggestionsDirty || {};
    if (!dirty.baseUrl && typeof res.baseUrl === 'string') state.aiSuggestionsDraft.baseUrl = res.baseUrl;
    if (!dirty.model && typeof res.model === 'string') state.aiSuggestionsDraft.model = res.model;
  };
  let everConnected = Boolean(root.isConnected);
  let kbFocusGen = 0;
  let activeKbClick = null;

  const flashLocal = () => flashToast('已在本机更新', 'Updated locally');
  const flashSyncFail = () => flashToast('插件同步失败，请重试', 'Plugin sync failed. Try again.', 'error');
  const flashPartial = () => flashToast('部分设置未能应用', 'Some settings could not be applied', 'error');

  const finishKbFocus = (gen, sel) => {
    if (!sel || gen !== kbFocusGen || !root.isConnected) return;
    const el = root.querySelector(sel);
    if (el?.isConnected && doc?.activeElement !== el) el.focus?.();
  };
  const scheduleKbFocus = (gen, sel) => {
    if (!sel) return;
    finishKbFocus(gen, sel);
    Promise.resolve().then(() => finishKbFocus(gen, sel));
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => finishKbFocus(gen, sel));
  };

  const clearDropZones = (except = null) => {
    for (const z of root.querySelectorAll('.agy-ap-drop-active')) if (z !== except) z.classList.remove('agy-ap-drop-active');
  };

  const applyGitPolicy = async (patch, okZh, okEn, errZh = '保存失败', errEn = 'Save failed') => {
    if (!hasRpc()) { flashPartial(); return; }
    const res = await desktopRpc.git.policy.set(patch, { timeoutMs: 5000 });
    if (res?.ok) {
      state.gitWorkflowStatus = res;
      if (state.guidelinesData) {
        state._guidelinesLoadedKey = '';
        if (qs('[data-ms-gl-view="1"]')) loadWorkingGuidelinesIfNeeded(state, 'working-guidelines', rerender, { force: true });
      }
      rerender();
      flashToast(okZh, okEn);
    } else if (res?.error === 'policy_locked' || res?.retryable) {
      flashToast('策略文件正忙，请重试', 'Policy busy (locked), please retry', 'error');
    } else {
      flashToast(errZh, errEn, 'error');
    }
  };

  const applyStudioSeg = async (key, val) => {
    const prev = getP();
    patchP({ [key]: val });
    const syncMap = { opusGateMode: 'opus', autoCompactMode: 'compact', anchorsMode: 'anchors' };
    const ns = syncMap[key];
    if (ns && prev[key] === 'off' && val !== 'off' && hasRpc()) {
      const res = await desktopRpc[ns].plugin.sync().catch(() => null);
      if (!res?.ok) { flashSyncFail(); return; }
    }
    flashLocal();
  };

  async function uploadAppearanceFile(file) {
    if (!file) return false;
    if (typeof file.size === 'number' && file.size > MAX_AP_BYTES) {
      flashToast('图片超过 8 MB 限制', 'Image exceeds 8 MB limit', 'error');
      return false;
    }
    if (file.type ? !AP_MIME_RE.test(file.type) : Boolean(file.name && !AP_EXT_RE.test(file.name))) {
      flashToast('仅支持 PNG / JPG / WebP', 'PNG / JPG / WebP only', 'error');
      return false;
    }
    try {
      const dataUrl = await readFileDataUrl(file);
      const ext = (file.type || 'image/png').split('/')[1]?.replace('jpeg', 'jpg') || 'png';
      const res = await appearance?.uploadCustom?.(dataUrl, file.name || `clipboard.${ext}`);
      if (res?.ok) {
        state.appearanceCache = { ...(state.appearanceCache || {}), hasCustom: true, thumbs: { ...(state.appearanceCache?.thumbs || {}), custom: res.dataUrl || dataUrl } };
        rerender();
        flashToast('✓ 已上传自定义壁纸', '✓ Custom wallpaper uploaded');
        return true;
      }
      const big = res?.error === 'image_too_large';
      flashToast(big ? '图片超过 8 MB 限制' : '无效的图片格式', big ? 'Image exceeds 8 MB limit' : 'Unsupported image format', 'error');
    } catch {
      flashToast('读取图片失败', 'Failed to read image', 'error');
    }
    return false;
  }

  root.addEventListener('pointerdown', () => { kbFocusGen += 1; });

  root.addEventListener('click', async (e) => {
    const kbCtx = activeKbClick;
    try {
      const target = e.target;
      if (!target?.closest) return;

      const fxBtn = target.closest('[data-ms-fx-model]');
      if (fxBtn) {
        const m = attr(fxBtn, 'data-ms-fx-model');
        if (m && PREVIEW_SAMPLE_GROUPS[m]) { state.fxPreviewModel = m; rerender(); }
        return;
      }

      const tabBtn = target.closest('[data-ms-studio-tab]');
      if (tabBtn) {
        const t = attr(tabBtn, 'data-ms-studio-tab');
        if (t === 'capsule' || t === 'slider' || t === 'orch') { state.fxStudioTab = t; rerender(); }
        return;
      }

      const profBtn = target.closest('[data-ms-profile]');
      if (profBtn) {
        const np = attr(profBtn, 'data-ms-profile');
        if (np === 'solo' || np === 'guarded' || np === 'fleet') {
          const prev = getP();
          if (typeof studioPrefs.applyAutonomyProfile === 'function') studioPrefs.applyAutonomyProfile(np);
          else patchP({ autonomyProfile: np });
          const syncRes = await syncChangedPlugins(prev, getP());
          if (syncRes.failed) flashSyncFail();
          else {
            const names = { solo: ['✓ 已切换至 Solo · 专注', '✓ Switched to Solo'], guarded: ['✓ 已切换至 Guarded · 护航', '✓ Switched to Guarded'], fleet: ['✓ 已切换至 Fleet · 并行', '✓ Switched to Fleet'] };
            flashToast(...names[np]);
          }
        }
        return;
      }

      const wpBtn = target.closest('[data-ms-wp]');
      if (wpBtn) {
        const id = attr(wpBtn, 'data-ms-wp');
        if (id) { patchP({ appearanceWallpaper: id }); flashToast('✓ 已切换壁纸', '✓ Wallpaper updated'); }
        return;
      }

      const navBtn = target.closest('[data-ms-nav]');
      if (navBtn) { pushView(attr(navBtn, 'data-ms-nav')); return; }

      const glScopeBtn = target.closest('[data-ms-gl-scope]');
      if (glScopeBtn) {
        const nextScope = attr(glScopeBtn, 'data-ms-gl-scope') === 'global' ? 'global' : 'project';
        if (state.guidelinesScope !== nextScope) {
          state.guidelinesScope = nextScope;
          state._guidelinesLoadedKey = '';
          rerender();
          loadWorkingGuidelinesIfNeeded(state, 'working-guidelines', rerender, { force: true });
        }
        return;
      }

      const glRevealBtn = target.closest('[data-ms-gl-reveal]');
      if (glRevealBtn) {
        if (!hasRpc()) { flashPartial(); return; }
        const targetPath = attr(glRevealBtn, 'data-ms-gl-reveal') || '';
        const dirPath = attr(glRevealBtn, 'data-ms-gl-reveal-dir') || state.guidelinesData?.repoRoot || resolveGuidelinesRepoRoot(state);
        if (!targetPath) return;
        const res = await desktopRpc.host?.file?.reveal?.({ targetPath, ...(dirPath ? { dirPath } : {}) }, { timeoutMs: 8000 });
        if (!res?.ok) flashToast('无法打开文件位置', 'Could not reveal file', 'error');
        return;
      }

      const glRemoveBtn = target.closest('[data-ms-gl-remove]');
      if (glRemoveBtn) {
        if (!hasRpc()) { flashPartial(); return; }
        if (state.guidelinesBusy) return;
        const id = attr(glRemoveBtn, 'data-ms-gl-remove') || '';
        if (!id) return;
        state.guidelinesBusy = true;
        rerender();
        let res = null;
        try {
          res = await callGuidelinesRpc('undo', { id }, { timeoutMs: 6000 });
        } finally {
          state.guidelinesBusy = false;
        }
        if (res?.ok) {
          if (state.guidelinesUndo?.id === id) state.guidelinesUndo = null;
          if (state.guidelinesData && Array.isArray(state.guidelinesData.alwaysFollow)) {
            state.guidelinesData = {
              ...state.guidelinesData,
              alwaysFollow: state.guidelinesData.alwaysFollow.filter((it) => it?.id !== id),
              ...(state.guidelinesData.lastUndoable?.id === id ? { lastUndoable: null } : {}),
            };
          }
          state._guidelinesLoadedKey = '';
          rerender();
          loadWorkingGuidelinesIfNeeded(state, 'working-guidelines', rerender, { force: true });
          flashToast('✓ 已移除规则', '✓ Rule removed');
        } else {
          rerender();
          flashToast('移除规则失败', 'Failed to remove rule', 'error');
        }
        return;
      }

      const glDismissRotBtn = target.closest('[data-ms-gl-dismiss-rot]');
      if (glDismissRotBtn) {
        if (!hasRpc()) { flashPartial(); return; }
        if (state.guidelinesBusy) return;
        const fingerprint = attr(glDismissRotBtn, 'data-ms-gl-dismiss-rot') || '';
        const repoRoot = attr(glDismissRotBtn, 'data-ms-gl-rot-repo') || state.guidelinesData?.repoRoot || resolveGuidelinesRepoRoot(state);
        if (!fingerprint) return;
        state.guidelinesBusy = true;
        rerender();
        let res = null;
        try {
          res = await desktopRpc.maintenance?.item?.dismiss?.({ fingerprint, ...(repoRoot ? { repoRoot } : {}) }, { timeoutMs: 6000 });
        } finally {
          state.guidelinesBusy = false;
        }
        if (res?.ok) {
          if (state.guidelinesData && Array.isArray(state.guidelinesData.ruleHealth)) {
            state.guidelinesData = {
              ...state.guidelinesData,
              ruleHealth: state.guidelinesData.ruleHealth.filter((it) => it?.fingerprint !== fingerprint),
            };
          }
          state._guidelinesLoadedKey = '';
          rerender();
          loadWorkingGuidelinesIfNeeded(state, 'working-guidelines', rerender, { force: true });
          flashToast('✓ 已忽略该提醒', '✓ Finding dismissed');
        } else {
          rerender();
          flashToast('操作失败，请重试', 'Action failed. Try again.', 'error');
        }
        return;
      }

      if (await handleRemoteSettingsClick(target, root, { state, renderActiveHost, flashToast })) return;
      if (await handleUpdateSettingsClick(target, { state, renderActiveHost, flashToast })) return;

      if (target.closest('[data-ms-codex-refresh]')) {
        loadCodexStatusIfNeeded(state, 'models-codex', rerender, { force: true });
        return;
      }

      const codexSeg = target.closest('[data-ms-codex-mode], [data-ms-codex-model], [data-ms-codex-effort]');
      if (codexSeg) {
        const form = captureCodexFormInputs(root, state);
        if (codexSeg.hasAttribute('data-ms-codex-mode')) form.authMode = attr(codexSeg, 'data-ms-codex-mode') === 'api_key' ? 'api_key' : 'oauth';
        else if (codexSeg.hasAttribute('data-ms-codex-model')) form.model = attr(codexSeg, 'data-ms-codex-model') || form.model;
        else form.reasoningEffort = attr(codexSeg, 'data-ms-codex-effort') || form.reasoningEffort;
        state.codexFormDirty = true;
        state.codexConfigMsg = null;
        rerender();
        restoreCodexApiKey(root, state);
        return;
      }

      const actionBtn = target.closest('[data-ms-action]');
      if (actionBtn) {
        const act = attr(actionBtn, 'data-ms-action');
        if (act === 'back') {
          if (qs('[data-ms-ai-input="apiKey"], [data-ms-codex-input="apiKey"]')) clearSensitiveSettingsDrafts(state, root);
          popView();
        } else if (act === 'appearance-upload' || act === 'import') {
          const inp = qs(act === 'import' ? '[data-ms-file-input]' : 'input[data-ms-ap-file]');
          if (inp) { inp.value = ''; inp.click(); }
        } else if (act === 'appearance-clear-custom') {
          const res = await appearance?.clearCustom?.();
          if (res?.ok) {
            if (state.appearanceCache) { delete state.appearanceCache.thumbs?.custom; state.appearanceCache.hasCustom = false; }
            if (getP().appearanceWallpaper === 'custom') patchP({ appearanceWallpaper: 'none' }, { immediate: true });
            rerender();
            flashToast('✓ 已清除自定义壁纸', '✓ Custom wallpaper removed');
          } else flashToast('清除自定义壁纸失败', 'Failed to clear custom wallpaper', 'error');
        } else if (act === 'appearance-reset') {
          appearance?.resetAppearance?.();
          rerender();
          flashToast('✓ 已恢复默认外观', '✓ Appearance reset to default');
        } else if (act === 'toggle-autonomy-advanced') {
          state.autonomyAdvancedOpen = !state.autonomyAdvancedOpen;
          rerender();
        } else if (act === 'toggle-guidelines-advanced') {
          state.guidelinesAdvancedOpen = !state.guidelinesAdvancedOpen;
          rerender();
        } else if (act === 'gl-save-suggestion') {
          if (!hasRpc()) { flashPartial(); return; }
          if (state.guidelinesBusy) return;
          const sugg = state.guidelinesData?.pendingSuggestion;
          if (!sugg) return;
          const targetScope = sugg.scope || state.guidelinesScope || 'project';
          const targetRepo = sugg.repoRoot || state.guidelinesData?.repoRoot || resolveGuidelinesRepoRoot(state);
          state.guidelinesBusy = true;
          rerender();
          let res = null;
          try {
            res = await callGuidelinesRpc(
              'save',
              { id: sugg.id, sig: sugg.sig, text: sugg.proposedText, scope: targetScope, repoRoot: targetRepo, targetKind: sugg.targetKind },
              { timeoutMs: 8000 }
            );
          } finally {
            state.guidelinesBusy = false;
          }
          if (res?.ok) {
            state.guidelinesUndo = {
              id: res.undoId || res.savedItem?.id || '',
              text: res.savedItem?.text || res.previewText || sugg.proposedText || '',
              scope: targetScope,
              repoRoot: targetRepo,
              createdAt: Date.now(),
            };
            if (state.guidelinesData) {
              const nextAlways = Array.isArray(state.guidelinesData.alwaysFollow) ? [...state.guidelinesData.alwaysFollow] : [];
              if (res.savedItem?.text && !nextAlways.some((it) => it?.id && it.id === res.savedItem.id)) {
                nextAlways.unshift(res.savedItem);
              }
              state.guidelinesData = { ...state.guidelinesData, pendingSuggestion: null, alwaysFollow: nextAlways, lastUndoable: state.guidelinesUndo };
            }
            state._guidelinesLoadedKey = '';
            rerender();
            loadWorkingGuidelinesIfNeeded(state, 'working-guidelines', rerender, { force: true });
            flashToast('✓ 已保存到工作规范', '✓ Saved to working guidelines');
          } else {
            rerender();
            const manualOnly = res?.error === 'repo_approval_required' || res?.error === 'locks_require_manual_edit';
            flashToast(
              manualOnly ? '共享仓库规则或锁文件不会自动改写，请复制后手动确认' : '保存失败，请重试',
              manualOnly ? 'Shared repo rules and locks require manual confirmation' : 'Save failed. Try again.',
              'error'
            );
          }
        } else if (act === 'gl-copy-suggestion') {
          const text = String(state.guidelinesData?.pendingSuggestion?.proposedText || '').trim();
          const copied = await copyTextSafe(text, doc);
          if (copied) flashToast('✓ 已复制规则内容', '✓ Copied guideline text');
          else flashToast('复制失败', 'Copy failed', 'error');
        } else if (act === 'gl-dismiss-suggestion') {
          if (!hasRpc()) { flashPartial(); return; }
          if (state.guidelinesBusy) return;
          const sugg = state.guidelinesData?.pendingSuggestion;
          if (!sugg) return;
          const targetRepo = sugg.repoRoot || state.guidelinesData?.repoRoot || resolveGuidelinesRepoRoot(state);
          state.guidelinesBusy = true;
          rerender();
          let res = null;
          try {
            res = await callGuidelinesRpc('dismiss', { sig: sugg.sig, repoRoot: targetRepo }, { timeoutMs: 6000 });
          } finally {
            state.guidelinesBusy = false;
          }
          if (res?.ok) {
            if (state.guidelinesData) state.guidelinesData = { ...state.guidelinesData, pendingSuggestion: null };
            state._guidelinesLoadedKey = '';
            rerender();
            loadWorkingGuidelinesIfNeeded(state, 'working-guidelines', rerender, { force: true });
            flashToast('已忽略建议', 'Suggestion ignored');
          } else {
            rerender();
            flashToast('忽略失败，请重试', 'Ignore failed. Try again.', 'error');
          }
        } else if (act === 'gl-undo') {
          if (!hasRpc()) { flashPartial(); return; }
          if (state.guidelinesBusy) return;
          const undoId = attr(actionBtn, 'data-ms-gl-undo-id') || state.guidelinesUndo?.id || state.guidelinesData?.lastUndoable?.id || '';
          if (!undoId) return;
          state.guidelinesBusy = true;
          rerender();
          let res = null;
          try {
            res = await callGuidelinesRpc('undo', { id: undoId }, { timeoutMs: 6000 });
          } finally {
            state.guidelinesBusy = false;
          }
          if (res?.ok) {
            state.guidelinesUndo = null;
            if (state.guidelinesData) {
              state.guidelinesData = {
                ...state.guidelinesData,
                lastUndoable: null,
                alwaysFollow: Array.isArray(state.guidelinesData.alwaysFollow)
                  ? state.guidelinesData.alwaysFollow.filter((it) => it?.id !== undoId)
                  : [],
              };
            }
            state._guidelinesLoadedKey = '';
            rerender();
            loadWorkingGuidelinesIfNeeded(state, 'working-guidelines', rerender, { force: true });
            flashToast('✓ 已撤销保存', '✓ Save undone');
          } else {
            rerender();
            flashToast('撤销失败，请重试', 'Undo failed. Try again.', 'error');
          }
        } else if (act === 'reset-autonomy-profile') {
          const prev = getP();
          studioPrefs.resetAutonomyProfile?.();
          const s = await syncChangedPlugins(prev, getP());
          if (s.failed) flashSyncFail();
          else flashToast('✓ 已还原档位预设', '✓ Preset restored');
        } else if (act === 'close-drawer') {
          clearSensitiveSettingsDrafts(state, root);
          closeDrawer({ restore: true });
        } else if (act === 'export') {
          const url = URL.createObjectURL(new Blob([JSON.stringify(studioPrefs.exportConfig(), null, 2) + '\n'], { type: 'application/json' }));
          const a = document.createElement('a');
          a.href = url;
          a.download = `agy-studio-config-${new Date().toISOString().slice(0, 10)}.json`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          flashToast('✓ 已导出配置 JSON', '✓ Exported JSON');
        } else if (act === 'reset-arm' || act === 'reset-cancel') {
          state.resetArmed = act === 'reset-arm' ? !state.resetArmed : false;
          rerender();
        } else if (act === 'reset-confirm') {
          state.resetArmed = false;
          const prev = getP();
          const res = await studioPrefs.resetAll();
          const after = getP();
          state.fxPreviewSelectedByModel = buildDefaultPreviewSelectionMap(after.defaultTierByFamily);
          const s = await syncChangedPlugins(prev, after, { includeRemovals: true });
          if (s.failed) flashSyncFail();
          else if (isWriteFailed(res)) flashPartial();
          else flashToast('✓ 已恢复默认设置', '✓ Defaults restored');
        } else if (act === 'show-all-models') {
          patchP({ hiddenModels: [], customizeModelList: false });
          flashToast('✓ 已恢复全部显示', '✓ All models shown');
        } else if (act === 'reset-tiers') {
          state.fxPreviewSelectedByModel = buildDefaultPreviewSelectionMap({ 'Gemini 4 Neon': 'high' });
          patchP({ defaultTierByFamily: { 'Gemini 4 Neon': 'high' } });
          flashToast('✓ 已恢复推荐档位', '✓ Tier defaults restored');
        } else if (act === 'sync-opus-plugin' || act === 'sync-auto-compact-plugin' || act === 'sync-git-workflow-plugin') {
          if (!hasRpc()) flashSyncFail();
          else {
            const ns = act === 'sync-opus-plugin' ? 'opus' : act === 'sync-auto-compact-plugin' ? 'compact' : 'git';
            const res = await desktopRpc[ns].plugin.sync();
            if (res?.ok) {
              if (ns === 'git') {
                const st = await desktopRpc.git.policy.get();
                if (st?.ok) state.gitWorkflowStatus = st;
                rerender();
              }
              const lbl = ns === 'opus' ? ['✓ 已同步审查插件', '✓ Review plugin synced'] : ns === 'compact' ? ['✓ 已同步压缩插件', '✓ Compaction plugin synced'] : ['✓ 已同步 Git 工作流插件', '✓ Git workflow plugin synced'];
              flashToast(...lbl);
            } else flashSyncFail();
          }
        } else if (act === 'trigger-opus-gate') {
          closeDrawer({ restore: false });
          window.__agyOpusGateTrigger?.('manual');
        } else if (act === 'prune-git-workflow-stale') {
          await applyGitPolicy({ pruneStale: true }, '✓ 已清理失效项目策略', '✓ Pruned stale entries', '清理失败', 'Prune failed');
        } else if (act === 'trigger-compact-now') {
          closeDrawer({ restore: false });
          const fn = window.__agClaudeUxBridge?.triggerConversationCompact;
          if (typeof fn === 'function' && !(await Promise.resolve(fn()).catch(() => false))) {
            flashToast('当前会话暂不可压缩', 'Cannot compact right now', 'error');
          }
        } else if (act === 'codex-toggle-current-repo' || act === 'codex-add-repo') {
          const inp = act === 'codex-add-repo' ? qs('[data-ms-codex-repo-input]') : null;
          const repo = normalizeRepoAllowlistPath(inp ? inp.value : attr(actionBtn, 'data-ms-repo') || resolveActiveWorkspacePath());
          if (!repo || repo === '/' || /^[A-Za-z]:[\\/]?$/.test(repo)) {
            flashToast(inp ? '请输入有效仓库路径' : '未检测到有效工作区路径', inp ? 'Enter a valid repository path' : 'No valid workspace repo detected', 'error');
            return;
          }
          const cur = Array.isArray(getP().codexRelayAllowedRepos) ? getP().codexRelayAllowedRepos : [];
          const exists = cur.some((r) => isSameRepoAllowlistPath(r, repo));
          if (inp) {
            if (!exists) patchP({ codexRelayAllowedRepos: [...cur, repo] });
            inp.value = '';
            flashToast('✓ 已添加到白名单', '✓ Added to allowlist');
          } else {
            patchP({ codexRelayAllowedRepos: exists ? cur.filter((r) => !isSameRepoAllowlistPath(r, repo)) : [...cur, repo] });
            flashToast(exists ? '✓ 已移除当前仓库' : '✓ 已添加当前仓库', exists ? '✓ Removed current repo from allowlist' : '✓ Added current repo to allowlist');
          }
        } else if (act === 'codex-fill-saved-relay') {
          const form = captureCodexFormInputs(root, state);
          const savedUrl = String(state.codexStatus?.channel?.savedRelayBaseUrl || '').trim();
          if (savedUrl) {
            form.baseUrl = savedUrl;
            form.baseUrlCleared = false;
            if (state.codexStatus?.channel?.savedRelayProviderId) form.providerId = state.codexStatus.channel.savedRelayProviderId;
            state.codexFormDirty = true;
            state.codexConfigMsg = null;
            rerender();
            restoreCodexApiKey(root, state);
          }
        } else if (act === 'codex-save-config') {
          if (!hasRpc()) { flashPartial(); return; }
          const isZh = isZhLangDoc();
          const form = captureCodexFormInputs(root, state);
          const isValid = formGuard();
          const mutEpoch = (state._codexEpoch = (state._codexEpoch || 0) + 1);
          const payload = {
            authMode: form.authMode, model: form.model, reasoningEffort: form.reasoningEffort,
            ...(form.authMode === 'api_key' ? { ...(form.providerId ? { providerId: form.providerId } : {}), baseUrl: form.baseUrl, ...(form.apiKey ? { apiKey: form.apiKey } : {}) } : {}),
          };
          state.codexConfigSaving = true;
          rerender();
          let res = null;
          try { res = await desktopRpc.codex.config.save(payload, { timeoutMs: 10000 }); } finally { if (isValid()) state.codexConfigSaving = false; }
          form.apiKey = '';
          if (res?.ok && mutEpoch === state._codexEpoch) {
            state.codexLoading = false;
            state.codexStatus = res.status || null;
            if (!state.codexFormDirty) state.codexForm = res.status?.channel ? buildCodexFormDraft(res.status.channel) : null;
            emitWindowEvent('agy:codex-status-updated');
          }
          if (!isValid()) {
            if (res?.ok && mutEpoch === state._codexEpoch) {
              if (!state.codexFormDirty) rerender();
              if (!res.status) loadCodexStatusIfNeeded(state, 'models-codex', rerender, { force: true });
            }
            return;
          }
          const keyEl = qs('[data-ms-codex-input="apiKey"]');
          if (keyEl) keyEl.value = '';
          if (res?.ok) {
            state.codexFormDirty = false;
            state.codexForm = null;
            state.codexConfigMsg = {
              tone: 'ok',
              text: res.needsOauthLogin
                ? (isZh ? '已切换 OAuth 模式，请点击登录完成授权' : 'Switched to OAuth; click sign-in to authorize')
                : (isZh ? '✓ 渠道配置已保存' : '✓ Channel config saved'),
            };
            rerender();
            flashToast('✓ 渠道配置已保存', '✓ Channel config saved');
            loadCodexStatusIfNeeded(state, 'models-codex', rerender, { force: true });
          } else {
            state.codexConfigMsg = { tone: 'err', text: formatCodexSaveError(res?.error, isZh) };
            rerender();
            flashToast('保存渠道配置失败', 'Failed to save channel config', 'error');
          }
        } else if (act === 'codex-oauth-login') {
          if (!hasRpc()) { flashPartial(); return; }
          const isZh = isZhLangDoc();
          const isValid = formGuard();
          state.codexLoginBusy = true;
          state.codexConfigMsg = { tone: 'muted', text: isZh ? '正在启动 OAuth 登录…' : 'Starting OAuth sign-in…' };
          rerender();
          let res = null;
          try { res = await desktopRpc.codex.login.start({}, { timeoutMs: 10000 }); } finally { if (isValid()) state.codexLoginBusy = false; }
          if (res?.ok && res.completed) {
            state._codexEpoch = (state._codexEpoch || 0) + 1;
            state.codexLoading = false;
            state.codexStatus = null;
            emitWindowEvent('agy:codex-status-updated');
            loadCodexStatusIfNeeded(state, 'models-codex', rerender, { force: true });
          }
          if (!isValid()) {
            if (res?.ok && res.completed && !state.codexFormDirty) rerender();
            return;
          }
          if (res?.ok) {
            if (res.authUrl) state.codexLoginUrl = res.authUrl;
            state.codexConfigMsg = { tone: 'ok', text: isZh ? '请在浏览器完成授权后点击刷新' : 'Complete sign-in in browser, then click Refresh' };
            rerender();
            flashToast('✓ 已启动 OAuth 登录', '✓ OAuth sign-in started');
          } else {
            state.codexConfigMsg = { tone: 'err', text: res?.error === 'binary_missing' ? (isZh ? '未检测到 codex CLI，请先安装' : 'codex CLI not found; install it first') : (isZh ? '启动登录失败，请稍后重试' : 'Failed to start sign-in. Try again.') };
            rerender();
            flashToast('启动 OAuth 登录失败', 'OAuth sign-in failed', 'error');
          }
        } else if (act === 'codex-open-login-url' && hasRpc()) {
          if (state.codexLoginUrl && /^https:\/\//i.test(state.codexLoginUrl)) await desktopRpc.host.url.open({ url: state.codexLoginUrl });
        } else if (act === 'ai-sugg-save' || act === 'ai-sugg-clear-key') {
          if (!hasRpc()) { flashPartial(); return; }
          if (state._aiCfgPending > 0) {
            flashToast('正在保存配置，请稍后再试', 'Config save in progress; try again shortly', 'warn');
            return;
          }
          const isClear = act === 'ai-sugg-clear-key';
          captureAiDraft(root, state);
          const payload = isClear ? { clearApiKey: true } : readAiInputs(root, state);
          const isValid = formGuard();
          const cfgSeq = (state._aiCfgSeq = (state._aiCfgSeq || 0) + 1);
          state._aiCfgPending = (state._aiCfgPending || 0) + 1;
          const postSaveDirty = !isClear ? (state._aiPostSaveDirty = {}) : null;
          let res = null;
          try {
            res = await desktopRpc.project.suggestionsConfig.save(payload);
          } finally {
            state._aiCfgPending = Math.max(0, (state._aiCfgPending || 1) - 1);
            if (postSaveDirty && state._aiPostSaveDirty === postSaveDirty) state._aiPostSaveDirty = null;
          }
          if (res?.ok && cfgSeq === state._aiCfgSeq) state.aiSuggestionsCfg = res;
          if (!isValid()) {
            if (res?.ok && cfgSeq === state._aiCfgSeq) {
              reconcileAiDraft(res);
              rerender();
              const activeRoot = doc?.getElementById?.('agy-maga-settings-root');
              if (activeRoot && state.aiSuggestionsDraft) restoreAiDraft(activeRoot, state);
            }
            return;
          }
          if (res?.ok) {
            state.aiSuggestionsTestStatus = null;
            const hasPostEdits = Boolean(postSaveDirty && Object.keys(postSaveDirty).length > 0);
            if (isClear || hasPostEdits) {
              if (hasPostEdits) {
                state.aiSuggestionsDirty = { ...postSaveDirty };
                if (!postSaveDirty.apiKey && state.aiSuggestionsDraft) state.aiSuggestionsDraft.apiKey = '';
              } else {
                if (state.aiSuggestionsDraft) state.aiSuggestionsDraft.apiKey = '';
                if (state.aiSuggestionsDirty) delete state.aiSuggestionsDirty.apiKey;
              }
              reconcileAiDraft(res);
            } else {
              state.aiSuggestionsDraft = null;
              state.aiSuggestionsDirty = null;
            }
            if (!postSaveDirty?.apiKey) {
              const k = qAi(root, 'apiKey');
              if (k) k.value = '';
            }
            rerender();
            if (isClear || hasPostEdits) restoreAiDraft(root, state);
            flashToast(isClear ? '✓ 已清除 API Key' : '✓ 已保存 API 配置', isClear ? '✓ API key cleared' : '✓ API config saved');
          } else flashToast(isClear ? '清除失败' : '保存配置失败', isClear ? 'Failed to clear key' : 'Failed to save config', 'error');
        } else if (act === 'ai-sugg-test') {
          if (!hasRpc()) { flashPartial(); return; }
          if (state.aiSuggestionsTesting) return;
          if (state._aiCfgPending > 0) {
            flashToast('正在保存配置，请稍后再测试', 'Config save in progress; try again shortly', 'warn');
            return;
          }
          captureAiDraft(root, state);
          const inputs = readAiInputs(root, state);
          const isZh = isZhLangDoc();
          const isValid = formGuard();
          state.aiSuggestionsTesting = true;
          state.aiSuggestionsTestStatus = { busy: true, ok: false, message: isZh ? '正在测试连接…' : 'Testing connection…' };
          rerender();
          restoreAiDraft(root, state);
          let res = null;
          try { res = await desktopRpc.project.suggestionsConfig.test(inputs); } finally { if (isValid()) state.aiSuggestionsTesting = false; }
          if (!isValid()) return;
          if (res?.ok) {
            state.aiSuggestionsTestStatus = { busy: false, ok: true, message: isZh ? `✓ 连接成功 (${res.model} · ${res.latencyMs || 0}ms)` : `✓ Connected (${res.model} · ${res.latencyMs || 0}ms)` };
            flashToast('✓ 连接测试成功', '✓ Connection ok');
          } else {
            const err = res?.error || 'request_failed';
            state.aiSuggestionsTestStatus = { busy: false, ok: false, message: isZh ? `连接失败：${err}` : `Connection failed: ${err}` };
            flashToast('连接测试失败', 'Connection failed', 'error');
          }
          rerender();
          restoreAiDraft(root, state);
        }
        return;
      }

      const rmRepoBtn = target.closest('[data-ms-codex-remove-repo]');
      if (rmRepoBtn) {
        const repo = attr(rmRepoBtn, 'data-ms-codex-remove-repo') || '';
        const cur = Array.isArray(getP().codexRelayAllowedRepos) ? getP().codexRelayAllowedRepos : [];
        patchP({ codexRelayAllowedRepos: cur.filter((r) => !isSameRepoAllowlistPath(r, repo)) });
        flashToast('✓ 已从白名单移除', '✓ Removed from allowlist');
        return;
      }

      const wfProjBtn = target.closest('[data-ms-wf-proj-dir][data-ms-wf-proj-mode], [data-ms-wf-proj-dir][data-ms-wf-proj-remote-kill]');
      if (wfProjBtn) {
        const dirPath = attr(wfProjBtn, 'data-ms-wf-proj-dir') || '';
        if (!dirPath) return;
        const rk = attr(wfProjBtn, 'data-ms-wf-proj-remote-kill');
        await applyGitPolicy(
          rk ? { dirPath, gatesPatch: { remoteKill: rk } } : { dirPath, mode: attr(wfProjBtn, 'data-ms-wf-proj-mode') || 'default' },
          rk ? '✓ 已更新远端清理策略' : '✓ 已更新项目护栏',
          rk ? '✓ Remote cleanup policy saved' : '✓ Project workflow saved',
          '更新失败', 'Update failed'
        );
        return;
      }

      const aiPresetBtn = target.closest('[data-ms-ai-model-preset]');
      if (aiPresetBtn) {
        const preset = attr(aiPresetBtn, 'data-ms-ai-model-preset') || '';
        if (preset) {
          captureAiDraft(root, state, 'model').model = preset;
          state.aiSuggestionsTestStatus = null;
          rerender();
          restoreAiDraft(root, state);
          flashToast('已选择模型，点击「保存配置」生效', 'Model selected. Click Save to apply.');
        }
        return;
      }

      const swBtn = target.closest('[data-ms-kind][data-ms-key]');
      if (swBtn) {
        const kind = attr(swBtn, 'data-ms-kind');
        const key = attr(swBtn, 'data-ms-key');
        const nextVal = attr(swBtn, 'aria-checked') !== 'true';
        if (kind === 'studio') {
          patchP({ [key]: nextVal });
          if (key === 'fleetDelegationEnabled') {
            if (!hasRpc()) flashLocal();
            else if ((await syncFleet(nextVal))?.ok) {
              flashToast(nextVal ? '✓ 已启用自动委派子任务' : '✓ 已关闭自动委派子任务，重启后完全生效', nextVal ? '✓ Automatic task delegation enabled' : '✓ Automatic task delegation disabled. Restart to apply fully.');
            } else flashSyncFail();
          } else if (key === 'fastIoRulesEnabled') {
            if (!hasRpc()) flashLocal();
            else if (isFastIoOk(await syncFastIo(nextVal), nextVal)) {
              if (state.guidelinesData) {
                state._guidelinesLoadedKey = '';
                if (qs('[data-ms-gl-view="1"]')) loadWorkingGuidelinesIfNeeded(state, 'working-guidelines', rerender, { force: true });
              }
              flashToast(nextVal ? '已启用通用行为准则，新对话生效' : '已关闭通用行为准则，重启后完全生效', nextVal ? 'General agent conduct enabled for new chats' : 'General agent conduct disabled. Restart to apply fully.');
            } else flashSyncFail();
          } else if (key === 'conversationMemoryEnabled') {
            if (nextVal && hasRpc()) {
              const syncRes = await desktopRpc.anchors?.plugin?.sync?.().catch(() => null);
              if (!syncRes?.ok) { flashSyncFail(); return; }
            }
            flashLocal();
          } else flashLocal();
        } else if (kind === 'base') {
          studioPrefs.setBaseModule(key, nextVal);
          flashLocal();
        } else if (kind === 'opus-cp') {
          patchP({ opusGateCheckpoints: { plan: true, risk: true, debug: true, stop: true, ...(getP().opusGateCheckpoints || {}), [key]: nextVal } });
          flashLocal();
        } else if (kind === 'ac-trigger') {
          patchP({ autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: false, ...(getP().autoCompactTriggers || {}), [key]: nextVal } });
          flashLocal();
        } else if (kind === 'ai-sugg') {
          if (!hasRpc()) flashPartial();
          else if (state._aiCfgPending > 0) flashToast('正在保存配置，请稍后再试', 'Config save in progress; try again shortly', 'warn');
          else {
            captureAiDraft(root, state);
            const isValid = formGuard();
            const cfgSeq = (state._aiCfgSeq = (state._aiCfgSeq || 0) + 1);
            state._aiCfgPending = (state._aiCfgPending || 0) + 1;
            let res = null;
            try { res = await desktopRpc.project.suggestionsConfig.save({ [key]: nextVal }); } finally { state._aiCfgPending = Math.max(0, (state._aiCfgPending || 1) - 1); }
            if (res?.ok && cfgSeq === state._aiCfgSeq) state.aiSuggestionsCfg = res;
            if (!isValid()) {
              if (res?.ok && cfgSeq === state._aiCfgSeq) {
                reconcileAiDraft(res);
                rerender();
                const activeRoot = doc?.getElementById?.('agy-maga-settings-root');
                if (activeRoot && state.aiSuggestionsDraft) restoreAiDraft(activeRoot, state);
              }
              return;
            }
            if (res?.ok) { reconcileAiDraft(res); rerender(); restoreAiDraft(root, state); flashToast('✓ 已保存', '✓ Saved'); }
            else flashToast('保存配置失败', 'Failed to save config', 'error');
          }
        } else if (kind === 'wf-global') {
          await applyGitPolicy({ [key]: nextVal }, '✓ 已保存', '✓ Saved');
        }
        return;
      }

      const segBtn = target.closest('[data-ms-seg-kind]');
      if (segBtn) {
        const kind = attr(segBtn, 'data-ms-seg-kind');
        const key = attr(segBtn, 'data-ms-seg-key');
        const val = attr(segBtn, 'data-ms-seg-val');
        if (kind === 'wf-global') {
          await applyGitPolicy({ [key]: val }, '✓ 已保存', '✓ Saved');
        } else if (kind === 'studio') {
          await applyStudioSeg(key, val);
        } else if (kind === 'studio-num') {
          const n = Number(val);
          if (Number.isFinite(n)) { patchP({ [key]: n }); flashLocal(); }
        } else if (kind === 'cjk') {
          studioPrefs.setCjkScale(val);
          flashLocal();
        } else if (kind === 'step') {
          const res = await studioPrefs.setStepStreamMode(val);
          const vFail = val === 'verbose' && typeof studioPrefs.getStepStreamMode === 'function' && studioPrefs.getStepStreamMode() !== 'verbose';
          if (isWriteFailed(res) || vFail) flashPartial();
          else flashLocal();
        } else if (kind === 'tier') {
          const curMap = { ...(getP().defaultTierByFamily || {}), [key]: val };
          const grp = PREVIEW_SAMPLE_GROUPS[key];
          const hit = grp?.items.find((it) => it.tier.toLowerCase() === String(val).toLowerCase());
          if (hit) state.fxPreviewSelectedByModel[key] = hit.label;
          patchP({ defaultTierByFamily: curMap });
          flashLocal();
        }
        return;
      }

      const hideRow = target.closest('[data-ms-hide-model]');
      if (hideRow) {
        const name = attr(hideRow, 'data-ms-hide-model');
        if (!name) return;
        const cur = getP();
        const set = new Set(cur.hiddenModels || []);
        const willHide = !set.has(name);
        willHide ? set.add(name) : set.delete(name);
        patchP({ customizeModelList: willHide ? true : cur.customizeModelList, hiddenModels: Array.from(set) });
        flashLocal();
      }
    } finally {
      if (kbCtx) scheduleKbFocus(kbCtx.gen, kbCtx.sel);
    }
  });

  root.addEventListener('input', (e) => {
    const target = e.target;
    if (target?.matches?.('input[data-ms-ap-range]')) {
      const key = attr(target, 'data-ms-ap-range');
      const numVal = Number(target.value);
      if (key && Number.isFinite(numVal)) {
        const valEl = qs(`[data-ms-ap-val="${key}"]`);
        if (valEl) valEl.textContent = `${Math.round(numVal)}${attr(target, 'data-ms-ap-unit') || ''}`;
        appearance?.previewRange?.(key, numVal);
        const pv = qs('[data-ap-preview]');
        if (pv?.style) setAppearanceRangeVar(pv, key, numVal, '--agy-ap-pv-');
      }
      return;
    }
    if (handleRemoteSettingsInput(target, root, { state })) return;
    if (target?.matches?.('[data-ms-ai-input]')) { captureAiDraft(root, state, attr(target, 'data-ms-ai-input')); return; }
    if (!target?.matches?.('[data-ms-codex-input]')) return;
    const key = attr(target, 'data-ms-codex-input');
    const form = ensureCodexForm(state);
    if (key === 'baseUrl') { form.baseUrl = target.value.trim(); form.baseUrlCleared = !form.baseUrl; }
    else if (key === 'apiKey') form.apiKey = target.value;
    state.codexFormDirty = true;
  });

  root.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') { kbFocusGen += 1; return; }
    if (e.key === 'Enter' && e.target?.matches?.('[data-ms-codex-repo-input]')) {
      e.preventDefault();
      qs('[data-ms-action="codex-add-repo"]')?.click();
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey) return;

    const isTab = TAB_NAV_KEYS.has(e.key) && Boolean(e.target?.closest?.('[role="tab"]'));
    const role = isTab ? 'tab' : RADIO_NAV_KEYS.has(e.key) ? 'radio' : '';
    if (!role) return;
    const item = e.target?.closest?.(`[role="${role}"]`);
    const group = item?.closest?.(isTab ? '[role="tablist"]' : '[role="radiogroup"]');
    if (!item || !group || !root.contains(group)) return;
    const items = Array.from(group.querySelectorAll(`[role="${role}"]`)).filter((el) => !el.disabled && !el.hidden);
    const curIdx = items.indexOf(item);
    if (curIdx < 0 || items.length < 2) return;
    const nextEl = items[stepNavIndex(e.key, curIdx, items.length, !isTab)];
    if (!nextEl) return;
    e.preventDefault();
    const stateAttr = isTab ? 'aria-selected' : 'aria-checked';
    if (nextEl === item && attr(item, stateAttr) === 'true') { item.focus?.(); return; }

    const liveSel = buildRadioFocusSelector(nextEl);
    const gen = ++kbFocusGen;
    if (!isTab && nextEl.hasAttribute('data-ms-wp')) {
      const wpId = attr(nextEl, 'data-ms-wp');
      if (wpId) { patchP({ appearanceWallpaper: wpId }); flashToast('✓ 已切换壁纸', '✓ Wallpaper updated'); }
    } else if (!isTab && attr(nextEl, 'data-ms-seg-kind') === 'studio') {
      const k = attr(nextEl, 'data-ms-seg-key');
      const v = attr(nextEl, 'data-ms-seg-val');
      if (k && v !== null) applyStudioSeg(k, v).finally(() => scheduleKbFocus(gen, liveSel));
    } else {
      activeKbClick = { gen, sel: liveSel };
      try { nextEl.click(); } finally { activeKbClick = null; }
    }
    if (nextEl.isConnected) {
      for (const el of items) {
        const on = el === nextEl;
        el.setAttribute(stateAttr, on ? 'true' : 'false');
        if (el.hasAttribute('tabindex')) el.tabIndex = on ? 0 : -1;
      }
      nextEl.focus?.();
    } else if (liveSel) {
      scheduleKbFocus(gen, liveSel);
    }
  });

  root.addEventListener('dragenter', (e) => {
    const z = e.target?.closest?.(AP_DROP_SELECTOR);
    if (!z) return;
    e.preventDefault();
    clearDropZones(z);
    z.classList.add('agy-ap-drop-active');
  });
  root.addEventListener('dragover', (e) => {
    const z = e.target?.closest?.(AP_DROP_SELECTOR);
    if (!z) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    if (!z.classList.contains('agy-ap-drop-active')) { clearDropZones(z); z.classList.add('agy-ap-drop-active'); }
  });
  root.addEventListener('dragleave', (e) => {
    const z = e.target?.closest?.(AP_DROP_SELECTOR);
    if (z && (!e.relatedTarget || !z.contains(e.relatedTarget))) z.classList.remove('agy-ap-drop-active');
  });
  root.addEventListener('dragend', () => clearDropZones());
  root.addEventListener('drop', async (e) => {
    const z = e.target?.closest?.(AP_DROP_SELECTOR);
    if (!z) return;
    e.preventDefault();
    clearDropZones();
    const f = extractTransferFile(e.dataTransfer);
    if (!f) flashToast('仅支持 PNG / JPG / WebP', 'PNG / JPG / WebP only', 'error');
    else await uploadAppearanceFile(f);
  });

  const onDocPaste = async (e) => {
    if (root.isConnected) everConnected = true;
    else if (everConnected) { dispose(); return; }
    if (e.defaultPrevented || e.__agyApPasteHandled || !isAppearanceViewActive(root)) return;
    if (isEditableTarget(e.target) || isEditableTarget(doc?.activeElement)) return;
    const f = extractTransferFile(e.clipboardData, { imageOnly: true });
    if (!f) return;
    e.__agyApPasteHandled = true;
    e.preventDefault();
    await uploadAppearanceFile(f);
  };
  doc?.addEventListener?.('paste', onDocPaste, true);

  function dispose() {
    if (rootDisposed) return;
    rootDisposed = true;
    if (state._eventsRootGen === rootGen) state._eventsRootGen += 1;
    doc?.removeEventListener?.('paste', onDocPaste, true);
    stopRemotePairingTimer(state);
    clearSensitiveSettingsDrafts(state, root);
    clearDropZones();
    delete root.__agyMsDispose;
  }
  root.__agyMsDispose = dispose;

  root.addEventListener('change', async (e) => {
    const target = e.target;
    if (!target) return;
    if (target.matches?.('select[data-ms-host]')) {
      const hostKey = target.getAttribute('data-ms-host');
      const numVal = Number(target.value);
      if (hostKey && Number.isFinite(numVal)) {
        if (isWriteFailed(await studioPrefs.setHostPref(hostKey, numVal))) {
          renderActiveHost(true);
          flashPartial();
        } else flashToast('✓ 已同步宿主配置', '✓ Host preference saved');
      }
      return;
    }
    if (target.matches?.('input[data-ms-ap-range]')) {
      const key = target.getAttribute('data-ms-ap-range');
      const numVal = Number(target.value);
      if (key && Number.isFinite(numVal)) { studioPrefs.patch({ [key]: Math.round(numVal) }); flashLocal(); }
      return;
    }
    if (target.matches?.('input[data-ms-ap-file]')) {
      await uploadAppearanceFile(target.files?.[0]);
      return;
    }
    if (target.matches?.('input[data-ms-file-input]')) {
      const file = target.files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        const prev = studioPrefs.get();
        const res = await studioPrefs.importConfig(parsed);
        if (res?.ok) {
          const after = studioPrefs.get();
          state.fxPreviewSelectedByModel = buildDefaultPreviewSelectionMap(after.defaultTierByFamily);
          renderActiveHost(true);
          const s = await syncChangedPlugins(prev, after, { includeRemovals: true });
          if (s.failed) flashSyncFail();
          else if (isWriteFailed(res)) flashPartial();
          else flashToast('✓ 已导入配置', '✓ Config imported');
        } else flashToast('配置格式无效', 'Invalid config JSON', 'error');
      } catch {
        flashToast('读取配置文件失败', 'Failed to read JSON file', 'error');
      }
    }
  });

  return dispose;
}
