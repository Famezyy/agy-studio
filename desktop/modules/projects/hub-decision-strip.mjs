import { isCoreProjectChat } from '../../../studio/shared/project-hub-classifier.mjs';
import { toEpochSeconds } from '../remote-tap-helpers.mjs';
import { h, setChildren } from '../../core/dom.mjs';
import { canonicalInstanceKey } from '../../../studio/shared/project-hub-schema.mjs';
import { parseRemoteConversationRef } from '../../../remote/shared/protocol.mjs';

const LIMIT = 5;
const kinds = ['lock', 'approval', 'question', 'swarm_alert', 'review', 'landable', 'report'];
const isWait = item => ['lock', 'approval', 'question'].includes(item.kind);
export const categoryOf = item => isWait(item) ? 'approval' : item.kind === 'report' ? 'report' : 'landable';
const colors = { approval: '#dc961f', landable: '#7772df', report: '#189ecc' };
const chinese = zh => zh;

export function shortAge(sec, L = chinese) {
  if (!sec) return '';
  const minutes = Math.max(0, Math.floor((Date.now() / 1000 - sec) / 60));
  if (!minutes) return L('刚刚', 'now');
  if (minutes < 60) return minutes + L(' 分钟前', 'm ago');
  if (minutes < 1440) return Math.floor(minutes / 60) + L(' 小时前', 'h ago');
  return Math.floor(minutes / 1440) + L(' 天前', 'd ago');
}

