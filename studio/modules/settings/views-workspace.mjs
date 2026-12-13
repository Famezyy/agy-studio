/**
 * Pure-DOM Views for AGY Studio Settings -> Workspace, AI Suggestions & Git Workflow Pages.
 */
import { fragmentWithDoc, h } from '../../shared/dom-kit.mjs';
import {
  renderActionBtn,
  renderCard,
  renderDescRow,
  renderDrillRow,
  renderField,
  renderNote,
  renderRowText,
  renderSection,
  renderSectionL,
  renderSegBtn,
  renderSegGroup,
  renderSegRowL,
  renderSwitchList,
  renderSwitchRow,
  renderTools,
  valueOptions,
} from './ui-primitives.mjs';

const DEFAULT_AI_MODEL = 'gemini-3.8-flash';
const DEFAULT_AI_BASE = 'https://generativelanguage.googleapis.com';
const WF_MODE_LABELS = {
  observe: ['观察', 'Observe'],
  'protect-main': ['保护主分支', 'Protect main'],
  'worktree-only': ['仅工作树', 'Worktree only'],
};
const withCustomNumOption = (opts, val) => (opts.some((o) => o[0] === val) ? opts : [...opts, [val, `自定义 (${val})`, `Custom (${val})`]]);
const capOptions = (vals, val) => withCustomNumOption([...valueOptions(vals), ['0', '不限', 'All']], val);

