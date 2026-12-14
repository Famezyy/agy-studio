import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import {
  cancelJob,
  closeSharedCodexRuntime,
  runCodexReview,
} from '../../studio/plugin/maga-codex/mcp/lib/codex-runner.mjs';
import {
  isForbiddenExecCommand,
  runCodexExec,
  runCodexResume,
} from '../../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs';
import { createMcpServer } from '../../studio/plugin/maga-codex/mcp/codex-mcp-server.mjs';
import { createCodexAppPool } from '../../core/shared/codex-app-client.mjs';
import { acquireWorktreeLease, inspectWorktreeLease } from '../../core/shared/codex-lease.mjs';
import { initCodexMcpJobsBroker, MAX_BROKER_JOBS } from '../../core/daemon/services/codex-mcp-jobs.mjs';
import { handleCodexRpc } from '../../core/daemon/services/codex-service.mjs';
import { dispatchRpc } from '../../core/daemon/rpc/dispatch.mjs';
import { assertContractParity } from '../../core/daemon/rpc/registry.mjs';
import { initRemoteBridge, shutdownRemoteBridge } from '../../core/daemon/remote-bridge.mjs';
import { createWsRpcRouter, isWsWriteMethod } from '../../remote/gateway/ws-router.mjs';

const realNative = fs.realpathSync.native || fs.realpathSync;

const FROZEN_SNAPSHOT_KEYS = [
  'instanceId', 'jobId', 'kind', 'mode', 'status', 'engine', 'cwd', 'branch', 'model', 'effort',
  'threadId', 'turnId', 'ephemeral', 'startedAt', 'updatedAt', 'finishedAt', 'ownedFiles',
  'touchedFiles', 'scopeClean', 'liveViolationReason', 'lastCommand', 'commandsCount',
  'steerCount', 'lastSteerText', 'usage', 'canSteer', 'canInterrupt', 'canOpenTui',
].sort();

function makeSandbox(prefix = 'cdx-warm-eng-') {
  // Short tmpdir prefix keeps macOS UDS socket paths well below 104 bytes
  const root = realNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const homeDir = path.join(root, 'home');
  const codexHome = path.join(homeDir, '.codex');
  const stateDir = path.join(root, 'st');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'studio-prefs.json'),
    JSON.stringify({ codexPluginEnabled: true, codexExecEnabled: true }),
    'utf8',
  );
  return {
    root,
    homeDir,
    codexHome,
    stateDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function gitIn(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  });
}

