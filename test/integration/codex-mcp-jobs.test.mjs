import test from 'node:test';
import assert, { deepEqual, equal, ok } from 'node:assert/strict';
import fs from 'node:fs';
import path, { join } from 'node:path';
import { dispatchRpc } from '../../core/daemon/rpc/dispatch.mjs';
import { assertContractParity } from '../../core/daemon/rpc/registry.mjs';
import { isWsWriteMethod } from '../../remote/gateway/ws-router.mjs';
import { acquireWorktreeLease, inspectWorktreeLease, resolveWorktreeLeasePath, releaseWorktreeLease } from '../../core/shared/codex-lease.mjs';
import {
  MAX_SESSION_BINDINGS, resolveSessionBindingsPath, recordCodexSessionBinding, getCodexSessionBinding, verifyCodexSessionBinding,
} from '../../studio/plugin/maga-codex/mcp/lib/codex-sessions.mjs';
import {
  CODEX_TOOL_CLAIMS_DIR, consumeCodexToolClaim, createCodexMcpIpcClient, hashCodexPrompt, recordCodexToolClaim,
  resolveCodexToolClaimsDir,
} from '../../core/shared/codex-ipc.mjs';
import { getDatabaseSync } from '../../core/shared/sqlite.mjs';
import { initCodexMcpJobsBroker, openCodexTuiStateless } from '../../core/daemon/services/codex-mcp-jobs.mjs';
import { handleCodexRpc } from '../../core/daemon/services/codex-service.mjs';
import { evaluateCodexClaimHook } from '../../studio/plugin/maga-codex/hooks/codex-claim.mjs';
import { registerLiveControlJob, unregisterLiveControlJob } from '../../studio/plugin/maga-codex/mcp/lib/codex-runner.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import { createLinkedWorktreeRepo } from '../helpers/git.mjs';

async function waitFor(fn, timeoutMs = 4000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('waitFor timed out');
}

test('Desktop RPC registry contract parity includes codex.mcpJobs.{list,steer,interrupt,openTui}', async () => {
  assert.doesNotThrow(() => assertContractParity()); const listRes = await dispatchRpc({ reqId: 'rpc-1', action: 'codex.mcpJobs.list', payload: {} });
  equal(listRes.result?.ok, true);
  for (const [input, expected] of [['codex.mcpJobs.steer', true], ['codex.mcpJobs.interrupt', true], ['codex.mcpJobs.list', false]]) equal(isWsWriteMethod(input), expected);
});

test('openCodexTuiStateless awaits unarchive before launch and tolerates an unarchived session', async t => {
  const cwd = makeTempDir('cdx-tui-', t);
  const calls = [];
  const result = await openCodexTuiStateless({ cwd, threadId: 'thr-tui' }, {
    homeDir: cwd, stateDir: cwd, env: {},
    execFileFn(bin, args, opts, cb) {
      setImmediate(() => {
        calls.push([bin, ...args]);
        cb(new Error('not archived'));
      });
    },
    launchTerminalFn({ threadId }) { calls.push(['launch', threadId]); },
  });
  equal(result.ok, true);
  deepEqual(calls, [['codex', 'unarchive', 'thr-tui'], ['launch', 'thr-tui']]);
});