export function renderL2Workspace(p, base, { state, L, doc }) {
  const section = (zh, en, ch) => renderSectionL(L, zh, en, ch, '', doc);
  const segRow = (k, zh, en, dz, de, opts, val, kind = 'studio', wrap = false) =>
    renderSegRowL(L, k, zh, en, dz, de, opts, val, kind, wrap, doc);
  const switchRow = (k, kind, zh, en, dz, de, on) => renderSwitchRow(k, kind, L(zh, en), L(dz, de), on, doc);
  const aiCfg = state?.aiSuggestionsCfg;
  const aiSum = !aiCfg
    ? 'Gemini 3.8 Flash'
    : !aiCfg.hasApiKey
      ? L('未配置密钥', 'No API key')
      : `${aiCfg.model || DEFAULT_AI_MODEL} · ${aiCfg.enabled ? L('已就绪', 'Ready') : L('已关闭', 'Off')}`;
  const wfSt = state?.gitWorkflowStatus;
  const wfProtectedCnt = Array.isArray(wfSt?.projectsSummary) ? wfSt.projectsSummary.filter((it) => it && it.mode !== 'observe').length : 0;
  const wfModePair = WF_MODE_LABELS[wfSt?.policy?.defaultMode] || WF_MODE_LABELS.observe;
  const wfModeLbl = L(...wfModePair);
  const wfSum = !wfSt ? L('默认观察', 'Observe') : !wfSt.guardActive ? L('插件未生效', 'Inactive') : wfProtectedCnt > 0 ? `${wfModeLbl} · ${L(`${wfProtectedCnt} 受保护`, `${wfProtectedCnt} protected`)}` : wfModeLbl;

  const maxPerProj = String(p.sidebarProjectMaxPerProject ?? 4);
  const maxTotal = String(p.sidebarProjectMaxTotal ?? 8);
  const capNodes =
    base.modules?.claudeUxHideSidebarProjects !== true
      ? [
          switchRow('sidebarProjectCapEnabled', 'studio', '侧栏项目对话上限', 'Cap sidebar project chats', '优先展示活跃、未读与近期对话', 'Prioritizes active, unread & recent chats', p.sidebarProjectCapEnabled !== false),
          ...(p.sidebarProjectCapEnabled !== false
            ? [
                segRow('sidebarProjectMaxPerProject', '单项目最多显示', 'Max per project', '', '', capOptions(['3', '4', '5', '8'], maxPerProj), maxPerProj, 'studio-num'),
                segRow('sidebarProjectMaxTotal', '项目区总计上限', 'Total chats cap', '', '', capOptions(['6', '8', '10', '12'], maxTotal), maxTotal, 'studio-num'),
                segRow('sidebarProjectSortMode', '保持项目顺序稳定', 'Keep project order stable', '选择侧栏项目排序方式，减少列表跳动', 'Controls sidebar project order to reduce jumping', [['recent', '最近活跃', 'Recent'], ['fixed', '固定顺序', 'Fixed'], ['name', '按名称', 'Name'], ['usage', '按用量', 'Usage']], p.sidebarProjectSortMode || 'recent', 'studio', true),
                (p.sidebarProjectSortMode || 'recent') === 'recent'
                  ? segRow('sidebarProjectSortCooldownSec', '重排冷却时长', 'Reorder cooldown', '冷却期内保持项目顺序不变', 'Holds project order during cooldown', [['60', '1m'], ['300', '5m'], ['0', '仅手动刷新', 'Manual only']], String(p.sidebarProjectSortCooldownSec ?? 300), 'studio-num')
                  : null,
              ]
            : []),
        ]
      : [];

  return fragmentWithDoc(
    doc,
    section('概览与底栏', 'Overview & footer', [
      switchRow('overviewUsageEnabled', 'studio', '概览用量卡片', 'Overview usage card', '展示日 / 周 / 月 Token 与模型用量', 'Daily, weekly & monthly usage charts', p.overviewUsageEnabled),
      p.overviewUsageEnabled ? segRow('overviewUsageDefaultPeriod', '默认统计周期', 'Default period', '', '', [['day', '日', 'Day'], ['week', '周', 'Week'], ['month', '月', 'Month']], p.overviewUsageDefaultPeriod) : null,
      ...renderSwitchList(L, 'studio', [
        ['maintenanceDigestEnabled', '概览工作区整理', 'Overview workspace hygiene', '仅在存在过期规则、已合并工作树或可归档对话时显示', 'Shown only when stale rules, merged worktrees, or finished chats exist', p.maintenanceDigestEnabled !== false],
        ['subagentFooterEnabled', '子代理底栏与分屏', 'Subagent footer & split pane', '按需展示活跃子代理胶囊与分屏状态栏', 'Shows active subagent pill and split-pane stats', p.subagentFooterEnabled],
      ], doc),
      switchRow('claudeUxContextRing', 'base', '上下文圆环与限额', 'Context ring & quotas', '显示实时上下文占比、限额与快捷压缩', 'Live context usage, quotas & quick compact', base.modules?.claudeUxContextRing !== false),
      segRow('quotaDisplayMode', '额度显示方式', 'Quota display', '按「已用」或「可用」显示百分比', 'Display quotas as Used or Available', [['used', '已用（默认）', 'Used'], ['remaining', '可用（剩余）', 'Available']], p.quotaDisplayMode || 'used'),
    ]),
    section('侧边栏与工作区', 'Sidebar & workspace', [
      switchRow('claudeUxHideSidebarProjects', 'base', '侧栏统一「最近对话」', 'Unified sidebar recents', '合并项目与普通对话，按时间混排', 'Combines project and standalone chats chronologically', base.modules?.claudeUxHideSidebarProjects === true),
      ...capNodes,
      switchRow('claudeUxProjects', 'base', '项目工作区', 'Projects workspace', '项目卡片视图、本地指令与上下文文件', 'Projects view, local rules & context files', base.modules?.claudeUxProjects !== false),
      renderDrillRow('workspace-ai-suggestions', L('根据最近对话推荐后续任务', 'Suggest follow-up tasks'), L('在项目页结合最近对话与分支推荐下一步', 'Suggests follow-up chats from recent chats & branch'), aiSum, doc),
      renderDrillRow('workspace-git-workflow', L('Git 工作流', 'Git workflow'), L('主分支保护、工作树隔离与拦截记录', 'Branch protection, worktree isolation & blocks'), wfSum, doc),
      switchRow('claudeUxCustomizations', 'base', '技能与自定义页优化', 'Customizations layout', '分类标签与本地技能快捷导入', 'Category tabs & quick local skill import', base.modules?.claudeUxCustomizations !== false),
    ])
  );
}

