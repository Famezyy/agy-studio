import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { killProcessTree, resolveCodexSpawnSpec } from '../../core/shared/codex-process.mjs';
import { isMissionPathAllowed, normalizeMissionPath } from './mission-predicate.mjs';

const MAX_SPRINT_MS = 5_400_000;
const APP_SERVER = ['app-server', '--stdio'];

function unquotePath(raw) {
  if (!raw.startsWith('"')) return raw;
  // Git quotes non-ASCII bytes with octal escapes, sometimes in the same
  // name as ordinary C escapes for tabs, quotes and backslashes.
  const decoded = raw.replace(/(?:\\[0-3][0-7]{2})+/g, (bytes) =>
    Buffer.from(bytes.split('\\').slice(1).map((oct) => parseInt(oct, 8))).toString('utf8'));
  try { return JSON.parse(decoded); } catch { return ''; }
}

function diffPaths(diffText) {
  const paths = new Set();
  function add(raw) {
    const name = unquotePath(raw);
    if (name !== '/dev/null') paths.add(normalizeMissionPath(name.replace(/^[ab]\//, '')));
  }
  let oldRem = 0;
  let newRem = 0;
  for (const line of String(diffText ?? '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      oldRem = 0;
      newRem = 0;
      const header = line.slice(11);
      const pair = header.match(/^("(?:\\.|[^"\\])*"|.+?)\s+("(?:\\.|[^"\\])*"|b\/.+|\/dev\/null)$/)
        || header.match(/^(\S+)\s+(\S+)$/);
      if (pair) { add(pair[1]); add(pair[2]); }
      continue;
    }
    if (oldRem > 0 || newRem > 0) {
      const ch = line[0];
      if (ch === ' ' && oldRem > 0 && newRem > 0) {
        oldRem -= 1;
        newRem -= 1;
        continue;
      }
      if (ch === '-' && oldRem > 0) {
        oldRem -= 1;
        continue;
      }
      if (ch === '+' && newRem > 0) {
        newRem -= 1;
        continue;
      }
      if (ch === '\\') continue;
      if (line === '' && oldRem > 0 && newRem > 0) {
        oldRem -= 1;
        newRem -= 1;
        continue;
      }
      oldRem = 0;
      newRem = 0;
    }
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      oldRem = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newRem = hunk[4] === undefined ? 1 : Number(hunk[4]);
    } else if (/^(?:---|\+\+\+) /.test(line)) {
      add(line.slice(4).split('\t', 1)[0]);
    }
  }
  return paths;
}

export function parseUnifiedDiffPaths(diffText) {
  return [...diffPaths(diffText)].filter(Boolean);
}

function violatesScope(params, mission) {
  // Keep invalid (empty) normalized paths here so traversal fails closed.
  const paths = diffPaths(params.diff ?? params.patch);
  function addPath(file) {
    if (file == null) return;
    const rel = path.isAbsolute(file) ? path.relative(mission.worktreePath, file) : file;
    paths.add(normalizeMissionPath(rel));
  }
  addPath(params.path);
  for (const change of params.changes ?? []) {
    addPath(change.path);
    addPath(change.kind?.movePath);
    for (const rel of diffPaths(change.diff)) paths.add(rel);
  }
  return [...paths].some((rel) => !isMissionPathAllowed(rel, mission.ownedFiles) ||
    isMissionPathAllowed(rel, mission.readOnlyTestPaths));
}

function belowQuotaFloor(window, floor) {
  if (!window || typeof window !== 'object') return false;
  const used = window.usedPercent ?? window.used_percent;
  const remaining = window.remainingPercent ?? window.remainingPct ?? window.remaining_percent ?? (100 - used);
  return remaining < floor || Object.values(window).some((value) => belowQuotaFloor(value, floor));
}

function startCodex(args, opts, onEvent, onExit) {
  const { codexBin, cwd, env = process.env, spawnFn = spawn } = opts;
  let spec = resolveCodexSpawnSpec(codexBin, args, { env });
  // Keep multiline prompt text out of cmd.exe and never put a persistent
  // effort directive from a prompt on the bounded exec command line.
  const exec = args[0] === 'exec';
  const viaStdin = exec && (spec.usedCmdShim || /^-|persistent/i.test(args.at(-1)));
  if (viaStdin) spec = resolveCodexSpawnSpec(codexBin, [...args.slice(0, -1), '-'], { env });
  const child = spawnFn(spec.command, spec.args, {
    cwd, env: opts.codexHome ? { ...env, CODEX_HOME: opts.codexHome } : env,
    stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32', windowsHide: true,
    ...spec.spawnOptsPatch,
  });
  const pending = new Map();
  let sequence = 0;
  let stopped = false;
  function send(message) {
    if (stopped || !child.stdin.writable) return false;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    return true;
  }
  function request(method, params, timeoutMs) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => complete(null, 'timeout'), timeoutMs);
      function complete(message, reason) {
        clearTimeout(timer);
        pending.delete(id);
        if (reason || message?.error || !Object.hasOwn(message, 'result')) {
          reject(new Error(reason || 'rpc_rejected'));
        } else {
          resolve(message.result);
        }
      }
      pending.set(id, complete);
      if (!send({ id, method, params })) complete(null, 'stdin_closed');
    });
  }
  function fail(reason) {
    for (const complete of pending.values()) complete(null, reason);
    if (!stopped) onExit?.(reason);
  }
  const closed = new Promise((resolve) => child.once('close', (code) => {
    resolve();
    fail(code === 0 ? 'closed' : 'process_failed');
  }));
  child.once('error', (err) => fail(err.code === 'ENOENT' ? 'binary_missing' : 'spawn_failed'));
  child.stdin.on('error', () => fail('stdin_closed'));
  if (exec) child.stdin.end(viaStdin ? args.at(-1) : undefined);

  // Await each line so a turn/start response installs the turn ID before
  // processing notifications in the very same stdout chunk.
  async function readMessages() {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    for await (const line of lines) {
      if (stopped) break;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (!msg || typeof msg !== 'object') continue;
      if (msg.id != null && msg.method) {
        if (/approval/i.test(msg.method)) send({ id: msg.id, result: { decision: 'decline' } });
        else send({ id: msg.id, error: { code: -32601, message: 'Unsupported request' } });
      } else if (msg.id != null) {
        pending.get(msg.id)?.(msg);
      } else {
        onEvent?.(msg);
      }
    }
  }
  readMessages().catch(() => fail('stream_error'));

  async function stop() {
    stopped = true;
    fail('session_closed');
    if (!child.stdin.writableEnded) child.stdin.end();
    if (!child.pid) return;
    // Do not stop group escalation when the leader exits before descendants.
    const result = await killProcessTree(child.pid, {
      killGraceMs: opts.killGraceMs ?? (process.platform === 'win32' ? 1500 : 100),
    });
    if (!result.killed) throw new Error(result.reason);
    await closed;
  }
  return { send, request, stop, interrupt: (params) => send({ id: ++sequence, method: 'turn/interrupt', params }) };
}

