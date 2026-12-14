/**
 * Authenticated WebSocket client for MAGA Remote Control (`maga-remote/1`).
 * Handles challenge-response ECDSA P-256 handshake, heartbeat, backoff reconnect,
 * seq delta replay, automatic watch/unwatch tracking, and table-driven RPC methods.
 */
import { signChallengePayload } from './crypto-store.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OFFLINE_MSG = '网络已断开，等待恢复';
const DEMOTED_MSG = '设备权限已降级，请重新配对或刷新权限';
const AUTH_EXPIRED_MSG = 'Cloudflare Access 登录态已过期';
const PING_INTERVAL_MS = 30_000, INBOUND_LIVENESS_GRACE_MS = 25_000, STALE_TIMEOUT_MS = 75_000;
const HANDSHAKE_TIMEOUT_MS = 10_000, RESUME_PROBE_MS = 2_500, BASE_BACKOFF_MS = 800, MAX_BACKOFF_MS = 15_000;
const AUTH_EXPIRED_RETRY_MS = 30_000, INITIAL_SNAPSHOT_LIMIT = 40;
const CODEX_OPT_KEYS = ['model', 'effort', 'collaborationMode', 'permissionMode', 'approvalPolicy', 'sandboxPolicy'];
const CODEX_CREATE_KEYS = ['projectId', 'cwd', 'text', 'sandbox', ...CODEX_OPT_KEYS];
const CODEX_SEND_KEYS = ['sandbox', 'expectedTurnId', ...CODEX_OPT_KEYS];
const VALID_DECISIONS = new Set(['allow_once', 'deny', 'answer_question', 'cancel_question']);

const optCid = (c) => (typeof c === 'string' && UUID_RE.test(c.trim()) ? c.trim() : '');
const reqCid = (cid) => { if (!cid || !UUID_RE.test(String(cid))) throw new Error('invalid_cascade_id'); return cid; };
const reqTrim = (v, code) => { const s = typeof v === 'string' ? v.trim() : ''; if (!s) throw new Error(code); return s; };
const reqIds = (ids) => {
  const out = Array.isArray(ids) ? ids.map((s) => String(s || '').trim()).filter(Boolean) : [];
  if (!out.length) throw new Error('invalid_message_ids');
  return out;
};
const addOpt = (base, opt, skipEmpty = true) => {
  const out = { ...base };
  for (const [k, v] of Object.entries(opt)) if (skipEmpty ? v && (!Array.isArray(v) || v.length) : v !== undefined) out[k] = v;
  return out;
};
const pickOpt = (src, keys, base = {}, skipEmpty = true) => {
  const out = { ...base };
  for (const k of keys) {
    const v = src?.[k];
    if (skipEmpty ? v && (!Array.isArray(v) || v.length) : v !== undefined) out[k] = v;
  }
  return out;
};
const addArrays = (out, src, keys) => { for (const k of keys) if (Array.isArray(src?.[k]) && src[k].length) out[k] = src[k]; return out; };
const numOpt = (v, fallback, allowZero = false) => { const n = Number(v); return Number.isFinite(n) && (allowZero ? n >= 0 : n > 0) ? n : fallback; };

export function isCloudflareAuthRedirectResponse(res) {
  if (!res) return false;
  if (res.type === 'opaqueredirect') return true;
  const status = Number(res.status || 0);
  if (status >= 500 || status === 429) return false;
  if ([301, 302, 303, 307, 308].includes(status)) return true;
  if (res.redirected && /cloudflareaccess\.com|\/cdn-cgi\/access\//i.test(String(res.url || ''))) return true;
  const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
  return ct.includes('text/html') && (status === 200 || status === 401 || status === 403);
}

export function createIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

async function fetchJson(url, opts, fallbackPrefix) {
  const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin', ...opts });
  const data = await res.json().catch(() => null);
  return { res, data, fallback: `${fallbackPrefix} (HTTP ${res.status})` };
}

export async function fetchGatewayHealth() {
  const { res, data, fallback } = await fetchJson('/api/health', { method: 'GET' }, '健康检查失败');
  if (!res.ok || !data) throw new Error(data?.error || fallback);
  return data;
}

export async function completeGatewayPairing({ code, deviceName, publicKeyJwk, turboAcknowledged }) {
  const { res, data, fallback } = await fetchJson('/api/pair/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, deviceName, publicKeyJwk, turboAcknowledged: Boolean(turboAcknowledged) }),
  }, '配对失败');
  if (!res.ok || !data?.ok) {
    const err = new Error(data?.message || data?.error || fallback);
    err.code = data?.error || `http_${res.status}`;
    err.status = res.status;
    if (Number.isFinite(Number(data?.retryAfterSec)) && Number(data.retryAfterSec) > 0) err.retryAfterSec = Math.ceil(Number(data.retryAfterSec));
    throw err;
  }
  return data;
}

function normalizeDelta(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw.payload && typeof raw.payload === 'object' ? raw.payload : raw;
  return {
    seq: Number.isFinite(Number(raw.seq)) ? Number(raw.seq) : null,
    kind: src.kind || raw.kind || 'unknown',
    ts: src.ts || raw.ts || Date.now(),
    data: src.data !== undefined ? src.data : raw.data,
  };
}

function buildSidebarStateParams(keyField, nameField, errCode, opts = {}) {
  const key = String(opts[keyField] || '').trim(), name = String(opts[nameField] || '').trim();
  if (!key && !name) throw new Error(errCode);
  if (typeof opts.collapsed !== 'boolean' && typeof opts.expandedMore !== 'boolean') throw new Error('invalid_project_state');
  return {
    [keyField]: key,
    ...(name ? { [nameField]: name } : {}),
    ...(typeof opts.collapsed === 'boolean' ? { collapsed: opts.collapsed } : {}),
    ...(typeof opts.expandedMore === 'boolean' ? { expandedMore: opts.expandedMore } : {}),
  };
}

