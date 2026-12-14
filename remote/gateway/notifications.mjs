// Only project identifiers and action types. Commands, prompts and answers stay in the source frame.
const rows = value => Array.isArray(value) ? value : [];
export function buildNotificationProjection(snapshot = {}) {
  const actions = new Map();
  function add(engine, cid, id, kind, timestamp) {
    const updatedAt = Number(timestamp) || Date.parse(timestamp) || 0, key = JSON.stringify([engine, cid, id]);
    const previous = actions.get(key);
    if (!previous || updatedAt > previous.updatedAt) actions.set(key, { engine, cid, id, kind, updatedAt });
  }
  function conversation(c) {
    const cid = c?.id || c?.cascadeId || '';
    for (const step of rows(c?.waitingSteps)) {
      if (!step) continue;
      const question = step.interactionCase === 'askQuestion' || step.questions?.length;
      add('agy', cid, step.waitingStepHash || String(step.stepIndex ?? actions.size),
        question ? 'question' : 'approval', step.updatedAt || c.lastModifiedTime);
    }
  }
  for (const c of [snapshot, ...rows(snapshot.conversations || snapshot.changed)]) {
    conversation(c);
    for (const child of rows(c?.waitingSubagents)) conversation(child);
  }
  for (const item of [...rows(snapshot.items), ...rows(snapshot.codexInbox || snapshot.inboxItems)]) {
    if (!item || (item.state && item.state !== 'pending')) continue;
    const engine = item.threadId || item.provider === 'codex' ? 'codex' : 'agy';
    add(engine, item.threadId || item.cid || '', item.meta?.waitingStepHash || item.requestId || item.id || '',
      item.kind || 'inbox', item.updatedAtMs || item.updatedAt || item.createdAtMs);
  }
  const latest = [...actions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  const approvals = latest.filter(item => ['approval', 'lock'].includes(item.kind)).length;
  const waiting = approvals + latest.filter(item => item.kind === 'question').length;
  return { waiting, approvals, inbox: latest.length, latest: latest.slice(0, 5) };
}

const projections = new Set(['convo.snapshot', 'convo.list', 'studio.inbox', 'codex.thread.snapshot', 'codex.inbox.list']);
export function withNotifications(method, result) {
  if (!projections.has(method) || !result || typeof result !== 'object' || Array.isArray(result)) return result;
  return { ...result, notificationSummary: buildNotificationProjection(result) };
}