async function initialize(server, timeoutMs) {
  const result = await server.request('initialize', {
    clientInfo: { name: 'apsis-mission-supervisor', version: '1.0.0' },
    capabilities: { experimentalApi: true },
  }, timeoutMs);
  const identity = result?.userAgent ?? result?.serverInfo?.name;
  if (typeof identity !== 'string' || !identity.trim()) throw new Error('incompatible_server');
  return identity;
}

export async function probeCodexAppServerCapabilities(opts = {}) {
  try {
    const server = startCodex(APP_SERVER, opts);
    try {
      const userAgent = await initialize(server, opts.handshakeTimeoutMs ?? opts.timeoutMs ?? 8000);
      const version = userAgent.match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0] || '';
      return { ok: true, compatible: true, version, userAgent, reason: '' };
    } finally {
      await server.stop();
    }
  } catch (err) {
    return { ok: false, compatible: false, version: '', userAgent: '', reason: err.message };
  }
}

function measureUsage(usage, cap, previous, activeTurnId = '') {
  const tokens = usage?.total ?? usage?.last ?? usage ?? {};
  const inputTokens = Math.max(0, Number(tokens.inputTokens ?? tokens.input_tokens) || 0);
  const rawCached = tokens.cachedInputTokens ?? tokens.cached_input_tokens ?? tokens.input_tokens_details?.cached_tokens;
  const cachedInputTokens = Math.min(inputTokens, Math.max(0, Number(rawCached) || 0));
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
  const outputTokens = Math.max(0, Number(tokens.outputTokens ?? tokens.output_tokens) || 0);
  const totalTokens = inputTokens + outputTokens;
  const effectiveTokens = uncachedInputTokens + outputTokens;
  return {
    inputTokens, cachedInputTokens, uncachedInputTokens, outputTokens, effectiveTokens, totalTokens, maxSprintTokens: cap,
    pct: cap > 0 ? Math.round((effectiveTokens / cap) * 100) : 0,
    softInterrupted: previous?.softInterrupted ?? false, hardKilled: false,
    activeTurnId: activeTurnId || '',
  };
}