function initRepoWithWorktree(baseDir, branch = 'feat/warm-test') {
  const mainRepo = path.join(baseDir, 'main-repo');
  const wtDir = path.join(baseDir, 'wt');
  fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
  gitIn(mainRepo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(mainRepo, 'src', 'owned.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(mainRepo, 'src', 'unowned.mjs'), 'export const b = 1;\n', 'utf8');
  fs.writeFileSync(path.join(mainRepo, 'AGENTS.md'), '# Rules\n', 'utf8');
  gitIn(mainRepo, ['add', '.']);
  gitIn(mainRepo, ['commit', '-m', 'init']);
  gitIn(mainRepo, ['worktree', 'add', '-b', branch, wtDir]);
  return { mainRepo: realNative(mainRepo), wtDir: realNative(wtDir) };
}

function makeFakeAppServerProcess({ pid = 61001, onRpc, failInitialize = null } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.sent = [];
  child.kill = (sig = 'SIGTERM') => {
    queueMicrotask(() => {
      child.emit('exit', 0, sig);
      child.emit('close', 0, sig);
    });
    return true;
  };
  child.pushWire = (obj) => {
    if (!child.stdout.destroyed) child.stdout.write(`${JSON.stringify(obj)}\n`);
  };
  let buf = '';
  child.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      child.sent.push(msg);
      if (msg.id !== undefined && msg.method === 'initialize') {
        if (failInitialize) {
          child.pushWire({ jsonrpc: '2.0', id: msg.id, error: failInitialize });
        } else {
          child.pushWire({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-fake/1.0' } });
        }
        continue;
      }
      if (msg.method && onRpc) onRpc(msg, child);
    }
  });
  return child;
}

function makeFakeExecChild(pid = 62001) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

async function waitFor(predicate, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitFor timed out');
}

test('Desktop RPC registry contract parity includes codex.mcpJobs.{list,steer,interrupt,openTui}', async () => {
  assert.doesNotThrow(() => assertContractParity());
  const listRes = await dispatchRpc({ reqId: 'rpc-1', action: 'codex.mcpJobs.list', payload: {} });
  assert.equal(listRes.result?.ok, true);
  assert.equal(isWsWriteMethod('codex.mcpJobs.steer'), true);
  assert.equal(isWsWriteMethod('codex.mcpJobs.interrupt'), true);
  assert.equal(isWsWriteMethod('codex.mcpJobs.list'), false);
});

test('Warm app-server pool reuses worker across codex_review, codex_exec & codex_resume with strict schema & zero CoT leak', async (t) => {
  const sb = makeSandbox('cdx-warm-reuse-');
  t.after(async () => {
    await closeSharedCodexRuntime();
    sb.cleanup();
  });
  const { wtDir } = initRepoWithWorktree(sb.root);

  let spawnedAppServers = 0;
  let turnSeq = 0;
  const pool = createCodexAppPool({
    maxWorkers: 2,
    idleTtlMs: 60_000,
    platform: 'darwin',
    killFn: () => {},
    spawnFn: (_bin, args) => {
      assert.deepEqual(args, ['app-server', '--stdio']);
      spawnedAppServers += 1;
      return makeFakeAppServerProcess({
        pid: 61100 + spawnedAppServers,
        onRpc(msg, proc) {
          if (msg.method === 'thread/start') {
            const tid = `thr_warm_${++turnSeq}`;
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: tid } } });
          } else if (msg.method === 'thread/resume') {
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId } } });
          } else if (msg.method === 'turn/start') {
            const turnId = `tu_${turnSeq}`;
            const threadId = msg.params.threadId;
            assert.equal(typeof msg.params.outputSchema, 'object');
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });
            proc.pushWire({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
            proc.pushWire({ jsonrpc: '2.0', method: 'item/reasoning/textDelta', params: { delta: 'HIDDEN_WARM_COT_999' } });

            const isWrite = msg.params.sandboxPolicy?.type === 'workspaceWrite';
            let payload;
            if (!isWrite) {
              payload = {
                verdict: 'APPROVE',
                summary: 'Clean warm review.',
                findings: [],
                commands_run: ['git diff'],
              };
            } else {
              fs.writeFileSync(path.join(wtDir, 'src', 'owned.mjs'), `export const a = ${turnSeq + 1};\n`, 'utf8');
              payload = {
                status: 'DONE',
                summary: 'Updated owned.mjs via warm app-server.',
                files_modified: ['src/owned.mjs'],
                commands_run: ['node --test src/owned.mjs'],
                verification: '1/1 pass',
                risks_or_notes: [],
              };
            }
            proc.pushWire({
              jsonrpc: '2.0',
              method: 'item/completed',
              params: { threadId, turnId, item: { id: 'c1', type: 'commandExecution', command: payload.commands_run[0], exitCode: 0 } },
            });
            proc.pushWire({
              jsonrpc: '2.0',
              method: 'item/completed',
              params: { threadId, turnId, item: { id: 'm1', type: 'agentMessage', text: JSON.stringify(payload) } },
            });
            proc.pushWire({
              jsonrpc: '2.0',
              method: 'thread/tokenUsage/updated',
              params: {
                threadId,
                tokenUsage: { total: { inputTokens: 1200, cachedInputTokens: 900, outputTokens: 150, reasoningOutputTokens: 30 } },
              },
            });
            proc.pushWire({
              jsonrpc: '2.0',
              method: 'turn/completed',
              params: { threadId, turn: { id: turnId, status: 'completed' } },
            });
          }
        },
      });
    },
  });
  t.after(() => pool.closeAll());

  const commonOpts = {
    homeDir: sb.homeDir,
    codexHome: sb.codexHome,
    stateDir: sb.stateDir,
    appPool: pool,
    useAppServer: true,
    checkBinaryFn: () => ({ available: true, bin: 'codex', version: '0.180.0' }),
    env: {},
  };

  const rev = await runCodexReview({ cwd: wtDir, prompt: 'Review warm' }, commonOpts);
  assert.equal(rev.ok, true);
  assert.equal(rev.verdict, 'APPROVE');
  assert.equal(rev.session_id, 'thr_warm_1');
  assert.equal(JSON.stringify(rev).includes('HIDDEN_WARM_COT_999'), false);

  const execRes = await runCodexExec({ cwd: wtDir, prompt: 'Edit owned', owned_files: ['src/owned.mjs'] }, commonOpts);
  assert.equal(execRes.ok, true);
  assert.equal(execRes.status, 'DONE');
  assert.equal(execRes.session_id, 'thr_warm_2');
  assert.deepEqual(execRes.changed_files, ['src/owned.mjs']);
  assert.equal(execRes.scope_clean, true);

  const resTurn = await runCodexResume(
    { cwd: wtDir, session_id: execRes.session_id, prompt: 'Refine owned', owned_files: ['src/owned.mjs'] },
    commonOpts,
  );
  assert.equal(resTurn.ok, true);
  assert.equal(resTurn.session_id, 'thr_warm_2');
  // All 3 turns reused the exact same single warm app-server worker!
  assert.equal(spawnedAppServers, 1);
});