const oneLine = { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' };

function liveWait(node, step, rootCid, index) {
  const cid = node.cid || node.id;
  const question = step.questions?.[0]?.question;
  const ask = question || step.interactionCase === 'askQuestion' ||
    ['ask_question', 'askQuestion'].includes(step.toolName);
  const kind = ask ? 'question' : isWait(step) ? step.kind : 'approval';
  const waitingStepSha = step.waitingStepSha || step.waitingStepHash || node.waitingStepSha || '';
  return {
    id: (step !== node && step.id) || kind + ':' + cid + ':' + (waitingStepSha || 'step-' + (step.stepIndex ?? index)),
    cid, rootCid, kind, waitingStepSha, title: node.title, lastSec: node.lastSec,
    remoteHostId: node.remoteHostId, aggregated: step === node && !waitingStepSha,
    summary: question || step.summary || step.commandLine || step.action || step.toolName || node.title,
  };
}

// The projection rolls child activity up to the root, but waitingSteps belong
// only to the node that requested input. Keep the worker as the jump target.
function indexChats(snapshot, prefs) {
  const roots = new Map(), contexts = new Map(), live = [];
  function add(chat, project) {
    const cid = chat.cid || chat.id;
    if (cid && !roots.has(cid)) roots.set(cid, { chat, project });
  }
  for (const project of snapshot.projects || []) for (const chat of project.chats || []) add(chat, project);
  for (const machine of snapshot.machines || []) for (const chat of machine.standaloneChats || []) add(chat);
  for (const chat of snapshot.triage?.waiting || []) add(chat);
  for (const [rootCid, context] of roots) {
    const { chat, project } = context;
    if (project && chat.unread === true && !chat.waiting && !chat.waitingSteps?.length && !chat.running &&
        isCoreProjectChat(chat, snapshot, prefs)) {
      live.push({ id: 'report:' + rootCid, cid: rootCid, kind: 'report', title: chat.title });
    }
    const stack = [chat], start = live.length;
    while (stack.length) {
      const node = stack.pop();
      const cid = node.cid || node.id;
      if (contexts.has(cid)) continue;
      contexts.set(cid, node === chat ? context : { ...context, node });
      if (chat.offlineCache || node.offlineCache || node.statusKind === 'offline') continue;
      for (const child of node.children || []) stack.push(child);
      if (!node.waiting && !node.waitingSteps?.length) continue;
      if (node.waitingSteps?.length) {
        node.waitingSteps.forEach((step, index) => live.push(liveWait(node, step, rootCid, index)));
      } else if (node !== chat) {
        live.push(liveWait(node, node, rootCid, 0));
      }
    }
    if (chat.waiting && live.length === start && !chat.offlineCache && chat.statusKind !== 'offline') {
      live.push(liveWait(chat, chat, rootCid, 0));
    }
  }
  return { contexts, live };
}

// Portfolio counts need the complete set even when only five cards are visible.
export function buildHubDecisions({ snapshot = {}, inbox, projectHubPrefs, logicalProjectId = '' }, limit = LIMIT) {
  const groups = new Map();
  for (const group of projectHubPrefs?.groups || []) {
    for (const key of group.members) groups.set(key, group.id);
  }
  const projects = new Map((snapshot.projects || []).map(p => [p.instanceKey, p]));
  const machines = new Map((snapshot.machines || []).map(m => [m.id, m]));
  const { contexts, live } = indexChats(snapshot, projectHubPrefs);
  const items = [], ids = new Set(), steps = new Set(), daemonWaits = new Map();
  const childRoots = new Set();

  function include(raw, fromLive) {
    if (!kinds.includes(raw.kind) || raw.offlineCache || (raw.kind === 'report' && !fromLive)) return;
    const remote = parseRemoteConversationRef(raw.cid) || parseRemoteConversationRef(raw.rootCid);
    const host = remote?.hostId || raw.remoteHostId || contexts.get(raw.cid)?.chat.remoteHostId || '';
    const isRemote = !!(host || raw.isRemote || raw.cid?.startsWith('rc~'));
    const qualify = id => host && id && !id.startsWith('rc~') ? 'rc~' + host + '~' + id : id;
    const cid = qualify(raw.cid) || '';
    const rootCid = qualify(raw.rootCid) || cid;
    const machine = machines.get(isRemote ? 'rc~' + host : 'local');
    if (!machine?.online || snapshot.excludedChatIds?.has(cid) || snapshot.excludedChatIds?.has(rootCid)) return;
    const canJoin = !isRemote || cid.startsWith('rc~');
    const sameHost = !isRemote || (host && rootCid.startsWith('rc~' + host + '~'));
    const context = canJoin && (contexts.get(cid) || (sameHost && contexts.get(rootCid)));
    const chat = canJoin && (context?.chat || snapshot.byChatId?.get(cid) || (sameHost && snapshot.byChatId?.get(rootCid)));
    if (chat?.offlineCache || chat?.statusKind === 'offline' || context?.node?.statusKind === 'offline') return;
    const instanceKey = context?.project?.instanceKey || chat?.projectInstanceKey ||
      canonicalInstanceKey(machine.id, raw.projectId || raw.meta?.projectId);
    const project = context?.project || projects.get(instanceKey);
    const logicalId = groups.get(instanceKey) || instanceKey || '';
    if (logicalProjectId && logicalProjectId !== logicalId) return;

    const sha = raw.waitingStepSha || '';
    const stepKey = sha && JSON.stringify([cid, sha]);
    const idKey = raw.id && JSON.stringify([host, raw.id]);
    const duplicate = (idKey && ids.has(idKey)) || (stepKey && steps.has(stepKey));
    if (idKey) ids.add(idKey);
    if (stepKey) steps.add(stepKey);
    if (duplicate) {
      if (fromLive) {
        const pending = daemonWaits.get(cid);
        const match = pending?.findIndex(item => item.id === raw.id || (sha && item.waitingStepSha === sha));
        if (match >= 0) pending.splice(match, 1);
      }
      return;
    }

    if (isWait(raw)) {
      // Normalized Redux steps often have no digest. Match those one-for-one
      // against equivalent daemon waits, without collapsing distinct hashes.
      const pending = daemonWaits.get(cid) || [];
      if (!fromLive) {
        pending.push(raw);
        daemonWaits.set(cid, pending);
        if (rootCid !== cid) childRoots.add(rootCid);
      } else if (!sha) {
        if (raw.aggregated && (childRoots.has(cid) || pending.length)) return;
        const sameKind = item => (item.kind === 'question') === (raw.kind === 'question');
        let match = pending.findIndex(item => sameKind(item) && item.summary === raw.summary);
        if (match < 0) match = pending.findIndex(sameKind);
        if (match >= 0) {
          pending.splice(match, 1);
          return;
        }
      }
    }
    items.push({
      ...raw, cid, rootCid: context?.chat?.id && context.chat.id !== cid ? context.chat.id : rootCid,
      logicalProjectId: logicalId, projectInstanceKey: instanceKey || '',
      lastSec: raw.lastSec || toEpochSeconds(raw.updatedAt) || context?.node?.lastSec || chat?.lastSec || 0,
      projectLabel: project?.name || chat?.projectName || raw.project || raw.projectId || '独立对话',
      machineLabel: isRemote ? machine?.label || host : '本机',
      remoteHostId: host, isRemote, readOnly: !!(isRemote || raw.readOnly || project?.readOnly || chat?.readOnly),
    });
  }
  for (const item of inbox?.items || []) include(item, false);
  live.sort((a, b) => Number(!!b.waitingStepSha) - Number(!!a.waitingStepSha));
  for (const item of live) include(item, true);
  items.sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind) ||
    (a.kind === 'report' ? b.lastSec - a.lastSec : 0));
  const totalCount = items.length;
  const coverage = inbox?.ok === false ? { complete: false, offline: true } : inbox?.coverage;
  return {
    allItems: items, items: totalCount > limit ? items.slice(0, limit) : items, overflowCount: Math.max(0, totalCount - limit),
    totalCount, coverage, logicalProjectId, isAllClear: totalCount === 0 && coverage?.complete === true,
  };
}

export function actionLabel(item, L) {
  if (item.kind === 'report') return L('查看汇报', 'View report');
  if (item.kind === 'landable') return L('查看合并', 'Inspect merge');
  if (item.readOnly || !isWait(item)) return L('跳进对话', 'Open chat');
  return item.kind === 'question' ? L('去回答', 'Answer') : L('去批准', 'Review approval');
}

