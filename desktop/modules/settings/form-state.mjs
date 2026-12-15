import { callGuidelinesRpc, rpcReady } from '../../core/ui-helpers.mjs';
import { dropAttr, findAll, findOne, readAttr, writeAttr, ATTR_ARIA_CHECKED } from '../../core/dom.mjs';
import { getActiveRouteCid, resolveActiveWorkspacePath, asText, isRecord, isString, readText } from '../../core/env.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';

export const SEL_MS_CODEX_INPUT_API_KEY = '[data-ms-codex-input="apiKey"]';
const AI_FIELDS = ['apiKey', 'model', 'baseUrl'];
const CODEX_ERR = {
  api_key_required: ['请先输入 API Key（尚未保存密钥）', 'Enter an API Key first (no saved key found)'],
  invalid_base_url: ['Base URL 无效（需 https:// 或本机 http://localhost）', 'Invalid Base URL (requires https:// or http://localhost)'],
  invalid_api_key: ['API Key 格式无效（不可含换行或空格）', 'Invalid API Key format (no whitespace/control chars)'],
  invalid_model: ['模型名称格式无效', 'Invalid model name'],
  invalid_provider_id: ['Provider ID 格式无效', 'Invalid provider ID'],
  env_base_url_override: ['环境变量 OPENAI_BASE_URL 覆盖了官方通道，请先取消', 'OPENAI_BASE_URL overrides official transport; unset it first'],
  unsupported_inline_provider_toml: ['config.toml 内联 provider 块格式不受支持', 'Unsupported inline provider syntax in config.toml'],
};

export const qAi = (root, k) => root?.querySelector?.(`[data-ms-ai-input="${k}"]`) || null;
export function loadAppearancePresetsIfNeeded(state, viewName, appearance, onLoaded) {
  if (!state || viewName !== 'appearance-studio' || state.appearanceLoading || !appearance?.loadAllPresets) return;
  const cached = appearance.getCacheState?.();
  if (cached?.loaded || cached?.loading) return;
  state.appearanceLoading = true;
  appearance.loadAllPresets().then(
    (next) => { state.appearanceLoading = false; if (next) { state.appearanceCache = next; onLoaded?.(); } },
    () => { state.appearanceLoading = false; }
  );
}

function loadOnce(state, flagKey, dataKey, callFn, onLoaded) {
  if (!state || state[dataKey] || state[flagKey] || !rpcReady()) return;
  state[flagKey] = true;
  callFn().then(
    (res) => { state[flagKey] = false; if (res?.ok) { state[dataKey] = res; onLoaded?.(); } },
    () => { state[flagKey] = false; }
  );
}

export function loadAiSuggestionsConfigIfNeeded(state, viewName, onLoaded) {
  if (!state || (viewName !== 'workspace' && viewName !== 'workspace-ai-suggestions')) return;
  if (state.aiSuggestionsCfg || state.aiSuggestionsLoading || state._aiCfgPending > 0 || !rpcReady()) return;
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

export function resolveGuidelinesRepoRoot(state) {
  const override = readText(state?.guidelinesRepoOverride);
  return override || resolveActiveWorkspacePath() || '';
}

export function loadWorkingGuidelinesIfNeeded(state, viewName, onLoaded, { force = false } = {}) {
  if (!state || viewName !== 'working-guidelines') return;
  const repoRoot = resolveGuidelinesRepoRoot(state), cascadeId = getActiveRouteCid() || '';
  const loadKey = `${repoRoot}|${cascadeId}`;
  if (!force && (state._guidelinesLoadedKey === loadKey || (state.guidelinesLoading && state._guidelinesLoadingKey === loadKey))) return;
  if (repoRoot && state.guidelinesData?.repoRoot && state.guidelinesData.repoRoot !== repoRoot) { state.guidelinesData = null; }
  if (!desktopRpc.isAvailable?.()) return;
  state.guidelinesLoading = true;
  state._guidelinesLoadingKey = loadKey;
  const seq = (state._guidelinesSeq = (state._guidelinesSeq || 0) + 1);
  callGuidelinesRpc('get', { repoRoot, cascadeId }, { timeoutMs: 8000 }).catch(() => null).then(
    (res) => {
      if (seq !== state._guidelinesSeq) return;
      state.guidelinesLoading = false;
      state._guidelinesLoadingKey = '';
      state._guidelinesLoadedKey = loadKey;
      if (res?.ok) state.guidelinesData = res;
      onLoaded?.();
    }
  );
}

export function buildCodexFormDraft(ch) {
  if (!isRecord(ch)) return null;
  const providerId = ch.providerId && ch.providerId !== 'openai' ? ch.providerId : ch.savedRelayProviderId || 'custom_relay';
  return { authMode: ch.authMode === 'api_key' ? 'api_key' : 'oauth', model: ch.model || 'gpt-6.2-sol', reasoningEffort: ch.reasoningEffort || 'high', providerId, baseUrl: ch.baseUrl || '', apiKey: '' };
}

export function ensureCodexForm(state) {
  if (!state.codexForm) {
    state.codexForm = buildCodexFormDraft(state.codexStatus?.channel) || {
      authMode: state.codexStatus?.isThirdPartyRelay ? 'api_key' : 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high', providerId: 'custom_relay',
      baseUrl: state.codexStatus?.transport?.baseUrl || '', apiKey: '',
    };
  }
  return state.codexForm;
}

export function captureCodexFormInputs(root, state) {
  const form = ensureCodexForm(state);
  const baseEl = findOne(root, '[data-ms-codex-input="baseUrl"]');
  const keyEl = findOne(root, SEL_MS_CODEX_INPUT_API_KEY);
  if (baseEl) { form.baseUrl = baseEl.value.trim(); form.baseUrlCleared = !form.baseUrl; }
  if (keyEl) form.apiKey = keyEl.value;
  return form;
}

export function restoreCodexApiKey(root, state) {
  const key = state?.codexForm?.apiKey;
  const el = key ? findOne(root, SEL_MS_CODEX_INPUT_API_KEY) : null;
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
    for (const el of findAll(root, 'input[type="password"], [data-ms-sensitive="1"], [data-ms-ai-input="apiKey"], [data-ms-codex-input="apiKey"], [data-ms-remote-input="proxyToken"]')) {
      el.value = '';
      dropAttr(el, 'value');
    }
  }
}

