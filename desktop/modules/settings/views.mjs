/**
 * Pure-DOM View Entrypoints & Orchestration Helpers for AGY Studio Settings (L1 Overview -> L2/L3 Drill-down Pages).
 */
import { actionButton, classDiv, classSpan, UI_AGY_MS_ROW_DESC, UI_AGY_MS_ROW_TEXT, UI_AGY_MS_ROW_TITLE } from '../../core/dom.mjs';
import { asList, isCallable, isString } from '../../core/env.mjs';
import {
  settingsElement, SHARED_3D_TAIL, mapLocalizedOptions, percentOptions, pickReviewModel, renderActionBtn, renderCard,
  renderDescRow, renderDrillRow, renderOptGroup, renderSectionL, renderSegRow, renderSegRowL, renderStackRow,
  renderSwitchList, renderSwitchRow, renderToolbar, renderTools,
} from './ui-primitives.mjs';
import { fragmentWithDoc, h } from '../../../studio/shared/dom-kit.mjs';
import { TIER_NAMES, TIER_ORDER, createBackIcon, createCategoryIcon, createChevRightIcon, createCloseIcon } from './constants.mjs';
import { getRemoteL1Summary, renderL2Remote } from './remote-view.mjs';
import { renderUpdateCard } from './update-view.mjs';
import {
  formatCompactionSummary, formatReviewSummary, formatReviewerLabel, renderAutonomyProfileSection, renderCodexStatusRow,
  renderL3AutoCompact, renderL3Codex, renderL3OpusGate,
} from './views-autonomy.mjs';
import { renderL2Workspace, renderL3AiSuggestions, renderL3GitWorkflow } from './views-workspace.mjs';
import { getAppearanceEntrySummary, renderL3AppearanceStudio } from './views-appearance.mjs';
import { formatWorkingGuidelinesSummary, renderL2WorkingGuidelines } from './views-guidelines.mjs';

export {
  renderAutonomyProfileSection, renderCodexStatusRow, renderDrillRow, renderL2WorkingGuidelines,
  renderL2Workspace, renderL3AiSuggestions, renderL3AppearanceStudio, renderL3AutoCompact, renderL3Codex,
  renderL3GitWorkflow, renderL3OpusGate, renderOptGroup, renderSegRow, renderSwitchRow,
};

const PARENT_AGY = ['AGY Studio 设置', 'AGY Studio'], PARENT_MODELS = ['模型与协同', 'Models & Agents'];
const PARENT_STREAM = ['对话与步骤', 'Conversation and steps'], PARENT_WORKSPACE = ['工作区与面板', 'Workspace & Panels'];
const PARENT_APPEARANCE = ['语言与外观', 'Language & Appearance'];

const STEP_MODE_OPTIONS = [ ['compact', '紧凑折叠', 'Compact'], ['inline', '保留简报', 'Inline briefs'], ['verbose', '全量详细', 'Verbose']];
const MOTION_OPTIONS = [['full', '完整', 'Full'], ['reduced', '精简', 'Reduced'], ['off', '关闭', 'Off']];
const optionLabel = (opts, val, L) => { const hit = opts.find((o) => o[0] === val) || opts[0]; return L(hit[1], hit[2]); };

const VIEW_META = {
  l1: ['AGY Studio 设置', 'AGY Studio Settings'],
  'working-guidelines': ['工作规范', 'Working guidelines', ...PARENT_AGY],
  models: ['模型与协同', 'Models & Agents', ...PARENT_AGY],
  'models-opus-gate': ['审查设置', 'Review Settings', ...PARENT_MODELS],
  'models-codex': ['GPT / Codex 连接与登录', 'GPT / Codex Connection & Sign-in', ...PARENT_MODELS],
  'models-tiers': ['默认思考档位', 'Default Tier by Family', ...PARENT_MODELS],
  'models-hidden': ['隐藏不常用模型', 'Hidden Models', ...PARENT_MODELS],
  'models-theme': ['胶囊与思考条样式', 'Capsule & Effort Bar UI', ...PARENT_MODELS],
  stream: ['对话与步骤', 'Conversation and steps', ...PARENT_AGY],
  'stream-auto-compact': ['上下文压缩', 'Context Compaction', ...PARENT_STREAM],
  workspace: ['工作区与面板', 'Workspace & Panels', ...PARENT_AGY],
  'workspace-ai-suggestions': ['AI 对话建议', 'AI Chat Suggestions', ...PARENT_WORKSPACE],
  'workspace-git-workflow': ['Git 工作流', 'Git Workflow', ...PARENT_WORKSPACE],
  remote: ['远程控制', 'Remote Control', ...PARENT_AGY],
  appearance: ['语言与外观', 'Language & Appearance', ...PARENT_AGY],
  'appearance-studio': ['桌面外观定制', 'Desktop Appearance', ...PARENT_APPEARANCE],
};

