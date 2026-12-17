/**
 * Automation Broker — Task Grants, Lifecycle State Machine, TTLs,
 * Exclusive Tab Writer Leases, and Narrowing Child Grants.
 * L2 Daemon module: pure Node built-ins + L1 protocol constants only.
 */
import crypto from 'node:crypto';
import {
  TASK_ABS_TTL_MS,
  TASK_IDLE_TTL_MS,
  TASK_STATES,
  isSafeAutomationId,
} from '../../../shared/automation-protocol.mjs';

const VALID_TIERS = new Set(['browser', 'computer']);
const TERMINAL_STATES = new Set([TASK_STATES.COMPLETED, TASK_STATES.REVOKED]);

const ALLOWED_TRANSITIONS = Object.freeze({
  [TASK_STATES.IDLE]: new Set([TASK_STATES.ACTIVE, TASK_STATES.COMPLETED, TASK_STATES.REVOKED]),
  [TASK_STATES.ACTIVE]: new Set([
    TASK_STATES.IDLE,
    TASK_STATES.AWAITING_APPROVAL,
    TASK_STATES.PAUSED_TAKEOVER,
    TASK_STATES.COMPLETED,
    TASK_STATES.REVOKED,
  ]),
  [TASK_STATES.AWAITING_APPROVAL]: new Set([
    TASK_STATES.ACTIVE,
    TASK_STATES.PAUSED_TAKEOVER,
    TASK_STATES.COMPLETED,
    TASK_STATES.REVOKED,
  ]),
  [TASK_STATES.PAUSED_TAKEOVER]: new Set([TASK_STATES.ACTIVE, TASK_STATES.COMPLETED, TASK_STATES.REVOKED]),
  [TASK_STATES.COMPLETED]: new Set(),
  [TASK_STATES.REVOKED]: new Set(),
});

export function normalizeOrigin(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin.toLowerCase();
    if (parsed.protocol === 'file:') return 'file://';
    return '';
  } catch {
    return '';
  }
}

export function normalizeAppKey(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase().slice(0, 160) : '';
}

function toNormalizedSet(values, normalizer) {
  const out = new Set();
  if (!values) return out;
  for (const item of values) {
    const norm = normalizer(item);
    if (norm) out.add(norm);
  }
  return out;
}

function isSubset(subset, superset) {
  for (const v of subset) {
    if (!superset.has(v)) return false;
  }
  return true;
}

function narrowChildSet(requested, parentSet, normalizer, fallback, message) {
  if (requested === undefined) return { ok: true, value: fallback };
  const narrowed = toNormalizedSet(requested, normalizer);
  if (!isSubset(narrowed, parentSet)) {
    return { ok: false, error: 'scope_expansion_denied', message };
  }
  return { ok: true, value: narrowed };
}

