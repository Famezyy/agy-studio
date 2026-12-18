import {
  bindEvent, dropAttr, findAll, findOne, h, hasAttr, iconPendingGlyph, nearest, pageElements, readAttr, rectOf,
  setAttr, setChildren, ATTR_ARIA_EXPANDED, ATTR_SIDEBAR_SECTION_DROP_ID, SEL_BUTTON_PROJECT_HEADER,
  SEL_SIDEBAR_SECTION_DROP_ID, UI_AG_CLAUDE_UNREAD_DOT,
} from '../../core/dom.mjs';
import { indexesOf, summariesOf } from '../../core/env.mjs';
import { rpcReady } from '../../core/ui-helpers.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import {
  bulkCategorizeRoutineSeries, clearProjectHubCategory, DEFAULT_PROJECT_HUB,
  linkProjectHubInstances, setProjectHubCategory, setProjectHubSynthesis, unlinkProjectHubGroup,
} from '../../../studio/shared/project-hub-schema.mjs';
import {
  detectRecurringRoutineSeries, isCoreProjectChat, projectHubSeriesKey,
} from '../../../studio/shared/project-hub-classifier.mjs';
import { formatRunningStatusTooltip, pickDominantRunningSubkind, renderRunningGlyphEl } from '../sidebar-status.mjs';
import { isReadOnlyProject, projectMultideviceState } from './projection.mjs';
import { buildHubDecisions } from './hub-decision-strip.mjs';
import { buildLogicalProjects, portfolioSnapshot, renderHubPortfolio, renderHubStrip, showLinkPopover } from './hub-portfolio.mjs';
import { createProjectRoomView } from './hub-room.mjs';
import { parseRemoteConversationRef } from '../../../remote/shared/protocol.mjs';

export function fetchProjectWorkspaceStatus(project, pState, { force = false } = {}) {
  if (!project?.dirPath || project.isRemoteHost || isReadOnlyProject(project) || !rpcReady()) return null;
  const { dirPath } = project;
  const worktreePath = pState.pdActiveWorktreeByProj?.[dirPath] || '';
  const key = worktreePath ? `${dirPath}::${worktreePath}` : dirPath;
  const previous = pState.projectsWorkspaceStatusMap[key];
  if (!force && Date.now() - previous?.fetchedAt < 15000) return previous;
  if (pState.projectsWorkspaceBusyDirs.has(key)) return previous || null;
  pState.projectsWorkspaceBusyDirs.add(key);
  return desktopRpc.project.workspace.read({ dirPath, worktreePath, force }).then(res => {
    if (!res?.ok) return null;
    const cache = pState.projectsWorkspaceStatusMap;
    if (!res.fetchedAt) res = { ...res, fetchedAt: Date.now() };
    cache[key] = res;
    if (res.activeWorktreePath) cache[dirPath + '::' + res.activeWorktreePath] = res;
    if (!worktreePath || worktreePath === dirPath || res.activeWorktreePath === dirPath) cache[dirPath] = res;
    const hasWorktrees = res.worktrees?.length > 0;
    if (hasWorktrees) {
      pState.repoWorktreesMap[dirPath] = {
        ts: Date.now(), hasStats: true,
        data: { ok: true, mainDirPath: res.mainDirPath || dirPath, worktrees: res.worktrees },
      };
    }
    const policy = res.workflowPolicy, prior = pState.pdWorkflowPolicyByProj[dirPath];
    const knownRepo = hasWorktrees || res.git || prior?.gitState === 'ready' || prior?.localGuardrailActive;
    if (policy && !(policy.gitState === 'unknown' && prior) && !(policy.gitState === 'none' && knownRepo)) {
      pState.pdWorkflowPolicyByProj[dirPath] = policy;
    }
    return res;
  }).catch(() => null).finally(() => pState.projectsWorkspaceBusyDirs.delete(key));
}

export function machineLabel(machine, L) {
  if (machine.isLocal) return L('本机', 'Local');
  const raw = String(machine.label || '').trim();
  const stripped = raw
    .replace(/^[\w.]+-(?=mac|imac|desktop|laptop|thinkpad|workstation|windows|pc\b|[a-z]+-\d)/i, '')
    .replace(/-local(?:-[a-z0-9]+){1,2}$/i, '')
    .replace(/\.local$/i, '');
  return stripped || raw;
}

export function machineDot(machine) {
  return h('span', { className: 'ag-machine-dot', 'data-offline': String(!machine.online), 'aria-hidden': true });
}

function statusGlyph(kind, subkind) {
  if (kind === 'running') return renderRunningGlyphEl(subkind);
  if (kind === 'pending') return iconPendingGlyph(subkind);
  if (kind === 'unread') return h('span', { className: UI_AG_CLAUDE_UNREAD_DOT });
  return null;
}