export function getHostExecutorSummary(catalog, val, L) {
  if (val && val !== 0) {
    const hit = asList(catalog?.executors).find((e) => e.value === val);
    if (hit) return hit.label.replace(/^Gemini\s+\d+(?:\.\d+)?\s+/i, '');
    return `${L('模型', 'Model')} #${val}`;
  }
  return L('默认执行模型', 'Default execution model');
}

export function getViewMeta(view, L, parentView = '') {
  const m = VIEW_META[view] || VIEW_META.l1;
  if (parentView && VIEW_META[parentView]) {
    const pm = VIEW_META[parentView];
    return { title: L(m[0], m[1]), parent: L(pm[0], pm[1]) };
  }
  return { title: L(m[0], m[1]), parent: m[2] ? L(m[2], m[3]) : '' };
}

export function renderL1(p, base, catalog, { studioPrefs, state, L, doc }) {
  const span = settingsElement(doc, 'span', true);
  const btn = (a, lbl, cls = '', attrs = {}) => renderActionBtn(a, lbl, cls, attrs, doc);
  const execVal = studioPrefs.getHostPref('orchestratorExecutorModel');
  const modelsSummary = `${formatReviewerLabel(pickReviewModel(p), L)} · ${getHostExecutorSummary(catalog, execVal, L)}`;
  const stepMode = studioPrefs.getStepStreamMode();
  const streamSummary = `${p.hideThinkingProse !== false ? L('隐藏思考内容', 'Thinking hidden') : L('显示思考内容', 'Thinking shown')} · ${optionLabel(STEP_MODE_OPTIONS, stepMode, L)}`;
  const wsSummary = `${p.overviewUsageEnabled ? L('用量开', 'Usage on') : L('用量关', 'Usage off')} · ${
    base.modules?.claudeUxHideSidebarProjects === true
      ? L('最近对话', 'Recents')
      : p.sidebarProjectCapEnabled !== false
        ? L(`上限 ${p.sidebarProjectMaxPerProject || '∞'}/${p.sidebarProjectMaxTotal || '∞'}`, `Cap ${p.sidebarProjectMaxPerProject || '∞'}/${p.sidebarProjectMaxTotal || '∞'}`)
        : L('原生分组', 'Native')
  }`;
  const wpSummary = p.appearanceWallpaper && p.appearanceWallpaper !== 'none' ? L('壁纸开', 'Wallpaper') : optionLabel(MOTION_OPTIONS, p.motionLevel, L);
  const appSummary = `${base.modules?.i18n ? '中文' : 'EN'} · ${base.cjkFontScale || '95'}% · ${wpSummary}`;
  const guidelinesSummary = formatWorkingGuidelinesSummary(p, L);
  const cats = [
    ['working-guidelines', L('工作规范', 'Working guidelines'), L('三层规则树、项目备忘、行为准则与 Git 保护', '3-layer rule tree, project memory, conduct & Git protection'), guidelinesSummary],
    ['models', L(...PARENT_MODELS), L('审查、Codex 集成、默认档位与选择器', 'Review, Codex integration, tiers & picker'), modelsSummary],
    ['stream', L(...PARENT_STREAM), L('思考内容、工具详情、任务计划与压缩', 'Thinking, tool details, task plan & compaction'), streamSummary],
    ['workspace', L(...PARENT_WORKSPACE), L('用量、侧栏、项目工作区与 Git 工作流', 'Usage, sidebar, projects & Git workflow'), wsSummary],
    ['remote', L(VIEW_META.remote[0], VIEW_META.remote[1]), L('本机网关、远程通道、配对与设备', 'Gateway, tunnel, pairing & devices'), getRemoteL1Summary(state, L)],
    ['appearance', L(...PARENT_APPEARANCE), L('壁纸、强调色、简体中文、字号与动效', 'Wallpaper, accent, Chinese UI, scale & motion'), appSummary],
  ];

  const catButtons = cats.map(([id, title, desc, sum]) =>
    actionButton(h, { className: 'agy-ms-cat', 'data-ms-nav': id, doc },
      span(
        'agy-ms-cat-main', span('agy-ms-cat-ico', createCategoryIcon(id, doc)),
        span(
          UI_AGY_MS_ROW_TEXT,
          span({ className: UI_AGY_MS_ROW_TITLE, style: { display: 'block' } }, title),
          span({ className: UI_AGY_MS_ROW_DESC, style: { display: 'block' } }, desc)
        )
      ),
      span('agy-ms-drill-end', span('agy-ms-summary', sum), createChevRightIcon(doc))
    )
  );

  const resetConfirm = state.resetArmed
    ? classDiv(h, 'agy-ms-reset-confirm', doc,
        span('', L('确认恢复 AGY Studio 设置、外观与步骤显示为默认？（外部密钥保留）', 'Reset AGY Studio preferences, appearance & step display? Saved keys are kept.')),
        span({ style: { display: 'inline-flex', gap: '6px', flexShrink: '0' } }, btn('reset-cancel', L('取消', 'Cancel')), btn('reset-confirm', L('确认重置', 'Confirm Reset'), 'is-danger-solid'))
      )
    : null;
  const ver = state?.updateVersionInfo?.local?.version, verLabel = ver && ver !== '0.0.0' ? ` v${ver}` : '';
  return fragmentWithDoc(
    doc, renderAutonomyProfileSection(p, { state, L, doc }),
    renderSectionL(L, '功能模块', 'Modules', catButtons, '', doc),
    renderSectionL(
      L, '配置管理', 'Configuration',
      renderTools(
        [
          btn('export', L('导出配置', 'Export JSON')), btn('import', L('导入配置', 'Import JSON')),
          btn('reset-arm', L('恢复默认', 'Reset Defaults'), 'is-danger', { style: { marginLeft: 'auto' } }),
          h('input', { type: 'file', 'data-ms-file-input': true, accept: 'application/json,.json', hidden: true, doc }),
          resetConfirm,
        ],
        {}, doc
      ),
      '', doc
    ),
    renderUpdateCard(state, L, doc),
    classDiv(h, 'agy-ms-foot-meta', doc, span('', `AGY Studio${verLabel}`),
      span('', L('常规设置自动保存，表单与部分规范需保存或重启生效', 'General preferences save automatically; some forms and rules apply after save or restart'))
    )
  );
}

