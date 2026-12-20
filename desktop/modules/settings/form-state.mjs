import { rpcReady } from '../../core/ui-helpers.mjs';
import { dropAttr, findAll, findOne, readAttr, writeAttr, ATTR_ARIA_CHECKED } from '../../core/dom.mjs';
import { asText, isRecord, isString } from '../../core/env.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';

export const SEL_MS_CODEX_INPUT_API_KEY = '[data-ms-codex-input="apiKey"]';
export const SEL_MS_GLM_INPUT_API_KEY = '[data-ms-glm-input="apiKey"]';
export const DEFAULT_GLM_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';
export const DEFAULT_GLM_MODEL = 'glm-4.7';
const CODEX_ERR = {
  api_key_required: ['请先输入 API Key（尚未保存密钥）', 'Enter an API Key first (no saved key found)'],
  invalid_base_url: ['Base URL 无效（需 https:// 或本机 http://localhost）', 'Invalid Base URL (requires https:// or http://localhost)'],
  invalid_api_key: ['API Key 格式无效（不可含换行或空格）', 'Invalid API Key format (no whitespace/control chars)'],
  invalid_model: ['模型名称格式无效', 'Invalid model name'],
  invalid_provider_id: ['Provider ID 格式无效', 'Invalid provider ID'],
  env_base_url_override: ['环境变量 OPENAI_BASE_URL 覆盖了官方通道，请先取消', 'OPENAI_BASE_URL overrides official transport; unset it first'],
  unsupported_inline_provider_toml: ['config.toml 内联 provider 块格式不受支持', 'Unsupported inline provider syntax in config.toml'],
};
const GLM_ERR = {
  api_key_required: ['请先输入 API Key', 'Enter an API Key first'],
  invalid_base_url: ['Base URL 无效（需 https:// 或本机 http://localhost）', 'Invalid Base URL (requires https:// or http://localhost)'],
  invalid_api_key: ['API Key 格式无效（不可含换行或空格）', 'Invalid API Key format (no whitespace/control chars)'],
  invalid_model: ['模型名称格式无效', 'Invalid model name'],
  auth_failed: ['API Key 鉴权失败，请检查密钥与权限', 'API key authentication failed; check key and permissions'],
  glm_http_error: ['接口返回错误，请检查 Base URL、模型名与 API Key', 'Endpoint returned an error; check Base URL, model, and API key'],
  network_error: ['连接接口失败，请检查网络或接口地址', 'Failed to reach endpoint; check network or Base URL'],
  glm_network_error: ['连接接口失败，请检查网络或接口地址', 'Failed to reach endpoint; check network or Base URL'],
  network_timeout: ['连接接口超时，请稍后重试', 'Endpoint request timed out'],
  glm_timeout: ['连接接口超时，请稍后重试', 'Endpoint request timed out'],
};

export function loadAppearancePresetsIfNeeded(state, viewName, appearance, onLoaded) {
  if (!state || (viewName !== 'appearance-wallpaper' && viewName !== 'appearance-studio') || state.appearanceLoading || !appearance?.loadAllPresets) return;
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

export function loadGitWorkflowStatusIfNeeded(state, viewName, onLoaded) {
  if (viewName === 'rules' || viewName === 'rules-git-repos' || viewName === 'workspace' || viewName === 'workspace-git-workflow') {
    loadOnce(state, 'gitWorkflowLoading', 'gitWorkflowStatus', () => desktopRpc.git.policy.get(), onLoaded);
  }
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

export function buildGlmFormDraft(cfg) {
  if (!isRecord(cfg)) return { baseUrl: DEFAULT_GLM_BASE_URL, model: DEFAULT_GLM_MODEL, apiKey: '' };
  return {
    baseUrl: asText(cfg.baseUrl).trim() || DEFAULT_GLM_BASE_URL,
    model: asText(cfg.model).trim() || DEFAULT_GLM_MODEL,
    apiKey: '',
  };
}

export function ensureGlmForm(state) {
  if (!state.glmForm) state.glmForm = buildGlmFormDraft(state.glmConfig);
  return state.glmForm;
}

export function captureGlmFormInputs(root, state) {
  const form = ensureGlmForm(state);
  const baseEl = findOne(root, '[data-ms-glm-input="baseUrl"]');
  const modelEl = findOne(root, '[data-ms-glm-input="model"]');
  const keyEl = findOne(root, SEL_MS_GLM_INPUT_API_KEY);
  if (baseEl) form.baseUrl = baseEl.value.trim();
  if (modelEl) form.model = modelEl.value.trim();
  if (keyEl) form.apiKey = keyEl.value;
  return form;
}

export function restoreGlmApiKey(root, state) {
  const key = state?.glmForm?.apiKey;
  const el = key ? findOne(root, SEL_MS_GLM_INPUT_API_KEY) : null;
  if (el && el.value !== key) el.value = key;
}

export function clearSensitiveSettingsDrafts(state, root = null) {
  if (state) {
    state._formGen = (state._formGen || 0) + 1;
    state.codexForm = null;
    state.codexFormDirty = false;
    state.codexConfigSaving = false;
    state.codexLoginBusy = false;
    state.codexConfigMsg = null;
    state._codexRetryPaused = false;
    state.glmForm = null;
    state.glmFormDirty = false;
    state.glmConfigSaving = false;
    state.glmConfigTesting = false;
    state.glmConfigMsg = null;
    state._glmRetryPaused = false;
  }
  if (root?.querySelectorAll) {
    for (const el of findAll(root, 'input[type="password"], [data-ms-sensitive="1"], [data-ms-codex-input="apiKey"], [data-ms-glm-input="apiKey"], [data-ms-remote-input="proxyToken"]')) {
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

export function formatGlmError(errCode, isZh, detail = '') {
  const hit = GLM_ERR[errCode];
  const base = hit ? (isZh ? hit[0] : hit[1]) : (isZh ? '操作失败，请检查接口配置后重试' : 'Request failed. Check API settings and try again.');
  const extra = asText(detail).trim();
  return extra && (/^(?:http_|glm_http_error|network_error|glm_network_error|auth_failed)/.test(String(errCode || ''))) ? `${base} (${extra.slice(0, 120)})` : base;
}

export function loadGlmConfigIfNeeded(state, viewName, onLoaded, { force = false } = {}) {
  if (!state || viewName !== 'automation') return;
  if (!force && (state.glmConfig || state.glmLoading || state._glmRetryPaused)) return;
  if (!rpcReady()) return;
  state._glmRetryPaused = false;
  state.glmLoading = true;
  const reqId = (state._glmLoadId = (state._glmLoadId || 0) + 1);
  const epoch = state._glmEpoch || 0;
  desktopRpc.opus.glmConfig.get({}, { timeoutMs: 4000 }).catch(() => null).then((res) => {
    if (reqId !== state._glmLoadId) return;
    state.glmLoading = false;
    if (epoch === (state._glmEpoch || 0) && res?.ok) {
      state.glmConfig = res;
      if (!state.glmFormDirty) state.glmForm = buildGlmFormDraft(res);
    } else { state._glmRetryPaused = true; }
    onLoaded?.();
  });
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
