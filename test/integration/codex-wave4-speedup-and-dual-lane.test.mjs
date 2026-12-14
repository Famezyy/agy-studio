/**
 * Spec-First TDD integration tests for Codex Wave 4A & 4B:
 *   4A.1: Canonical scratchDir isolation, TMPDIR/TEMP/TMP/NODE_DISABLE_COMPILE_CACHE/CLT PATH,
 *         resume --add-dir & writable_roots placement, and unresolved-kill cleanup deferral
 *   4A.2: buildCodexExecPrompt scratchDir permission, batched reads, single targeted verification,
 *         AC-to-test verification map, and conditional core/shared/ build:hooks carve-out
 *   4A.3: codex_status content-fingerprint server_freshness (mtime-immune, byte-drift aware)
 *   4A.4: D2 Carbon deadlock parity, duplicate structured REVISE guard, namespace separator parity,
 *         and buildOpusHandoffBrief explicit override precedence
 *   4A.5: Plan-Time single-field Lane reminder in buildPlanDelegationOverwrite (fresh Pro & >=3 files)
 *   4B.1: runCodexExec git_common_dir & changed_file_hashes persistence; detectCodexAuthoredOverlap
 *         across merged child worktrees (after removal, post-merge tweak, squash transfer) with sibling isolation
 *   4B.2: Full zero-mock Dual-Lane producer->consumer seam chain (child codex_exec -> merge -> remove ->
 *         evaluatePreflight -> collectStudioOverview -> Remote PWA & Desktop UI)
 *
 * Hermetic (Law 8 / I8): mkdtemp + explicit DI only; zero live host state.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
  buildCodexExecPrompt,
  runCodexExec,
  runCodexResume,
} from '../../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs';
import { createMcpServer } from '../../studio/plugin/maga-codex/mcp/codex-mcp-server.mjs';
import {
  detectCodexAuthoredOverlap,
  evaluateCodexCompletion,
} from '../../studio/plugin/maga-opus-gate/hooks/lib/proposal-builder.mjs';
import {
  clearGateState,
  evaluateHookEvent,
  evaluatePreflight,
} from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import { loadConvState } from '../../studio/plugin/maga-opus-gate/hooks/lib/conversation-state.mjs';
import { buildPlanDelegationOverwrite } from '../../studio/plugin/maga-opus-gate/hooks/lib/fleet-p0.mjs';
import { isCodexWriteDelegationTool } from '../../studio/plugin/maga-opus-gate/hooks/roles/review-gate.mjs';
import { buildOpusHandoffBrief } from '../../core/daemon/services/opus-gate-service.mjs';
import { collectStudioOverview } from '../../core/daemon/remote/studio-bridge.mjs';
import { renderOpusGateBanner } from '../../remote/pwa/src/studio-panel.mjs';
import { resolveAutonomyPillViewModel } from '../../studio/modules/autonomy/viewmodel.mjs';

const realNative = fs.realpathSync.native || fs.realpathSync;

function makeTempEnv(prefix = 'codex-wave4a-') {
  const root = realNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const homeDir = path.join(root, 'home');
  const codexHome = path.join(homeDir, '.codex');
  const stateDir = path.join(root, 'state');
  const conversationsDir = path.join(root, 'conversations');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  const quotaStateFile = path.join(stateDir, 'quota-state.json');
  const tmpReal = path.join(root, 'tmp-real');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(proposalsDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.mkdirSync(tmpReal, { recursive: true });
  return {
    root,
    homeDir,
    codexHome,
    stateDir,
    conversationsDir,
    proposalsDir,
    pluginDataDir,
    prefsFile,
    quotaStateFile,
    tmpReal,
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

function initGitRepoWithWorktree(baseDir, branchName = 'feat/wave4a-work') {
  const mainRepo = path.join(baseDir, 'main-repo');
  const wtDir = path.join(baseDir, 'wt-feature');
  fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
  gitIn(mainRepo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(mainRepo, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
  gitIn(mainRepo, ['add', '.']);
  gitIn(mainRepo, ['commit', '-m', 'init']);
  gitIn(mainRepo, ['worktree', 'add', '-b', branchName, wtDir]);
  return { mainRepo: realNative(mainRepo), wtDir: realNative(wtDir) };
}

function makeFakeChild(pid = 79001) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdinChunks = [];
  child.stdin = new PassThrough();
  child.stdin.on('data', (c) => child.stdinChunks.push(c.toString('utf8')));
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

function isInsideDir(candidate, parentDir) {
  const rel = path.relative(parentDir, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

test('Wave 4A.1: codex_exec & codex_resume isolate canonical scratchDir, pre-wire TMPDIR/TEMP/TMP/NODE_DISABLE_COMPILE_CACHE/CLT PATH, and defer cleanup on unresolved kill', async (t) => {
  const sb = makeTempEnv('codex-w4a1-');
  t.after(sb.cleanup);

  const { wtDir } = initGitRepoWithWorktree(sb.root, 'feat/w4a1');
  fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "openai"\n', 'utf8');
  fs.writeFileSync(
    sb.prefsFile,
    JSON.stringify({ codexPluginEnabled: true, codexExecEnabled: true }),
    'utf8'
  );

  // Use a symlinked tmpBaseDir when supported so canonicalization (realpathSync.native) is genuinely exercised.
  let tmpBaseForTest = sb.tmpReal;
  const tmpLink = path.join(sb.root, 'tmp-link');
  try {
    fs.symlinkSync(sb.tmpReal, tmpLink, 'dir');
    tmpBaseForTest = tmpLink;
  } catch {}

  const cltGitPath = '/Library/Developer/CommandLineTools/usr/bin/git';
  const darwinFsMod = {
    ...fs,
    existsSync: (p) => (p === cltGitPath ? true : fs.existsSync(p)),
  };
  const baseExecFileSync = (cmd, args) =>
    cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { encoding: 'utf8' });

  const boundSid = '0194f1a2-4a01-7d8e-9f01-23456789abcd';

  // 1. Darwin exec: canonical scratchDir, --add-dir, TMPDIR, NODE_DISABLE_COMPILE_CACHE, CLT PATH, cleanup on close
  let execArgs = null;
  let execSpawnOpts = null;
  let execOutPath = null;
  let execScratchDir = null;
  let scratchExistedDuringSpawn = false;
  let scratchCanonicalDuringSpawn = null;

  const execRes = await runCodexExec(
    { cwd: wtDir, prompt: 'Update app.mjs', owned_files: ['src/app.mjs'] },
    {
      homeDir: sb.homeDir,
      codexHome: sb.codexHome,
      stateDir: sb.stateDir,
      tmpBaseDir: tmpBaseForTest,
      platform: 'darwin',
      fsMod: darwinFsMod,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
      execFileSyncFn: baseExecFileSync,
      spawnFn: (_bin, args, spawnOpts) => {
        execArgs = args;
        execSpawnOpts = spawnOpts;
        execOutPath = args[args.indexOf('-o') + 1];
        const addDirIdx = args.indexOf('--add-dir');
        execScratchDir = addDirIdx >= 0 ? args[addDirIdx + 1] : null;
        scratchExistedDuringSpawn = Boolean(execScratchDir && fs.existsSync(execScratchDir));
        scratchCanonicalDuringSpawn = scratchExistedDuringSpawn ? realNative(execScratchDir) : null;
        const child = makeFakeChild(79101);
        setImmediate(() => {
          child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: boundSid })}\n`);
          fs.writeFileSync(
            execOutPath,
            JSON.stringify({
              status: 'DONE',
              summary: 'Updated app.mjs',
              files_modified: [],
              commands_run: [],
              verification: 'ok',
              risks_or_notes: [],
            }),
            'utf8'
          );
          child.stdout.end();
          child.emit('close', 0, null);
        });
        return child;
      },
    }
  );

  assert.equal(execRes.ok, true);
  assert.ok(execArgs.includes('--add-dir'), 'codex_exec must pass --add-dir <scratchDir>');
  assert.ok(typeof execScratchDir === 'string' && execScratchDir.length > 0);
  assert.equal(scratchExistedDuringSpawn, true, 'scratchDir must exist on disk during spawn');
  assert.equal(
    scratchCanonicalDuringSpawn,
    execScratchDir,
    'scratchDir passed to CLI/env must be canonical (realpathSync.native)'
  );
  assert.equal(isInsideDir(execScratchDir, wtDir), false, 'scratchDir must NOT be inside or equal to wtDir');
  assert.notEqual(
    path.dirname(execOutPath),
    execScratchDir,
    'result.json must live in parent tmpDir, strictly separate from scratchDir'
  );
  assert.equal(
    isInsideDir(execOutPath, execScratchDir),
    false,
    'result.json must NOT reside inside scratchDir'
  );
  assert.equal(execSpawnOpts.env.TMPDIR, execScratchDir);
  assert.equal(execSpawnOpts.env.NODE_DISABLE_COMPILE_CACHE, '1');
  assert.equal(
    String(execSpawnOpts.env.PATH || '').startsWith('/Library/Developer/CommandLineTools/usr/bin:'),
    true,
    'darwin PATH must prepend /Library/Developer/CommandLineTools/usr/bin: when CLT git exists'
  );
  assert.equal(fs.existsSync(path.dirname(execOutPath)), false, 'tmpDir must be removed after normal close');
  assert.equal(fs.existsSync(execScratchDir), false, 'scratchDir must be removed after normal close');

  // 2. Win32 exec: TEMP & TMP pre-wired to scratchDir alongside NODE_DISABLE_COMPILE_CACHE
  let winArgs = null;
  let winSpawnOpts = null;
  let winScratchDir = null;
  const winRes = await runCodexExec(
    { cwd: wtDir, prompt: 'Win32 env check', owned_files: ['src/app.mjs'], ephemeral: true },
    {
      homeDir: sb.homeDir,
      codexHome: sb.codexHome,
      stateDir: sb.stateDir,
      tmpBaseDir: sb.tmpReal,
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32' },
      execFileSyncFn: baseExecFileSync,
      spawnFn: (_bin, args, spawnOpts) => {
        winArgs = args;
        winSpawnOpts = spawnOpts;
        const addDirIdx = args.indexOf('--add-dir');
        winScratchDir = addDirIdx >= 0 ? args[addDirIdx + 1] : null;
        const outPath = args[args.indexOf('-o') + 1];
        const child = makeFakeChild(79102);
        setImmediate(() => {
          fs.writeFileSync(
            outPath,
            JSON.stringify({
              status: 'DONE',
              summary: 'Win32 ok',
              files_modified: [],
              commands_run: [],
              verification: 'ok',
              risks_or_notes: [],
            }),
            'utf8'
          );
          child.emit('close', 0, null);
        });
        return child;
      },
    }
  );
  assert.equal(winRes.ok, true);
  assert.ok(winArgs.includes('--add-dir'));
  assert.ok(typeof winScratchDir === 'string' && winScratchDir.length > 0);
  assert.equal(winSpawnOpts.env.TEMP, winScratchDir);
  assert.equal(winSpawnOpts.env.TMP, winScratchDir);
  assert.equal(winSpawnOpts.env.NODE_DISABLE_COMPILE_CACHE, '1');

  // 3. Resume: -C <wtDir> and --add-dir <scratchDir> before 'resume', plus workspace-write & writable_roots
  let resumeArgs = null;
  let resumeSpawnOpts = null;
  let resumeOutPath = null;
  let resumeScratchDir = null;
  const resumeRes = await runCodexResume(
    { cwd: wtDir, session_id: boundSid, prompt: 'Continue edit', owned_files: ['src/app.mjs'] },
    {
      homeDir: sb.homeDir,
      codexHome: sb.codexHome,
      stateDir: sb.stateDir,
      tmpBaseDir: tmpBaseForTest,
      platform: 'darwin',
      fsMod: darwinFsMod,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
      execFileSyncFn: baseExecFileSync,
      spawnFn: (_bin, args, spawnOpts) => {
        resumeArgs = args;
        resumeSpawnOpts = spawnOpts;
        resumeOutPath = args[args.indexOf('-o') + 1];
        const addDirIdx = args.indexOf('--add-dir');
        resumeScratchDir = addDirIdx >= 0 ? args[addDirIdx + 1] : null;
        const child = makeFakeChild(79103);
        setImmediate(() => {
          fs.writeFileSync(
            resumeOutPath,
            JSON.stringify({
              status: 'DONE',
              summary: 'Resumed ok',
              files_modified: [],
              commands_run: [],
              verification: 'ok',
              risks_or_notes: [],
            }),
            'utf8'
          );
          child.emit('close', 0, null);
        });
        return child;
      },
    }
  );
  assert.equal(resumeRes.ok, true);
  const cIdx = resumeArgs.indexOf('-C');
  const addDirIdx = resumeArgs.indexOf('--add-dir');
  const resumeIdx = resumeArgs.indexOf('resume');
  assert.ok(cIdx >= 0 && resumeArgs[cIdx + 1] === wtDir, '-C <wtDir> must be present');
  assert.ok(addDirIdx >= 0 && typeof resumeScratchDir === 'string' && resumeScratchDir.length > 0);
  assert.ok(resumeIdx > cIdx && resumeIdx > addDirIdx, '-C and --add-dir must appear before resume');
  assert.ok(cIdx < addDirIdx, '--add-dir <scratchDir> must appear after -C <wtDir> and before resume');
  assert.deepEqual(
    resumeArgs.slice(resumeIdx, resumeIdx + 3),
    ['resume', '-c', 'sandbox_mode="workspace-write"'],
    'resume must pass -c sandbox_mode="workspace-write"'
  );
  const expectedWritableRoot = `sandbox_workspace_write.writable_roots=[${JSON.stringify(resumeScratchDir)}]`;
  assert.ok(
    resumeArgs.some((arg, i) => arg === '-c' && resumeArgs[i + 1] === expectedWritableRoot),
    `resume must pass -c ${expectedWritableRoot}`
  );
  assert.equal(resumeArgs.includes('--sandbox'), false);
  assert.equal(resumeSpawnOpts.env.TMPDIR, resumeScratchDir);
  assert.equal(resumeSpawnOpts.env.NODE_DISABLE_COMPILE_CACHE, '1');
  assert.equal(fs.existsSync(path.dirname(resumeOutPath)), false, 'resume tmpDir must be cleaned after close');

  // 4. Unresolved-kill cleanup deferral: tmpDir survives timeout until delayed close fires
  const zombieChild = makeFakeChild(79104);
  const unresReg = new Map();
  const unresCwds = new Set();
  let zombieTmpDir = null;
  let zombieScratchDir = null;
  const unresRes = await runCodexExec(
    { cwd: wtDir, prompt: 'Unresolved timeout', owned_files: ['src/app.mjs'] },
    {
      homeDir: sb.homeDir,
      codexHome: sb.codexHome,
      stateDir: sb.stateDir,
      tmpBaseDir: sb.tmpReal,
      platform: 'darwin',
      env: {},
      timeoutMs: 25,
      killGraceMs: 15,
      jobRegistry: unresReg,
      activeExecCwds: unresCwds,
      execFileSyncFn: baseExecFileSync,
      killFn: () => {
        const err = new Error('EPERM');
        err.code = 'EPERM';
        throw err;
      },
      spawnFn: (_bin, args) => {
        zombieTmpDir = path.dirname(args[args.indexOf('-o') + 1]);
        const idx = args.indexOf('--add-dir');
        zombieScratchDir = idx >= 0 ? args[idx + 1] : null;
        return zombieChild;
      },
    }
  );
  assert.equal(unresRes.code, 'codex_timeout');
  assert.equal(unresRes.cleanup_unresolved, true);
  assert.ok(zombieTmpDir, 'captured zombie tmpDir');
  assert.equal(
    fs.existsSync(zombieTmpDir),
    true,
    'tmpDir must NOT be deleted synchronously before delayed close on unresolved kill'
  );
  if (zombieScratchDir) {
    assert.equal(fs.existsSync(zombieScratchDir), true, 'scratchDir must remain until delayed close');
  }

  zombieChild.emit('close', null, 'SIGKILL');
  assert.equal(fs.existsSync(zombieTmpDir), false, 'tmpDir must be cleaned up once delayed close fires');
  assert.equal(unresCwds.size, 0);
  assert.equal(unresReg.size, 0);
});

test('Wave 4A.2: buildCodexExecPrompt allows scratchDir writes, enforces batched reads, single targeted verification, core/shared build:hooks carve-out & AC-to-test map', () => {
  const promptCore = buildCodexExecPrompt('Implement feature', ['core/shared/foo.mjs'], {
    scratchDir: '/tmp/scratch-xyz',
  });

  // Temporary file carve-out inside scratchDir ($TMPDIR) while forbidding other external writes
  assert.ok(promptCore.includes('/tmp/scratch-xyz'), 'prompt must include injected scratchDir path');
  assert.match(promptCore, /TMPDIR/, 'prompt must mention $TMPDIR');
  assert.match(
    promptCore,
    /(?:temp(?:orary)?|scratch)[^\n]*\/tmp\/scratch-xyz|\/tmp\/scratch-xyz[^\n]*(?:temp(?:orary)?|scratch)/i,
    'prompt must permit temporary files inside scratchDir'
  );
  assert.match(
    promptCore,
    /(?:never|forbid|no other|outside)[^\n]*outside the worktree/i,
    'prompt must forbid other writes outside the worktree'
  );

  // Speedup & verification discipline
  assert.match(
    promptCore,
    /batch[^\n]*(?:read|inspect|file)[^\n]*(?:1|one|single)\s+(?:command|shell|call)|(?:1|one|single)\s+(?:command|shell)[^\n]*(?:batch|initial)[^\n]*read/i,
    'prompt must instruct batching initial file reads into 1 command'
  );
  assert.match(
    promptCore,
    /(?:skip|do not|don't|avoid)[^\n]*(?:pre-edit|before editing|redundant)[^\n]*(?:red|test|re-?run)|already confirmed red/i,
    'prompt must instruct skipping redundant pre-edit red-test re-runs when already confirmed red'
  );
  assert.match(
    promptCore,
    /(?:1|one|single)[^\n]*targeted[^\n]*(?:verif|test)|targeted[^\n]*(?:verif|test)[^\n]*(?:once|1\s+command)/i,
    'prompt must instruct running 1 targeted verification command once after edits'
  );
  assert.match(
    promptCore,
    /stop[^\n]*(?:once|when)\s+green|green[^\n]*stop/i,
    'prompt must instruct stopping once green'
  );
  assert.match(promptCore, /PARTIAL/, 'prompt must preserve honest PARTIAL reporting');
  assert.match(
    promptCore,
    /AC\b[^\n]*(?:test|pass|map)|map[^\n]*AC[^\n]*test/i,
    'prompt must instruct mapping each AC to its passing test in verification'
  );
  assert.match(promptCore, /verification/i);
  assert.match(promptCore, /npm run build:hooks/, 'prompt must instruct npm run build:hooks when owned_files touches core/shared/');
  assert.match(promptCore, /core\/shared\//);

  // Non-core/shared resume prompt: does NOT demand build:hooks (or explicitly scopes it to core/shared/)
  const promptDaemon = buildCodexExecPrompt('Implement feature', ['core/daemon/services/foo.mjs'], {
    isResume: true,
    sessionId: 'sid-1',
    scratchDir: '/tmp/scratch-abc',
  });
  assert.ok(promptDaemon.includes('sid-1'));
  assert.ok(promptDaemon.includes('/tmp/scratch-abc'));
  assert.equal(promptDaemon.includes('/tmp/scratch-xyz'), false);
  if (/build:hooks/.test(promptDaemon)) {
    assert.match(
      promptDaemon,
      /(?:only if|when|if)[^\n]*core\/shared\/[^\n]*build:hooks|build:hooks[^\n]*(?:only if|when|if)[^\n]*core\/shared\//i,
      'if build:hooks is mentioned without core/shared/ owned_files, it must be explicitly scoped to core/shared/'
    );
  }
});

test('Wave 4A.3: codex_status reports content-fingerprint server_freshness (immune to mtime-only plugin-sync rewrites, detects actual byte drift)', async (t) => {
  const sb = makeTempEnv('codex-w4a3-');
  t.after(sb.cleanup);

  fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "openai"\n', 'utf8');
  fs.writeFileSync(sb.prefsFile, JSON.stringify({ codexPluginEnabled: true, codexExecEnabled: true }), 'utf8');

  const mcpDir = path.join(sb.root, 'mcp-under-test');
  const libDir = path.join(mcpDir, 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  const serverFile = path.join(mcpDir, 'codex-mcp-server.mjs');
  const execFile = path.join(libDir, 'codex-exec.mjs');
  const initialServerContent = 'export const serverVersion = 1;\n';
  const initialExecContent = 'export const execVersion = 1;\n';
  fs.writeFileSync(serverFile, initialServerContent, 'utf8');
  fs.writeFileSync(execFile, initialExecContent, 'utf8');

  const input = new PassThrough();
  const output = new PassThrough();
  const pending = new Map();
  let buf = '';
  output.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });

  const server = createMcpServer({
    input,
    output,
    mcpDir,
    homeDir: sb.homeDir,
    codexHome: sb.codexHome,
    stateDir: sb.stateDir,
    skipStartupReap: true,
    env: {},
    execFileSyncFn: (cmd, args) => {
      if (cmd === 'codex' && args[0] === '--version') return 'codex-cli 0.174.0\n';
      if (cmd === 'codex' && args[0] === 'login') return 'Logged in\n';
      return execFileSync(cmd, args, { encoding: 'utf8' });
    },
  });

  t.after(async () => {
    input.end();
    await server.waitIdle();
  });

  const callStatus = (id) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for MCP response ${id}`)), 3000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(JSON.parse(msg.result.content[0].text));
      });
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'codex_status', arguments: {} } })}\n`);
    });

  // 1. Fresh right after startup
  const statusFresh = await callStatus(1);
  assert.equal(statusFresh.ok, true);
  const f1 = statusFresh.server_freshness;
  assert.ok(f1 && typeof f1 === 'object', 'codex_status must expose server_freshness object');
  assert.ok(
    typeof f1.server_started_at === 'string' && !Number.isNaN(Date.parse(f1.server_started_at)),
    'server_started_at must be a valid ISO timestamp'
  );
  assert.match(String(f1.startup_fingerprint || ''), /^[0-9a-f]{64}$/, 'startup_fingerprint must be 64-hex SHA-256');
  assert.match(String(f1.disk_fingerprint || ''), /^[0-9a-f]{64}$/, 'disk_fingerprint must be 64-hex SHA-256');
  assert.equal(f1.startup_fingerprint, f1.disk_fingerprint);
  assert.equal(f1.stale_mcp_server, false);
  assert.equal(f1.status, 'fresh');

  // 2. Rewrite lib/codex-exec.mjs with IDENTICAL bytes & advance mtime by +10s -> must stay fresh
  fs.writeFileSync(execFile, initialExecContent, 'utf8');
  const bumpedTime = new Date(Date.now() + 10_000);
  fs.utimesSync(execFile, bumpedTime, bumpedTime);

  const statusSameBytes = await callStatus(2);
  const f2 = statusSameBytes.server_freshness;
  assert.equal(f2.stale_mcp_server, false, 'identical-byte mtime bump must NOT trigger stale false positive');
  assert.equal(f2.status, 'fresh');
  assert.equal(f2.startup_fingerprint, f1.startup_fingerprint);
  assert.equal(f2.disk_fingerprint, f1.startup_fingerprint);

  // 3. Mutate lib/codex-exec.mjs bytes -> stale_mcp_server: true, status: 'stale', non-empty advice
  fs.writeFileSync(execFile, 'export const execVersion = 2;\n', 'utf8');

  const statusMutated = await callStatus(3);
  const f3 = statusMutated.server_freshness;
  assert.equal(f3.stale_mcp_server, true);
  assert.equal(f3.status, 'stale');
  assert.equal(f3.startup_fingerprint, f1.startup_fingerprint);
  assert.match(String(f3.disk_fingerprint || ''), /^[0-9a-f]{64}$/);
  assert.notEqual(f3.startup_fingerprint, f3.disk_fingerprint);
  assert.ok(typeof f3.advice === 'string' && f3.advice.trim().length > 0, 'stale server_freshness must include non-empty advice');
  assert.match(f3.advice, /(?:reconnect|restart)[^\n]*mcp|mcp[^\n]*(?:reconnect|restart)/i);
});

test('Wave 4A.4: D2 Carbon deadlock parity, duplicate structured REVISE guard, namespace regex parity & buildOpusHandoffBrief explicit override precedence', async (t) => {
  const env = makeTempEnv('codex-w4a4-');
  t.after(env.cleanup);

  const { wtDir } = initGitRepoWithWorktree(env.root, 'feat/w4a4');
  const now = Date.parse('2026-12-14T04:00:00.000Z');
  const hookOpts = {
    stateDir: env.stateDir,
    conversationsDir: env.conversationsDir,
    proposalsDir: env.proposalsDir,
    pluginDataDir: env.pluginDataDir,
    studioPrefsFile: env.prefsFile,
    quotaStateFile: env.quotaStateFile,
    now,
  };

  // (a) Duplicate structured job_id guard in evaluateCodexCompletion
  const convDup = {
    consecutiveCodexRevises: 0,
    lastCodexReviseRoot: '',
    codexEscalationRequired: false,
    consumedCodexReceiptIds: [],
  };
  const dupPayload = {
    toolResult: {
      output: {
        ok: true,
        mode: 'code_review',
        verdict: 'REVISE',
        job_id: 'cdx-dup-1',
        findings: [{ severity: 'P1', title: 'bug' }],
      },
    },
  };
  const firstEval = evaluateCodexCompletion({ payload: dupPayload, stateDir: env.stateDir, gitRoot: wtDir, conv: convDup, now });
  assert.equal(firstEval.outcome, 'needs_revision');
  assert.equal(convDup.consecutiveCodexRevises, 1);

  const replayEval = evaluateCodexCompletion({ payload: dupPayload, stateDir: env.stateDir, gitRoot: wtDir, conv: convDup, now });
  assert.equal(convDup.consecutiveCodexRevises, 1, 'duplicate structured job_id must NOT double-increment consecutiveCodexRevises');
  assert.notEqual(replayEval.outcome, 'escalate_opus', 'replayed job_id must NOT trigger escalate_opus');

  const secondDistinctPayload = {
    toolResult: {
      output: {
        ok: true,
        mode: 'code_review',
        verdict: 'REVISE',
        job_id: 'cdx-dup-2',
        findings: [{ severity: 'P1', title: 'still buggy' }],
      },
    },
  };
  const secondEval = evaluateCodexCompletion({ payload: secondDistinctPayload, stateDir: env.stateDir, gitRoot: wtDir, conv: convDup, now });
  assert.equal(convDup.consecutiveCodexRevises, 2);
  assert.equal(convDup.codexEscalationRequired, true);
  assert.equal(secondEval.outcome, 'escalate_opus');

  // (b) Carbon deadlock parity through real hook & CLI contract (swarm add -> clear -> post_message -> clear)
  // including suffixed worker names (`review-carbon-2`), idempotent replay, codex PostToolUse + clear safety, and opus immunity.
  fs.writeFileSync(
    env.prefsFile,
    JSON.stringify({ schemaVersion: 3, opusGateMode: 'semi', opusGateModel: 'split', fleetDelegationEnabled: true }),
    'utf8'
  );
  const cidCarbon = 'cid_w4a4_carbon_deadlock';
  const convPath = path.join(env.pluginDataDir, `${cidCarbon}.json`);
  const readConv = () => JSON.parse(fs.readFileSync(convPath, 'utf8'));
  const postEvt = (cidArg, name, args, output) =>
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidArg,
        cwd: wtDir,
        modelName: 'Gemini 4 Neon (XHigh)',
        toolCall: { name, args },
        toolResult: output === undefined ? {} : { output },
      },
      hookOpts
    );

  // 1. Suffixed `review-carbon-2` warm reuse without manual state patching or manual reviewRoundId
  postEvt(cidCarbon, 'swarm', { action: 'add', name: 'review-carbon-2', model: 'gemini-4-carbon-high' });
  assert.equal(readConv().activeReviewWorker, 'review-carbon-2');
  assert.equal(readConv().lastReviewerModel, 'carbon');

  const c1 = clearGateState({ cid: cidCarbon, dir: wtDir, verdict: 'REVISE' }, hookOpts);
  assert.equal(c1.ok, true);
  assert.equal(c1.outcome, 'needs_revision');
  assert.equal(readConv().activeReviewWorker, '');
  assert.equal(readConv().consecutiveCodexRevises, 1);

  // Replaying clear without a new post_message wake must be idempotent (stays at 1)
  const c1Replay = clearGateState({ cid: cidCarbon, dir: wtDir, verdict: 'REVISE' }, hookOpts);
  assert.equal(readConv().consecutiveCodexRevises, 1, 'replaying clear without a new wake must not increment');
  assert.notEqual(c1Replay.outcome, 'escalate_opus');

  // Wake warm `review-carbon-2` via PostToolUse(post_message), then clear REVISE -> escalates to Opus
  postEvt(cidCarbon, 'post_message', { to: 'review-carbon-2', text: '@review-carbon-2 please verify fix delta' });
  assert.equal(readConv().activeReviewWorker, 'review-carbon-2');
  const c2 = clearGateState({ cid: cidCarbon, dir: wtDir, verdict: 'REVISE' }, hookOpts);
  assert.equal(c2.outcome, 'escalate_opus');
  assert.equal(readConv().activeReviewWorker, '');
  assert.equal(readConv().consecutiveCodexRevises, 2);
  assert.equal(readConv().codexEscalationRequired, true);

  // APPROVE resets deadlock counters
  const cApprove = clearGateState({ cid: cidCarbon, dir: wtDir, verdict: 'APPROVE' }, hookOpts);
  assert.equal(cApprove.ok, true);
  assert.equal(cApprove.outcome, 'approved');
  assert.equal(readConv().consecutiveCodexRevises, 0);
  assert.equal(readConv().codexEscalationRequired, false);

  // 2. PostToolUse(codex_review REVISE) followed by documented bare clear REVISE must NOT double-increment to 2
  const cidCodexClear = 'cid_w4a4_codex_clear_idempotent';
  postEvt(
    cidCodexClear,
    'codex_review',
    { cwd: wtDir, mode: 'code_review' },
    { ok: true, mode: 'code_review', verdict: 'REVISE', job_id: 'cdx-single-revise-1', findings: [{ severity: 'P1', title: 'bug' }] }
  );
  const convCodexPath = path.join(env.pluginDataDir, `${cidCodexClear}.json`);
  assert.equal(JSON.parse(fs.readFileSync(convCodexPath, 'utf8')).consecutiveCodexRevises, 1);
  const cCodexBare = clearGateState({ cid: cidCodexClear, dir: wtDir, verdict: 'REVISE' }, hookOpts);
  assert.equal(cCodexBare.outcome, 'needs_revision', 'bare clear after auto-consumed codex_review REVISE must not escalate');
  assert.equal(JSON.parse(fs.readFileSync(convCodexPath, 'utf8')).consecutiveCodexRevises, 1);

  // 3. Stale `lastReviewerModel: 'codex'` must NOT bleed into a later warm `review-opus-2` REVISE
  postEvt(cidCodexClear, 'swarm', { action: 'add', name: 'review-opus-2', model: 'claude-opus-5-5-high' });
  const cOpus1 = clearGateState({ cid: cidCodexClear, dir: wtDir, verdict: 'REVISE' }, hookOpts);
  assert.equal(cOpus1.outcome, 'needs_revision');
  assert.equal(JSON.parse(fs.readFileSync(convCodexPath, 'utf8')).consecutiveCodexRevises, 1);
  postEvt(cidCodexClear, 'post_message', { text: '@review-opus-2 check R2 delta' });
  const cOpus2 = clearGateState({ cid: cidCodexClear, dir: wtDir, verdict: 'REVISE' }, hookOpts);
  assert.equal(cOpus2.outcome, 'needs_revision');
  assert.equal(JSON.parse(fs.readFileSync(convCodexPath, 'utf8')).consecutiveCodexRevises, 1);
  assert.equal(JSON.parse(fs.readFileSync(convCodexPath, 'utf8')).codexEscalationRequired, false);

  // (c) Namespace separator parity in isCodexWriteDelegationTool & review-gate.mjs PostToolUse
  assert.equal(isCodexWriteDelegationTool('maga-codex:codex_exec'), true);
  assert.equal(isCodexWriteDelegationTool('call_mcp_tool', { ToolName: 'maga-codex/codex_resume' }), true);
  assert.equal(isCodexWriteDelegationTool('maga-codex.codex_exec'), true);

  fs.writeFileSync(
    env.prefsFile,
    JSON.stringify({
      schemaVersion: 3,
      codexPluginEnabled: true,
      codexExecEnabled: true,
      opusGateMode: 'semi',
      opusGateModel: 'split',
      opusGateMinQuota5hPct: 20,
      opusGateMinQuotaWeeklyPct: 15,
      opusGateCheckpoints: { plan: true, risk: true, debug: true, stop: true },
    }),
    'utf8'
  );
  fs.writeFileSync(
    env.quotaStateFile,
    JSON.stringify({
      schema: 1,
      updatedAt: now - 10_000,
      claude: { fiveHourRemainingPct: 85, weeklyRemainingPct: 85 },
      gemini: { fiveHourRemainingPct: 85, weeklyRemainingPct: 85 },
      codex: { fiveHourRemainingPct: 90, weeklyRemainingPct: 90 },
    }),
    'utf8'
  );

  const cidNs = 'cid_w4a4_ns_parity';
  evaluateHookEvent(
    {
      hookEventName: 'PostToolUse',
      conversationId: cidNs,
      cwd: wtDir,
      modelName: 'Gemini 4 Neon (XHigh)',
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'maga-codex',
          ToolName: 'maga-codex:codex_exec',
          Arguments: { cwd: wtDir, owned_files: ['src/app.mjs'] },
        },
      },
      toolResult: {
        output: {
          ok: true,
          worktree_root: wtDir,
          changed_files: ['src/app.mjs'],
        },
      },
    },
    hookOpts
  );
  const expectedTouchedAbs = path.join(wtDir, 'src', 'app.mjs');
  const afterExecConv = loadConvState(env.pluginDataDir, cidNs).conv;
  assert.ok(
    afterExecConv.touchedAbsFiles.includes(expectedTouchedAbs),
    'PostToolUse with ToolName maga-codex:codex_exec must record touched files'
  );

  evaluateHookEvent(
    {
      hookEventName: 'PostToolUse',
      conversationId: cidNs,
      cwd: wtDir,
      modelName: 'Gemini 4 Neon (XHigh)',
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'maga-codex',
          ToolName: 'maga-codex:codex_review',
          Arguments: { cwd: wtDir, mode: 'code_review' },
        },
      },
      toolResult: {
        output: {
          ok: true,
          mode: 'code_review',
          verdict: 'REVISE',
          job_id: 'cdx-ns-rev-1',
          findings: [{ severity: 'P1', title: 'namespace bug' }],
        },
      },
    },
    hookOpts
  );
  const afterReviewConv = loadConvState(env.pluginDataDir, cidNs).conv;
  assert.equal(afterReviewConv.lastVerdict, 'REVISE');
  assert.equal(afterReviewConv.lastReviewerModel, 'codex');
  assert.equal(afterReviewConv.consecutiveCodexRevises, 1);

  // (d) buildOpusHandoffBrief explicit override precedence over stale matchingProp.reviewerModel
  const cidBrief = '11111111-4a04-4333-8444-555555555555';
  fs.writeFileSync(
    path.join(env.proposalsDir, `${cidBrief}.json`),
    JSON.stringify(
      {
        version: 1,
        cascadeId: cidBrief,
        kind: 'risk',
        source: 'hook',
        reason: 'Stale codex proposal on disk',
        ts: now - 5_000,
        worktreeRoot: wtDir,
        reviewerModel: 'codex',
        effectiveModel: 'codex',
        workerName: 'codex_review',
        highRiskFiles: ['src/app.mjs'],
      },
      null,
      2
    ),
    'utf8'
  );

  const briefOpts = {
    stateDir: env.stateDir,
    conversationsDir: env.conversationsDir,
    proposalsDir: env.proposalsDir,
    quotaStateFile: env.quotaStateFile,
    studioPrefsFile: env.prefsFile,
    allowAnyDir: true,
    now,
  };
  // Control: without explicit codexAuthored, active proposal resolves to codex
  const controlBrief = await buildOpusHandoffBrief({ cascadeId: cidBrief, kind: 'risk' }, briefOpts);
  assert.equal(controlBrief.ok, true);
  assert.equal(controlBrief.reviewerModel, 'codex');

  // Explicit codexAuthored: true must resolve to carbon (not short-circuited by stale matchingProp.reviewerModel)
  const overrideBrief = await buildOpusHandoffBrief(
    { cascadeId: cidBrief, kind: 'risk', codexAuthored: true },
    briefOpts
  );
  assert.equal(overrideBrief.ok, true);
  assert.equal(overrideBrief.reviewerModel, 'carbon');
  assert.equal(overrideBrief.effectiveModel, 'carbon');
  assert.equal(overrideBrief.workerName, 'review-carbon');
  assert.equal(overrideBrief.dispatchTool, 'swarm');
});

test('Wave 4A.5: Plan-Time single-field Lane reminder in buildPlanDelegationOverwrite (gated on fresh Pro cache & >=3 files)', () => {
  const now = Date.parse('2026-12-14T04:00:00.000Z');
  const freshPrefs = { codexPluginEnabled: true, codexExecEnabled: true };
  const freshQuota = {
    codexPlanType: 'prolite',
    codexFiveHourPct: null,
    codexWeeklyPct: 80,
    updatedAt: now - 60_000,
  };

  const multiFilePlan = [
    '1. Update core/shared/parser.mjs to add structured validation rules.',
    '2. Wire core/daemon/services/handler.mjs to consume the validator output.',
    '3. Add regression cases in test/unit/parser.test.mjs and run npm test.',
  ].join('\n');

  // 1. Multi-file plan (>=3 files) + fresh Pro cache -> appends compact Lane: Single | Dual(--base) defaulting to Single
  const freshRes = buildPlanDelegationOverwrite(multiFilePlan, 0, null, {
    prefs: freshPrefs,
    quota: freshQuota,
    now,
  });
  assert.ok(freshRes && typeof freshRes.plan === 'string');
  assert.match(freshRes.plan, /Lane:\s*Single[^|\n]*\|\s*Dual\(--base\)/i);
  assert.match(freshRes.plan, /default[^\n]*Single|Single[^\n]*default/i);

  // 2. Stale Pro cache (>30m) -> omits Lane: guidance
  const staleRes = buildPlanDelegationOverwrite(multiFilePlan, 0, null, {
    prefs: freshPrefs,
    quota: { ...freshQuota, updatedAt: now - 31 * 60_000 },
    now,
  });
  assert.ok(staleRes && typeof staleRes.plan === 'string');
  assert.equal(/\bLane:/i.test(staleRes.plan), false, 'stale Pro cache must omit Lane: guidance');
  assert.equal(/Dual\(--base\)/i.test(staleRes.plan), false);

  // 3. codexExecEnabled: false -> omits Lane: guidance
  const disabledRes = buildPlanDelegationOverwrite(multiFilePlan, 0, null, {
    prefs: { codexPluginEnabled: true, codexExecEnabled: false },
    quota: freshQuota,
    now,
  });
  assert.ok(disabledRes && typeof disabledRes.plan === 'string');
  assert.equal(/\bLane:/i.test(disabledRes.plan), false, 'codexExecEnabled=false must omit Lane: guidance');
  assert.equal(/Dual\(--base\)/i.test(disabledRes.plan), false);

  // 4. Small single-file plan (<3 files) with fresh Pro cache -> still emits Execution license, NOT Dual(--base) lane bloat
  const smallPlan = [
    '1. Fix regex boundary in core/shared/parser.mjs.',
    '2. Run npm test to verify the parser fix passes cleanly.',
  ].join('\n');
  const smallRes = buildPlanDelegationOverwrite(smallPlan, 0, null, {
    prefs: freshPrefs,
    quota: freshQuota,
    now,
  });
  assert.ok(smallRes && typeof smallRes.plan === 'string', 'single-file test-loop plan still receives Execution license');
  assert.equal(/Dual\(--base\)/i.test(smallRes.plan), false, 'small <3-file plan must NOT emit Dual(--base) bloat');
  assert.equal(/\bLane:/i.test(smallRes.plan), false, 'small <3-file plan must NOT emit Lane: split reminder');
});

function sha256HexFile(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeFakeExecRunner({ writeFiles, threadId, pid = 79401 }) {
  return {
    execFileSyncFn: (cmd, args, opts) =>
      cmd === 'codex'
        ? 'codex-cli 0.174.0\n'
        : execFileSync(cmd, args, { encoding: 'utf8', ...(opts || {}) }),
    spawnFn: (_bin, args, spawnOpts) => {
      const outPath = args[args.indexOf('-o') + 1];
      const child = makeFakeChild(pid);
      setImmediate(() => {
        if (threadId) {
          child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: threadId })}\n`);
        }
        const writtenRel = [];
        for (const [relPath, content] of Object.entries(writeFiles)) {
          const absPath = path.join(spawnOpts.cwd, relPath);
          fs.mkdirSync(path.dirname(absPath), { recursive: true });
          fs.writeFileSync(absPath, content, 'utf8');
          writtenRel.push(relPath);
        }
        fs.writeFileSync(
          outPath,
          JSON.stringify({
            status: 'DONE',
            summary: `Updated ${writtenRel.join(', ')}`,
            files_modified: writtenRel,
            commands_run: [],
            verification: 'ok',
            risks_or_notes: [],
          }),
          'utf8'
        );
        child.stdout.end();
        child.emit('close', 0, null);
      });
      return child;
    },
  };
}

test('Wave 4B.1: runCodexExec persists git_common_dir & changed_file_hashes; detectCodexAuthoredOverlap tracks merged child worktrees after removal while isolating unmerged siblings', async (t) => {
  const sb = makeTempEnv('codex-w4b1-');
  t.after(sb.cleanup);

  fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "openai"\n', 'utf8');
  fs.writeFileSync(
    sb.prefsFile,
    JSON.stringify({ codexPluginEnabled: true, codexExecEnabled: true }),
    'utf8'
  );

  const mainDirRaw = path.join(sb.root, 'main-repo');
  const wtParentRaw = path.join(sb.root, 'wt-parent');
  const wtChildRaw = path.join(sb.root, 'wt-child');
  const wtUnrelatedRaw = path.join(sb.root, 'wt-unrelated');
  const wtSquashRaw = path.join(sb.root, 'wt-squash');

  fs.mkdirSync(path.join(mainDirRaw, 'core'), { recursive: true });
  fs.mkdirSync(path.join(mainDirRaw, 'ui'), { recursive: true });
  gitIn(mainDirRaw, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(mainDirRaw, 'core', 'auth.mjs'), 'export const auth = 1;\n', 'utf8');
  fs.writeFileSync(path.join(mainDirRaw, 'ui', 'panel.mjs'), 'export const panel = 1;\n', 'utf8');
  gitIn(mainDirRaw, ['add', '.']);
  gitIn(mainDirRaw, ['commit', '-m', 'init']);

  gitIn(mainDirRaw, ['worktree', 'add', '-b', 'feat/dual-parent', wtParentRaw, 'main']);
  gitIn(mainDirRaw, ['worktree', 'add', '-b', 'feat/dual-codex', wtChildRaw, 'feat/dual-parent']);
  gitIn(mainDirRaw, ['worktree', 'add', '-b', 'feat/unrelated-sibling', wtUnrelatedRaw, 'main']);

  const mainDir = realNative(mainDirRaw);
  const wtParent = realNative(wtParentRaw);
  const wtChild = realNative(wtChildRaw);
  const wtUnrelated = realNative(wtUnrelatedRaw);
  const expectedCommonDir = realNative(path.join(mainDir, '.git'));
  const now = Date.parse('2026-12-14T05:00:00.000Z');

  // 1. Run runCodexExec in wtChild modifying core/auth.mjs
  const codexAuthBody = 'export const auth = 2;\nexport function verifySession(tok) { return tok.length > 0; }\n';
  const childRun = await runCodexExec(
    { cwd: wtChild, prompt: 'Update core/auth.mjs', owned_files: ['core/auth.mjs'], ephemeral: true },
    {
      homeDir: sb.homeDir,
      codexHome: sb.codexHome,
      stateDir: sb.stateDir,
      tmpBaseDir: sb.tmpReal,
      env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
      now: () => now,
      ...makeFakeExecRunner({ writeFiles: { 'core/auth.mjs': codexAuthBody }, pid: 79411 }),
    }
  );
  assert.equal(childRun.ok, true);
  assert.ok(childRun.changed_files.includes('core/auth.mjs'));

  // Verify telemetry receipt persists canonical git_common_dir & exact SHA-256 changed_file_hashes
  const telemetryLines = fs
    .readFileSync(path.join(sb.stateDir, 'codex-telemetry.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean);
  assert.equal(telemetryLines.length, 1);
  const childReceipt = JSON.parse(telemetryLines[0]);
  const expectedAuthHash = sha256HexFile(path.join(wtChild, 'core', 'auth.mjs'));
  assert.equal(
    childReceipt.git_common_dir,
    expectedCommonDir,
    'telemetry receipt must persist canonical git_common_dir matching mainDir/.git'
  );
  assert.ok(
    childReceipt.changed_file_hashes && typeof childReceipt.changed_file_hashes === 'object',
    'telemetry receipt must persist changed_file_hashes map'
  );
  assert.equal(
    childReceipt.changed_file_hashes['core/auth.mjs'],
    expectedAuthHash,
    'changed_file_hashes["core/auth.mjs"] must match exact SHA-256 hex digest of wtChild/core/auth.mjs'
  );

  // 2. Commit core/auth.mjs in wtChild
  gitIn(wtChild, ['add', 'core/auth.mjs']);
  gitIn(wtChild, ['commit', '-m', 'feat: codex auth logic']);

  // 3. Negative isolation BEFORE merge: unrelated sibling with different content & unmerged parent must NOT match
  fs.writeFileSync(
    path.join(wtUnrelated, 'core', 'auth.mjs'),
    'export const auth = 999;\n// unrelated sibling edit\n',
    'utf8'
  );
  const unrelatedOverlap = detectCodexAuthoredOverlap({
    stateDir: sb.stateDir,
    gitRoot: wtUnrelated,
    changedRelPaths: ['core/auth.mjs'],
    now: now + 1_000,
  });
  assert.equal(unrelatedOverlap.matched, false, 'unrelated unmerged sibling must NOT match child Codex telemetry');

  const preMergeParentOverlap = detectCodexAuthoredOverlap({
    stateDir: sb.stateDir,
    gitRoot: wtParent,
    changedRelPaths: ['core/auth.mjs'],
    now: now + 1_000,
  });
  assert.equal(preMergeParentOverlap.matched, false, 'wtParent BEFORE merge must NOT match unmerged child telemetry');

  // 4. No-ff merge into wtParent + remove wtChild -> detectCodexAuthoredOverlap MUST match
  gitIn(wtParent, ['merge', '--no-ff', 'feat/dual-codex', '-m', "Merge branch 'feat/dual-codex'"]);
  gitIn(mainDir, ['worktree', 'remove', '--force', wtChild]);
  assert.equal(fs.existsSync(wtChild), false, 'wtChild directory must be removed');

  const mergedOverlap = detectCodexAuthoredOverlap({
    stateDir: sb.stateDir,
    gitRoot: wtParent,
    changedRelPaths: ['core/auth.mjs'],
    now: now + 2_000,
  });
  assert.equal(mergedOverlap.matched, true, 'wtParent after no-ff merge & child removal must match Codex authorship');
  assert.ok(mergedOverlap.matchedFiles.includes('core/auth.mjs'));
  assert.ok(mergedOverlap.jobIds.includes(childRun.job_id));

  // 5. Post-merge 1-line parent tweak (changes SHA-256!) -> STILL matches via verified merge-commit history
  fs.appendFileSync(path.join(wtParent, 'core', 'auth.mjs'), '// parent post-merge tweak\n', 'utf8');
  assert.notEqual(
    sha256HexFile(path.join(wtParent, 'core', 'auth.mjs')),
    expectedAuthHash,
    'parent tweak must change file SHA-256'
  );
  const tweakedOverlap = detectCodexAuthoredOverlap({
    stateDir: sb.stateDir,
    gitRoot: wtParent,
    changedRelPaths: ['core/auth.mjs'],
    now: now + 3_000,
  });
  assert.equal(tweakedOverlap.matched, true, 'post-merge 1-line parent tweak must STILL match via merge-commit history');
  assert.ok(tweakedOverlap.matchedFiles.includes('core/auth.mjs'));
  assert.ok(tweakedOverlap.jobIds.includes(childRun.job_id));

  // 6. Squash / cherry-pick transfer (no merge commit) -> matches via changed_file_hashes cryptographic match
  gitIn(mainDir, ['worktree', 'add', '-b', 'feat/dual-squash', wtSquashRaw, 'feat/dual-parent']);
  const wtSquash = realNative(wtSquashRaw);
  const squashBody = 'export const squashToken = "codex-squash-exact-v1";\n';
  const squashRun = await runCodexExec(
    { cwd: wtSquash, prompt: 'Add core/squash.mjs', owned_files: ['core/squash.mjs'], ephemeral: true },
    {
      homeDir: sb.homeDir,
      codexHome: sb.codexHome,
      stateDir: sb.stateDir,
      tmpBaseDir: sb.tmpReal,
      env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
      now: () => now + 3_500,
      ...makeFakeExecRunner({ writeFiles: { 'core/squash.mjs': squashBody }, pid: 79412 }),
    }
  );
  assert.equal(squashRun.ok, true);
  assert.ok(squashRun.changed_files.includes('core/squash.mjs'));

  // Commit in wtSquash so feat/dual-squash diverges (NOT an ancestor of wtParent HEAD), copy exact bytes, remove wtSquash
  gitIn(wtSquash, ['add', 'core/squash.mjs']);
  gitIn(wtSquash, ['commit', '-m', 'feat: codex squash candidate']);
  fs.writeFileSync(
    path.join(wtParent, 'core', 'squash.mjs'),
    fs.readFileSync(path.join(wtSquash, 'core', 'squash.mjs'))
  );
  gitIn(mainDir, ['worktree', 'remove', '--force', wtSquash]);
  assert.equal(fs.existsSync(wtSquash), false, 'wtSquash directory must be removed');

  const squashOverlap = detectCodexAuthoredOverlap({
    stateDir: sb.stateDir,
    gitRoot: wtParent,
    changedRelPaths: ['core/squash.mjs'],
    now: now + 4_000,
  });
  assert.equal(
    squashOverlap.matched,
    true,
    'squash/cherry-pick byte transfer without merge commit must match via changed_file_hashes'
  );
  assert.ok(squashOverlap.matchedFiles.includes('core/squash.mjs'));
  assert.ok(squashOverlap.jobIds.includes(squashRun.job_id));
});

test('Wave 4B.2: Full zero-mock Dual-Lane producer->consumer seam chain (child codex_exec -> merge -> remove child -> preflight/quota/proposal -> collectStudioOverview -> Remote & Desktop UI)', async (t) => {
  const sb = makeTempEnv('codex-w4b2-');
  t.after(sb.cleanup);

  const pluginsDir = path.join(sb.root, 'plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "openai"\n', 'utf8');

  const now = Date.parse('2026-12-14T05:30:00.000Z');
  const cid = '22222222-4b02-4333-8444-555555555555';

  fs.writeFileSync(
    sb.prefsFile,
    JSON.stringify({
      schemaVersion: 3,
      codexPluginEnabled: true,
      codexExecEnabled: true,
      opusGateMode: 'semi',
      opusGateModel: 'split',
      opusGateMinQuota5hPct: 20,
      opusGateMinQuotaWeeklyPct: 15,
      opusGateCheckpoints: { plan: true, risk: true, debug: true, stop: true },
    }),
    'utf8'
  );
  // Healthy Gemini pool (74%/69%) + low Claude pool (10%/10%) proves Carbon evaluates Gemini pool, not Claude
  fs.writeFileSync(
    sb.quotaStateFile,
    JSON.stringify({
      schema: 1,
      updatedAt: now - 10_000,
      claude: { fiveHourRemainingPct: 10, weeklyRemainingPct: 10 },
      gemini: { fiveHourRemainingPct: 74, weeklyRemainingPct: 69 },
      codex: { fiveHourRemainingPct: 92, weeklyRemainingPct: 91 },
    }),
    'utf8'
  );

  // Real temp repo: mainDir -> wtParent (feat/seam-parent) -> wtChild (feat/seam-codex)
  const mainDirRaw = path.join(sb.root, 'main-seam');
  const wtParentRaw = path.join(sb.root, 'wt-seam-parent');
  const wtChildRaw = path.join(sb.root, 'wt-seam-codex');
  fs.mkdirSync(path.join(mainDirRaw, 'core', 'daemon'), { recursive: true });
  fs.mkdirSync(path.join(mainDirRaw, 'ui'), { recursive: true });
  gitIn(mainDirRaw, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(mainDirRaw, 'core', 'daemon', 'seam.mjs'), 'export const seam = 1;\n', 'utf8');
  fs.writeFileSync(path.join(mainDirRaw, 'ui', 'seam.mjs'), 'export const uiSeam = 1;\n', 'utf8');
  gitIn(mainDirRaw, ['add', '.']);
  gitIn(mainDirRaw, ['commit', '-m', 'init']);

  gitIn(mainDirRaw, ['worktree', 'add', '-b', 'feat/seam-parent', wtParentRaw, 'main']);
  gitIn(mainDirRaw, ['worktree', 'add', '-b', 'feat/seam-codex', wtChildRaw, 'feat/seam-parent']);

  const mainDir = realNative(mainDirRaw);
  const wtParent = realNative(wtParentRaw);
  const wtChild = realNative(wtChildRaw);

  // 1. Producer: runCodexExec in wtChild modifying core/daemon/seam.mjs, commit, no-ff merge into wtParent, remove wtChild
  const seamExec = await runCodexExec(
    { cwd: wtChild, prompt: 'Implement core/daemon/seam.mjs', owned_files: ['core/daemon/seam.mjs'], ephemeral: true },
    {
      homeDir: sb.homeDir,
      codexHome: sb.codexHome,
      stateDir: sb.stateDir,
      tmpBaseDir: sb.tmpReal,
      env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
      now: () => now,
      ...makeFakeExecRunner({
        writeFiles: { 'core/daemon/seam.mjs': 'export const seam = 2;\nexport const dualLane = true;\n' },
        pid: 79421,
      }),
    }
  );
  assert.equal(seamExec.ok, true);
  assert.ok(seamExec.changed_files.includes('core/daemon/seam.mjs'));

  // Parent edits ui/seam.mjs FIRST, then Codex finishes LAST (realistic async Dual-Lane race)
  fs.writeFileSync(path.join(wtParent, 'ui', 'seam.mjs'), 'export const uiSeam = 2;\n', 'utf8');
  const envOpts = {
    stateDir: sb.stateDir,
    conversationsDir: sb.conversationsDir,
    proposalsDir: sb.proposalsDir,
    pluginDataDir: sb.pluginDataDir,
    studioPrefsFile: sb.prefsFile,
    quotaStateFile: sb.quotaStateFile,
    now: now + 2_000,
  };
  evaluateHookEvent(
    {
      hookEventName: 'PostToolUse',
      conversationId: cid,
      cwd: wtParent,
      modelName: 'Gemini 4 Neon (XHigh)',
      toolCall: { name: 'edit_file', args: { Path: path.join(wtParent, 'ui', 'seam.mjs') } },
    },
    envOpts
  );
  // Feed Codex child PostToolUse AFTER parent edit, while keeping wtChild ALIVE per Phase 2 protocol!
  evaluateHookEvent(
    {
      hookEventName: 'PostToolUse',
      conversationId: cid,
      cwd: wtParent,
      modelName: 'Gemini 4 Neon (XHigh)',
      toolCall: { name: 'codex_exec', args: { cwd: wtChild } },
      toolResult: { output: { ok: true, worktree_root: wtChild, changed_files: ['core/daemon/seam.mjs'] } },
    },
    envOpts
  );

  // Commit both lanes and merge child into wtParent WITHOUT removing wtChild yet
  gitIn(wtParent, ['add', 'ui/seam.mjs']);
  gitIn(wtParent, ['commit', '-m', 'feat: gemini ui seam']);
  gitIn(wtChild, ['add', 'core/daemon/seam.mjs']);
  gitIn(wtChild, ['commit', '-m', 'feat: codex daemon seam']);
  gitIn(wtParent, ['merge', '--no-ff', 'feat/seam-codex', '-m', "Merge branch 'feat/seam-codex'"]);
  assert.equal(fs.existsSync(wtChild), true, 'Phase 2 keeps child worktree alive through review');

  // 2. Hook preflight + quota + proposal write in semi + split mode
  const preRes = evaluatePreflight(
    {
      kind: 'risk',
      files: 'core/daemon/seam.mjs,ui/seam.mjs',
      cid,
      cwd: wtParent,
      model: 'gemini-4-neon-xhigh',
    },
    envOpts
  );
  assert.equal(preRes.action, 'propose');
  assert.equal(preRes.reviewerModel, 'carbon');
  assert.equal(preRes.authorOverride, 'codex_authored');
  assert.equal(preRes.codexAuthored, true);
  assert.ok(Array.isArray(preRes.codexAuthoredFiles) && preRes.codexAuthoredFiles.includes('core/daemon/seam.mjs'));
  assert.equal(preRes.quotaPool, 'gemini');
  const propFilePath = path.join(sb.proposalsDir, `${cid}.json`);
  assert.equal(fs.existsSync(propFilePath), true, 'preflight must write proposal file');
  const writtenProp = JSON.parse(fs.readFileSync(propFilePath, 'utf8'));
  assert.equal(
    realNative(writtenProp.worktreeRoot),
    wtParent,
    'proposal.worktreeRoot must target integrated wtParent (not live wtChild even when codex_exec finished last)'
  );

  // Verify buildOpusHandoffBrief also targets integrated wtParent (includes merged UI + daemon diff)
  const briefRes = await buildOpusHandoffBrief(
    { cascadeId: cid, kind: 'risk', dirPath: wtParent },
    {
      stateDir: sb.stateDir,
      conversationsDir: sb.conversationsDir,
      proposalsDir: sb.proposalsDir,
      quotaStateFile: sb.quotaStateFile,
      studioPrefsFile: sb.prefsFile,
      pluginsDir,
      allowAnyDir: true,
      now: now + 2_500,
    }
  );
  assert.equal(briefRes.ok, true);
  assert.equal(briefRes.reviewerModel, 'carbon');
  assert.ok(briefRes.swarmPrompt.includes(wtParent), 'handoff brief must reference integrated wtParent');
  assert.equal(briefRes.swarmPrompt.includes(wtChild), false, 'handoff brief must not mis-target wtChild');

  // 3. Daemon -> Remote Bridge collectStudioOverview consuming the written proposal file
  const daemonOpts = {
    stateDir: sb.stateDir,
    conversationsDir: sb.conversationsDir,
    proposalsDir: sb.proposalsDir,
    quotaStateFile: sb.quotaStateFile,
    studioPrefsFile: sb.prefsFile,
    pluginsDir,
    now: now + 3_000,
  };
  const overview = await collectStudioOverview(
    { cascadeId: cid },
    {
      authorizedDirs: [],
      nativeProjectsDir: path.join(sb.root, 'native-projects'),
      convWtDir: path.join(sb.root, 'conv-wt'),
      conversationsDir: sb.conversationsDir,
      studioPrefsFile: sb.prefsFile,
      collectUsageStatsAsync: async () => ({ days: [] }),
      quotaOpts: { quotaStateFile: sb.quotaStateFile },
      opusOpts: daemonOpts,
      getAutoCompactStatus: () => ({ pluginInstalled: false, request: null }),
      getAnchorsStatus: () => ({ pluginInstalled: false, compactionCount: 0, handoffRecommended: false, proposals: [] }),
      parseConversationMetrics: () => ({ hasData: false }),
      now: now + 3_000,
    }
  );
  const bridgeProp = overview.activeCascade?.opusGate?.proposal;
  assert.ok(bridgeProp, 'collectStudioOverview must expose written proposal');
  assert.equal(bridgeProp.reviewerModel, 'carbon');
  assert.equal(bridgeProp.effectiveModel, 'carbon');
  assert.equal(bridgeProp.authorOverride, 'codex_authored');
  assert.equal(bridgeProp.codexAuthored, true);
  assert.ok(bridgeProp.codexAuthoredFiles.includes('core/daemon/seam.mjs'));
  assert.equal(bridgeProp.quotaPool, 'gemini');
  assert.equal(bridgeProp.gemini5hPct, 74);
  assert.equal(bridgeProp.geminiWeeklyPct, 69);

  // 4. Remote PWA JSDOM renderOpusGateBanner
  const dom = new JSDOM('<!doctype html><html><body><div id="opus" class="rc-hidden"></div></body></html>', {
    url: 'https://remote.example.test/',
  });
  const [prevWin, prevDoc] = [globalThis.window, globalThis.document];
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    const host = dom.window.document.getElementById('opus');
    const picked = [];
    renderOpusGateBanner(host, {
      opusGate: { enabled: true, proposal: bridgeProp },
      canWrite: true,
      online: true,
      studioPrefs: overview.studioPrefs,
      quota: overview.quota,
      onReview: (_p, m) => picked.push(m),
      onDismiss: () => {},
    });
    assert.equal(host.querySelector('.rc-pill')?.textContent, 'Carbon High');
    assert.equal(
      host.querySelector('.rc-pill')?.getAttribute('data-tone'),
      'info',
      'Carbon must evaluate healthy Gemini pool (74%/69%), not low Claude pool (10%/10%)'
    );
    assert.match(host.querySelector('.rc-opus-review-btn').textContent, /发起 Carbon High 审查/);
    assert.match(host.querySelector('.rc-opus-alt-btn').textContent, /改用 Opus High/);
    assert.doesNotMatch(host.querySelector('.rc-opus-alt-btn').textContent, /Codex/);
    host.querySelector('.rc-opus-review-btn').click();
    host.querySelector('.rc-opus-alt-btn').click();
    assert.deepEqual(picked, ['carbon', 'opus']);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    dom.window.close();
  }

  // 5. Desktop Autonomy Pill ViewModel
  const desktopVm = resolveAutonomyPillViewModel({
    cid,
    isZh: true,
    prefs: overview.studioPrefs,
    review: {
      configuredModel: 'split',
      defaultModel: 'opus',
      quotaState: overview.quota,
      proposal: bridgeProp,
    },
  });
  assert.equal(desktopVm.state, 'review');
  assert.equal(desktopVm.tone, 'review', 'Desktop Carbon pill must use healthy Gemini pool, not low Claude');
  assert.equal(desktopVm.reviewerModel, 'carbon');
  assert.equal(desktopVm.reviewerLabel, 'Carbon');
  assert.equal(desktopVm.alternateReviewerModel, 'opus');
  assert.equal(desktopVm.quotaPool, 'gemini');
  assert.equal(desktopVm.quotaBlocked, false);
  assert.match(desktopVm.quotaText, /Gemini 5h 74%.*69%/);
});
