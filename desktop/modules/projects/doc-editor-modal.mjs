/**
 * Pure-DOM in-place Project Document, Memory, Proposals & Locks modal for the Project Workbench.
 * - AGENTS.md uses project.context.{read,save} (preserving managed metadata & attachments).
 * - .agents/rules/*.md & .agents/memory/*.md use sandboxed project.doc.{read,save} with baseHash.
 * - Never jumps out to generic AGY Studio Settings.
 */
import {
  actionButton, bindEvent, classDiv, classSpan, findOne, h, setChildren,
} from '../../core/dom.mjs';
import { asList, asText, isArray, lowerText, trimText } from '../../core/env.mjs';
import { dispatchWindowCustomEvent, rpcReady } from '../../core/ui-helpers.mjs';
import { EVENT_GUIDELINES_UPDATED } from '../../core/dom.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import { ensureModalHost } from './shared.mjs';

const UI_PRIMARY_BTN = 'ag-pm-btn ag-pm-primary';
const UI_SECONDARY_BTN = 'ag-pm-btn ag-pm-secondary';
const UI_SM_BTN = 'ag-pm-btn ag-pm-secondary ag-pm-doc-sm-btn';

function formatLockKind(kind, L) {
  const norm = lowerText(kind);
  if (norm === 'file' || norm === 'locked_file' || norm === 'lockedfile') return L('文件', 'File');
  if (norm === 'param' || norm === 'param_lock' || norm === 'paramlock') return L('参数', 'Param');
  if (norm === 'pattern' || norm === 'banned' || norm === 'banned_pattern' || norm === 'bannedpattern') return L('禁用', 'Banned');
  return norm ? String(kind) : L('锁', 'Lock');
}

function isMemoryRelPath(relPath) {
  return /^\.agents\/memory\/[^/]+\.md$/i.test(String(relPath || '').trim());
}

function topicFromRelPath(relPath) {
  const m = /^\.agents\/memory\/([^/]+)\.md$/i.exec(String(relPath || '').trim());
  if (!m) return '';
  return m[1].toLowerCase() === 'memory' ? '' : m[1];
}

export function getCuration(project, lang) {
  return desktopRpc.anchors.candidates.get({ repoRoot: project.dirPath, projectName: project.name, lang });
}

export function reviewCandidate(repoRoot, { anchorId, kind, when, text }, promote) {
  return promote
    ? desktopRpc.anchors.candidate.promote({
        repoRoot, anchorId, topic: kind === 'dead_end' ? 'dead-ends' : 'conventions',
        text: when ? '[' + when + '] ' + text : text,
      })
    : desktopRpc.anchors.candidate.dismiss({ repoRoot, anchorId, reason: 'dismissed_in_ui' });
}

export function curationCards(data, L, busy, review, compact = false) {
  return asList(data.candidates).map(item => {
    const { anchorId, kind, ts, branch, rel, when, text } = item;
    const date = ts > 0 && ts <= 8.64e15 ? new Date(ts).toISOString().slice(0, 10) : '';
    return h('div', { className: 'ag-pm-doc-card', 'data-ag-pd-candidate': anchorId },
      h('div', { className: 'ag-pm-doc-card-hdr' },
        h('span', { className: 'ag-pm-doc-chip' }, kind === 'dead_end' ? L('死胡同', 'Dead-end') : L('长期否决', 'Veto')),
        h('span', { className: 'ag-pm-doc-muted' }, [date, branch, rel].filter(Boolean).join(' · '))),
      when && h('div', { className: 'ag-pm-doc-muted' }, L('语境：', 'When: ') + when),
      h('div', null, text),
      h('div', { className: 'ag-pm-doc-card-actions' },
        actionButton(h, {
          className: UI_SM_BTN, 'data-ag-pd-promote': anchorId, disabled: busy, onclick: () => review(item, true),
        }, compact ? L('写入', 'Promote') : L('立即写入', 'Promote now')),
        actionButton(h, {
          className: UI_SM_BTN, 'data-ag-pd-dismiss': anchorId, disabled: busy, onclick: () => review(item, false),
        }, L('划掉', 'Dismiss'))));
  });
}

