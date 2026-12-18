import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { killProcessTree, resolveCodexSpawnSpec } from './codex-process.mjs';

const allowedMethods = new Set([
  'thread/started', 'thread/status/changed', 'turn/started', 'turn/completed',
  'turn/diff/updated', 'turn/plan/updated', 'item/started', 'item/completed',
  'item/commandExecution/outputDelta', 'item/fileChange/patchUpdated',
  'thread/tokenUsage/updated', 'account/rateLimits/updated', 'error', 'warning',
]);
// Freezing a Set object alone still permits additions to its internal collection.
export const ALLOWED_APP_SERVER_NOTIFICATIONS = Object.freeze(new Set(allowedMethods));

export function parseUnifiedDiffPaths(diff) {
  const paths = new Set();
  function add(header) {
    let name = header.split('\t')[0].trim();
    if (name.startsWith('"')) {
      try { name = JSON.parse(name); } catch { return; }
    }
    name = name.replaceAll('\\', '/').replace(/^[ab]\//, '');
    if (name && name !== '/dev/null' && name !== 'dev/null') paths.add(name);
  }
  for (const line of String(diff || '').split(/\r?\n/)) {
    const git = /^diff --git ("a\/.*?"|a\/.*?) ("?b\/.*)$/.exec(line);
    if (git) {
      add(git[1]);
      add(git[2]);
    } else if (/^(---|\+\+\+) /.test(line)) {
      add(line.slice(4));
    }
  }
  return [...paths];
}

export function normalizeAppServerTokenUsage(usage) {
  const data = usage?.total ?? usage?.last ?? usage ?? {};
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return {
    input_tokens: count(data.inputTokens ?? data.input_tokens),
    cached_input_tokens: count(data.cachedInputTokens ?? data.cached_input_tokens),
    output_tokens: count(data.outputTokens ?? data.output_tokens),
    reasoning_output_tokens: count(data.reasoningOutputTokens ?? data.reasoning_output_tokens),
  };
}

const stringField = value => typeof value === 'string' ? value : undefined;

export function sanitizeAppServerNotification(msg) {
  if (!msg || !allowedMethods.has(msg.method)) return null;
  const { method } = msg;
  const params = msg.params || {};
  const event = { method };
  const threadId = stringField(params.threadId ?? params.thread?.id);
  const turnId = stringField(params.turnId ?? params.turn?.id);
  if (threadId) event.threadId = threadId;
  if (turnId) event.turnId = turnId;
  if (typeof params.itemId === 'string') event.itemId = params.itemId;
  if (method.startsWith('turn/') && typeof params.turn?.status === 'string') {
    event.turnStatus = params.turn.status;
  }
  if (method === 'item/started' || method === 'item/completed') {
    const item = params.item;
    if (!item || typeof item.type !== 'string' || /reasoning/i.test(item.type)) return null;
    event.itemType = item.type;
    if (typeof item.id === 'string') event.itemId = item.id;
    if (item.type === 'commandExecution') {
      if (typeof item.command === 'string') event.command = item.command;
      if (Number.isInteger(item.exitCode)) event.exitCode = item.exitCode;
    } else if (item.type === 'fileChange') {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      event.filePaths = changes.map(change => stringField(change?.path)).filter(Boolean);
    }
  } else if (method === 'turn/diff/updated') {
    event.diff = stringField(params.diff) || '';
    event.diffPaths = parseUnifiedDiffPaths(event.diff);
  } else if (method === 'thread/tokenUsage/updated') {
    event.usage = normalizeAppServerTokenUsage(params.tokenUsage);
  } else if (method === 'error' || method === 'warning') {
    event.message = stringField(params.error?.message ?? params.message) || '';
  }
  return event;
}

export function computeCodexConfigFingerprint(config = {}) {
  const serialized = JSON.stringify(config, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return createHash('sha256').update(serialized).digest('hex');
}

function spawnServer(opts) {
  const { codexBin = 'codex', platform = process.platform, env = process.env } = opts;
  const args = ['app-server', '--stdio'];
  const spec = !opts.spawnFn || opts.resolveSpawnSpec
    ? resolveCodexSpawnSpec(codexBin, args, opts)
    : { command: codexBin, args, spawnOptsPatch: {} };
  return (opts.spawnFn || spawn)(spec.command, spec.args, {
    cwd: opts.cwd, env: opts.codexHome ? { ...env, CODEX_HOME: opts.codexHome } : env,
    stdio: ['pipe', 'pipe', 'pipe'], detached: platform !== 'win32', windowsHide: true,
    ...spec.spawnOptsPatch,
  });
}

function incompatible(message) {
  return Object.assign(new Error(message), { code: 'app_server_incompatible' });
}

export function isArchivedSessionError(error) {
  return Boolean(error && typeof error.message === 'string' && /\bis archived\b/i.test(error.message));
}

function connect(child, opts) {
  const pending = new Map();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const rpcTimeout = opts.handshakeTimeoutMs ?? 8000;
  let sequence = 0;
  let dead = false;
  let closing;
  let active = null;

  function cancelPending(error = new Error('Turn finished')) {
    for (const rpc of pending.values()) rpc.reject(error);
    pending.clear();
  }

  function stop(error) {
    if (dead) return;
    dead = true;
    lines.close();
    cancelPending(error);
    active?.onDeath(error);
  }

  function close(error = new Error('App server closed')) {
    if (!dead) {
      stop(error);
      child.stdin.end();
      closing = killProcessTree(child.pid, { ...opts, child });
    }
    return closing || Promise.resolve();
  }

  function write(message, onSubmit) {
    if (dead || !child.stdin.writable) throw new Error('App server disconnected');
    const line = JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n';
    // A transport may deliver notifications synchronously inside write().
    onSubmit?.(true);
    try {
      child.stdin.write(line);
    } catch (error) {
      onSubmit?.(false);
      throw error;
    }
  }

  function request(method, params, onSubmit, onResult, timeoutMs = rpcTimeout) {
    const id = ++sequence;
    const isHandshake = method === 'initialize';
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => {
      reject(Object.assign(incompatible(method + ' timed out'), { timedOut: true }));
    }, timeoutMs);
    pending.set(id, { resolve, reject, onResult, isHandshake });
    try {
      write({ method, id, params }, onSubmit);
    } catch (error) {
      reject(error);
    }
    return promise.finally(() => {
      clearTimeout(timer);
      pending.delete(id);
    });
  }

  async function respond(msg) {
    let result;
    let timer;
    try {
      if (active?.onServerRequest) {
        result = await Promise.race([
          active.onServerRequest(msg),
          new Promise(resolve => { timer = setTimeout(resolve, rpcTimeout); }),
        ]);
      }
    } catch {
      // A failed handler falls back to the same decision as an absent handler.
    } finally {
      clearTimeout(timer);
    }
    if (!dead) write({ id: msg.id, result: result ?? { decision: 'decline' } });
  }

  lines.on('line', line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || dead) return;
    if (msg.id !== undefined) {
      if (msg.method) {
        void respond(msg).catch(close);
        return;
      }
      const rpc = pending.get(msg.id);
      if (msg.error) {
        const errCode = msg.error.code;
        const msgText = stringField(msg.error.message) || 'RPC failed';
        const err = (rpc?.isHandshake || errCode === -32601 || errCode === -32600)
          ? incompatible(msgText)
          : Object.assign(new Error(msgText), { code: 'app_server_rpc_error', rpcErrorCode: errCode });
        rpc?.reject(err);
      }
      else if (rpc) {
        rpc.resolve(msg.result);
        rpc.onResult?.(msg.result);
      }
      return;
    }
    const event = sanitizeAppServerNotification(msg);
    if (event) active?.onNotification(event, msg.params);
  });
  child.stderr?.resume();
  child.once('exit', (code, signal) => stop(new Error('App server exited (' + (signal ?? code) + ')')));
  child.once('close', () => stop(new Error('App server closed')));
  child.on('error', close);
  child.stdin.on('error', close);
  lines.once('close', () => { if (!dead) void close(new Error('App server output closed')); });
  lines.on('error', close);
  child.stderr?.on('error', close);

  return {
    request, write, close, cancelPending,
    get dead() { return dead; },
    get active() { return active; },
    set active(value) { active = value; },
  };
}