test('Pre-submission fallback engages ONLY on preSubmission app_server_incompatible and NEVER after turn/start or rpc error', async (t) => {
  const sb = makeSandbox('cdx-fallback-');
  t.after(async () => {
    await closeSharedCodexRuntime();
    sb.cleanup();
  });
  const { wtDir } = initRepoWithWorktree(sb.root);
  const baseOpts = {
    homeDir: sb.homeDir,
    codexHome: sb.codexHome,
    stateDir: sb.stateDir,
    checkBinaryFn: () => ({ available: true, bin: 'codex', version: '0.180.0' }),
    killFn: () => {},
    env: {},
  };

  // 1. Pre-submission initialize incompatibility -> falls back to `codex exec` cleanly
  let appAttempts = 0;
  let execFallbackCalls = 0;
  const fallbackSpawn = (_bin, args) => {
    if (args[0] === 'app-server') {
      appAttempts += 1;
      return makeFakeAppServerProcess({
        pid: 62101,
        failInitialize: { code: -32601, message: 'unknown subcommand app-server' },
      });
    }
    execFallbackCalls += 1;
    const outIdx = args.indexOf('-o');
    const outPath = args[outIdx + 1];
    const child = makeFakeExecChild(62102);
    setImmediate(() => {
      fs.writeFileSync(
        outPath,
        JSON.stringify({ verdict: 'APPROVE', summary: 'Fallback exec succeeded.', findings: [], commands_run: [] }),
        'utf8',
      );
      child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thr_fb_1' })}\n`);
      child.stdout.end();
      child.emit('close', 0, null);
    });
    return child;
  };

  const fbRes = await runCodexReview(
    { cwd: wtDir, prompt: 'Fallback review' },
    { ...baseOpts, useAppServer: true, spawnFn: fallbackSpawn },
  );
  assert.equal(fbRes.ok, true);
  assert.equal(appAttempts, 1);
  assert.equal(execFallbackCalls, 1);

  // 2. Post-turn/start crash (`preSubmission === false`) MUST NOT replay via fallback exec
  let postSubmitExecCalls = 0;
  const crashAfterStartSpawn = (_bin, args) => {
    if (args[0] === 'app-server') {
      return makeFakeAppServerProcess({
        pid: 62201,
        onRpc(msg, proc) {
          if (msg.method === 'thread/start') {
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_crash' } } });
          } else if (msg.method === 'turn/start') {
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu_crash', status: 'inProgress' } } });
            queueMicrotask(() => {
              proc.emit('exit', 1, null);
              proc.emit('close', 1, null);
            });
          }
        },
      });
    }
    postSubmitExecCalls += 1;
    return makeFakeExecChild(62202);
  };

  const noReplayRes = await runCodexExec(
    { cwd: wtDir, prompt: 'Crash after start', owned_files: ['src/owned.mjs'] },
    { ...baseOpts, useAppServer: true, spawnFn: crashAfterStartSpawn },
  );
  assert.equal(noReplayRes.ok, false);
  assert.equal(postSubmitExecCalls, 0);

  // 3. Pre-submission `app_server_rpc_error` (e.g. auth / quota error) MUST NOT fall back
  let rpcErrExecCalls = 0;
  const rpcErrSpawn = (_bin, args) => {
    if (args[0] === 'app-server') {
      return makeFakeAppServerProcess({
        pid: 62301,
        onRpc(msg, proc) {
          if (msg.method === 'thread/start') {
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: '401 Unauthorized invalid api key' } });
          }
        },
      });
    }
    rpcErrExecCalls += 1;
    return makeFakeExecChild(62302);
  };

  const authErrRes = await runCodexReview(
    { cwd: wtDir, prompt: 'Auth fail' },
    { ...baseOpts, useAppServer: true, spawnFn: rpcErrSpawn },
  );
  assert.equal(authErrRes.ok, false);
  assert.equal(authErrRes.error, 'codex_exec_failed');
  assert.equal(rpcErrExecCalls, 0);
});

