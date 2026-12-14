/**
 * Projects Workspace UI builders: Topbar Project Switcher, Clean Single-Column Header,
 * Recents list & filter, Project Grid cards, On-demand Files/Tasks body builders, and Folder menu.
 */
import { rpcReady } from '../../../../studio/core/ui-helpers.mjs';
import {
  asList, asText, hasWindow, isArray, isCallable, isFiniteNumber, isNumeric, isRecord, isString, lowerText, trimText,
} from '../../../../studio/core/env.mjs';
import { bindEvent, findAll, findOne, readAttr, stopEvent, actionButton, classDiv, classSpan, UI_AG_CLAUDE_UNREAD_DOT } from '../../../../studio/core/dom.mjs';
import { desktopRpc } from '../../../../studio/shared/rpc-client.mjs';
import { h, strokeSvg, renderIcon } from '../../core/dom-svg.mjs';
import { renderRunningGlyphEl } from '../sidebar-status.mjs';

const UI_AG_PD_CHAT_ACT = 'ag-pd-chat-act';
const UI_AG_PD_FILE_DEL = 'ag-pd-file-del';
const UI_AG_PROJ_CARD_LATEST_IS_MUTED = 'ag-proj-card-latest is-muted';
const UI_AG_PROJ_CARD_STATUS = 'ag-proj-card-status';


