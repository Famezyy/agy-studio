import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import {
  ALLOWED_APP_SERVER_NOTIFICATIONS,
  parseUnifiedDiffPaths,
  normalizeAppServerTokenUsage,
  sanitizeAppServerNotification,
  createCodexAppWorker,
  createCodexAppPool,
} from '../../core/shared/codex-app-client.mjs';

function createFakeAppServerProcess({
  pid = 41001,
  onRequest,
  failInitialize = null,
} = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killedSignals = [];
  child.kill = (sig = 'SIGTERM') => {
    child.killedSignals.push(sig);
    queueMicrotask(() => {
      child.emit('exit', 0, sig);
      child.emit('close', 0, sig);
    });
    return true;
  };

  let inBuf = '';
  const sentMessages = [];
  child.sentMessages = sentMessages;
  child.pushWire = (obj) => {
    child.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  child.stdin.on('data', (chunk) => {
    inBuf += chunk.toString('utf8');
    const lines = inBuf.split('\n');
    inBuf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      sentMessages.push(msg);
      if (msg.id !== undefined && msg.method === 'initialize') {
        if (failInitialize) {
          child.pushWire({ jsonrpc: '2.0', id: msg.id, error: failInitialize });
        } else {
          child.pushWire({
            jsonrpc: '2.0',
            id: msg.id,
            result: { userAgent: 'codex-test/0.177.3', platformFamily: 'unix' },
          });
        }
        continue;
      }
      if (onRequest && msg.method) {
        onRequest(msg, child);
      }
    }
  });

  return child;
}

test('parseUnifiedDiffPaths extracts normalized worktree-relative paths without a/ b/ or /dev/null', () => {
  const diff = [
    'diff --git a/src/alpha.mjs b/src/alpha.mjs',
    '--- a/src/alpha.mjs',
    '+++ b/src/alpha.mjs',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    'diff --git a/dev/null b/studio/new-file.mjs',
    '--- /dev/null',
    '+++ b/studio/new-file.mjs',
  ].join('\n');
  assert.deepEqual(parseUnifiedDiffPaths(diff), ['src/alpha.mjs', 'studio/new-file.mjs']);
  assert.deepEqual(parseUnifiedDiffPaths(''), []);
});

test('normalizeAppServerTokenUsage maps camelCase total/last payloads safely', () => {
  const usage = normalizeAppServerTokenUsage({
    total: {
      totalTokens: 25484,
      inputTokens: 25423,
      cachedInputTokens: 12658,
      outputTokens: 61,
      reasoningOutputTokens: 19,
    },
  });
  assert.deepEqual(usage, {
    input_tokens: 25423,
    cached_input_tokens: 12658,
    output_tokens: 61,
    reasoning_output_tokens: 19,
  });
  assert.deepEqual(normalizeAppServerTokenUsage(null), {
    input_tokens: 0,
    cached_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
  });
});

test('sanitizeAppServerNotification enforces fail-closed I12 allowlist and strips reasoning items', () => {
  assert.equal(ALLOWED_APP_SERVER_NOTIFICATIONS.has('item/reasoning/textDelta'), false);
  assert.equal(ALLOWED_APP_SERVER_NOTIFICATIONS.has('item/reasoning/summaryTextDelta'), false);
  assert.equal(
    sanitizeAppServerNotification({
      method: 'item/reasoning/textDelta',
      params: { delta: 'secret chain of thought' },
    }),
    null,
  );
  assert.equal(
    sanitizeAppServerNotification({
      method: 'unknown/futureNotification',
      params: { secret: 'hidden' },
    }),
    null,
  );
  assert.equal(
    sanitizeAppServerNotification({
      method: 'item/completed',
      params: {
        threadId: 'th-1',
        turnId: 'tu-1',
        item: { id: 'it-r', type: 'reasoning', summary: ['secret thought'], text: 'secret' },
      },
    }),
    null,
  );

  const cmdEv = sanitizeAppServerNotification({
    method: 'item/started',
    params: {
      threadId: 'th-1',
      turnId: 'tu-1',
      item: {
        id: 'it-cmd',
        type: 'commandExecution',
        command: '/bin/zsh -lc "npm test"',
        reasoning: 'must-not-forward',
      },
    },
  });
  assert.ok(cmdEv);
  assert.equal(cmdEv.method, 'item/started');
  assert.equal(cmdEv.itemType, 'commandExecution');
  assert.equal(cmdEv.command, '/bin/zsh -lc "npm test"');
  assert.equal('reasoning' in cmdEv, false);
});