function decisionCard(item, L, formatAge, activate) {
  const summary = item.summary || item.title || item.branch || item.cid;
  return h('article', {
    className: 'ag-hub-dec-card', 'data-kind': item.kind, 'data-cid': item.cid,
    'data-read-only': String(item.readOnly),
    style: {
      minWidth: 0, flex: '1 1 12rem', height: '6.25rem', cursor: 'pointer',
      borderInlineStartColor: colors[categoryOf(item)],
    },
    onClick: () => activate(item),
  },
  h('div', { style: { display: 'flex', gap: '.5rem', justifyContent: 'space-between', minWidth: 0 } },
    h('span', { style: oneLine }, item.isRemote ? item.machineLabel : L('本机', 'Local'), ' · ', item.projectLabel),
    h('time', { style: { flexShrink: 0 } }, formatAge(item.lastSec))),
  h('div', {
    title: summary, style: {
      display: '-webkit-box', webkitLineClamp: '2', webkitBoxOrient: 'vertical',
      overflow: 'hidden', overflowWrap: 'anywhere', whiteSpace: 'normal',
    },
  }, summary),
  h('button', { type: 'button' }, actionLabel(item, L)));
}

export function renderDecisionStrip({
  decisions, recentOutputs = [], L = chinese, onAction, onShowAll, formatAge = sec => shortAge(sec, L),
  activeCategory = 'all', onFilterChange, expandInline = false,
}) {
  const { items, allItems = items, totalCount, coverage, isAllClear } = decisions;
  const attrs = {
    className: 'ag-hub-decisions ' + (totalCount ? 'ag-hub-dec-grid' : 'ag-hub-dec-clear'),
    'data-scope': decisions.logicalProjectId || 'global',
    style: { display: 'flex', alignItems: 'center', gap: '.75rem', flexWrap: 'wrap' },
  };
  if (totalCount) {
    const strip = h('section', attrs);
    const labels = {
      all: L('全部', 'All'), approval: L('待批准', 'Approvals'),
      report: L('新汇报', 'Reports'), landable: L('待合并', 'Merges'),
    };
    const groups = { all: allItems, approval: [], report: [], landable: [] };
    for (const item of allItems) groups[categoryOf(item)].push(item);
    if (!groups[activeCategory]?.length) activeCategory = 'all';
    const activate = item => onAction?.({ type: item.kind === 'landable' ? 'inspect-land' : 'jump', item });
    const header = h('header', {
      className: 'ag-hub-dec-filters', style: { display: 'flex', flex: '1 0 100%', gap: '.25rem', flexWrap: 'wrap' },
    });
    for (const [key, label] of Object.entries(labels)) {
      const count = key === 'all' ? totalCount : groups[key].length;
      if (!count) continue;
      header.append(h('button', {
        type: 'button', 'data-category': key, style: { borderRadius: '1rem', padding: '3px 9px' },
        onClick({ currentTarget }) {
          activeCategory = key;
          draw();
          currentTarget.focus({ preventScroll: true });
          onFilterChange?.(key);
        },
      }, label + ' (' + count + ')'));
    }
    function draw() {
      for (const pill of header.children) pill.setAttribute('aria-pressed', String(pill.dataset.category === activeCategory));
      const visible = groups[activeCategory];
      const extra = visible.slice(LIMIT);
      const more = (activeCategory === 'all' ? totalCount : visible.length) - LIMIT;
      const moreLabel = '+' + more + L(' 更多', ' more');
      setChildren(strip, header, visible.slice(0, LIMIT).map(item => decisionCard(item, L, formatAge, activate)),
        more > 0 && h('button', {
          type: 'button', className: 'ag-hub-more', 'aria-expanded': false,
          onClick({ currentTarget: button }) {
            if (!expandInline || !extra.length) return onShowAll?.();
            const overflow = strip.querySelector('.ag-hub-overflow');
            button.setAttribute('aria-expanded', String(!overflow));
            button.textContent = overflow ? moreLabel : L('收起', 'Show less');
            if (overflow) return overflow.remove();
            strip.append(h('div', { className: 'ag-hub-overflow' }, extra.map(item =>
              h('button', { type: 'button', onClick: () => activate(item) },
                [item.isRemote ? item.machineLabel : L('本机', 'Local'), item.projectLabel,
                  item.summary || item.title || item.cid].join(' · ')))));
          },
        }, moreLabel));
    }
    draw();
    return strip;
  }
  const clear = isAllClear && coverage?.complete === true;
  const status = clear ? L('全部清空', 'All clear') : coverage?.offline
    ? L('离线受限', 'Limited offline') : L('部分状态同步中', 'Some statuses are syncing');
  const latest = clear && recentOutputs.filter(o => o.substantive !== false && (o.summary || o.title || o.label))
    .sort((a, b) => (b.ts || b.lastSec * 1000 || 0) - (a.ts || a.lastSec * 1000 || 0))[0];
  return h('section', attrs,
    h('button', { type: 'button', className: 'ag-hub-dec-status', onClick: onShowAll }, status),
    latest && h('button', {
      type: 'button', className: 'ag-hub-latest ag-proj-truncate',
      onClick: () => onAction?.({ type: 'open-output', item: latest }),
    }, latest.summary || latest.title || latest.label));
}
