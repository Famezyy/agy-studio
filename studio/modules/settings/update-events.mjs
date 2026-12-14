/**
 * Delegated Events & Cross-Restart Polling State Machine for Settings -> Version & Updates.
 */
import { appendNode, nearest, newElement, readAttr, writeAttr } from '../../core/dom.mjs';
import { hasDocument, isCallable } from '../../core/env.mjs';
import { createRpcClient, desktopRpc } from '../../shared/rpc-client.mjs';

const DEFAULT_POLL_INTERVAL_MS = 1200;
const DEFAULT_MAX_DISCONNECT_TICKS = 25;
const UPDATE_ACTS = new Set(['update-check', 'update-arm', 'update-cancel', 'update-confirm', 'update-copy-cmd']);

async function copyText(text) {
  if (!text) return false;
  try {
    if (navigator?.clipboard?.writeText) { await navigator.clipboard.writeText(String(text)); return true; }
  } catch {}
  try {
    if (hasDocument()) {
      const ta = newElement('textarea');
      ta.value = String(text);
      writeAttr(ta, 'readonly', '');
      ta.style.cssText = 'position:fixed;opacity:0';
      appendNode(document.body, ta);
      ta.select();
      const ok = document.execCommand?.('copy') === true;
      ta.remove();
      return ok;
    }
  } catch {}
  return false;
}

export function stopUpdateStatusPolling(state) {
  if (!state) return;
  state.updatePollGen = Number(state.updatePollGen || 0) + 1;
  state.updatePollActive = false;
  if (state.updatePollTimer) { clearTimeout(state.updatePollTimer); state.updatePollTimer = 0; }
}

function didReachUpdateTarget(status, local) {
  if (!status || !local) return false;
  if (!status.inProgress && status.phase === 'succeeded') return true;
  if (status.inProgress && status.phase === 'restarting') {
    return status.installMode === 'git-edge'
      ? Boolean(status.targetSha && local.sha === status.targetSha)
      : Boolean(status.toVersion && local.version === status.toVersion);
  }
  return false;
}

export function startUpdateStatusPolling(
  state,
  { renderActiveHost, flashToast, callRpc, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, maxDisconnectTicks = DEFAULT_MAX_DISCONNECT_TICKS } = {}
) {
  if (!state) return;
  stopUpdateStatusPolling(state);
  const pollGen = Number(state.updatePollGen || 0);
  state.updatePollActive = true;
  const isStale = () => Number(state.updatePollGen || 0) !== pollGen;
  const scheduleNext = () => { if (!isStale()) state.updatePollTimer = setTimeout(tick, pollIntervalMs); };

  const tick = async () => {
    if (isStale()) return;
    state.updatePollTimer = 0;
    const rpc = isCallable(callRpc) ? createRpcClient({ call: callRpc }) : desktopRpc;
    const res = rpc.isAvailable() ? await rpc.studio.update.get({}, { timeoutMs: 4000 }) : null;
    if (isStale()) return;

    if (!res?.ok) {
      state.updateDisconnectCount = Number(state.updateDisconnectCount || 0) + 1;
      if (state.updateDisconnectCount <= maxDisconnectTicks) {
        renderActiveHost?.(true);
        scheduleNext();
      } else {
        state.updatePollActive = false;
        state.updateJob = { ...(state.updateJob || {}), inProgress: false, phase: 'failed', error: 'reconnect_timeout' };
        flashToast?.('守护进程重连超时', 'Daemon reconnect timed out', 'error');
        renderActiveHost?.(true);
      }
      return;
    }

    state.updateDisconnectCount = 0;
    state.updateVersionInfo = res;
    const st = res.status || null;
    state.updateJob = st;

    if (didReachUpdateTarget(st, res.local)) {
      state.updatePollActive = false;
      state.updateJob = { ...(st || {}), inProgress: false, phase: 'succeeded' };
      state.updateCheck = null;
      state.updateArmed = false;
      flashToast?.('✓ AGY Studio 已更新至最新版本', '✓ AGY Studio updated');
    } else if (st && !st.inProgress && st.phase === 'failed') {
      state.updatePollActive = false;
      state.updateArmed = false;
      flashToast?.('更新失败', 'Update failed', 'error');
    } else if (st?.inProgress) {
      renderActiveHost?.(true);
      scheduleNext();
      return;
    } else { state.updatePollActive = false; }
    renderActiveHost?.(true);
  };

  scheduleNext();
}

