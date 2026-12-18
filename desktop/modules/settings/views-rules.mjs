/**
 * Pure-DOM Views for AGY Studio Settings -> Safety & Behavior (Global switches, Command & Git safety + L3 Repo Policies).
 * Project-specific documents (AGENTS.md, .agents/rules/*, .agents/memory/*, proposals & locks) live in the Project Page.
 */
import { ATTR_MS_WF_PROJ_MODE, ATTR_MS_WF_PROJ_REMOTE_KILL, UI_AGY_MS_ROW_DESC } from '../../core/dom.mjs';
import { asList, isArray } from '../../core/env.mjs';
import { fragmentWithDoc, h } from '../../../studio/shared/dom-kit.mjs';
import {
  settingsElement, renderActionBtn, renderDescRow, renderDrillRow, renderNote, renderRowText,
  renderSection, renderSectionL, renderSegBtn, renderSegGroup, renderSegRowL, renderSwitchList, renderTools,
} from './ui-primitives.mjs';

const WF_MODE_LABELS = {
  observe: ['观察', 'Observe'],
  'protect-main': ['保护主分支', 'Protect main'],
  'worktree-only': ['仅工作树', 'Worktree only'],
};

export function formatRulesSummary(p, L) {
  const memOn = p?.conversationMemoryEnabled !== false;
  const guard = p?.commandGuardMode || 'catastrophic';
  const guardLbl = guard === 'strict' ? L('严格', 'Strict') : guard === 'off' ? L('弹窗关', 'Guard off') : L('灾难兜底', 'Catastrophic');
  return `${memOn ? L('记忆开', 'Memory on') : L('记忆关', 'Memory off')} · ${guardLbl}`;
}

export function renderL2Rules(p = {}, { state = {}, L, doc } = {}) {
  const behaviorSection = renderSectionL(
    L,
    '通用行为与记忆',
    'General behavior & memory',
    [
      ...renderSwitchList(
        L,
        'studio',
        [
          [
            'conversationMemoryEnabled',
            '对话记忆',
            'Conversation memory',
            '长对话压缩后保留已确认锚点，并允许助手记录项目踩坑备忘；单项目文档与记忆请在对应「项目页」直接查看和编辑。',
            'Keep confirmed anchors across compactions and allow project pitfall notes. View or edit project docs directly in each Project page.',
            p?.conversationMemoryEnabled !== false,
          ],
          [
            'fastIoRulesEnabled',
            '通用行为准则',
            'Agent conduct rules',
            '优先给可直接感知的体验变化与产出，技术路径与明细收进末尾凭据。',
            'Lead with plain-language outcomes, gaps, and next steps; tuck proof into Evidence.',
            p?.fastIoRulesEnabled !== false,
          ],
        ],
        doc
      ),
    ],
    '',
    doc
  );

  const wfSt = state?.gitWorkflowStatus || null;
  const policy = wfSt?.policy || { defaultMode: 'observe', blockForcePushProtected: true, blockPushTags: false };
  const wfProtectedCnt = isArray(wfSt?.projectsSummary) ? wfSt.projectsSummary.filter((it) => it && it.mode !== 'observe').length : 0;
  const wfModePair = WF_MODE_LABELS[policy.defaultMode] || WF_MODE_LABELS.observe;
  const reposSummary = !wfSt
    ? L(...wfModePair)
    : !wfSt.guardActive
      ? L('插件未生效', 'Inactive')
      : wfProtectedCnt > 0
        ? L(`${wfProtectedCnt} 受保护`, `${wfProtectedCnt} protected`)
        : L(`${asList(wfSt.projectsSummary).length} 个仓库`, `${asList(wfSt.projectsSummary).length} repos`);

  const safetySection = renderSectionL(
    L,
    '命令与 Git 安全',
    'Command & Git safety',
    [
      renderSegRowL(
        L,
        'commandGuardMode',
        '高危命令确认弹窗',
        'Command safety prompts',
        '仅灾难兜底（默认）：仅拦截删系统/主目录/仓库根与永久删对话；严格模式额外拦截集群与远端删杀',
        'Catastrophic only (default): prompts only on system/home/repo wipes & permanent chat deletion; Strict also guards cluster & remote kills',
        [['off', '关闭', 'Off'], ['catastrophic', '仅灾难兜底', 'Catastrophic only'], ['strict', '严格', 'Strict']],
        p?.commandGuardMode || 'catastrophic',
        'studio',
        true,
        doc
      ),
      renderSegRowL(
        L,
        'defaultMode',
        '新项目默认策略',
        'Default policy',
        '观察：仅禁强推主分支；保护主分支：禁直接提交主分支；仅允许在工作树中编辑：限制主目录编辑',
        'Observe: blocks force-push; Protect main: blocks direct commits to main; Edit only in worktrees: requires linked worktrees',
        [['observe', '观察', 'Observe'], ['protect-main', '保护主分支', 'Protect main'], ['worktree-only', '仅允许在工作树中编辑', 'Edit only in worktrees']],
        policy.defaultMode || 'observe',
        'wf-global',
        true,
        doc
      ),
      ...renderSwitchList(
        L,
        'wf-global',
        [
          ['blockForcePushProtected', '禁止强推受保护主分支', 'Block force-push to main', '拦截针对 main / master / origin/HEAD 的 --force', 'Blocks --force pushes to main, master, or origin/HEAD', policy.blockForcePushProtected !== false],
          ['blockPushTags', '禁止批量推送标签（--tags）', 'Block git push --tags', '显式推送单个标签不受影响', 'Single-tag pushes stay allowed', policy.blockPushTags === true],
        ],
        doc
      ),
      renderDrillRow(
        'rules-git-repos',
        L('管理全部仓库策略与拦截记录', 'Manage all repository policies & blocks'),
        L('查看全部仓库的分支保护、工作树规则与 24h 拦截记录', 'Per-repo protection, stale cleanup & 24h blocks'),
        reposSummary,
        doc
      ),
    ],
    '',
    doc
  );

  return fragmentWithDoc(doc, behaviorSection, safetySection);
}

