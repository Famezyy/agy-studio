import { isCoreProjectChat, isFreshReportChat } from '../../../studio/shared/project-hub-classifier.mjs';
import { h, setChildren } from '../../core/dom.mjs';
import { isManualChat } from './projection.mjs';

const LIMIT = 5;
const blocking = ['lock', 'approval', 'question'];
const chinese = zh => zh;

export function dismissKeyForAttentionItem(item) {
  return item.kind === 'report' ? 'report:' + item.cid + ':' + item.lastSec : '';
}

export function shortAge(sec, L = chinese) {
  if (!sec) return '';
  const minutes = Math.max(0, Math.floor((Date.now() / 1000 - sec) / 60));
  if (!minutes) return L('刚刚', 'now');
  if (minutes < 60) return minutes + L(' 分钟前', 'm ago');
  if (minutes < 1440) return Math.floor(minutes / 60) + L(' 小时前', 'h ago');
  return Math.floor(minutes / 1440) + L(' 天前', 'd ago');
}

function waitKind(step, chat) {
  if (step.questions?.length || step.interactionCase === 'askQuestion' ||
      ['ask_question', 'askQuestion'].includes(step.toolName)) return 'question';
  if (blocking.includes(step.kind)) return step.kind;
  return chat.waitingSubkind === 'lock' ? 'lock' : 'approval';
}

// The visible root owns the title and navigation even when a child is blocked.
export function buildHubDecisions({
  snapshot = {}, inbox, projectHubPrefs, dismissedKeys,
}, limit = LIMIT) {
  const groups = new Map(), pending = new Map(), reports = new Map(), waits = [];
  const now = Date.now() / 1000;
  for (const group of projectHubPrefs?.groups || []) {
    for (const key of group.members) groups.set(key, group.id);
  }
  for (const item of inbox?.items || []) {
    if (!blocking.includes(item.kind) || item.offlineCache) continue;
    const cid = item.rootCid || item.cid;
    if (!pending.has(cid)) pending.set(cid, []);
    pending.get(cid).push(item);
  }
  function collect(chat, machine, project) {
    if (!isManualChat(chat)) return;
    const cid = chat.cid || chat.id;
    const key = project?.instanceKey || '';
    const logicalProjectId = groups.get(key) || key;
    const base = {
      cid, title: chat.title, lastSec: chat.lastSec, logicalProjectId, projectInstanceKey: key,
      projectLabel: project?.name, isRemote: !machine.isLocal, machineLabel: machine.label || machine.hostId,
    };
    const steps = [...(pending.get(cid) || []), ...(chat.waitingSteps || [])];
    if (chat.waiting && !steps.length) steps.push({});
    const seen = new Set();
    for (const [index, step] of steps.entries()) {
      const kind = waitKind(step, chat);
      const sha = step.waitingStepSha || step.waitingStepHash;
      const id = step.id || [kind, cid, sha || step.stepIndex || index].join(':');
      if (seen.has(id) || (sha && seen.has(sha))) continue;
      seen.add(id);
      if (sha) seen.add(sha);
      waits.push({ ...base, kind, id, waitingStepSha: sha });
    }
    if (steps.length || !project || !chat.unread || chat.running || !isFreshReportChat(chat, now) ||
        !isCoreProjectChat(chat, snapshot, projectHubPrefs)) return;
    const item = { ...base, id: 'report:' + cid, kind: 'report' };
    if (dismissedKeys?.has(dismissKeyForAttentionItem(item))) return;
    const previous = reports.get(logicalProjectId);
    if (!previous || item.lastSec > previous.lastSec) reports.set(logicalProjectId, item);
  }
  for (const machine of snapshot.machines || []) {
    if (!machine.online) continue;
    for (const project of machine.projects || []) {
      for (const chat of project.chats) collect(chat, machine, project);
    }
    for (const chat of machine.standaloneChats || []) collect(chat, machine);
  }
  waits.sort((a, b) => blocking.indexOf(a.kind) - blocking.indexOf(b.kind) || b.lastSec - a.lastSec);
  const allItems = waits.concat([...reports.values()].sort((a, b) => b.lastSec - a.lastSec));
  return { allItems, items: allItems.slice(0, limit), totalCount: allItems.length,
    overflowCount: Math.max(0, allItems.length - limit) };
}

function decisionCard(item, L, formatAge, onAction) {
  const report = item.kind === 'report';
  return h('article', {
    className: 'ag-hub-dec-card', 'data-kind': item.kind, 'data-cid': item.cid,
    onClick: () => onAction?.({ type: 'jump', item }),
  },
  h('div', { className: 'ag-hub-dec-source' },
    h('span', { className: 'ag-hub-dec-badge' }, report ? L('有新汇报', 'New report') : L('等你拍板', 'Needs input')),
    h('span', { className: 'ag-proj-truncate' }, item.isRemote ? item.machineLabel : L('本机', 'Local'),
      ' · ', item.projectLabel || L('独立对话', 'Standalone')),
    h('time', null, formatAge(item.lastSec))),
  h('strong', { className: 'ag-hub-dec-title', title: item.title }, item.title),
  h('footer', { className: 'ag-hub-dec-actions' },
    h('button', { type: 'button' }, L('打开对话', 'Open chat')),
    report && h('button', {
      type: 'button', className: 'ag-hub-dec-dismiss',
      onClick(event) {
        event.stopPropagation();
        onAction?.({ type: 'dismiss', item, dismissKey: dismissKeyForAttentionItem(item) });
      },
    }, L('知道了', 'Got it'))));
}

export function renderDecisionStrip({
  decisions, L = chinese, onAction, formatAge = sec => shortAge(sec, L), activeCategory = 'all', onFilterChange,
}) {
  const all = (decisions.allItems || decisions.items).filter(i => blocking.includes(i.kind) || i.kind === 'report');
  if (!all.length) return null;
  const strip = h('section', { className: 'ag-hub-decisions ag-hub-dec-grid' });
  const groups = { all, approval: all.filter(i => i.kind !== 'report'), report: all.filter(i => i.kind === 'report') };
  const labels = { all: L('全部', 'All'), approval: L('等你拍板', 'Needs input'), report: L('新汇报', 'Reports') };
  const mixed = groups.approval.length && groups.report.length;
  if (!mixed || !groups[activeCategory]) activeCategory = 'all';
  let expanded = false;
  const header = mixed ? h('header', { className: 'ag-hub-dec-filters' },
    Object.entries(labels).map(([key, label]) => h('button', {
      type: 'button', 'data-category': key,
      onClick({ currentTarget }) {
        activeCategory = key;
        expanded = false;
        draw();
        currentTarget.focus({ preventScroll: true });
        onFilterChange?.(key);
      },
    }, label + ' (' + groups[key].length + ')'))) : null;
  function draw() {
    for (const pill of header?.children || []) pill.setAttribute('aria-pressed', String(pill.dataset.category === activeCategory));
    const visible = groups[activeCategory];
    setChildren(strip, header, (expanded ? visible : visible.slice(0, LIMIT)).map(item => decisionCard(item, L, formatAge, onAction)),
      visible.length > LIMIT && h('button', {
        type: 'button', className: 'ag-hub-more', 'aria-expanded': expanded,
        onClick() { expanded = !expanded; draw(); },
      }, expanded ? L('收起', 'Show less') : '+' + (visible.length - LIMIT) + L(' 更多', ' more')));
  }
  draw();
  return strip;
}