function getCodexChannelSummary(state, L) {
  const ch = state?.codexStatus?.channel;
  if (!ch) return L('点击配置', 'Configure');
  const modelTag = ch.model || 'gpt-6.2-sol';
  if (ch.authMode === 'api_key') {
    const isRelay = Boolean(ch.baseUrl) || Boolean(state?.codexStatus?.isThirdPartyRelay);
    return isRelay ? L('API Key · 中转', 'API Key · Relay') : `API Key · ${modelTag}`;
  }
  return `OAuth · ${modelTag}`;
}

export function renderL2Models(p, catalog, { studioPrefs, state, L, doc }) {
  const hostStoreReady = Boolean(studioPrefs.discoverHostPrefStore());
  const execVal = studioPrefs.getHostPref('orchestratorExecutorModel') ?? 0;
  const execOpts = [{ value: 0, label: L('跟随系统默认', 'System default') }, ...catalog.executors];
  if (execVal && !execOpts.some((o) => o.value === execVal)) {
    execOpts.push({ value: execVal, label: `${L('模型', 'Model')} #${execVal}` });
  }
  const tierCount = Object.keys(p.defaultTierByFamily || {}).length;
  const catalogNames = new Set((catalog.families || []).map((f) => f.displayName));
  const storedHidden = asList(p.hiddenModels);
  const activeHidden = catalogNames.size ? storedHidden.filter((n) => catalogNames.has(n)).length : storedHidden.length;
  const hiddenSum = p.customizeModelList
    ? L(`隐藏 ${activeHidden} 项`, `${activeHidden} hidden`)
    : storedHidden.length ? L(`未启用筛选 (${storedHidden.length})`, `Filter off (${storedHidden.length})`) : L('未启用筛选', 'Filter off');
  const themeSummary = p.modelEffortPicker === false
    ? L('选择器已关闭', 'Picker off')
    : `${p.showEffortBar ? L('思考条开', 'Effort bar on') : L('思考条关', 'Effort bar off')} · ${p.effortTheme || 'auto'}`;
  const execSelect = h(
    'select',
    { className: 'agy-ms-select', 'data-ms-host': 'orchestratorExecutorModel', disabled: !hostStoreReady, doc },
    execOpts.map((o) => h('option', { value: String(o.value), selected: Number(execVal) === Number(o.value), doc }, o.label))
  );

  const section = (zh, en, ch) => renderSectionL(L, zh, en, ch, '', doc);
  const drill = (view, zh, en, dz, de, sum) => renderDrillRow(view, L(zh, en), L(dz, de), sum, doc);
  const switchRow = (key, title, desc, on) => renderSwitchRow(key, 'studio', title, desc, on, doc);
  return fragmentWithDoc(
    doc,
    section('审查设置', 'Code & plan review', drill('models-opus-gate', '审查模式、模型与配额', 'Review mode, reviewer & quotas', '配置审查模式、模型、触发条件与配额限制', 'Configure review mode, reviewer, triggers, and quota limits', formatReviewSummary(p, L))),
    section('GPT / Codex 集成', 'GPT / Codex integration', [
      switchRow('codexPluginEnabled', L('启用 Codex 集成', 'Enable Codex integration'), L('默认关闭；复用本机 Codex 登录进行只读审查', 'Off by default; reuses local Codex sign-in for read-only reviews'), Boolean(p.codexPluginEnabled)),
      p.codexPluginEnabled || p.codexExecEnabled
        ? switchRow(
            'codexExecEnabled', L('允许 Codex 在独立工作树中编辑', 'Allow Codex edits in isolated worktrees'),
            p.codexPluginEnabled ? L('仅在独立工作树中运行并核对文件范围', 'Runs only in isolated worktrees with file-scope checks') : L('需先启用 Codex 集成才会生效', 'Requires Codex integration to be enabled'),
            Boolean(p.codexExecEnabled)
          )
        : null,
      p.codexPluginEnabled && p.codexExecEnabled
        ? renderSegRowL(
            L, 'codexExecMinQuotaPct', '写任务最低剩余配额', 'Minimum quota for write jobs',
            '低于此值暂停 Codex 写任务以防半成品；设为关闭则不拦截', 'Pauses Codex write jobs below this % to avoid partial edits; Off disables',
            [['0', '关闭', 'Off'], ...percentOptions(['5', '10', '20'])],
            String(p.codexExecMinQuotaPct ?? 5), 'studio-num', false, doc
          )
        : null,
      renderCodexStatusRow(state, L, doc),
      drill('models-codex', '连接方式与模型配置', 'Connection & model settings', '登录方式、默认模型、推理强度与中转仓库权限', 'Sign-in method, default model, reasoning effort & relay repos', getCodexChannelSummary(state, L)),
    ]),
    section('模型目录与执行模型', 'Model catalog & executor', [
      drill('models-tiers', '按家族默认思考档位', 'Default tier by family', '切换模型家族时的默认思考强度', 'Initial effort tier for each model family', L(`已设 ${tierCount} 项`, `${tierCount} set`)),
      drill('models-hidden', '隐藏不常用模型', 'Hide unused models', '勾选以在底部选择器中隐藏', 'Hide rarely used models from the picker', hiddenSum),
      renderStackRow(L('默认执行模型（Orchestrator）', 'Default execution model (Orchestrator)'), L('新开 Orchestrator 对话时执行步骤与子代理所使用的模型', 'Model used for execution steps in new Orchestrator conversations'), execSelect, doc),
    ]),
    section('模型选择器', 'Model picker', [
      switchRow('modelEffortPicker', L('优化模型选择器', 'Enhanced model picker'), L('使用分家族胶囊与思考强度条替代原生选择器', 'Replaces the native picker with grouped families and an effort bar'), p.modelEffortPicker !== false),
      drill('models-theme', '胶囊与思考条样式', 'Capsule & effort bar UI', '交互预览、滑条主题与 Orchestrator 图标', 'Live preview, slider themes & Orchestrator icon', themeSummary),
    ])
  );
}

