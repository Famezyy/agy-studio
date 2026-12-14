/**
 * Pure-DOM View for AGY Studio Settings -> Working Guidelines (3-Layer Rule & Memory Tree).
 */
import { resolveActiveWorkspacePath } from '../../core/env.mjs';
import { fragmentWithDoc, h } from '../../shared/dom-kit.mjs';
import { renderActionBtn, renderCard, renderDescRow, renderDrillRow, renderRowText, renderSectionL, renderSegBtn, renderSegGroup, renderSwitchList } from './ui-primitives.mjs';

const GIT_MODE_OPTIONS = [['observe', '观察', 'Observe'], ['protect-main', '保护主分支', 'Protect main'], ['worktree-only', '仅工作树', 'Worktree only']];
const REMOTE_GUARD_OPTIONS = [['guarded', '共享护栏', 'Shared'], ['dedicated', '独占自主', 'Dedicated']];

function basenameOfPath(raw) {
  const parts = String(raw || '').trim().replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || '';
}

function truncateText(raw, maxLen = 96) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  return text.length <= maxLen ? text : `${text.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatLockKind(kind, L) {
  const norm = String(kind || '').trim().toLowerCase();
  if (norm === 'file' || norm === 'locked_file' || norm === 'lockedfile') return L('文件', 'File');
  if (norm === 'param' || norm === 'param_lock' || norm === 'paramlock') return L('参数', 'Param');
  if (norm === 'pattern' || norm === 'banned' || norm === 'banned_pattern' || norm === 'bannedpattern') return L('禁用', 'Banned');
  return norm ? String(kind) : L('锁', 'Lock');
}

export function formatWorkingGuidelinesSummary(p, L) {
  const memOn = p?.conversationMemoryEnabled !== false;
  const fastOn = p?.fastIoRulesEnabled !== false;
  return `${memOn ? L('记忆开', 'Memory on') : L('记忆关', 'Memory off')} · ${fastOn ? L('准则开', 'Conduct on') : L('准则关', 'Conduct off')}`;
}

function normalizeRuleTree(data, activeRepoRoot) {
  const sources = Array.isArray(data?.sources) ? data.sources : [];
  const rootSrc = data?.rootAgents || data?.tree?.rootAgents || data?.layers?.root ||
    sources.find((s) => s?.layer === 1 || s?.kind === 'root_agents' || /(?:^|[\\/])AGENTS\.md$/i.test(s?.path || s?.relPath || '')) || null;
  const rootPath = rootSrc?.path || (activeRepoRoot ? `${activeRepoRoot}/AGENTS.md` : '');
  const rootExists = Boolean(rootSrc?.exists);

  const rawRules = data?.onDemandRules || data?.rules || data?.tree?.rules || data?.layers?.rules ||
    sources.filter((s) => s?.layer === 2 || s?.kind === 'on_demand_rule' || /[\\/]\.agents[\\/]rules[\\/]/i.test(s?.path || s?.relPath || ''));
  const rules = (Array.isArray(rawRules) ? rawRules : []).filter((r) => r && (r.exists !== false));

  const memObj = data?.memory || data?.projectMemory || data?.tree?.memory || data?.layers?.memory ||
    sources.find((s) => s?.layer === 3 || /[\\/]\.agents[\\/]memory[\\/]MEMORY\.md$/i.test(s?.path || s?.relPath || '')) || null;
  const memPath = memObj?.indexPath || memObj?.path || (activeRepoRoot ? `${activeRepoRoot}/.agents/memory/MEMORY.md` : '');
  const memExists = Boolean(memObj?.exists || memObj?.indexExists);
  const rawNotes = Array.isArray(data?.recentNotes) ? data.recentNotes
    : Array.isArray(data?.recentMemoryNotes) ? data.recentMemoryNotes
    : Array.isArray(memObj?.recentNotes) ? memObj.recentNotes
    : Array.isArray(memObj?.notes) ? memObj.notes
    : data?.recentMemoryNote ? [data.recentMemoryNote] : [];
  return { rootSrc, rootPath, rootExists, rules, memObj, memPath, memExists, recentNotes: rawNotes.filter(Boolean) };
}

function renderSourceRow({ label, badge, exists, filePath, desc, repoRoot, actionEl, L, doc }) {
  const revealBtn = exists && filePath
    ? h('button', { type: 'button', className: 'agy-ms-btn agy-ms-gl-sm-btn', 'data-ms-gl-reveal': filePath, 'data-ms-gl-reveal-dir': repoRoot || '', doc }, L('定位', 'Reveal'))
    : null;
  return h('div', { className: 'agy-ms-gl-source-row', doc },
    h('div', { className: 'agy-ms-gl-source-main', doc },
      h('div', { className: 'agy-ms-gl-source-top', doc }, h('span', { className: 'agy-ms-gl-source-lbl', doc }, label), badge ? h('span', { className: 'agy-ms-gl-source-badge', 'data-exists': exists ? '1' : '0', doc }, badge) : null),
      desc ? h('div', { className: 'agy-ms-row-desc', doc }, desc) : null,
      filePath ? h('div', { className: 'agy-ms-gl-path', title: filePath, doc }, filePath) : null
    ),
    actionEl || revealBtn
  );
}

function renderProposalsSection(proposals, busy, L, doc) {
  if (!proposals.length) return null;
  const cards = proposals.map((prop) => {
    const pid = String(prop?.proposalId || prop?.id || '').trim();
    if (!pid) return null;
    const cid = String(prop?.cid || prop?.cascadeId || '').trim();
    const target = String(prop?.target || prop?.relPath || 'AGENTS.md').trim();
    const why = String(prop?.why || prop?.reason || '').trim();
    const diff = String(prop?.diff || prop?.patch || '').trim();
    return h(
      'div',
      { className: 'agy-ms-gl-sugg', 'data-ms-gl-proposal': pid, doc },
      h(
        'div',
        { className: 'agy-ms-gl-sugg-hdr', doc },
        h('span', { className: 'agy-ms-gl-sugg-title', doc }, why || L('待确认规则更新建议', 'Pending rule update proposal')),
        h('span', { className: 'agy-ms-gl-scope-tag', doc }, target)
      ),
      diff ? h('div', { className: 'agy-ms-gl-sugg-preview', doc }, h('pre', { className: 'agy-ms-gl-sugg-text', style: { margin: '0' }, doc }, diff)) : null,
      h(
        'div',
        { className: 'agy-ms-gl-sugg-actions', doc },
        renderActionBtn('gl-apply-proposal', L('采纳', 'Apply'), 'is-primary', { 'data-ms-gl-proposal-id': pid, 'data-ms-gl-proposal-cid': cid, disabled: busy }, doc),
        renderActionBtn('gl-dismiss-proposal', L('忽略', 'Dismiss'), '', { 'data-ms-gl-proposal-id': pid, 'data-ms-gl-proposal-cid': cid, disabled: busy }, doc)
      )
    );
  }).filter(Boolean);
  return cards.length ? renderSectionL(L, '待确认规则建议', 'Pending rule proposals', cards, 'agy-ms-gl-sugg-card', doc) : null;
}

export function renderL2WorkingGuidelines(p = {}, { state = {}, L, doc } = {}) {
  const data = state?.guidelinesData || null;
  const loading = Boolean(state?.guidelinesLoading);
  const busy = Boolean(state?.guidelinesBusy);
  const activeRepoRoot = data?.repoRoot || String(state?.guidelinesRepoOverride || '').trim() || resolveActiveWorkspacePath() || '';
  const projectName = data?.projectName || basenameOfPath(activeRepoRoot);

  const headerBar = h(
    'div',
    { className: 'agy-ms-gl-scope-bar', 'data-ms-gl-view': '1', doc },
    h(
      'div',
      { className: 'agy-ms-gl-scope-left', doc },
      h('span', { className: 'agy-ms-gl-scope-title', doc }, L('工作规范', 'Working guidelines')),
      projectName ? h('span', { className: 'agy-ms-gl-proj-chip', title: activeRepoRoot || projectName, 'data-ms-gl-project-chip': '1', doc }, projectName) : null
    )
  );

  const switchesCard = renderCard(
    renderSwitchList(
      L, 'studio',
      [
        ['conversationMemoryEnabled', '对话记忆', 'Conversation memory', '长对话压缩或换窗后继续遵守已确认决定，并记录项目备忘。', 'Keep honoring confirmed anchors across compactions and record project memory notes.', p?.conversationMemoryEnabled !== false],
        ['fastIoRulesEnabled', '通用行为准则', 'Agent conduct rules', '优先说明结果、明确验证范围，计划变化前先告知。', 'Lead with outcomes, state what was verified, and flag plan changes first.', p?.fastIoRulesEnabled !== false],
      ],
      doc
    ),
    '', doc
  );

  const rawProposals = Array.isArray(data?.pendingProposals) ? data.pendingProposals : data?.pendingProposal ? [data.pendingProposal] : [];
  const proposalsSection = renderProposalsSection(rawProposals, busy, L, doc);

  const { rootSrc, rootPath, rootExists, rules, memObj, memPath, memExists, recentNotes } = normalizeRuleTree(data, activeRepoRoot);
  const subhead = (zh, en, topBorder = true) => h('div', { className: 'agy-ms-adv-subhdr', style: topBorder ? null : { borderTop: 'none' }, doc }, L(zh, en));
  const rootLines = Number(rootSrc?.lineCount || rootSrc?.count || 0);
  const memCount = Number(memObj?.topicCount || memObj?.noteCount || memObj?.count || recentNotes.length || 0);

  const treeNodes = loading && !data
    ? [renderDescRow(L('正在读取三层规则与备忘树…', 'Loading 3-layer rule & memory tree…'), doc)]
    : [
        subhead('第 1 层 · 根路由 AGENTS.md', 'Layer 1 · Root AGENTS.md', false),
        renderSourceRow({
          label: 'AGENTS.md',
          badge: rootExists ? (rootLines > 0 ? L(`${rootLines} 行`, `${rootLines} lines`) : L('已启用', 'Active')) : L('未创建', 'Not found'),
          exists: rootExists, filePath: rootPath, repoRoot: activeRepoRoot, L, doc,
        }),
        subhead('第 2 层 · 按需规则 (.agents/rules/*.md)', 'Layer 2 · On-demand rules (.agents/rules/*.md)'),
        ...(rules.length
          ? rules.map((r) => renderSourceRow({
              label: String(r?.relPath || r?.name || r?.label || basenameOfPath(r?.path) || '.agents/rules/*.md'),
              badge: String(r?.trigger || L('按需加载', 'On-demand')),
              exists: true, filePath: r?.path || '', desc: r?.description ? truncateText(r.description, 88) : '',
              repoRoot: activeRepoRoot, L, doc,
            }))
          : [renderDescRow(L('暂无 .agents/rules/*.md 按需规则文件。', 'No .agents/rules/*.md on-demand rule files found.'), doc)]),
        subhead('第 3 层 · 项目备忘 (.agents/memory/)', 'Layer 3 · Project memory (.agents/memory/)'),
        renderSourceRow({
          label: '.agents/memory/MEMORY.md',
          badge: memExists ? (memCount > 0 ? L(`${memCount} 条`, `${memCount} notes`) : L('已启用', 'Active')) : L('未创建', 'Not found'),
          exists: memExists, filePath: memPath, repoRoot: activeRepoRoot, L, doc,
        }),
        ...recentNotes.slice(0, 6).map((note) => {
          const nid = String(note?.noteId || note?.id || '').trim();
          const cid = String(note?.cid || note?.cascadeId || '').trim();
          const rel = String(note?.relPath || (note?.topic ? `.agents/memory/${note.topic}.md` : '.agents/memory/MEMORY.md'));
          return renderSourceRow({
            label: rel, badge: L('近期备忘', 'Recent note'), exists: Boolean(note?.path), filePath: '',
            desc: truncateText(note?.text || note?.summary || '', 110), repoRoot: activeRepoRoot,
            actionEl: nid ? renderActionBtn('gl-undo-note', L('撤销', 'Undo'), 'agy-ms-gl-sm-btn', { 'data-ms-gl-note-id': nid, 'data-ms-gl-note-cid': cid, disabled: busy }, doc) : null,
            L, doc,
          });
        }),
      ];
  const treeSection = renderSectionL(L, '三层规则与备忘（只读）', '3-layer rules & memory (read-only)', treeNodes, 'agy-ms-gl-tree-card', doc);

  const gp = data?.gitProtection || null;
  const gpDir = gp?.repoRoot || activeRepoRoot;
  const activeMode = gp?.overrideMode || gp?.effectiveMode || 'observe';
  const rkVal = gp?.remoteKill === 'dedicated' ? 'dedicated' : 'guarded';
  const gitBlock = gp
    ? h(
        'div',
        { className: 'agy-ms-wf-proj-row', 'data-ms-gl-git-block': '1', doc },
        renderRowText(L('当前项目保护模式', 'Current project protection'), gpDir, doc),
        gp.localGuardrailActive
          ? h('span', { className: 'agy-ms-wf-lock', doc }, L('仅工作树 · 仓库规则', 'Worktree only · Repo rule'))
          : renderSegGroup(L('Git 保护模式', 'Git protection mode'), GIT_MODE_OPTIONS.map(([val, zh, en]) => renderSegBtn({ role: 'radio', 'data-ms-wf-proj-dir': gpDir, 'data-ms-wf-proj-mode': val }, L(zh, en), activeMode === val, doc)), false, 'radiogroup', doc),
        h('div', { className: 'agy-ms-wf-proj-sub', doc }, h('span', { className: 'agy-ms-wf-sub-lbl', doc }, L('远端安全守卫', 'Remote guard')), renderSegGroup(L('远端安全守卫', 'Remote guard'), REMOTE_GUARD_OPTIONS.map(([val, zh, en]) => renderSegBtn({ role: 'radio', 'data-ms-wf-proj-dir': gpDir, 'data-ms-wf-proj-remote-kill': val }, L(zh, en), rkVal === val, doc)), false, 'radiogroup', doc))
      )
    : renderDescRow(L('当前目录未检测到 Git 仓库。', 'No Git repository detected for this folder.'), doc);

  const locks = data?.deterministicLocks || data?.locks || null;
  const lockItems = Array.isArray(locks?.items) ? locks.items.slice(0, 6) : [];
  const locksBlock = locks?.present
    ? h(
        'div',
        { className: 'agy-ms-gl-locks-box', 'data-ms-gl-locks': 'present', doc },
        h(
          'div',
          { className: 'agy-ms-gl-locks-counts', doc },
          h('span', { className: 'agy-ms-gl-lock-pill', doc }, L(`锁定文件 ${Number(locks.lockedFilesCount) || 0}`, `${Number(locks.lockedFilesCount) || 0} locked files`)),
          h('span', { className: 'agy-ms-gl-lock-pill', doc }, L(`参数锁 ${Number(locks.paramLocksCount) || 0}`, `${Number(locks.paramLocksCount) || 0} param locks`)),
          h('span', { className: 'agy-ms-gl-lock-pill', doc }, L(`禁用模式 ${Number(locks.bannedPatternsCount) || 0}`, `${Number(locks.bannedPatternsCount) || 0} banned patterns`))
        ),
        lockItems.length
          ? h('ul', { className: 'agy-ms-gl-lock-list', doc }, lockItems.map((it) => h('li', { className: 'agy-ms-gl-lock-item', doc }, h('span', { className: 'agy-ms-gl-lock-kind', doc }, formatLockKind(it?.kind, L)), h('code', { className: 'agy-ms-gl-lock-lbl', doc }, String(it?.label || '')), it?.quote ? h('span', { className: 'agy-ms-gl-lock-quote', doc }, String(it.quote)) : null)))
          : null,
        locks.locksFile
          ? h('div', { className: 'agy-ms-gl-locks-foot', doc }, h('span', { className: 'agy-ms-row-desc', doc }, L('只读展示，不会自动修改锁文件。', 'Read-only; lock files are never edited automatically.')), h('button', { type: 'button', className: 'agy-ms-btn agy-ms-gl-sm-btn', 'data-ms-gl-reveal': locks.locksFile, 'data-ms-gl-reveal-dir': activeRepoRoot, doc }, L('查看 locks.json', 'Reveal locks.json')))
          : null
      )
    : renderDescRow(L('当前项目未配置 .agents/locks.json', 'No .agents/locks.json configured for this project'), doc);

  const govSection = renderSectionL(
    L, 'Git 保护与确定性锁', 'Git protection & deterministic locks',
    [gitBlock, renderDrillRow('workspace-git-workflow', L('管理全部仓库策略', 'Manage all repository policies'), L('查看全部仓库的分支保护、工作树规则与拦截记录', 'Default policy, per-repo protection & recent blocks'), '', doc), subhead('确定性锁 (.agents/locks.json)', 'Deterministic locks (.agents/locks.json)'), locksBlock],
    'agy-ms-gl-gov-card', doc
  );

  return fragmentWithDoc(doc, headerBar, switchesCard, proposalsSection, treeSection, govSection);
}
