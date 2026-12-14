// @generated from core/shared@64c6d7a9a9de7201704a4a2c906e67cbfea849e6 DO NOT EDIT
// core/shared/codex-app-client.mjs
import { spawn as spawn2 } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

// core/shared/codex-process.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
var DEFAULT_KILL_GRACE_MS = 1500;
function resolveCodexExecutable(codexBin = "codex", opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const fsMod = opts.fsMod || fs;
  const rawBin = String(codexBin || "codex").trim() || "codex";
  const envBin = typeof env.CODEX_BIN === "string" ? env.CODEX_BIN.trim() : "";
  if (platform !== "win32") return rawBin === "codex" && envBin ? envBin : rawBin;
  const pathMod = path.win32;
  const firstExisting = (list) => list.find((c) => {
    try {
      return fsMod.existsSync(c);
    } catch {
      return false;
    }
  });
  if (rawBin === "codex" && envBin && firstExisting([envBin])) return envBin;
  if (rawBin.includes("\\") || rawBin.includes("/") || /\.(?:exe|cmd|bat|com)$/i.test(rawBin)) return rawBin;
  const pathDirs = String(env.PATH || env.Path || "").split(";").map((d) => d.trim()).filter(Boolean);
  const localAppData = String(env.LOCALAPPDATA || "").trim();
  const appData = String(env.APPDATA || "").trim();
  const exeCandidates = localAppData ? [pathMod.join(localAppData, "Programs", "codex", `${rawBin}.exe`), pathMod.join(localAppData, "OpenAI", "Codex", `${rawBin}.exe`), pathMod.join(localAppData, "npm", `${rawBin}.exe`)] : [];
  for (const dir of pathDirs) exeCandidates.push(pathMod.join(dir, `${rawBin}.exe`));
  const foundExe = firstExisting(exeCandidates);
  if (foundExe) return foundExe;
  const shimCandidates = pathDirs.flatMap((dir) => [pathMod.join(dir, `${rawBin}.cmd`), pathMod.join(dir, `${rawBin}.bat`)]);
  if (appData) shimCandidates.push(pathMod.join(appData, "npm", `${rawBin}.cmd`));
  return firstExisting(shimCandidates) || rawBin;
}
function quoteWinCmdToken(arg) {
  const s = String(arg);
  if (!s) return '""';
  if (!/[\s"&|<>()^%!']/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}
function resolveCodexSpawnSpec(codexBin = "codex", args = [], opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const resolvedBin = resolveCodexExecutable(codexBin, opts);
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(resolvedBin)) {
    const comSpec = env.ComSpec || env.COMSPEC || "cmd.exe";
    const cmdLine = [quoteWinCmdToken(resolvedBin), ...args.map(quoteWinCmdToken)].join(" ");
    return { command: comSpec, args: ["/d", "/s", "/c", `"${cmdLine}"`], spawnOptsPatch: { windowsVerbatimArguments: true }, resolvedBin, usedCmdShim: true };
  }
  return { command: resolvedBin, args, spawnOptsPatch: {}, resolvedBin, usedCmdShim: false };
}
function killProcessTree(pid, opts = {}) {
  const platform = opts.platform || process.platform;
  const killFn = opts.killFn || process.kill;
  const spawnFn = opts.spawnFn || spawn;
  const graceMs = Number.isFinite(opts.killGraceMs) ? Math.max(0, opts.killGraceMs) : DEFAULT_KILL_GRACE_MS;
  const child = opts.child || null;
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve({ killed: false, reason: "invalid_pid" });
  if (platform === "win32") {
    const isAliveWin = () => defaultIsPidAlive(pid, killFn);
    return new Promise((resolve) => {
      let settled = false, timer = null;
      const done = (detail) => {
        if (!settled) {
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(detail);
        }
      };
      try {
        const killer = spawnFn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer?.once?.("close", (code) => {
          if (code === 0) return done({ killed: true, method: "taskkill", code: 0 });
          if (!isAliveWin()) return done({ killed: true, method: "already_exited", code });
          done({ killed: false, method: "taskkill_failed", reason: "taskkill_failed", code });
        });
        killer?.once?.("error", () => {
          try {
            killFn(pid, "SIGTERM");
          } catch {
          }
          done(isAliveWin() ? { killed: false, method: "taskkill_error", reason: "taskkill_error" } : { killed: true, method: "kill_fallback" });
        });
        timer = setTimeout(() => {
          done(isAliveWin() ? { killed: false, method: "taskkill_timeout", reason: "taskkill_timeout" } : { killed: true, method: "already_exited" });
        }, Math.max(200, graceMs));
      } catch {
        try {
          killFn(pid, "SIGTERM");
        } catch {
        }
        done(isAliveWin() ? { killed: false, method: "taskkill_error", reason: "taskkill_error" } : { killed: true, method: "kill_fallback" });
      }
    });
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (detail) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child?.removeListener?.("close", onChildClose);
      resolve(detail);
    };
    const onChildClose = () => finish({ killed: true, method: "sigterm_group" });
    child?.once?.("close", onChildClose);
    const sendGroupOrPid = (sig) => {
      try {
        killFn(-pid, sig);
        return "group";
      } catch (err) {
        if (err?.code === "ESRCH") return "gone";
        try {
          killFn(pid, sig);
          return "pid";
        } catch (err2) {
          return err2?.code === "ESRCH" ? "gone" : "failed";
        }
      }
    };
    if (sendGroupOrPid("SIGTERM") === "gone") return finish({ killed: true, method: "already_exited" });
    timer = setTimeout(() => {
      const res = sendGroupOrPid("SIGKILL");
      finish({
        killed: res !== "failed",
        method: res === "gone" ? "sigterm_group" : res === "failed" ? "sigkill_failed" : "sigkill_escalation",
        ...res === "failed" ? { reason: "sigkill_failed" } : {}
      });
    }, graceMs);
  });
}
function defaultIsPidAlive(pid, killFn = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

// core/shared/codex-app-client.mjs
var allowedMethods = /* @__PURE__ */ new Set([
  "thread/started",
  "thread/status/changed",
  "turn/started",
  "turn/completed",
  "turn/diff/updated",
  "turn/plan/updated",
  "item/started",
  "item/completed",
  "item/commandExecution/outputDelta",
  "item/fileChange/patchUpdated",
  "thread/tokenUsage/updated",
  "account/rateLimits/updated",
  "error",
  "warning"
]);
var ALLOWED_APP_SERVER_NOTIFICATIONS = Object.freeze(new Set(allowedMethods));
function parseUnifiedDiffPaths(diff) {
  const paths = /* @__PURE__ */ new Set();
  function add(header) {
    let name = header.split("	")[0].trim();
    if (name.startsWith('"')) {
      try {
        name = JSON.parse(name);
      } catch {
        return;
      }
    }
    name = name.replaceAll("\\", "/").replace(/^[ab]\//, "");
    if (name && name !== "/dev/null" && name !== "dev/null") paths.add(name);
  }
  for (const line of String(diff || "").split(/\r?\n/)) {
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
function normalizeAppServerTokenUsage(usage) {
  const data = usage?.total ?? usage?.last ?? usage ?? {};
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return {
    input_tokens: count(data.inputTokens ?? data.input_tokens),
    cached_input_tokens: count(data.cachedInputTokens ?? data.cached_input_tokens),
    output_tokens: count(data.outputTokens ?? data.output_tokens),
    reasoning_output_tokens: count(data.reasoningOutputTokens ?? data.reasoning_output_tokens)
  };
}
var stringField = (value) => typeof value === "string" ? value : void 0;
function sanitizeAppServerNotification(msg) {
  if (!msg || !allowedMethods.has(msg.method)) return null;
  const { method } = msg;
  const params = msg.params || {};
  const event = { method };
  const threadId = stringField(params.threadId ?? params.thread?.id);
  const turnId = stringField(params.turnId ?? params.turn?.id);
  if (threadId) event.threadId = threadId;
  if (turnId) event.turnId = turnId;
  if (typeof params.itemId === "string") event.itemId = params.itemId;
  if (method.startsWith("turn/") && typeof params.turn?.status === "string") {
    event.turnStatus = params.turn.status;
  }
  if (method === "item/started" || method === "item/completed") {
    const item = params.item;
    if (!item || typeof item.type !== "string" || /reasoning/i.test(item.type)) return null;
    event.itemType = item.type;
    if (typeof item.id === "string") event.itemId = item.id;
    if (item.type === "commandExecution") {
      if (typeof item.command === "string") event.command = item.command;
      if (Number.isInteger(item.exitCode)) event.exitCode = item.exitCode;
    } else if (item.type === "fileChange") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      event.filePaths = changes.map((change) => stringField(change?.path)).filter(Boolean);
    }
  } else if (method === "turn/diff/updated") {
    event.diff = stringField(params.diff) || "";
    event.diffPaths = parseUnifiedDiffPaths(event.diff);
  } else if (method === "thread/tokenUsage/updated") {
    event.usage = normalizeAppServerTokenUsage(params.tokenUsage);
  } else if (method === "error" || method === "warning") {
    event.message = stringField(params.error?.message ?? params.message) || "";
  }
  return event;
}
function computeCodexConfigFingerprint(config = {}) {
  const serialized = JSON.stringify(config, (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHash("sha256").update(serialized).digest("hex");
}
function spawnServer(opts) {
  const { codexBin = "codex", platform = process.platform, env = process.env } = opts;
  const args = ["app-server", "--stdio"];
  const spec = !opts.spawnFn || opts.resolveSpawnSpec ? resolveCodexSpawnSpec(codexBin, args, opts) : { command: codexBin, args, spawnOptsPatch: {} };
  return (opts.spawnFn || spawn2)(spec.command, spec.args, {
    cwd: opts.cwd,
    env: opts.codexHome ? { ...env, CODEX_HOME: opts.codexHome } : env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: platform !== "win32",
    windowsHide: true,
    ...spec.spawnOptsPatch
  });
}
function incompatible(message) {
  return Object.assign(new Error(message), { code: "app_server_incompatible" });
}
function connect(child, opts) {
  const pending = /* @__PURE__ */ new Map();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const rpcTimeout = opts.handshakeTimeoutMs ?? 8e3;
  let sequence = 0;
  let dead = false;
  let closing;
  let active = null;
  function cancelPending(error = new Error("Turn finished")) {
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
  function close(error = new Error("App server closed")) {
    if (!dead) {
      stop(error);
      child.stdin.end();
      closing = killProcessTree(child.pid, { ...opts, child });
    }
    return closing || Promise.resolve();
  }
  function write(message, onSubmit) {
    if (dead || !child.stdin.writable) throw new Error("App server disconnected");
    const line = JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n";
    onSubmit?.(true);
    try {
      child.stdin.write(line);
    } catch (error) {
      onSubmit?.(false);
      throw error;
    }
  }
  function request(method, params, onSubmit, onResult) {
    const id = ++sequence;
    const isHandshake = method === "initialize";
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => {
      reject(Object.assign(incompatible(method + " timed out"), { timedOut: true }));
    }, rpcTimeout);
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
          new Promise((resolve) => {
            timer = setTimeout(resolve, rpcTimeout);
          })
        ]);
      }
    } catch {
    } finally {
      clearTimeout(timer);
    }
    if (!dead) write({ id: msg.id, result: result ?? { decision: "decline" } });
  }
  lines.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || dead) return;
    if (msg.id !== void 0) {
      if (msg.method) {
        void respond(msg).catch(close);
        return;
      }
      const rpc = pending.get(msg.id);
      if (msg.error) {
        const errCode = msg.error.code;
        const msgText = stringField(msg.error.message) || "RPC failed";
        const err = rpc?.isHandshake || errCode === -32601 || errCode === -32600 ? incompatible(msgText) : Object.assign(new Error(msgText), { code: "app_server_rpc_error", rpcErrorCode: errCode });
        rpc?.reject(err);
      } else if (rpc) {
        rpc.resolve(msg.result);
        rpc.onResult?.(msg.result);
      }
      return;
    }
    const event = sanitizeAppServerNotification(msg);
    if (event) active?.onNotification(event, msg.params);
  });
  child.stderr?.resume();
  child.once("exit", (code, signal) => stop(new Error("App server exited (" + (signal ?? code) + ")")));
  child.once("close", () => stop(new Error("App server closed")));
  child.on("error", close);
  child.stdin.on("error", close);
  lines.once("close", () => {
    if (!dead) void close(new Error("App server output closed"));
  });
  lines.on("error", close);
  child.stderr?.on("error", close);
  return {
    request,
    write,
    close,
    cancelPending,
    get dead() {
      return dead;
    },
    get active() {
      return active;
    },
    set active(value) {
      active = value;
    }
  };
}
function textInput(text) {
  return [{ type: "text", text: String(text || "") }];
}
function turnParams(spec, threadId) {
  const sandboxPolicy = spec.sandbox === "workspace-write" ? { type: "workspaceWrite", writableRoots: spec.writableRoots || [spec.cwd], networkAccess: false } : { type: "readOnly", networkAccess: false };
  return {
    threadId,
    cwd: spec.cwd || null,
    model: spec.model || null,
    effort: spec.effort || "high",
    summary: "none",
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandboxPolicy,
    input: textInput(spec.prompt),
    ...spec.outputSchema ? { outputSchema: spec.outputSchema } : {}
  };
}
function notify(callback, value) {
  if (!callback) return;
  try {
    Promise.resolve(callback(value)).catch(() => {
    });
  } catch {
  }
}
function runTurn(connection, opts, spec, callbacks) {
  if (connection.dead || connection.active) {
    throw Object.assign(new Error(connection.dead ? "Worker closed" : "Worker busy"), { preSubmission: true });
  }
  const done = Promise.withResolvers();
  const commands = /* @__PURE__ */ new Set();
  const paths = /* @__PURE__ */ new Set();
  const errors = [];
  let threadId = null;
  let turnId = null;
  let finalText = "";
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
      done.reject(Object.assign(error || incompatible("No turn submitted"), { preSubmission: true }));
      return;
    }
    if (error?.message) errors.push(error.message);
    done.resolve({
      ok: status === "completed" && !interrupted && !connection.dead,
      status,
      threadId,
      turnId,
      finalText,
      commands_run: [...commands],
      diffPaths: [...paths],
      usage,
      error_messages: errors,
      preSubmission: false,
      timedOut,
      interrupted,
      interruptReason,
      workerDied: connection.dead
    });
  }
  async function steer(text, expectedTurnId) {
    if (expectedTurnId && expectedTurnId !== turnId) {
      return { ok: false, code: "turn_id_mismatch", activeTurnId: turnId };
    }
    if (finished || interrupted) return { ok: false, code: "steer_failed", message: "Turn inactive" };
    try {
      await connection.request("turn/steer", { threadId, expectedTurnId: turnId, input: textInput(text) });
      return { ok: true, turnId };
    } catch (error) {
      return { ok: false, code: "steer_failed", message: error.message };
    }
  }
  function interrupt(reason = "interrupted") {
    if (finished || interrupted) return done.promise;
    interrupted = true;
    interruptReason = reason;
    const forceClose = () => connection.close(new Error("Turn interruption timed out"));
    if (!turnId) {
      void forceClose();
    } else {
      grace = setTimeout(forceClose, opts.interruptGraceMs ?? 2500);
      void connection.request("turn/interrupt", { threadId, turnId }).catch((error) => {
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
    if (method === "turn/started") activate(event.turnId);
    if (event.command) commands.add(event.command);
    for (const file of event.diffPaths || event.filePaths || []) paths.add(file);
    if (event.usage) usage = { ...event.usage };
    if (method === "error" && event.message) errors.push(event.message);
    if (method === "item/completed") {
      if (itemType === "agentMessage") finalText = stringField(params.item.text) || "";
      if (itemType === "commandExecution") notify(callbacks.onCommandCompleted, event);
    }
    if (method === "turn/completed") {
      turnId ||= event.turnId;
      const message = stringField(params?.turn?.error?.message);
      if (message) errors.push(message);
      finish(event.turnStatus || "failed");
    }
    notify(callbacks.onEvent, event);
  }
  connection.active = {
    onNotification,
    onServerRequest: callbacks.onServerRequest,
    onDeath: (error) => finish("failed", error)
  };
  const timeoutMs = spec.timeoutMs ?? opts.timeoutMs;
  if (timeoutMs > 0) {
    timeout = setTimeout(() => {
      timedOut = true;
      void interrupt("timeout");
    }, timeoutMs);
  }
  async function submit() {
    const thread = spec.resumeThreadId ? await connection.request("thread/resume", { threadId: spec.resumeThreadId }) : await connection.request("thread/start", {
      cwd: spec.cwd,
      ephemeral: Boolean(spec.ephemeral),
      model: spec.model || null,
      modelProvider: spec.providerId || null,
      sandbox: spec.sandbox || "read-only",
      approvalPolicy: "never",
      approvalsReviewer: "user"
    });
    if (finished) return;
    threadId = stringField(thread?.thread?.id) || spec.resumeThreadId;
    if (!threadId) throw incompatible("Missing thread ID");
    await connection.request(
      "turn/start",
      turnParams(spec, threadId),
      (value) => {
        submitted = value;
      },
      (result) => activate(stringField(result?.turn?.id))
    );
  }
  void submit().catch((error) => {
    if (finished) return;
    if (submitted && turnId && error.timedOut) return;
    finish("failed", error);
    void connection.close();
  });
  return done.promise;
}
async function createCodexAppWorker(opts = {}) {
  let connection;
  try {
    const child = spawnServer(opts);
    connection = connect(child, opts);
    const init = await connection.request("initialize", {
      clientInfo: { name: "codex-client", version: "1.0.0" },
      capabilities: { experimentalApi: true }
    });
    if (!init || typeof init !== "object") throw incompatible("Invalid initialize response");
    connection.write({ method: "initialized", params: {} });
    if (connection.dead) throw incompatible("App server exited during initialization");
    return {
      pid: child.pid,
      isHealthy: () => !connection.dead,
      runTurn: async (spec, callbacks = {}) => runTurn(connection, opts, spec, callbacks),
      close: () => connection.close()
    };
  } catch (error) {
    await connection?.close();
    throw Object.assign(error, { preSubmission: true, code: error.code || "app_server_incompatible" });
  }
}
function createCodexAppPool(opts = {}) {
  const { maxWorkers = 2, idleTtlMs = 6e5 } = opts;
  const entries = /* @__PURE__ */ new Set();
  const closing = /* @__PURE__ */ new Set();
  let closed = false;
  function retire(entry) {
    clearTimeout(entry.timer);
    entries.delete(entry);
    const task = entry.worker ? entry.worker.close() : entry.ready.then((worker) => worker.close(), () => {
    });
    closing.add(task);
    return task.finally(() => closing.delete(task));
  }
  async function acquire({ configFingerprint = "" } = {}) {
    if (closed) throw Object.assign(new Error("Pool closed"), { code: "pool_closed", preSubmission: true });
    let selected;
    for (const entry of entries) {
      if (entry.configFingerprint !== configFingerprint || entry.worker && !entry.worker.isHealthy()) {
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
        throw Object.assign(new Error("All workers busy"), { code: "pool_exhausted", preSubmission: true });
      }
      selected = { configFingerprint, busy: true, ready: createCodexAppWorker(opts) };
      entries.add(selected);
      try {
        selected.worker = await selected.ready;
      } catch (error) {
        entries.delete(selected);
        throw error;
      }
      if (closed) throw Object.assign(new Error("Pool closed"), { code: "pool_closed", preSubmission: true });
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

// core/shared/codex-lease.mjs
import { createHash as createHash2, randomUUID } from "node:crypto";
import fs2 from "node:fs";
import os from "node:os";
import path2 from "node:path";
function normalizeRoot(root, platform = process.platform) {
  if (typeof root !== "string" || !root) throw new TypeError("Missing worktree root");
  const windows = platform === "win32" || /^[a-z]:[\\/]/i.test(root);
  const key = windows ? root.replaceAll("\\", "/").toLowerCase() : root;
  if (windows && /^[a-z]:\/+$/i.test(key)) return key.slice(0, 3);
  return key.replace(/\/+$/, "") || "/";
}
function resolveWorktreeLeasePath(worktreeRoot, opts = {}) {
  const key = normalizeRoot(worktreeRoot, opts.platform);
  const hash = createHash2("sha256").update(key).digest("hex").slice(0, 24);
  const state = opts.stateDir || path2.join(opts.homeDir || os.homedir(), ".gemini", "antigravity", "anti-claude");
  return path2.join(opts.locksDir || path2.join(state, "codex-leases"), `${hash}.lease.json`);
}
function snapshot(leasePath, fsImpl) {
  let raw;
  try {
    raw = fsImpl.readFileSync(leasePath);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let holder = null;
  try {
    const parsed = JSON.parse(raw.toString("utf8"));
    if (parsed?.leaseId && Number.isInteger(parsed.pid)) holder = parsed;
  } catch {
  }
  return { raw, holder };
}
function pastWriteGrace(leasePath, fsImpl) {
  try {
    return Date.now() - fsImpl.statSync(leasePath).mtimeMs > 250;
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
}
function isStale(leasePath, holder, pid, opts) {
  if (!holder) return pastWriteGrace(leasePath, opts.fsImpl || fs2);
  const acquired = typeof holder.acquiredAt === "number" ? holder.acquiredAt : Date.parse(holder.acquiredAt);
  if (Date.now() - acquired > (opts.staleMaxAgeMs ?? 6 * 36e5)) return true;
  const isPidAlive = opts.isPidAlive || defaultIsPidAlive;
  return holder.pid !== pid && !isPidAlive(holder.pid);
}
function removeObserved(leasePath, observed, fsImpl) {
  const generation = createHash2("sha256").update(observed.raw).digest("hex").slice(0, 24);
  const guard = `${leasePath}.${generation}.removing`;
  try {
    fsImpl.mkdirSync(guard, { mode: 448 });
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
  try {
    const current = snapshot(leasePath, fsImpl);
    if (!current || !current.raw.equals(observed.raw)) return false;
    if (!current.holder && !pastWriteGrace(leasePath, fsImpl)) return false;
    fsImpl.unlinkSync(leasePath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  } finally {
    fsImpl.rmdirSync(guard);
  }
}
function acquireWorktreeLease(worktreeRoot, meta = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs2;
  const leasePath = resolveWorktreeLeasePath(worktreeRoot, opts);
  const { jobId = null, instanceId = null, pid = process.pid, mode = "exec" } = meta;
  const leaseId = randomUUID();
  const record = {
    schema: 1,
    leaseId,
    worktreeRoot,
    normalizedKey: normalizeRoot(worktreeRoot, opts.platform),
    jobId,
    instanceId,
    pid,
    mode,
    acquiredAt: Date.now()
  };
  fsImpl.mkdirSync(path2.dirname(leasePath), { recursive: true, mode: 448 });
  for (let attempt = 0; ; attempt++) {
    try {
      fsImpl.writeFileSync(leasePath, JSON.stringify(record), { flag: "wx", mode: 384 });
      const release = () => releaseWorktreeLease(worktreeRoot, { leaseId }, opts);
      return { ok: true, leaseId, leasePath, record, release };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const observed = snapshot(leasePath, fsImpl);
    const holder = observed?.holder ?? null;
    if (attempt || observed && !isStale(leasePath, holder, pid, opts)) {
      return { ok: false, code: "worktree_busy", holder, leasePath };
    }
    if (observed) removeObserved(leasePath, observed, fsImpl);
  }
}
function releaseWorktreeLease(worktreeRoot, match = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs2;
  const leasePath = resolveWorktreeLeasePath(worktreeRoot, opts);
  const observed = snapshot(leasePath, fsImpl);
  const holder = observed?.holder;
  const matches = holder && (match.leaseId !== void 0 ? holder.leaseId === match.leaseId : match.jobId != null && holder.jobId === match.jobId && holder.pid === match.pid);
  return { released: !!matches && removeObserved(leasePath, observed, fsImpl), leasePath };
}

// core/shared/codex-ipc.mjs
import crypto from "node:crypto";
import fs3 from "node:fs";
import net from "node:net";
import os2 from "node:os";
import path3 from "node:path";
var MAX_CODEX_IPC_LINE_BYTES = 256 * 1024;
var isCodexWindowsNamedPipe = (p) => typeof p === "string" && p.startsWith("\\\\.\\pipe\\");
function resolveCodexMcpIpcPaths({ stateDir, homeDir, env = process.env, platform = process.platform } = {}) {
  const baseState = stateDir || typeof env?.AGY_STUDIO_STATE_DIR === "string" && env.AGY_STUDIO_STATE_DIR.trim() || path3.join(homeDir || os2.homedir(), ".gemini", "antigravity", "anti-claude");
  const resolvedDir = path3.resolve(baseState);
  const tokenPath = path3.join(resolvedDir, "codex-mcp-ipc.token");
  const rawOverride = typeof env?.AGY_CODEX_MCP_SOCK === "string" ? env.AGY_CODEX_MCP_SOCK.trim() : "";
  if (rawOverride) {
    if (isCodexWindowsNamedPipe(rawOverride)) return { stateDir: resolvedDir, sockPath: rawOverride, tokenPath };
    if (platform === "win32") {
      const h = crypto.createHash("sha256").update(path3.resolve(rawOverride)).digest("hex").slice(0, 16);
      return { stateDir: resolvedDir, sockPath: `\\\\.\\pipe\\agy-cdx-mcp-${h}`, tokenPath };
    }
    return { stateDir: resolvedDir, sockPath: path3.resolve(rawOverride), tokenPath };
  }
  if (platform === "win32") {
    const hash16 = crypto.createHash("sha256").update(resolvedDir).digest("hex").slice(0, 16);
    return { stateDir: resolvedDir, sockPath: `\\\\.\\pipe\\agy-cdx-mcp-${hash16}`, tokenPath };
  }
  const candidate = path3.join(resolvedDir, "codex-mcp.sock");
  if (Buffer.byteLength(candidate, "utf8") > 95) {
    const hash12 = crypto.createHash("sha256").update(resolvedDir).digest("hex").slice(0, 12);
    return { stateDir: resolvedDir, sockPath: path3.join(os2.tmpdir(), `agy-cdx-${hash12}`, "m.sock"), tokenPath };
  }
  return { stateDir: resolvedDir, sockPath: candidate, tokenPath };
}
function createCodexMcpIpcClient({
  instanceId = `mcp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
  onControlCommand = null,
  fsImpl = fs3,
  netImpl = net,
  ...pathOpts
} = {}) {
  const { sockPath, tokenPath } = resolveCodexMcpIpcPaths(pathOpts);
  let socket = null, connecting = false, closed = false, lastSnapshotGetter = null;
  const pendingFrames = [];
  const readToken = () => {
    try {
      return fsImpl.existsSync(tokenPath) ? String(fsImpl.readFileSync(tokenPath, "utf8") || "").trim() : "";
    } catch {
      return "";
    }
  };
  const sendRaw = (obj) => {
    if (!socket || socket.destroyed || !socket.writable) return false;
    try {
      socket.write(`${JSON.stringify(obj)}
`);
      return true;
    } catch {
      return false;
    }
  };
  const handleLine = (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg?.type !== "control" || typeof onControlCommand !== "function") return;
    const reqId = msg.reqId;
    Promise.resolve().then(() => onControlCommand(msg)).then(
      (res) => {
        if (reqId) sendRaw({ type: "control_reply", reqId, instanceId, ...res && typeof res === "object" ? res : { ok: Boolean(res) } });
      },
      (err) => {
        if (reqId) sendRaw({ type: "control_reply", reqId, instanceId, ok: false, code: "control_error", message: String(err?.message || err) });
      }
    );
  };
  function ensureConnected() {
    if (closed || connecting || socket && !socket.destroyed) return;
    const token = readToken();
    if (!token) return;
    if (!isCodexWindowsNamedPipe(sockPath)) {
      try {
        if (!fsImpl.existsSync(sockPath)) return;
      } catch {
        return;
      }
    }
    connecting = true;
    let client;
    try {
      client = netImpl.createConnection(sockPath);
    } catch {
      connecting = false;
      return;
    }
    client.unref?.();
    let buf = "";
    client.once("connect", () => {
      connecting = false;
      socket = client;
      sendRaw({ type: "hello", token, instanceId, pid: process.pid });
      const snap = typeof lastSnapshotGetter === "function" ? lastSnapshotGetter() : null;
      if (Array.isArray(snap)) for (const j of snap) sendRaw({ type: "job_update", instanceId, job: j });
      while (pendingFrames.length > 0) sendRaw(pendingFrames.shift());
    });
    client.on("data", (chunk) => {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (buf.length > MAX_CODEX_IPC_LINE_BYTES) {
        buf = "";
        client.destroy();
        return;
      }
      const parts = buf.split("\n");
      buf = parts.pop() || "";
      for (const p of parts) if (p.trim()) handleLine(p.trim());
    });
    const reset = () => {
      connecting = false;
      if (socket === client) socket = null;
    };
    client.on("error", reset);
    client.on("close", reset);
  }
  return {
    instanceId,
    setSnapshotProvider: (fn) => {
      lastSnapshotGetter = fn;
    },
    ensureConnected,
    publishJobUpdate(jobSnapshot) {
      if (closed || !jobSnapshot) return;
      const frame = { type: "job_update", instanceId, job: jobSnapshot };
      if (sendRaw(frame)) return;
      if (pendingFrames.length >= 32) pendingFrames.shift();
      pendingFrames.push(frame);
      ensureConnected();
    },
    close() {
      closed = true;
      pendingFrames.length = 0;
      if (socket && !socket.destroyed) {
        try {
          socket.destroy();
        } catch {
        }
      }
      socket = null;
    }
  };
}
export {
  acquireWorktreeLease,
  computeCodexConfigFingerprint,
  createCodexAppPool,
  createCodexMcpIpcClient,
  normalizeAppServerTokenUsage,
  resolveCodexMcpIpcPaths
};
