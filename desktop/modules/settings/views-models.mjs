/**
 * Pure-DOM Views for AGY Studio Settings -> Models & Tools (L2 + L3 Catalog & Codex).
 */
import {
  actionButton, classDiv, classSpan, ATTR_MS_CODEX_EFFORT, ATTR_MS_CODEX_MODE, ATTR_MS_CODEX_MODEL,
  UI_AGY_MS_INPUT, UI_AGY_MS_INPUT_ROW, UI_AGY_MS_LINK_BTN, UI_AGY_MS_ROW_DESC, UI_AGY_MS_STATUS_LINE,
} from '../../core/dom.mjs';
import { resolveActiveWorkspacePath, asList, isCallable, isFiniteNumber, isString, trimText } from '../../core/env.mjs';
import { fragmentWithDoc, h } from '../../../studio/shared/dom-kit.mjs';
import { DEFAULT_STUDIO_PREFS, isSameRepoAllowlistPath, normalizeRepoAllowlistPath, parseNewChatModelPref } from '../../../studio/shared/prefs-schema.mjs';
import { TIER_NAMES, TIER_ORDER } from './constants.mjs';
import {
  settingsElement, mapLocalizedOptions, renderActionBtn, renderCard, renderDescRow, renderDrillRow,
  renderOptGroup, renderRow, renderRowText, renderSectionL, renderSegBtn, renderSegGroup, renderSegRow,
  renderStackRow, renderSwitchRow, renderTools,
} from './ui-primitives.mjs';

const EFFORT_THEME_OPTIONS = [
  ['auto', '跟随模型', 'Follow model'],
  ['gemini', 'Gemini', 'Gemini'],
  ['claude', 'Claude', 'Claude'],
  ['codex', 'Codex', 'Codex'],
];

const FALLBACK_PLANNER_OPTIONS = [
  { value: 'orchestrator:gemini-4-neon-xhigh', label: 'Orchestrator · Gemini 4 Neon (Extra)' },
  { value: 'orchestrator:gemini-4-carbon-high', label: 'Orchestrator · Gemini 4 Carbon (High)' },
  { value: 'orchestrator:claude-opus-5-5-high', label: 'Orchestrator · Claude Opus 5.5 (High)' },
];