export function renderL3AiSuggestions(state, { L, doc }) {
  const inputRow = (child) => h('div', { className: 'agy-ms-input-row', doc }, child);
  const aiInput = (key, attrs) =>
    h('input', { doc, type: 'text', className: 'agy-ms-input', 'data-ms-ai-input': key, spellcheck: 'false', ...attrs });
  const field = (zh, en, dz, de, ch) => renderField(L(zh, en), dz ? L(dz, de) : '', ch, doc);
  const btn = (a, zh, en, cls = '', attrs = {}) => renderActionBtn(a, L(zh, en), cls, attrs, doc);
  const cfg = state?.aiSuggestionsCfg || {
    enabled: true, autoRefresh: true, model: DEFAULT_AI_MODEL,
    baseUrl: DEFAULT_AI_BASE, hasApiKey: false, apiKeySource: 'none', apiKeyMask: '',
  };
  const draft = state?.aiSuggestionsDraft || null;
  const activeModel = draft?.model !== undefined ? draft.model : (cfg.model || DEFAULT_AI_MODEL);
  const activeBase = draft?.baseUrl !== undefined ? draft.baseUrl : (cfg.baseUrl || DEFAULT_AI_BASE);
  const draftApiKey = typeof draft?.apiKey === 'string' ? draft.apiKey : '';
  const testSt = state?.aiSuggestionsTestStatus || null;
  const testBusy = Boolean(testSt?.busy);
  const presets = [[DEFAULT_AI_MODEL, '3.8 Flash'], ['gemini-2.5-flash', '2.5 Flash'], ['gemini-2.5-flash-lite', '2.5 Flash-Lite']];
  const keyStatusText = testSt
    ? testSt.message
    : cfg.hasApiKey
      ? `${L('当前密钥', 'Active key')}: ${cfg.apiKeyMask} (${cfg.apiKeySource === 'env' ? L('环境变量', 'env') : L('保存在本机', 'stored on this computer')})`
      : L('未配置密钥 · 项目页保留静态快捷按钮', 'No key configured; static buttons stay active');
  const statusTone = testSt ? (testBusy ? 'muted' : testSt.ok ? 'ok' : 'err') : cfg.hasApiKey ? 'ok' : 'muted';

  const apiKeyInput = aiInput('apiKey', {
    type: 'password', 'data-ms-sensitive': '1', autocomplete: 'off',
    placeholder: cfg.hasApiKey ? `${cfg.apiKeyMask} · ${L('留空保留现有密钥', 'Leave blank to keep')}` : 'AIza...',
  });
  if (draftApiKey) apiKeyInput.value = draftApiKey;

  return fragmentWithDoc(
    doc,
    renderCard(
      renderSwitchList(L, 'ai-sugg', [
        ['enabled', '根据最近对话推荐后续任务', 'Suggest follow-up tasks', '在项目页输入框下方推荐下一步对话起点', 'Shows follow-up suggestions below the project composer', cfg.enabled !== false],
        ['autoRefresh', '对话或分支变化时刷新', 'Refresh when chats or branches change', '最近对话或 Git 分支变化且超出冷却后后台更新', 'Refreshes in background after chat/branch changes past cooldown', cfg.autoRefresh !== false],
      ], doc),
      '', doc
    ),
    renderSectionL(
      L, 'Gemini API 凭据与模型', 'Gemini API key & model',
      [
        field('Gemini API Key', 'Gemini API key', '填写 Google AI Studio API Key，或使用环境变量 GEMINI_API_KEY', 'Use a Google AI Studio key or GEMINI_API_KEY env var', [
          inputRow(apiKeyInput),
          h('div', { className: 'agy-ms-status-line', 'data-tone': statusTone, doc }, keyStatusText),
        ]),
        field('模型 ID', 'Model ID', '', '', [
          renderSegGroup(L('常用模型', 'Model presets'), presets.map(([v, lbl]) => renderSegBtn({ 'data-ms-ai-model-preset': v }, lbl, activeModel === v, doc)), true, 'group', doc),
          inputRow(aiInput('model', { value: activeModel, placeholder: DEFAULT_AI_MODEL })),
        ]),
        field('API 地址（可选）', 'API base URL (optional)', '', '', inputRow(aiInput('baseUrl', { type: 'url', value: activeBase, placeholder: DEFAULT_AI_BASE }))),
        renderTools([
          btn('ai-sugg-save', '保存配置', 'Save'),
          btn('ai-sugg-test', '测试连接', 'Test connection', '', { disabled: testBusy }),
          cfg.hasApiKey && cfg.apiKeySource === 'config' ? btn('ai-sugg-clear-key', '清除密钥', 'Clear key', 'is-danger', { style: { marginLeft: 'auto' } }) : null,
        ], {}, doc),
      ],
      '', doc
    ),
    renderNote(
      L('生成建议时，会向所配置的服务发送最近对话片段、项目路径及 Git 工作区信息。密钥不会随设置导出。', 'Suggestions send recent chat excerpts, project paths, and Git workspace information to the configured service. Settings exports exclude your API key.'),
      doc
    )
  );
}