export function renderL3GitWorkflow(state, { L, doc } = {}) {
  const div = settingsElement(doc, 'div');
  const span = settingsElement(doc, 'span');
  const section = (zh, en, children) => renderSectionL(L, zh, en, children, '', doc);
  const projSeg = (label, dir, attr, opts, isActive) =>
    renderSegGroup(label, opts.map(([val, lbl]) => renderSegBtn({ role: 'radio', 'data-ms-wf-proj-dir': dir, [attr]: val }, lbl, isActive(val), doc)), false, 'radiogroup', doc);
  const st = state?.gitWorkflowStatus || null;
  const projects = asList(st?.projectsSummary);
  const stale = asList(st?.staleProjects);
  const events = isArray(st?.recentEvents) ? st.recentEvents.slice(0, 5) : [];

  const healthWarnEl =
    st && (!st.guardActive || st.hookNode?.pinned === false)
      ? div(
          { className: 'agy-ms-wf-warn', 'data-ms-wf-warn': 'true' },
          div(
            'agy-ms-wf-warn-txt',
            h('strong', { doc }, L('保护未生效', 'Protection inactive')),
            '：',
            !st.pluginInstalled
              ? L('Git 工作流插件尚未同步或文件不完整。', 'Git workflow plugin is not synced or incomplete.')
              : !st.hookNode?.ok
                ? L(`Node 路径不可用（${st.hookNode?.nodeBin || 'node'}），请重新同步。`, `Node binary unavailable (${st.hookNode?.nodeBin || 'node'}). Re-sync plugin.`)
                : L('Node 路径未固定，请重新同步插件。', 'Unpinned Node path. Re-sync plugin.')
          ),
          renderActionBtn('wf-repair', L('重新同步', 'Re-sync'), '', {}, doc)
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
          : projSeg(proj.name, dir, ATTR_MS_WF_PROJ_MODE, modeOpts, (val) => (val === 'default' ? !proj.overrideMode : proj.overrideMode === val));
        const rkVal = (proj?.gates?.remoteKill || proj?.remoteKill) === 'dedicated' ? 'dedicated' : 'guarded';
        const rkEl = div(
          'agy-ms-wf-proj-sub',
          span('agy-ms-wf-sub-lbl', rkLabel),
          projSeg(`${proj.name} ${rkLabel}`, dir, ATTR_MS_WF_PROJ_REMOTE_KILL, rkOpts, (val) => rkVal === val)
        );
        return div('agy-ms-wf-proj-row', renderRowText(proj.name, proj.dirPath, doc), ctrlEl, rkEl);
      })
    : [renderDescRow(state?.gitWorkflowLoading ? L('正在扫描 Git 项目…', 'Scanning Git projects…') : L('暂未检测到本地 Git 项目。', 'No local Git projects detected yet.'), doc)];

  const staleEl = stale.length
    ? renderTools(
        [
          span({ className: UI_AGY_MS_ROW_DESC, style: { marginRight: 'auto' } }, L(`${stale.length} 条失效项目记录`, `${stale.length} stale entries`)),
          renderActionBtn('prune-git-workflow-stale', L('清理残留', 'Prune'), '', {}, doc),
        ],
        { style: { borderTop: '1px solid var(--ms-border)' } },
        doc
      )
    : null;

  const eventNodes = events.length
    ? events.map((ev) => {
        const tsLabel = ev.ts ? new Date(ev.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
        return div(
          'agy-ms-wf-event-row',
          div(
            'agy-ms-wf-event-meta',
            span('agy-ms-wf-event-repo', ev.repoName || L('策略', 'Policy')),
            span('agy-ms-wf-event-mode', ev.mode),
            tsLabel ? span('agy-ms-wf-event-time', tsLabel) : null
          ),
          div('agy-ms-wf-event-reason', ev.reason)
        );
      })
    : [renderDescRow(L('近期无拦截记录。', 'No recent blocks.'), doc)];

  return fragmentWithDoc(
    doc,
    healthWarnEl,
    section('分项目策略', 'Per-project policies', [
      renderDescRow(
        L(
          '远端安全守卫（仅在「高危命令确认弹窗 = 严格」时生效）：共享护栏拦截宽泛 pkill、rsync --delete 及远端 reset/clean；独占自主放宽单租户清理。',
          'Remote guard (applies in Strict command safety mode): Shared blocks broad pkill, rsync --delete & remote reset/clean; Dedicated relaxes single-tenant cleanup.'
        ),
        doc
      ),
      ...projectNodes,
      staleEl,
    ]),
    renderSection(L(`最近拦截（24h：${st?.denyCount24h || 0} 次）`, `Recent blocks (24h: ${st?.denyCount24h || 0})`), eventNodes, '', doc),
    renderNote(
      L('策略保存在本机，不向代码仓库写入配置文件。本地检查与远端分支保护配合使用效果最佳。', 'Policies are stored on this computer without modifying your repos. Pair with remote branch protection.'),
      doc
    )
  );
}