// Collapsed native projects share the same status glyphs and live summaries.
function restoreTitle(btn) {
  if (!hasAttr(btn, 'data-ag-folder-tip')) return;
  setAttr(btn, 'title', readAttr(btn, 'data-ag-orig-folder-title'));
  dropAttr(btn, 'data-ag-folder-tip');
  dropAttr(btn, 'data-ag-orig-folder-title');
}

export function syncFolderStatusBadges(bindings, statuses, L, ancestors) {
  if (!bindings) {
    pageElements('.ag-claude-folder-badges').forEach(el => el.remove());
    pageElements('button[data-ag-folder-tip]').forEach(restoreTitle);
    return;
  }
  for (const btn of findAll(bindings.sidebar, SEL_BUTTON_PROJECT_HEADER)) {
    const host = nearest(btn, '.group\\/header') || btn.parentElement;
    let badges = findOne(host, ':scope > .ag-claude-folder-badges');
    let id = readAttr(nearest(btn, SEL_SIDEBAR_SECTION_DROP_ID), ATTR_SIDEBAR_SECTION_DROP_ID);
    if (!id) for (const { memoizedProps: p } of ancestors(btn, 10)) {
      id = p?.projectId || p?.brandedProjectId;
      if (id) break;
    }
    const ids = readAttr(btn, ATTR_ARIA_EXPANDED) === 'false' && bindings.groupsById.get(id);
    const items = [...new Set(ids || [])].map(cid => statuses.get(cid)).filter(Boolean);
    if (!items.length) {
      badges?.remove();
      restoreTitle(btn);
      continue;
    }
    if (!badges) {
      if (!host.style.position && !host.classList.contains('relative')) host.style.position = 'relative';
      badges = h('div', { className: 'ag-claude-folder-badges', 'data-maga-own': '1', 'aria-hidden': true });
      host.appendChild(badges);
    }
    if (!hasAttr(btn, 'data-ag-folder-tip')) {
      setAttr(btn, 'data-ag-orig-folder-title', readAttr(btn, 'title'));
      setAttr(btn, 'data-ag-folder-tip', 'true');
    }
    const labels = { pending: L('待处理', 'pending'), running: L('运行中', 'running'), unread: L('已完成未读', 'unread') };
    const groups = Object.keys(labels).map(kind => items.filter(item => item.kind === kind)).filter(group => group.length);
    const counts = groups.map(group => group.length + ' ' + labels[group[0].kind]);
    const details = groups.flatMap(group => group.slice(0, 3)).slice(0, 4).map(item =>
      item.kind === 'running' ? item.title + ' · ' + formatRunningStatusTooltip(item, L) : labels[item.kind] + ' · ' + item.title);
    setAttr(btn, 'title', [counts.join(' · '), ...details].join('\n'));
    const summary = groups.slice(0, 2).map(group => {
      const { kind, subkind } = group[0];
      return [kind, kind === 'running' ? pickDominantRunningSubkind(group.map(it => it.subkind)) : subkind, group.length];
    });
    if (setAttr(badges, 'data-ag-sig', JSON.stringify(summary))) {
      setChildren(badges, summary.map(([kind, subkind, count]) => h('span', {
        className: 'ag-claude-folder-badge', 'data-kind': kind, 'data-subkind': subkind,
      }, statusGlyph(kind, subkind), count)));
    }
  }
}

const NATIVE_META_TESTIDS = new Set(['conversation-pinned-indicator']);
const NATIVE_STATUS_TESTIDS = new Set([
  'status-loading-spinner', 'status-unread-dot', 'status-task-running', 'attention-dot',
]);

function isNativeStatusNode(el) {
  if (!el || el.nodeType !== 1) return false;
  if (readAttr(el, 'data-maga-own') === '1' || el.classList?.contains('ag-row-status-glyph') ||
      el.classList?.contains('ag-standalone-host')) return false;
  const testid = readAttr(el, 'data-testid');
  if (NATIVE_META_TESTIDS.has(testid)) return false;
  if (NATIVE_STATUS_TESTIDS.has(testid) || readAttr(el, 'data-screenshot-volatile') === 'true') return true;
  if (el.querySelector?.('[data-testid="attention-dot"], [data-testid="status-loading-spinner"], [data-testid="status-unread-dot"], [data-testid="status-task-running"]')) {
    return true;
  }
  // Bare metadata icons (swords/schedule) are direct SVG children; native L0 glyphs are non-SVG or status-task-running.
  return el.tagName !== 'SVG' && el.tagName !== 'svg';
}

function restoreRowTitle(row) {
  if (!hasAttr(row, 'data-ag-row-tip')) return;
  setAttr(row, 'title', readAttr(row, 'data-ag-orig-row-title'));
  dropAttr(row, 'data-ag-row-tip');
  dropAttr(row, 'data-ag-orig-row-title');
}