async function runAttempt(session, mission, text, opts, bounded) {
  const cwd = mission.worktreePath;
  const cap = Number(mission.maxSprintTokens);
  const args = bounded
    ? ['exec', '--json', '--ephemeral', '--sandbox', 'workspace-write', '-C', cwd, '-c', 'approval_policy="never"', text]
    : APP_SERVER;
  const done = Promise.withResolvers();
  let threadId = '';
  let turnId = '';
  let liveUsage = null;
  let graceTimer;
  let finished = false;
  let completed = false;
  let server;
  try {
    server = startCodex(args, { ...opts, cwd }, onEvent, (reason) => {
      if (!bounded && !turnId) retryWithExec();
      else if (bounded && completed && reason === 'closed') finish();
      else finish(reason);
    });
  } catch {
    if (!bounded) return null;
    finish('spawn_failed');
    return done.promise;
  }

  function interrupt() {
    if (!finished && turnId) server.interrupt({ threadId, turnId });
  }
  // Only startup failures may replay the prompt. Cancellation and failure
  // after the server accepted a turn must never launch another process.
  function retryWithExec() {
    if (finished) return;
    finished = true;
    done.resolve(null);
  }
  function finish(tripReason = '') {
    if (finished) return;
    finished = true;
    turnId = '';
    session.turnId = '';
    if (liveUsage) liveUsage = { ...liveUsage, activeTurnId: '' };
    done.resolve({ ok: !tripReason, degradedToBoundedExec: bounded, threadId, liveUsage, tripReason });
  }
  function trip(reason) {
    interrupt();
    finish(reason);
  }
  function updateUsage(usage) {
    liveUsage = measureUsage(usage, cap, liveUsage, finished ? '' : turnId);
    const metered = liveUsage.effectiveTokens;
    if (cap > 0 && turnId && !liveUsage.softInterrupted && metered >= Math.ceil(cap * 0.9)) {
      liveUsage.softInterrupted = true;
      interrupt();
      graceTimer = setTimeout(() => {
        liveUsage = { ...liveUsage, hardKilled: true, activeTurnId: '' };
        finish();
      }, opts.interruptGraceMs ?? 5000);
    }
    if (cap > 0 && metered >= cap) {
      liveUsage.hardKilled = true;
      opts.onUsageUpdate?.({ ...liveUsage, activeTurnId: '' });
      finish();
      return;
    }
    opts.onUsageUpdate?.(liveUsage);
  }
  function onEvent(msg) {
    if (finished) return;
    if (bounded) {
      if (msg.type === 'thread.started') threadId = msg.thread_id;
      if (msg.type === 'turn.completed') completed = true;
      if (msg.usage) updateUsage(msg.usage);
      return;
    }
    const params = msg.params ?? {};
    if (msg.method === 'account/rateLimits/updated') {
      if (belowQuotaFloor(params, mission.minQuotaFloorPct)) trip('quota_floor_reached');
      return;
    }
    if (params.threadId && params.threadId !== threadId) return;
    if (params.turnId && turnId && params.turnId !== turnId) return;
    switch (msg.method) {
      case 'thread/tokenUsage/updated':
        updateUsage(params.tokenUsage);
        break;
      case 'turn/diff/updated':
      case 'item/fileChange/patchUpdated':
        if (violatesScope(params, mission)) trip('out_of_scope_live_diff');
        break;
      case 'turn/completed':
        if (!params.turn?.id || params.turn.id === turnId) finish();
        break;
    }
  }

  async function handshake() {
    const deadline = Date.now() + (opts.handshakeTimeoutMs ?? 8000);
    const remaining = () => Math.max(1, deadline - Date.now());
    await initialize(server, remaining());
    if (finished) return;
    server.send({ method: 'initialized', params: {} });
    // S2 P2-2: Each sprint starts a fresh thread to isolate its token budget and fence scope deterministically.
    const start = await server.request('thread/start', {
      cwd, sandbox: 'workspace-write', approvalPolicy: 'never',
    }, remaining());
    threadId = start?.thread?.id;
    if (!threadId) throw new Error('missing_thread_id');
    if (finished) return;
    const effort = mission.allowPersistent === true && mission.armedOn === 'desktop' && cap > 0 ? 'persistent' : 'high';
    const result = await server.request('turn/start', {
      threadId, cwd, input: [{ type: 'text', text }], effort,
    }, remaining());
    turnId = result?.turn?.id;
    if (!turnId) throw new Error('missing_turn_id');
    if (!finished) {
      Object.assign(session, { threadId, turnId, server });
      liveUsage = liveUsage
        ? { ...liveUsage, activeTurnId: turnId }
        : measureUsage(null, cap, null, turnId);
      opts.onUsageUpdate?.(liveUsage);
    }
  }

  const timeout = setTimeout(() => trip('sprint_timeout'), Math.min(opts.timeoutMs || MAX_SPRINT_MS, MAX_SPRINT_MS));
  session.cancel = () => {
    session.cancelled = true;
    interrupt();
    finish();
  };
  session.interrupt = () => {
    if (!turnId) session.cancel();
    else interrupt();
  };
  try {
    if (!bounded) handshake().catch(retryWithExec);
    return await done.promise;
  } finally {
    finished = true;
    session.turnId = '';
    clearTimeout(timeout);
    clearTimeout(graceTimer);
    await server.stop();
  }
}

