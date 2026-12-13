/**
 * Pure-DOM View for AGY Studio Settings -> Working Guidelines (工作规范).
 */
import { resolveActiveWorkspacePath } from '../../core/env.mjs';
import { fragmentWithDoc, h } from '../../shared/dom-kit.mjs';
import {
  renderActionBtn,
  renderCard,
  renderDescRow,
  renderDisclosure,
  renderDrillRow,
  renderRowText,
  renderSectionL,
  renderSegBtn,
  renderSegGroup,
  renderSwitchList,
  renderSwitchRow,
} from './ui-primitives.mjs';

const GIT_MODE_OPTIONS = [
  ['observe', '观察', 'Observe'],
  ['protect-main', '保护主分支', 'Protect main'],
  ['worktree-only', '仅工作树', 'Worktree only'],
];

const REMOTE_GUARD_OPTIONS = [
  ['guarded', '共享护栏', 'Shared'],
  ['dedicated', '独占自主', 'Dedicated'],
];

function basenameOfPath(raw) {
  const cleaned = String(raw || '').trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || '';
}

function truncateText(raw, maxLen = 72) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatLockKind(kind, L) {
  const norm = String(kind || '').trim().toLowerCase();
  if (norm === 'file' || norm === 'locked_file' || norm === 'lockedfile') return L('文件', 'File');
  if (norm === 'param' || norm === 'param_lock' || norm === 'paramlock') return L('参数', 'Param');
  if (norm === 'pattern' || norm === 'banned' || norm === 'banned_pattern' || norm === 'bannedpattern') {
    return L('禁用', 'Banned');
  }
  return norm ? String(kind) : L('锁', 'Lock');
}

function resolveAlwaysSourceTag(item, L) {
  if (item?.sourceLabel) return String(item.sourceLabel);
  const kind = String(item?.sourceKind || '').trim().toLowerCase();
  if (kind === 'personal_pref' || kind === 'personal') return L('个人保存', 'Saved');
  if (kind === 'behavior_plugin') return L('行为准则', 'Conduct');
  if (kind === 'repo_rule' || kind === 'repo') return L('项目规则', 'Project');
  if (kind === 'git_policy') return L('Git 保护', 'Git');
  if (kind === 'locks') return L('确定性锁', 'Locks');
  return '';
}

export function formatWorkingGuidelinesSummary(p, L) {
  const memOn = p?.conversationMemoryEnabled !== false;
  const learnOn = p?.learnFromCorrectionsEnabled !== false;
  return `${memOn ? L('记忆开', 'Memory on') : L('记忆关', 'Memory off')} · ${learnOn ? L('学习开', 'Learning on') : L('学习关', 'Learning off')}`;
}

function renderSuggestionCard(suggestion, currentScope, busy, L, doc) {
  if (!suggestion || typeof suggestion !== 'object') return null;
  const sScope = suggestion.scope === 'global' ? 'global' : suggestion.scope === 'project' ? 'project' : currentScope;
  const scopeBadgeLbl = sScope === 'global' ? L('全局', 'Global') : L('当前项目', 'Current project');
  const scopePhrase = sScope === 'global' ? L('全局', 'global guidelines') : L('当前项目', 'this project');
  const count = Math.max(2, Number(suggestion.chatCount) || 2);

  let headline;
  if (suggestion.trigger === 'explicit_rule') {
    headline = L(`检测到长期规则声明，保存到${scopePhrase}？`, `Long-term rule detected. Save for ${scopePhrase}?`);
  } else if (suggestion.trigger === 'recurring' || Number(suggestion.chatCount) >= 2) {
    headline = L(
      `你已在 ${count} 个独立对话中提到这项要求，保存到${scopePhrase}？`,
      `Requested in ${count} separate chats. Save for ${scopePhrase}?`
    );
  } else {
    headline = L(`检测到可保存的工作要求，保存到${scopePhrase}？`, `Save this guideline for ${scopePhrase}?`);
  }

  const proposedText = String(suggestion.proposedText || suggestion.summary || '').trim();
  const evidencePreview = String(suggestion.evidencePreview || '').trim();
  const showEvidence = Boolean(evidencePreview && evidencePreview !== proposedText);
  const requiresApproval = Boolean(suggestion.requiresRepoApproval);

  const actions = requiresApproval
    ? [
        renderActionBtn('gl-copy-suggestion', L('复制内容', 'Copy'), 'is-primary', { disabled: busy }, doc),
        renderActionBtn('gl-dismiss-suggestion', L('忽略', 'Ignore'), '', { disabled: busy }, doc),
      ]
    : [
        renderActionBtn('gl-save-suggestion', L('保存', 'Save'), 'is-primary', { disabled: busy }, doc),
        renderActionBtn('gl-dismiss-suggestion', L('忽略', 'Ignore'), '', { disabled: busy }, doc),
      ];

  return renderCard(
    h(
      'div',
      { className: 'agy-ms-gl-sugg', 'data-ms-gl-suggestion': '1', doc },
      h(
        'div',
        { className: 'agy-ms-gl-sugg-hdr', doc },
        h('span', { className: 'agy-ms-gl-sugg-title', doc }, headline),
        h('span', { className: 'agy-ms-gl-scope-tag', doc }, scopeBadgeLbl)
      ),
      h(
        'div',
        { className: 'agy-ms-gl-sugg-preview', doc },
        h('div', { className: 'agy-ms-gl-sugg-text', doc }, proposedText || L('（无预览内容）', '(No preview text)')),
        showEvidence ? h('div', { className: 'agy-ms-gl-sugg-evidence', doc }, evidencePreview) : null
      ),
      requiresApproval
        ? h(
            'div',
            { className: 'agy-ms-inline-hint', 'data-tone': 'info', doc },
            L(
              '共享仓库规范与锁定文件不会自动改写，请复制后手动确认更新。',
              'Shared repository rules and locks are never edited automatically. Copy and review before updating.'
            )
          )
        : null,
      h('div', { className: 'agy-ms-gl-sugg-actions', doc }, actions)
    ),
    'agy-ms-gl-sugg-card',
    doc
  );
}