test('codex.mcpJobs.list matches linked sibling worktrees via Git commonDir, returns activeCount, and IPC client reconnects across broker restart', async (t) => {
  const root = makeTempDir('cdx-wt-match-');
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const { mainDir, wtDir } = createLinkedWorktreeRepo(t, { branch: 'feat/wt-vis', slug: 'wt-vis' });
  const otherWtDir = createLinkedWorktreeRepo(t, { branch: 'feat/other', slug: 'wt-other' }).wtDir;
  let broker = await initCodexMcpJobsBroker({ stateDir, homeDir, env: {} });
  t.after(async () => { await broker?.close(); });

  const liveJobs = [
    { jobId: 'cdx-wt-1', kind: 'exec', mode: 'exec', status: 'running', engine: 'warm_app_server', cwd: wtDir, startedAt: 1000, updatedAt: 1000, scopeClean: true },
    { jobId: 'cdx-other-1', kind: 'exec', mode: 'exec', status: 'running', engine: 'warm_app_server', cwd: otherWtDir, startedAt: 1000, updatedAt: 1000, scopeClean: true },
  ];
  const client = createCodexMcpIpcClient({ stateDir, homeDir, env: {}, reconnectBaseMs: 25 });
  t.after(() => client.close());
  client.setSnapshotProvider(() => liveJobs);
  for (const job of liveJobs) client.publishJobUpdate(job);

  const fromMain = await waitFor(async () => {
    const res = await handleCodexRpc('codex.mcpJobs.list', { cwd: mainDir }, { broker });
    return res.jobs.some((j) => j.jobId === 'cdx-wt-1') ? res : null;
  });
  equal(fromMain.activeCount, 1);
  deepEqual(fromMain.jobs.map((j) => j.jobId), ['cdx-wt-1']);

  // Restart broker (rotates IPC token & socket): client must reconnect automatically and replay active snapshot.
  await broker.close();
  broker = await initCodexMcpJobsBroker({ stateDir, homeDir, env: {} });
  const afterRestart = await waitFor(async () => {
    const res = await handleCodexRpc('codex.mcpJobs.list', { cwd: mainDir }, { broker });
    return res.jobs.some((j) => j.jobId === 'cdx-wt-1') ? res : null;
  });
  equal(afterRestart.activeCount, 1);
  equal(afterRestart.jobs[0].jobId, 'cdx-wt-1');
});

test('codex.mcpJobs.list isolates independent sibling Git submodules without commondir', async (t) => {
  const root = makeTempDir('cdx-submod-iso-');
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'home');
  const superRepo = path.join(root, 'super');
  const modA = path.join(superRepo, 'sub-a');
  const modB = path.join(superRepo, 'sub-b');
  const gitModA = path.join(superRepo, '.git', 'modules', 'sub-a');
  const gitModB = path.join(superRepo, '.git', 'modules', 'sub-b');
  for (const d of [stateDir, homeDir, modA, modB, gitModA, gitModB]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(modA, '.git'), 'gitdir: ../.git/modules/sub-a\n');
  fs.writeFileSync(path.join(modB, '.git'), 'gitdir: ../.git/modules/sub-b\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const broker = await initCodexMcpJobsBroker({ stateDir, homeDir, env: {} });
  t.after(async () => { await broker.close(); });

  const client = createCodexMcpIpcClient({ stateDir, homeDir, env: {}, reconnectBaseMs: 25 });
  t.after(() => client.close());
  client.publishJobUpdate({
    jobId: 'cdx-sub-b', kind: 'exec', mode: 'exec', status: 'running', engine: 'warm_app_server',
    cwd: modB, startedAt: 1000, updatedAt: 1000, scopeClean: true,
  });

  const fromB = await waitFor(async () => {
    const res = await handleCodexRpc('codex.mcpJobs.list', { cwd: modB }, { broker });
    return res.jobs.length === 1 ? res : null;
  });
  equal(fromB.activeCount, 1);
  equal(fromB.jobs[0].jobId, 'cdx-sub-b');

  const fromA = await handleCodexRpc('codex.mcpJobs.list', { cwd: modA }, { broker });
  equal(fromA.activeCount, 0);
  deepEqual(fromA.jobs, []);
});

function encodePbStringField(fieldNo, str) {
  const bytes = Buffer.from(str, 'utf8');
  const tag = (fieldNo << 3) | 2;
  const lenBytes = [];
  let n = bytes.length;
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n > 0) b |= 0x80;
    lenBytes.push(b);
  } while (n > 0);
  return Buffer.concat([Buffer.from([tag, ...lenBytes]), bytes]);
}