test('createCodexAppWorker runs handshake, extracts last agentMessage outputSchema JSON, supports steer & auto-declines unexpected ServerRequests', async () => {
  const observedEvents = [];
  let activeHandle = null;

  const fakeChild = createFakeAppServerProcess({
    onRequest(msg, proc) {
      if (msg.method === 'thread/start') {
        assert.equal(msg.params.approvalPolicy, 'never');
        assert.equal(msg.params.approvalsReviewer, 'user');
        proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: '01a27533-aaaa-7111-8111-111111111111' } } });
        proc.pushWire({ jsonrpc: '2.0', method: 'thread/started', params: { thread: { id: '01a27533-aaaa-7111-8111-111111111111' } } });
      } else if (msg.method === 'turn/start') {
        assert.equal(msg.params.summary, 'none');
        assert.deepEqual(msg.params.sandboxPolicy, {
          type: 'workspaceWrite',
          writableRoots: ['/repo/wt', '/tmp/scratch'],
          networkAccess: false,
        });
        proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-101', status: 'inProgress' } } });
        proc.pushWire({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: 'turn-101', status: 'inProgress' } } });
        // Emit reasoning delta (must be dropped), intermediate agentMessage, commandExecution, diff, unexpected ServerRequest
        proc.pushWire({ jsonrpc: '2.0', method: 'item/reasoning/textDelta', params: { delta: 'TOP_SECRET_COT_TOKEN' } });
        proc.pushWire({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId: msg.params.threadId,
            turnId: 'turn-101',
            item: { id: 'm1', type: 'agentMessage', text: 'Let me check tests first.' },
          },
        });
        proc.pushWire({
          jsonrpc: '2.0',
          method: 'item/started',
          params: {
            threadId: msg.params.threadId,
            turnId: 'turn-101',
            item: { id: 'c1', type: 'commandExecution', command: 'node --test a.mjs' },
          },
        });
        proc.pushWire({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId: msg.params.threadId,
            turnId: 'turn-101',
            item: { id: 'c1', type: 'commandExecution', command: 'node --test a.mjs', exitCode: 0 },
          },
        });
        proc.pushWire({
          jsonrpc: '2.0',
          method: 'turn/diff/updated',
          params: {
            threadId: msg.params.threadId,
            turnId: 'turn-101',
            diff: '--- a/src/ok.mjs\n+++ b/src/ok.mjs\n@@ -1 +1 @@\n-1\n+2\n',
          },
        });
        // ServerRequest requiring prompt decline so turn never hangs
        proc.pushWire({
          jsonrpc: '2.0',
          id: 9001,
          method: 'item/fileChange/requestApproval',
          params: { threadId: msg.params.threadId, turnId: 'turn-101', itemId: 'fc-1', startedAtMs: 1000 },
        });
      } else if (msg.method === 'turn/steer') {
        proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turnId: 'turn-101' } });
        // Finish turn after steer arrives
        proc.pushWire({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId: msg.params.threadId,
            turnId: 'turn-101',
            item: { id: 'm2', type: 'agentMessage', text: '{"status":"DONE","summary":"steered ok"}' },
          },
        });
        proc.pushWire({
          jsonrpc: '2.0',
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: msg.params.threadId,
            tokenUsage: {
              total: { totalTokens: 500, inputTokens: 400, cachedInputTokens: 300, outputTokens: 100, reasoningOutputTokens: 0 },
            },
          },
        });
        proc.pushWire({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId: msg.params.threadId, turn: { id: 'turn-101', status: 'completed' } },
        });
      }
    },
  });

  const worker = await createCodexAppWorker({
    spawnFn: () => fakeChild,
    killFn: () => {},
    killGraceMs: 10,
    platform: 'darwin',
  });

  let cmdCompletedCount = 0;
  const turnPromise = worker.runTurn(
    {
      cwd: '/repo/wt',
      model: 'gpt-6.3-astra',
      effort: 'high',
      sandbox: 'workspace-write',
      writableRoots: ['/repo/wt', '/tmp/scratch'],
      ephemeral: false,
      prompt: 'Fix module',
      outputSchema: { type: 'object' },
    },
    {
      onEvent: (ev) => observedEvents.push(ev),
      onCommandCompleted: () => { cmdCompletedCount += 1; },
      onTurnActive: async (handle) => {
        activeHandle = handle;
        const mismatch = await handle.steer('wrong turn', 'stale-turn-id');
        assert.equal(mismatch.ok, false);
        assert.equal(mismatch.code, 'turn_id_mismatch');
        const okSteer = await handle.steer('Use helper X', 'turn-101');
        assert.equal(okSteer.ok, true);
      },
    },
  );

  const outcome = await turnPromise;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.threadId, '01a27533-aaaa-7111-8111-111111111111');
  assert.equal(outcome.turnId, 'turn-101');
  assert.equal(outcome.finalText, '{"status":"DONE","summary":"steered ok"}');
  assert.deepEqual(outcome.commands_run, ['node --test a.mjs']);
  assert.deepEqual(outcome.diffPaths, ['src/ok.mjs']);
  assert.equal(outcome.usage.input_tokens, 400);
  assert.equal(outcome.usage.cached_input_tokens, 300);
  assert.equal(cmdCompletedCount, 1);
  assert.ok(activeHandle);

  // Verify ServerRequest 9001 received decline response
  const approvalReply = fakeChild.sentMessages.find((m) => m.id === 9001);
  assert.deepEqual(approvalReply?.result, { decision: 'decline' });

  // Verify zero CoT leaked into observedEvents
  const serialized = JSON.stringify(observedEvents);
  assert.equal(serialized.includes('TOP_SECRET_COT_TOKEN'), false);

  await worker.close();
});