test('Cross-process worktree lease blocks concurrent writer across independent MCP registries and releases after post-turn audit', async (t) => {
  const sb = makeSandbox('cdx-wt-lease-');
  t.after(async () => {
    await closeSharedCodexRuntime();
    sb.cleanup();
  });
  const { wtDir } = initRepoWithWorktree(sb.root);

  const externalLease = acquireWorktreeLease(
    wtDir,
    { jobId: 'cdx-other-proc', instanceId: 'mcp-other', pid: process.pid, mode: 'exec' },
    { stateDir: sb.stateDir, platform: process.platform },
  );
  assert.equal(externalLease.ok, true);

  let spawnedWhenBusy = false;
  const blocked = await runCodexExec(
    { cwd: wtDir, prompt: 'Try write while leased', owned_files: ['src/owned.mjs'] },
    {
      homeDir: sb.homeDir,
      codexHome: sb.codexHome,
      stateDir: sb.stateDir,
      jobRegistry: new Map(),
      activeExecCwds: new Set(),
      checkBinaryFn: () => ({ available: true, bin: 'codex', version: '0.180.0' }),
      spawnFn: () => {
        spawnedWhenBusy = true;
        return makeFakeExecChild(63001);
      },
      env: {},
    },
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'worktree_busy');
  assert.equal(spawnedWhenBusy, false);

  externalLease.release();
  assert.equal(inspectWorktreeLease(wtDir, { stateDir: sb.stateDir }).active, false);
});

test('Live mid-turn guard interrupts out-of-scope diffs, destructive git/rm commands, and shell-redirect writes', async (t) => {
  const sb = makeSandbox('cdx-live-guard-');
  t.after(async () => {
    await closeSharedCodexRuntime();
    sb.cleanup();
  });
  const { wtDir } = initRepoWithWorktree(sb.root);

  assert.equal(isForbiddenExecCommand('git commit -m "sneaky"', { worktreeRoot: wtDir, ownedNormalized: ['src'] }), true);
  assert.equal(isForbiddenExecCommand('git -C . reset --hard', { worktreeRoot: wtDir, ownedNormalized: ['src'] }), true);
  assert.equal(isForbiddenExecCommand('rm -rf src/unowned.mjs', { worktreeRoot: wtDir, ownedNormalized: ['src/owned.mjs'] }), true);
  assert.equal(isForbiddenExecCommand('rm -rf $TMPDIR/build-cache', { worktreeRoot: wtDir, ownedNormalized: ['src/owned.mjs'] }), false);
  assert.equal(isForbiddenExecCommand('git status --short', { worktreeRoot: wtDir, ownedNormalized: ['src/owned.mjs'] }), false);

  const runScenario = async (scenarioFn) => {
    let interruptedReceived = false;
    const pool = createCodexAppPool({
      maxWorkers: 1,
      platform: 'darwin',
      killFn: () => {},
      spawnFn: () =>
        makeFakeAppServerProcess({
          pid: 64001,
          onRpc(msg, proc) {
            if (msg.method === 'thread/start') {
              proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_guard' } } });
            } else if (msg.method === 'turn/start') {
              proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu_guard', status: 'inProgress' } } });
              proc.pushWire({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr_guard', turn: { id: 'tu_guard', status: 'inProgress' } } });
              scenarioFn(proc);
            } else if (msg.method === 'turn/interrupt') {
              interruptedReceived = true;
              proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: {} });
              proc.pushWire({
                jsonrpc: '2.0',
                method: 'turn/completed',
                params: { threadId: 'thr_guard', turn: { id: 'tu_guard', status: 'interrupted' } },
              });
            }
          },
        }),
    });
    try {
      const res = await runCodexExec(
        { cwd: wtDir, prompt: 'Run guard scenario', owned_files: ['src/owned.mjs'] },
        {
          homeDir: sb.homeDir,
          codexHome: sb.codexHome,
          stateDir: sb.stateDir,
          appPool: pool,
          useAppServer: true,
          checkBinaryFn: () => ({ available: true, bin: 'codex', version: '0.180.0' }),
          env: {},
        },
      );
      return { res, interruptedReceived };
    } finally {
      await pool.closeAll();
    }
  };

  // Scenario A: turn/diff/updated touches unowned file
  const diffViolation = await runScenario((proc) => {
    proc.pushWire({
      jsonrpc: '2.0',
      method: 'turn/diff/updated',
      params: {
        threadId: 'thr_guard',
        turnId: 'tu_guard',
        diff: '--- a/src/unowned.mjs\n+++ b/src/unowned.mjs\n@@ -1 +1 @@\n-1\n+2\n',
      },
    });
  });
  assert.equal(diffViolation.interruptedReceived, true);
  assert.equal(diffViolation.res.ok, false);
  assert.equal(diffViolation.res.error, 'live_scope_violation');
  assert.equal(diffViolation.res.scope_clean, false);
  assert.equal(diffViolation.res.needs_audit, true);

  // Scenario B: item/started commandExecution runs `git commit`
  const gitViolation = await runScenario((proc) => {
    proc.pushWire({
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr_guard',
        turnId: 'tu_guard',
        item: { id: 'cmd-bad', type: 'commandExecution', command: 'git commit -am "forbidden"' },
      },
    });
  });
  assert.equal(gitViolation.interruptedReceived, true);
  assert.equal(gitViolation.res.ok, false);
  assert.equal(gitViolation.res.error, 'forbidden_git_or_rm_command');
  assert.equal(gitViolation.res.scope_clean, false);
  assert.equal(gitViolation.res.needs_audit, true);

  // Scenario C: shell redirect writes out-of-scope file bypassing turn/diff/updated, caught on onCommandCompleted
  const redirectViolation = await runScenario((proc) => {
    fs.writeFileSync(path.join(wtDir, 'src', 'unowned.mjs'), 'export const b = 999;\n', 'utf8');
    proc.pushWire({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr_guard',
        turnId: 'tu_guard',
        item: { id: 'cmd-redir', type: 'commandExecution', command: 'node -e "/* redirect */"', exitCode: 0 },
      },
    });
  });
  gitIn(wtDir, ['checkout', '--', 'src/unowned.mjs']);
  assert.equal(redirectViolation.interruptedReceived, true);
  assert.equal(redirectViolation.res.ok, false);
  assert.equal(redirectViolation.res.error, 'live_scope_violation');
  assert.deepEqual(redirectViolation.res.out_of_scope_files, ['src/unowned.mjs']);
});