test('PreToolUse codex-claim hook stores per-claim files without raw prompt, handles concurrency, and fails closed on ambiguity or conflicting cwd', async (t) => {
  const root = makeTempDir('cdx-claim-hook-');
  const stateDir = path.join(root, 'state');
  const repoDir = path.join(root, 'repo');
  const otherRepoDir = path.join(root, 'other-repo');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(otherRepoDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const secretPrompt = 'Review synthetic-only token tok_never_persist_raw_prompt_12345';
  const hookRes1 = evaluateCodexClaimHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-chat-alpha',
    parentConversationId: 'conv-parent-alpha',
    rootConversationId: 'conv-root-alpha',
    toolCall: {
      name: 'default_api:mcp_maga-codex_maga-codex_codex_review',
      args: { cwd: repoDir, prompt: secretPrompt },
    },
  }, { stateDir, now: 10_000 });
  deepEqual(hookRes1, { decision: 'allow' });

  const hookRes2 = evaluateCodexClaimHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-chat-beta',
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'maga-codex',
        ToolName: 'codex_exec',
        Arguments: JSON.stringify({ cwd: repoDir, prompt: 'Implement module B', session_id: 'thr-beta-1' }),
      },
    },
  }, { stateDir, now: 10_500 });
  deepEqual(hookRes2, { decision: 'allow' });

  const claimsDir = resolveCodexToolClaimsDir({ stateDir });
  equal(path.basename(claimsDir), CODEX_TOOL_CLAIMS_DIR);
  const claimFiles = fs.readdirSync(claimsDir).filter((f) => /^claim-.*\.json$/.test(f));
  equal(claimFiles.length, 2, 'concurrent claims from two chats must persist as distinct files without overwriting');
  const allClaimsText = claimFiles.map((f) => fs.readFileSync(path.join(claimsDir, f), 'utf8')).join('\n');
  equal(allClaimsText.includes(secretPrompt), false, 'raw prompt text must never be persisted');
  equal(allClaimsText.includes(hashCodexPrompt(secretPrompt)), true, 'promptHash must be persisted');

  // Conflicting cwd must NEVER fall back across checkouts
  equal(
    consumeCodexToolClaim({ tool: 'codex_review', cwd: otherRepoDir, prompt: secretPrompt }, { stateDir, now: 10_900 }),
    null,
    'conflicting cwd must never match a claim from another checkout',
  );

  // Empty prompt must fail closed
  equal(consumeCodexToolClaim({ tool: 'codex_review', cwd: repoDir, prompt: '' }, { stateDir, now: 10_950 }), null);

  // Exact promptHash + cwd match consumes alpha claim cleanly
  const consumedAlpha = consumeCodexToolClaim(
    { tool: 'codex_review', cwd: repoDir, prompt: secretPrompt },
    { stateDir, now: 11_000 },
  );
  deepEqual(consumedAlpha, {
    conversationId: 'conv-chat-alpha',
    parentConversationId: 'conv-parent-alpha',
    rootConversationId: 'conv-root-alpha',
  });
  // Consumed claim cannot be consumed twice
  equal(consumeCodexToolClaim({ tool: 'codex_review', cwd: repoDir, prompt: secretPrompt }, { stateDir, now: 11_100 }), null);

  // Beta claim persisted alongside alpha and consumes accurately with exact prompt + sessionId
  equal(consumeCodexToolClaim({ tool: 'codex_exec', cwd: repoDir, prompt: 'Implement module B', sessionId: '' }, { stateDir, now: 11_150 }), null);
  const consumedBeta = consumeCodexToolClaim(
    { tool: 'codex_exec', cwd: repoDir, prompt: 'Implement module B', sessionId: 'thr-beta-1' },
    { stateDir, now: 11_200 },
  );
  deepEqual(consumedBeta, { conversationId: 'conv-chat-beta', parentConversationId: '', rootConversationId: '' });

  // Identical prompt + same cwd across two chats must fail closed (null) without consuming either file
  recordCodexToolClaim({ conversationId: 'conv-ambig-1', tool: 'codex_exec', cwd: repoDir, prompt: 'shared prompt' }, { stateDir, now: 20_000 });
  recordCodexToolClaim({ conversationId: 'conv-ambig-2', tool: 'codex_exec', cwd: repoDir, prompt: 'shared prompt' }, { stateDir, now: 21_000 });
  equal(consumeCodexToolClaim({ tool: 'codex_exec', cwd: repoDir, prompt: 'shared prompt' }, { stateDir, now: 22_000 }), null);
  equal(fs.readdirSync(claimsDir).filter((f) => /^claim-.*\.json$/.test(f)).length, 2, 'ambiguous lookup must not consume claims');

  // Distinct sessionId with identical prompt binds accurately without swapping across sessions
  recordCodexToolClaim({ conversationId: 'conv-sess-a', tool: 'codex_resume', cwd: repoDir, prompt: 'fix tests', sessionId: 'thr-sess-a' }, { stateDir, now: 23_000 });
  recordCodexToolClaim({ conversationId: 'conv-sess-b', tool: 'codex_resume', cwd: repoDir, prompt: 'fix tests', sessionId: 'thr-sess-b' }, { stateDir, now: 23_500 });
  deepEqual(
    consumeCodexToolClaim({ tool: 'codex_resume', cwd: repoDir, prompt: 'fix tests', sessionId: 'thr-sess-b' }, { stateDir, now: 24_000 }),
    { conversationId: 'conv-sess-b', parentConversationId: '', rootConversationId: '' },
  );
  deepEqual(
    consumeCodexToolClaim({ tool: 'codex_resume', cwd: repoDir, prompt: 'fix tests', sessionId: 'thr-sess-a' }, { stateDir, now: 24_100 }),
    { conversationId: 'conv-sess-a', parentConversationId: '', rootConversationId: '' },
  );
});