test('createCodexAppWorker marks initialize incompatibility as preSubmission=true and never marks post-turn/start failure as preSubmission', async () => {
  const incompatibleChild = createFakeAppServerProcess({
    failInitialize: { code: -32601, message: 'Method not found' },
  });
  await assert.rejects(
    () => createCodexAppWorker({ spawnFn: () => incompatibleChild, killFn: () => {}, platform: 'darwin' }),
    (err) => err && err.preSubmission === true && err.code === 'app_server_incompatible',
  );

  const crashAfterSubmitChild = createFakeAppServerProcess({
    onRequest(msg, proc) {
      if (msg.method === 'thread/start') {
        proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-crash' } } });
      } else if (msg.method === 'turn/start') {
        proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu-crash', status: 'inProgress' } } });
        queueMicrotask(() => {
          proc.emit('exit', 1, null);
          proc.emit('close', 1, null);
        });
      }
    },
  });
  const worker = await createCodexAppWorker({ spawnFn: () => crashAfterSubmitChild, killFn: () => {}, platform: 'darwin' });
  const res = await worker.runTurn({ cwd: '/repo', model: 'gpt-6.3-astra', prompt: 'run' });
  assert.equal(res.ok, false);
  assert.equal(res.preSubmission, false);
  assert.equal(res.workerDied, true);
});

test('createCodexAppPool reuses warm workers, enforces maxWorkers=2, and drains stale configFingerprint workers', async () => {
  let pidSeq = 51000;
  const createdChildren = [];
  const pool = createCodexAppPool({
    maxWorkers: 2,
    idleTtlMs: 60_000,
    platform: 'darwin',
    killFn: () => {},
    spawnFn: () => {
      const c = createFakeAppServerProcess({
        pid: ++pidSeq,
        onRequest(msg, proc) {
          if (msg.method === 'thread/start') {
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: `th-${proc.pid}` } } });
          } else if (msg.method === 'turn/start') {
            proc.pushWire({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: `tu-${proc.pid}`, status: 'inProgress' } } });
            proc.pushWire({
              jsonrpc: '2.0',
              method: 'item/completed',
              params: { threadId: `th-${proc.pid}`, turnId: `tu-${proc.pid}`, item: { id: 'm', type: 'agentMessage', text: '{"ok":1}' } },
            });
            proc.pushWire({
              jsonrpc: '2.0',
              method: 'turn/completed',
              params: { threadId: `th-${proc.pid}`, turn: { id: `tu-${proc.pid}`, status: 'completed' } },
            });
          }
        },
      });
      createdChildren.push(c);
      return c;
    },
  });

  const lease1 = await pool.acquire({ configFingerprint: 'fp-v1' });
  const pid1 = lease1.worker.pid;
  const r1 = await lease1.worker.runTurn({ cwd: '/repo', model: 'gpt-6.3-astra', prompt: 't1' });
  assert.equal(r1.ok, true);
  lease1.release();

  // Same fingerprint reuses warm worker pid1 without spawning a second process
  const lease2 = await pool.acquire({ configFingerprint: 'fp-v1' });
  assert.equal(lease2.worker.pid, pid1);
  assert.equal(createdChildren.length, 1);
  lease2.release();

  // Changed fingerprint drains idle v1 worker and spawns fresh v2 worker
  const lease3 = await pool.acquire({ configFingerprint: 'fp-v2' });
  assert.notEqual(lease3.worker.pid, pid1);
  assert.equal(createdChildren.length, 2);
  lease3.release();

  await pool.closeAll();
});