export function renderL3ModelsTheme(p, { state = {}, L, renderCapsulePreview, doc } = {}) {
  const activeStudioTab = state?.fxStudioTab || 'capsule';
  const optGroup = (key, zh, en, opts, val, cols, icon = false) =>
    renderOptGroup(key, L(zh, en), mapLocalizedOptions(L, opts), val, cols, icon, doc);
  const capsuleTabNodes = renderSwitchList(
    L, 'studio',
    [
      ['modelEffortPicker', '优化模型选择器', 'Enhanced model picker', '使用分家族胶囊与思考强度条替代原生选择器', 'Replaces the native picker with grouped capsule & effort bar', p.modelEffortPicker !== false],
      ['showEffortBar', '显示思考强度条', 'Show effort bar', '菜单顶部显示思考强度滑块与 Orchestrator 开关', 'Shows effort slider & Orchestrator toggle in menu', p.showEffortBar],
      ['showModelDots', '显示模型品牌色点', 'Show model color dots', '在模型名称旁显示识别色点', 'Shows brand dots beside model names', p.showModelDots],
      ['hideModelTags', '隐藏模型角标（New / Leaving Soon）', 'Hide model badges', '隐藏菜单中的辅助提示角标', 'Hides New / Leaving Soon pills', p.hideModelTags],
      ['hideDefaultEffort', '隐藏默认档位标签', 'Hide default effort labels', '保持菜单行简洁', 'Keeps menu rows clean without extra labels', p.hideDefaultEffort],
    ],
    doc
  );
  const showGemini = p.effortTheme === 'auto' || p.effortTheme === 'gemini';
  const showClaude = p.effortTheme === 'auto' || p.effortTheme === 'claude';
  const sliderTabNodes = [
    optGroup('effortTheme', '样式模式', 'Theme mode', [['auto', '跟随模型', 'Follow'], ['gemini', 'Gemini'], ['claude', 'Claude'], ['codex', 'Codex']], p.effortTheme, 4),
    showGemini ? optGroup('geminiTheme', 'Gemini 主题', 'Gemini theme', [['physical', '经典光谱', 'Classic'], ['ribbon', '流光彩带', 'Ribbon'], ['nebula', '星云粒子', 'Nebula']], p.geminiTheme, 3) : null,
    showClaude ? optGroup('claudeTheme', 'Claude 主题', 'Claude theme', [['matrix', '像素矩阵', 'Matrix'], ['bars', '诗行织纹', 'Verse weave'], ['spark', '星芒散落', 'Starburst']], p.claudeTheme, 3) : null,
    p.effortTheme === 'codex' ? optGroup('codexTheme', 'Codex 主题', 'Codex theme', SHARED_3D_TAIL, p.codexTheme, 3) : null,
    optGroup('effortTicks', '已到达档位刻度点', 'Reached tier marks', [['highlight', '亮白显示', 'Bright'], ['dim', '全部同色', 'Dim'], ['hidden', '隐藏', 'Hidden']], p.effortTicks, 3),
  ];
  const orch3dStyle = p.orchestrator3dStyle === 'chamber' || p.orchestrator3dStyle === 'orbital' ? p.orchestrator3dStyle : 'helix';
  const orchTabNodes = [
    optGroup('orchestratorMode', '动效模式', 'Effect mode', [['follow', '跟随主题', 'Follow theme'], ['dock', '指挥舱', 'Command dock'], ['custom3d', '指定样式', 'Custom']], p.orchestratorMode, 3),
    p.orchestratorMode === 'custom3d' ? optGroup('orchestrator3dStyle', '指定样式', 'Custom style', [['chamber', '磁约束腔', 'Chamber'], ['helix', '螺旋星流', 'Helix'], ['orbital', '双核星轨', 'Orbital']], orch3dStyle, 3) : null,
    optGroup('orchestratorIcon', 'Orchestrator 图标', 'Orchestrator icon', [['prism', '棱镜分流', 'Prism'], ['gravity', '引力核心', 'Gravity'], ['semicircle', '扇形声部', 'Fan'], ['none', '无', 'None']], p.orchestratorIcon, 2, true),
  ];
  const activeTabNodes = activeStudioTab === 'slider' ? sliderTabNodes : activeStudioTab === 'orch' ? orchTabNodes : capsuleTabNodes;
  const tabBtn = (id, label) =>
    actionButton(h, { doc, className: 'agy-ms-tab', role: 'tab', 'data-ms-studio-tab': id, 'aria-selected': activeStudioTab === id ? 'true' : 'false' }, label);
  return renderSectionL(
    L, '胶囊与视觉主题', 'Capsule & visual themes',
    [
      isCallable(renderCapsulePreview) ? renderCapsulePreview(p, doc) : null,
      classDiv(h, 'agy-ms-card-tabs', doc, h('div', { className: 'agy-ms-tabs is-3', role: 'tablist', 'aria-label': L('胶囊与主题分页', 'Capsule & theme tabs'), doc }, tabBtn('capsule', L('胶囊显示', 'Capsule')), tabBtn('slider', L('滑条样式', 'Slider')), tabBtn('orch', 'Orchestrator'))),
      activeTabNodes,
    ],
    '', doc
  );
}