const FALLBACK_DIRECT_OPTIONS = [
  { value: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
  { value: 'gemini-helium-high', label: 'Gemini Helium (High)' },
  { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { value: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (Extra)' },
];

function formatDisplayLabel(label) {
  return trimText(label).replace(/\(\s*XHigh\s*\)/gi, '(Extra)');
}

function buildNewChatModelSelect(prefKey, currentVal, catalog, L, doc) {
  const cur = isString(currentVal) ? trimText(currentVal) : '';
  const seen = new Set(['']);
  const plannerOpts = [];
  for (const opt of asList(catalog?.planners)) {
    const rawId = trimText(opt?.modelId) || trimText(opt?.label);
    if (!rawId) continue;
    const value = /^orchestrator:/i.test(rawId) ? rawId : `orchestrator:${rawId}`;
    if (seen.has(value)) continue;
    seen.add(value);
    plannerOpts.push({ value, label: `Orchestrator · ${formatDisplayLabel(opt?.label || rawId)}` });
  }
  const finalPlanners = plannerOpts.length
    ? plannerOpts
    : FALLBACK_PLANNER_OPTIONS.filter((opt) => {
        if (seen.has(opt.value)) return false;
        seen.add(opt.value);
        return true;
      });

  const directOpts = [];
  for (const fam of asList(catalog?.families)) {
    for (const item of asList(fam?.items)) {
      const value = trimText(item?.modelId) || trimText(item?.label);
      if (!value || seen.has(value)) continue;
      seen.add(value);
      directOpts.push({ value, label: formatDisplayLabel(item?.label || value) });
    }
  }
  const finalDirect = directOpts.length
    ? directOpts
    : FALLBACK_DIRECT_OPTIONS.filter((opt) => {
        if (seen.has(opt.value)) return false;
        seen.add(opt.value);
        return true;
      });

  const makeOpt = (value, label, isSelected = cur === value) =>
    h('option', { value, selected: isSelected, doc }, label);

  const children = [
    makeOpt('', L('跟随系统（不自动切换）', 'Follow host (off)')),
    h('optgroup', { label: L('编排器（Orchestrator）', 'Orchestrator'), doc }, finalPlanners.map((opt) => makeOpt(opt.value, opt.label))),
    h('optgroup', { label: L('单模型', 'Direct model'), doc }, finalDirect.map((opt) => makeOpt(opt.value, opt.label))),
  ];

  if (cur && !seen.has(cur)) {
    const parsed = parseNewChatModelPref(cur);
    const fallbackLabel = parsed.orchestrator
      ? `Orchestrator · ${formatDisplayLabel(parsed.target)}`
      : formatDisplayLabel(parsed.target || cur);
    children.push(makeOpt(cur, fallbackLabel, true));
  }

  return h(
    'select',
    { className: 'agy-ms-select', 'data-ms-studio-select': prefKey, value: cur, doc },
    children
  );
}

export function getHostExecutorSummary(catalog, val, L) {
  if (val && val !== 0) {
    const hit = asList(catalog?.executors).find((entry) => entry.value === val);
    if (hit) return hit.label.replace(/^Gemini\s+(?:v?\d+(?:\.\d+)?\s+)?/i, '');
    return `${L('模型', 'Model')} #${val}`;
  }
  return L('默认执行模型', 'Default execution model');
}

export function getCodexChannelSummary(state, L) {
  const ch = state?.codexStatus?.channel;
  if (!ch) return L('点击配置', 'Configure');
  const modelTag = ch.model || 'gpt-6.2-sol';
  if (ch.authMode === 'api_key') {
    const isRelay = Boolean(ch.baseUrl) || Boolean(state?.codexStatus?.isThirdPartyRelay);
    return isRelay ? L('API Key · 中转', 'API Key · Relay') : `API Key · ${modelTag}`;
  }
  return `OAuth · ${modelTag}`;
}

export function renderCodexStatusRow(state, L, doc) {
  const cs = state?.codexStatus || null;
  const loading = Boolean(state?.codexLoading);
  let badgeTone = 'muted';
  let badgeText = loading ? L('正在检查…', 'Checking…') : L('待检查', 'Not checked');
  let summaryLine = loading
    ? L('正在检查 Codex CLI 与配额…', 'Checking Codex CLI & quota…')
    : L('点击刷新查看 CLI 版本与过去 7 天统计', 'Refresh for CLI version & last 7 days stats');
  if (cs) {
    badgeTone = cs.codexAvailable ? (cs.isThirdPartyRelay ? 'warn' : 'ok') : 'err';
    const prov = cs.provider || cs.transport?.providerId || '';
    const modeLbl = cs.isThirdPartyRelay ? L('中转', 'Relay') : L('直连', 'Direct');
    badgeText = prov ? `${prov} · ${modeLbl}` : modeLbl;
    const cliPart = cs.codexAvailable ? (cs.codexVersion || 'Codex CLI') : L('未检测到 Codex CLI', 'Codex CLI unavailable');
    const oq = cs.officialQuota;
    const tel = cs.telemetry || {};
    if (oq?.available) {
      const pct = (bucket) => (bucket && isFiniteNumber(bucket.remainingPct) ? `${Math.round(bucket.remainingPct)}%` : '—');
      const plan = oq.planType ? ` (${oq.planType})` : '';
      summaryLine = `${cliPart} · ${L(`官方${plan}：5h 剩 ${pct(oq.primary)} · 过去 7 天剩 ${pct(oq.secondary)}`, `Official${plan}: 5h ${pct(oq.primary)} · Last 7 days ${pct(oq.secondary)} left`)}`;
    } else {
      const runs7d = Number(tel.last7dRuns ?? tel.totalRuns ?? 0);
      const usd7d = Number(tel.last7dEstimatedUsd || 0).toFixed(2);
      summaryLine = `${cliPart} · ${L(`过去 7 天：${runs7d} 次 · ~$${usd7d}`, `Last 7 days: ${runs7d} runs · ~$${usd7d}`)}`;
    }
  }
  return renderRow(
    [
      renderRowText(L('Codex CLI 状态与配额', 'Codex CLI status & quota'), summaryLine, doc),
      classSpan(
        h,
        'agy-ms-remote-dev-actions',
        doc,
        h('span', { className: 'agy-ms-remote-pill', 'data-tone': badgeTone, doc }, classSpan(h, 'agy-ms-remote-dot', doc), badgeText),
        actionButton(h, { doc, className: 'agy-ms-btn', 'data-ms-codex-refresh': '1', disabled: loading }, loading ? L('正在检查', 'Checking') : L('刷新', 'Refresh'))
      ),
    ],
    '',
    { 'data-ms-codex-status': '1' },
    doc
  );
}

export function renderL2Models(p = {}, catalog = {}, { studioPrefs, state = {}, L, renderCapsulePreview, doc } = {}) {
  const hostStoreReady = Boolean(studioPrefs?.discoverHostPrefStore?.());
  const execVal = studioPrefs?.getHostPref?.('orchestratorExecutorModel') ?? 0;
  const execOpts = [{ value: 0, label: L('跟随系统默认', 'System default') }, ...asList(catalog?.executors)];
  if (execVal && !execOpts.some((opt) => opt.value === execVal)) {
    execOpts.push({ value: execVal, label: `${L('模型', 'Model')} #${execVal}` });
  }
  const execSelect = h(
    'select',
    { className: 'agy-ms-select', 'data-ms-host': 'orchestratorExecutorModel', disabled: !hostStoreReady, doc },
    execOpts.map((opt) => h('option', { value: String(opt.value), selected: Number(execVal) === Number(opt.value), doc }, opt.label))
  );
  const projectModelVal = p?.newChatProjectModel === undefined ? DEFAULT_STUDIO_PREFS.newChatProjectModel : p.newChatProjectModel;
  const standaloneModelVal = p?.newChatStandaloneModel === undefined ? DEFAULT_STUDIO_PREFS.newChatStandaloneModel : p.newChatStandaloneModel;
  const projectModelSelect = buildNewChatModelSelect('newChatProjectModel', projectModelVal, catalog, L, doc);
  const standaloneModelSelect = buildNewChatModelSelect('newChatStandaloneModel', standaloneModelVal, catalog, L, doc);

  const tierCount = Object.keys(p?.defaultTierByFamily || {}).length;
  const catalogFamilies = asList(catalog?.families);
  const catalogNames = new Set(catalogFamilies.map((fam) => fam.displayName));
  const storedHidden = asList(p?.hiddenModels);
  const activeHidden = catalogNames.size ? storedHidden.filter((name) => catalogNames.has(name)).length : storedHidden.length;
  const hiddenSum = p?.customizeModelList
    ? L(`隐藏 ${activeHidden} 项`, `${activeHidden} hidden`)
    : L('未筛选', 'All shown');
  const catalogSummary = `${L(`已设 ${tierCount} 项`, `${tierCount} tiers`)} · ${hiddenSum}`;

  const pickerOn = p?.modelEffortPicker !== false;
  const previewNode = pickerOn
    ? isCallable(renderCapsulePreview)
      ? renderCapsulePreview(p, doc)
      : p?.showEffortBar
        ? classDiv(h, 'agy-ms-prev-fx-host agy-ms-fx-shadow-host', doc)
        : null
    : null;

  return fragmentWithDoc(
    doc,
    renderSectionL(
      L,
      '模型与选择器',
      'Models & picker',
      [
        renderStackRow(
          L('默认执行模型（Orchestrator）', 'Default execution model (Orchestrator)'),
          L('新开 Orchestrator 对话时执行步骤与子代理所使用的模型', 'Model used for execution steps in new Orchestrator conversations'),
          execSelect,
          doc
        ),
        renderStackRow(
          L('项目内新对话默认模型', 'Default model for project chats'),
          L('在项目内新建对话时自动切换（手动改选后不会覆盖）', 'Auto-selected for new chats inside a project (never overrides manual picks)'),
          projectModelSelect,
          doc
        ),
        renderStackRow(
          L('项目外新对话默认模型', 'Default model for standalone chats'),
          L('在项目外单独新建对话时自动切换（可设为“跟随系统”关闭）', 'Auto-selected for new chats outside any project (set Follow host to disable)'),
          standaloneModelSelect,
          doc
        ),
        renderSwitchRow(
          'modelEffortPicker',
          'studio',
          L('优化模型选择器', 'Enhanced model picker'),
          L('使用分家族胶囊与思考强度条替代原生选择器', 'Replaces the native picker with grouped families and an effort bar'),
          pickerOn,
          doc
        ),
        ...(pickerOn
          ? [
              renderSwitchRow(
                'showEffortBar',
                'studio',
                L('显示思考强度条', 'Show effort bar'),
                L('菜单顶部显示思考强度滑块与 Orchestrator 开关', 'Shows effort slider & Orchestrator toggle in menu'),
                Boolean(p?.showEffortBar),
                doc
              ),
              renderOptGroup(
                'effortTheme',
                L('思考条样式', 'Effort bar theme'),
                mapLocalizedOptions(L, EFFORT_THEME_OPTIONS),
                p?.effortTheme || 'auto',
                4,
                false,
                doc
              ),
              previewNode,
            ]
          : []),
        renderDrillRow(
          'models-catalog',
          L('模型目录', 'Model Catalog'),
          L('按家族设置默认思考档位、隐藏不常用模型', 'Default tier by family & hide unused models'),
          catalogSummary,
          doc
        ),
      ],
      '',
      doc
    ),
    renderSectionL(
      L,
      'Codex 集成',
      'Codex integration',
      [
        renderSwitchRow(
          'codexPluginEnabled',
          'studio',
          L('启用 Codex 集成', 'Enable Codex integration'),
          L('默认关闭；复用本机 Codex 登录进行只读审查', 'Off by default; reuses local Codex sign-in for read-only reviews'),
          Boolean(p?.codexPluginEnabled),
          doc
        ),
        p?.codexPluginEnabled || p?.codexExecEnabled
          ? renderSwitchRow(
              'codexExecEnabled',
              'studio',
              L('允许 Codex 在独立工作树中编辑', 'Allow Codex edits in isolated worktrees'),
              p?.codexPluginEnabled
                ? L('仅在独立工作树中运行并核对文件范围', 'Runs only in isolated worktrees with file-scope checks')
                : L('需先启用 Codex 集成才会生效', 'Requires Codex integration to be enabled'),
              Boolean(p?.codexExecEnabled),
              doc
            )
          : null,
        renderCodexStatusRow(state, L, doc),
        renderDrillRow(
          'models-codex',
          L('Codex 连接与中转', 'Codex Connection & Relay'),
          L('登录方式、默认模型、推理强度与中转仓库权限', 'Sign-in method, default model, reasoning effort & relay repos'),
          getCodexChannelSummary(state, L),
          doc
        ),
      ],
      '',
      doc
    ),
    renderSectionL(
      L,
      'MCP 服务器',
      'MCP Servers',
      [
        renderDescRow(L('查看并管理已配置的 MCP 服务器，或点击触发刷新。', 'Open Customizations -> MCP Servers to inspect servers or refresh.'), doc),
        renderTools(
          [renderActionBtn('open-mcp-servers', L('打开 MCP 服务器与刷新', 'Open MCP servers & refresh'), '', {}, doc)],
          { style: { borderTop: '1px solid var(--ms-border)' } },
          doc
        ),
      ],
      '',
      doc
    )
  );
}

export function renderL3ModelsCatalog(p = {}, catalog = {}, { L, doc } = {}) {
  const allFamilies = asList(catalog?.families);
  const multiFamilies = allFamilies.filter((fam) => fam.isMultiTier);
  const tierMap = p?.defaultTierByFamily || {};
  const tierContent = multiFamilies.length
    ? [
        renderTools(
          [
            classSpan(h, UI_AGY_MS_ROW_DESC, doc, L('切换模型家族时的默认思考强度', 'Initial effort tier when switching model family')),
            renderActionBtn('reset-tiers', L('恢复推荐', 'Reset'), '', { style: { marginLeft: 'auto' } }, doc),
          ],
          { style: { borderBottom: '1px solid var(--ms-border)', background: 'var(--ms-subtle)' } },
          doc
        ),
        ...multiFamilies.map((fam) => {
          const seenTiers = new Set(asList(fam.items).map((item) => item.tier).filter(Boolean));
          const tiers = TIER_ORDER.filter((tier) => seenTiers.has(tier));
          const curTier =
            (isString(tierMap[fam.name]) && seenTiers.has(tierMap[fam.name].toLowerCase()) ? tierMap[fam.name].toLowerCase() : '') ||
            (/\bneon\b/i.test(fam.name) && seenTiers.has('high') ? 'high' : seenTiers.has('medium') ? 'medium' : tiers[0]);
          return renderSegRow(fam.name, 'tier', fam.name, '', tiers.map((tier) => [tier, TIER_NAMES[tier] || tier]), curTier, true, doc);
        }),
      ]
    : [renderDescRow(L('暂无模型目录，请先打开任意对话视图。', 'No model catalog cached yet. Open any chat first.'), doc)];

  const hiddenSet = new Set(asList(p?.hiddenModels));
  const activeCount = allFamilies.filter((fam) => hiddenSet.has(fam.displayName)).length;
  const listNodes = allFamilies.length
    ? allFamilies.map((fam) => {
        const key = fam.displayName;
        const isHidden = hiddenSet.has(key);
        return actionButton(
          h,
          { doc, className: 'agy-ms-model-item', 'data-ms-hide-model': key, 'aria-pressed': isHidden ? 'true' : 'false' },
          h('span', { style: { minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, doc }, key),
          classSpan(h, 'agy-ms-model-badge', doc, isHidden ? (p?.customizeModelList ? L('已隐藏', 'Hidden') : L('已勾选', 'Selected')) : L('显示中', 'Visible'))
        );
      })
    : [renderDescRow(L('暂无模型目录，请先打开任意对话视图。', 'No model list cached yet. Open any chat first.'), doc)];
  const toolbarText = p?.customizeModelList
    ? L(`已隐藏 ${activeCount} / ${allFamilies.length}`, `Hidden ${activeCount} / ${allFamilies.length}`)
    : L(`未启用筛选（已选 ${activeCount} / ${allFamilies.length}）`, `Filter off (${activeCount} / ${allFamilies.length} selected)`);

  return fragmentWithDoc(
    doc,
    renderSectionL(L, '按家族默认思考档位', 'Default tier by family', tierContent, '', doc),
    renderSectionL(
      L,
      '隐藏不常用模型',
      'Hide unused models',
      [
        renderSwitchRow(
          'customizeModelList',
          'studio',
          L('启用隐藏模型筛选', 'Enable model hiding'),
          L('关闭后暂时显示全部模型，保留勾选记录', 'Show all models while keeping selections'),
          Boolean(p?.customizeModelList),
          doc
        ),
        classDiv(
          h,
          'agy-ms-toolbar',
          doc,
          h('span', { className: UI_AGY_MS_ROW_DESC, style: { margin: '0' }, doc }, toolbarText),
          actionButton(h, { className: UI_AGY_MS_LINK_BTN, 'data-ms-action': 'show-all-models', doc }, L('全部显示', 'Show all'))
        ),
        ...listNodes,
      ],
      '',
      doc
    )
  );
}

function resolveCodexFormState(state) {
  const cs = state?.codexStatus || null;
  const ch = cs?.channel || null;
  const form = state?.codexForm || null;
  return {
    authMode: form?.authMode || ch?.authMode || (cs?.isThirdPartyRelay ? 'api_key' : 'oauth'),
    model: form?.model || ch?.model || 'gpt-6.2-sol',
    reasoningEffort: form?.reasoningEffort || ch?.reasoningEffort || 'high',
    baseUrl: form?.baseUrl !== undefined ? form.baseUrl : (ch ? (ch.baseUrl || '') : (cs?.transport?.baseUrl || '')),
    apiKey: form?.apiKey !== undefined ? form.apiKey : '',
    providerId: form?.providerId || (ch?.providerId && ch.providerId !== 'openai' ? ch.providerId : ch?.savedRelayProviderId || 'custom_relay'),
    savedRelayBaseUrl: trimText(ch?.savedRelayBaseUrl),
    hasOauthCredential: Boolean(ch?.hasOauthCredential),
    hasApiKeyCredential: Boolean(ch?.hasApiKeyCredential),
  };
}

function renderCodexChannelConfigRows(state, L, doc) {
  const div = settingsElement(doc, 'div');
  const btn = (action, label, attrs = {}) => renderActionBtn(action, label, '', attrs, doc);
  const hintBar = (prefix, code, action, btnLbl) =>
    div('agy-ms-remote-tunnel-hint', h('span', { doc }, prefix, h('code', { doc }, code)), btn(action, btnLbl));
  const cfg = resolveCodexFormState(state);
  const msg = state?.codexConfigMsg || null;
  const msgText = isString(msg) ? msg : msg?.text || '';
  const msgEl = msgText
    ? div({ className: UI_AGY_MS_STATUS_LINE, 'data-tone': (typeof msg === 'object' && msg?.tone) || 'muted', 'data-ms-codex-msg': '1' }, msgText)
    : null;

  const mkSegRow = (title, desc, attr, opts, cur, stack = false, rowAttrs = {}) =>
    renderRow(
      [renderRowText(title, desc, doc), renderSegGroup(title, opts.map(([val, lbl]) => renderSegBtn({ role: 'radio', [attr]: val }, lbl, cur === val, doc)), stack, 'radiogroup', doc)],
      stack ? 'is-stack' : '',
      rowAttrs,
      doc
    );
  const authModeRow = mkSegRow(
    L('登录方式', 'Sign-in method'),
    L('切换方式时，各自已保存的凭据独立保留', 'Switching preserves each saved credential separately'),
    ATTR_MS_CODEX_MODE,
    [['oauth', L('官方 OAuth (Plus/Pro)', 'Official OAuth (Plus/Pro)')], ['api_key', L('API Key / 中转', 'API Key / Relay')]],
    cfg.authMode,
    true,
    { 'data-ms-codex-channel': '1' }
  );
  const modelRow = mkSegRow(L('默认模型', 'Default model'), '', ATTR_MS_CODEX_MODEL, [['gpt-6.2-sol', 'gpt-6.2-sol'], ['gpt-6.2-astra', 'gpt-6.2-astra']], cfg.model);
  const effortRow = mkSegRow(L('推理强度', 'Reasoning effort'), '', ATTR_MS_CODEX_EFFORT, [['low', 'Low'], ['medium', 'Med'], ['high', 'High'], ['xhigh', 'XHigh']], cfg.reasoningEffort);
  const saveBtn = btn('codex-save-config', L('保存配置', 'Save'), { disabled: Boolean(state?.codexConfigSaving) });
  const colStyle = { style: { display: 'flex', flexDirection: 'column', gap: '8px' } };
  const toolsPad = { style: { padding: '2px 0 0' } };
  let modeDetailRow;
  if (cfg.authMode === 'oauth') {
    const oauthReady = cfg.hasOauthCredential;
    const loginUrl = state?.codexLoginUrl && /^https:\/\//i.test(state.codexLoginUrl) ? state.codexLoginUrl : '';
    modeDetailRow = renderStackRow(
      L('官方 ChatGPT OAuth', 'Official ChatGPT OAuth'),
      L('使用 ChatGPT Plus / Pro 账号授权', 'Authorize with your ChatGPT Plus or Pro account'),
      div(
        colStyle,
        div({ className: UI_AGY_MS_STATUS_LINE, 'data-tone': oauthReady ? 'ok' : 'muted', 'data-ms-codex-oauth-status': oauthReady ? 'ready' : 'pending' }, oauthReady ? L('登录状态：已就绪', 'Status: Ready') : L('登录状态：需点击登录', 'Status: Sign in required')),
        loginUrl ? hintBar([L('授权链接', 'URL'), ': '], loginUrl, 'codex-open-login-url', L('打开', 'Open')) : null,
        renderTools([btn('codex-oauth-login', L('官方 OAuth 登录', 'Sign in with OAuth'), { disabled: Boolean(state?.codexLoginBusy) }), saveBtn], toolsPad, doc),
        msgEl
      ),
      doc
    );
  } else {
    const apiKeyInput = h('input', {
      doc, type: 'password', className: UI_AGY_MS_INPUT, 'data-ms-codex-input': 'apiKey', 'data-ms-sensitive': '1', autocomplete: 'off', spellcheck: 'false',
      placeholder: cfg.hasApiKeyCredential ? L('已保存密钥（留空保留现有密钥）', 'Key saved (leave blank to keep)') : L('输入 sk-... 密钥', 'Enter sk-... key'),
    });
    if (cfg.apiKey) apiKeyInput.value = cfg.apiKey;
    modeDetailRow = renderStackRow(
      L('API Key 与中转地址', 'API key & relay'),
      L('凭据保存在本机，不会随设置导出', 'Stored on this computer; excluded from exports'),
      div(
        colStyle,
        div(
          UI_AGY_MS_INPUT_ROW,
          h('input', {
            doc, type: 'text', className: UI_AGY_MS_INPUT, 'data-ms-codex-input': 'baseUrl', value: cfg.baseUrl, autocomplete: 'off', spellcheck: 'false',
            placeholder: L('留空走官方 API，或填中转地址 https://.../v1', 'Leave blank for official API, or enter https://.../v1'),
          })
        ),
        !trimText(cfg.baseUrl) && cfg.savedRelayBaseUrl
          ? hintBar(L('已存地址：', 'Saved URL: '), cfg.savedRelayBaseUrl, 'codex-fill-saved-relay', L('填入', 'Use'))
          : null,
        div(UI_AGY_MS_INPUT_ROW, apiKeyInput),
        renderTools([saveBtn], toolsPad, doc),
        msgEl
      ),
      doc
    );
  }
  return [authModeRow, modelRow, effortRow, modeDetailRow];
}

export function renderL3Codex(p, { state, L, activeRepoPath, doc } = {}) {
  const relayRepos = asList(p?.codexRelayAllowedRepos);
  const currentRepo = normalizeRepoAllowlistPath(isString(activeRepoPath) ? activeRepoPath : resolveActiveWorkspacePath());
  const isCurrentAllowed = Boolean(currentRepo && relayRepos.some((repo) => isSameRepoAllowlistPath(repo, currentRepo)));
  const relaySummary = relayRepos.length
    ? relayRepos.flatMap((repo, idx) => [
        idx > 0 ? ' · ' : null,
        h('code', { doc }, repo),
        ' ',
        actionButton(h, { doc, className: UI_AGY_MS_LINK_BTN, 'data-ms-codex-remove-repo': repo, 'aria-label': L(`移除 ${repo}`, `Remove ${repo}`) }, '×'),
      ])
    : L('未添加（官方接口无需配置）', 'None added (not needed for official API)');
  const relayControlEl = classDiv(
    h,
    UI_AGY_MS_INPUT_ROW,
    doc,
    currentRepo
      ? [
          renderActionBtn('codex-toggle-current-repo', isCurrentAllowed ? L('移除当前仓库', 'Remove current repo') : L('允许当前仓库', 'Allow current repo'), isCurrentAllowed ? 'is-danger' : '', { 'data-ms-repo': currentRepo }, doc),
          classSpan(h, UI_AGY_MS_ROW_DESC, doc, currentRepo),
        ]
      : [
          h('input', { doc, type: 'text', className: UI_AGY_MS_INPUT, 'data-ms-codex-repo-input': '1', spellcheck: 'false', placeholder: L('输入仓库路径，如 ~/repo 或 C:\\repo', 'Repo path, e.g. ~/repo or C:\\repo') }),
          renderActionBtn('codex-add-repo', L('添加', 'Add'), '', {}, doc),
        ]
  );

  return fragmentWithDoc(
    doc,
    renderSectionL(L, '连接与登录', 'Connection & sign-in', renderCodexChannelConfigRows(state, L, doc), '', doc),
    renderSectionL(L, '中转仓库权限', 'Relay access', renderStackRow(L('允许使用中转服务的仓库', 'Repositories allowed to use the relay'), relaySummary, relayControlEl, doc), '', doc)
  );
}