export function renderL3GitWorkflow(state, { L, doc }) {
  const div = (c, ...ch) => h('div', typeof c === 'string' ? { className: c, doc } : { ...c, doc }, ...ch);
  const span = (c, ...ch) => h('span', typeof c === 'string' ? { className: c, doc } : { ...c, doc }, ...ch);
  const section = (zh, en, ch) => renderSectionL(L, zh, en, ch, '', doc);
  const projSeg = (label, dir, attr, opts, isActive) =>
    renderSegGroup(label, opts.map(([v, lbl]) => renderSegBtn({ role: 'radio', 'data-ms-wf-proj-dir': dir, [attr]: v }, lbl, isActive(v), doc)), false, 'radiogroup', doc);
  const st = state?.gitWorkflowStatus || null;
  const policy = st?.policy || { defaultMode: 'observe', blockForcePushProtected: true, blockPushTags: false, projects: {} };
  const projects = Array.isArray(st?.projectsSummary) ? st.projectsSummary : [];
  const stale = Array.isArray(st?.staleProjects) ? st.staleProjects : [];
  const events = Array.isArray(st?.recentEvents) ? st.recentEvents.slice(0, 5) : [];

  const healthWarnEl =
    st && (!st.guardActive || st.hookNode?.pinned === false)
      ? div(
          { className: 'agy-ms-wf-warn', 'data-ms-wf-warn': 'true' },
          div(
            'agy-ms-wf-warn-txt',
            h('strong', { doc }, L('保护未生效', 'Protection inactive')), '：',
            !st.pluginInstalled
              ? L('Git 工作流插件尚未同步或文件不完整。', 'Git workflow plugin is not synced or incomplete.')
              : !st.hookNode?.ok
                ? L(`Node 路径不可用（${st.hookNode?.nodeBin || 'node'}），请重新同步。`, `Node binary unavailable (${st.hookNode?.nodeBin || 'node'}). Re-sync plugin.`)
                : L('Node 路径未固定，请重新同步插件。', 'Unpinned Node path. Re-sync plugin.')
          ),
          renderActionBtn('sync-git-workflow-plugin', L('重新同步', 'Re-sync'), '', {}, doc)
        )
      : null;

  const rkLabel = L('远端安全守卫', 'Remote guard');
  const modeOpts = [['default', L('默认', 'Default')], ...Object.entries(WF_MODE_LABELS).map(([k, pair]) => [k, L(...pair)])];
  const rkOpts = [['guarded', L('共享护栏', 'Shared')], ['dedicated', L('独占自主', 'Dedicated')]];

  const projectNodes = projects.length
    ? projects.map((proj) => {
        const dir = proj.dirPath;
        const ctrlEl = proj.localGuardrailActive
          ? span('agy-ms-wf-lock', L('仅工作树 · 仓库规则', 'Worktree only · Repo rule'))
          : projSeg(proj.name, dir, 'data-ms-wf-proj-mode', modeOpts, (v) => (v === 'default' ? !proj.overrideMode : proj.overrideMode === v));
        const rkVal = proj.remoteKill === 'dedicated' ? 'dedicated' : 'guarded';
        const rkEl = div('agy-ms-wf-proj-sub', span('agy-ms-wf-sub-lbl', rkLabel), projSeg(`${proj.name} ${rkLabel}`, dir, 'data-ms-wf-proj-remote-kill', rkOpts, (v) => rkVal === v));
        return div('agy-ms-wf-proj-row', renderRowText(proj.name, proj.dirPath, doc), ctrlEl, rkEl);
      })
    : [renderDescRow(state?.gitWorkflowLoading ? L('正在扫描 Git 项目…', 'Scanning Git projects…') : L('暂未检测到本地 Git 项目。', 'No local Git projects detected yet.'), doc)];

  const staleEl = stale.length
    ? renderTools([span({ className: 'agy-ms-row-desc', style: { marginRight: 'auto' } }, L(`${stale.length} 条失效项目记录`, `${stale.length} stale entries`)), renderActionBtn('prune-git-workflow-stale', L('清理残留', 'Prune'), '', {}, doc)], { style: { borderTop: '1px solid var(--ms-border)' } }, doc)
    : null;

  const eventNodes = events.length
    ? events.map((ev) => {
        const tsLabel = ev.ts ? new Date(ev.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
        return div(
          'agy-ms-wf-event-row',
          div('agy-ms-wf-event-meta', span('agy-ms-wf-event-repo', ev.repoName || L('策略', 'Policy')), span('agy-ms-wf-event-mode', ev.mode), tsLabel ? span('agy-ms-wf-event-time', tsLabel) : null),
          div('agy-ms-wf-event-reason', ev.reason)
        );
      })
    : [renderDescRow(L('近期无拦截记录。', 'No recent blocks.'), doc)];

  return fragmentWithDoc(
    doc,
    healthWarnEl,
    section('全局默认策略', 'Global defaults', [
      renderSegRowL(
        L, 'defaultMode', '新项目默认策略', 'Default policy',
        '观察：仅禁强推主分支；保护主分支：禁直接提交主分支；仅允许在工作树中编辑：限制主目录编辑',
        'Observe: blocks force-push; Protect main: blocks direct commits to main; Edit only in worktrees: requires linked worktrees',
        [['observe', '观察', 'Observe'], ['protect-main', '保护主分支', 'Protect main'], ['worktree-only', '仅允许在工作树中编辑', 'Edit only in worktrees']],
        policy.defaultMode || 'observe', 'wf-global', true, doc
      ),
      ...renderSwitchList(L, 'wf-global', [
        ['blockForcePushProtected', '禁止强推受保护主分支', 'Block force-push to main', '拦截针对 main / master / origin/HEAD 的 --force', 'Blocks --force pushes to main, master, or origin/HEAD', policy.blockForcePushProtected !== false],
        ['blockPushTags', '禁止批量推送标签（--tags）', 'Block git push --tags', '显式推送单个标签不受影响', 'Single-tag pushes stay allowed', policy.blockPushTags === true],
      ], doc),
    ]),
    section('分项目策略', 'Per-project policies', [
      renderDescRow(L('远端安全守卫：共享护栏拦截宽泛 pkill、rsync --delete 及远端 reset/clean；独占自主仅对根目录/数据清空、系统进程终止、删任务与永久删会话弹窗确认。', 'Remote guard: Shared blocks broad pkill, rsync --delete & remote reset/clean; Dedicated prompts only on destructive wipes, system kills, job deletes & permanent chat deletion.'), doc),
      ...projectNodes,
      staleEl,
    ]),
    renderSection(L(`最近拦截（24h：${st?.denyCount24h || 0} 次）`, `Recent blocks (24h: ${st?.denyCount24h || 0})`), eventNodes, '', doc),
    section('Git 工作流插件', 'Git workflow plugin', renderTools(renderActionBtn('sync-git-workflow-plugin', L('同步 Git 工作流插件', 'Sync Git workflow plugin'), '', {}, doc), {}, doc)),
    renderNote(L('策略保存在本机，不向代码仓库写入配置文件。本地检查与远端分支保护配合使用效果最佳。', 'Policies are stored on this computer without modifying your repos. Pair with remote branch protection.'), doc)
  );
}
