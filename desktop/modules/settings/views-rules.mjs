/**
 * Pure-DOM Views for AGY Studio Settings -> Rules & Safety (L2 Rules + L3 Repo Policies).
 */
import {
  actionButton, classDiv, classSpan, ATTR_MS_WF_PROJ_MODE, ATTR_MS_WF_PROJ_REMOTE_KILL,
  SEL_AGENTS_MEMORY_MEMORY_MD, UI_AGY_MS_ROW_DESC,
} from '../../core/dom.mjs';
import { resolveActiveWorkspacePath, asList, asText, isArray, lowerText, trimText } from '../../core/env.mjs';
import { fragmentWithDoc, h } from '../../../studio/shared/dom-kit.mjs';
import {
  settingsElement, renderActionBtn, renderDescRow, renderDrillRow, renderNote, renderRowText,
  renderSection, renderSectionL, renderSegBtn, renderSegGroup, renderSegRowL, renderSwitchList, renderTools,
} from './ui-primitives.mjs';

const UI_AGY_MS_BTN_GL_SM = 'agy-ms-btn agy-ms-gl-sm-btn';
const UI_AGY_MS_GL_LOCK_PILL = 'agy-ms-gl-lock-pill';

const WF_MODE_LABELS = {
  observe: ['观察', 'Observe'],
  'protect-main': ['保护主分支', 'Protect main'],
  'worktree-only': ['仅工作树', 'Worktree only'],
};
const GIT_MODE_OPTIONS = [['observe', '观察', 'Observe'], ['protect-main', '保护主分支', 'Protect main'], ['worktree-only', '仅工作树', 'Worktree only']];
const REMOTE_GUARD_OPTIONS = [['guarded', '共享护栏', 'Shared'], ['dedicated', '独占自主', 'Dedicated']];

function basenameOfPath(raw) {
  const parts = trimText(raw).replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || '';
}