function buildGitScopeParams({ projectId = '', cascadeId = '', ...extra } = {}) {
  const pid = typeof projectId === 'string' ? projectId.trim() : '', cid = optCid(cascadeId);
  if (!pid && !cid) throw new Error('project_or_cascade_required');
  return addOpt({}, { projectId: pid, cascadeId: cid, ...extra });
}

const mkCreateProject = ({ name, folderPath, createSubdir = '', idempotencyKey } = {}) =>
  addOpt({ name, folderPath, idempotencyKey: idempotencyKey || createIdempotencyKey() }, { createSubdir });
const ikey = (o) => o?.idempotencyKey || createIdempotencyKey();

function buildRpcMethods(request) {
  const out = {};
  const add = (name, rpc, ms, build) => {
    out[name] = (...args) => {
      try {
        const params = build(...args);
        return request(rpc, params, typeof ms === 'function' ? ms(params) : ms);
      } catch (err) {
        return Promise.reject(err);
      }
    };
  };

  // Simple arg-mapped RPCs: [name, rpc, ms, key?] (undefined key => {}, string key => optional or required)
  const simple = [
    ['codexStatus', 'codex.status', 8000], ['codexEnsureStarted', 'codex.ensureStarted', 20_000],
    ['codexReconnect', 'codex.reconnect', 15_000], ['codexRestart', 'codex.restart', 20_000],
    ['codexListProjects', 'codex.projects.list', 12_000], ['codexFetchModels', 'codex.models.list', 12_000],
    ['codexWatchThread', 'codex.thread.watch', 12_000, 'threadId'], ['codexQueueList', 'codex.thread.queue.list', 8000, 'threadId'],
    ['codexForkThread', 'codex.thread.fork', 20_000, 'threadId'], ['codexDeleteThread', 'codex.thread.delete', 15_000, 'threadId'],
    ['codexCompactThread', 'codex.thread.compact', 15_000, 'threadId'], ['bindNativeWatcher', 'watcher.bind', 12_000, 'publicKeyJwk'],
    ['fetchArtifacts', 'convo.artifacts', 8000, '!cid'], ['fetchResumeState', 'convo.resumeState', 8000, '!cid'],
    ['listHostDirs', 'fs.listDirs', 8000, '?dirPath'], ['codexListHostDirs', 'codex.fs.listDirs', 8000, '?dirPath'],
    ['codexFetchInbox', 'codex.inbox.list', 10_000, '?threadId'],
  ];
  for (const [name, rpc, ms, key] of simple) {
    add(name, rpc, ms, !key ? () => ({})
      : key === '!cid' ? (cid) => ({ cascadeId: reqCid(cid) })
      : key[0] === '?' ? (v = '') => (v ? { [key.slice(1)]: v } : {})
      : (v) => ({ [key]: v }));
  }

  const specs = {
    refreshList: ['convo.list', 12_000, (includeSubagents = false) => ({ includeSubagents: Boolean(includeSubagents) })],
    sendMessage: ['convo.send', (p) => (p.media?.length ? 30_000 : 25_000), (cascadeId, text = '', o = {}) => {
      reqCid(cascadeId);
      const cleanText = typeof text === 'string' ? text : '';
      const cleanUri = typeof o.approvedArtifactUri === 'string' ? o.approvedArtifactUri.trim() : '';
      const cleanMedia = Array.isArray(o.media)
        ? o.media.filter((m) => m && typeof m.dataBase64 === 'string' && typeof m.mimeType === 'string').slice(0, 12)
            .map((m) => ({ name: String(m.name || 'remote-image.png').slice(0, 128), mimeType: String(m.mimeType), dataBase64: String(m.dataBase64) }))
        : [];
      if (!cleanText.trim() && !cleanMedia.length && !cleanUri) throw new Error('empty_message');
      const sendMode = ['queue', 'steer', 'auto'].includes(o.sendMode) ? o.sendMode : '';
      return addOpt({ cascadeId, text: cleanText, idempotencyKey: ikey(o), turboWriteConfirmed: Boolean(o.turboWriteConfirmed) }, { media: cleanMedia, sendMode, approvedArtifactUri: cleanUri });
    }],
    updateQueuedMessage: ['convo.queue.update', 18_000, (cascadeId, messageId, text = '', o = {}) => {
      reqCid(cascadeId);
      const mid = reqTrim(messageId, 'invalid_message_id'), cleanText = typeof text === 'string' ? text : '';
      if (!cleanText.trim() && !o.imageEdit) throw new Error('empty_message');
      return { cascadeId, messageId: mid, text: cleanText, imageEdit: o.imageEdit, replaceFiles: o.replaceFiles, turboWriteConfirmed: Boolean(o.turboWriteConfirmed), idempotencyKey: ikey(o) };
    }],
    deleteQueuedMessage: ['convo.queue.delete', 15_000, (cid, mid, o = {}) => ({ cascadeId: reqCid(cid), messageId: reqTrim(mid, 'invalid_message_id'), idempotencyKey: ikey(o) })],
    reorderQueuedMessages: ['convo.queue.reorder', 15_000, (cid, ids, o = {}) => ({ cascadeId: reqCid(cid), messageIds: reqIds(ids), idempotencyKey: ikey(o) })],
    sendQueuedMessageNow: ['convo.queue.sendNow', 20_000, (cid, mid, o = {}) =>
      addOpt({ cascadeId: reqCid(cid), messageId: reqTrim(mid, 'invalid_message_id'), turboWriteConfirmed: Boolean(o.turboWriteConfirmed), idempotencyKey: ikey(o) }, { text: typeof o.text === 'string' ? o.text : '' })],
    mergeSendQueuedMessages: ['convo.queue.mergeSend', 22_000, (cid, ids, o = {}) => {
      const ov = o.textOverrides && typeof o.textOverrides === 'object' && Object.keys(o.textOverrides).length ? { textOverrides: o.textOverrides } : {};
      return { cascadeId: reqCid(cid), messageIds: reqIds(ids), ...ov, turboWriteConfirmed: Boolean(o.turboWriteConfirmed), idempotencyKey: ikey(o) };
    }],
    fetchModels: ['models.list', 8000, (cid = '') => { const c = optCid(cid); return c ? { cascadeId: c } : {}; }],
    selectModel: ['models.select', 12_000, ({ cascadeId = '', model, plannerModel = null, customLabel = '', idempotencyKey = createIdempotencyKey() } = {}) => {
      if (model === undefined || model === null || model === '') throw new Error('invalid_model');
      return {
        ...addOpt({ model, idempotencyKey }, { cascadeId: optCid(cascadeId), customLabel: customLabel ? String(customLabel) : '' }),
        ...(plannerModel !== undefined && plannerModel !== null && plannerModel !== '' ? { plannerModel } : {}),
      };
    }],
    approveWaitingStep: ['convo.approve', 22_000, (cid, { stepIndex, waitingStepHash, decision, answers = null, idempotencyKey = createIdempotencyKey() } = {}) => {
      reqCid(cid);
      if (!VALID_DECISIONS.has(decision)) throw new Error('invalid_decision');
      return { cascadeId: cid, stepIndex, waitingStepHash, decision, idempotencyKey, ...(decision === 'answer_question' && Array.isArray(answers) ? { answers } : {}) };
    }],
    cancelConversation: ['convo.cancel', 18_000, (cid, o = {}) => ({ cascadeId: reqCid(cid), killBackgroundTasks: Boolean(o.killBackgroundTasks), idempotencyKey: ikey(o) })],
    fetchStudioOverview: ['studio.overview', 10_000, (cid = '', { force = false } = {}) => addOpt({}, { cascadeId: optCid(cid), force: Boolean(force) })],
    fetchDecisionInbox: ['studio.inbox', 10_000, ({ projectId = '' } = {}) => { const pid = typeof projectId === 'string' ? projectId.trim() : ''; return pid ? { projectId: pid } : {}; }],
    fetchInboxHistory: ['inbox.history.list', 10_000, (engine, projectId = '', before = null) => ({ engine, projectId, before })],
    clearInboxHistory: ['inbox.history.clear', 10_000, (engine, projectId = '') => ({ engine, projectId, confirm: true })],
    readArtifact: ['convo.artifactRead', 10_000, (cid, fn) => ({ cascadeId: reqCid(cid), fileName: reqTrim(fn, 'invalid_artifact_name') })],
    fetchReceipt: ['convo.receipt', 12_000, (cid, { projectId = '', lang = 'zh' } = {}) =>
      addOpt({ cascadeId: reqCid(cid) }, { projectId: typeof projectId === 'string' ? projectId.trim() : '', lang })],
    fetchProjectGitStatus: ['project.gitStatus', 10_000, (o = {}) => buildGitScopeParams(o)],
    fetchProjectGitDiff: ['project.gitDiff', 12_000, ({ filePath = '', commitHash = '', ...rest } = {}) =>
      buildGitScopeParams({ ...rest, filePath: filePath ? String(filePath).trim() : '', commitHash: commitHash ? String(commitHash).trim() : '' })],
    resumeConversation: ['convo.resume', 25_000, (cid, o = {}) => {
      reqCid(cid);
      if (!Number.isInteger(o.expectedLastIdx) || o.expectedLastIdx < 0) throw new Error('invalid_expected_last_idx');
      return { cascadeId: cid, expectedLastIdx: o.expectedLastIdx, turboWriteConfirmed: Boolean(o.turboWriteConfirmed), idempotencyKey: ikey(o) };
    }],
    compactConversation: ['convo.compact', 18_000, (cid, o = {}) => ({ cascadeId: reqCid(cid), idempotencyKey: ikey(o) })],
    dismissOpusProposal: ['opus.dismiss', 12_000, (cid, proposalId, o = {}) => {
      reqCid(cid);
      if (!proposalId || typeof proposalId !== 'string') throw new Error('invalid_proposal_id');
      return addOpt({ cascadeId: cid, proposalId, idempotencyKey: ikey(o) }, { ts: Number.isFinite(Number(o.ts)) && Number(o.ts) > 0 ? Number(o.ts) : 0 });
    }],
    createConversation: ['convo.create', 20_000, ({ projectId = '', text = '', idempotencyKey = '', turboWriteConfirmed = false } = {}) => {
      if (!text || !String(text).trim()) throw new Error('invalid_text_length');
      return addOpt({ text: String(text), idempotencyKey: idempotencyKey || `create-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`, turboWriteConfirmed: Boolean(turboWriteConfirmed) }, { projectId: projectId ? String(projectId) : '' });
    }],
    annotateConversation: ['convo.annotate', 10_000, (cid, patch, o = {}) => {
      reqCid(cid);
      if (!patch || typeof patch !== 'object') throw new Error('invalid_annotation_patch');
      return { cascadeId: cid, patch, idempotencyKey: ikey(o) };
    }],
    setProjectSidebarState: ['convo.project.state', 10_000, (o) => buildSidebarStateParams('projectKey', 'projectName', 'invalid_project_key', o)],
    createProject: ['project.create', 12_000, mkCreateProject],
    requestDownloadTicket: ['file.downloadTicket', 8000, ({ cascadeId = '', filePath, provider = '', inline = false } = {}) => addOpt({ filePath }, { cascadeId, provider, inline: Boolean(inline) })],
    requestUploadTicket: ['file.uploadTicket', 8000, ({ cascadeId, fileName, mimeType = '', sizeBytes, provider = '' } = {}) => addOpt({ cascadeId, fileName, mimeType, sizeBytes }, { provider })],
    codexCreateProject: ['codex.project.create', 70_000, mkCreateProject],
    codexSetProjectSidebarState: ['codex.project.state', 10_000, (o) => buildSidebarStateParams('projectId', 'projectLabel', 'invalid_project_id', o)],
    codexListThreads: ['codex.threads.list', 15_000, ({ projectId = '', archived = false, searchTerm = '', cursor = '', limit = 50 } = {}) => addOpt({ limit }, { projectId, archived: Boolean(archived), searchTerm, cursor })],
    codexCreateThread: ['codex.thread.create', 25_000, (o = {}) => addArrays(pickOpt(o, CODEX_CREATE_KEYS, { idempotencyKey: ikey(o) }), o, ['media', 'uploadedFiles'])],
    codexFetchSnapshot: ['codex.thread.snapshot', 20_000, (threadId, { cursor = '', limit = 15 } = {}) => addOpt({ threadId, limit }, { cursor })],
    codexSendMessage: ['codex.thread.send', 38_000, (o = {}) => addArrays(
      pickOpt(o, CODEX_SEND_KEYS, addOpt({ threadId: o.threadId, text: o.text ?? '', sendMode: o.sendMode ?? 'auto', clientUserMessageId: o.clientUserMessageId || createIdempotencyKey() }, { forceIgnoreDesktopDraft: Boolean(o.forceIgnoreDesktopDraft) })),
      o, ['media', 'uploadedFiles']
    )],
    codexInterruptTurn: ['codex.thread.interrupt', 12_000, (threadId, turnId = '') => addOpt({ threadId }, { turnId })],
    codexQueueUpdate: ['codex.thread.queue.update', 22_000, (threadId, queuedSubmissionId, text, { imageEdit, replaceFiles } = {}) => ({ threadId, queuedSubmissionId, text, imageEdit, replaceFiles })],
    codexQueueDelete: ['codex.thread.queue.delete', 10_000, (threadId, queuedSubmissionId) => ({ threadId, queuedSubmissionId })],
    codexQueueReorder: ['codex.thread.queue.reorder', 10_000, (threadId, queuedSubmissionIds) => ({ threadId, queuedSubmissionIds })],
    codexQueueStart: ['codex.thread.queue.start', 12_000, (threadId, queuedSubmissionId = '') => addOpt({ threadId }, { queuedSubmissionId })],
    codexQueueSteer: ['codex.thread.queue.steer', 28_000, (threadId, queuedSubmissionId, { expectedTurnId = '', text } = {}) => addOpt({ threadId, queuedSubmissionId }, { expectedTurnId, text })],
    codexQueueMergeSend: ['codex.thread.queue.mergeSend', 60_000, (threadId, queuedSubmissionIds, { textOverrides = null } = {}) => ({
      threadId, queuedSubmissionIds: Array.isArray(queuedSubmissionIds) ? queuedSubmissionIds : [],
      ...(textOverrides && typeof textOverrides === 'object' && Object.keys(textOverrides).length ? { textOverrides } : {}),
    })],
    codexUpdateSettings: ['codex.thread.settings', 10_000, (o = {}) => pickOpt(o, CODEX_OPT_KEYS, { threadId: o.threadId })],
    codexAnnotateThread: ['codex.thread.annotate', 10_000, (threadId, patch = {}) => ({ threadId, ...patch })],
    codexRespondInbox: ['codex.inbox.respond', 15_000, (o = {}) => pickOpt(o, ['answers', 'decision', 'permissions', 'scope'], { requestId: o.requestId, threadId: o.threadId, itemId: o.itemId }, false)],
    codexFetchOverview: ['codex.overview', 15_000, ({ force = false } = {}) => (force ? { force: true } : {})],
    codexFetchGitStatus: ['codex.gitStatus', 10_000, (o = {}) => pickOpt(o, ['projectId', 'threadId'])],
    codexFetchGitDiff: ['codex.gitDiff', 12_000, (o = {}) => pickOpt(o, ['projectId', 'threadId', 'filePath', 'commitHash'])],
  };
  for (const [name, [rpc, ms, build]] of Object.entries(specs)) add(name, rpc, ms, build);
  return out;
}