function renderUndoBar(undoItem, busy, L, doc) {
  if (!undoItem || !undoItem.id) return null;
  const preview = truncateText(undoItem.text, 64);
  const statusText = preview
    ? L(`已保存：${preview}`, `Saved: ${preview}`)
    : L('已保存到工作规范', 'Saved to working guidelines');

  return h(
    'div',
    { className: 'agy-ms-gl-undo-bar', role: 'status', 'data-ms-gl-undo-bar': '1', doc },
    h('span', { className: 'agy-ms-gl-undo-txt', doc }, statusText),
    renderActionBtn('gl-undo', L('撤销', 'Undo'), 'agy-ms-gl-sm-btn', { 'data-ms-gl-undo-id': undoItem.id, disabled: busy }, doc)
  );
}

function renderAlwaysFollowSection(items, { scope, loading, hasData, busy, L, doc }) {
  let content;
  if (items.length > 0) {
    content = h(
      'ul',
      { className: 'agy-ms-gl-list', 'data-ms-gl-always-list': '1', doc },
      items.map((item) => {
        const text = String(item?.text || '').trim();
        if (!text) return null;
        const removable = item?.removable === true && Boolean(item?.id);
        const srcTag = resolveAlwaysSourceTag(item, L);
        return h(
          'li',
          { className: 'agy-ms-gl-item', doc },
          h('span', { className: 'agy-ms-gl-bullet', 'aria-hidden': 'true', doc }, '•'),
          h(
            'div',
            { className: 'agy-ms-gl-item-body', doc },
            h('span', { className: 'agy-ms-gl-item-text', doc }, text),
            srcTag ? h('span', { className: 'agy-ms-gl-src-tag', doc }, srcTag) : null
          ),
          removable
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'agy-ms-gl-rm-btn',
                  'data-ms-gl-remove': item.id,
                  'aria-label': L(`移除规则：${truncateText(text, 32)}`, `Remove rule: ${truncateText(text, 32)}`),
                  title: L('移除', 'Remove'),
                  disabled: busy,
                  doc,
                },
                '×'
              )
            : null
        );
      })
    );
  } else if (loading && !hasData) {
    content = renderDescRow(L('正在读取工作规范…', 'Loading working guidelines…'), doc);
  } else {
    const emptyMsg =
      scope === 'project'
        ? L('暂无项目自定义规则', 'No project-specific rules yet')
        : L('暂无全局自定义规则', 'No global custom rules yet');
    content = renderDescRow(emptyMsg, doc);
  }

  return renderSectionL(L, '始终遵守', 'Always follow', content, 'agy-ms-gl-always-card', doc);
}