export function loadStudioVersionInfoIfNeeded(state, viewName, onLoaded, callRpc) {
  if (!state || viewName !== 'l1' || state.updateVersionInfo || state.updateVersionLoading) return;
  const rpc = isCallable(callRpc) ? createRpcClient({ call: callRpc }) : desktopRpc;
  if (!rpc.isAvailable()) return;
  state.updateVersionLoading = true;
  rpc.studio.version.get().then(
    (res) => {
      state.updateVersionLoading = false;
      if (!res?.ok) return;
      state.updateVersionInfo = res;
      state.updateJob = res.status || null;
      if (res.lastCheck && !state.updateCheck) state.updateCheck = res.lastCheck;
      if (res.status?.inProgress && !state.updatePollTimer && !state.updatePollActive) {
        startUpdateStatusPolling(state, { renderActiveHost: onLoaded, callRpc });
      }
      onLoaded?.();
    },
    () => { state.updateVersionLoading = false; }
  );
}

export async function handleUpdateSettingsClick(target, { state, renderActiveHost, flashToast, callRpc } = {}) {
  const act = readAttr(nearest(target, '[data-ms-action]'), 'data-ms-action');
  if (!act || !UPDATE_ACTS.has(act)) return false;

  if (act === 'update-copy-cmd') {
    const ok = await copyText(state?.updateCheck?.manualCommand || state?.updateVersionInfo?.manualCommand || '');
    flashToast?.(ok ? '✓ 已复制更新命令' : '复制失败，请手动复制', ok ? '✓ Update command copied' : 'Copy failed', ok ? 'ok' : 'error');
    return true;
  }
  if (act === 'update-arm') {
    if (!state.updateStarting && !state.updateJob?.inProgress) {
      state.updateArmed = !state.updateArmed;
      renderActiveHost?.(true);
    }
    return true;
  }
  if (act === 'update-cancel') {
    if (!state.updateStarting) { state.updateArmed = false; renderActiveHost?.(true); }
    return true;
  }

  const rpc = isCallable(callRpc) ? createRpcClient({ call: callRpc }) : desktopRpc;
  if (!rpc.isAvailable()) { flashToast?.('守护进程未连接', 'Daemon not connected', 'error'); return true; }

  if (act === 'update-check') {
    if (state.updateChecking || state.updateStarting || state.updateJob?.inProgress) return true;
    state.updateChecking = true;
    state.updateArmed = false;
    if (state.updateJob && !state.updateJob.inProgress) state.updateJob = null;
    renderActiveHost?.(true);
    let res = null;
    try { res = await rpc.studio.update.check({ force: true }); } finally { state.updateChecking = false; }
    if (res && res.error !== 'rpc_call_failed') {
      state.updateCheck = res;
      if (res.local) state.updateVersionInfo = { ...(state.updateVersionInfo || {}), ...res };
      if (!res.ok) flashToast?.('检查更新失败', 'Update check failed', 'error');
      else if (res.check?.updateAvailable) flashToast?.('发现可用更新', 'Update available');
      else flashToast?.('✓ 已是最新版本', '✓ Already up to date');
    } else {
      state.updateCheck = { ok: false, error: 'network_error' };
      flashToast?.('检查更新失败', 'Update check failed', 'error');
    }
    renderActiveHost?.(true);
    return true;
  }

  if (act === 'update-confirm') {
    if (state.updateStarting || state.updateJob?.inProgress) return true;
    state.updateStarting = true;
    state.updateArmed = false;
    state.updateDisconnectCount = 0;
    renderActiveHost?.(true);
    let res = null;
    try { res = await rpc.studio.update.start(); } finally { state.updateStarting = false; }
    if (res?.ok && res.started) {
      state.updateJob = res.status;
      renderActiveHost?.(true);
      startUpdateStatusPolling(state, { renderActiveHost, flashToast, callRpc });
      flashToast?.('已启动后台更新…', 'Update started…');
    } else {
      if (res?.status?.inProgress) {
        state.updateJob = res.status;
        startUpdateStatusPolling(state, { renderActiveHost, flashToast, callRpc });
      } else {
        state.updateJob = { inProgress: false, phase: 'failed', error: res?.error || 'update_start_failed', rolledBack: false };
      }
      flashToast?.('无法启动更新', 'Cannot start update', 'error');
      renderActiveHost?.(true);
    }
    return true;
  }

  return false;
}