export function createRemoteWsClient(identity, handlers = {}) {
  const pingIntervalMs = numOpt(handlers.pingIntervalMs, PING_INTERVAL_MS);
  const inboundGraceMs = numOpt(handlers.inboundGraceMs, INBOUND_LIVENESS_GRACE_MS, true);
  const staleTimeoutMs = numOpt(handlers.staleTimeoutMs, STALE_TIMEOUT_MS);
  const resumeProbeMs = numOpt(handlers.resumeProbeMs, RESUME_PROBE_MS);

  let ws = null, connectInFlight = false, disposed = false, connected = false;
  let reconnectTimer = null, pingTimer = null, handshakeTimer = null, activeProbe = null;
  let attempt = 0, nonceRetryCount = 0, lastHandshakeError = '', networkSwitchGen = 0;
  let lastSeq = 0, lastEpoch = '', lastActivityAt = 0, lastInboundAt = 0, lastPingSentAt = 0, lastRttMs = null;
  let networkOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  let lastTransport = '', desiredWatchId = null, activeWatchId = null;
  let connectionGeneration = 0, snapshotRequestSerial = 0, resyncDispatchedForGen = -1, reqSeq = 0;
  let selectionGeneration = Number.isInteger(handlers.initialSelectionGeneration) && handlers.initialSelectionGeneration >= 0 ? handlers.initialSelectionGeneration : 0;
  const acceptedHeadSerialByCid = new Map(), pending = new Map();

  const safeCall = (fn, ...args) => { try { fn?.(...args); } catch {} };
  const closeWs = (sock, code, reason) => { try { sock?.close(code, reason); } catch {} };
  const emitStatus = (status, detail = '') => safeCall(handlers.onStatus, status, detail);
  const emitRtt = (rttMs) => { lastRttMs = rttMs; safeCall(handlers.onRtt, rttMs); };
  const clearHandshakeTimer = () => { if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; } };
  const clearReconnectTimer = () => { if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; } };
  const clearActiveProbe = (expectedGen = null) => {
    if (activeProbe && (expectedGen === null || activeProbe.generation === expectedGen)) { clearTimeout(activeProbe.timer); activeProbe = null; }
  };
  const clearTimers = () => { clearReconnectTimer(); if (pingTimer) { clearInterval(pingTimer); pingTimer = null; } clearHandshakeTimer(); clearActiveProbe(); };
  const rejectAllPending = (reason) => { for (const [reqId, item] of pending.entries()) { clearTimeout(item.timer); item.reject(new Error(reason)); pending.delete(reqId); } };
  const sendJson = (obj) => (!ws || ws.readyState !== WebSocket.OPEN ? false : (ws.send(JSON.stringify(obj)), true));
  const sendPing = () => sendJson({ type: 'ping', ts: (lastPingSentAt = Date.now()) });

  const ensureLivenessProbe = ({ closeReason = 'resume_probe_timeout' } = {}) => {
    if (disposed || !ws || ws.readyState !== WebSocket.OPEN) return false;
    const targetSocket = ws, targetGen = connectionGeneration;
    if (activeProbe && activeProbe.generation === targetGen && activeProbe.socket === targetSocket) {
      if (closeReason === 'network_lost' || closeReason === 'network_switch') activeProbe.closeReason = closeReason;
      return false;
    }
    clearActiveProbe();
    if (!sendPing()) return false;
    const probe = { generation: targetGen, socket: targetSocket, closeReason, timer: null };
    probe.timer = setTimeout(() => {
      if (disposed || activeProbe !== probe || probe.generation !== connectionGeneration || ws !== probe.socket || probe.socket.readyState !== WebSocket.OPEN) return;
      activeProbe = null;
      closeWs(probe.socket, 4000, probe.closeReason);
    }, resumeProbeMs);
    activeProbe = probe;
    return true;
  };

  const startHeartbeat = (socketGeneration = connectionGeneration) => {
    if (pingTimer) clearInterval(pingTimer);
    lastActivityAt = Date.now();
    pingTimer = setInterval(() => {
      if (disposed || !ws || ws.readyState !== WebSocket.OPEN || socketGeneration !== connectionGeneration) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const nowMs = Date.now();
      if (nowMs - lastActivityAt > staleTimeoutMs) { closeWs(ws, 4000, 'heartbeat_timeout'); return; }
      if (activeProbe && activeProbe.generation === socketGeneration) return;
      if (lastInboundAt > 0 && nowMs - lastInboundAt < inboundGraceMs) return;
      sendPing();
    }, pingIntervalMs);
  };

  const scheduleReconnect = (overrideDelayMs = null, detail = '') => {
    if (disposed) return;
    clearReconnectTimer();
    const delay = overrideDelayMs !== null
      ? overrideDelayMs
      : Math.min(MAX_BACKOFF_MS, Math.round(BASE_BACKOFF_MS * Math.pow(1.7, attempt) * (0.85 + Math.random() * 0.3)));
    attempt += 1;
    emitStatus('reconnecting', detail || `${Math.max(1, Math.round(delay / 1000))}s 后重连`);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, delay);
  };

  const request = (method, params = {}, timeoutMs = 12_000) =>
    new Promise((resolve, reject) => {
      if (disposed) return reject(new Error('client_disposed'));
      if (!ws || ws.readyState !== WebSocket.OPEN || !connected) return reject(new Error('ws_not_connected'));
      const reqId = `r${Date.now().toString(36)}-${++reqSeq}`;
      const timer = setTimeout(() => { pending.delete(reqId); reject(new Error(`请求超时: ${method}`)); }, timeoutMs);
      pending.set(reqId, { resolve, reject, timer });
      if (!sendJson({ type: 'req', reqId, method, params })) { clearTimeout(timer); pending.delete(reqId); reject(new Error('ws_send_failed')); }
    });

  const isSnapshotCascadeMatching = (requestedCid, snap) =>
    Boolean(snap && typeof snap === 'object' && (!snap.cascadeId || typeof snap.cascadeId !== 'string' || !snap.cascadeId.trim() || snap.cascadeId.trim() === requestedCid));

  const nextHeadSnapshotMeta = (cid, selGen = selectionGeneration) => ({
    connectionGeneration, selectionGeneration: selGen, requestSerial: ++snapshotRequestSerial, requestedCid: cid,
  });

  const isHeadSnapshotValid = (meta, snap, { requireDesiredWatch = false } = {}) =>
    !disposed && isSnapshotCascadeMatching(meta.requestedCid, snap) &&
    meta.connectionGeneration === connectionGeneration && meta.selectionGeneration === selectionGeneration &&
    (!requireDesiredWatch || desiredWatchId === meta.requestedCid) &&
    meta.requestSerial > (acceptedHeadSerialByCid.get(meta.requestedCid) || 0);

  const triggerBoundedResync = (msg, source) => {
    if (disposed || !connected || resyncDispatchedForGen === connectionGeneration) return;
    resyncDispatchedForGen = connectionGeneration;
    const info = { reason: 'welcome_buffer_overflow', source, epoch: lastEpoch, seq: lastSeq, droppedFrames: Number(msg?.droppedFrames || 0), connectionGeneration };
    if (typeof handlers.onResyncRequired === 'function') safeCall(handlers.onResyncRequired, info);
    else if (typeof handlers.onEpochReset === 'function') safeCall(handlers.onEpochReset, lastEpoch);
  };

  const fetchWatchedHead = async (cid, selGen, onMeta = null) => {
    const meta = nextHeadSnapshotMeta(cid, selGen);
    safeCall(onMeta, meta);
    activeWatchId = cid;
    const snapPromise = request('convo.snapshot', { cascadeId: cid, limit: INITIAL_SNAPSHOT_LIMIT });
    request('convo.watch', { cascadeId: cid, watch: true }).catch(() => {});
    const snap = await snapPromise;
    if (!isHeadSnapshotValid(meta, snap, { requireDesiredWatch: true })) return { meta, snap: null };
    acceptedHeadSerialByCid.set(cid, meta.requestSerial);
    return { meta, snap };
  };

  const syncWatchOnServer = async () => {
    if (!desiredWatchId || !UUID_RE.test(desiredWatchId) || !connected) return;
    const cid = desiredWatchId;
    let meta = null, applied = false, error = null;
    try {
      const res = await fetchWatchedHead(cid, selectionGeneration, (m) => { meta = m; });
      if (res.snap) { applied = true; handlers.onSnapshot?.(cid, res.snap, res.meta); }
    } catch (err) {
      error = err;
      if (disposed || !meta || meta.connectionGeneration !== connectionGeneration || meta.selectionGeneration !== selectionGeneration || desiredWatchId !== cid) return;
      handlers.onError?.(err);
    } finally {
      if (meta) safeCall(handlers.onWatchSyncSettled, cid, meta, { applied, error });
    }
  };

  const markConnected = (socketGeneration, pingNow = false) => {
    connected = true; attempt = 0; nonceRetryCount = 0; lastHandshakeError = '';
    startHeartbeat(socketGeneration);
    if (pingNow) sendPing();
    emitStatus('connected', '');
  };

  const handleMessage = (rawData, socketGeneration = connectionGeneration) => {
    if (disposed || socketGeneration !== connectionGeneration) return;
    lastInboundAt = lastActivityAt = Date.now();
    clearActiveProbe(socketGeneration);
    let msg = null;
    try { msg = JSON.parse(String(rawData || '')); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const t = msg.type;
    if (t === 'ping') return void sendJson({ type: 'pong', ts: msg.ts || Date.now() });
    if (t === 'pong') {
      const sentAt = Number(msg.ts) || lastPingSentAt, rtt = sentAt > 0 ? Math.max(1, Date.now() - sentAt) : 0;
      if (rtt > 0 && rtt < 60_000) emitRtt(rtt);
      return;
    }
    if (t === 'res') {
      const entry = pending.get(msg.reqId);
      if (!entry) return;
      clearTimeout(entry.timer); pending.delete(msg.reqId);
      if (msg.ok) return entry.resolve(msg.result);
      const rawErr = msg.error, hasVal = (v) => v !== undefined && v !== null && v !== '';
      const errDetail = hasVal(msg.detail) ? msg.detail : (rawErr && typeof rawErr === 'object' && hasVal(rawErr.detail) ? rawErr.detail : undefined);
      const err = new Error(rawErr?.message || rawErr || '请求失败');
      err.code = rawErr?.code || (typeof rawErr === 'string' && rawErr.includes(':') ? rawErr.split(':')[0].trim() : rawErr);
      if (errDetail !== undefined) err.detail = errDetail;
      if (rawErr && typeof rawErr === 'object') err.data = errDetail !== undefined && rawErr.detail === undefined ? { ...rawErr, detail: errDetail } : rawErr;
      else if (errDetail !== undefined) err.data = { detail: errDetail };
      return entry.reject(err);
    }
    if (t === 'role_changed') {
      const nextRole = typeof msg.role === 'string' ? msg.role.trim() : '';
      if (nextRole) handlers.onRoleChanged?.(nextRole);
      return;
    }
    if (t === 'welcome') {
      clearHandshakeTimer();
      if (typeof msg.epoch === 'string') lastEpoch = msg.epoch;
      if (Number.isFinite(Number(msg.seq))) lastSeq = Number(msg.seq);
      markConnected(socketGeneration, true);
      handlers.onWelcome?.(msg);
      if (desiredWatchId) syncWatchOnServer();
      if (msg.overflow || msg.resyncRequired) triggerBoundedResync(msg, 'welcome');
      return;
    }
    if (t === 'deltas' || t === 'delta') {
      const msgEpoch = typeof msg.epoch === 'string' ? msg.epoch : '', isBatch = t === 'deltas';
      if (msgEpoch && lastEpoch && msgEpoch !== lastEpoch) {
        lastEpoch = msgEpoch; lastSeq = isBatch && Number.isFinite(Number(msg.seq)) ? Number(msg.seq) : 0;
        if (connected) handlers.onEpochReset?.(msgEpoch);
      } else {
        if (msgEpoch) lastEpoch = msgEpoch;
        if (isBatch && Number.isFinite(Number(msg.seq))) lastSeq = Number(msg.seq);
      }
      if (!isBatch) {
        const norm = normalizeDelta(msg);
        if (norm) { if (norm.seq !== null && norm.seq > lastSeq && (!msgEpoch || msgEpoch === lastEpoch)) lastSeq = norm.seq; handlers.onDelta?.(norm); }
        return;
      }
      const wasConnected = connected;
      if (!connected) { markConnected(socketGeneration, false); if (desiredWatchId) syncWatchOnServer(); }
      if (msg.health && typeof msg.health === 'object') handlers.onHealth?.(msg.health);
      for (const item of Array.isArray(msg.items) ? msg.items : []) {
        const norm = normalizeDelta(item);
        if (norm) { if (norm.seq !== null && norm.seq > lastSeq) lastSeq = norm.seq; handlers.onDelta?.(norm); }
      }
      if (msg.overflow || msg.resyncRequired) { if (wasConnected && desiredWatchId) syncWatchOnServer(); triggerBoundedResync(msg, 'deltas'); }
      if (!wasConnected) handlers.onDeltasReconnect?.(msg);
      return;
    }
    if (t === 'error') {
      const code = String(msg.error || msg.code || '');
      if (!connected) lastHandshakeError = code;
      if (/revoked|unknown_device|fingerprint|demoted/i.test(code)) {
        disposed = true; clearTimers();
        emitStatus('revoked', code === 'device_role_demoted' ? DEMOTED_MSG : code === 'device_revoked' ? '设备已被吊销' : msg.message || code);
        closeWs(ws, code === 'device_role_demoted' ? 4003 : 4001, code);
        return;
      }
      handlers.onError?.(new Error(msg.message || code || '网关错误'));
    }
  };

  async function connect() {
    if (disposed || connectInFlight || (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN))) return;
    if (!networkOnline) { emitStatus('offline', OFFLINE_MSG); return; }
    connectInFlight = true; connected = false; lastHandshakeError = '';
    const startSwitchGen = networkSwitchGen;
    emitStatus(attempt === 0 ? 'connecting' : 'reconnecting', '');
    const failWith = (st, msg, delay, detail) => { emitStatus(st, msg); scheduleReconnect(delay, detail); };

    try {
      let challenge = null;
      try {
        const res = await fetch('/api/auth/challenge', { method: 'GET', cache: 'no-store', credentials: 'same-origin', redirect: 'manual' });
        if (isCloudflareAuthRedirectResponse(res)) return failWith('auth_expired', AUTH_EXPIRED_MSG, AUTH_EXPIRED_RETRY_MS, '等待重新登录');
        if (res.status >= 500) return failWith('reconnecting', `服务部署或重启中 (HTTP ${res.status})，正在自动重连…`, 2_000, `服务重启中 (HTTP ${res.status})`);
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.nonce) {
          if (res.status === 401 || res.status === 403) {
            if (!data || !data.error || /access|login|cloudflare/i.test(String(data.error))) return failWith('auth_expired', AUTH_EXPIRED_MSG, AUTH_EXPIRED_RETRY_MS, '等待重新登录');
            return failWith('error', data?.error || `鉴权拒绝 (HTTP ${res.status})`, 8_000, '等待认证恢复');
          }
          if (res.status === 429) return failWith('error', '鉴权失败次数过多，已暂时锁定', 20_000, '已限流，20s 后重试');
          throw new Error(data?.error || `获取 challenge 失败 (HTTP ${res.status})`);
        }
        challenge = data;
      } catch (err) {
        handlers.onError?.(err);
        if (!networkOnline) emitStatus('offline', OFFLINE_MSG);
        else scheduleReconnect(null, String(err?.message || '网络不可达'));
        return;
      }

      let signature = '';
      const helloSeq = lastEpoch ? lastSeq : 0, helloEpoch = lastEpoch || '';
      try {
        signature = await signChallengePayload({ privateKey: identity.privateKey, nonce: challenge.nonce, deviceId: identity.deviceId, lastSeq: helloSeq, lastEpoch: helloEpoch });
      } catch (err) {
        disposed = true; emitStatus('revoked', String(err?.message || '设备签名失败')); return;
      }
      if (disposed) return;
      if (networkSwitchGen !== startSwitchGen) { scheduleReconnect(200, '网络切换，刷新鉴权凭证'); return; }

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socketGeneration = ++connectionGeneration;
      clearActiveProbe(); lastInboundAt = 0;
      const socket = new WebSocket(`${proto}//${window.location.host}/ws`);
      ws = socket;
      clearHandshakeTimer();
      handshakeTimer = setTimeout(() => {
        handshakeTimer = null;
        if (!disposed && ws === socket && socketGeneration === connectionGeneration && !connected) closeWs(socket, 4000, 'handshake_timeout');
      }, HANDSHAKE_TIMEOUT_MS);

      const isCurrent = () => ws === socket && socketGeneration === connectionGeneration;
      socket.addEventListener('open', () => {
        if (!isCurrent() || disposed) return;
        lastActivityAt = Date.now();
        sendJson({ type: 'hello', protocol: 'maga-remote/1', deviceId: identity.deviceId, nonce: challenge.nonce, signature, lastSeq: helloSeq, lastEpoch: helloEpoch });
      });
      socket.addEventListener('message', (ev) => { if (isCurrent() && !disposed) handleMessage(ev.data, socketGeneration); });
      socket.addEventListener('close', (ev) => {
        if (!isCurrent()) return;
        connectionGeneration += 1; ws = null; connected = false; activeWatchId = null;
        if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
        clearHandshakeTimer(); clearActiveProbe(); rejectAllPending('connection_closed');
        if (disposed) return;

        const reason = String(ev.reason || '');
        if ((ev.code === 4001 && !/timeout|nonce/i.test(reason)) || [4003, 4401, 4403].includes(ev.code) || /revoked|unknown_device|fingerprint/i.test(reason)) {
          disposed = true;
          emitStatus('revoked', ev.code === 4003 || reason === 'device_role_demoted' ? DEMOTED_MSG : reason === 'device_revoked' || ev.code === 4001 ? '设备已被吊销，请重新配对' : reason || '设备已吊销或网关身份已变更');
          return;
        }
        if (!networkOnline) { emitStatus('offline', OFFLINE_MSG); return; }
        if (reason === 'resume_probe_timeout' || reason === 'network_switch') { attempt = 0; nonceRetryCount = 0; scheduleReconnect(200, '网络切换恢复中'); return; }
        if (reason === 'invalid_or_expired_nonce' || (ev.code === 1008 && (!reason || /nonce/i.test(reason) || lastHandshakeError === 'invalid_or_expired_nonce'))) {
          if (nonceRetryCount < 1) { nonceRetryCount += 1; attempt = 0; scheduleReconnect(250, '鉴权凭证已刷新，正在重试'); }
          else scheduleReconnect(Math.min(MAX_BACKOFF_MS, Math.max(1500, BASE_BACKOFF_MS * Math.pow(2, attempt))), '鉴权重试中');
          return;
        }
        scheduleReconnect(null, reason || `连接已断开 (${ev.code || 1006})`);
      });
      socket.addEventListener('error', () => {});
    } finally {
      connectInFlight = false;
    }
  }

  const probeOrReconnect = ({ forceProbe = false, closeReason = 'resume_probe_timeout' } = {}) => {
    if (disposed) return;
    if (!networkOnline) { emitStatus('offline', OFFLINE_MSG); return; }
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      if (connectInFlight) return;
      attempt = 0; clearReconnectTimer(); connect(); return;
    }
    if (ws.readyState === WebSocket.CONNECTING) { if (forceProbe) closeWs(ws, 4000, closeReason); return; }
    if (ws.readyState === WebSocket.OPEN && connected) ensureLivenessProbe({ closeReason });
  };

  const onVisibilityOrOnline = () => {
    if (disposed || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
    networkOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    probeOrReconnect({ forceProbe: false });
  };

  const handleNetworkChange = ({ online = true, transport = '' } = {}) => {
    if (disposed) return;
    const nextOnline = Boolean(online), nextTransport = String(transport || '').trim();
    const wasOffline = !networkOnline, transportChanged = Boolean(nextTransport && lastTransport && nextTransport !== lastTransport);
    networkOnline = nextOnline;
    if (nextTransport) lastTransport = nextTransport;
    if (!nextOnline) {
      clearReconnectTimer();
      if (!connected) emitStatus('offline', OFFLINE_MSG);
      else if (ws && ws.readyState === WebSocket.OPEN) ensureLivenessProbe({ closeReason: 'network_lost' });
      return;
    }
    if (wasOffline || transportChanged || !connected) {
      if (wasOffline || transportChanged) { networkSwitchGen += 1; nonceRetryCount = 0; }
      probeOrReconnect({ forceProbe: wasOffline || transportChanged, closeReason: 'network_switch' });
    }
  };

  const handleNativeResume = () => { if (!disposed) { networkOnline = true; probeOrReconnect({ forceProbe: false, closeReason: 'resume_probe_timeout' }); } };
  const onBrowserOffline = () => handleNetworkChange({ online: false });

  if (typeof window !== 'undefined') {
    for (const ev of ['online', 'pageshow', 'focus']) window.addEventListener(ev, onVisibilityOrOnline);
    window.addEventListener('offline', onBrowserOffline);
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityOrOnline);

  async function watchConversation(cascadeId, opts = {}) {
    const nextId = cascadeId && UUID_RE.test(cascadeId) ? cascadeId : null;
    const prevId = activeWatchId;
    const explicitSelGen = Number.isInteger(opts?.selectionGeneration) ? opts.selectionGeneration : null;
    selectionGeneration = explicitSelGen !== null && explicitSelGen > selectionGeneration ? explicitSelGen : selectionGeneration + 1;
    desiredWatchId = nextId;
    if (prevId && prevId !== nextId && connected) { activeWatchId = null; request('convo.watch', { cascadeId: prevId, watch: false }).catch(() => {}); }
    if (!nextId || !connected) return null;
    return (await fetchWatchedHead(nextId, selectionGeneration, opts?.onMeta)).snap;
  }

  async function fetchSnapshot(cascadeId, opts = {}) {
    reqCid(cascadeId);
    const isPagination = Number.isInteger(opts?.beforeIdx) && opts.beforeIdx >= 0;
    const params = { cascadeId, ...(isPagination ? { beforeIdx: opts.beforeIdx } : {}), ...(Number.isInteger(opts?.limit) && opts.limit >= 10 && opts.limit <= 200 ? { limit: opts.limit } : {}) };
    const meta = isPagination ? { connectionGeneration, selectionGeneration, requestSerial: null, requestedCid: cascadeId, isPagination: true } : nextHeadSnapshotMeta(cascadeId, selectionGeneration);
    safeCall(opts?.onMeta, meta);
    const snap = await request('convo.snapshot', params);
    if (disposed || meta.connectionGeneration !== connectionGeneration || !isSnapshotCascadeMatching(cascadeId, snap)) return null;
    if (!isPagination && opts?.trackHead) {
      if (meta.selectionGeneration !== selectionGeneration || meta.requestSerial <= (acceptedHeadSerialByCid.get(cascadeId) || 0)) return null;
      acceptedHeadSerialByCid.set(cascadeId, meta.requestSerial);
    }
    return snap;
  }

  function dispose() {
    disposed = true; connectionGeneration += 1; clearTimers(); rejectAllPending('disposed');
    if (typeof window !== 'undefined') {
      for (const ev of ['online', 'pageshow', 'focus']) window.removeEventListener(ev, onVisibilityOrOnline);
      window.removeEventListener('offline', onBrowserOffline);
    }
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityOrOnline);
    if (ws) {
      if (activeWatchId && connected) { try { sendJson({ type: 'req', reqId: `unwatch-${Date.now()}`, method: 'convo.watch', params: { cascadeId: activeWatchId, watch: false } }); } catch {} }
      closeWs(ws, 1000, 'client_dispose'); ws = null;
    }
    connected = false; emitStatus('disconnected', '');
  }

  connect();

  return {
    request, watchConversation, fetchSnapshot, ...buildRpcMethods(request),
    handleNetworkChange, handleNativeResume,
    getStats: () => ({
      connected, lastRttMs, lastSeq, lastInboundAt, attempt, networkOnline, lastTransport,
      connectionGeneration, selectionGeneration, snapshotRequestSerial,
      probeInFlight: Boolean(activeProbe && activeProbe.generation === connectionGeneration),
    }),
    reconnectNow: () => {
      if (disposed) return;
      networkOnline = true; attempt = 0; nonceRetryCount = 0; clearReconnectTimer();
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) { closeWs(ws, 4000, 'network_switch'); return; }
      connect();
    },
    dispose,
  };
}
