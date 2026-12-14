import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const realNative = fs.realpathSync.native || fs.realpathSync;

const sessionsMod = await import('../../studio/plugin/maga-codex/mcp/lib/codex-sessions.mjs');
const { runCodexExec, runCodexResume } = await import('../../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs');

function makeSandbox(prefix = 'cdx-exec-budget-') {
  const root = realNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const homeDir = path.join(root, 'home');
  const codexHome = path.join(homeDir, '.codex');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'studio-prefs.json'),
    JSON.stringify({ codexPluginEnabled: true, codexExecEnabled: true }),
    'utf8'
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

function initWorktree(baseDir) {
  const mainRepo = path.join(baseDir, 'main-repo');
  const wtDir = path.join(baseDir, 'wt-feat');
  fs.mkdirSync(path.join(mainRepo, 'src', 'lib'), { recursive: true });
  gitIn(mainRepo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(mainRepo, 'src', 'parser.mjs'), 'export const p = 1;\n', 'utf8');
  fs.writeFileSync(path.join(mainRepo, 'src', 'lib', 'sub.mjs'), 'export const s = 1;\n', 'utf8');
  fs.writeFileSync(path.join(mainRepo, 'src', 'other.mjs'), 'export const o = 1;\n', 'utf8');
  gitIn(mainRepo, ['add', '.']);
  gitIn(mainRepo, ['commit', '-m', 'init']);
  gitIn(mainRepo, ['worktree', 'add', '-b', 'feat/budget-test', wtDir]);
  return { mainRepo: realNative(mainRepo), wtDir: realNative(wtDir) };
}