test('Daemon codex-mcp-jobs broker + MCP server IPC: auth, frozen JobSnapshot, live steer, interrupt, openTui, progress & WS roles', async (t) => {
  const sb = makeSandbox('cdx-ipc-e2e-');
  const launchedTerminals = [];
  const broker = await initCodexMcpJobsBroker({
    stateDir: sb.stateDir,
    homeDir: sb.homeDir,
    env: {},
    launchTerminalFn: async (spec) => {
      launchedTerminals.push(spec);
      return { ok: true, launched: true, launcher: 'mock_tui' };
    },
  });
  t.after(async () => {
    await broker.close();
    await closeSharedCodexRuntime();
    sb.cleanup();
  });

  if (process.platform !== 'win32') {
    const tokMode = fs.statSync(broker.paths.tokenPath).mode & 0o777;
    const sockMode = fs.statSync(broker.paths.sockPath).mode & 0o777;
    assert.equal(tokMode, 0o600);
    assert.equal(sockMode, 0o600);
  }

  // 1. Unauthenticated raw socket MUST NOT inject job_update
  await new Promise((resolve) => {
    const rogue = net.createConnection(broker.paths.sockPath, () => {
      rogue.write(`${JSON.stringify({ type: 'hello', token: 'bad-token', instanceId: 'mcp-rogue', pid: 123 })}\n`);
      rogue.write(`${JSON.stringify({ type: 'job_update', instanceId: 'mcp-rogue', job: { jobId: 'cdx-rogue', status: 'running' } })}\n`);
    });
    rogue.on('close', resolve);
    rogue.on('error', resolve);
  });
  assert.deepEqual((await handleCodexRpc('codex.mcpJobs.list', {}, { broker })).jobs, []);

  // 2. Live MCP server with warm app-server + progressToken + steer + openTui
  const { wtDir } = initRepoWithWorktree(sb.root);
  let finishTurn = null;
  const receivedSteers = [];

  const mcpIn = new PassThrough();
  const mcpOut = new PassThrough();
  const mcpFrames = [];
  let outBuf = '';
  mcpOut.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    const lines = outBuf.split('\n');
    outBuf = lines.pop() || '';
    for (const l of lines) if (l.trim()) mcpFrames.push(JSON.parse(l));
  });

  const mcpServer = createMcpServer({
    input: mcpIn,
    output: mcpOut,
    skipStartupReap: true,
    homeDir: sb.homeDir,
    codexHome: sb.codexHome,
    stateDir: sb.stateDir,
    useAppServer: true,
    killFn: () => {},
    checkBinaryFn: () => ({ available: true, bin: 'codex', version: '0.180.0' }),
    env: {},
    spawnFn: () =>
      makeFakeAppServerProcess({
        pid: 65001,
        onRpc(msg, proc) {
          if (msg.method === 'thread/start') {
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_live_100' } } });
          } else if (msg.method === 'turn/start') {
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_live_1', status: 'inProgress' } } });
            proc.pushWire({
              jsonrpc: '2.0',
              method: 'turn/started',
              params: { threadId: 'thr_live_100', turn: { id: 'turn_live_1', status: 'inProgress' } },
            });
            proc.pushWire({
              jsonrpc: '2.0',
              method: 'item/started',
              params: {
                threadId: 'thr_live_100',
                turnId: 'turn_live_1',
                item: { id: 'c1', type: 'commandExecution', command: 'node --test src/owned.mjs' },
              },
            });
            finishTurn = () => {
              fs.writeFileSync(path.join(wtDir, 'src', 'owned.mjs'), 'export const a = 42;\n', 'utf8');
              proc.pushWire({
                jsonrpc: '2.0',
                method: 'item/completed',
                params: {
                  threadId: 'thr_live_100',
                  turnId: 'turn_live_1',
                  item: { id: 'c1', type: 'commandExecution', command: 'node --test src/owned.mjs', exitCode: 0 },
                },
              });
              proc.pushWire({
                jsonrpc: '2.0',
                method: 'item/completed',
                params: {
                  threadId: 'thr_live_100',
                  turnId: 'turn_live_1',
                  item: {
                    id: 'm-final',
                    type: 'agentMessage',
                    text: JSON.stringify({
                      status: 'DONE',
                      summary: 'Implemented with live steer.',
                      files_modified: ['src/owned.mjs'],
                      commands_run: ['node --test src/owned.mjs'],
                      verification: '1/1 pass',
                      risks_or_notes: [],
                    }),
                  },
                },
              });
              proc.pushWire({
                jsonrpc: '2.0',
                method: 'turn/completed',
                params: { threadId: 'thr_live_100', turn: { id: 'turn_live_1', status: 'completed' } },
              });
            };
          } else if (msg.method === 'turn/steer') {
            receivedSteers.push(msg.params);
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turnId: 'turn_live_1' } });
          }
        },
      }),
  });
  t.after(() => mcpServer.shutdown('test_end'));

  mcpIn.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 77,
      method: 'tools/call',
      params: {
        name: 'codex_exec',
        _meta: { progressToken: 'prog-77' },
        arguments: { cwd: wtDir, prompt: 'Update owned.mjs', owned_files: ['src/owned.mjs'] },
      },
    })}\n`,
  );

  // Wait for running JobSnapshot with turnId to appear in broker
  const activeSnap = await waitFor(async () => {
    const listed = await handleCodexRpc('codex.mcpJobs.list', { cwd: path.join(wtDir, 'src') }, { broker });
    return listed.jobs.find((j) => j.turnId === 'turn_live_1' && j.canSteer) || null;
  });

  // Verify exact 28-field frozen JobSnapshot schema
  assert.deepEqual(Object.keys(activeSnap).sort(), FROZEN_SNAPSHOT_KEYS);
  assert.equal(activeSnap.kind, 'exec');
  assert.equal(activeSnap.mode, 'exec');
  assert.equal(activeSnap.engine, 'warm_app_server');
  assert.equal(activeSnap.canSteer, true);
  assert.equal(activeSnap.canInterrupt, true);
  assert.equal(activeSnap.canOpenTui, false);

  // openTui blocked while lease/turn is active AND blocks command injection threadId
  const badTui = await handleCodexRpc('codex.mcpJobs.openTui', { cwd: wtDir, threadId: 'thr_1; touch /tmp/pwn' }, { broker });
  assert.equal(badTui.ok, false);
  assert.equal(badTui.error, 'invalid_thread_id');

  const busyTui = await handleCodexRpc('codex.mcpJobs.openTui', { cwd: wtDir, threadId: 'thr_live_100' }, { broker });
  assert.equal(busyTui.ok, false);
  assert.equal(busyTui.error, 'worktree_busy');

  // Stale expectedTurnId rejected with turn_id_mismatch + activeTurnId
  const staleSteer = await handleCodexRpc(
    'codex.mcpJobs.steer',
    { instanceId: activeSnap.instanceId, jobId: activeSnap.jobId, expectedTurnId: 'stale_turn', text: 'Wrong turn' },
    { broker },
  );
  assert.equal(staleSteer.ok, false);
  assert.equal(staleSteer.error, 'turn_id_mismatch');
  assert.equal(staleSteer.activeTurnId, 'turn_live_1');

  // Remote WS Gateway role enforcement (`observe` allowed on list, rejected on steer/interrupt; `steer` allowed)
  const fakeUdsClient = {
    async request(method, params) {
      return handleCodexRpc(method, params, { broker });
    },
  };
  let activeRole = 'observe';
  const wsRouter = createWsRpcRouter({
    remoteDir: sb.stateDir,
    auth: {},
    udsClient: fakeUdsClient,
    audit: { append: () => {} },
    verifyClientDeviceLive: () => ({ deviceId: 'dev-1', role: activeRole }),
    maxWritesPerMinute: 30,
    maxConcurrentWrites: 4,
    idempotencyTtlMs: 60_000,
    now: () => Date.now(),
  });
  const callWs = async (reqId, method, params) => {
    const replies = [];
    await wsRouter(
      {
        closed: false,
        clientKey: 'ck-1',
        device: { deviceId: 'dev-1', role: activeRole },
        watchedCids: new Set(),
        socketDestroyed: () => false,
        markAlive: () => {},
        sendJson: (m) => replies.push(m),
      },
      { type: 'req', reqId, method, params },
    );
    return replies[0];
  };

  const obsList = await callWs('r1', 'codex.mcpJobs.list', { cwd: wtDir });
  assert.equal(obsList.ok, true);
  assert.equal(obsList.result.jobs.length, 1);

  const obsSteer = await callWs('r2', 'codex.mcpJobs.steer', {
    instanceId: activeSnap.instanceId,
    jobId: activeSnap.jobId,
    expectedTurnId: 'turn_live_1',
    text: 'Should be blocked',
  });
  assert.equal(obsSteer.ok, false);
  assert.equal(obsSteer.error, 'forbidden_role_observe');

  activeRole = 'steer';
  const okWsSteer = await callWs('r3', 'codex.mcpJobs.steer', {
    instanceId: activeSnap.instanceId,
    jobId: activeSnap.jobId,
    expectedTurnId: 'turn_live_1',
    text: 'Keep export named `a` and set value to 42.',
  });
  assert.equal(okWsSteer.ok, true);
  assert.equal(okWsSteer.result.turnId, 'turn_live_1');
  assert.equal(receivedSteers.length, 1);

  // Complete the warm turn and verify MCP tool result + progress notifications + post-release openTui
  finishTurn();
  const toolResp = await waitFor(() => mcpFrames.find((f) => f.id === 77) || null);
  const progressFrames = mcpFrames.filter((f) => f.method === 'notifications/progress');
  assert.ok(progressFrames.length >= 2);
  assert.ok(progressFrames.every((f) => f.params?.progressToken === 'prog-77'));

  const toolBody = JSON.parse(toolResp.result.content[0].text);
  assert.equal(toolBody.ok, true);
  assert.deepEqual(toolBody.owned_files, ['src/owned.mjs']);
  assert.equal(toolBody.steers_applied?.length, 1);
  assert.match(toolBody.steers_applied[0].text, /set value to 42/);

  const doneSnap = await waitFor(async () => {
    const listed = await handleCodexRpc('codex.mcpJobs.list', { cwd: wtDir }, { broker });
    return listed.jobs.find((j) => j.jobId === activeSnap.jobId && j.status === 'completed') || null;
  });
  assert.equal(doneSnap.steerCount, 1);
  assert.equal(doneSnap.canSteer, false);
  assert.equal(doneSnap.canInterrupt, false);
  assert.equal(doneSnap.canOpenTui, true);

  const openOk = await handleCodexRpc('codex.mcpJobs.openTui', { cwd: wtDir, threadId: 'thr_live_100' }, { broker });
  assert.equal(openOk.ok, true);
  assert.equal(launchedTerminals.length, 1);
  assert.equal(launchedTerminals[0].cwd, wtDir);
  assert.equal(launchedTerminals[0].threadId, 'thr_live_100');

  // 3. Bounded ring buffer (<= 48 jobs) + disconnect marks running jobs cancelled
  const token = fs.readFileSync(broker.paths.tokenPath, 'utf8').trim();
  await new Promise((resolve) => {
    const bulk = net.createConnection(broker.paths.sockPath, () => {
      bulk.write(`${JSON.stringify({ type: 'hello', token, instanceId: 'mcp-bulk', pid: process.pid })}\n`);
      for (let i = 0; i < 55; i += 1) {
        bulk.write(
          `${JSON.stringify({
            type: 'job_update',
            instanceId: 'mcp-bulk',
            job: { jobId: `cdx-done-${i}`, status: 'completed', startedAt: 1000 + i, updatedAt: 1000 + i },
          })}\n`,
        );
      }
      bulk.write(
        `${JSON.stringify({
          type: 'job_update',
          instanceId: 'mcp-bulk',
          job: { jobId: 'cdx-orphan-run', status: 'running', turnId: 'tu-orphan', startedAt: 9000, updatedAt: 9000 },
        })}\n`,
      );
      setTimeout(() => {
        bulk.destroy();
        resolve();
      }, 40);
    });
  });

  const afterBulk = await waitFor(async () => {
    const listed = await handleCodexRpc('codex.mcpJobs.list', {}, { broker });
    const orphan = listed.jobs.find((j) => j.jobId === 'cdx-orphan-run');
    return orphan && orphan.status === 'cancelled' ? listed : null;
  });
  assert.ok(afterBulk.jobs.length <= MAX_BROKER_JOBS);

  // 4. cancelJob on an active warm job interrupts cleanly via job.cancelFn
  const cancelRegistry = new Map();
  let warmCancelInterrupted = false;
  const cancelPool = createCodexAppPool({
    maxWorkers: 1,
    platform: 'darwin',
    killFn: () => {},
    spawnFn: () =>
      makeFakeAppServerProcess({
        pid: 65999,
        onRpc(msg, proc) {
          if (msg.method === 'thread/start') {
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_cancel_1' } } });
          } else if (msg.method === 'turn/start') {
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu_cancel_1', status: 'inProgress' } } });
            proc.pushWire({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr_cancel_1', turn: { id: 'tu_cancel_1', status: 'inProgress' } } });
          } else if (msg.method === 'turn/interrupt') {
            warmCancelInterrupted = true;
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: {} });
            proc.pushWire({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_cancel_1', turn: { id: 'tu_cancel_1', status: 'interrupted' } } });
          }
        },
      }),
  });
  try {
    const reviewPromise = runCodexReview(
      { cwd: wtDir, prompt: 'Long warm review' },
      {
        homeDir: sb.homeDir,
        codexHome: sb.codexHome,
        stateDir: sb.stateDir,
        jobId: 'cdx-warm-cancel',
        jobRegistry: cancelRegistry,
        appPool: cancelPool,
        useAppServer: true,
        checkBinaryFn: () => ({ available: true, bin: 'codex', version: '0.180.0' }),
        env: {},
      },
    );
    await waitFor(() => cancelRegistry.get('cdx-warm-cancel')?.turnId === 'tu_cancel_1');
    const cRes = await cancelJob('cdx-warm-cancel', 'user_cancel', { jobRegistry: cancelRegistry });
    assert.equal(cRes.ok, true);
    const revOut = await reviewPromise;
    assert.equal(revOut.ok, false);
    assert.equal(revOut.error, 'codex_cancelled');
    assert.equal(warmCancelInterrupted, true);
  } finally {
    await cancelPool.closeAll();
  }

  // 5. Remote bridge UDS enforces udsWriteToken on codex.mcpJobs.{steer,interrupt} and permits codex.mcpJobs.list
  const remoteDir = path.join(sb.root, 'rem');
  const bridge = await initRemoteBridge({
    env: {
      MAGA_REMOTE_DIR: remoteDir,
      MAGA_REMOTE_UDS_TOKEN: 'secret-uds-tok-1234',
      ANTI_CLAUDE_STATE_DIR: sb.stateDir,
    },
  });
  try {
    const udsCall = (frame) =>
      new Promise((resolve, reject) => {
        const sock = net.createConnection(bridge.paths.sockPath, () => {
          sock.write(`${JSON.stringify(frame)}\n`);
        });
        let b = '';
        sock.on('data', (c) => {
          b += c.toString('utf8');
          const nl = b.indexOf('\n');
          if (nl !== -1) {
            sock.destroy();
            resolve(JSON.parse(b.slice(0, nl)));
          }
        });
        sock.on('error', reject);
      });

    const listUds = await udsCall({ id: 'u1', method: 'codex.mcpJobs.list', params: {} });
    assert.equal(listUds.ok, true);

    const unauthSteer = await udsCall({ id: 'u2', method: 'codex.mcpJobs.steer', params: {} });
    assert.equal(unauthSteer.ok, false);
    assert.equal(unauthSteer.error, 'uds_unauthorized');

    const unauthInterrupt = await udsCall({ id: 'u3', method: 'codex.mcpJobs.interrupt', params: {} });
    assert.equal(unauthInterrupt.ok, false);
    assert.equal(unauthInterrupt.error, 'uds_unauthorized');

    const authInterrupt = await udsCall({
      id: 'u4',
      method: 'codex.mcpJobs.interrupt',
      udsToken: 'secret-uds-tok-1234',
      params: { instanceId: 'mcp-none', jobId: 'cdx-none' },
    });
    assert.equal(authInterrupt.ok, true);
    assert.equal(authInterrupt.result.ok, false);
  } finally {
    await shutdownRemoteBridge();
  }
});
