/**
 * Multi-profile personal Chrome extension registry keyed by `installationId`.
 * Enforces explicit pairing/default profile selection, duplicate live identity
 * rejection, and typed onboarding error codes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  AUTOMATION_PROTOCOL_VERSION,
  ERROR_CODES,
  RESULT_OUTCOMES,
  isSafeAutomationId,
  normalizeCapabilities,
} from '../../../../shared/automation-protocol.mjs';
import { readJsonSafe, writeJsonAtomic } from '../../../../shared/fs-atomic.mjs';

export function createExtensionRegistry({
  stateFile = null,
  fsImpl = fs,
  hostInstalled = true,
  extensionInstalled = true,
  policyAllowPersonal = true,
  cancelAckTimeoutMs: defaultCancelAckTimeoutMs = 1500,
  onRevoke = null,
  onDetachRevoke = null,
  onReleaseTabLease = null,
  now = () => Date.now(),
} = {}) {
  let hostReady = Boolean(hostInstalled);
  let extensionReady = Boolean(extensionInstalled);
  let allowPersonal = Boolean(policyAllowPersonal);
  let genCounter = 0;
  let detachRevokeHandler = typeof onDetachRevoke === 'function' ? onDetachRevoke : null;

  const liveConnections = new Map();
  const pendingCommands = new Map();
  const activeTabLeases = new Map();
  const state = loadInitialState();

  function loadInitialState() {
    if (stateFile) {
      const parsed = readJsonSafe(stateFile, null, fsImpl);
      if (parsed && typeof parsed === 'object') {
        return {
          defaultProfileId: typeof parsed.defaultProfileId === 'string' ? parsed.defaultProfileId : null,
          profiles: parsed.profiles && typeof parsed.profiles === 'object' ? { ...parsed.profiles } : {},
        };
      }
    }
    return { defaultProfileId: null, profiles: {} };
  }

  function persistState() {
    if (!stateFile) return;
    writeJsonAtomic(stateFile, state, { fsImpl });
  }

  function setOnboardingFlags({ host, extension, policy } = {}) {
    if (host !== undefined) hostReady = Boolean(host);
    if (extension !== undefined) extensionReady = Boolean(extension);
    if (policy !== undefined) allowPersonal = Boolean(policy);
  }

  function setDetachRevokeHandler(fn) {
    detachRevokeHandler = typeof fn === 'function' ? fn : null;
  }

  function trackTabLease(installationId, tabId) {
    if (!installationId || tabId === null || tabId === undefined) return;
    let set = activeTabLeases.get(installationId);
    if (!set) {
      set = new Set();
      activeTabLeases.set(installationId, set);
    }
    set.add(tabId);
  }

  function releaseTabLeases(installationId, tabId = null) {
    if (!installationId) return [];
    const set = activeTabLeases.get(installationId);
    if (!set || set.size === 0) return [];
    const released = [];
    if (tabId !== null && tabId !== undefined) {
      if (set.delete(tabId)) {
        released.push(tabId);
        try { onReleaseTabLease?.({ installationId, tabId }); } catch {}
      }
      if (set.size === 0) activeTabLeases.delete(installationId);
      return released;
    }
    for (const id of Array.from(set)) {
      released.push(id);
      try { onReleaseTabLease?.({ installationId, tabId: id }); } catch {}
    }
    activeTabLeases.delete(installationId);
    return released;
  }

  function getActiveTabLeases(installationId) {
    const set = activeTabLeases.get(installationId);
    return set ? Array.from(set) : [];
  }

  function fireDetachRevoke(payload) {
    if (typeof detachRevokeHandler === 'function') {
      try { detachRevokeHandler(payload); } catch {}
    }
    if (typeof onRevoke === 'function' && onRevoke !== detachRevokeHandler) {
      try { onRevoke(payload); } catch {}
    }
  }

  function settlePendingEntry(requestId, outcomeFn) {
    const entry = pendingCommands.get(requestId);
    if (!entry) return false;
    pendingCommands.delete(requestId);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.cancelTimer) clearTimeout(entry.cancelTimer);
    if (entry.signal && entry.onAbort) {
      try { entry.signal.removeEventListener('abort', entry.onAbort); } catch {}
    }
    outcomeFn(entry);
    return true;
  }

  function rejectPendingForInstallation(installationId, { code, outcome, message, tabId = null, remoteQuiescedOnCancel = true } = {}) {
    for (const [reqId, entry] of Array.from(pendingCommands.entries())) {
      if (entry.installationId !== installationId) continue;
      if (tabId !== null && tabId !== undefined && entry.tabId !== null && entry.tabId !== tabId) continue;
      settlePendingEntry(reqId, (e) => {
        if (e.cancelling) {
          e.reject(Object.assign(new Error(e.cancelReason || message || 'Extension command revoked'), {
            code: 'revoked',
            outcome: RESULT_OUTCOMES.REVOKED,
            remoteQuiesced: Boolean(remoteQuiescedOnCancel),
          }));
          return;
        }
        e.reject(Object.assign(new Error(message || 'Extension command cancelled'), {
          code: code || ERROR_CODES.PROFILE_OFFLINE,
          ...(outcome ? { outcome } : {}),
        }));
      });
    }
  }

  function registerConnection({
    installationId,
    transport,
    capabilities = {},
    tabs = [],
    alias = '',
    extensionId = '',
    clientId = '',
  } = {}) {
    if (!isSafeAutomationId(installationId)) {
      return { ok: false, code: 'invalid_installation_id', message: 'installationId must match SAFE_ID_RE' };
    }
    if (!transport || typeof transport.send !== 'function') {
      return { ok: false, code: 'invalid_transport', message: 'transport.send is required' };
    }
    const cleanClientId = String(clientId || '');
    const existing = liveConnections.get(installationId);
    if (existing) {
      if (cleanClientId && existing.clientId && existing.clientId === cleanClientId) {
        existing.transport = transport;
        existing.extensionId = String(extensionId || existing.extensionId || '');
        existing.alias = String(alias || existing.alias || state.profiles[installationId]?.alias || '');
        existing.capabilities = normalizeCapabilities(capabilities);
        existing.tabs = Array.isArray(tabs) ? tabs.slice(0, 50) : existing.tabs;
        extensionReady = true;
        return {
          ok: true,
          installationId,
          connectionGen: existing.connectionGen,
          paired: Boolean(state.profiles[installationId]),
          updated: true,
        };
      }
      return {
        ok: false,
        code: 'duplicate_installation_id',
        message: `Duplicate live connection for installationId '${installationId}' (active gen ${existing.connectionGen}); resolve conflict before registering`,
        activeConnectionGen: existing.connectionGen,
      };
    }

    genCounter += 1;
    const entry = {
      installationId,
      connectionGen: genCounter,
      clientId: cleanClientId,
      transport,
      extensionId: String(extensionId || ''),
      alias: String(alias || state.profiles[installationId]?.alias || ''),
      capabilities: normalizeCapabilities(capabilities),
      tabs: Array.isArray(tabs) ? tabs.slice(0, 50) : [],
      connectedAt: now(),
    };
    liveConnections.set(installationId, entry);
    extensionReady = true;
    return { ok: true, installationId, connectionGen: entry.connectionGen, paired: Boolean(state.profiles[installationId]) };
  }

  function disconnectConnection(installationId, { connectionGen, reason = 'extension_disconnected' } = {}) {
    const existing = liveConnections.get(installationId);
    if (!existing) return false;
    if (connectionGen !== undefined && existing.connectionGen !== connectionGen) return false;
    liveConnections.delete(installationId);
    rejectPendingForInstallation(installationId, {
      code: ERROR_CODES.PROFILE_OFFLINE,
      message: `Extension profile '${installationId}' disconnected`,
    });
    const releasedTabs = releaseTabLeases(installationId, null);
    fireDetachRevoke({
      installationId,
      tabId: null,
      reason: String(reason || 'extension_disconnected'),
      source: 'disconnect',
      releasedTabs,
    });
    return true;
  }

  function pairProfile(installationId, { alias = '', setDefault = false } = {}) {
    if (!isSafeAutomationId(installationId)) {
      return { ok: false, code: 'invalid_installation_id', message: 'installationId must match SAFE_ID_RE' };
    }
    const live = liveConnections.get(installationId);
    const cleanAlias = String(alias || live?.alias || '').trim().slice(0, 64);
    state.profiles[installationId] = {
      installationId,
      alias: cleanAlias,
      paired: true,
      pairedAt: state.profiles[installationId]?.pairedAt || now(),
      updatedAt: now(),
    };
    if (live && cleanAlias) live.alias = cleanAlias;
    if (setDefault) {
      state.defaultProfileId = installationId;
    }
    persistState();
    return {
      ok: true,
      profile: state.profiles[installationId],
      isDefault: state.defaultProfileId === installationId,
    };
  }

  function setDefaultProfile(installationId) {
    if (installationId === null) {
      state.defaultProfileId = null;
      persistState();
      return { ok: true, defaultProfileId: null };
    }
    if (!state.profiles[installationId]) {
      return { ok: false, code: ERROR_CODES.PAIRING_REQUIRED, message: `Profile '${installationId}' is not paired` };
    }
    state.defaultProfileId = installationId;
    persistState();
    return { ok: true, defaultProfileId: installationId };
  }

  function unpairProfile(installationId) {
    if (!state.profiles[installationId]) return false;
    delete state.profiles[installationId];
    if (state.defaultProfileId === installationId) state.defaultProfileId = null;
    persistState();
    return true;
  }

  function findByAlias(alias) {
    const target = String(alias || '').trim().toLowerCase();
    if (!target) return null;
    const matches = [];
    for (const [id, rec] of Object.entries(state.profiles)) {
      if (String(rec.alias || '').trim().toLowerCase() === target) matches.push(id);
    }
    if (matches.length === 1) return { ok: true, installationId: matches[0] };
    if (matches.length > 1) {
      return { ok: false, code: ERROR_CODES.PAIRING_REQUIRED, message: `Ambiguous profile alias '${alias}'; specify installationId` };
    }
    return null;
  }

  function resolveProfile({ profileId, alias } = {}) {
    if (!allowPersonal) {
      return { ok: false, code: ERROR_CODES.POLICY_BLOCKED, message: 'Personal browser automation is blocked by policy' };
    }
    if (!hostReady) {
      return { ok: false, code: ERROR_CODES.HOST_MISSING, message: 'Native messaging host dev.agystudio.browser_host is not registered' };
    }

    const hasAnyPaired = Object.keys(state.profiles).length > 0;
    const hasAnyLive = liveConnections.size > 0;
    if (!extensionReady && !hasAnyPaired && !hasAnyLive) {
      return { ok: false, code: ERROR_CODES.EXTENSION_NOT_INSTALLED, message: 'AGY Studio browser extension is not installed' };
    }

    let targetId = typeof profileId === 'string' && profileId.trim() ? profileId.trim() : '';
    if (!targetId && typeof alias === 'string' && alias.trim()) {
      const byAlias = findByAlias(alias);
      if (byAlias && !byAlias.ok) return byAlias;
      if (byAlias?.ok) targetId = byAlias.installationId;
      else {
        return { ok: false, code: ERROR_CODES.PAIRING_REQUIRED, message: `No paired profile matches alias '${alias}'` };
      }
    }

    if (!targetId) {
      // Never silently pick the most recently connected profile.
      if (!state.defaultProfileId) {
        if (!hasAnyPaired && !hasAnyLive) {
          return { ok: false, code: ERROR_CODES.EXTENSION_NOT_INSTALLED, message: 'No browser extension profile connected or paired' };
        }
        return {
          ok: false,
          code: ERROR_CODES.PAIRING_REQUIRED,
          message: 'No default paired profile configured; pair a profile or pass an explicit profileId',
          candidates: listProfiles(),
        };
      }
      targetId = state.defaultProfileId;
    }

    const paired = state.profiles[targetId];
    const live = liveConnections.get(targetId);

    if (!paired) {
      return {
        ok: false,
        code: ERROR_CODES.PAIRING_REQUIRED,
        message: live
          ? `Profile '${targetId}' is connected but requires explicit pairing before automation`
          : `Profile '${targetId}' is not paired`,
      };
    }
    if (!live) {
      return {
        ok: false,
        code: ERROR_CODES.PROFILE_OFFLINE,
        message: `Paired profile '${paired.alias || targetId}' is currently offline`,
      };
    }

    return {
      ok: true,
      installationId: targetId,
      connectionGen: live.connectionGen,
      alias: paired.alias || live.alias,
      capabilities: live.capabilities,
      live,
    };
  }

  function handleCommandResult(msg) {
    if (!msg || typeof msg !== 'object' || typeof msg.requestId !== 'string') return false;
    const normalized = msg.data === undefined && msg.result !== undefined
      ? { ...msg, data: msg.result }
      : msg;
    return settlePendingEntry(msg.requestId, (entry) => {
      if (entry.cancelling) {
        entry.reject(Object.assign(
          new Error(String(normalized.error?.message || entry.cancelReason || 'Extension command revoked')),
          {
            code: 'revoked',
            outcome: RESULT_OUTCOMES.REVOKED,
            remoteQuiesced: true,
            remoteResult: normalized,
          },
        ));
        return;
      }
      entry.resolve(normalized);
    });
  }

  function dispatchCommand(
    installationId,
    command = {},
    {
      timeoutMs = 15_000,
      signal = null,
      taskId = null,
      cancelAckTimeoutMs = defaultCancelAckTimeoutMs,
    } = {},
  ) {
    if (signal?.aborted) {
      return Promise.reject(Object.assign(
        new Error(String(signal.reason || 'Extension command aborted')),
        { code: 'revoked', outcome: RESULT_OUTCOMES.REVOKED, remoteQuiesced: true },
      ));
    }
    const live = liveConnections.get(installationId);
    if (!live) {
      return Promise.reject(Object.assign(
        new Error(`Extension profile '${installationId}' is offline`),
        { code: ERROR_CODES.PROFILE_OFFLINE },
      ));
    }

    const requestId = typeof command.requestId === 'string' && command.requestId
      ? command.requestId
      : `ext-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const tabId = command.routing?.tabId ?? command.tabId ?? command.arguments?.tabId ?? null;
    const effectiveTaskId = taskId ?? command.taskId ?? null;
    const routing = command.routing || {
      installationId,
      connectionGen: live.connectionGen,
      tabId,
      frameId: String(command.frameId || 'main'),
      docRev: String(command.docRev || ''),
    };
    const operation = command.operation || 'cdp.send';
    const envelope = command.type === 'request'
      ? { version: AUTOMATION_PROTOCOL_VERSION, ...command, requestId, routing }
      : {
        type: 'request',
        version: AUTOMATION_PROTOCOL_VERSION,
        requestId,
        operation,
        routing,
        arguments: command.arguments !== undefined
          ? command.arguments
          : (operation === 'cdp.send'
            ? { tabId, frameId: routing.frameId, docRev: routing.docRev, method: command.method, params: command.params || {} }
            : { ...(command.params || {}), ...(tabId !== null && tabId !== undefined ? { tabId } : {}) }),
        timeoutMs,
      };

    if (tabId !== null && tabId !== undefined) {
      trackTabLease(installationId, tabId);
    }

    return new Promise((resolve, reject) => {
      const effectiveTimeout = Math.max(10, Number(timeoutMs) || 15_000);
      const timer = setTimeout(() => {
        settlePendingEntry(requestId, (entry) => {
          entry.reject(Object.assign(
            new Error(`Extension command '${operation}' timed out after ${effectiveTimeout}ms`),
            { code: 'command_timeout' },
          ));
        });
      }, effectiveTimeout);

      const onAbort = () => {
        const entry = pendingCommands.get(requestId);
        if (!entry || entry.cancelling) return;
        entry.cancelling = true;
        entry.cancelReason = typeof signal?.reason === 'string' && signal.reason
          ? signal.reason
          : 'task_revoked';
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }

        const currentLive = liveConnections.get(installationId);
        if (!currentLive || currentLive.connectionGen !== entry.connectionGen) {
          settlePendingEntry(requestId, (e) => {
            e.reject(Object.assign(
              new Error(e.cancelReason),
              { code: 'revoked', outcome: RESULT_OUTCOMES.REVOKED, remoteQuiesced: true },
            ));
          });
          return;
        }

        const cancelEnvelope = {
          type: 'cancel',
          version: AUTOMATION_PROTOCOL_VERSION,
          requestId,
          ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
          ...(tabId !== null && tabId !== undefined ? { tabId } : {}),
          reason: entry.cancelReason,
        };

        let cancelSent = true;
        try {
          const res = currentLive.transport.send(cancelEnvelope, { routing, cancel: true });
          if (res === false) cancelSent = false;
        } catch {
          cancelSent = false;
        }

        if (!cancelSent) {
          settlePendingEntry(requestId, (e) => {
            e.reject(Object.assign(
              new Error(e.cancelReason),
              { code: 'revoked', outcome: RESULT_OUTCOMES.REVOKED, remoteQuiesced: false },
            ));
          });
          return;
        }

        const ackTimeout = Math.max(10, Number(cancelAckTimeoutMs) || 1500);
        entry.cancelTimer = setTimeout(() => {
          settlePendingEntry(requestId, (e) => {
            e.reject(Object.assign(
              new Error(`${e.cancelReason} (remote cancellation acknowledgement timed out)`),
              { code: 'revoked', outcome: RESULT_OUTCOMES.REVOKED, remoteQuiesced: false },
            ));
          });
        }, ackTimeout);
      };

      pendingCommands.set(requestId, {
        installationId,
        connectionGen: live.connectionGen,
        tabId,
        taskId: effectiveTaskId,
        cancelling: false,
        cancelReason: '',
        resolve,
        reject,
        timer,
        cancelTimer: null,
        signal,
        onAbort,
      });

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      let sendResult;
      try {
        sendResult = live.transport.send(envelope, { timeoutMs: effectiveTimeout, routing, signal });
      } catch (err) {
        settlePendingEntry(requestId, (entry) => entry.reject(err));
        return;
      }

      if (sendResult === false) {
        settlePendingEntry(requestId, (entry) => {
          entry.reject(Object.assign(
            new Error(`Failed to send command to extension profile '${installationId}'`),
            { code: ERROR_CODES.PROFILE_OFFLINE },
          ));
        });
        return;
      }

      if (sendResult && typeof sendResult.then === 'function') {
        sendResult.then((res) => {
          if (res === false) {
            settlePendingEntry(requestId, (entry) => {
              entry.reject(Object.assign(
                new Error(`Failed to send command to extension profile '${installationId}'`),
                { code: ERROR_CODES.PROFILE_OFFLINE },
              ));
            });
            return;
          }
          if (res && typeof res === 'object') {
            handleCommandResult({ requestId, ...res });
          }
        }, (err) => {
          settlePendingEntry(requestId, (entry) => entry.reject(err));
        });
      } else if (sendResult && typeof sendResult === 'object' && ('ok' in sendResult || 'data' in sendResult || 'result' in sendResult)) {
        handleCommandResult({ requestId, ...sendResult });
      }
    });
  }

  async function routeCommand({
    profileId,
    alias,
    tabId,
    frameId = 'main',
    docRev = '',
    operation = 'cdp.send',
    method,
    params = {},
    timeoutMs = 15_000,
    taskId = null,
    cancelAckTimeoutMs = defaultCancelAckTimeoutMs,
    signal = null,
  } = {}) {
    if (signal?.aborted) {
      return {
        ok: false,
        outcome: RESULT_OUTCOMES.REVOKED,
        code: 'revoked',
        remoteQuiesced: true,
        error: { code: 'revoked', message: String(signal.reason || 'Browser command revoked') },
      };
    }
    const resolved = resolveProfile({ profileId, alias });
    if (!resolved.ok) {
      return {
        ok: false,
        outcome: RESULT_OUTCOMES.REFUSED,
        error: { code: resolved.code, message: resolved.message },
      };
    }

    const requestId = `ext-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const routing = {
      installationId: resolved.installationId,
      connectionGen: resolved.connectionGen,
      tabId: tabId ?? null,
      frameId: String(frameId || 'main'),
      docRev: String(docRev || ''),
    };
    const envelope = {
      type: 'request',
      version: AUTOMATION_PROTOCOL_VERSION,
      requestId,
      operation,
      routing,
      arguments: operation === 'cdp.send'
        ? { tabId, frameId: routing.frameId, docRev: routing.docRev, method, params }
        : { ...params, ...(tabId !== undefined ? { tabId } : {}) },
      timeoutMs,
    };

    try {
      const response = await dispatchCommand(resolved.installationId, envelope, {
        timeoutMs,
        signal,
        taskId,
        cancelAckTimeoutMs,
      });
      return {
        ...response,
        routing,
      };
    } catch (err) {
      const code = err?.code || ERROR_CODES.OUTCOME_UNKNOWN;
      const outcome = code === 'revoked' || err?.outcome === RESULT_OUTCOMES.REVOKED
        ? RESULT_OUTCOMES.REVOKED
        : (code === ERROR_CODES.PROFILE_OFFLINE ? RESULT_OUTCOMES.REFUSED : RESULT_OUTCOMES.OUTCOME_UNKNOWN);
      return {
        ok: false,
        outcome,
        ...(code === 'revoked' ? { code } : {}),
        ...(typeof err?.remoteQuiesced === 'boolean' ? { remoteQuiesced: err.remoteQuiesced } : {}),
        routing,
        error: { code, message: String(err?.message || err) },
      };
    }
  }

  function handleExtensionEvent(event) {
    if (!event || typeof event !== 'object') return;
    const installationId = String(event.installationId || '');
    const tabId = event.tabId ?? null;
    const reason = String(event.reason || event.event || 'revoked');
    if (event.event === 'debugger_detached') {
      if (installationId) {
        liveConnections.delete(installationId);
        rejectPendingForInstallation(installationId, {
          code: 'revoked',
          outcome: RESULT_OUTCOMES.REVOKED,
          message: `Debugger detached (${reason})`,
        });
      }
      const releasedTabs = installationId ? releaseTabLeases(installationId, null) : [];
      fireDetachRevoke({
        installationId,
        tabId,
        reason,
        source: String(event.source || 'extension'),
        releasedTabs,
      });
      return;
    }
    if (event.type === 'revoke' || event.event === 'revoke_automation') {
      if (installationId) {
        rejectPendingForInstallation(installationId, {
          code: 'revoked',
          outcome: RESULT_OUTCOMES.REVOKED,
          message: `Automation revoked (${reason})`,
        });
      }
      const releasedTabs = installationId ? releaseTabLeases(installationId, null) : [];
      fireDetachRevoke({
        installationId,
        tabId,
        reason,
        source: String(event.source || 'extension'),
        releasedTabs,
      });
    }
  }

  function listProfiles() {
    const ids = new Set([...Object.keys(state.profiles), ...liveConnections.keys()]);
    const out = [];
    for (const id of ids) {
      const paired = state.profiles[id] || null;
      const live = liveConnections.get(id) || null;
      out.push({
        installationId: id,
        alias: paired?.alias || live?.alias || '',
        paired: Boolean(paired),
        online: Boolean(live),
        isDefault: state.defaultProfileId === id,
        connectionGen: live?.connectionGen || 0,
        capabilities: live?.capabilities || null,
        tabs: live?.tabs || [],
      });
    }
    return out;
  }

  return {
    setOnboardingFlags,
    setDetachRevokeHandler,
    registerConnection,
    disconnectConnection,
    pairProfile,
    setDefaultProfile,
    unpairProfile,
    resolveProfile,
    dispatchCommand,
    handleCommandResult,
    routeCommand,
    handleExtensionEvent,
    trackTabLease,
    releaseTabLeases,
    getActiveTabLeases,
    listProfiles,
    getPendingCount: () => pendingCommands.size,
    getDefaultProfileId: () => state.defaultProfileId,
  };
}