test('codex.mcpJobs.list enforces conversation/lineage scoping, strict isolation, immediate starting snapshot, and coalesced onChange', async (t) => {
  const root = makeTempDir('cdx-conv-scope-');
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'home');
  const convDir = path.join(root, 'conversations');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'repo-b');
  for (const d of [stateDir, homeDir, convDir, repoA, repoB]) fs.mkdirSync(d, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Create hermetic SQLite DB for child conversation pointing to parent & root
  const DbCtor = getDatabaseSync();
  const childCid = 'conv-sub-child-1';
  const parentCid = 'conv-parent-main-1';
  const rootCid = 'conv-root-main-1';
  if (DbCtor) {
    const db = new DbCtor(path.join(convDir, `${childCid}.db`));
    try {
      db.exec('CREATE TABLE trajectory_metadata_blob (data BLOB)');
      const blob = Buffer.concat([encodePbStringField(5, parentCid), encodePbStringField(6, rootCid)]);
      db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(blob);
    } finally {
      db.close();
    }
  }

  let onChangeCount = 0;
  const broker = await initCodexMcpJobsBroker({
    stateDir, homeDir, conversationsDir: convDir, env: {},
    onChange: () => { onChangeCount += 1; },
  });
  t.after(async () => { await broker.close(); });

  const client = createCodexMcpIpcClient({ stateDir, homeDir, env: {}, reconnectBaseMs: 25 });
  t.after(() => client.close());

  // Verify registerLiveControlJob publishes immediate 'starting' snapshot with conversationId
  const startingJob = {
    jobId: 'cdx-imm-start', kind: 'review', mode: 'code_review', engine: 'warm_app_server',
    cwd: repoB, conversationId: 'conv-chat-1', startedAt: 1000, updatedAt: 1000,
  };
  registerLiveControlJob(startingJob, client, () => 1000);
  t.after(() => unregisterLiveControlJob('cdx-imm-start'));

  const chat1Start = await waitFor(async () => {
    const res = await handleCodexRpc('codex.mcpJobs.list', { cwd: repoA, conversationId: 'conv-chat-1', strictConversation: true }, { broker });
    return res.jobs.length === 1 ? res : null;
  });
  // Matches across different repo (repoB vs filter repoA) because conversationId matches!
  equal(chat1Start.jobs[0].jobId, 'cdx-imm-start');
  equal(chat1Start.jobs[0].status, 'starting');
  await waitFor(() => onChangeCount >= 1);
  const countAfterStart = onChangeCount;

  // Non-material update (only lastCommand) must NOT trigger onChange
  client.publishJobUpdate({
    jobId: 'cdx-imm-start', kind: 'review', mode: 'code_review', status: 'starting',
    engine: 'warm_app_server', cwd: repoB, conversationId: 'conv-chat-1',
    lastCommand: 'git diff --stat', startedAt: 1000, updatedAt: 1100, scopeClean: true,
  });
  await new Promise((r) => setTimeout(r, 80));
  equal(onChangeCount, countAfterStart, 'non-material command update must not fire onChange');

  // Status transition starting -> running MUST fire onChange
  client.publishJobUpdate({
    jobId: 'cdx-imm-start', kind: 'review', mode: 'code_review', status: 'running',
    engine: 'warm_app_server', cwd: repoB, conversationId: 'conv-chat-1',
    startedAt: 1000, updatedAt: 1200, scopeClean: true,
  });
  await waitFor(() => onChangeCount > countAfterStart);

  // Unbound job in repoA + subagent job in repoB + other-chat job in repoA
  client.publishJobUpdate({
    jobId: 'cdx-unbound', kind: 'exec', mode: 'exec', status: 'running', engine: 'warm_app_server',
    cwd: repoA, startedAt: 1000, updatedAt: 1250, scopeClean: true,
  });
  client.publishJobUpdate({
    jobId: 'cdx-other-chat', kind: 'exec', mode: 'exec', status: 'running', engine: 'warm_app_server',
    cwd: repoA, conversationId: 'conv-chat-2', startedAt: 1000, updatedAt: 1260, scopeClean: true,
  });
  client.publishJobUpdate({
    jobId: 'cdx-sub-job', kind: 'exec', mode: 'exec', status: 'running', engine: 'warm_app_server',
    cwd: repoB, conversationId: childCid,
    ...(DbCtor ? {} : { parentConversationId: parentCid, rootConversationId: rootCid }),
    startedAt: 1000, updatedAt: 1270, scopeClean: true,
  });

  await waitFor(async () => {
    const res = await handleCodexRpc('codex.mcpJobs.list', {}, { broker });
    return res.jobs.length === 4 ? res : null;
  });

  // Strict empty cid never leaks any job
  const emptyStrict = await handleCodexRpc('codex.mcpJobs.list', { cwd: repoA, conversationId: '', strictConversation: true }, { broker });
  deepEqual(emptyStrict.jobs, []);
  equal(emptyStrict.activeCount, 0);

  // Strict chat-1 excludes unbound & chat-2 even in same repoA
  const strictChat1 = await handleCodexRpc('codex.mcpJobs.list', { cwd: repoA, conversationId: 'conv-chat-1', strictConversation: true }, { broker });
  deepEqual(strictChat1.jobs.map((j) => j.jobId), ['cdx-imm-start']);

  // Non-strict chat-1 includes chat-1 + unbound in repoA, still excludes chat-2
  const nonStrictChat1 = await handleCodexRpc('codex.mcpJobs.list', { cwd: repoA, conversationId: 'conv-chat-1', strictConversation: false }, { broker });
  deepEqual(nonStrictChat1.jobs.map((j) => j.jobId).sort(), ['cdx-imm-start', 'cdx-unbound']);

  // Parent & root lineage match child job across repoA/repoB (verified via SQLite lineage enrichment when node:sqlite present)
  const byParent = await handleCodexRpc('codex.mcpJobs.list', { cwd: repoA, conversationId: parentCid, strictConversation: true }, { broker });
  deepEqual(byParent.jobs.map((j) => j.jobId), ['cdx-sub-job']);
  const byRoot = await handleCodexRpc('codex.mcpJobs.list', { cwd: repoA, conversationId: rootCid, strictConversation: true }, { broker });
  deepEqual(byRoot.jobs.map((j) => j.jobId), ['cdx-sub-job']);

  // Disconnect cancellation triggers onChange
  const countBeforeClose = onChangeCount;
  client.close();
  await waitFor(() => onChangeCount > countBeforeClose);
  const afterDisc = await handleCodexRpc('codex.mcpJobs.list', { conversationId: 'conv-chat-1', strictConversation: true }, { broker });
  equal(afterDisc.jobs[0].status, 'cancelled');
  ok(onChangeCount > countBeforeClose);
});

