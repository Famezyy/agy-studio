import { isRemoteConversationRef } from '../shared/protocol.mjs';
import { isInternalCodexThread } from './codex-thread-visibility.mjs';

// Only project identifiers and action types. Commands, prompts and answers stay in the source frame.
const remoteRow = row => isRemoteConversationRef(row?.cid || row?.id || row?.cascadeId) ||
  isRemoteConversationRef(row?.parentConversationId) || isRemoteConversationRef(row?.remoteRef);
const rows = value => Array.isArray(value) ? value : [];
function legacyFields(snapshot = {}) {
  const actions = new Map();
  function add(engine, cid, id, kind, timestamp) {
    const updatedAt = Number(timestamp) || Date.parse(timestamp) || 0, key = JSON.stringify([engine, cid, id]);
    const previous = actions.get(key);
    if (!previous || updatedAt > previous.updatedAt) actions.set(key, { engine, cid, id, kind, updatedAt });
  }
  function conversation(c) {
    if (remoteRow(c)) return;
    const cid = c?.id || c?.cascadeId || '';
    for (const step of rows(c?.waitingSteps)) {
      if (!step) continue;
      const question = step.interactionCase === 'askQuestion' || step.questions?.length;
      add('agy', cid, step.waitingStepHash || String(step.stepIndex ?? actions.size),
        question ? 'question' : 'approval', step.updatedAt || c.lastModifiedTime);
    }
  }
  for (const c of [snapshot, ...rows(snapshot.conversations || snapshot.changed)]) {
    if (remoteRow(c)) continue;
    conversation(c);
    for (const child of rows(c?.waitingSubagents)) conversation(child);
  }
  for (const item of [...rows(snapshot.items), ...rows(snapshot.codexInbox || snapshot.inboxItems)]) {
    if (!item || remoteRow(item) || (item.state && item.state !== 'pending')) continue;
    const engine = item.threadId || item.provider === 'codex' ? 'codex' : 'agy';
    add(engine, item.threadId || item.cid || '', item.meta?.waitingStepHash || item.requestId || item.id || '',
      item.kind || 'inbox', item.updatedAtMs || item.updatedAt || item.createdAtMs);
  }
  const latest = [...actions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  const approvals = latest.filter(item => ['approval', 'lock'].includes(item.kind)).length;
  const waiting = approvals + latest.filter(item => item.kind === 'question').length;
  return { waiting, approvals, inbox: latest.length, latest: latest.slice(0, 5) };
}

const timestamp = value => Number(value) || Date.parse(value) || 0;
const target = (engine, cid) => engine === 'codex' ? 'codex:' + cid : cid;
const inboxId = item => String(item.requestId ?? item.id ?? '').replace(/^codex:/, '');
const label = value => typeof value === 'string' ? [...value.trim()].slice(0, 32).join('') : '';
function sessionLabel(row) {
  // Codex's normalized title can be the first line of the user's message.
  if (row.name) return label(row.name);
  if (row.preview || row.title === row.summary || row.title === row.prompt) return '';
  return label(row.title);
}
const busy = /^(running|active|in_?progress|waiting(onapproval|onuserinput)?)$/i;
const terminal = /^(completed|failed|error|interrupted|cancelled|canceled)$/i;

// Keep only routing, display and status metadata. Never fall back to a preview,
// inbox title/summary, tool arguments, question text or a turn's items.
function action(engine, cid, id, kind, time) {
  const detail = kind === 'question' || kind === 'plan' ? '等待回答问题' : '等待桌面端审批';
  return { engine, cid, id, kind, detail, updatedAt: timestamp(time), isSubagent: false };
}
function steps(c, parentId = '') {
  if (remoteRow(c)) return [];
  const cid = c.id || c.cascadeId || parentId;
  return rows(c.waitingSteps).flatMap((w, i) => {
    if (!w) return [];
    const kind = w.interactionCase === 'askQuestion' || w.questions?.length ? 'question' : 'approval';
    return { ...action('agy', cid, w.waitingStepHash || String(w.stepIndex ?? i), kind,
      w.updatedAt || c.lastModifiedTime), parent: parentId || c.parentConversationId };
  });
}

function counts(records) {
  let runningCount = 0, unreadCount = 0, waitingCount = 0;
  for (const r of records) {
    if (r.running) runningCount++;
    if (r.unread) unreadCount++;
    waitingCount += r.wait;
  }
  return { runningCount, unreadCount, waitingCount };
}

// One view per socket. The original four fields describe the frame, while the
// additive fields describe the complete state after applying that frame.
export function createNotificationProjection(isInternal = () => false, state = {}) {
  const { sessions = new Map(), inbox = new Map(), projects = new Map(), hidden = new Set() } = state;
  const internal = id => hidden.has(id) || isInternal(id);
  function projectNames(engine, list) {
    for (const p of rows(list)) if (p?.id) projects.set(target(engine, p.id), label(p.name));
  }
  function remove(engine, cid) {
    sessions.delete(target(engine, cid));
    for (const [key, item] of inbox) if (item.engine === engine && item.cid === cid) inbox.delete(key);
  }
  function update(engine, row) {
    const cid = String(row?.id || row?.cascadeId || '');
    if (!cid || remoteRow(row)) return;
    const codex = engine === 'codex', key = target(engine, cid);
    if (codex && (row.isSubagent || isInternalCodexThread(row))) hidden.add(cid);
    if (!codex && row.isSubagent && !row.parentConversationId) return remove(engine, cid);
    if (row.archived || (codex && internal(cid))) return remove(engine, cid);
    const old = sessions.get(key);
    const status = String(row.status?.type ?? row.status ?? old?.status ?? 'IDLE').trim();
    const hasActivity = row.status != null || row.turnActive != null || row.isRunning != null;
    const activeStatus = codex ? busy.test(status) : /RUN|BUSY|PEND/i.test(status);
    const active = hasActivity ? Boolean(row.turnActive || row.isRunning || (row.status != null && activeStatus)) : old?.active || false;
    const modified = timestamp(row.lastModifiedTime || row.recencyAtMs || row.updatedAtMs || row.updatedAt);
    const children = row.waitingSubagents || (row.waitingSteps ? [] : null);
    const runningChildren = row.runningSubagents || (row.waitingSteps ? [] : null);
    const rec = {
      engine, cid, key, status, active, modified: modified || old?.modified || 0,
      title: sessionLabel(row) || old?.title || cid.slice(0, 8),
      projectId: row.projectId ?? old?.projectId, projectName: label(row.projectName) || old?.projectName,
      parent: row.parentConversationId ?? old?.parent ?? '',
      background: row.backgroundRunning ?? old?.background ?? false,
      childActive: runningChildren ? rows(runningChildren).some(c => !remoteRow(c) && /RUN|BUSY|PEND/i.test(c?.status)) : old?.childActive,
      stepCount: row.stepCount ?? old?.stepCount ?? 0,
      unread: row.readStateCleared ? false : row.unread ?? old?.unread ?? false,
      waiting: row.waitingCount ?? row.pendingCount ?? (row.waitingSteps ? 0 : old?.waiting ?? 0),
      own: codex ? [] : row.waitingSteps ? steps(row) : old?.own || [],
      children: children ? rows(children).flatMap(c => c ? steps(c, cid) : []) : old?.children || [],
      silent: Boolean(row.silentHeartbeat || row.queueContinuing || row.readStateCleared),
      done: Boolean(row.justCompleted),
    };
    sessions.set(key, rec);
  }
  function updateInbox(data, engine) {
    if (Array.isArray(data.items) && !data.upsert) {
      for (const [key, item] of inbox) if (!engine || item.engine === engine) inbox.delete(key);
    }
    for (const id of [...rows(data.removeIds || data.removed), data.resolvedId]) {
      if (id != null) inbox.delete('codex:' + inboxId({ id }));
    }
    for (const item of rows(data.upsert || data.items || [data.item])) {
      if (!item || remoteRow(item)) continue;
      const provider = engine || (item.threadId || item.provider === 'codex' ? 'codex' : 'agy');
      const cx = provider === 'codex', cid = String(item.threadId || item.cid || '');
      const id = cx ? inboxId(item) : item.meta?.waitingStepHash || item.id;
      if (!id) continue;
      const key = cx ? 'codex:' + id : JSON.stringify([cid, id]);
      if ((item.state && item.state !== 'pending') || (cx && (internal(cid) || item.isSubagent))) {
        inbox.delete(key);
        continue;
      }
      const kind = /question|userinput|optionpicker|plan/i.test(item.method) ? 'question' : item.kind || 'inbox';
      inbox.set(key, action(provider, cid, id, kind, item.updatedAtMs || item.updatedAt || item.createdAtMs));
    }
  }
  function describe(item, rec) {
    const projectName = rec?.projectName || projects.get(target(item.engine, rec?.projectId));
    return { ...item, title: rec?.title || item.cid.slice(0, 8) || 'Codex', ...(projectName && { projectName }) };
  }
  function render(frame, previous, turnId = '') {
    const actions = new Map(), parents = new Set(), completedItems = [], cancelIds = [];
    function collect(a) {
      const key = JSON.stringify([a.engine, a.cid, a.id]);
      if (!actions.has(key) || actions.get(key).updatedAt < a.updatedAt) actions.set(key, a);
    }
    const records = new Map();
    for (const r of sessions.values()) {
      if (r.engine === 'codex' && internal(r.cid)) {
        remove(r.engine, r.cid);
        continue;
      }
      if (r.parent && (r.active || r.background)) parents.add(r.parent);
      if (!r.parent) records.set(r.key, r);
      for (const a of r.own) collect(a);
      // A live child row supersedes the copy embedded in its parent.
      for (const a of r.children) if (!sessions.get(a.cid)?.parent) collect(a);
    }
    for (const a of inbox.values()) {
      if (a.engine === 'codex' && internal(a.cid)) continue;
      collect(a);
    }
    const pendingItems = [], waits = new Map();
    for (const a of actions.values()) {
      const key = target(a.engine, a.cid);
      const parent = a.parent || sessions.get(key)?.parent;
      const owner = parent || key;
      if (!records.has(owner)) records.set(owner, { key: owner, engine: a.engine, cid: parent || a.cid, modified: a.updatedAt });
      const rec = records.get(owner);
      waits.set(owner, (waits.get(owner) || 0) + 1);
      // A parent's waitingSubagents and the child row describe the same request.
      const { parent: ignored, ...item } = a;
      pendingItems.push(describe(parent ? { ...item, cid: parent, id: a.cid + ':' + a.id } : item, rec));
    }
    pendingItems.sort((a, b) => b.updatedAt - a.updatedAt);
    for (const r of records.values()) {
      const prev = previous?.get(r.key);
      r.running = Boolean(r.active || r.background || r.childActive || parents.has(r.key));
      r.wait = Math.max(Number(r.waiting) || 0, waits.get(r.key) || 0);
      if (r.running || r.wait || r.silent) {
        r.unread = false;
        if (prev && (r.silent || (r.running && !prev.running) || (r.wait && !prev.wait && !waits.has(r.key)))) cancelIds.push(r.key);
      } else if ((r.done && previous) || prev?.running) {
        r.unread = true;
        const kind = /error|fail/i.test(r.status) ? 'error' : /cancel|interrupt/i.test(r.status) ? 'cancelled' : 'completed';
        const detail = kind === 'error' ? '执行遇到错误，点击查看详情' : kind === 'cancelled' ? '任务已停止' : '本轮处理已完成';
        completedItems.push(describe({ engine: r.engine, cid: r.cid, id: turnId || r.key, kind,
          detail, updatedAt: r.modified, isSubagent: false }, r));
      } else if (r.engine === 'agy' && prev && r.stepCount > prev.stepCount) r.unread = true;
      r.done = r.silent = false;
    }
    for (const key of previous?.keys() || []) if (!sessions.has(key)) cancelIds.push(key);
    const all = [...records.values()].sort((a, b) => Number(b.wait > 0) - Number(a.wait > 0) || b.modified - a.modified);
    const totals = counts(all), firstRunningId = all.find(r => r.running)?.key || '';
    const unreadIds = all.filter(r => r.unread).map(r => r.key);
    const firstPendingId = all.find(r => r.wait)?.key || '';
    return {
      ...legacyFields(frame), ...totals, firstRunningId, firstPendingId, firstUnreadId: unreadIds[0] || '',
      firstDefaultId: unreadIds[0] || firstRunningId || all[0]?.key || '', unreadIds, pendingItems, completedItems, cancelIds,
      keepAliveText: `进行中 ${totals.runningCount} · 未读 ${totals.unreadCount}`,
      codex: counts(all.filter(r => r.engine === 'codex')),
    };
  }
  function seed(snapshot, original = snapshot) {
    projectNames(snapshot.threads ? 'codex' : 'agy', snapshot.projects);
    projectNames('codex', snapshot.codexProjects);
    for (const c of rows(snapshot.conversations || snapshot.changed)) update('agy', c);
    if (snapshot.cascadeId || snapshot.waitingSteps) update('agy', snapshot);
    for (const t of rows(snapshot.codexThreads || snapshot.threads || [snapshot.thread])) update('codex', t);
    updateInbox({ items: snapshot.items }, snapshot.provider === 'codex' ? 'codex' : undefined);
    updateInbox({ upsert: snapshot.codexInbox || snapshot.inboxItems }, 'codex');
    return render(original);
  }
  function apply({ kind, data, ts }) {
    if (!data) return;
    if (kind === 'codex_projects') return projectNames('codex', data.projects || data);
    if (!['summaries', 'codex_summaries', 'codex_turn', 'codex_inbox'].includes(kind)) return;
    const previous = new Map();
    for (const [key, { running, wait, stepCount }] of sessions) previous.set(key, { running, wait, stepCount });
    if (kind === 'codex_turn') {
      const status = data.turn?.status || data.status || data.phase;
      if (busy.test(status) || status === 'started' || terminal.test(status)) {
        const done = terminal.test(status);
        update('codex', { id: data.threadId, status: done ? status : 'RUNNING', updatedAtMs: ts,
          isSubagent: data.isSubagent || isInternalCodexThread(data.thread || data),
          justCompleted: done, queueContinuing: data.queueContinuing, silentHeartbeat: data.silentHeartbeat });
      }
    } else if (kind === 'codex_inbox') {
      // A full inbox supersedes the numeric hint from the initial thread list.
      if (Array.isArray(data.items)) {
        for (const r of sessions.values()) if (r.engine === 'codex') r.waiting = 0;
      }
      updateInbox(data, 'codex');
    } else {
      const engine = kind === 'summaries' ? 'agy' : 'codex';
      projectNames(engine, data.projects);
      for (const row of rows(data.changed || data.threads)) update(engine, row);
      for (const [id, row] of Object.entries(data.summaries || {})) update(engine, { id, ...row });
      const removed = new Set(rows(data.removed));
      for (const id of removed) remove(engine, id);
      if (removed.size && engine === 'agy') {
        for (const r of sessions.values()) r.children = r.children.filter(a => !removed.has(a.cid));
      }
    }
    return render(data, previous, data.turn?.id);
  }
  function fork() {
    return createNotificationProjection(isInternal, structuredClone({ sessions, inbox, projects, hidden }));
  }
  return { seed, apply, fork };
}

export function buildNotificationProjection(snapshot = {}, isInternal) {
  return createNotificationProjection(isInternal).seed(snapshot);
}

const projections = new Set([
  'convo.snapshot', 'convo.list', 'studio.inbox', 'codex.threads.list', 'codex.thread.snapshot', 'codex.inbox.list',
]);
export function withNotifications(method, result, isInternal) {
  if (!projections.has(method) || !result || typeof result !== 'object' || Array.isArray(result)) return result;
  return { ...result, notificationSummary: buildNotificationProjection(result, isInternal) };
}