export function createMissionAppSupervisor(defaultOpts = {}) {
  const activeByCid = new Map();

  async function runSupervisedSprint(mission, promptText, runOpts = {}) {
    const { cid } = mission;
    if (activeByCid.has(cid)) throw new Error('sprint_already_active');
    const opts = { ...defaultOpts, ...runOpts };
    const session = { cancelled: false, done: Promise.withResolvers() };
    session.cancel = () => { session.cancelled = true; };
    activeByCid.set(cid, session);
    try {
      const result = await runAttempt(session, mission, promptText, opts, false);
      if (result) return result;
      if (session.cancelled) return { ok: false, degradedToBoundedExec: false, threadId: '', liveUsage: null, tripReason: '' };
      return await runAttempt(session, mission, promptText, opts, true);
    } finally {
      activeByCid.delete(cid);
      session.done.resolve();
    }
  }

  async function steerActiveSprint(cid, text) {
    const session = activeByCid.get(cid);
    if (!session?.turnId) return { ok: false, deliveredLive: false, reason: 'idle' };
    const { threadId, turnId, server } = session;
    try {
      await server.request('turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text }] }, 4000);
      return { ok: true, deliveredLive: true, turnId };
    } catch (err) {
      return { ok: false, deliveredLive: false, reason: err.message };
    }
  }

  function killActiveSprint(cid) {
    const session = activeByCid.get(cid);
    if (!session) return;
    session.cancel();
    return session.done.promise;
  }

  return {
    runSupervisedSprint, steerActiveSprint, killActiveSprint,
    getActiveSession(cid) {
      const session = activeByCid.get(cid);
      return session?.turnId ? { cid, threadId: session.threadId, turnId: session.turnId } : null;
    },
    interruptActiveSprint(cid) { activeByCid.get(cid)?.interrupt(); },
    shutdownAll() { return Promise.all([...activeByCid.keys()].map(killActiveSprint)); },
  };
}