function renderAdvancedBody(p, data, { scope, activeRepoRoot, loading, busy, L, doc }) {
  const subhead = (zh, en, topBorder) =>
    h(
      'div',
      {
        className: 'agy-ms-adv-subhdr',
        style: topBorder ? null : { borderTop: 'none' },
        doc,
      },
      L(zh, en)
    );

  // 1) Rule sources + General agent conduct + Rule health findings
  const sources = Array.isArray(data?.sources) ? data.sources : [];
  const sourceNodes = sources.length
    ? sources.map((src) => {
        const count = Number(src?.count) || 0;
        const statusLbl = src?.exists
          ? count > 0
            ? L(`${count} 条`, `${count}`)
            : L('已启用', 'Active')
          : L('未创建', 'Not found');
        const label = src?.label || src?.kind || L('规则文件', 'Rule file');
        return h(
          'div',
          { className: 'agy-ms-gl-source-row', doc },
          h(
            'div',
            { className: 'agy-ms-gl-source-main', doc },
            h(
              'div',
              { className: 'agy-ms-gl-source-top', doc },
              h('span', { className: 'agy-ms-gl-source-lbl', doc }, label),
              h('span', { className: 'agy-ms-gl-source-badge', 'data-exists': src?.exists ? '1' : '0', doc }, statusLbl)
            ),
            src?.path ? h('div', { className: 'agy-ms-gl-path', title: src.path, doc }, src.path) : null
          ),
          src?.path
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'agy-ms-btn agy-ms-gl-sm-btn',
                  'data-ms-gl-reveal': src.path,
                  'data-ms-gl-reveal-dir': activeRepoRoot || '',
                  doc,
                },
                L('定位', 'Reveal')
              )
            : null
        );
      })
    : [
        renderDescRow(
          loading ? L('正在检查规则来源…', 'Checking rule sources…') : L('未检测到其他规则来源文件。', 'No additional rule source files detected.'),
          doc
        ),
      ];

  const ruleHealth = Array.isArray(data?.ruleHealth) ? data.ruleHealth : [];
  const healthNodes = ruleHealth.length
    ? [
        h('div', { className: 'agy-ms-gl-sublabel', doc }, L(`路径失效提醒（${ruleHealth.length}）`, `Stale path references (${ruleHealth.length})`)),
        ...ruleHealth.map((finding) => {
          const loc = `${finding?.ruleRelPath || basenameOfPath(finding?.ruleFile) || L('规则文件', 'Rule file')}${finding?.line ? `:${finding.line}` : ''}`;
          const desc = finding?.missingPath
            ? L(`引用路径不存在：${finding.missingPath}`, `Missing path: ${finding.missingPath}`)
            : String(finding?.reason || L('检测到失效路径引用', 'Stale path reference'));
          const fRepo = finding?.repoRoot || activeRepoRoot || '';
          return h(
            'div',
            { className: 'agy-ms-gl-rot-row', 'data-ms-gl-rot': finding?.fingerprint || '1', doc },
            renderRowText(loc, desc, doc),
            h(
              'div',
              { className: 'agy-ms-gl-rot-actions', doc },
              finding?.ruleFile
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'agy-ms-btn agy-ms-gl-sm-btn',
                      'data-ms-gl-reveal': finding.ruleFile,
                      'data-ms-gl-reveal-dir': fRepo,
                      doc,
                    },
                    L('定位', 'Reveal')
                  )
                : null,
              finding?.fingerprint
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'agy-ms-btn agy-ms-gl-sm-btn',
                      'data-ms-gl-dismiss-rot': finding.fingerprint,
                      'data-ms-gl-rot-repo': fRepo,
                      disabled: busy,
                      doc,
                    },
                    L('忽略', 'Dismiss')
                  )
                : null
            )
          );
        }),
      ]
    : [];

  // 2) Git protection
  const gp = scope === 'project' ? data?.gitProtection || null : null;
  let gitNodes;
  if (gp) {
    const gpDir = gp.repoRoot || activeRepoRoot || '';
    const activeMode = gp.overrideMode || gp.effectiveMode || 'observe';
    const rkVal = gp.remoteKill === 'dedicated' ? 'dedicated' : 'guarded';
    const modeCtrl = gp.localGuardrailActive
      ? h('span', { className: 'agy-ms-wf-lock', doc }, L('仅工作树 · 仓库规则', 'Worktree only · Repo rule'))
      : renderSegGroup(
          L('Git 保护模式', 'Git protection mode'),
          GIT_MODE_OPTIONS.map(([val, zh, en]) =>
            renderSegBtn({ role: 'radio', 'data-ms-wf-proj-dir': gpDir, 'data-ms-wf-proj-mode': val }, L(zh, en), activeMode === val, doc)
          ),
          false,
          'radiogroup',
          doc
        );
    const rkCtrl = renderSegGroup(
      L('远端安全守卫', 'Remote guard'),
      REMOTE_GUARD_OPTIONS.map(([val, zh, en]) =>
        renderSegBtn({ role: 'radio', 'data-ms-wf-proj-dir': gpDir, 'data-ms-wf-proj-remote-kill': val }, L(zh, en), rkVal === val, doc)
      ),
      false,
      'radiogroup',
      doc
    );
    gitNodes = [
      h(
        'div',
        { className: 'agy-ms-wf-proj-row', 'data-ms-gl-git-block': '1', doc },
        renderRowText(L('当前项目保护模式', 'Current project protection'), gpDir, doc),
        modeCtrl,
        h('div', { className: 'agy-ms-wf-proj-sub', doc }, h('span', { className: 'agy-ms-wf-sub-lbl', doc }, L('远端安全守卫', 'Remote guard')), rkCtrl)
      ),
    ];
  } else {
    gitNodes = [
      renderDescRow(
        scope === 'global'
          ? L('切换到「当前项目」可单独调整该仓库策略。', 'Switch to Current project to configure repository protection.')
          : L('当前目录未检测到 Git 仓库。', 'No Git repository detected for this folder.'),
        doc
      ),
    ];
  }

  // 3) Deterministic locks (strictly read-only)
  const locks = data?.deterministicLocks || null;
  let lockNodes;
  if (locks?.present) {
    const items = Array.isArray(locks.items) ? locks.items.slice(0, 6) : [];
    lockNodes = [
      h(
        'div',
        { className: 'agy-ms-gl-locks-box', 'data-ms-gl-locks': 'present', doc },
        h(
          'div',
          { className: 'agy-ms-gl-locks-counts', doc },
          h('span', { className: 'agy-ms-gl-lock-pill', doc }, L(`锁定文件 ${Number(locks.lockedFilesCount) || 0}`, `${Number(locks.lockedFilesCount) || 0} locked files`)),
          h('span', { className: 'agy-ms-gl-lock-pill', doc }, L(`参数锁 ${Number(locks.paramLocksCount) || 0}`, `${Number(locks.paramLocksCount) || 0} param locks`)),
          h('span', { className: 'agy-ms-gl-lock-pill', doc }, L(`禁用模式 ${Number(locks.bannedPatternsCount) || 0}`, `${Number(locks.bannedPatternsCount) || 0} banned patterns`))
        ),
        items.length
          ? h(
              'ul',
              { className: 'agy-ms-gl-lock-list', doc },
              items.map((it) =>
                h(
                  'li',
                  { className: 'agy-ms-gl-lock-item', doc },
                  h('span', { className: 'agy-ms-gl-lock-kind', doc }, formatLockKind(it?.kind, L)),
                  h('code', { className: 'agy-ms-gl-lock-lbl', doc }, String(it?.label || '')),
                  it?.quote ? h('span', { className: 'agy-ms-gl-lock-quote', doc }, String(it.quote)) : null
                )
              )
            )
          : null,
        h(
          'div',
          { className: 'agy-ms-gl-locks-foot', doc },
          h('span', { className: 'agy-ms-row-desc', doc }, L('只读展示，不会自动修改锁文件。', 'Read-only view; lock files are never edited automatically.')),
          locks.locksFile
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'agy-ms-btn agy-ms-gl-sm-btn',
                  'data-ms-gl-reveal': locks.locksFile,
                  'data-ms-gl-reveal-dir': activeRepoRoot || '',
                  doc,
                },
                L('查看 locks.json', 'Reveal locks.json')
              )
            : null
        )
      ),
    ];
  } else {
    lockNodes = [
      renderDescRow(L('当前项目未配置 .agents/locks.json', 'No .agents/locks.json configured for this project'), doc),
    ];
  }

  return [
    subhead('规则来源', 'Rule sources', false),
    ...sourceNodes,
    renderSwitchRow(
      'fastIoRulesEnabled',
      'studio',
      L('通用行为准则', 'General agent conduct'),
      L('优先说明结果、明确验证范围，计划变化前先告知', 'Lead with outcomes, state what was verified, and flag plan changes first'),
      p?.fastIoRulesEnabled !== false,
      doc
    ),
    ...healthNodes,
    subhead('Git 保护', 'Git protection', true),
    ...gitNodes,
    renderDrillRow(
      'workspace-git-workflow',
      L('管理全部仓库策略', 'Manage all repository policies'),
      L('查看全部仓库的分支保护、工作树规则与拦截记录', 'Default policy, per-repo protection & recent blocks'),
      '',
      doc
    ),
    subhead('确定性锁', 'Deterministic locks', true),
    ...lockNodes,
  ];
}

