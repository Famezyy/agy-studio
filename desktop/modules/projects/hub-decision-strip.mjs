import { h } from '../../core/dom.mjs';
import { canonicalInstanceKey } from '../../../studio/shared/project-hub-schema.mjs';
import { parseRemoteConversationRef } from '../../../remote/shared/protocol.mjs';

const LIMIT = 5;
const kinds = ['lock', 'approval', 'question', 'swarm_alert', 'review', 'landable'];
const isWait = item => ['lock', 'approval', 'question'].includes(item.kind);
const chinese = zh => zh;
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
    cid, rootCid, kind, waitingStepSha, title: node.title,
    remoteHostId: node.remoteHostId, aggregated: step === node && !waitingStepSha,
    summary: question || step.summary || step.commandLine || step.action || step.toolName || node.title,
  };
}

// The projection rolls child activity up to the root, but waitingSteps belong
// only to the node that requested input. Keep the worker as the jump target.
function indexChats(snapshot) {
  const roots = new Map(), contexts = new Map(), live = [];
  function add(chat, project) {
    const cid = chat.cid || chat.id;
    if (cid && !roots.has(cid)) roots.set(cid, { chat, project });
  }
  for (const project of snapshot.projects || []) for (const chat of project.chats || []) add(chat, project);
  for (const machine of snapshot.machines || []) for (const chat of machine.standaloneChats || []) add(chat);
  for (const chat of snapshot.triage?.waiting || []) add(chat);
  for (const [rootCid, context] of roots) {
    const { chat } = context;
    const stack = [chat], start = live.length;
    while (stack.length) {
      const node = stack.pop();
      const cid = node.cid || node.id;
      if (contexts.has(cid)) continue;
      contexts.set(cid, context);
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
  const { contexts, live } = indexChats(snapshot);
  const items = [], ids = new Set(), steps = new Set(), daemonWaits = new Map();
  const childRoots = new Set();

  function include(raw, fromLive) {
    if (!kinds.includes(raw.kind)) return;
    const remote = parseRemoteConversationRef(raw.cid);
    const host = remote?.hostId || raw.remoteHostId || contexts.get(raw.cid)?.chat.remoteHostId || '';
    const isRemote = !!(host || raw.isRemote || raw.cid?.startsWith('rc~'));
    const qualify = id => host && id && !id.startsWith('rc~') ? 'rc~' + host + '~' + id : id;
    const cid = qualify(raw.cid) || '';
    const rootCid = qualify(raw.rootCid) || cid;
    const canJoin = !isRemote || cid.startsWith('rc~');
    const sameHost = !isRemote || (host && rootCid.startsWith('rc~' + host + '~'));
    const context = canJoin && (contexts.get(cid) || (sameHost && contexts.get(rootCid)));
    const chat = canJoin && (context?.chat || snapshot.byChatId?.get(cid) || (sameHost && snapshot.byChatId?.get(rootCid)));
    const instanceKey = context?.project?.instanceKey || chat?.projectInstanceKey ||
      (!isRemote && canonicalInstanceKey('local', raw.projectId));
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
    const machine = machines.get('rc~' + host);
    items.push({
      ...raw, cid, rootCid: context?.chat?.id && context.chat.id !== cid ? context.chat.id : rootCid,
      logicalProjectId: logicalId, projectInstanceKey: instanceKey || '',
      projectLabel: project?.name || chat?.projectName || raw.projectId || '独立对话',
      machineLabel: isRemote ? machine?.label || host : '本机',
      remoteHostId: host, isRemote, readOnly: !!(isRemote || raw.readOnly || project?.readOnly || chat?.readOnly),
    });
  }
  for (const item of inbox?.items || []) include(item, false);
  live.sort((a, b) => Number(!!b.waitingStepSha) - Number(!!a.waitingStepSha));
  for (const item of live) include(item, true);
  items.sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind));
  const totalCount = items.length;
  const coverage = inbox?.ok === false ? { complete: false, offline: true } : inbox?.coverage;
  return {
    items: items.slice(0, limit), overflowCount: Math.max(0, totalCount - limit),
    totalCount, coverage, logicalProjectId, isAllClear: totalCount === 0 && coverage?.complete === true,
  };
}

function decisionCard(item, L, onAction) {
  const inspect = item.kind === 'landable';
  const label = inspect ? L('查看合并', 'Inspect merge')
    : item.readOnly || !isWait(item) ? L('跳进对话', 'Open chat')
      : item.kind === 'question' ? L('去回答', 'Answer') : L('去批准', 'Review approval');
  const summary = item.summary || item.title || item.branch || item.cid;
  return h('article', {
    className: 'ag-hub-dec-card', 'data-kind': item.kind, 'data-cid': item.cid,
    'data-read-only': String(item.readOnly),
    style: { minWidth: 0, flex: '1 1 12rem', height: '5.5rem', cursor: 'pointer' },
    onClick: () => onAction?.({ type: inspect ? 'inspect-land' : 'jump', item }),
  },
  h('div', { style: oneLine },
    item.projectLabel, ' · ', item.isRemote ? item.machineLabel + ' 🔒' : L('本机', 'Local')),
  h('div', { style: oneLine, title: summary }, summary),
  h('button', { type: 'button' }, label));
}

export function renderDecisionStrip({ decisions, recentOutputs = [], L = chinese, onAction, onShowAll }) {
  const { items, totalCount, coverage, isAllClear } = decisions;
  const attrs = {
    className: 'ag-hub-decisions', 'data-scope': decisions.logicalProjectId || 'global',
    style: { display: 'flex', alignItems: 'center', gap: '.75rem', flexWrap: 'wrap' },
  };
  if (totalCount) {
    const more = Math.max(decisions.overflowCount || 0, totalCount - LIMIT);
    return h('section', attrs, items.slice(0, LIMIT).map(item => decisionCard(item, L, onAction)),
      more > 0 && h('button', { type: 'button', className: 'ag-hub-more', onClick: onShowAll },
        '+' + more + L(' 更多', ' more')));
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