test('broker never steals pending tool claims for unbound snapshots in the same cwd', async (t) => {
  const root = makeTempDir('cdx-broker-no-steal-');
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  for (const d of [stateDir, homeDir, repoDir]) fs.mkdirSync(d, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const pendingPrompt = 'Run bounded parser review for chat X';
  const recorded = recordCodexToolClaim(
    { conversationId: 'conv-owner-x', tool: 'codex_exec', cwd: repoDir, prompt: pendingPrompt },
    { stateDir },
  );
  ok(recorded);

  const broker = await initCodexMcpJobsBroker({ stateDir, homeDir, env: {} });
  t.after(async () => { await broker.close(); });
  const client = createCodexMcpIpcClient({ stateDir, homeDir, env: {}, reconnectBaseMs: 25 });
  t.after(() => client.close());

  client.publishJobUpdate({
    jobId: 'cdx-unbound-same-cwd', kind: 'exec', mode: 'exec', status: 'starting', engine: 'warm_app_server',
    cwd: repoDir, startedAt: Date.now(), updatedAt: Date.now(), scopeClean: true,
  });

  const listed = await waitFor(async () => {
    const res = await handleCodexRpc('codex.mcpJobs.list', {}, { broker });
    return res.jobs.find((j) => j.jobId === 'cdx-unbound-same-cwd') ? res : null;
  });
  const unboundJob = listed.jobs.find((j) => j.jobId === 'cdx-unbound-same-cwd');
  equal(unboundJob.conversationId, '', 'broker must leave unbound job conversationId empty');

  // The pending claim for conv-owner-x must still be intact and consumable by the MCP worker
  const consumed = consumeCodexToolClaim(
    { tool: 'codex_exec', cwd: repoDir, prompt: pendingPrompt },
    { stateDir },
  );
  deepEqual(consumed, { conversationId: 'conv-owner-x', parentConversationId: '', rootConversationId: '' });
});

function expectFields(actual, expected) {
  for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key);
}

