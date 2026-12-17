/**
 * Automation Broker — Priority Revocation & Takeover Controller.
 * Authority transitions synchronously BEFORE adapter execution quiescing.
 * L2 Daemon module: pure Node built-ins + L1 protocol constants only.
 */
import { TASK_STATES } from '../../../shared/automation-protocol.mjs';

const DEFAULT_QUIESCE_TIMEOUT_MS = 2000;

async function runWithTimeout(fn, timeoutMs) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('adapter_quiesce_timeout')), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createStopController({
  grants,
  approvals,
  preview,
  onEvent = null,
  now = () => Date.now(),
  quiesceTimeoutMs = DEFAULT_QUIESCE_TIMEOUT_MS,
} = {}) {
  const adapters = new Map();
  const taskWork = new Map();

  function emit(type, payload) {
    try {
      onEvent?.({ type, timestamp: now(), ...payload });
    } catch {}
  }

  function registerAdapter(name, hooks = {}) {
    if (!name || !hooks) return;
    adapters.set(String(name), hooks);
  }

  function unregisterAdapter(name) {
    adapters.delete(String(name));
  }

  function registerTaskWork(taskId, cancelFn) {
    if (!taskId || typeof cancelFn !== 'function') return () => {};
    let set = taskWork.get(taskId);
    if (!set) {
      set = new Set();
      taskWork.set(taskId, set);
    }
    set.add(cancelFn);
    return () => {
      set.delete(cancelFn);
      if (set.size === 0) taskWork.delete(taskId);
    };
  }

  function cancelQueuedWork(taskIds, reason) {
    let cancelled = 0;
    for (const id of taskIds) {
      const set = taskWork.get(id);
      if (!set) continue;
      const fns = Array.from(set);
      taskWork.delete(id);
      for (const fn of fns) {
        try {
          fn(reason);
          cancelled += 1;
        } catch {}
      }
    }
    return cancelled;
  }

  function cancelAllQueuedWork(reason) {
    return cancelQueuedWork(Array.from(taskWork.keys()), reason);
  }

  async function quiesceAdapters(hookName, fallbackHookName, args) {
    let allQuiesced = true;
    const errors = [];
    const entries = Array.from(adapters.entries());
    await Promise.all(
      entries.map(async ([name, hooks]) => {
        const fn = typeof hooks[hookName] === 'function'
          ? hooks[hookName]
          : (fallbackHookName && typeof hooks[fallbackHookName] === 'function' ? hooks[fallbackHookName] : null);
        if (!fn) return;
        try {
          const res = await runWithTimeout(() => fn(...args), quiesceTimeoutMs);
          if (res && res.executionQuiesced === false) {
            allQuiesced = false;
            errors.push({ adapter: name, message: String(res.reason || 'adapter_not_quiesced') });
          }
        } catch (err) {
          allQuiesced = false;
          errors.push({ adapter: name, message: String(err?.message || err) });
        }
      }),
    );
    return { executionQuiesced: allQuiesced, adapterErrors: errors };
  }

  async function stopTask(taskId, reason = 'user_stop') {
    const revokedAt = now();
    // 1. Synchronous authority revocation FIRST (never waits for adapters)
    const rev = grants.revokeTask(taskId, reason);
    if (!rev.ok) {
      return {
        ok: false,
        error: rev.error,
        authorityRevoked: false,
        executionQuiesced: false,
        revokedTaskIds: [],
        revokedAt,
      };
    }
    const revokedTaskIds = rev.revokedTaskIds;
    for (const id of revokedTaskIds) {
      approvals.invalidateTaskApprovals(id, reason);
      preview.blackout(id, reason);
    }
    cancelQueuedWork(revokedTaskIds, reason);
    emit('task_revoked', { taskId, revokedTaskIds, reason, authorityRevoked: true });

    // 2. Adapter execution quiesce SECOND
    const { executionQuiesced, adapterErrors } = await quiesceAdapters(
      'onRevokeTask',
      'revokeTask',
      [revokedTaskIds, reason],
    );
    return {
      ok: true,
      authorityRevoked: true,
      executionQuiesced,
      revokedTaskIds,
      revokedAt,
      reason,
      ...(adapterErrors.length > 0 ? { adapterErrors } : {}),
    };
  }

  async function stopAll(reason = 'emergency_stop') {
    const revokedAt = now();
    // 1. Synchronous authority revocation FIRST across all active tasks
    const rev = grants.revokeAll(reason);
    const revokedTaskIds = rev.revokedTaskIds;
    approvals.invalidateAllApprovals(reason);
    preview.blackoutAll(reason);
    cancelAllQueuedWork(reason);
    emit('stop_all', { revokedTaskIds, reason, authorityRevoked: true });

    // 2. Adapter execution quiesce SECOND
    const { executionQuiesced, adapterErrors } = await quiesceAdapters(
      'onRevokeAll',
      'revokeAll',
      [reason, revokedTaskIds],
    );
    return {
      ok: true,
      authorityRevoked: true,
      executionQuiesced,
      revokedTaskIds,
      revokedAt,
      reason,
      ...(adapterErrors.length > 0 ? { adapterErrors } : {}),
    };
  }

  async function pauseTakeover(taskId, reason = 'user_takeover') {
    const pausedAt = now();
    // 1. Synchronous transition to PAUSED_TAKEOVER + taskGen bump + approval invalidation + blackout
    const res = grants.pauseTask(taskId, reason);
    if (!res.ok) {
      return { ok: false, error: res.error, state: res.state };
    }
    approvals.invalidateTaskApprovals(taskId, `takeover_paused:${reason}`);
    preview.blackout(taskId, reason);
    cancelQueuedWork([taskId], reason);
    emit('task_paused_takeover', {
      taskId,
      taskGen: res.task.taskGen,
      reason,
    });

    // 2. Notify adapters
    const { executionQuiesced } = await quiesceAdapters('onPauseTask', 'pauseTask', [taskId, reason]);
    return {
      ok: true,
      taskId,
      state: TASK_STATES.PAUSED_TAKEOVER,
      taskGen: res.task.taskGen,
      pausedAt,
      reason,
      executionQuiesced,
    };
  }

  async function resumeTakeover(taskId, { localConfirm, source = 'local', local } = {}) {
    if (source === 'remote' || localConfirm === false || local === false) {
      return {
        ok: false,
        error: 'local_resume_required',
        message: 'Resuming from takeover requires explicit local confirmation',
      };
    }
    const resumedAt = now();
    const res = grants.resumeTask(taskId);
    if (!res.ok) {
      return { ok: false, error: res.error, state: res.state };
    }
    preview.clearBlackout(taskId);
    emit('task_resumed_takeover', {
      taskId,
      taskGen: res.task.taskGen,
    });
    await quiesceAdapters('onResumeTask', 'resumeTask', [taskId]);
    return {
      ok: true,
      taskId,
      state: TASK_STATES.ACTIVE,
      taskGen: res.task.taskGen,
      resumedAt,
    };
  }

  return {
    registerAdapter,
    unregisterAdapter,
    registerTaskWork,
    stopTask,
    stopAll,
    pauseTakeover,
    resumeTakeover,
  };
}