function makeFakeExecSpawn({ threadId, inputTokens = 1000, outputTokens = 200 }) {
  let pidSeq = 81000;
  return (_cmd, args) => {
    const child = new EventEmitter();
    child.pid = ++pidSeq;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const outIdx = args.indexOf('-o');
    const outFile = outIdx !== -1 ? args[outIdx + 1] : null;
    setImmediate(() => {
      if (outFile) {
        fs.writeFileSync(
          outFile,
          JSON.stringify({
            status: 'DONE',
            summary: 'Applied bounded change',
            files_modified: [],
            commands_run: ['node --test'],
            verification: 'AC1 -> unit test green',
            risks_or_notes: [],
          }),
          'utf8'
        );
      }
      child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: threadId })}\n`);
      child.stdout.write(
        `${JSON.stringify({
          type: 'turn.completed',
          usage: {
            input_tokens: inputTokens,
            cached_input_tokens: 0,
            output_tokens: outputTokens,
            reasoning_output_tokens: 0,
          },
        })}\n`
      );
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 0, null);
    });
    return child;
  };
}

test('codex-sessions exports exec budget constants and isOwnedFilesSubset semantics', () => {
  assert.equal(sessionsMod.MAX_EXEC_RESUME_ROUNDS, 6);
  assert.equal(sessionsMod.MAX_EXEC_CUMULATIVE_INPUT_TOKENS, 8_000_000);
  assert.equal(sessionsMod.MAX_EXEC_CUMULATIVE_COST_USD, 25);
  assert.equal(typeof sessionsMod.isOwnedFilesSubset, 'function');

  assert.equal(
    sessionsMod.isOwnedFilesSubset(['src/parser.mjs', 'src/lib/sub.mjs'], ['src/parser.mjs', 'src/lib/']),
    true
  );
  assert.equal(
    sessionsMod.isOwnedFilesSubset(['src/lib/deep/a.mjs'], ['src/lib/']),
    true
  );
  assert.equal(
    sessionsMod.isOwnedFilesSubset(['src/'], ['src/lib/']),
    false,
    'widening a subdirectory grant to parent directory must be rejected'
  );
  assert.equal(
    sessionsMod.isOwnedFilesSubset(['src/other.mjs'], ['src/parser.mjs', 'src/lib/']),
    false
  );
});

test('runCodexExec and runCodexResume enforce immutable owned_files scope and cumulative exec budgets', async (t) => {
  const sb = makeSandbox();
  t.after(sb.cleanup);
  const { wtDir } = initWorktree(sb.root);
  const threadId = '019a2b3c-4d5e-7f80-9a1b-2c3d4e5f6a7b';

  const baseOpts = {
    env: {},
    homeDir: sb.homeDir,
    codexHome: sb.codexHome,
    stateDir: sb.stateDir,
    codexBin: process.execPath,
  };

  // 1. Initial exec binds owned_files + initial token & USD usage
  const execRes = await runCodexExec(
    {
      cwd: wtDir,
      prompt: 'Implement parser slice',
      owned_files: ['src/parser.mjs', 'src/lib/'],
      model: 'gpt-6.3-astra',
    },
    {
      ...baseOpts,
      spawnFn: makeFakeExecSpawn({ threadId, inputTokens: 120_000, outputTokens: 10_000 }),
    }
  );
  assert.equal(execRes.ok, true);
  assert.equal(execRes.session_id, threadId);

  const bound0 = sessionsMod.getCodexSessionBinding(threadId, baseOpts);
  assert.deepEqual(bound0.owned_files, ['src/parser.mjs', 'src/lib/']);
  assert.equal(bound0.cumulative_input_tokens, 120_000);
  assert.equal(bound0.cumulative_output_tokens, 10_000);
  assert.ok(bound0.cumulative_cost_usd > 0);

  // 2. Resume attempting to widen owned_files fails closed BEFORE spawning
  let spawnedOnWiden = false;
  const widenRes = await runCodexResume(
    {
      cwd: wtDir,
      session_id: threadId,
      prompt: 'Touch out-of-grant file',
      owned_files: ['src/parser.mjs', 'src/other.mjs'],
    },
    {
      ...baseOpts,
      spawnFn: () => {
        spawnedOnWiden = true;
        throw new Error('must not spawn when owned_files widens initial grant');
      },
    }
  );
  assert.equal(widenRes.ok, false);
  assert.equal(widenRes.code, 'codex_owned_files_widened');
  assert.equal(spawnedOnWiden, false);

  // 3. Resume with narrower subset succeeds and accumulates rounds, tokens & cost
  const res1 = await runCodexResume(
    {
      cwd: wtDir,
      session_id: threadId,
      prompt: 'Refine sub helper',
      owned_files: ['src/lib/sub.mjs'],
      model: 'gpt-6.3-astra',
    },
    {
      ...baseOpts,
      spawnFn: makeFakeExecSpawn({ threadId, inputTokens: 200_000, outputTokens: 15_000 }),
    }
  );
  assert.equal(res1.ok, true);
  const bound1 = sessionsMod.getCodexSessionBinding(threadId, baseOpts);
  assert.equal(bound1.resume_count, 1);
  assert.equal(bound1.cumulative_input_tokens, 320_000);
  assert.equal(bound1.cumulative_output_tokens, 25_000);
  assert.deepEqual(bound1.owned_files, ['src/parser.mjs', 'src/lib/'], 'initial grant remains immutable');

  // 4. Hitting cumulative token cap fails closed before spawning
  let spawnedOverTokens = false;
  const overTok = await runCodexResume(
    {
      cwd: wtDir,
      session_id: threadId,
      prompt: 'One more round',
      owned_files: ['src/parser.mjs'],
    },
    {
      ...baseOpts,
      maxExecInputTokens: 300_000,
      spawnFn: () => {
        spawnedOverTokens = true;
        throw new Error('must not spawn past token budget');
      },
    }
  );
  assert.equal(overTok.ok, false);
  assert.equal(overTok.code, 'codex_exec_budget_exceeded');
  assert.equal(spawnedOverTokens, false);

  // 5. Hitting resume round cap or USD cost cap via env also fails closed before spawning
  const overRound = await runCodexResume(
    {
      cwd: wtDir,
      session_id: threadId,
      prompt: 'Round cap check',
      owned_files: ['src/parser.mjs'],
    },
    {
      ...baseOpts,
      env: { AGY_CODEX_MAX_EXEC_RESUMES: '1' },
      spawnFn: () => {
        throw new Error('must not spawn past round cap');
      },
    }
  );
  assert.equal(overRound.ok, false);
  assert.equal(overRound.code, 'codex_exec_budget_exceeded');

  const overUsd = await runCodexResume(
    {
      cwd: wtDir,
      session_id: threadId,
      prompt: 'USD cap check',
      owned_files: ['src/parser.mjs'],
    },
    {
      ...baseOpts,
      env: { AGY_CODEX_MAX_EXEC_COST_USD: '0.0001' },
      spawnFn: () => {
        throw new Error('must not spawn past cost cap');
      },
    }
  );
  assert.equal(overUsd.ok, false);
  assert.equal(overUsd.code, 'codex_exec_budget_exceeded');
});