function textInput(text) {
  return [{ type: 'text', text: String(text || '') }];
}

function turnParams(spec, threadId) {
  const sandboxPolicy = spec.sandbox === 'workspace-write'
    ? { type: 'workspaceWrite', writableRoots: spec.writableRoots || [spec.cwd], networkAccess: false }
    : { type: 'readOnly', networkAccess: false };
  return {
    threadId, cwd: spec.cwd || null, model: spec.model || null, effort: spec.effort || 'high',
    summary: 'none', approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy,
    input: textInput(spec.prompt), ...(spec.outputSchema ? { outputSchema: spec.outputSchema } : {}),
  };
}

// Keep observers independent of the transport and of each subsequent turn.
function notify(callback, value) {
  if (!callback) return;
  try {
    Promise.resolve(callback(value)).catch(() => {});
  } catch { /* Observers cannot interrupt protocol processing. */ }
}

function runTurn(connection, opts, spec, callbacks) {
  if (connection.dead || connection.active) {
    throw Object.assign(new Error(connection.dead ? 'Worker closed' : 'Worker busy'), { preSubmission: true });
  }
  const done = Promise.withResolvers();
  const commands = new Set();
  const paths = new Set();
  const errors = [];
  let threadId = null;
  let turnId = null;
  let finalText = '';
  let usage = null;
  let submitted = false;
  let finished = false;
  let timedOut = false;
  let interrupted = false;
  let interruptReason = null;
  let timeout;
  let grace;

  function finish(status, error) {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    clearTimeout(grace);
    connection.active = null;
    connection.cancelPending();
    if (!submitted) {
      done.reject(Object.assign(error || incompatible('No turn submitted'), { preSubmission: true }));
      return;
    }
    if (error?.message) errors.push(error.message);
    done.resolve({
      ok: status === 'completed' && !interrupted && !connection.dead, status,
      threadId, turnId, finalText, commands_run: [...commands], diffPaths: [...paths],
      usage, error_messages: errors, preSubmission: false, timedOut, interrupted,
      interruptReason, workerDied: connection.dead,
    });
  }

  async function steer(text, expectedTurnId) {
    if (expectedTurnId && expectedTurnId !== turnId) {
      return { ok: false, code: 'turn_id_mismatch', activeTurnId: turnId };
    }
    if (finished || interrupted) return { ok: false, code: 'steer_failed', message: 'Turn inactive' };
    try {
      await connection.request('turn/steer', { threadId, expectedTurnId: turnId, input: textInput(text) });
      return { ok: true, turnId };
    } catch (error) {
      return { ok: false, code: 'steer_failed', message: error.message };
    }
  }

  function interrupt(reason = 'interrupted') {
    if (finished || interrupted) return done.promise;
    interrupted = true;
    interruptReason = reason;
    const forceClose = () => connection.close(new Error('Turn interruption timed out'));
    if (!turnId) {
      void forceClose();
    } else {
      grace = setTimeout(forceClose, opts.interruptGraceMs ?? 2500);
      void connection.request('turn/interrupt', { threadId, turnId }).catch(error => {
        if (!finished) errors.push(error.message);
      });
    }
    return done.promise;
  }

  function activate(id) {
    if (finished || turnId || !id) return;
    turnId = id;
    notify(callbacks.onTurnActive, { threadId, turnId, steer, interrupt });
  }

  function onNotification(event, params) {
    if (threadId && event.threadId && event.threadId !== threadId) return;
    if (turnId && event.turnId && event.turnId !== turnId) return;
    if (!submitted && /^(turn|item)\//.test(event.method)) return;
    const { method, itemType } = event;
    if (method === 'turn/started') activate(event.turnId);
    if (event.command) commands.add(event.command);
    for (const file of event.diffPaths || event.filePaths || []) paths.add(file);
    if (event.usage) usage = { ...event.usage };
    if (method === 'error' && event.message) errors.push(event.message);
    if (method === 'item/completed') {
      if (itemType === 'agentMessage') finalText = stringField(params.item.text) || '';
      if (itemType === 'commandExecution') notify(callbacks.onCommandCompleted, event);
    }
    if (method === 'turn/completed') {
      turnId ||= event.turnId;
      const message = stringField(params?.turn?.error?.message);
      if (message) errors.push(message);
      finish(event.turnStatus || 'failed');
    }
    notify(callbacks.onEvent, event);
  }

  connection.active = {
    onNotification, onServerRequest: callbacks.onServerRequest,
    onDeath: error => finish('failed', error),
  };
  const timeoutMs = spec.timeoutMs ?? opts.timeoutMs;
  if (timeoutMs > 0) {
    timeout = setTimeout(() => {
      timedOut = true;
      void interrupt('timeout');
    }, timeoutMs);
  }

  async function submit() {
    let thread;
    if (spec.resumeThreadId) {
      const params = { threadId: spec.resumeThreadId };
      try {
        thread = await connection.request('thread/resume', params);
      } catch (error) {
        if (!isArchivedSessionError(error)) throw error;
        await connection.request('thread/unarchive', params);
        thread = await connection.request('thread/resume', params);
      }
    } else {
      thread = await connection.request('thread/start', {
        cwd: spec.cwd, ephemeral: Boolean(spec.ephemeral), model: spec.model || null,
        modelProvider: spec.providerId || null, sandbox: spec.sandbox || 'read-only',
        approvalPolicy: 'never', approvalsReviewer: 'user',
      });
    }
    if (finished) return;
    threadId = stringField(thread?.thread?.id) || spec.resumeThreadId;
    if (!threadId) throw incompatible('Missing thread ID');
    await connection.request('turn/start', turnParams(spec, threadId),
      value => { submitted = value; },
      result => activate(stringField(result?.turn?.id)));
  }
  void submit().catch(error => {
    if (finished) return;
    if (submitted && turnId && error.timedOut) return;
    finish('failed', error);
    void connection.close();
  });
  return done.promise;
}

export async function createCodexAppWorker(opts = {}) {
  let connection;
  try {
    const child = spawnServer(opts);
    connection = connect(child, opts);
    const init = await connection.request('initialize', {
      clientInfo: { name: 'codex-client', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    });
    if (!init || typeof init !== 'object') throw incompatible('Invalid initialize response');
    connection.write({ method: 'initialized', params: {} });
    if (connection.dead) throw incompatible('App server exited during initialization');
    return {
      pid: child.pid,
      isHealthy: () => !connection.dead,
      runTurn: async (spec, callbacks = {}) => runTurn(connection, opts, spec, callbacks),
      archiveThread: async (threadId, archiveOpts = {}) => {
        if (!threadId || connection.dead || connection.active) return { ok: false };
        try {
          await connection.request('thread/archive', { threadId }, undefined, undefined, archiveOpts.timeoutMs ?? 3000);
          return { ok: true };
        } catch (error) {
          return { ok: false, error };
        }
      },
      close: () => connection.close(),
    };
  } catch (error) {
    await connection?.close();
    throw Object.assign(error, { preSubmission: true, code: error.code || 'app_server_incompatible' });
  }
}

export function createCodexAppPool(opts = {}) {
  const { maxWorkers = 2, idleTtlMs = 600_000 } = opts;
  const entries = new Set();
  const closing = new Set();
  let closed = false;

  function retire(entry) {
    clearTimeout(entry.timer);
    entries.delete(entry);
    const task = entry.worker ? entry.worker.close() : entry.ready.then(worker => worker.close(), () => {});
    closing.add(task);
    return task.finally(() => closing.delete(task));
  }

  async function acquire({ configFingerprint = '' } = {}) {
    if (closed) throw Object.assign(new Error('Pool closed'), { code: 'pool_closed', preSubmission: true });
    let selected;
    for (const entry of entries) {
      if (entry.configFingerprint !== configFingerprint || (entry.worker && !entry.worker.isHealthy())) {
        if (entry.busy) entry.drain = true;
        else void retire(entry);
      } else if (!entry.busy) {
        selected ||= entry;
      }
    }
    if (selected) {
      clearTimeout(selected.timer);
      selected.busy = true;
    } else {
      if (entries.size >= maxWorkers) {
        throw Object.assign(new Error('All workers busy'), { code: 'pool_exhausted', preSubmission: true });
      }
      // Reserve capacity while the handshake is in flight.
      selected = { configFingerprint, busy: true, ready: createCodexAppWorker(opts) };
      entries.add(selected);
      try {
        selected.worker = await selected.ready;
      } catch (error) {
        entries.delete(selected);
        throw error;
      }
      if (closed) throw Object.assign(new Error('Pool closed'), { code: 'pool_closed', preSubmission: true });
    }
    let released = false;
    function release() {
      if (released || closed) return;
      released = true;
      selected.busy = false;
      if (selected.drain || !selected.worker.isHealthy()) return retire(selected);
      selected.timer = setTimeout(() => retire(selected), idleTtlMs);
      selected.timer.unref?.();
    }
    return { worker: selected.worker, release };
  }

  async function closeAll() {
    closed = true;
    for (const entry of entries) void retire(entry);
    await Promise.all(closing);
  }

  return { acquire, closeAll };
}