export function syncSidebarRowStatuses(bindings, statuses, L, { environments = null, activeEnvKeys = [] } = {}) {
  if (!bindings?.sidebar) {
    pageElements('.ag-row-status-glyph[data-maga-own="1"], .ag-standalone-host[data-maga-own="1"]').forEach(el => el.remove());
    pageElements('.agy-row-status[data-ag-row-status]').forEach(slot => {
      dropAttr(slot, 'data-ag-row-status');
      dropAttr(slot, 'data-ag-row-subkind');
    });
    pageElements('[data-ag-native-status-hidden="1"]').forEach(el => dropAttr(el, 'data-ag-native-status-hidden'));
    pageElements('[data-testid="conversation-row-sidebar"][data-ag-compact-standalone="1"]').forEach(row => {
      dropAttr(row, 'data-ag-compact-standalone');
    });
    pageElements('[data-testid="conversation-row-sidebar"][data-ag-row-tip]').forEach(restoreRowTitle);
    return;
  }
  const pendingLabel = L('待处理', 'pending');
  const machineByHost = new Map();
  for (const m of environments || []) {
    if (m?.id) machineByHost.set(m.id, m);
  }
  const filteredSingleMachine = Array.isArray(activeEnvKeys) && activeEnvKeys.length > 0;
  for (const row of findAll(bindings.sidebar, '[data-testid="conversation-row-sidebar"][data-cascade-id]')) {
    const cid = readAttr(row, 'data-cascade-id');
    const slot = findOne(row, '.agy-row-status');
    // Compact standalone rows that only carry a machine subtitle (no worktree/project SVG icon)
    const sectionWrap = nearest(row, '[data-sidebar-section-id]');
    const inStandalone = readAttr(sectionWrap, 'data-sidebar-section-id') === 'standalone';
    const subtext = inStandalone ? readAttr(row, 'data-subtext') : '';
    const titleCol = inStandalone && subtext ? findOne(row, '.flex-col') : null;
    const subSpan = titleCol?.children?.length === 2 ? titleCol.children[1] : null;
    const isMachineOnlySub = Boolean(subSpan && !findOne(subSpan, 'svg') && subSpan.classList?.contains('text-muted-foreground'));
    if (isMachineOnlySub) setAttr(row, 'data-ag-compact-standalone', '1');
    else dropAttr(row, 'data-ag-compact-standalone');

    if (!slot) continue;
    let hostTag = findOne(slot, ':scope > .ag-standalone-host[data-maga-own="1"]');
    const parsedRemote = parseRemoteConversationRef(cid);
    const remoteHostId = parsedRemote?.hostId || '';
    if (isMachineOnlySub && remoteHostId && !filteredSingleMachine) {
      const hostMachine = machineByHost.get('rc~' + remoteHostId) || { id: 'rc~' + remoteHostId, label: subtext || remoteHostId, isLocal: false };
      const shortHost = machineLabel(hostMachine, L);
      if (!hostTag) {
        hostTag = h('span', { className: 'ag-standalone-host', 'data-maga-own': '1', 'data-ag-i18n-ignore': '1', title: hostMachine.label || subtext });
        slot.appendChild(hostTag);
      }
      if (hostTag.textContent !== shortHost) hostTag.textContent = shortHost;
      setAttr(hostTag, 'title', hostMachine.label || subtext);
    } else {
      hostTag?.remove();
    }

    const status = cid ? statuses.get(cid) : null;
    let own = findOne(slot, ':scope > .ag-row-status-glyph[data-maga-own="1"]');
    if (!status) {
      own?.remove();
      dropAttr(slot, 'data-ag-row-status');
      dropAttr(slot, 'data-ag-row-subkind');
      for (const child of slot.children) dropAttr(child, 'data-ag-native-status-hidden');
      if (isMachineOnlySub) {
        if (!hasAttr(row, 'data-ag-row-tip')) {
          setAttr(row, 'data-ag-orig-row-title', readAttr(row, 'title'));
          setAttr(row, 'data-ag-row-tip', '1');
        }
        const rawTitle = readAttr(row, 'data-ag-orig-row-title') || readAttr(row, 'aria-label') || '';
        const tipHost = remoteHostId ? (machineByHost.get('rc~' + remoteHostId)?.label || subtext) : L('本机', 'This computer');
        if (tipHost && rawTitle) setAttr(row, 'title', rawTitle + ' · ' + tipHost);
      } else {
        restoreRowTitle(row);
      }
      continue;
    }
    const subkind = status.subkind || '';
    setAttr(slot, 'data-ag-row-status', status.kind);
    setAttr(slot, 'data-ag-row-subkind', subkind);
    for (const child of slot.children) {
      if (child === own || child === hostTag) continue;
      if (isNativeStatusNode(child)) setAttr(child, 'data-ag-native-status-hidden', '1');
      else dropAttr(child, 'data-ag-native-status-hidden');
    }
    if (!own) {
      own = h('span', { className: 'ag-row-status-glyph', 'data-maga-own': '1', 'data-ag-i18n-ignore': '1', 'aria-hidden': 'true' });
      slot.appendChild(own);
    }
    setAttr(own, 'data-kind', status.kind);
    setAttr(own, 'data-subkind', subkind);
    const sig = status.kind + ':' + subkind;
    if (setAttr(own, 'data-ag-sig', sig)) {
      setChildren(own, statusGlyph(status.kind, subkind));
    }
    if (status.kind === 'running' || status.kind === 'pending') {
      if (!hasAttr(row, 'data-ag-row-tip')) {
        setAttr(row, 'data-ag-orig-row-title', readAttr(row, 'title'));
        setAttr(row, 'data-ag-row-tip', '1');
      }
      const nextTitle = status.kind === 'running'
        ? status.title + '\n' + formatRunningStatusTooltip(status, L)
        : pendingLabel + ' · ' + status.title;
      setAttr(row, 'title', nextTitle);
    } else {
      restoreRowTitle(row);
    }
  }
}