test('codex-sessions: atomic binding store, 0o600 perms, stale lock recovery, 256-cap & normalization', t => {
  const root = makeTempDir('maga-cdx-sess-', t);
  const stateDir = join(root, 'state'), outsideDir = join(root, 'outside');
  fs.mkdirSync(stateDir);
  fs.mkdirSync(outsideDir);
  equal(resolveSessionBindingsPath({ stateDir }), join(stateDir, 'codex-session-bindings.json')); const customPath = join(root, 'custom', 'bindings.json');
  equal(resolveSessionBindingsPath({ stateDir, sessionBindingsPath: customPath }), customPath);
  equal(resolveSessionBindingsPath({ platform: 'win32', stateDir: 'C:\\state' }), 'C:\\state\\codex-session-bindings.json');
  const defaultPath = resolveSessionBindingsPath({ stateDir }), lockPath = `${defaultPath}.lock`; fs.writeFileSync(lockPath, `${process.pid}:1\n`);
  const pastSec = (Date.now() - 20_000) / 1000; fs.utimesSync(lockPath, pastSec, pastSec);
  const rec = recordCodexSessionBinding({ session_id: 'sess_alpha_001', canonical_cwd: outsideDir, mode: 'EXEC', provider_id: '  OpenAI ', base_url: null }, {
    stateDir, lockStaleMs: 500, now: () => 1_790_000_000_000 });
  equal(rec.ok, true); equal(fs.existsSync(lockPath), false); expectFields(rec.binding, { provider_id: 'openai', base_url: '', mode: 'exec' });
  if (process.platform !== 'win32') { equal(fs.statSync(defaultPath).mode & 0o777, 0o600); }
  const winMem = new Map();
  const winFs = { existsSync: (p) => winMem.has(p), readFileSync: (p) => { if (!winMem.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return winMem.get(p); },
    writeFileSync: (p, d) => winMem.set(p, String(d)), renameSync: (a, b) => { winMem.set(b, winMem.get(a)); winMem.delete(a); }, mkdirSync: () => {}, rmSync: (p) => winMem.delete(
    p), realpathSync: { native: (p) => p } };
  const winOpts = { platform: 'win32', stateDir: 'C:\\state', fsImpl: winFs };
  equal(recordCodexSessionBinding({ session_id: 'sess_win_001', canonical_cwd: 'C:\\Repos\\WorkTree-A', mode: 'exec', provider_id: 'SUI',
    base_url: ' HTTPS://Relay.Example.Test/v1 ' }, winOpts).ok, true);
  const winOk = verifyCodexSessionBinding({ session_id: 'sess_win_001', cwd: 'c:\\repos\\worktree-a\\', mode: 'exec', provider_id: 'sui',
    base_url: 'https://relay.example.test/v1' }, winOpts);
  equal(winOk.ok, true); const darwinDir = join(root, 'CaseMixDir'); fs.mkdirSync(darwinDir);
  equal(recordCodexSessionBinding({ session_id: 'sess_mac_001', canonical_cwd: darwinDir, mode: 'exec', provider_id: 'openai', base_url: '' }, { platform: 'darwin',
    sessionBindingsPath: customPath }).ok, true);
  equal(verifyCodexSessionBinding({ session_id: 'sess_mac_001', cwd: darwinDir.toLowerCase(), mode: 'exec', provider_id: 'openai', base_url: '' }, { platform: 'darwin',
    sessionBindingsPath: customPath }).ok, true);
  let tNow = 1_790_000_100_000;
  for (let i = 0; i < MAX_SESSION_BINDINGS + 5; i += 1) {
    tNow += 1000;
    const r = recordCodexSessionBinding({ session_id: `sess_cap_${String(i).padStart(3, '0')}`, canonical_cwd: outsideDir, mode: 'exec', provider_id: 'openai', base_url: '' }, {
      stateDir, now: () => tNow });
    equal(r.ok, true);
  }
  const stored = JSON.parse(fs.readFileSync(defaultPath, 'utf8')); equal(Object.keys(stored.sessions).length, MAX_SESSION_BINDINGS);
  equal(getCodexSessionBinding('sess_alpha_001', { stateDir }), null); equal(getCodexSessionBinding('sess_cap_004', { stateDir }), null);
  ok(getCodexSessionBinding('sess_cap_005', { stateDir })); ok(getCodexSessionBinding(`sess_cap_${MAX_SESSION_BINDINGS + 4}`, { stateDir }));
});

test('acquireWorktreeLease blocks concurrent writer across processes and releases strictly by leaseId', t => {
  const dir = makeTempDir('agy-codex-lease-', t);
  const locksDir = join(dir, 'leases'), wtRoot = '/Users/example/repo-wt/feat-a'; const leasePath = resolveWorktreeLeasePath(wtRoot, { locksDir, platform: 'darwin' });
  ok(leasePath.startsWith(locksDir));
  const first = acquireWorktreeLease(wtRoot, { jobId: 'cdx-exec-1', instanceId: 'mcp-1', pid: 10001, mode: 'exec' }, { locksDir, platform: 'darwin',
    isPidAlive: (pid) => pid === 10001 || pid === 10002 });
  equal(first.ok, true); ok(first.leaseId);
  const statusDuring = inspectWorktreeLease(wtRoot, { locksDir, platform: 'darwin', isPidAlive: (pid) => pid === 10001 });
  equal(statusDuring.active, true); equal(statusDuring.holder?.jobId, 'cdx-exec-1');
  const second = acquireWorktreeLease(wtRoot, { jobId: 'cdx-exec-2', instanceId: 'mcp-2', pid: 10002, mode: 'exec' }, { locksDir, platform: 'darwin',
    isPidAlive: (pid) => pid === 10001 || pid === 10002 });
  expectFields(second, { ok: false, code: 'worktree_busy' }); equal(second.holder?.jobId, 'cdx-exec-1');
  const badRelease = releaseWorktreeLease(wtRoot, { leaseId: 'wrong-lease-id', pid: 10002 }, { locksDir, platform: 'darwin' });
  equal(badRelease.released, false); equal(fs.existsSync(leasePath), true); const goodRelease = first.release(); equal(goodRelease.released, true);
  equal(fs.existsSync(leasePath), false);
  const retrySecond = acquireWorktreeLease(wtRoot, { jobId: 'cdx-exec-2', instanceId: 'mcp-2', pid: 10002, mode: 'exec' }, { locksDir, platform: 'darwin',
    isPidAlive: (pid) => pid === 10002 });
  equal(retrySecond.ok, true); retrySecond.release();
});

test('acquireWorktreeLease reaps dead-PID stale lease safely and normalizes win32 case/slashes', t => {
  const dir = makeTempDir('agy-codex-lease-', t);
  const locksDir = join(dir, 'leases'), winPathA = 'C:\\Users\\Dev\\Repo-WT\\Feat\\', winPathB = 'c:/users/dev/repo-wt/feat';
  equal(resolveWorktreeLeasePath(winPathA, { locksDir, platform: 'win32' }), resolveWorktreeLeasePath(winPathB, { locksDir, platform: 'win32' }));
  const dead = acquireWorktreeLease(winPathA, { jobId: 'cdx-dead', instanceId: 'mcp-dead', pid: 99991, mode: 'exec' }, { locksDir, platform: 'win32', isPidAlive: () => true });
  equal(dead.ok, true);
  const inspected = inspectWorktreeLease(winPathB, { locksDir, platform: 'win32', isPidAlive: (pid) => pid !== 99991 });
  expectFields(inspected, { active: false, stale: true });
  const live = acquireWorktreeLease(winPathB, { jobId: 'cdx-live', instanceId: 'mcp-live', pid: 20002, mode: 'exec' }, { locksDir, platform: 'win32',
    isPidAlive: (pid) => pid === 20002 });
  equal(live.ok, true); equal(live.record.jobId, 'cdx-live'); const staleRelease = dead.release(); equal(staleRelease.released, false);
  equal(inspectWorktreeLease(winPathA, { locksDir, platform: 'win32', isPidAlive: (pid) => pid === 20002 }).active, true);
  live.release();
});
