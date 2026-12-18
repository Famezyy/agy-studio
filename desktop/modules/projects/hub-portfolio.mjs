import { h, setAttr } from '../../core/dom.mjs';
import { DEFAULT_PROJECT_HUB, parseInstanceKey } from '../../../studio/shared/project-hub-schema.mjs';
import {
  classifyHubConversation, detectRecurringRoutineSeries, projectHubSeriesKey,
} from '../../../studio/shared/project-hub-classifier.mjs';
import { buildActivityMatrix14d } from '../../../studio/shared/project-map-schema.mjs';
import { isReadOnlyProject } from './projection.mjs';
import { buildHubDecisions, renderDecisionStrip } from './hub-decision-strip.mjs';

const chinese = zh => zh;
const truncate = { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' };
const lookup = (map, key) => map instanceof Map ? map.get(key) : map && Object.hasOwn(map, key) ? map[key] : null;
const local = project => !isReadOnlyProject(project) && !project.instanceKey.startsWith('rc~');
const machineName = (machine, L) => machine.isLocal ? L('本机', 'Local') : machine.label || machine.hostId;
const priority = lp => lp.waitingCount + lp.landableCount > 0 ? 2 : lp.runningCount > 0 ? 1 : 0;

function shortAge(sec) {
  if (!sec) return '';
  const minutes = Math.max(0, Math.floor((Date.now() / 1000 - sec) / 60));
  if (!minutes) return '刚刚';
  if (minutes < 60) return minutes + ' 分钟前';
  if (minutes < 1440) return Math.floor(minutes / 60) + ' 小时前';
  return Math.floor(minutes / 1440) + ' 天前';
}

function statusLine(lp, L, formatAge) {
  if (lp.brief?.summary) return lp.brief.summary;
  if (!lp.latest) return L('暂无活跃对话', 'No active conversations');
  return [L('最新：', 'Latest: ') + lp.latest.title, formatAge(lp.latest.lastSec),
    machineName(lp.latestMachine, L)].filter(Boolean).join(' · ');
}

function finishProject(lp, briefsByProject) {
  const { instances, chats, decisions, machines, primaryLocalProject } = lp;
  lp.name = lp.seriesKey ? chats[0].title : (primaryLocalProject || instances[0]).name;
  lp.readOnly = lp.isOffline || !primaryLocalProject;
  lp.isLinked = !!lp.groupId;
  lp.waitingCount = decisions.filter(item => item.kind !== 'landable').length;
  lp.landableCount = decisions.length - lp.waitingCount;
  lp.runningCount = lp.isOffline ? 0 : chats.filter(c => !c.offlineCache && c.running).length;
  lp.stage = lp.landableCount ? '可合并' : lp.waitingCount ? '待拍板' : lp.runningCount ? '推进中' : '';
  const item = decisions[0];
  lp.primaryAction = item ? { type: item.kind === 'landable' ? 'inspect-land' : 'jump', item } : null;
  const result = !lp.seriesKey && (lookup(briefsByProject, lp.logicalId) ||
    lookup(briefsByProject, (primaryLocalProject || instances[0]).instanceKey) ||
    (primaryLocalProject && lookup(briefsByProject, primaryLocalProject.id)));
  const brief = result?.brief || result?.cached?.brief || result;
  lp.brief = brief?.summary?.trim() ? brief : null;
  lp.briefStale = !!(lp.brief && (result.stale || brief.stale));
  lp.oneLineMeta = machines.map(m => machineName(m, chinese)).join(' · ');
  lp.oneLineStatus = statusLine(lp, chinese, shortAge);
}

function matchesQuery(lp, needle) {
  return !needle || [lp.name, lp.oneLineMeta, lp.oneLineStatus,
    ...lp.instances.map(p => p.name), ...lp.chats.map(c => c.title)]
    .some(value => value?.toLowerCase().includes(needle));
}

export function buildLogicalProjects({
  snapshot = {}, inbox, projectHubPrefs = DEFAULT_PROJECT_HUB, workspaceStatusMap, briefsByProject, query = '',
}) {
  const prefs = projectHubPrefs.groups && projectHubPrefs.categories
    ? projectHubPrefs : { ...DEFAULT_PROJECT_HUB, ...projectHubPrefs };
  const groups = new Map(), hosts = new Map((snapshot.machines || []).map(m => [m.id, m]));
  for (const group of prefs.groups) for (const key of group.members) groups.set(key, group.id);
  const categories = new Map(prefs.categories.map(c => [c.scope + ':' + c.key, c.value]));
  const rows = new Map(), byChat = new Map(), byInstance = new Map();
  const offlineMachines = [...hosts.values()].filter(m => m.availability === 'offline');
  const recentOutputs = [];

  for (const project of snapshot.projects || []) {
    const key = project.instanceKey, groupId = groups.get(key) || '', logicalId = groupId || key;
    const machineKey = parseInstanceKey(key)?.machineKey;
    const machine = hosts.get(machineKey) || {
      id: machineKey, isLocal: local(project), hostId: project.remoteHostId || machineKey?.slice(3),
    };
    const isOffline = machine.availability === 'offline' ||
      (!!project.chats.length && project.chats.every(c => c.offlineCache));
    const instanceCategory = categories.get('instance:' + key);
    const defaultRoutine = (instanceCategory || categories.get('group:' + groupId)) === 'routine';
    const categoryScope = instanceCategory || !groupId ? 'instance' : 'group';
    const categoryKey = categoryScope === 'group' ? groupId : key;

    function row(isRoutine, seriesKey = '') {
      const bucket = isOffline ? 'offline' : isRoutine ? 'routine' : 'core';
      const id = JSON.stringify([bucket, logicalId, seriesKey || (isRoutine ? categoryKey : '')]);
      if (!rows.has(id)) {
        rows.set(id, {
          logicalId, groupId, seriesKey, isOffline, isRoutine, lastSec: 0,
          categoryScope: seriesKey ? 'series' : categoryScope, categoryKey: seriesKey || categoryKey,
          instances: [], machines: [], chats: [], decisions: [], primaryLocalProject: null,
        });
      }
      const lp = rows.get(id);
      if (!lp.instances.includes(project)) {
        lp.instances.push(project);
        if (!lp.machines.some(m => m.id === machine.id)) lp.machines.push(machine);
        if (!isOffline && local(project)) lp.primaryLocalProject ??= project;
        if (!byInstance.has(key) || !seriesKey) byInstance.set(key, lp);
      }
      return lp;
    }

    if (!project.chats.length) {
      const lp = row(defaultRoutine);
      lp.lastSec = Math.max(lp.lastSec, project.lastSec || 0);
    }
    for (const chat of project.chats) {
      const category = classifyHubConversation(chat, { snapshot, projectHubPrefs: prefs });
      // Inference is a prompt only. A series override can move independently
      // from its containing project, including back to core after triage.
      const routine = category.origin === 'user' ? category.visibility === 'routine' : defaultRoutine;
      const series = routine && category.reasonCodes.includes('category_series') ? projectHubSeriesKey(chat) : '';
      const lp = row(routine, series);
      lp.chats.push(chat);
      byChat.set(chat.cid || chat.id, lp);
      lp.lastSec = Math.max(lp.lastSec, chat.lastSec || 0);
      if (chat.title && (!lp.latest || chat.lastSec > lp.latest.lastSec)) {
        lp.latest = chat;
        lp.latestMachine = machine;
      }
    }
    if (local(project) && project.dirPath) {
      const status = lookup(workspaceStatusMap, project.dirPath);
      const commit = status?.recentCommits?.[0];
      if (commit?.subject && status.ok !== false) {
        recentOutputs.push({ title: commit.subject, ts: commit.ts, project: byInstance.get(key) });
      }
    }
  }

  const decisions = buildHubDecisions({ snapshot, inbox, projectHubPrefs: prefs }, Infinity);
  for (const item of decisions.items) {
    const lp = byChat.get(item.cid) || byChat.get(item.rootCid) || byInstance.get(item.projectInstanceKey);
    if (lp && !lp.isOffline) lp.decisions.push(item);
  }

  const coreProjects = [], routineProjects = [], offlineProjects = [];
  const needle = query.trim().toLowerCase();
  for (const lp of rows.values()) {
    finishProject(lp, briefsByProject);
    if (!matchesQuery(lp, needle)) continue;
    if (lp.isOffline) offlineProjects.push(lp);
    else if (lp.isRoutine) routineProjects.push(lp);
    else coreProjects.push(lp);
  }
  coreProjects.sort((a, b) => priority(b) - priority(a) || b.lastSec - a.lastSec);
  return {
    coreProjects, routineProjects, offlineProjects, offlineMachines, recentOutputs,
    suspectedRoutineSeries: detectRecurringRoutineSeries(snapshot, prefs),
  };
}

function button(label, onClick, attrs = {}) {
  return h('button', { type: 'button', ...attrs, onClick(event) {
    event.stopPropagation();
    onClick?.(event);
  } }, label);
}

function projectMenu(lp, L, actions) {
  const project = lp.primaryLocalProject;
  function close() {
    menu.hidden = true;
    setAttr(trigger, 'aria-expanded', false);
  }
  function option(key, label, run) {
    return button(label, () => {
      close();
      run();
    }, { 'data-action': key });
  }
  const trigger = button('⋯', () => {
    menu.hidden = !menu.hidden;
    setAttr(trigger, 'aria-expanded', !menu.hidden);
    if (!menu.hidden) menu.firstElementChild.focus();
  }, {
    className: 'ag-hub-menu-toggle', 'aria-label': L('项目操作', 'Project actions'), 'aria-expanded': false,
    style: { float: 'right' },
  });
  const menu = h('div', {
    className: 'ag-hub-menu', hidden: true, style: {
      position: 'absolute', right: '0', top: '2em', zIndex: 2, padding: '.5rem',
      background: 'var(--vscode-menu-background, Canvas)', borderRadius: '.5rem',
    },
    onFocusout(event) {
      if (!menu.contains(event.relatedTarget) && event.relatedTarget !== trigger) close();
    },
    onKeydown(event) {
      if (event.key === 'Escape') { close(); trigger.focus(); }
    },
  },
  lp.isLinked
    ? option('unlink', L('取消关联', 'Unlink'), () => actions.onUnlinkGroup?.(lp.groupId))
    : option('link', L('关联项目', 'Link project'), () => actions.onLinkProject?.(lp)),
  option('routine', L('移入例行', 'Move to routine'), () => actions.onToggleProjectCategory?.(lp, 'routine')),
  project && option('new-chat', L('新建对话', 'New chat'), () => actions.onStartNewChat?.(project)),
  project && project.id !== 'default-cli-project' &&
    option('project', L('本机项目操作', 'Local project actions'), () => actions.onOpenProjectMenu?.(project, trigger)));
  return { menu, trigger };
}

function actionLabel(item, L) {
  if (item.kind === 'landable') return L('查看合并', 'Inspect merge');
  if (!item.readOnly) {
    if (item.kind === 'question') return L('去回答', 'Answer');
    if (item.kind === 'approval' || item.kind === 'lock') return L('去批准', 'Review approval');
  }
  return L('跳进对话', 'Open chat');
}

function projectCard(lp, L, formatAge, actions) {
  const { menu, trigger } = projectMenu(lp, L, actions);
  const count = lp.waitingCount + lp.landableCount;
  const stage = { 可合并: 'Ready to merge', 待拍板: 'Needs input', 推进中: 'In progress' }[lp.stage];
  const status = statusLine(lp, L, formatAge);
  const labels = lp.machines.map(m => '● ' + machineName(m, L) + (m.isLocal ? '' : ' 🔒'));
  const chip = {
    float: 'right', marginInlineStart: '.4em', padding: '0 .45em', borderRadius: '1em',
    background: 'rgba(127,127,127,.1)', fontSize: '.85em',
  };
  const open = () => actions.openRoom?.(lp);
  const card = h('article', {
    className: 'ag-hub-card', 'data-logical-id': lp.logicalId, tabindex: 0, 'aria-label': lp.name,
    style: {
      height: '9rem', boxSizing: 'border-box', minWidth: 0, cursor: 'pointer',
      padding: '.75rem', borderRadius: '.75rem', border: '1px solid rgba(127,127,127,.2)',
      display: 'grid', gridTemplateRows: 'repeat(3, 1fr) 1.8rem', alignItems: 'center',
      gridTemplateColumns: 'minmax(0, 1fr)',
    },
    onClick: open,
    onKeydown(event) {
      if (event.target === event.currentTarget && ['Enter', ' '].includes(event.key)) {
        event.preventDefault();
        open();
      }
    },
  },
  h('div', { className: 'ag-hub-card-head', 'data-row': '1', title: lp.name, style: truncate },
    trigger,
    count > 0 && h('span', { className: 'ag-hub-needs', style: { ...chip, color: '#d99018' } },
      L('需要你 ', 'Needs you ') + count),
    stage && h('span', { className: 'ag-hub-stage', style: chip }, L(lp.stage, stage)),
    lp.name),
  h('div', {
    className: 'ag-hub-card-status', 'data-row': '2', title: status, 'data-stale': String(lp.briefStale),
    style: { ...truncate, opacity: lp.briefStale ? 0.7 : 1 },
  }, lp.briefStale && L('已过期 · ', 'Stale · '), status),
  h('div', {
    className: 'ag-hub-machines', 'data-row': '3', title: labels.join(' · '),
    style: { ...truncate, ...chip, marginInlineStart: 0, boxSizing: 'border-box', width: 'fit-content', maxWidth: '100%' },
  }, labels.slice(0, 3).join('　'), labels.length > 3 && '　+' + (labels.length - 3)),
  lp.primaryAction && button(actionLabel(lp.primaryAction.item, L),
    () => actions.onDecisionAction?.(lp.primaryAction), { className: 'ag-hub-primary' }));
  return h('div', { className: 'ag-hub-card-slot', style: { position: 'relative', minWidth: 0 } }, card, menu);
}

function routineStrip(projects, expanded, L, actions) {
  const now = Date.now();
  return h('section', { className: 'ag-hub-routine-strip' },
    button(L('例行巡检', 'Routine') + ' (' + projects.length + ')', () => actions.onToggleRoutine?.(),
      { 'aria-expanded': expanded }),
    expanded && projects.map(lp => {
      const dots = buildActivityMatrix14d(lp.chats, now).map((state, index) => {
        const day = new Date(now - (13 - index) * 86400000).toISOString().slice(0, 10);
        return h('span', { className: 'ag-hub-activity-dot', 'data-state': state, title: day + ' · ' + state },
          { unknown: '·', idle: '○', active: '●', waiting: '◆' }[state]);
      });
      return h('div', { className: 'ag-hub-routine-row' },
        button([lp.name, ' ', dots], () => actions.openRoom?.(lp)),
        button(L('移回核心', 'Move to core'), () => actions.onToggleProjectCategory?.(lp, 'core')));
    }));
}

function offlineBar(portfolio, expanded, L, actions) {
  const { offlineProjects, offlineMachines } = portfolio;
  if (!offlineProjects.length && !offlineMachines.length) return null;
  return h('section', { className: 'ag-hub-offline' },
    button(L('离线归档', 'Offline archive') + ' (' + (offlineProjects.length || offlineMachines.length) + ')',
      () => actions.onToggleOffline?.(), { 'aria-expanded': expanded }),
    expanded && offlineProjects.map(lp => button(lp.name + ' · ' + lp.oneLineMeta + ' 🔒', () => actions.openRoom?.(lp))),
    expanded && offlineMachines.filter(m => !offlineProjects.some(lp => lp.machines.includes(m))).map(m =>
      button(machineName(m, L) + ' 🔒', () => actions.onToggleOffline?.())));
}

export function renderHubPortfolio({
  portfolio, decisions, snapshot, projectHubPrefs, routineExpanded = false, offlineExpanded = false,
  bulkDismissed = false, L = chinese, formatAge = shortAge, actions = {},
}) {
  const series = portfolio.suspectedRoutineSeries;
  const n = series.reduce((sum, entry) => sum + entry.count, 0);
  const banner = !bulkDismissed && n > 0 && h('div', { className: 'ag-hub-routine-banner' },
    button(L('将 ' + n + ' 条疑似巡检归入例行', 'Mark ' + n + ' possible checks as routine'),
      () => actions.onBulkMarkRoutine?.(series), { 'data-routine': 'confirm' }),
    button(L('暂不处理', 'Not now'), () => actions.onDismissBulk?.(), { 'data-routine': 'dismiss' }));
  return h('div', { className: 'ag-hub-portfolio' }, banner,
    renderDecisionStrip({
      decisions: decisions || buildHubDecisions({ snapshot, projectHubPrefs }),
      recentOutputs: portfolio.recentOutputs, L,
      onAction(event) {
        if (event.type !== 'open-output') return actions.onDecisionAction?.(event);
        if (event.item.cid) return actions.onOpenChat?.(event.item.cid);
        actions.openRoom?.(event.item.project);
      },
      onShowAll: actions.onShowAllDecisions,
    }),
    h('div', { className: 'ag-hub-grid', style: {
      display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 18rem), 1fr))', gap: '1rem',
    } }, portfolio.coreProjects.map(lp => projectCard(lp, L, formatAge, actions))),
    routineStrip(portfolio.routineProjects, routineExpanded, L, actions),
    offlineBar(portfolio, offlineExpanded, L, actions));
}