export function createProjectDocModal({ rtState, L, closeProjectsModal, showProjectsFloatingNotice, onOpenCurationChat }) {
  function isCurrent(modalRef) {
    return rtState.projectsModalState === modalRef && modalRef?.kind === 'projectDoc';
  }

  async function refreshGuidelines(st) {
    if (!rpcReady() || !st.dirPath) return;
    const gl = await desktopRpc.studio.guidelines.get({ repoRoot: st.dirPath }).catch(() => null);
    if (!isCurrent(st) || !gl?.ok) return;
    st.guidelines = gl;
  }

  async function loadTarget(st) {
    st.loading = true;
    st.error = '';
    st.conflict = false;
    render();
    try {
      if (st.mode === 'curation') {
        const data = await getCuration(st.project, L('zh', 'en'));
        st.curation = data?.ok ? data : null;
        if (!st.curation) st.error = data?.error || L('读取失败', 'Load failed');
        return;
      }
      await refreshGuidelines(st);
      if (!isCurrent(st)) return;
      if (st.mode === 'agents') {
        const res = await desktopRpc.project.context.read({ dirPath: st.dirPath }).catch(() => null);
        if (!isCurrent(st)) return;
        if (!res?.ok) {
          st.error = L(`读取 AGENTS.md 失败（${res?.error || 'unavailable'}）`, `Failed to load AGENTS.md (${res?.error || 'unavailable'})`);
        } else {
          st.contextSnap = res;
          st.absPath = st.guidelines?.rootAgents?.path || `${st.dirPath}/AGENTS.md`;
          st.exists = Boolean(st.guidelines?.rootAgents?.exists || res.instructions);
          st.initialContent = String(res.instructions ?? '');
          st.content = st.initialContent;
          st.baseHash = '';
        }
      } else if (st.mode === 'doc') {
        const res = await desktopRpc.project.doc.read({ repoRoot: st.dirPath, relPath: st.relPath }).catch(() => null);
        if (!isCurrent(st)) return;
        if (!res?.ok) {
          st.error = L(`读取文档失败（${res?.error || 'unavailable'}）`, `Failed to load document (${res?.error || 'unavailable'})`);
        } else {
          st.absPath = res.absPath || '';
          st.exists = Boolean(res.exists);
          st.initialContent = String(res.content ?? '');
          st.content = st.initialContent;
          st.baseHash = String(res.hash || '');
        }
      }
    } finally {
      if (isCurrent(st)) {
        st.loading = false;
        render();
      }
    }
  }

  async function saveCurrent(st) {
    if (st.saving || !rpcReady()) return;
    st.saving = true;
    st.error = '';
    st.conflict = false;
    render();
    try {
      if (st.mode === 'agents') {
        const cur = st.contextSnap || (await desktopRpc.project.context.read({ dirPath: st.dirPath }).catch(() => null));
        if (!cur?.ok) {
          st.error = L('读取项目上下文失败，已中止保存以防丢失附件。', 'Failed to read project context; aborted to protect attachments.');
          return;
        }
        const files = asList(cur.files).map((f) => ({ action: 'keep', relPath: f.relPath, name: f.name }));
        const extraFolders = asList(cur.extraFolders).map((f) => ({ name: f.name, absPath: f.absPath }));
        const saved = await desktopRpc.project.context.save({
          dirPath: st.dirPath, instructions: st.content, files, extraFolders,
        }).catch(() => null);
        if (!isCurrent(st)) return;
        if (!saved?.ok) {
          st.error = L(`保存失败（${saved?.error || 'save_failed'}）`, `Save failed (${saved?.error || 'save_failed'})`);
          return;
        }
        st.contextSnap = saved;
        st.initialContent = st.content;
        st.exists = true;
      } else if (st.mode === 'doc') {
        const saved = await desktopRpc.project.doc.save({
          repoRoot: st.dirPath, relPath: st.relPath, content: st.content, baseHash: st.baseHash,
        }).catch(() => null);
        if (!isCurrent(st)) return;
        if (!saved?.ok) {
          if (saved?.error === 'conflict_stale_hash') {
            st.conflict = true;
            st.error = L('文件已被后台更新，请先重新加载最新内容后再保存。', 'File changed on disk. Reload the latest version before saving.');
          } else {
            st.error = L(`保存失败（${saved?.error || 'save_failed'}）`, `Save failed (${saved?.error || 'save_failed'})`);
          }
          return;
        }
        st.initialContent = st.content;
        st.baseHash = String(saved.hash || '');
        st.absPath = saved.absPath || st.absPath;
        st.exists = true;
      }
      await refreshGuidelines(st);
      if (!isCurrent(st)) return;
      st.onUpdated?.();
      dispatchWindowCustomEvent(EVENT_GUIDELINES_UPDATED);
      showProjectsFloatingNotice?.(L('✓ 已保存项目文档', '✓ Saved project document'));
    } finally {
      if (isCurrent(st)) {
        st.saving = false;
        render();
      }
    }
  }

  async function mountMemoryIndex(st) {
    if (st.busy || !rpcReady()) return;
    st.busy = true;
    st.error = '';
    render();
    try {
      const res = await desktopRpc.project.doc.mountMemoryIndex({ repoRoot: st.dirPath }).catch(() => null);
      if (!isCurrent(st)) return;
      if (!res?.ok) {
        st.error = L(`启用失败（${res?.error || 'mount_failed'}）`, `Failed to enable (${res?.error || 'mount_failed'})`);
        return;
      }
      await refreshGuidelines(st);
      if (!isCurrent(st)) return;
      st.onUpdated?.();
      showProjectsFloatingNotice?.(L('✓ 已启用新对话自动加载项目记忆目录', '✓ Enabled project memory directory in new chats'));
    } finally {
      if (isCurrent(st)) {
        st.busy = false;
        render();
      }
    }
  }

  async function handleProposal(st, proposalId, cid, apply) {
    if (st.busy || !rpcReady()) return;
    st.busy = true;
    st.error = '';
    render();
    try {
      const res = await desktopRpc.studio.guidelines[apply ? 'save' : 'dismiss']({
        proposalId, cascadeId: cid || '', repoRoot: st.dirPath,
      }).catch(() => null);
      if (!isCurrent(st)) return;
      if (!res?.ok) {
        st.error = L(`操作失败（${res?.error || 'failed'}）`, `Action failed (${res?.error || 'failed'})`);
        return;
      }
      await refreshGuidelines(st);
      if (!isCurrent(st)) return;
      st.onUpdated?.();
      dispatchWindowCustomEvent(EVENT_GUIDELINES_UPDATED);
      showProjectsFloatingNotice?.(apply ? L('✓ 已采纳规则建议', '✓ Rule proposal applied') : L('已忽略该规则建议', 'Proposal dismissed'));
    } finally {
      if (isCurrent(st)) {
        st.busy = false;
        render();
      }
    }
  }

  async function handleMemoryAction(st, request, success) {
    if (st.busy || !rpcReady()) return;
    st.busy = true;
    st.error = '';
    render();
    try {
      const res = await request();
      if (!res?.ok) {
        st.error = L('操作失败', 'Action failed') + ' · ' + (res?.error || 'unavailable');
        return;
      }
      st.onUpdated?.();
      dispatchWindowCustomEvent(EVENT_GUIDELINES_UPDATED);
      if (!isCurrent(st)) return;
      showProjectsFloatingNotice?.(success);
      await loadTarget(st);
    } finally {
      if (isCurrent(st)) {
        st.busy = false;
        render();
      }
    }
  }

  function handleUndoNote(st, noteId, cid) {
    return handleMemoryAction(st, () => desktopRpc.studio.guidelines.undo({
      noteId, cascadeId: cid || '', repoRoot: st.dirPath,
    }), st.mode === 'curation' ? L('已还原原记忆', 'Previous memory restored') : L('✓ 已移除该条记忆', '✓ Memory note removed'));
  }

  function renderCuration(st) {
    const data = st.curation;
    if (!data) return null;
    const review = (item, promote) => handleMemoryAction(st, () => reviewCandidate(st.dirPath, item, promote),
      promote ? L('已写入项目记忆', 'Added to project memory') : L('已划掉', 'Dismissed'));
    const recent = asList(data.recentReplacements);
    return h('div', { className: 'ag-pm-doc-list' },
      data.count > 0 ? actionButton(h, {
        className: UI_PRIMARY_BTN, 'data-ag-pd-distill': '1', disabled: st.busy || !data.curationPrompt,
        onclick: () => onOpenCurationChat?.(st.project, data.curationPrompt),
      }, L('新对话提炼', 'Distill in new chat')) : L('暂无待提炼踩坑', 'No pending lessons'),
      curationCards(data, L, st.busy, review),
      recent.length > 0 && h('strong', null, L('最近替换', 'Recent replacements')),
      recent.map(note => {
        const id = note.noteId || note.id;
        return h('div', { className: 'ag-pm-doc-card' },
          h('div', null, note.topic, ' · ', note.text),
          h('div', { className: 'ag-pm-doc-muted' }, L('还原为：', 'Restore: ') + (note.replacedText || note.replacedLine)),
          actionButton(h, {
            className: UI_SM_BTN, 'data-ag-pd-undo-note': id, disabled: st.busy || !id,
            onclick: () => handleUndoNote(st, id, note.cid),
          }, L('撤销还原', 'Undo replacement')));
      }));
  }

  function revealFile(st, targetPath) {
    if (!targetPath || !rpcReady()) return;
    desktopRpc.host.file.reveal({ dirPath: st.dirPath, targetPath }).catch(() => null);
  }

  function renderMemoryMountBar(st, doc) {
    if (!st.guidelines) return null;
    const mounted = Boolean(st.guidelines.memoryIndexMounted);
    const ruleRel = trimText(st.guidelines.memoryIndexRuleRel);
    return classDiv(
      h,
      `ag-pm-doc-banner${mounted ? ' is-ok' : ' is-warn'}`,
      doc,
      classSpan(
        h,
        'ag-pm-doc-banner-txt',
        doc,
        mounted
          ? L(`✓ 新对话已原生加载记忆目录（${ruleRel || 'MEMORY.md'}）`, `✓ Memory index mounted for new chats (${ruleRel || 'MEMORY.md'})`)
          : L('新对话尚未接入记忆目录（启用后按需翻阅主题卡，零钩子注入）', 'Memory index is not yet mounted in new chats (pure Markdown, zero hooks)')
      ),
      !mounted && actionButton(h, {
        doc, className: UI_SM_BTN, 'data-ag-pd-mount-memory': '1', disabled: st.busy,
        onclick: () => mountMemoryIndex(st),
      }, st.busy ? L('启用中…', 'Enabling…') : L('一键启用新对话加载', 'Enable for new chats'))
    );
  }

  function renderProposalsBody(st, doc) {
    const proposals = asList(st.guidelines?.pendingProposals).filter(Boolean);
    if (!proposals.length) {
      return classDiv(h, 'ag-pm-doc-empty', doc, L('当前没有待审的规则更新建议。', 'No pending rule update proposals for this project.'));
    }
    return classDiv(
      h,
      'ag-pm-doc-list',
      doc,
      ...proposals.map((prop) => {
        const pid = trimText(prop?.proposalId || prop?.id);
        const cid = trimText(prop?.cid || prop?.cascadeId);
        const target = trimText(prop?.target || prop?.relPath) || 'AGENTS.md';
        const why = trimText(prop?.why || prop?.reason) || L('待确认规则更新建议', 'Pending rule update proposal');
        const diff = trimText(prop?.diff || prop?.patch);
        return h(
          'div',
          { doc, className: 'ag-pm-doc-card', 'data-ag-pd-proposal': pid },
          classDiv(
            h,
            'ag-pm-doc-card-hdr',
            doc,
            classSpan(h, 'ag-pm-doc-card-title', doc, why),
            classSpan(h, 'ag-pm-doc-chip', doc, target)
          ),
          diff && h(
            'details',
            { doc, className: 'ag-pm-doc-diff' },
            h('summary', { doc }, L('查看改动内容', 'Inspect proposed change')),
            h('pre', { doc, className: 'ag-pm-doc-pre' }, diff)
          ),
          classDiv(
            h,
            'ag-pm-doc-card-actions',
            doc,
            actionButton(h, {
              doc, className: UI_PRIMARY_BTN, 'data-ag-pd-proposal-apply': pid, disabled: st.busy,
              onclick: () => handleProposal(st, pid, cid, true),
            }, L('采纳', 'Apply')),
            actionButton(h, {
              doc, className: UI_SECONDARY_BTN, 'data-ag-pd-proposal-dismiss': pid, disabled: st.busy,
              onclick: () => handleProposal(st, pid, cid, false),
            }, L('忽略', 'Dismiss'))
          )
        );
      })
    );
  }

  function renderLocksBody(st, doc) {
    const locks = st.guidelines?.deterministicLocks || null;
    if (!locks?.present) {
      return classDiv(h, 'ag-pm-doc-empty', doc, L('当前项目未配置 .agents/locks.json', 'No .agents/locks.json configured for this project'));
    }
    const items = asList(locks.items);
    return h(
      'div',
      { doc, className: 'ag-pm-doc-locks', 'data-ag-pd-locks': 'present' },
      classDiv(
        h,
        'ag-pm-doc-counts',
        doc,
        classSpan(h, 'ag-pm-doc-chip', doc, L(`锁定文件 ${Number(locks.lockedFilesCount) || 0}`, `${Number(locks.lockedFilesCount) || 0} locked files`)),
        classSpan(h, 'ag-pm-doc-chip', doc, L(`参数锁 ${Number(locks.paramLocksCount) || 0}`, `${Number(locks.paramLocksCount) || 0} param locks`)),
        classSpan(h, 'ag-pm-doc-chip', doc, L(`禁用模式 ${Number(locks.bannedPatternsCount) || 0}`, `${Number(locks.bannedPatternsCount) || 0} banned patterns`))
      ),
      items.length > 0 && h(
        'ul',
        { doc, className: 'ag-pm-doc-lock-list' },
        items.map((item) => h(
          'li',
          { doc, className: 'ag-pm-doc-lock-item' },
          classSpan(h, 'ag-pm-doc-lock-kind', doc, formatLockKind(item?.kind, L)),
          h('code', { doc, className: 'ag-pm-doc-lock-lbl' }, asText(item?.label)),
          item?.quote && classSpan(h, 'ag-pm-doc-lock-quote', doc, String(item.quote))
        ))
      ),
      classDiv(
        h,
        'ag-pm-doc-locks-foot',
        doc,
        classSpan(h, 'ag-pm-doc-muted', doc, L('只读展示，不会自动修改锁文件。', 'Read-only; lock files are never edited automatically.')),
        locks.locksFile && actionButton(h, {
          doc, className: UI_SM_BTN, 'data-ag-pd-reveal': locks.locksFile,
          onclick: () => revealFile(st, locks.locksFile),
        }, L('查看 locks.json', 'Reveal locks.json'))
      )
    );
  }

  function renderEditorBody(st, doc) {
    const showMemoryBar = st.mode === 'doc' && isMemoryRelPath(st.relPath);
    const topic = st.mode === 'doc' ? topicFromRelPath(st.relPath) : '';
    const topicNotes = topic
      ? asList(st.guidelines?.recentNotes).filter((n) => lowerText(n?.topic) === lowerText(topic) && trimText(n?.noteId || n?.id))
      : [];
    const lines = st.content ? st.content.split('\n').length : 0;
    return classDiv(
      h,
      'ag-pm-doc-editor-wrap',
      doc,
      showMemoryBar ? renderMemoryMountBar(st, doc) : null,
      h('textarea', {
        doc,
        id: 'ag-pm-doc-textarea',
        className: 'ag-pm-doc-textarea',
        spellcheck: false,
        value: st.content,
        placeholder: st.mode === 'agents'
          ? L('在这里编写本项目专用的 AGENTS.md 规范…', 'Write project-specific AGENTS.md instructions…')
          : L('在这里编辑 Markdown 文档内容…', 'Edit Markdown document…'),
        disabled: Boolean(st.loading || st.saving),
      }),
      classDiv(
        h,
        'ag-pm-doc-meta',
        doc,
        classSpan(h, 'ag-pm-doc-muted', doc, `${st.relPath} · ${L(`${lines} 行`, `${lines} lines`)}`),
        st.content !== st.initialContent && classSpan(h, 'ag-pm-doc-dirty', doc, L('未保存改动', 'Unsaved changes'))
      ),
      topicNotes.length > 0 && h(
        'details',
        { doc, className: 'ag-pm-doc-notes-disc' },
        h('summary', { doc }, L(`快速移除单条记忆（${topicNotes.length} 条）`, `Quick remove memory notes (${topicNotes.length})`)),
        classDiv(
          h,
          'ag-pm-doc-list',
          doc,
          ...topicNotes.map((note) => {
            const nid = trimText(note.noteId || note.id);
            return classDiv(
              h,
              'ag-pm-doc-note-row',
              doc,
              classSpan(h, 'ag-pm-doc-note-txt', doc, asText(note.text)),
              actionButton(h, {
                doc, className: UI_SM_BTN, 'data-ag-pd-undo-note': nid, disabled: st.busy,
                onclick: () => handleUndoNote(st, nid, trimText(note.cid)),
              }, L('移除', 'Remove'))
            );
          })
        )
      )
    );
  }

  function render() {
    const st = rtState.projectsModalState;
    if (!isCurrent(st)) return;
    const modalHost = ensureModalHost(rtState, closeProjectsModal);
    const doc = modalHost.ownerDocument || document;
    const isEditor = st.mode === 'agents' || st.mode === 'doc';
    const dirty = isEditor && st.content !== st.initialContent;
    const title = st.mode === 'proposals'
      ? L('待审规则建议', 'Pending rule proposals')
      : st.mode === 'locks'
        ? L('确定性锁（只读）', 'Deterministic locks (read-only)')
        : st.title || st.relPath || 'AGENTS.md';
    const revealPath = st.mode === 'locks' ? st.guidelines?.deterministicLocks?.locksFile : st.absPath;

    setChildren(
      modalHost,
      h(
        'div',
        { doc, className: 'ag-pm-dialog ag-pm-doc-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, 'data-ag-pd-modal': st.mode },
        classDiv(
          h,
          'ag-pm-hdr',
          doc,
          classDiv(
            h,
            'ag-pm-title-wrap',
            doc,
            h('h2', { doc, className: 'ag-pm-title' }, title),
            st.projectName && classSpan(h, 'ag-pm-doc-chip', doc, st.projectName)
          ),
          classDiv(
            h,
            'ag-pm-doc-hdr-actions',
            doc,
            revealPath && st.exists !== false && actionButton(h, {
              doc, className: UI_SM_BTN, 'data-ag-pd-reveal': revealPath,
              onclick: () => revealFile(st, revealPath),
            }, L('定位文件', 'Reveal')),
            actionButton(h, {
              doc, className: 'ag-pm-close', 'aria-label': L('关闭', 'Close'), 'data-ag-pm-close': 'true',
              onclick: () => closeProjectsModal(),
            }, '×')
          )
        ),
        st.loading
          ? classDiv(h, 'ag-pm-doc-empty', doc, L('正在读取…', 'Loading…'))
          : st.mode === 'proposals'
            ? renderProposalsBody(st, doc)
            : st.mode === 'locks'
              ? renderLocksBody(st, doc)
              : st.mode === 'curation' ? renderCuration(st) : renderEditorBody(st, doc),
        st.error && classDiv(
          h,
          'ag-pm-error ag-pm-doc-error',
          doc,
          classSpan(h, '', doc, st.error),
          st.conflict && actionButton(h, {
            doc, className: UI_SM_BTN, 'data-ag-pd-reload': '1',
            onclick: () => loadTarget(st),
          }, L('重新加载最新内容', 'Reload latest'))
        ),
        classDiv(
          h,
          'ag-pm-footer',
          doc,
          actionButton(h, {
            doc, className: UI_SECONDARY_BTN, 'data-ag-pm-close': 'true',
            onclick: () => closeProjectsModal(),
          }, isEditor ? L('取消', 'Cancel') : L('关闭', 'Close')),
          isEditor && actionButton(h, {
            doc, className: UI_PRIMARY_BTN, 'data-ag-pd-save': '1',
            disabled: Boolean(st.loading || st.saving || !dirty),
            onclick: () => saveCurrent(st),
          }, st.saving ? L('保存中…', 'Saving…') : L('保存', 'Save'))
        )
      )
    );

    const ta = findOne(modalHost, '#ag-pm-doc-textarea');
    if (ta) {
      bindEvent(ta, 'input', () => {
        st.content = ta.value;
        const saveBtn = findOne(modalHost, '[data-ag-pd-save]');
        if (saveBtn) saveBtn.disabled = Boolean(st.loading || st.saving || st.content === st.initialContent);
      });
      bindEvent(ta, 'keydown', (ev) => {
        if ((ev.metaKey || ev.ctrlKey) && lowerText(ev.key) === 's') {
          ev.preventDefault();
          if (st.content !== st.initialContent && !st.saving) saveCurrent(st);
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          closeProjectsModal();
        }
      });
    }
  }

  function open(project, target = null, onUpdated = null) {
    if (!project?.dirPath) return;
    const mode = target?.kind || 'agents';
    const relPath = mode === 'agents' ? 'AGENTS.md' : trimText(target?.relPath);
    const st = {
      kind: 'projectDoc',
      mode,
      project,
      dirPath: project.dirPath,
      projectName: project.name || project.id || '',
      relPath,
      title: mode === 'curation' ? L('记忆提炼', 'Memory') : trimText(target?.name) || relPath || 'AGENTS.md',
      absPath: '',
      exists: true,
      content: '',
      initialContent: '',
      baseHash: '',
      contextSnap: null,
      guidelines: null,
      loading: true,
      saving: false,
      busy: false,
      conflict: false,
      error: '',
      onUpdated,
    };
    rtState.projectsModalState = st;
    loadTarget(st);
  }

  return { open, render };
}