export function createGrantStore({
  brokerEpoch = crypto.randomBytes(16).toString('hex'),
  now = () => Date.now(),
  defaultIdleTtlMs = TASK_IDLE_TTL_MS,
  defaultAbsTtlMs = TASK_ABS_TTL_MS,
} = {}) {
  const tasks = new Map();
  const tabLeases = new Map();

  function snapshotTask(t) {
    if (!t) return null;
    return {
      taskId: t.taskId,
      parentTaskId: t.parentTaskId,
      brokerEpoch,
      taskGen: t.taskGen,
      state: t.state,
      createdAt: t.createdAt,
      lastActivityAt: t.lastActivityAt,
      idleTtlMs: t.idleTtlMs,
      absTtlMs: t.absTtlMs,
      absDeadline: t.absDeadline,
      allowedTiers: new Set(t.allowedTiers),
      grantedOrigins: new Set(t.grantedOrigins),
      grantedApps: new Set(t.grantedApps),
      grantedPrivateOrigins: new Set(t.grantedPrivateOrigins),
      ceilingOrigins: t.ceilingOrigins ? new Set(t.ceilingOrigins) : null,
      ceilingApps: t.ceilingApps ? new Set(t.ceilingApps) : null,
      ceilingPrivateOrigins: t.ceilingPrivateOrigins ? new Set(t.ceilingPrivateOrigins) : null,
      childTaskIds: Array.from(t.childTaskIds),
      revokedReason: t.revokedReason,
      revokedAt: t.revokedAt,
      completedAt: t.completedAt,
      metadata: { ...t.metadata },
    };
  }

  function releaseTaskLeasesInternal(taskId) {
    const released = [];
    for (const [tabKey, lease] of tabLeases.entries()) {
      if (lease.taskId === taskId) {
        tabLeases.delete(tabKey);
        released.push(tabKey);
      }
    }
    return released;
  }

  function revokeSubtreeInternal(taskId, reason, revokedIds) {
    const t = tasks.get(taskId);
    if (!t) return;
    if (!TERMINAL_STATES.has(t.state)) {
      t.state = TASK_STATES.REVOKED;
      t.taskGen += 1;
      t.revokedReason = String(reason || 'revoked');
      t.revokedAt = now();
      releaseTaskLeasesInternal(t.taskId);
      revokedIds.push(t.taskId);
    }
    for (const childId of t.childTaskIds) {
      revokeSubtreeInternal(childId, `parent_revoked:${reason || 'revoked'}`, revokedIds);
    }
  }

  function enforceExpiryInternal(t) {
    if (!t || TERMINAL_STATES.has(t.state)) return false;
    const ts = now();
    if (ts >= t.absDeadline) {
      revokeSubtreeInternal(t.taskId, 'abs_ttl_expired', []);
      return true;
    }
    if (ts - t.lastActivityAt >= t.idleTtlMs) {
      revokeSubtreeInternal(t.taskId, 'idle_ttl_expired', []);
      return true;
    }
    return false;
  }

  function requireLiveTask(taskId) {
    const t = tasks.get(taskId);
    if (!t) return { ok: false, error: 'task_not_found' };
    if (enforceExpiryInternal(t) || TERMINAL_STATES.has(t.state)) {
      return { ok: false, error: 'task_terminal', state: t.state, reason: t.revokedReason };
    }
    return { ok: true, task: t };
  }

  function createTask({
    taskId,
    initialState = TASK_STATES.ACTIVE,
    idleTtlMs = defaultIdleTtlMs,
    absTtlMs = defaultAbsTtlMs,
    tiers = ['browser', 'computer'],
    grantedOrigins = [],
    grantedApps = [],
    grantedPrivateOrigins = [],
    metadata = {},
  } = {}) {
    const id = taskId || `task_${crypto.randomBytes(12).toString('hex')}`;
    if (!isSafeAutomationId(id)) return { ok: false, error: 'invalid_task_id', message: 'taskId must match SAFE_ID_RE' };
    if (tasks.has(id)) return { ok: false, error: 'task_already_exists', message: `Task ${id} already exists` };
    if (initialState !== TASK_STATES.IDLE && initialState !== TASK_STATES.ACTIVE) {
      return { ok: false, error: 'invalid_initial_state', message: 'Initial state must be IDLE or ACTIVE' };
    }
    const allowedTiers = toNormalizedSet(tiers, (v) => (VALID_TIERS.has(v) ? v : ''));
    if (allowedTiers.size === 0) return { ok: false, error: 'invalid_tiers', message: 'At least one valid tier is required' };
    const effIdle = Math.max(1, Math.min(Number(idleTtlMs) || defaultIdleTtlMs, TASK_IDLE_TTL_MS));
    const effAbs = Math.max(1, Math.min(Number(absTtlMs) || defaultAbsTtlMs, TASK_ABS_TTL_MS));
    const ts = now();
    const task = {
      taskId: id,
      parentTaskId: null,
      taskGen: 1,
      state: initialState,
      createdAt: ts,
      lastActivityAt: ts,
      idleTtlMs: effIdle,
      absTtlMs: effAbs,
      absDeadline: ts + effAbs,
      allowedTiers,
      grantedOrigins: toNormalizedSet(grantedOrigins, normalizeOrigin),
      grantedApps: toNormalizedSet(grantedApps, normalizeAppKey),
      grantedPrivateOrigins: toNormalizedSet(grantedPrivateOrigins, normalizeOrigin),
      ceilingOrigins: null,
      ceilingApps: null,
      ceilingPrivateOrigins: null,
      childTaskIds: new Set(),
      revokedReason: null,
      revokedAt: null,
      completedAt: null,
      metadata: metadata && typeof metadata === 'object' ? { ...metadata } : {},
    };
    tasks.set(id, task);
    return { ok: true, task: snapshotTask(task) };
  }

  function createChildTask(parentTaskId, narrowerScope = {}) {
    const parent = tasks.get(parentTaskId);
    if (!parent) return { ok: false, error: 'parent_not_found', message: `Parent task ${parentTaskId} not found` };
    enforceExpiryInternal(parent);
    if (TERMINAL_STATES.has(parent.state)) {
      return { ok: false, error: 'parent_terminal', message: `Parent task is ${parent.state}` };
    }

    const reqTiers = narrowerScope.tiers !== undefined
      ? toNormalizedSet(narrowerScope.tiers, (v) => (VALID_TIERS.has(v) ? v : ''))
      : new Set(parent.allowedTiers);
    if (reqTiers.size === 0 || !isSubset(reqTiers, parent.allowedTiers)) {
      return { ok: false, error: 'scope_expansion_denied', message: 'Child task cannot request tiers outside parent scope' };
    }

    const originsRes = narrowChildSet(
      narrowerScope.origins ?? narrowerScope.grantedOrigins,
      parent.grantedOrigins,
      normalizeOrigin,
      new Set(parent.grantedOrigins),
      'Child task origins must be a subset of parent grantedOrigins',
    );
    if (!originsRes.ok) return originsRes;

    const appsRes = narrowChildSet(
      narrowerScope.apps ?? narrowerScope.grantedApps,
      parent.grantedApps,
      normalizeAppKey,
      reqTiers.has('computer') ? new Set(parent.grantedApps) : new Set(),
      'Child task apps must be a subset of parent grantedApps',
    );
    if (!appsRes.ok) return appsRes;

    const privateRes = narrowChildSet(
      narrowerScope.privateOrigins ?? narrowerScope.grantedPrivateOrigins,
      parent.grantedPrivateOrigins,
      normalizeOrigin,
      new Set(),
      'Child task privateOrigins must be a subset of parent grantedPrivateOrigins',
    );
    if (!privateRes.ok) return privateRes;

    const id = narrowerScope.taskId || `task_${crypto.randomBytes(12).toString('hex')}`;
    if (!isSafeAutomationId(id)) return { ok: false, error: 'invalid_task_id', message: 'taskId must match SAFE_ID_RE' };
    if (tasks.has(id)) return { ok: false, error: 'task_already_exists', message: `Task ${id} already exists` };

    const ts = now();
    const effIdle = Math.max(1, Math.min(Number(narrowerScope.idleTtlMs) || parent.idleTtlMs, parent.idleTtlMs));
    const remainingParentMs = Math.max(1, parent.absDeadline - ts);
    const effAbs = Math.max(1, Math.min(Number(narrowerScope.absTtlMs) || remainingParentMs, remainingParentMs));

    const child = {
      taskId: id,
      parentTaskId: parent.taskId,
      taskGen: 1,
      state: narrowerScope.initialState === TASK_STATES.IDLE ? TASK_STATES.IDLE : TASK_STATES.ACTIVE,
      createdAt: ts,
      lastActivityAt: ts,
      idleTtlMs: effIdle,
      absTtlMs: effAbs,
      absDeadline: Math.min(parent.absDeadline, ts + effAbs),
      allowedTiers: reqTiers,
      grantedOrigins: originsRes.value,
      grantedApps: appsRes.value,
      grantedPrivateOrigins: privateRes.value,
      ceilingOrigins: new Set(originsRes.value),
      ceilingApps: new Set(appsRes.value),
      ceilingPrivateOrigins: new Set(privateRes.value),
      childTaskIds: new Set(),
      revokedReason: null,
      revokedAt: null,
      completedAt: null,
      metadata: narrowerScope.metadata && typeof narrowerScope.metadata === 'object' ? { ...narrowerScope.metadata } : {},
    };
    parent.childTaskIds.add(id);
    tasks.set(id, child);
    return { ok: true, task: snapshotTask(child) };
  }

  function getTask(taskId) {
    const t = tasks.get(taskId);
    if (!t) return null;
    enforceExpiryInternal(t);
    return snapshotTask(t);
  }

  function listTasks() {
    const out = [];
    for (const t of tasks.values()) {
      enforceExpiryInternal(t);
      out.push(snapshotTask(t));
    }
    return out;
  }

  function sweepExpired() {
    const expired = [];
    for (const t of tasks.values()) {
      if (!TERMINAL_STATES.has(t.state) && enforceExpiryInternal(t)) expired.push(t.taskId);
    }
    return expired;
  }

  function setTaskState(taskId, nextState, { reason = null, bumpGen = false } = {}) {
    const live = requireLiveTask(taskId);
    if (!live.ok) return live;
    const t = live.task;
    if (t.state === nextState) {
      if (bumpGen) t.taskGen += 1;
      t.lastActivityAt = now();
      return { ok: true, task: snapshotTask(t) };
    }
    if (!ALLOWED_TRANSITIONS[t.state]?.has(nextState)) {
      return { ok: false, error: 'invalid_state_transition', from: t.state, to: nextState };
    }
    if (nextState === TASK_STATES.REVOKED) {
      const revokedIds = [];
      revokeSubtreeInternal(taskId, reason || 'revoked', revokedIds);
      return { ok: true, task: snapshotTask(t), revokedTaskIds: revokedIds };
    }
    const prevState = t.state;
    t.state = nextState;
    t.lastActivityAt = now();
    if (bumpGen || nextState === TASK_STATES.PAUSED_TAKEOVER || prevState === TASK_STATES.PAUSED_TAKEOVER) {
      t.taskGen += 1;
    }
    if (nextState === TASK_STATES.COMPLETED) {
      t.completedAt = now();
      releaseTaskLeasesInternal(taskId);
    }
    return { ok: true, task: snapshotTask(t) };
  }

  function touchTask(taskId) {
    const live = requireLiveTask(taskId);
    if (!live.ok) return live.reason?.includes('ttl') ? { ...live, error: 'task_expired' } : live;
    live.task.lastActivityAt = now();
    return { ok: true, task: snapshotTask(live.task) };
  }

  function pauseTask(taskId, reason = 'user_takeover') {
    return setTaskState(taskId, TASK_STATES.PAUSED_TAKEOVER, { reason, bumpGen: true });
  }

  function resumeTask(taskId) {
    const live = requireLiveTask(taskId);
    if (!live.ok) return live;
    if (live.task.state !== TASK_STATES.PAUSED_TAKEOVER) {
      return { ok: false, error: 'task_not_paused', state: live.task.state };
    }
    return setTaskState(taskId, TASK_STATES.ACTIVE, { bumpGen: true });
  }

  function completeTask(taskId) {
    return setTaskState(taskId, TASK_STATES.COMPLETED);
  }

  function revokeTask(taskId, reason = 'revoked') {
    const t = tasks.get(taskId);
    if (!t) return { ok: false, error: 'task_not_found', revokedTaskIds: [] };
    const revokedIds = [];
    revokeSubtreeInternal(taskId, reason, revokedIds);
    return { ok: true, revokedTaskIds: revokedIds, task: snapshotTask(t) };
  }

  function revokeAll(reason = 'stop_all') {
    const revokedIds = [];
    for (const t of tasks.values()) {
      if (!TERMINAL_STATES.has(t.state)) revokeSubtreeInternal(t.taskId, reason, revokedIds);
    }
    return { ok: true, revokedTaskIds: revokedIds };
  }

  function grantOrigin(taskId, rawOrigin) {
    const live = requireLiveTask(taskId);
    if (!live.ok) return live;
    const origin = normalizeOrigin(rawOrigin);
    if (!origin) return { ok: false, error: 'invalid_origin' };
    if (live.task.ceilingOrigins && !live.task.ceilingOrigins.has(origin)) {
      return { ok: false, error: 'scope_expansion_denied', message: 'Origin exceeds child task ceiling' };
    }
    live.task.grantedOrigins.add(origin);
    live.task.lastActivityAt = now();
    return { ok: true, origin, task: snapshotTask(live.task) };
  }

  function grantPrivateOrigin(taskId, rawOrigin) {
    const live = requireLiveTask(taskId);
    if (!live.ok) return live;
    const origin = normalizeOrigin(rawOrigin);
    if (!origin) return { ok: false, error: 'invalid_origin' };
    if (live.task.ceilingPrivateOrigins && !live.task.ceilingPrivateOrigins.has(origin)) {
      return { ok: false, error: 'scope_expansion_denied', message: 'Private origin exceeds child task ceiling' };
    }
    live.task.grantedPrivateOrigins.add(origin);
    if (!live.task.ceilingOrigins || live.task.ceilingOrigins.has(origin)) live.task.grantedOrigins.add(origin);
    live.task.lastActivityAt = now();
    return { ok: true, origin, task: snapshotTask(live.task) };
  }

  function grantApp(taskId, rawApp) {
    const live = requireLiveTask(taskId);
    if (!live.ok) return live;
    const app = normalizeAppKey(rawApp);
    if (!app) return { ok: false, error: 'invalid_app' };
    if (live.task.ceilingApps && !live.task.ceilingApps.has(app)) {
      return { ok: false, error: 'scope_expansion_denied', message: 'App exceeds child task ceiling' };
    }
    live.task.grantedApps.add(app);
    live.task.lastActivityAt = now();
    return { ok: true, app, task: snapshotTask(live.task) };
  }

  function acquireTabLease(tabKey, taskId, { leaseId } = {}) {
    const key = typeof tabKey === 'string' ? tabKey.trim() : '';
    if (!key) return { ok: false, error: 'invalid_tab_key' };
    const live = requireLiveTask(taskId);
    if (!live.ok) return live;
    const existing = tabLeases.get(key);
    if (existing) {
      const holder = tasks.get(existing.taskId);
      if (holder) enforceExpiryInternal(holder);
      if (!holder || TERMINAL_STATES.has(holder.state)) {
        tabLeases.delete(key);
      } else if (existing.taskId !== taskId) {
        return { ok: false, error: 'tab_lease_conflict', tabKey: key, holderTaskId: existing.taskId, leaseId: existing.leaseId };
      } else {
        existing.taskGen = live.task.taskGen;
        existing.renewedAt = now();
        return { ok: true, lease: { ...existing } };
      }
    }
    const id = leaseId && isSafeAutomationId(leaseId) ? leaseId : `lease_${crypto.randomBytes(8).toString('hex')}`;
    const lease = { leaseId: id, tabKey: key, taskId, taskGen: live.task.taskGen, acquiredAt: now(), renewedAt: now() };
    tabLeases.set(key, lease);
    return { ok: true, lease: { ...lease } };
  }

  function releaseTabLease(tabKey, taskId) {
    const key = typeof tabKey === 'string' ? tabKey.trim() : '';
    const existing = tabLeases.get(key);
    if (!existing) return { ok: true, released: false };
    if (taskId && existing.taskId !== taskId) return { ok: false, error: 'lease_not_owned', holderTaskId: existing.taskId };
    tabLeases.delete(key);
    return { ok: true, released: true, tabKey: key };
  }

  function getTabLease(tabKey) {
    const existing = tabLeases.get(tabKey);
    if (!existing) return null;
    const holder = tasks.get(existing.taskId);
    if (holder) enforceExpiryInternal(holder);
    if (!holder || TERMINAL_STATES.has(holder.state)) {
      tabLeases.delete(tabKey);
      return null;
    }
    return { ...existing };
  }

  return {
    brokerEpoch,
    createTask,
    createChildTask,
    getTask,
    listTasks,
    sweepExpired,
    setTaskState,
    touchTask,
    pauseTask,
    resumeTask,
    completeTask,
    revokeTask,
    revokeAll,
    grantOrigin,
    grantPrivateOrigin,
    grantApp,
    acquireTabLease,
    releaseTabLease,
    getTabLease,
    releaseTaskLeases: releaseTaskLeasesInternal,
  };
}