export function renderL3ModelTiers(p, catalog, { L, doc }) {
  const multiFamilies = catalog.families.filter((f) => f.isMultiTier);
  const tierMap = p.defaultTierByFamily || {};
  if (!multiFamilies.length) {
    return renderCard(renderDescRow(L('暂无模型目录，请先打开任意对话视图。', 'No model catalog cached yet. Open any chat first.'), doc), '', doc);
  }
  const rows = multiFamilies.map((fam) => {
    const seenTiers = new Set(fam.items.map((i) => i.tier).filter(Boolean));
    const tiers = TIER_ORDER.filter((t) => seenTiers.has(t));
    const curTier =
      (isString(tierMap[fam.name]) && seenTiers.has(tierMap[fam.name].toLowerCase()) ? tierMap[fam.name].toLowerCase() : '') ||
      (/\bneon\b/i.test(fam.name) && seenTiers.has('high') ? 'high' : seenTiers.has('medium') ? 'medium' : tiers[0]);
    return renderSegRow(fam.name, 'tier', fam.name, '', tiers.map((t) => [t, TIER_NAMES[t] || t]), curTier, true, doc);
  });
  return renderCard([renderToolbar(L('选择家族时的默认档位', 'Default tier per family'), 'reset-tiers', L('恢复推荐', 'Reset'), doc), rows], '', doc);
}