export function formatCodexSaveError(errCode, isZh) {
  const hit = CODEX_ERR[errCode];
  if (hit) return isZh ? hit[0] : hit[1];
  return isZh ? '保存渠道配置失败，请检查后重试' : 'Failed to save channel settings. Check inputs and try again.';
}

export function loadCodexStatusIfNeeded(state, viewName, onLoaded, { force = false } = {}) {
  if (!state || (viewName !== 'models' && viewName !== 'models-codex')) return;
  if (!force && (state.codexStatus || state.codexLoading || state._codexRetryPaused)) return;
  if (!rpcReady()) return;
  state._codexRetryPaused = false;
  state.codexLoading = true;
  const reqId = (state._codexLoadId = (state._codexLoadId || 0) + 1);
  const epoch = state._codexEpoch || 0;
  desktopRpc.codex.status({ includeQuota: true, forceRefresh: force }, { timeoutMs: 15000 }).catch(() => null).then(
    (res) => {
      if (reqId !== state._codexLoadId) return;
      state.codexLoading = false;
      if (epoch === (state._codexEpoch || 0) && res?.ok) {
        state.codexStatus = res;
        if (!state.codexFormDirty && res.channel) state.codexForm = buildCodexFormDraft(res.channel);
      } else { state._codexRetryPaused = true; }
      onLoaded?.();
    }
  );
}

export function captureAiDraft(root, state, dirtyField = null) {
  const cur = state?.aiSuggestionsDraft || {}, next = {};
  for (const k of AI_FIELDS) { const el = qAi(root, k); next[k] = el ? el.value : cur[k] ?? ''; }
  if (state) {
    state.aiSuggestionsDraft = next;
    if (dirtyField) {
      state.aiSuggestionsDirty = { ...(state.aiSuggestionsDirty || {}), [dirtyField]: true };
      if (state._aiPostSaveDirty) state._aiPostSaveDirty[dirtyField] = true;
    }
  }
  return next;
}

export function readAiInputs(root, state) {
  const d = state?.aiSuggestionsDraft || {}, out = {};
  for (const k of AI_FIELDS) { const el = qAi(root, k); out[k] = (el ? el.value : asText(d[k])).trim(); }
  return out;
}

export function restoreAiDraft(root, state) {
  if (!root?.querySelector) return;
  const d = state?.aiSuggestionsDraft;
  if (d) {
    for (const k of AI_FIELDS) { const el = qAi(root, k); if (el && isString(d[k]) && el.value !== d[k]) el.value = d[k]; }
    if (isString(d.model)) {
      const m = d.model.trim();
      for (const b of findAll(root, '[data-ms-ai-model-preset]')) {
        writeAttr(b, ATTR_ARIA_CHECKED, readAttr(b, 'data-ms-ai-model-preset') === m ? 'true' : 'false');
      }
    }
  }
  const btn = findOne(root, '[data-ms-action="ai-sugg-test"]');
  if (btn) btn.disabled = Boolean(state?.aiSuggestionsTesting);
}