const priority = chat => chat.waiting ? 4 : chat.running ? 3 : chat.unread ? 2 : chat.pinned ? 1 : 0;
const compareChats = (a, b) => priority(b) - priority(a) || b.lastSec - a.lastSec;
const span = (className, text, title) => h('span', { className, title }, text);
const button = (attrs, ...children) => h('button', { type: 'button', ...attrs }, ...children);
const meta = text => span('ag-proj-meta', text);
const chip = (text, title = text) => span('ag-proj-chip ag-proj-truncate', text, title);
const COMPACT_LIMIT = 4;

export function createProjectWorkspaceUi(ctx, actions) {
  const { L, ICONS, pState, classifySidebarConversation, getActiveCascadeId } = ctx;
  const collapsedMachines = new Set(), collapsedProjects = new Set(), expanded = new Set();
  let view = 'hub', filter = 'all', root, search, body, strip, tabs, focusId;
  let inputs = [], snapshot, hubSnapshot, rendered, minute;
  let inbox, inboxRequest, inboxSource, activeRoomId, roomBucket, showroomScroll, offlineOpen;
  let renderedHub, dismissed = false, routineOpen = false;
  const hubPrefs = () => actions.studioPrefs?.()?.get()?.projectHub || DEFAULT_PROJECT_HUB;
  const rowsByChat = new WeakMap();
  const labels = () => ({
    all: L('全部', 'All'), waiting: L('待处理', 'Pending'), running: L('运行中', 'Running'), unread: L('未读', 'Unread'),
  });

  // Reuse the same projection across the sidebar, nav badge and the open view.
  function read(state, locations, force = false) {
    const activeCid = getActiveCascadeId(), windowFocused = document.hasFocus?.() ?? true;
    const summaries = summariesOf(state);
    const machinesKey = JSON.stringify(locations.map(
      loc => [loc?.id, loc?.kind, loc?.label, loc?.availability, loc?.online, loc?.readOnlyReason]
    ));
    const next = [summaries, indexesOf(state), state?.sidebarProjects?.projects,
      state?.conversation?.localLastViewedTimes, activeCid, windowFocused, machinesKey];
    if (!force && next.every((item, i) => inputs[i] === item)) return snapshot;
    inputs = next;
    const statuses = new Map();
    snapshot = projectMultideviceState({
      state, locations, activeCid, windowFocused,
      optimisticArchivedProjectIds: pState.optimisticallyArchivedProjectIds,
      optimisticDeletedProjectIds: pState.optimisticallyDeletedProjectIds,
      optimisticProjectNames: pState.optimisticProjectNames,
      classifyConversation(id, ...args) {
        const status = classifySidebarConversation?.(id, ...args);
        if (status) statuses.set(id, status);
        return status;
      },
    });
    const byChatId = new Map();
    for (const machine of snapshot.machines) {
      for (const chat of machine.standaloneChats) byChatId.set(chat.id, chat);
      for (const project of machine.projects) {
        for (const chat of project.chats) byChatId.set(chat.id, chat);
      }
    }
    // A cached chat may identify a host before it becomes a native filter target.
    const ids = new Set(locations.filter(loc => !loc?.kind || loc.kind === 'machine').map(loc => loc?.id));
    const environments = snapshot.machines.filter(machine => machine.isLocal || ids.has(machine.id));
    snapshot = { ...snapshot, byChatId, statuses, environments, summaries, machinesKey };
    hubSnapshot = null;
    return snapshot;
  }

  function chatRow(chat, machine, showContext = view === 'queue') {
    const cached = rowsByChat.get(chat);
    if (cached?.showContext === showContext && cached.minute === minute) return cached.row;
    const { id, title, statusKind, runningSubkind, runningDetail } = chat;
    const step = chat.waitingSteps[0];
    const pending = snapshot.statuses.get(id)?.subkind ||
      (step?.commandLine ? 'terminal' : step?.toolName === 'ask_permission' ? 'lock' : 'bell');
    const tip = chat.running ? formatRunningStatusTooltip({ subkind: runningSubkind, detail: runningDetail }, L) : '';
    const row = button({
      className: 'ag-proj-row', 'data-ag-chat-id': id, 'data-status': statusKind, title: tip ? title + '\n' + tip : title,
      onClick: () => actions.openConversationFromProject(id),
    },
    h('span', { className: 'ag-proj-glyph', 'data-kind': statusKind },
      statusGlyph(statusKind, chat.waiting ? pending : runningSubkind) || (chat.pinned && ICONS.RECENT_PIN_SVG())),
    span('ag-proj-title ag-proj-truncate', title),
    chat.offlineCache && meta(L('离线缓存', 'Offline cache')),
    showContext && chip(machineLabel(machine, L), machine.label),
    showContext && chat.projectName && chip(chat.projectName),
    chat.readOnly && meta(L('只读', 'Read-only')), meta(actions.formatProjectTimeAgo(chat.lastSec)));
    rowsByChat.set(chat, { showContext, minute, row });
    return row;
  }

  function disclosure(name, closed, onClick, ...details) {
    return button({ className: 'ag-proj-toggle', 'aria-expanded': !closed, onClick, title: name },
      ICONS.SVG_PROJ_CHEVRON(), ...details, span('ag-proj-truncate', name));
  }

  function projectBlock(project, machine, chats) {
    const { id, name, instanceKey } = project;
    const closed = collapsedProjects.has(instanceKey), full = expanded.has(instanceKey);
    const toggle = disclosure(name, closed, () => {
      expanded.delete(instanceKey);
      if (closed) collapsedProjects.delete(instanceKey);
      else collapsedProjects.add(instanceKey);
      draw();
    }, ICONS.SVG_PROJ_FOLDER_OPEN());
    if (instanceKey === focusId || id === focusId) {
      focusId = null;
      ctx.frame(() => {
        if (!toggle.isConnected) return;
        toggle.focus({ preventScroll: true });
        toggle.scrollIntoView?.({ block: 'center' });
      });
    }
    const local = !isReadOnlyProject(project);
    const head = h('div', { className: 'ag-proj-head' }, toggle, meta(chats.length),
      local ? button({ 'data-ag-proj-new-chat': id, onClick: () => actions.startNewChatInProject(project) }, L('+ 新建对话', '+ New chat'))
        : meta(L('只读', 'Read-only')),
      local && id !== 'default-cli-project' && button({
        'data-ag-proj-menu': id, 'aria-label': L('项目操作', 'Project actions'),
        onClick({ currentTarget }) {
          const bounds = rectOf(currentTarget);
          actions.openProjectActionMenu(project, bounds.right - 216, bounds.bottom + 6, currentTarget);
        },
      }, '⋯'));
    const rows = closed ? [] : chats.sort(compareChats).slice(0, full ? chats.length : COMPACT_LIMIT);
    return h('section', { 'data-ag-proj-id': id, 'data-instance-key': instanceKey }, head,
      rows.length > 0 && h('div', { className: 'ag-proj-tree' }, rows.map(chat => chatRow(chat, machine)),
        chats.length > COMPACT_LIMIT && button({
          className: 'ag-proj-more', 'aria-expanded': full,
          onClick() {
            if (full) expanded.delete(instanceKey);
            else expanded.add(instanceKey);
            draw();
          },
        }, full ? L('收起', 'Show less') : L('展开更多', 'Show more') + ' (' + (chats.length - COMPACT_LIMIT) + ')')));
  }

  function machineBlock(machine, matches, query) {
    const { id, label, online, counts, readOnlyReason } = machine;
    const closed = collapsedMachines.has(id);
    const projects = machine.projects.map(project => ({ project, chats: project.chats.filter(matches) }))
      .filter(({ project, chats }) => chats.length || (filter === 'all' && includes(project.name, query) &&
        (!project.chats.length || project.id === focusId || project.instanceKey === focusId)));
    const standalone = machine.standaloneChats.filter(matches).sort(compareChats);
    if ((query || filter !== 'all') && !projects.length && !standalone.length) return null;
    const toggle = disclosure(machine.isLocal ? L('本机', 'This computer') : label, closed, () => {
      if (closed) collapsedMachines.delete(id);
      else {
        collapsedMachines.add(id);
        for (const project of machine.projects) expanded.delete(project.instanceKey);
      }
      draw();
    }, machineDot(machine));
    const names = labels();
    const summary = ['waiting', 'running', 'unread'].map(key => names[key] + ' ' + counts[key]).join(' · ');
    const status = machine.availability === 'unknown' ? L('连接中', 'Connecting')
      : online ? L('在线', 'Online') : L('离线', 'Offline');
    if (focusId === '__offline__' && machine.availability === 'offline') {
      focusId = null;
      ctx.frame(() => {
        if (!toggle.isConnected) return;
        toggle.focus({ preventScroll: true });
        toggle.scrollIntoView?.({ block: 'center' });
      });
    }
    return h('section', { className: 'ag-proj-machine', 'data-machine-id': id, 'data-availability': machine.availability },
      h('div', { className: 'ag-proj-head' }, toggle, chip(status, readOnlyReason || status),
        readOnlyReason && span('ag-proj-truncate', readOnlyReason, readOnlyReason), meta(summary)),
      !closed && h('div', { className: 'ag-proj-tree' },
        projects.map(({ project, chats }) => projectBlock(project, machine, chats)),
        standalone.map(chat => chatRow(chat, machine))));
  }

  const includes = (text, query) => text.toLowerCase().includes(query);

  function changeHub(edit, message) {
    const prefs = actions.studioPrefs();
    const before = hubPrefs();
    let next;
    try {
      next = edit(before);
    } catch {
      actions.showProjectsFloatingNotice(L('配置无效或超出容量，未更改', 'Invalid settings or size limit exceeded.'));
      return false;
    }
    prefs.patch({ projectHub: next });
    if (!message) return true;
    actions.showProjectsFloatingNotice(message, {
      actionLabel: L('撤销', 'Undo'),
      onAction() {
        // Do not undo a newer edit or a different writer's same-revision save.
        if (JSON.stringify(hubPrefs()) !== JSON.stringify(next)) {
          actions.showProjectsFloatingNotice(L('项目设置已更改', 'Project settings have changed'));
          return;
        }
        prefs.patch({ projectHub: { ...before, rev: next.rev + 1 } });
      },
    });
  }

  const categorize = series => changeHub(prefs => bulkCategorizeRoutineSeries(prefs, series),
    L('已归入例行巡检', 'Moved to routine checks'));

  function switchView(key) {
    hubRoom.leave();
    activeRoomId = null;
    view = key;
    body.scrollTop = 0;
    draw();
  }

  function back() {
    const id = activeRoomId;
    switchView('hub');
    body.scrollTop = showroomScroll;
    [...findAll(body, '.ag-hub-card')].find(card => card.dataset.logicalId === id)?.focus({ preventScroll: true });
  }

  function escape() {
    const popup = findOne(body, '.ag-hub-link-popover, .ag-hub-menu:not([hidden])');
    if (popup) {
      const trigger = findOne(popup.parentElement, '.ag-hub-menu-toggle');
      if (popup.classList.contains('ag-hub-menu')) trigger.click();
      else popup.remove();
      trigger.focus();
    } else if (activeRoomId) back();
    else return false;
    return true;
  }

  function onDecisionAction({ item }) {
    // Inspection opens the conversation. Landing remains an explicit worktree action.
    const cid = item.cid || item.rootCid;
    if (cid) actions.openConversationFromProject(cid);
    else if (item.kind === 'landable') actions.inspectLanding(item, snapshot.byProjectId.get(item.projectInstanceKey));
  }

  const showQueue = () => { filter = 'all'; switchView('queue'); };
  const hubRoom = createProjectRoomView({
    L, formatAge: actions.formatProjectTimeAgo, onBack: back, onDecisionAction,
    onOpenChat: actions.openConversationFromProject,
    onStartNewChat: project => actions.startNewChatInProject(project),
    renderDecisionStrip: options => renderHubStrip({ ...options, onShowAll: showQueue }),
    callMapRead: input => rpcReady() && desktopRpc.project.map.read(input),
    callMapSynthesize: input => rpcReady() && desktopRpc.project.map.synthesize(input),
    onSaveSynthesisPrefs: config => changeHub(prefs => setProjectHubSynthesis(prefs, config)),
  });

  function drawHub() {
    hubSnapshot ??= portfolioSnapshot(snapshot);
    const args = { snapshot: hubSnapshot, inbox, projectHubPrefs: renderedHub };
    const decisions = buildHubDecisions(args, Infinity);
    const portfolio = buildLogicalProjects({
      ...args, decisions, workspaceStatusMap: pState.projectsWorkspaceStatusMap,
      query: activeRoomId ? '' : search.value,
    });
    if (activeRoomId) {
      const lp = portfolio[roomBucket.list].find(project => project.logicalId === activeRoomId &&
        project.seriesKey === roomBucket.seriesKey && project.categoryKey === roomBucket.categoryKey);
      if (!lp) return back();
      const room = hubRoom.render({
        logicalProject: { ...lp, membershipRev: renderedHub.rev, classificationRev: renderedHub.rev },
        decisions: buildHubDecisions({ ...args, logicalProjectId: lp.logicalId }, Infinity),
        synthesisConfig: renderedHub.synthesis,
      });
      if (room.parentElement !== body) setChildren(body, room);
      return;
    }
    setChildren(body, renderHubPortfolio({
      portfolio, decisions, L, formatAge: actions.formatProjectTimeAgo,
      routineExpanded: routineOpen, offlineExpanded: offlineOpen, bulkDismissed: dismissed,
      actions: {
        openRoom(lp) {
          showroomScroll = body.scrollTop;
          activeRoomId = lp.logicalId;
          const list = lp.isOffline ? 'offlineProjects' : lp.isRoutine ? 'routineProjects' : 'coreProjects';
          roomBucket = { list, seriesKey: lp.seriesKey, categoryKey: lp.categoryKey };
          body.scrollTop = 0;
          draw();
          findOne(body, '.ag-hub-room-header button')?.focus({ preventScroll: true });
        },
        onDecisionAction, onShowAllDecisions: showQueue, onStartNewChat: actions.startNewChatInProject,
        onOpenChat: actions.openConversationFromProject, onBulkMarkRoutine: categorize,
        onToggleRoutine() { routineOpen = !routineOpen; draw(); },
        onToggleOffline() { offlineOpen = !offlineOpen; draw(); },
        onDismissBulk() { dismissed = true; draw(); },
        onOpenProjectMenu(project, trigger) {
          const bounds = rectOf(trigger);
          actions.openProjectActionMenu(project, bounds.right - 216, bounds.bottom + 6, trigger);
        },
        onLinkProject(lp, trigger) {
          showLinkPopover(lp, trigger, snapshot, renderedHub, L, members =>
            changeHub(prefs => linkProjectHubInstances(prefs, members), L('已关联项目', 'Projects linked')));
        },
        onUnlinkGroup: id => changeHub(prefs => unlinkProjectHubGroup(prefs, id), L('已解除关联', 'Projects unlinked')),
        onToggleProjectCategory: (lp, value) => changeHub(
          prefs => setProjectHubCategory(prefs, lp.categoryScope, lp.categoryKey, value),
          value === 'routine' ? L('已归入例行巡检', 'Moved to routine checks') : L('已移回核心', 'Moved to core')),
      },
    }));
  }

  function routineBanner() {
    if (dismissed || !actions.studioPrefs?.()) return null;
    const series = detectRecurringRoutineSeries(snapshot, renderedHub);
    if (!series.length) return null;
    const n = series.reduce((total, item) => total + item.count, 0);
    return h('div', { className: 'ag-proj-routine-banner' },
      span('ag-proj-truncate', L('检测到 ' + n + ' 条疑似例行巡检（重复标题）',
        n + ' possible routine checks (repeated titles)')),
      button({ 'data-routine': 'confirm', onClick: () => categorize(series) }, L('全部归入例行', 'Mark all as routine')),
      button({ 'data-routine': 'dismiss', onClick() { dismissed = true; draw(); } }, L('暂不处理', 'Not now')));
  }

  function routineRows(chats, hosts) {
    // Keep series reversible after the undo toast expires, even after a reload.
    const keys = new Set(renderedHub.categories
      .filter(item => item.scope === 'series' && item.value === 'routine').map(item => item.key));
    return chats.sort(compareChats).map(chat => {
      const row = chatRow(chat, hosts.get(chat.remoteHostId), true);
      const key = projectHubSeriesKey(chat);
      if (!keys.delete(key)) return row;
      return h('div', { className: 'ag-proj-head' }, row, button({
        className: 'ag-proj-more', 'data-routine': 'restore',
        onClick() {
          actions.studioPrefs().patch({ projectHub: clearProjectHubCategory(hubPrefs(), 'series', key) });
        },
      }, L('移出此系列', 'Restore series')));
    });
  }

  function draw() {
    if (!body || !snapshot) return;
    setAttr(root, 'data-ag-proj-view', view);
    rendered = snapshot;
    renderedHub = hubPrefs();
    minute = Math.floor(Date.now() / 60000);
    for (const tab of tabs) setAttr(tab, 'aria-pressed', tab.dataset.view === view);
    strip.hidden = view === 'hub';
    search.hidden = Boolean(activeRoomId);
    if (view === 'hub') return drawHub();
    const { machines } = snapshot;
    const hosts = new Map(machines.map(machine => [machine.hostId, machine]));
    const counts = { ...snapshot.counts };
    if (view === 'queue') {
      for (const machine of machines) {
        if (!machine.online) for (const key of Object.keys(snapshot.triage)) counts[key] -= machine.counts[key];
      }
    }
    setChildren(strip, Object.entries(labels()).map(([key, label]) => button({
      'data-filter': key, 'aria-pressed': filter === key,
      onClick() { filter = key; body.scrollTop = 0; draw(); },
    }, label, key !== 'all' && h('b', null, counts[key]))),
    counts.offlineCached > 0 && meta(L('离线缓存', 'Offline cache') + ' ' + counts.offlineCached));
    const query = search.value.trim().toLowerCase();
    const routine = [];
    const matches = chat => {
      if (view === 'queue' && (!hosts.get(chat.remoteHostId).online || chat.offlineCache)) return false;
      if (filter !== 'all' && !chat[filter]) return false;
      if (query && !includes(chat.title, query) && !includes(chat.projectName, query)) return false;
      if (chat.projectInstanceKey && !chat.offlineCache && !chat.waiting &&
          !isCoreProjectChat(chat, snapshot, renderedHub)) {
        routine.push(chat);
        return false;
      }
      return true;
    };
    let rows;
    if (view === 'machines') {
      rows = machines.map(machine => machineBlock(machine, matches, query)).filter(Boolean);
    } else {
      const queue = filter === 'all' ? [...snapshot.byChatId.values()] : snapshot.triage[filter];
      rows = queue.filter(matches).sort(compareChats).map(chat => chatRow(chat, hosts.get(chat.remoteHostId)));
    }
    if (routine.length) {
      const label = L('例行巡检', 'Routine checks') + ' (' + routine.length + ')';
      rows.push(h('section', { className: 'ag-proj-routine' },
        disclosure(label, !routineOpen, () => { routineOpen = !routineOpen; draw(); }),
        routineOpen && routineRows(routine, hosts)));
    }
    setChildren(body, routineBanner(),
      rows.length ? rows : h('p', { className: 'ag-proj-empty' }, L('没有匹配的对话', 'No matching conversations')));
  }

  function mount(host, projectId, translate = false) {
    root = host;
    const query = translate ? search.value : '';
    if (!translate) {
      focusId = projectId;
      view = projectId ? 'machines' : 'hub';
      filter = 'all';
    }
    const placeholder = L('搜索项目或对话', 'Search projects or chats');
    search = h('input', { id: 'ag-proj-search-input', type: 'search', placeholder, value: query, 'aria-label': placeholder });
    bindEvent(search, 'input', () => { body.scrollTop = 0; draw(); });
    tabs = [['hub', L('展示间', 'Showroom')], ['queue', L('队列', 'Queue')], ['machines', L('按机器', 'By machine')]]
      .map(([key, text]) => button({ 'data-view': key, onClick: () => switchView(key) }, text));
    strip = h('div', { className: 'ag-proj-strip' });
    body = h('div', { className: 'ag-proj-body' });
    setChildren(root, h('div', { className: 'ag-proj-shell' },
      h('div', { className: 'ag-proj-tools' }, h('h1', null, L('项目', 'Projects')), search, tabs,
        button({ className: 'ag-proj-new', 'data-ag-proj-new': '', onClick: actions.triggerNativeNewProject },
          L('+ 新建项目', '+ New project')),
        button({ 'aria-label': L('关闭', 'Close'), onClick: () => actions.closeProjectsView() }, '×')),
      strip, body));
    rendered = null;
  }

  function reset() {
    collapsedMachines.clear();
    collapsedProjects.clear();
    expanded.clear();
    routineOpen = offlineOpen = false;
    hubRoom.dispose();
    activeRoomId = inbox = inboxSource = inboxRequest = null;
    rendered = root = body = strip = search = tabs = focusId = null;
  }

  function refresh(force) {
    const { summaries, machinesKey } = snapshot;
    const reload = force || inboxSource?.summaries !== summaries || inboxSource?.machinesKey !== machinesKey ||
      (!inboxRequest && rpcReady());
    if (reload) {
      inboxSource = { summaries, machinesKey };
      inboxRequest = null;
      inbox = rpcReady() ? null : { ok: false };
    }
    if (snapshot !== rendered || hubPrefs() !== renderedHub || minute !== Math.floor(Date.now() / 60000)) draw();
    if (!reload || !rpcReady()) return;
    const request = inboxRequest = actions.getInbox(summaries, snapshot);
    request.then(result => {
      if (request !== inboxRequest) return;
      inbox = result;
      if (view === 'hub') draw();
    });
  }

  return { read, mount, refresh, reset, escape };
}