function truncateText(raw, maxLen = 96) {
  const txt = asText(raw).replace(/\s+/g, ' ').trim();
  return txt.length <= maxLen ? txt : `${txt.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatLockKind(kind, L) {
  const norm = lowerText(kind);
  if (norm === 'file' || norm === 'locked_file' || norm === 'lockedfile') return L('文件', 'File');
  if (norm === 'param' || norm === 'param_lock' || norm === 'paramlock') return L('参数', 'Param');
  if (norm === 'pattern' || norm === 'banned' || norm === 'banned_pattern' || norm === 'bannedpattern') return L('禁用', 'Banned');
  return norm ? String(kind) : L('锁', 'Lock');
}

export function formatRulesSummary(p, L) {
  const memOn = p?.conversationMemoryEnabled !== false;
  const guard = p?.commandGuardMode || 'catastrophic';
  const guardLbl = guard === 'strict' ? L('严格', 'Strict') : guard === 'off' ? L('弹窗关', 'Guard off') : L('灾难兜底', 'Catastrophic');
  return `${memOn ? L('记忆开', 'Memory on') : L('记忆关', 'Memory off')} · ${guardLbl}`;
}

export const formatWorkingGuidelinesSummary = formatRulesSummary;

function normalizeRuleTree(data, activeRepoRoot) {
  const sources = asList(data?.sources);
  const rootSrc = data?.rootAgents || data?.tree?.rootAgents || data?.layers?.root ||
    sources.find((src) => src?.layer === 1 || src?.kind === 'root_agents' || /(?:^|[\\/])AGENTS\.md$/i.test(src?.path || src?.relPath || '')) || null;
  const rootPath = rootSrc?.path || (activeRepoRoot ? `${activeRepoRoot}/AGENTS.md` : '');
  const rootExists = Boolean(rootSrc?.exists);
  const rawRules = data?.onDemandRules || data?.rules || data?.tree?.rules || data?.layers?.rules ||
    sources.filter((src) => src?.layer === 2 || src?.kind === 'on_demand_rule' || /[\\/]\.agents[\\/]rules[\\/]/i.test(src?.path || src?.relPath || ''));
  const rules = asList(rawRules).filter((rule) => rule && (rule.exists !== false));
  const memObj = data?.memory || data?.projectMemory || data?.tree?.memory || data?.layers?.memory ||
    sources.find((src) => src?.layer === 3 || /[\\/]\.agents[\\/]memory[\\/]MEMORY\.md$/i.test(src?.path || src?.relPath || '')) || null;
  const memPath = memObj?.indexPath || memObj?.path || (activeRepoRoot ? `${activeRepoRoot}/.agents/memory/MEMORY.md` : '');
  const memExists = Boolean(memObj?.exists || memObj?.indexExists);
  const rawNotes = isArray(data?.recentNotes) ? data.recentNotes
    : isArray(data?.recentMemoryNotes) ? data.recentMemoryNotes
    : isArray(memObj?.recentNotes) ? memObj.recentNotes
    : isArray(memObj?.notes) ? memObj.notes : data?.recentMemoryNote ? [data.recentMemoryNote] : [];
  return { rootSrc, rootPath, rootExists, rules, memObj, memPath, memExists, recentNotes: rawNotes.filter(Boolean) };
}

function renderSourceRow({ label, badge, exists, filePath, desc, repoRoot, actionEl, L, doc }) {
  const revealBtn = exists && filePath
    ? actionButton(h, { className: UI_AGY_MS_BTN_GL_SM, 'data-ms-gl-reveal': filePath, 'data-ms-gl-reveal-dir': repoRoot || '', doc }, L('定位', 'Reveal'))
    : null;
  return h(
    'div',
    { className: 'agy-ms-gl-source-row', doc },
    classDiv(
      h,
      'agy-ms-gl-source-main',
      doc,
      classDiv(
        h,
        'agy-ms-gl-source-top',
        doc,
        classSpan(h, 'agy-ms-gl-source-lbl', doc, label),
        badge ? h('span', { className: 'agy-ms-gl-source-badge', 'data-exists': exists ? '1' : '0', doc }, badge) : null
      ),
      desc ? classDiv(h, UI_AGY_MS_ROW_DESC, doc, desc) : null,
      filePath ? h('div', { className: 'agy-ms-gl-path', title: filePath, doc }, filePath) : null
    ),
    actionEl || revealBtn
  );
}

function renderProposalsSection(proposals, busy, L, doc) {
  if (!proposals.length) return null;
  const cards = proposals.map((prop) => {
    const pid = trimText(prop?.proposalId || prop?.id);
    if (!pid) return null;
    const cid = trimText(prop?.cid || prop?.cascadeId);
    const target = String(prop?.target || prop?.relPath || 'AGENTS.md').trim();
    const why = trimText(prop?.why || prop?.reason);
    const diff = trimText(prop?.diff || prop?.patch);
    return h(
      'div',
      { className: 'agy-ms-gl-sugg', 'data-ms-gl-proposal': pid, doc },
      classDiv(
        h,
        'agy-ms-gl-sugg-hdr',
        doc,
        classSpan(h, 'agy-ms-gl-sugg-title', doc, why || L('待确认规则更新建议', 'Pending rule update proposal')),
        classSpan(h, 'agy-ms-gl-scope-tag', doc, target)
      ),
      diff ? classDiv(h, 'agy-ms-gl-sugg-preview', doc, h('pre', { className: 'agy-ms-gl-sugg-text', style: { margin: '0' }, doc }, diff)) : null,
      classDiv(
        h,
        'agy-ms-gl-sugg-actions',
        doc,
        renderActionBtn('gl-apply-proposal', L('采纳', 'Apply'), 'is-primary', { 'data-ms-gl-proposal-id': pid, 'data-ms-gl-proposal-cid': cid, disabled: busy }, doc),
        renderActionBtn('gl-dismiss-proposal', L('忽略', 'Dismiss'), '', { 'data-ms-gl-proposal-id': pid, 'data-ms-gl-proposal-cid': cid, disabled: busy }, doc)
      )
    );
  }).filter(Boolean);
  return cards.length ? renderSectionL(L, '待确认规则建议', 'Pending rule proposals', cards, 'agy-ms-gl-sugg-card', doc) : null;
}

export function renderL2Rules(p = {}, { state = {}, L, doc } = {}) {
  const data = state?.guidelinesData || null;
  const loading = Boolean(state?.guidelinesLoading);
  const busy = Boolean(state?.guidelinesBusy);
  const activeRepoRoot = data?.repoRoot || trimText(state?.guidelinesRepoOverride) || resolveActiveWorkspacePath() || '';
  const projectName = data?.projectName || basenameOfPath(activeRepoRoot);

  const headerBar = h(
    'div',
    { className: 'agy-ms-gl-scope-bar', 'data-ms-gl-view': '1', doc },
    classDiv(
      h,
      'agy-ms-gl-scope-left',
      doc,
      classSpan(h, 'agy-ms-gl-scope-title', doc, L('工作规范与项目上下文', 'Guidelines & project context')),
      projectName ? h('span', { className: 'agy-ms-gl-proj-chip', title: activeRepoRoot || projectName, 'data-ms-gl-project-chip': '1', doc }, projectName) : null
    )
  );

  const rawProposals = isArray(data?.pendingProposals) ? data.pendingProposals : data?.pendingProposal ? [data.pendingProposal] : [];
  const proposalsSection = renderProposalsSection(rawProposals, busy, L, doc);
  const { rootSrc, rootPath, rootExists, rules, memObj, memPath, memExists, recentNotes } = normalizeRuleTree(data, activeRepoRoot);
  const subhead = (zh, en, topBorder = true) => h('div', { className: 'agy-ms-adv-subhdr', style: topBorder ? null : { borderTop: 'none' }, doc }, L(zh, en));
  const rootLines = Number(rootSrc?.lineCount || rootSrc?.count || 0);
  const memCount = Number(memObj?.topicCount || memObj?.noteCount || memObj?.count || recentNotes.length || 0);

  const treeNodes = loading && !data
    ? [renderDescRow(L('正在读取三层规则与备忘树…', 'Loading 3-layer rule & memory tree…'), doc)]
    : [
        subhead('第 1 层 · 根路由 AGENTS.md', 'Layer 1 · Root AGENTS.md', true),
        renderSourceRow({
          label: 'AGENTS.md',
          badge: rootExists ? (rootLines > 0 ? L(`${rootLines} 行`, `${rootLines} lines`) : L('已启用', 'Active')) : L('未创建', 'Not found'),
          exists: rootExists, filePath: rootPath, repoRoot: activeRepoRoot, L, doc,
        }),
        subhead('第 2 层 · 按需规则 (.agents/rules/*.md)', 'Layer 2 · On-demand rules (.agents/rules/*.md)'),
        ...(rules.length
          ? rules.map((rule) => renderSourceRow({
              label: String(rule?.relPath || rule?.name || rule?.label || basenameOfPath(rule?.path) || '.agents/rules/*.md'),
              badge: String(rule?.trigger || L('按需加载', 'On-demand')),
              exists: true, filePath: rule?.path || '', desc: rule?.description ? truncateText(rule.description, 88) : '',
              repoRoot: activeRepoRoot, L, doc,
            }))
          : [renderDescRow(L('暂无 .agents/rules/*.md 按需规则文件。', 'No .agents/rules/*.md on-demand rule files found.'), doc)]),
        subhead('第 3 层 · 项目备忘 (.agents/memory/)', 'Layer 3 · Project memory (.agents/memory/)'),
        renderSourceRow({
          label: SEL_AGENTS_MEMORY_MEMORY_MD,
          badge: memExists ? (memCount > 0 ? L(`${memCount} 条`, `${memCount} notes`) : L('已启用', 'Active')) : L('未创建', 'Not found'),
          exists: memExists, filePath: memPath, repoRoot: activeRepoRoot, L, doc,
        }),
        ...recentNotes.slice(0, 6).map((note) => {
          const nid = trimText(note?.noteId || note?.id);
          const cid = trimText(note?.cid || note?.cascadeId);
          const rel = String(note?.relPath || (note?.topic ? `.agents/memory/${note.topic}.md` : SEL_AGENTS_MEMORY_MEMORY_MD));
          return renderSourceRow({
            label: rel,
            badge: L('近期备忘', 'Recent note'),
            exists: Boolean(note?.path),
            filePath: '',
            desc: truncateText(note?.text || note?.summary || '', 110),
            repoRoot: activeRepoRoot,
            actionEl: nid ? renderActionBtn('gl-undo-note', L('撤销', 'Undo'), 'agy-ms-gl-sm-btn', { 'data-ms-gl-note-id': nid, 'data-ms-gl-note-cid': cid, disabled: busy }, doc) : null,
            L,
            doc,
          });
        }),
      ];

  const locks = data?.deterministicLocks || data?.locks || null;
  const lockItems = isArray(locks?.items) ? locks.items.slice(0, 6) : [];
  const locksBlock = locks?.present
    ? h(
        'div',
        { className: 'agy-ms-gl-locks-box', 'data-ms-gl-locks': 'present', doc },
        classDiv(
          h,
          'agy-ms-gl-locks-counts',
          doc,
          classSpan(h, UI_AGY_MS_GL_LOCK_PILL, doc, L(`锁定文件 ${Number(locks.lockedFilesCount) || 0}`, `${Number(locks.lockedFilesCount) || 0} locked files`)),
          classSpan(h, UI_AGY_MS_GL_LOCK_PILL, doc, L(`参数锁 ${Number(locks.paramLocksCount) || 0}`, `${Number(locks.paramLocksCount) || 0} param locks`)),
          classSpan(h, UI_AGY_MS_GL_LOCK_PILL, doc, L(`禁用模式 ${Number(locks.bannedPatternsCount) || 0}`, `${Number(locks.bannedPatternsCount) || 0} banned patterns`))
        ),
        lockItems.length
          ? h(
              'ul',
              { className: 'agy-ms-gl-lock-list', doc },
              lockItems.map((item) => h(
                'li',
                { className: 'agy-ms-gl-lock-item', doc },
                classSpan(h, 'agy-ms-gl-lock-kind', doc, formatLockKind(item?.kind, L)),
                h('code', { className: 'agy-ms-gl-lock-lbl', doc }, asText(item?.label)),
                item?.quote ? classSpan(h, 'agy-ms-gl-lock-quote', doc, String(item.quote)) : null
              ))
            )
          : null,
        locks.locksFile
          ? classDiv(
              h,
              'agy-ms-gl-locks-foot',
              doc,
              classSpan(h, UI_AGY_MS_ROW_DESC, doc, L('只读展示，不会自动修改锁文件。', 'Read-only; lock files are never edited automatically.')),
              actionButton(h, { className: UI_AGY_MS_BTN_GL_SM, 'data-ms-gl-reveal': locks.locksFile, 'data-ms-gl-reveal-dir': activeRepoRoot, doc }, L('查看 locks.json', 'Reveal locks.json'))
            )
          : null
      )
    : renderDescRow(L('当前项目未配置 .agents/locks.json', 'No .agents/locks.json configured for this project'), doc);

  const guidelinesSection = renderSectionL(
    L,
    '工作规范与记忆',
    'Guidelines & memory',
    [
      ...renderSwitchList(
        L,
        'studio',
        [
          ['conversationMemoryEnabled', '对话记忆', 'Conversation memory', '长对话压缩或换窗后继续遵守已确认决定，并记录项目备忘。', 'Keep honoring confirmed anchors across compactions and record project memory notes.', p?.conversationMemoryEnabled !== false],
          ['fastIoRulesEnabled', '通用行为准则', 'Agent conduct rules', '优先用大白话给结论、未完成项与下一步，技术细节收进末尾凭据。', 'Lead with plain-language outcomes, gaps, and next steps; tuck proof into Evidence.', p?.fastIoRulesEnabled !== false],
        ],
        doc
      ),
      ...treeNodes,
      subhead('确定性锁 (.agents/locks.json)', 'Deterministic locks (.agents/locks.json)'),
      locksBlock,
    ],
    'agy-ms-gl-tree-card',
    doc
  );

  const wfSt = state?.gitWorkflowStatus || null;
  const policy = wfSt?.policy || { defaultMode: 'observe', blockForcePushProtected: true, blockPushTags: false };
  const gp = data?.gitProtection || null;
  const gpDir = gp?.repoRoot || activeRepoRoot;
  const normDir = String(gpDir || '').replace(/[\\/]+$/, '').toLowerCase();
  const matchedProj = normDir && isArray(wfSt?.projectsSummary)
    ? wfSt.projectsSummary.find((it) => String(it?.dirPath || it?.repoRoot || '').replace(/[\\/]+$/, '').toLowerCase() === normDir) || null
    : null;
  const activeMode = gp?.overrideMode || gp?.effectiveMode || 'observe';
  const rkRaw = gp?.gates?.remoteKill || matchedProj?.gates?.remoteKill || gp?.remoteKill || matchedProj?.remoteKill;
  const rkVal = rkRaw === 'dedicated' ? 'dedicated' : 'guarded';
  const gitBlock = gp
    ? h(
        'div',
        { className: 'agy-ms-wf-proj-row', 'data-ms-gl-git-block': '1', doc },
        renderRowText(L('当前项目保护模式', 'Current project protection'), gpDir, doc),
        gp.localGuardrailActive
          ? classSpan(h, 'agy-ms-wf-lock', doc, L('仅工作树 · 仓库规则', 'Worktree only · Repo rule'))
          : renderSegGroup(
              L('Git 保护模式', 'Git protection mode'),
              GIT_MODE_OPTIONS.map(([val, zh, en]) => renderSegBtn({ role: 'radio', 'data-ms-wf-proj-dir': gpDir, 'data-ms-wf-proj-mode': val }, L(zh, en), activeMode === val, doc)),
              false,
              'radiogroup',
              doc
            ),
        classDiv(
          h,
          'agy-ms-wf-proj-sub',
          doc,
          classSpan(h, 'agy-ms-wf-sub-lbl', doc, L('远端安全守卫', 'Remote guard')),
          renderSegGroup(
            L('远端安全守卫', 'Remote guard'),
            REMOTE_GUARD_OPTIONS.map(([val, zh, en]) => renderSegBtn({ role: 'radio', 'data-ms-wf-proj-dir': gpDir, 'data-ms-wf-proj-remote-kill': val }, L(zh, en), rkVal === val, doc)),
            false,
            'radiogroup',
            doc
          )
        )
      )
    : renderDescRow(L('当前目录未检测到 Git 仓库。', 'No Git repository detected for this folder.'), doc);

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
      gitBlock,
      renderDrillRow(
        'rules-git-repos',
        L('管理全部仓库策略与拦截记录', 'Manage all repository policies & blocks'),
        L('查看全部仓库的分支保护、工作树规则与 24h 拦截记录', 'Per-repo protection, stale cleanup & 24h blocks'),
        reposSummary,
        doc
      ),
    ],
    'agy-ms-gl-gov-card',
    doc
  );

  return fragmentWithDoc(doc, headerBar, proposalsSection, guidelinesSection, safetySection);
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