export function createProjectWorkspaceUi(ctx) {
  const { L, FILE_MANAGER_ZH, FILE_MANAGER_EN, rtState, pState, pHooks, ICONS, formatRunningStatusTooltip, formatRunningPillText, formatRunningBreakdownTooltip } = ctx;
  const {
    SVG_CLAUDE_PROJECTS_ICON, SVG_PROJ_SEARCH_ICON, SVG_PROJ_CHEVRON, SVG_PROJ_EXTERNAL, SVG_PROJ_FOLDER_OPEN,
    SVG_PROJ_FOLDER_ADD, RECENT_PIN_SVG, RECENT_MORE_SVG, RECENT_RENAME_SVG, RECENT_ARCHIVE_SVG,
  } = ICONS;

  const iconCardChatTiny = () =>
    strokeSvg(12, ['M2.5 3.5h11a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6.2l-3.2 2.4V11.5h-.5a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z'], { 'stroke-width': '1.4' }, '0 0 16 16');
  const PROJECT_TONES = ['indigo', 'blue', 'teal', 'amber', 'rose', 'violet'];

  function pickProjectTone(p) {
    const seed = String((p && (p.id || p.name)) || 'project');
    let h = 2166136261;
    for (let i = 0; i < seed.length; i += 1) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return PROJECT_TONES[Math.abs(h) % PROJECT_TONES.length];
  }

  function extractProjectMonogram(name) {
    const s = trimText(name);
    if (!s) return 'P';
    const base = s.includes('/') ? s.split('/').pop().trim() || s : s;
    const m = base.match(/[A-Za-z0-9\u4e00-\u9fff\u3400-\u4dbf]/u);
    return m ? m[0].toUpperCase() : 'P';
  }

  function emitProjectsEvent(name, detail) {
    if (!hasWindow() || !isCallable(window.dispatchEvent)) return;
    const Ctor = window.CustomEvent || (typeof CustomEvent === 'function' ? CustomEvent : null);
    if (!Ctor) return;
    try { window.dispatchEvent(detail === undefined ? new Ctor(name) : new Ctor(name, { detail })); } catch {}
  }

  function openExternalOrWindow(rawUrl) {
    const url = trimText(rawUrl);
    if (!url || !/^https?:\/\//i.test(url)) return;
    if (rpcReady()) {
      desktopRpc.host.url
        .open({ url }, { timeoutMs: 4000 })
        .then((res) => { if (!res || !res.ok) { try { window.open(url, '_blank', 'noopener,noreferrer'); } catch {} } });
      return;
    }
    try { window.open(url, '_blank', 'noopener,noreferrer'); } catch {}
  }

  function getWorkflowPolicyRank(wf) {
    if (!isRecord(wf)) return 0;
    if (wf.localGuardrailActive) return 3;
    if (wf.gitState === 'ready') return 2;
    if (wf.gitState === 'none') return 1;
    return 0;
  }

  function fetchProjectWorkspaceStatus(dirPath, opts = {}) {
    if (!dirPath || !rpcReady()) return Promise.resolve(null);
    const force = Boolean(opts && opts.force);
    const worktreePath =
      opts && isString(opts.worktreePath) ? opts.worktreePath : pState.pdActiveWorktreeByProj?.[dirPath] || '';
    const statusKey = worktreePath ? `${dirPath}::${worktreePath}` : dirPath;
    const existing = pState.projectsWorkspaceStatusMap[statusKey] || (!worktreePath ? pState.projectsWorkspaceStatusMap[dirPath] : null);
    const now = Date.now();
    if (!force && existing && existing.fetchedAt && now - existing.fetchedAt < 15000) return Promise.resolve(existing);
    if (pState.projectsWorkspaceBusyDirs.has(statusKey)) return Promise.resolve(existing || null);
    pState.projectsWorkspaceBusyDirs.add(statusKey);
    const prevSig = JSON.stringify(existing || null);
    return desktopRpc.project.workspace
      .read({ dirPath, worktreePath, force })
      .then((res) => {
        pState.projectsWorkspaceBusyDirs.delete(statusKey);
        if (rtState.disposed || !res || !res.ok) return res || null;
        pState.projectsWorkspaceStatusMap[statusKey] = res;
        if (res.activeWorktreePath) {
          pState.projectsWorkspaceStatusMap[`${dirPath}::${res.activeWorktreePath}`] = res;
        }
        if (!worktreePath || worktreePath === dirPath || res.activeWorktreePath === dirPath) {
          pState.projectsWorkspaceStatusMap[dirPath] = res;
        }
        if (isArray(res.worktrees) && res.worktrees.length) {
          pState.repoWorktreesMap[dirPath] = {
            ts: Date.now(),
            hasStats: true,
            data: { ok: true, mainDirPath: res.mainDirPath || dirPath, worktrees: res.worktrees },
          };
        }
        if (res.workflowPolicy && typeof res.workflowPolicy === 'object') {
          const nextWf = res.workflowPolicy;
          const prevWf = pState.pdWorkflowPolicyByProj?.[dirPath] || null;
          const responseHasGit = Boolean(res.git || (isArray(res.worktrees) && res.worktrees.length > 0));
          const shouldSkipPolicyWrite =
            (nextWf.gitState === 'unknown' && getWorkflowPolicyRank(prevWf) > 0) ||
            (nextWf.gitState === 'none' && (responseHasGit || getWorkflowPolicyRank(prevWf) >= 2));
          if (!shouldSkipPolicyWrite) { pState.pdWorkflowPolicyByProj[dirPath] = nextWf; }
        }
        if (rtState.projectsViewOpen && pState.activeProjectId) {
          const active = (pHooks.collectNativeProjects?.() || []).find((p) => p.id === pState.activeProjectId);
          if (active && active.dirPath === dirPath && (force || JSON.stringify(res) !== prevSig)) {
            pHooks.renderProjectsView?.();
          }
        } else if (!rtState.projectsViewOpen && res.workflowPolicy && res.workflowPolicy.gitState !== 'unknown') {
          pHooks.syncConvProjectTopbar?.();
        }
        return res;
      });
  }

  function bindProjectWorkspaceEvents({ el, project, hadChatSearchFocus, chatSelStart, onSwitchProject }) {
    findAll(el, '[data-ag-pd-open-finder]').forEach((b) => {
      bindEvent(b, 'click', (e) => {
        e.stopPropagation();
        if (project.dirPath && rpcReady()) {
          desktopRpc.host.file.reveal(
            { dirPath: project.dirPath, targetPath: project.dirPath, openFolder: true },
            { timeoutMs: 5000 }
          );
        }
      });
      bindEvent(b, 'contextmenu', async (e) => {
        stopEvent(e);
        if (!project.dirPath) return;
        try {
          await navigator.clipboard?.writeText?.(project.dirPath);
          pHooks.showProjectsFloatingNotice?.(L('已复制项目路径', 'Copied project path'));
        } catch { pHooks.showProjectsFloatingNotice?.(project.dirPath); }
      });
    });

    findAll(el, '[data-ag-pd-open-remote]').forEach((b) => {
      bindEvent(b, 'click', (e) => {
        stopEvent(e);
        const url = readAttr(b, 'data-ag-pd-open-remote');
        if (url) openExternalOrWindow(url);
      });
      bindEvent(b, 'contextmenu', async (e) => {
        const url = readAttr(b, 'data-ag-pd-open-remote');
        if (!url) return;
        stopEvent(e);
        try {
          await navigator.clipboard?.writeText?.(url);
          pHooks.showProjectsFloatingNotice?.(L('已复制仓库链接', 'Copied repository URL'));
        } catch { pHooks.showProjectsFloatingNotice?.(url); }
      });
    });

    const crumbToggle = findOne(el, '[data-ag-pd-crumb-toggle]');
    if (crumbToggle) {
      bindEvent(crumbToggle, 'click', (e) => {
        stopEvent(e);
        pState.pdBreadcrumbMenuOpen = !pState.pdBreadcrumbMenuOpen;
        pHooks.renderProjectsView?.();
      });
    }

    findAll(el, '[data-ag-pd-crumb-select]').forEach((b) => {
      bindEvent(b, 'click', (e) => {
        stopEvent(e);
        const nextId = readAttr(b, 'data-ag-pd-crumb-select') || '';
        pState.pdBreadcrumbMenuOpen = false;
        if (nextId && nextId !== project.id) { onSwitchProject?.(nextId); } else { pHooks.renderProjectsView?.(); }
      });
    });

    const chatSearchInput = findOne(el, '#ag-pd-chat-search');
    if (chatSearchInput) {
      if (hadChatSearchFocus) {
        chatSearchInput.focus();
        if (isNumeric(chatSelStart)) { try { chatSearchInput.setSelectionRange(chatSelStart, chatSelStart); } catch {} }
      }
      bindEvent(chatSearchInput, 'input', () => {
        pState.projectChatSearchQuery = chatSearchInput.value || '';
        pHooks.renderProjectsView?.();
      });
    }
  }

  function buildTopbar({ project, allProjects }) {
    const list = asList(allProjects);
    const curCrumb = list.length > 1
      ? classDiv(h, 'ag-pd-crumb-wrap', null,
          h(
            'button',
            { type: 'button', className: 'ag-pd-crumb-switch', 'data-ag-pd-crumb-toggle': 'true', 'aria-haspopup': 'menu', 'aria-expanded': pState.pdBreadcrumbMenuOpen ? 'true' : 'false', title: L('切换项目', 'Switch project') },
            classSpan(h, 'ag-pd-crumb-cur', null, project.name),
            renderIcon(SVG_PROJ_CHEVRON)
          ),
          pState.pdBreadcrumbMenuOpen &&
            h(
              'div',
              { className: 'ag-pd-crumb-menu', role: 'menu' },
              list.map((p) => {
                const isCur = p.id === project.id;
                return actionButton(h, { className: 'ag-pd-crumb-opt', role: 'menuitem', 'data-active': isCur ? 'true' : 'false', 'data-ag-pd-crumb-select': p.id },
                  classSpan(h, 'ag-pd-crumb-opt-name', null, p.name),
                  classSpan(h, 'ag-pd-crumb-opt-meta', null, String(p.chatCount || 0)),
                  isCur && h('span', { className: 'ag-pd-crumb-check', 'aria-hidden': 'true' }, '✓')
                );
              })
            )
        )
      : classSpan(h, 'ag-pd-crumb-cur', null, project.name);

    return classDiv(h, 'ag-pd-topbar', null,
      h(
        'nav',
        { className: 'ag-pd-breadcrumb', 'aria-label': 'Breadcrumb' },
        actionButton(h, { className: 'ag-pd-crumb-root', 'data-ag-pd-back': 'true' }, L('项目', 'Projects')),
        classSpan(h, 'ag-pd-crumb-sep', null, '/'),
        curCrumb
      ),
      !project.isBuiltin &&
        classDiv(h, 'ag-pd-topbar-right', null,
          actionButton(h, { className: 'ag-pd-more-btn', 'data-ag-pd-proj-menu': 'true', 'aria-label': L('项目操作', 'Project options'), title: L('更多操作', 'More options') }, renderIcon(RECENT_MORE_SVG))
        )
    );
  }

  function buildProjectHero({ project, wsStatus, hasLocalDir, shortPath, filesCount = 0, scheduledCount = 0 }) {
    const data = wsStatus && wsStatus.ok ? wsStatus : null;
    const chatCount = isArray(project?.chats) ? project.chats.length : 0;
    const remoteUrl = project?.remoteUrl || data?.remoteUrl || '';
    const remoteLabel = project?.remoteLabel || data?.remoteLabel || remoteUrl;

    const metaChips = [];
    if (hasLocalDir && shortPath) {
      metaChips.push(
        h('button', { type: 'button', className: 'ag-pd-meta-chip ag-pd-meta-path', 'data-ag-pd-open-finder': 'true', title: L(`点击在${FILE_MANAGER_ZH}中打开 · 右键复制路径：`, `Click to open in ${FILE_MANAGER_EN} · Right-click to copy: `) + project.dirPath }, renderIcon(SVG_CLAUDE_PROJECTS_ICON), h('span', null, shortPath))
      );
    } else if (remoteUrl) {
      metaChips.push(
        h('button', { type: 'button', className: 'ag-pd-meta-chip ag-pd-meta-path ag-pd-meta-remote', 'data-ag-pd-open-remote': remoteUrl, title: L('点击在浏览器打开 Git 仓库 · 右键复制链接：', 'Click to open Git repository · Right-click to copy: ') + remoteUrl }, renderIcon(SVG_PROJ_EXTERNAL), h('span', null, remoteLabel))
      );
    }
    metaChips.push(
      classSpan(h, 'ag-pd-meta-chip', null, L(`${chatCount} 场对话`, `${chatCount} ${chatCount === 1 ? 'chat' : 'chats'}`))
    );

    const actionBtns = [];
    if (hasLocalDir) {
      actionBtns.push(
        actionButton(h, { className: 'ag-pd-hdr-btn', 'data-ag-pd-open-files': 'true', title: L('管理本项目参考文件', 'Manage project context files') },
          h('span', null, L('附件', 'Files')),
          filesCount > 0 && classSpan(h, 'ag-pd-hdr-cnt', null, String(filesCount))
        ),
        actionButton(h, { className: 'ag-pd-hdr-btn', 'data-ag-pd-open-tasks': 'true', title: L('查看与创建项目定时任务', 'View and create scheduled tasks') },
          h('span', null, L('定时任务', 'Tasks')),
          scheduledCount > 0 && classSpan(h, 'ag-pd-hdr-cnt', null, String(scheduledCount))
        )
      );
    }
    actionBtns.push(
      actionButton(h, { className: 'ag-pd-hdr-btn', 'data-ag-pd-open-guidelines': 'true', title: L('打开工作规范设置（三层规则树、项目备忘与 Git 保护）', 'Open Working guidelines settings') },
        h('span', null, L('工作规范', 'Working guidelines'))
      )
    );

    return classDiv(h, 'ag-pd-title-row ag-pd-hero', null,
      classDiv(h, 'ag-pd-hero-main', null,
        classDiv(h, 'ag-pd-hero-title-wrap', null, h('h1', { className: 'ag-pd-title' }, project.name)),
        classDiv(h, 'ag-pd-meta-strip', null, metaChips)
      ),
      classDiv(h, 'ag-pd-header-actions', null, actionBtns)
    );
  }

  function buildRecentsHeader({ totalCount, query }) {
    return classDiv(h, 'ag-pd-recents-hdr', null,
      classDiv(h, 'ag-pd-recents-title-wrap', null, h('span', null, L('最近对话', 'Recents')), totalCount > 0 && classSpan(h, 'ag-pd-recents-count', null, String(totalCount))),
      (totalCount > 0 || Boolean(query)) &&
        h('label', { className: 'ag-pd-chat-search' }, renderIcon(SVG_PROJ_SEARCH_ICON), h('input', { id: 'ag-pd-chat-search', type: 'search', value: query || '', placeholder: L('筛选历史对话…', 'Filter conversations…') }))
    );
  }

  function buildProjectsGridView({ allProjects, FEAT, RECENT_MORE_SVG: moreIcon, formatProjectTimeAgo }) {
    const q = pState.projectsSearchQuery.trim().toLowerCase();
    const filtered = allProjects
      .filter((p) => !q || p.name.toLowerCase().includes(q) || p.shortPath.toLowerCase().includes(q) || (p.remoteLabel || '').toLowerCase().includes(q))
      .sort((a, b) => {
        if (pState.projectsSortMode === 'name') return a.name.localeCompare(b.name, 'zh-Hans-CN');
        if (pState.projectsSortMode === 'usage') {
          const uA = Number(pState.projectsUsageMap?.[a.id]?.totalTokens || 0);
          const uB = Number(pState.projectsUsageMap?.[b.id]?.totalTokens || 0);
          if (uB !== uA) return uB - uA;
        }
        const ctxA = a.dirPath ? pState.projectsContextMap[a.dirPath] : null;
        const ctxB = b.dirPath ? pState.projectsContextMap[b.dirPath] : null;
        const tA = Math.max(a.lastSec * 1000, Number(pState.projectsNativeMtimeMap[a.id] || 0), ctxA ? Number(ctxA.lastModifiedMs || 0) : 0);
        const tB = Math.max(b.lastSec * 1000, Number(pState.projectsNativeMtimeMap[b.id] || 0), ctxB ? Number(ctxB.lastModifiedMs || 0) : 0);
        return tB - tA || a.name.localeCompare(b.name, 'zh-Hans-CN');
      });

    let totalPending = 0;
    let totalRunning = 0;
    let totalChats = 0;
    const allRunningItems = [];
    for (const p of filtered) {
      totalPending += Number(p.waitingCount || 0);
      totalRunning += Number(p.runningCount || 0);
      totalChats += Number(p.chatCount || 0);
      if (isArray(p.runningChats)) allRunningItems.push(...p.runningChats);
    }

    const cardNodes = filtered.length
      ? filtered.map((p) => {
          const ctx = p.dirPath ? pState.projectsContextMap[p.dirPath] : null;
          const nativeProjMs = Number(pState.projectsNativeMtimeMap[p.id] || 0);
          const ctxActivityMs = ctx ? Math.max(Number(ctx.lastModifiedMs || 0), Number(ctx.dirMtimeMs || 0)) : 0;
          const effectiveSec = p.lastSec || Math.floor(Math.max(nativeProjMs, ctxActivityMs) / 1000);
          const metaText = `${effectiveSec ? formatProjectTimeAgo(effectiveSec) : L('刚刚', 'now')} · ${FEAT.i18n ? `${p.chatCount} 个对话` : `${p.chatCount} ${p.chatCount === 1 ? 'chat' : 'chats'}`}`;
          const tagLabel = (ctx && ctx.gitBranch) || (p.isRemote ? p.remoteLabel : '');
          const hasInstructions = Boolean(ctx && isString(ctx.instructions) && ctx.instructions.trim());
          const wtList = p.dirPath ? pState.repoWorktreesMap?.[p.dirPath]?.data?.worktrees : null;
          const wtCount = isArray(wtList) ? wtList.length : 0;
          const subtags = [
            tagLabel && classSpan(h, 'ag-proj-card-tag', null, tagLabel),
            hasInstructions && classSpan(h, 'ag-proj-card-chip', null, 'AGENTS'),
            wtCount > 1 && h('span', { className: 'ag-proj-card-chip', title: L(`${wtCount} 个并行 Worktree`, `${wtCount} worktrees`) }, `⎇ ${wtCount}`),
          ].filter(Boolean);

          const statusKind = p.statusKind || (p.waitingCount > 0 ? 'pending' : p.runningCount > 0 ? 'running' : p.unreadCount > 0 ? 'unread' : p.chatCount === 0 ? 'empty' : 'idle');
          const cardRunSubkind = statusKind === 'running' ? p.runningSubkind || 'orbit' : '';
          let statusPill = null;
          if (statusKind === 'pending') {
            statusPill = h('span', { className: UI_AG_PROJ_CARD_STATUS, 'data-kind': 'pending' }, h('span', { className: 'ag-proj-status-dot', 'aria-hidden': 'true' }), h('span', null, L(`${p.waitingCount || 1} 待确认`, `${p.waitingCount || 1} pending`)));
          } else if (statusKind === 'running') {
            const runLbl = formatRunningPillText ? formatRunningPillText(cardRunSubkind, p.runningCount || 1, Boolean(p.runningMixed), L) : L(`${p.runningCount || 1} 运行中`, `${p.runningCount || 1} running`);
            const runTip = formatRunningBreakdownTooltip ? formatRunningBreakdownTooltip(p.runningChats, L) : '';
            statusPill = h('span', { className: UI_AG_PROJ_CARD_STATUS, 'data-kind': 'running', 'data-subkind': cardRunSubkind, ...(runTip ? { title: runTip } : {}) }, renderRunningGlyphEl(cardRunSubkind), h('span', null, runLbl));
          } else if (statusKind === 'unread') {
            statusPill = h('span', { className: UI_AG_PROJ_CARD_STATUS, 'data-kind': 'unread' }, h('span', { className: UI_AG_CLAUDE_UNREAD_DOT, 'aria-hidden': 'true' }), h('span', null, L('未读', 'Unread')));
          }

          const latestTitle = p.latestChat && p.latestChat.title ? String(p.latestChat.title).trim() : '';
          const latestNode = latestTitle
            ? h('div', { className: 'ag-proj-card-latest', title: latestTitle }, latestTitle)
            : p.shortPath
              ? h('div', { className: UI_AG_PROJ_CARD_LATEST_IS_MUTED, title: p.shortPath }, p.shortPath)
              : classDiv(h, UI_AG_PROJ_CARD_LATEST_IS_MUTED, null, p.remoteLabel || L('暂无对话，点击开始', 'No conversations yet'));

          const tone = pickProjectTone(p);
          const projChatIds = asList(p.chats).map((c) => c && c.id).filter(Boolean).join(',');
          const metaTitle = p.shortPath || p.remoteUrl || '';
          return h(
            'article',
            { className: 'ag-proj-card', 'data-ag-proj-id': p.id, 'data-ag-proj-chat-ids': projChatIds, 'data-status': statusKind, ...(cardRunSubkind ? { 'data-status-subkind': cardRunSubkind } : {}), 'data-empty': p.chatCount === 0 ? 'true' : 'false', 'data-tone': tone, 'data-usage-tier': 'none', tabindex: '0' },
            classDiv(h, 'ag-proj-card-head', null,
              h('div', { className: 'ag-proj-card-avatar', 'data-tone': tone, 'aria-hidden': 'true' }, p.isRemote ? renderIcon(SVG_PROJ_EXTERNAL) : extractProjectMonogram(p.name)),
              classDiv(h, 'ag-proj-card-title-col', null, classDiv(h, 'ag-proj-card-title', null, p.name), subtags.length > 0 && classDiv(h, 'ag-proj-card-subtags', null, subtags)),
              classDiv(h, 'ag-proj-card-head-r', null,
                statusPill,
                h('span', { className: 'ag-proj-card-usage', 'data-ag-proj-usage-badge': p.id, 'data-usage-tier': 'none', hidden: true }),
                !p.isBuiltin && actionButton(h, { className: 'ag-proj-card-more', 'data-ag-proj-menu': p.id, 'aria-label': L('项目操作', 'Project options'), title: L('更多操作', 'More options') }, renderIcon(moreIcon || RECENT_MORE_SVG))
              )
            ),
            classDiv(h, 'ag-proj-card-latest-row', null, h('span', { className: 'ag-proj-card-latest-icon', 'aria-hidden': 'true' }, iconCardChatTiny()), latestNode),
            classDiv(h, 'ag-proj-card-foot', null, classDiv(h, 'ag-proj-card-meta-wrap', null, h('span', { className: 'ag-proj-card-meta', ...(metaTitle ? { title: metaTitle } : {}) }, metaText)), h('span', { className: 'ag-proj-card-share', 'data-ag-proj-usage-share': p.id, hidden: true })),
            h('div', { className: 'ag-proj-card-bar', 'aria-hidden': 'true' }, classDiv(h, 'ag-proj-card-bar-fill', null))
          );
        })
      : [classDiv(h, 'ag-proj-empty', null, q ? L(`没有匹配「${pState.projectsSearchQuery}」的项目`, `No projects matching "${pState.projectsSearchQuery}"`) : L('还没有本地项目文件夹，点击右上角「新建项目」添加一个吧。', 'No local project folders yet. Click "New project" to add one.'))];

    const sortLabel = pState.projectsSortMode === 'usage' ? L('按用量', 'Usage') : pState.projectsSortMode === 'name' ? L('按名称', 'Name') : L('最近活跃', 'Recent');
    const runTip = formatRunningBreakdownTooltip && allRunningItems.length ? formatRunningBreakdownTooltip(allRunningItems, L) : '';

    return h(
      'div',
      { className: 'ag-proj-shell' },
      h(
        'header',
        { className: 'ag-proj-header' },
        classDiv(h, 'ag-proj-heading-wrap', null,
          h('h1', { className: 'ag-proj-heading' }, L('项目', 'Projects')),
          classDiv(h, 'ag-proj-summary', null,
            classSpan(h, 'ag-proj-summary-stat', null, FEAT.i18n ? `${filtered.length} 个项目` : `${filtered.length} ${filtered.length === 1 ? 'project' : 'projects'}`),
            classSpan(h, 'ag-proj-summary-stat', null, FEAT.i18n ? `${totalChats} 个对话` : `${totalChats} ${totalChats === 1 ? 'chat' : 'chats'}`),
            totalPending > 0 && h('span', { className: 'ag-proj-summary-pill', 'data-kind': 'pending' }, L(`${totalPending} 待确认`, `${totalPending} pending`)),
            totalRunning > 0 && h('span', { className: 'ag-proj-summary-pill', 'data-kind': 'running', ...(runTip ? { title: runTip } : {}) }, L(`${totalRunning} 运行中`, `${totalRunning} running`)),
            h('span', { className: 'ag-proj-summary-usage', 'data-ag-proj-total-usage': '1', hidden: true })
          )
        ),
        classDiv(h, 'ag-proj-header-controls', null,
          h('label', { className: 'ag-proj-search-wrap' }, renderIcon(SVG_PROJ_SEARCH_ICON), h('input', { id: 'ag-proj-search-input', type: 'search', value: pState.projectsSearchQuery, placeholder: L('搜索项目…', 'Search projects…') })),
          actionButton(h, { className: 'ag-proj-sort-btn', 'data-ag-proj-sort': 'true', title: L('切换排序方式', 'Toggle sort order') }, `⇅ ${sortLabel}`),
          actionButton(h, { className: 'ag-proj-new-btn', 'data-ag-proj-new': 'true' }, L('新建项目', 'New project'))
        )
      ),
      classDiv(h, 'ag-proj-grid', null, cardNodes)
    );
  }

  function buildDetailChats({ project, chatQueryRaw, formatProjectTimeAgo, renamingChatId = '' }) {
    const query = lowerText(chatQueryRaw);
    const filteredChats = query ? project.chats.filter((c) => asText(c.title).toLowerCase().includes(query)) : project.chats;

    if (filteredChats.length) {
      return filteredChats.map((c) => {
        const runSub = c.runningSubkind || 'orbit';
        const runTip = c.running ? (formatRunningStatusTooltip ? formatRunningStatusTooltip({ subkind: runSub, detail: c.runningDetail }, L) : L('运行中', 'Running')) : '';
        const statusDot = c.waiting
          ? h('span', { className: 'ag-pd-dot ag-pd-dot-wait', title: L('待确认', 'Waiting') })
          : c.running
            ? h('span', { className: 'ag-pd-chat-status', 'data-kind': 'running', 'data-subkind': runSub, title: runTip }, renderRunningGlyphEl(runSub))
            : null;
        const wtBranch = pHooks.getConversationBranchBadge?.(c.id) || '';
        const isRenaming = Boolean(renamingChatId && renamingChatId === c.id);
        const pinLabel = c.pinned ? L('取消置顶', 'Unpin') : L('置顶', 'Pin');
        const mainNode = isRenaming
          ? h('input', { type: 'text', className: 'ag-pd-chat-rename-input', 'data-ag-pd-chat-rename-input': c.id, 'data-orig-title': c.title || '', value: c.title || '', 'aria-label': L('重命名对话', 'Rename conversation') })
          : classSpan(h, 'ag-pd-chat-title', null, statusDot, c.pinned && h('span', { className: 'ag-pd-chat-pin', title: L('已置顶', 'Pinned') }, renderIcon(RECENT_PIN_SVG)), c.title);
        return h(
          'div',
          { role: 'button', tabindex: '0', className: 'ag-pd-chat-row', draggable: isRenaming ? 'false' : 'true', 'data-ag-pd-chat': c.id, 'data-ag-pd-chat-title': c.title },
          classDiv(h, 'ag-pd-chat-main', null, mainNode, !isRenaming && wtBranch && classSpan(h, 'ag-pd-chat-branch', null, wtBranch)),
          classSpan(h, 'ag-pd-chat-meta-r', null,
            classSpan(h, 'ag-pd-chat-actions', null,
              actionButton(h, { className: UI_AG_PD_CHAT_ACT, 'data-ag-pd-chat-pin': c.id, 'data-pinned': c.pinned ? 'true' : 'false', title: pinLabel, 'aria-label': pinLabel }, renderIcon(RECENT_PIN_SVG)),
              actionButton(h, { className: UI_AG_PD_CHAT_ACT, 'data-ag-pd-chat-rename': c.id, title: L('重命名', 'Rename'), 'aria-label': L('重命名', 'Rename') }, renderIcon(RECENT_RENAME_SVG)),
              actionButton(h, { className: UI_AG_PD_CHAT_ACT, 'data-ag-pd-chat-archive': c.id, title: L('归档', 'Archive'), 'aria-label': L('归档', 'Archive') }, renderIcon(RECENT_ARCHIVE_SVG))
            ),
            h('span', { className: 'ag-pd-chat-usage', 'data-ag-pd-chat-usage': c.id, hidden: true }),
            classSpan(h, 'ag-pd-chat-time', null, c.lastSec ? formatProjectTimeAgo(c.lastSec) : '')
          )
        );
      });
    }
    if (project.chats.length > 0 && query) {
      return [classDiv(h, 'ag-pd-chat-empty', null, L(`没有匹配「${chatQueryRaw}」的对话`, `No conversations matching "${chatQueryRaw}"`))];
    }
    return [classDiv(h, 'ag-pd-chat-empty', null, L('暂无对话，在上方输入内容即可开始。', 'No conversations yet. Start typing above to begin.'))];
  }

  function buildDetailFiles({ files }) {
    if (!files.length) {
      return classDiv(h, 'ag-pd-card-muted', null, L('尚未添加参考文件。点右上角 + 或直接把文件拖到这里。', 'No context added yet. Click + or drop files here.'));
    }
    return classDiv(h, 'ag-pd-file-list', null,
      files.map((f) =>
        h(
          'div',
          { className: 'ag-pd-file-row', draggable: 'true', 'data-ag-pd-drag-file': f.absPath || '' },
          actionButton(h, { className: 'ag-pd-file-name', 'data-ag-pd-reveal-file': f.absPath || '', title: f.absPath || f.name }, f.name),
          classSpan(h, 'ag-pd-file-meta', null, classSpan(h, f.inlined ? 'ag-pm-tag ag-pm-tag-inline' : 'ag-pm-tag', null, f.inlined ? L('自动内联', 'Inline') : L('按需读取', 'On-demand')), h('span', null, f.sizeText || '')),
          actionButton(h, { className: UI_AG_PD_FILE_DEL, 'data-ag-pd-rm-file': f.relPath, 'aria-label': L('移除文件', 'Remove file') }, '×')
        )
      )
    );
  }

  function buildDetailScheduled({ scheduledTasks }) {
    if (!scheduledTasks.length) {
      return classDiv(h, 'ag-pd-card-muted', null, L('为这个项目设置定期自动执行的任务。', 'Set up recurring tasks for this project.'));
    }
    const formatSchedFreq = (t) => {
      const f = String((t && t.frequency) || 'manual');
      if (f === 'manual') return L('手动', 'Manual');
      if (f === 'hourly') return `${L('每小时', 'Hourly')} :${String(t.minute || 0).padStart(2, '0')}`;
      if (f === 'daily') return `${L('每天', 'Daily')} ${t.time || '09:00'}`;
      if (f === 'weekdays') return `${L('工作日', 'Weekdays')} ${t.time || '09:00'}`;
      if (f === 'weekly') {
        const dowsZh = ['日', '一', '二', '三', '四', '五', '六'];
        const dowsEn = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const rawDow = Number(t.dayOfWeek);
        const idx = isFiniteNumber(rawDow) ? Math.min(6, Math.max(0, rawDow)) : 1;
        return `${L(`每周${dowsZh[idx]}`, `Weekly ${dowsEn[idx]}`)} ${t.time || '09:00'}`;
      }
      return t.customCron || 'Cron';
    };
    const hasSyncedCron = scheduledTasks.some((t) => t && t.frequency !== 'manual');
    return [
      h(
        'div',
        { className: 'ag-pd-sched-list' },
        scheduledTasks.map((t) => {
          const isAuto = Boolean(t.frequency && t.frequency !== 'manual');
          return h(
            'div',
            { className: 'ag-pd-sched-row', 'data-ag-pd-sched-id': t.id },
            actionButton(h, { className: 'ag-pd-sched-main', 'data-ag-pd-edit-sched': t.id, title: t.description || t.name },
              classDiv(h, 'ag-pd-sched-top', null, classSpan(h, 'ag-pd-sched-name', null, t.name), classSpan(h, `ag-pm-tag${isAuto ? ' ag-pm-tag-inline' : ''}`, null, formatSchedFreq(t))),
              t.description && classDiv(h, 'ag-pd-sched-desc', null, t.description)
            ),
            actionButton(h, { className: 'ag-pd-sched-run', 'data-ag-pd-run-sched': t.id, title: L('立即运行一次', 'Run now'), 'aria-label': L('立即运行', 'Run now') }, '▶'),
            actionButton(h, { className: UI_AG_PD_FILE_DEL, 'data-ag-pd-del-sched': t.id, 'aria-label': L('删除定时任务', 'Delete scheduled task') }, '×')
          );
        })
      ),
      hasSyncedCron && actionButton(h, { className: 'ag-pd-sched-auto-link', 'data-ag-pd-open-automations': 'true' }, L('在「自动化任务」中启用与管理 ↗', 'Enable & manage in Automations ↗')),
    ];
  }

  function buildFolderMenu({ allFolders, activeFolder }) {
    if (!pState.projectFolderDropdownOpen) return null;
    const fq = pState.projectFolderSearch.trim().toLowerCase();
    const filteredFolders = allFolders.filter((f) => !fq || f.name.toLowerCase().includes(fq) || f.absPath.toLowerCase().includes(fq));
    return h(
      'div',
      { className: 'ag-pd-folder-menu', 'data-ag-pd-folder-menu': 'true' },
      classDiv(h, 'ag-pd-fm-search', null, renderIcon(SVG_PROJ_SEARCH_ICON), h('input', { id: 'ag-pd-fm-search-input', type: 'search', value: pState.projectFolderSearch, placeholder: L('搜索文件夹…', 'Search folders…') })),
      h(
        'div',
        { className: 'ag-pd-fm-list' },
        filteredFolders.map((fld) =>
          h(
            'div',
            { className: 'ag-pd-fm-item', 'data-selected': fld.absPath === activeFolder.absPath ? 'true' : 'false', 'data-ag-pd-select-folder': fld.absPath },
            classSpan(h, 'ag-pd-fm-icon', null, renderIcon(SVG_PROJ_FOLDER_OPEN)),
            classDiv(h, 'ag-pd-fm-text', null, classDiv(h, 'ag-pd-fm-name', null, fld.name, fld.primary && ' ', fld.primary && classSpan(h, 'ag-pd-fm-badge', null, L('主目录', 'Primary'))), classDiv(h, 'ag-pd-fm-path', null, fld.absPath)),
            !fld.primary && actionButton(h, { className: UI_AG_PD_FILE_DEL, 'data-ag-pd-rm-folder': fld.absPath, 'aria-label': L('移除文件夹', 'Remove folder') }, '×')
          )
        )
      ),
      classDiv(h, 'ag-pd-fm-divider', null),
      actionButton(h, { className: 'ag-pd-fm-add', 'data-ag-pd-add-folder': 'true' }, renderIcon(SVG_PROJ_FOLDER_ADD), h('span', null, L('添加文件夹', 'Add folder')))
    );
  }

  return {
    emitProjectsEvent, fetchProjectWorkspaceStatus, bindProjectWorkspaceEvents, buildTopbar, buildProjectHero,
    buildRecentsHeader, buildProjectsGridView, buildDetailChats, buildDetailFiles, buildDetailScheduled, buildFolderMenu,
  };
}