export function renderL2WorkingGuidelines(p = {}, { state = {}, L, doc } = {}) {
  const scope = state?.guidelinesScope === 'global' ? 'global' : 'project';
  const rawData = state?.guidelinesData || null;
  const fallbackRepoRoot =
    scope === 'project'
      ? String(state?.guidelinesRepoOverride || '').trim() || resolveActiveWorkspacePath() || ''
      : '';
  const data =
    rawData && (!rawData.scope || rawData.scope === scope || (scope === 'project' && !fallbackRepoRoot && rawData.scope === 'global'))
      ? rawData
      : null;
  const loading = Boolean(state?.guidelinesLoading);
  const busy = Boolean(state?.guidelinesBusy);
  const activeRepoRoot = data?.repoRoot || fallbackRepoRoot;
  const projectName = data?.projectName || basenameOfPath(activeRepoRoot);

  const scopeBar = h(
    'div',
    { className: 'agy-ms-gl-scope-bar', 'data-ms-gl-view': '1', 'data-ms-gl-active-scope': scope, doc },
    h(
      'div',
      { className: 'agy-ms-gl-scope-left', doc },
      h('span', { className: 'agy-ms-gl-scope-title', doc }, L('工作规范', 'Working guidelines')),
      scope === 'project' && projectName
        ? h('span', { className: 'agy-ms-gl-proj-chip', title: activeRepoRoot || projectName, 'data-ms-gl-project-chip': '1', doc }, projectName)
        : null
    ),
    renderSegGroup(
      L('作用范围', 'Scope'),
      [
        renderSegBtn({ role: 'radio', 'data-ms-gl-scope': 'project' }, L('当前项目', 'Current project'), scope === 'project', doc),
        renderSegBtn({ role: 'radio', 'data-ms-gl-scope': 'global' }, L('全局', 'Global'), scope === 'global', doc),
      ],
      false,
      'radiogroup',
      doc
    )
  );

  const pendingSuggestion = p?.learnFromCorrectionsEnabled !== false ? data?.pendingSuggestion || null : null;
  const suggestionEl = renderSuggestionCard(pendingSuggestion, scope, busy, L, doc);

  const stateUndo = state?.guidelinesUndo && (!state.guidelinesUndo.scope || state.guidelinesUndo.scope === scope) ? state.guidelinesUndo : null;
  const undoItem = stateUndo || (data?.lastUndoable?.id ? data.lastUndoable : null);
  const undoEl = renderUndoBar(undoItem, busy, L, doc);

  const alwaysFollow = Array.isArray(data?.alwaysFollow) ? data.alwaysFollow : [];
  const alwaysSection = renderAlwaysFollowSection(alwaysFollow, {
    scope,
    loading,
    hasData: Boolean(data),
    busy,
    L,
    doc,
  });

  const switchesCard = renderCard(
    renderSwitchList(
      L,
      'studio',
      [
        [
          'conversationMemoryEnabled',
          '对话记忆',
          'Conversation memory',
          '长对话压缩或换窗后，继续遵守已经确认的决定。',
          'Keep honoring confirmed decisions after compaction or continuing in a new chat.',
          p?.conversationMemoryEnabled !== false,
        ],
        [
          'learnFromCorrectionsEnabled',
          '从纠正中学习',
          'Learn from corrections',
          '重复出现的要求会建议保存，未经同意不会改写项目规范。',
          'Suggests saving repeated preferences without editing repo rules unless you approve.',
          p?.learnFromCorrectionsEnabled !== false,
        ],
      ],
      doc
    ),
    '',
    doc
  );

  const advOpen = state?.guidelinesAdvancedOpen === true;
  const advCard = renderCard(
    renderDisclosure({
      action: 'toggle-guidelines-advanced',
      title: L('高级设置', 'Advanced settings'),
      summary: L('规则来源 · Git 保护 · 确定性锁', 'Rule sources · Git protection · Deterministic locks'),
      open: advOpen,
      cls: 'is-standalone',
      bodyAttrs: { 'data-ms-gl-adv-body': '1' },
      children: advOpen ? renderAdvancedBody(p, data, { scope, activeRepoRoot, loading, busy, L, doc }) : null,
      doc,
    }),
    'agy-ms-gl-adv-card',
    doc
  );

  return fragmentWithDoc(doc, scopeBar, suggestionEl, undoEl, alwaysSection, switchesCard, advCard);
}