export function renderL3HiddenModels(p, catalog, { L, doc }) {
  const hiddenSet = new Set(p.hiddenModels || []), allFamilies = catalog.families || [];
  const activeCount = allFamilies.filter((fam) => hiddenSet.has(fam.displayName)).length;
  const listNodes = allFamilies.length
    ? allFamilies.map((fam) => {
        const key = fam.displayName, isHidden = hiddenSet.has(key);
        return actionButton(h, { doc, className: 'agy-ms-model-item', 'data-ms-hide-model': key, 'aria-pressed': isHidden ? 'true' : 'false' },
          h('span', { style: { minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, doc }, key),
          classSpan(h, 'agy-ms-model-badge', doc, isHidden ? (p.customizeModelList ? L('已隐藏', 'Hidden') : L('已勾选', 'Selected')) : L('显示中', 'Visible'))
        );
      })
    : [renderDescRow(L('暂无模型目录，请先打开任意对话视图。', 'No model list cached yet. Open any chat first.'), doc)];
  const toolbarText = p.customizeModelList
    ? L(`已隐藏 ${activeCount} / ${allFamilies.length}`, `Hidden ${activeCount} / ${allFamilies.length}`)
    : L(`未启用筛选（已选 ${activeCount} / ${allFamilies.length}）`, `Filter off (${activeCount} / ${allFamilies.length} selected)`);
  return fragmentWithDoc(
    doc,
    renderCard(renderSwitchRow('customizeModelList', 'studio', L('启用隐藏模型筛选', 'Enable model hiding'), L('关闭后暂时显示全部模型，保留勾选记录', 'Show all models while keeping selections'), p.customizeModelList, doc), '', doc),
    renderCard([renderToolbar(toolbarText, 'show-all-models', L('全部显示', 'Show all'), doc), listNodes], '', doc)
  );
}

export function renderStepStreamPreview(mode, hideThinking, L, doc) {
  const div = settingsElement(doc, 'div'), span = settingsElement(doc, 'span', true);
  const normMode = mode === 'compact' || mode === 'verbose' ? mode : 'inline';
  const modeSub = optionLabel(STEP_MODE_OPTIONS, normMode, L);
  const thinkEl = !hideThinking && normMode !== 'compact'
    ? div('agy-ms-sp-think', L('思考中 · 检查登录态刷新逻辑…', 'Thinking · Checking session refresh…'))
    : null;
  const briefEl = div('agy-ms-sp-prose', L('已定位过期原因并修复，开始运行测试。', 'Patched session refresh; running tests next.'));
  const finalEl = div('agy-ms-sp-prose is-final', L('问题已修复，18 项测试通过。', 'Fixed; all 18 tests pass.'));
  const detailItem = (fn, arg) => div('agy-ms-sp-detail-item', span('', fn), h('code', { doc }, arg));
  const workedTxt = L('已工作 28s', 'Worked 28s');
  const actionSum = L('探索、编辑并运行命令', 'Explored, edited, ran command');
  const canvasNodes =
    normMode === 'compact'
      ? [div('agy-ms-sp-action', span('', `▸ ${workedTxt}`), span('agy-ms-sp-folded-tag', L('已收起 1 段说明 · 3 项操作', '1 note · 3 actions'))), finalEl]
      : normMode === 'verbose'
        ? [
            div('agy-ms-sp-action is-open', span('', `▾ ${workedTxt}`)), thinkEl, briefEl,
            div('agy-ms-sp-detail-box', div('agy-ms-sp-detail-hdr', `▾ ${actionSum}`), detailItem('read_file', 'src/auth/session.ts'), detailItem('edit_file', 'src/auth/refresh.ts'), detailItem('run_command', 'npm test → 18 passed')),
            finalEl,
          ]
        : [thinkEl, briefEl, div('agy-ms-sp-action is-summary', span('', `▸ ${actionSum} · 28s`)), finalEl];

  return div(
    { className: 'agy-ms-stream-preview', 'data-mode': normMode, 'data-hide-thinking': hideThinking ? '1' : '0' },
    div('agy-ms-preview-hdr', span('agy-ms-preview-cap', L('效果预览', 'Live preview')), span('agy-ms-preview-sub', modeSub)),
    div('agy-ms-sp-canvas', canvasNodes)
  );
}

export function renderL2Stream(p, base, { studioPrefs, L, doc }) {
  const stepMode = studioPrefs.getStepStreamMode(), hideThinking = p.hideThinkingProse !== false;
  return renderCard(
    [
      ...renderSwitchList(
        L, 'studio',
        [
          ['hideThinkingProse', '隐藏思考内容', 'Hide thinking', '隐藏思考正文与展开箭头，可随时关闭查看', 'Hides thinking prose and arrows; toggle off anytime', hideThinking],
          ['collapseToolDetails', '收起工具详情', 'Collapse tool details', '工具调用默认收起为单行；点击可展开，审批提示不受影响', 'Keeps tool groups collapsed to one line; approvals stay open', p.collapseToolDetails !== false],
          ['stepPlanDockEnabled', '固定任务计划', 'Pin task plan', '将任务计划固定在输入框上方单行进度条，点击展开', 'Pins the task plan above the composer; click to expand', p.stepPlanDockEnabled !== false],
          ['quarantineEosLeaks', '折叠异常系统消息', 'Collapse unexpected system messages', '自动折叠回复末尾异常系统消息，保留正常正文', 'Collapses unexpected trailing system messages in replies', p.quarantineEosLeaks !== false],
          ['autoFoldEvidence', '自动折叠验证详情', 'Auto-collapse evidence details', '自动收起回复末尾的「凭据 / Evidence」区块，点击可展开', 'Collapses trailing "Evidence / 凭据" sections in replies; click to expand', p.autoFoldEvidence !== false],
        ],
        doc
      ),
      renderSegRowL(L, 'stepStream', '步骤显示方式', 'Step display mode', '控制每轮结束后过程说明与工具的展开方式', 'Controls how notes and tool calls appear after each turn', STEP_MODE_OPTIONS, stepMode === 'expanded' ? 'inline' : stepMode, 'step', false, doc),
      renderStepStreamPreview(stepMode, hideThinking, L, doc),
      renderSwitchRow('claudeUxCodeFold', 'base', L('折叠长代码块（>40 行）', 'Collapse long code (>40 lines)'), L('自动折叠长代码块，保持语言与复制栏吸顶', 'Collapses long code blocks with sticky header'), base.modules?.claudeUxCodeFold !== false, doc),
      renderDrillRow('stream-auto-compact', L('上下文压缩', 'Context compaction'), L('压缩模式、长等待前压缩、上限与异常回复处理', 'Mode, long-wait triggers, limits & malformed replies'), formatCompactionSummary(p, L), doc),
    ],
    '', doc
  );
}

export function renderL2Appearance(p, base, { L, doc }) {
  return fragmentWithDoc(
    doc,
    renderSectionL(
      L, '桌面外观', 'Desktop appearance',
      renderDrillRow('appearance-studio', L('壁纸、圆角与强调色', 'Wallpaper, radius & accent'), L('壁纸上传、不透明度、模糊、对比度、圆角与强调色', 'Wallpapers, opacity, blur, contrast, radius & accent'), getAppearanceEntrySummary(p, L), doc),
      '', doc
    ),
    renderSectionL(
      L, '语言、排版与动效', 'Language, typography & motion',
      [
        renderSwitchRow('i18n', 'base', L('简体中文界面', 'Simplified Chinese'), L('将界面与 AGY Studio 设置切换为简体中文', 'Displays UI and AGY Studio settings in Simplified Chinese'), Boolean(base.modules?.i18n), doc),
        renderSegRowL(L, 'cjkFontScale', '中文字号比例', 'Chinese text scale', '调整中文与西文的视觉字号比例（默认 95%）', 'Adjusts Chinese text scale relative to Latin (95% default)', percentOptions(['94.5', '95', '100']), base.cjkFontScale || '95', 'cjk', false, doc),
        renderSegRowL(L, 'motionLevel', '交互动效', 'Animation & motion', '控制面板、胶囊与思考条动画效果', 'Controls panel, capsule, and effort bar animations', MOTION_OPTIONS, p.motionLevel, 'studio', false, doc),
      ],
      '', doc
    )
  );
}

export function renderSettingsHeader(meta, { canBack, mode, toastText, toastTone, toastVisible, L, doc }) {
  const div = settingsElement(doc, 'div');
  return div(
    'agy-ms-header',
    div(
      'agy-ms-header-left',
      canBack ? actionButton(h, { className: 'agy-ms-back', 'data-ms-action': 'back', doc }, createBackIcon(doc), h('span', { doc }, L('返回', 'Back'))) : null,
      div({ style: { minWidth: '0' } }, canBack && meta.parent ? div('agy-ms-crumb', meta.parent) : null, h('h2', { className: 'agy-ms-title', doc }, meta.title))
    ),
    div(
      'agy-ms-header-right',
      h('span', { doc, className: 'agy-ms-toast', role: 'status', 'aria-live': 'polite', 'data-tone': toastTone, 'data-visible': toastVisible ? '1' : '0' }, toastText),
      mode === 'drawer' ? actionButton(h, { doc, className: 'agy-ms-close', 'data-ms-action': 'close-drawer', 'aria-label': L('关闭设置', 'Close settings') }, createCloseIcon(doc)) : null
    )
  );
}

export function renderSettingsViewBody(viewName, { p, base, catalog, state, viewCtx: ctx }) {
  const renderers = {
    l1: () => renderL1(p, base, catalog, ctx), 'working-guidelines': () => renderL2WorkingGuidelines(p, ctx),
    models: () => renderL2Models(p, catalog, ctx), 'models-tiers': () => renderL3ModelTiers(p, catalog, ctx),
    'models-hidden': () => renderL3HiddenModels(p, catalog, ctx),
    'models-opus-gate': () => renderL3OpusGate(p, ctx), 'models-codex': () => renderL3Codex(p, ctx),
    'models-theme': () => renderL3ModelsTheme(p, ctx), stream: () => renderL2Stream(p, base, ctx),
    'stream-auto-compact': () => renderL3AutoCompact(p, ctx), workspace: () => renderL2Workspace(p, base, ctx),
    'workspace-ai-suggestions': () => renderL3AiSuggestions(state, ctx),
    'workspace-git-workflow': () => renderL3GitWorkflow(state, { ...ctx, p }), remote: () => renderL2Remote(state, ctx),
    appearance: () => renderL2Appearance(p, base, ctx),
    'appearance-studio': () => renderL3AppearanceStudio(p, ctx),
  };
  return renderers[viewName] ? renderers[viewName]() : null;
}
