import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { runCodexExec } from '../../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs';
import {
  detectCodexAuthoredOverlap,
  evaluateCodexCompletion,
  extractCodexExecTouchedAbsFiles,
} from '../../studio/plugin/maga-opus-gate/hooks/lib/proposal-builder.mjs';
import {
  evaluateQuotaPolicy,
  resolveCheckpointReviewer,
} from '../../studio/plugin/maga-opus-gate/hooks/lib/quota-probe.mjs';
import { evaluatePreflight } from '../../studio/plugin/maga-opus-gate/hooks/lib/gate-preflight.mjs';
import { evaluateHookEvent } from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import { resolveCheckpointReviewer as daemonResolveCheckpointReviewer } from '../../core/daemon/services/opus-gate-service.mjs';

function makeTempDir(prefix = 'agy-codex-author-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeChild(pid = 79101) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => true;
  return child;
}

function createLinkedWorktreeRepo(baseDir) {
  const mainDir = path.join(baseDir, 'repo-main');
  const wtDir = path.join(baseDir, 'repo-wt');
  fs.mkdirSync(path.join(mainDir, 'core', 'daemon'), { recursive: true });
  fs.writeFileSync(path.join(mainDir, 'core', 'daemon', 'auth.mjs'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(mainDir, 'core', 'daemon', 'other.mjs'), 'export const o = 1;\n', 'utf8');
  const git = (cwd, args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' },
    });
  git(mainDir, ['init', '-b', 'main']);
  git(mainDir, ['add', '.']);
  git(mainDir, ['commit', '-m', 'init']);
  git(mainDir, ['worktree', 'add', '-b', 'feat/codex-author', wtDir]);
  return { mainDir, wtDir: fs.realpathSync(wtDir) };
}

test('detectCodexAuthoredOverlap matches exact/dir-prefix paths, enforces TTL/worktree/kind/win32, and skips failed 0-change runs', () => {
  const tmp = makeTempDir();
  try {
    const stateDir = path.join(tmp, 'state');
    const wtA = path.join(tmp, 'wt-a');
    const wtB = path.join(tmp, 'wt-b');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(wtA, { recursive: true });
    fs.mkdirSync(wtB, { recursive: true });

    const now = Date.parse('2026-12-13T12:00:00.000Z');
    const entries = [
      // Review-only record must NEVER count as authorship
      { ts: '2026-12-13T11:55:00.000Z', kind: 'review', job_id: 'rev-1', ok: true, cwd: wtA, owned_files: ['core/daemon/'], changed_files: ['core/daemon/worker.mjs'] },
      // Stale exec (>6h) must be ignored
      { ts: '2026-12-13T05:00:00.000Z', kind: 'exec', job_id: 'exec-stale', ok: true, cwd: wtA, owned_files: ['core/daemon/stale.mjs'], changed_files: ['core/daemon/stale.mjs'] },
      // Failed 0-change exec must NOT taint owned_files
      { ts: '2026-12-13T11:50:00.000Z', kind: 'exec', job_id: 'exec-fail0', ok: false, cwd: wtA, changed_files_count: 0, owned_files: ['core/daemon/untouched.mjs'], changed_files: [] },
      // Sibling worktree exec must NOT taint wtA
      { ts: '2026-12-13T11:52:00.000Z', kind: 'exec', job_id: 'exec-wtb', ok: true, cwd: wtB, changed_files_count: 1, owned_files: ['core/daemon/other.mjs'], changed_files: ['core/daemon/other.mjs'] },
      // Valid recent exec with directory prefix + exact changed file
      { ts: '2026-12-13T11:56:00.000Z', kind: 'exec', job_id: 'exec-ok', ok: true, cwd: wtA, changed_files_count: 1, owned_files: ['core/daemon/'], changed_files: ['core/daemon/worker.mjs'] },
      // Failed/PARTIAL resume that DID edit a file on disk MUST trigger overlap
      { ts: '2026-12-13T11:58:00.000Z', kind: 'resume', job_id: 'res-partial', ok: false, cwd: wtA, changed_files_count: 1, owned_files: ['studio/partial.mjs'], changed_files: ['studio/partial.mjs'] },
    ];
    fs.writeFileSync(path.join(stateDir, 'codex-telemetry.jsonl'), `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

    const hitDir = detectCodexAuthoredOverlap({ stateDir, gitRoot: wtA, changedRelPaths: ['core/daemon/new-helper.mjs'], now });
    assert.equal(hitDir.matched, true);
    assert.deepEqual(hitDir.matchedFiles, ['core/daemon/new-helper.mjs']);
    assert.deepEqual(hitDir.jobIds, ['exec-ok']);

    // Directory prefix must respect slash boundary (core/daemon/ must NOT match core/daemon-extra.mjs)
    const noPrefixLeak = detectCodexAuthoredOverlap({ stateDir, gitRoot: wtA, changedRelPaths: ['core/daemon-extra.mjs'], now });
    assert.equal(noPrefixLeak.matched, false);

    // Failed 0-change, stale, and sibling worktree must NOT match
    assert.equal(detectCodexAuthoredOverlap({ stateDir, gitRoot: wtA, changedRelPaths: ['core/daemon/stale.mjs'], now }).matched, true); // covered by exec-ok core/daemon/
    assert.equal(detectCodexAuthoredOverlap({ stateDir, gitRoot: wtA, changedRelPaths: ['unrelated/file.mjs'], now }).matched, false);
    assert.equal(detectCodexAuthoredOverlap({ stateDir, gitRoot: wtA, changedRelPaths: ['studio/partial.mjs'], now }).matched, true);

    // Separate test for failed 0-change & stale without overlapping dir prefix
    const stateDir2 = path.join(tmp, 'state2');
    fs.mkdirSync(stateDir2, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir2, 'codex-telemetry.jsonl'),
      `${[
        { ts: '2026-12-13T05:00:00.000Z', kind: 'exec', job_id: 'stale', ok: true, cwd: wtA, owned_files: ['a.mjs'], changed_files: ['a.mjs'] },
        { ts: '2026-12-13T11:50:00.000Z', kind: 'exec', job_id: 'fail0', ok: false, cwd: wtA, changed_files_count: 0, owned_files: ['b.mjs'], changed_files: [] },
        { ts: '2026-12-13T11:55:00.000Z', kind: 'exec', job_id: 'win', ok: true, cwd: 'C:\\Repo\\Wt', changed_files_count: 1, owned_files: ['Studio\\Core\\'], changed_files: ['Studio\\Core\\Auth.mjs'] },
      ].map((e) => JSON.stringify(e)).join('\n')}\n`,
      'utf8'
    );
    assert.equal(detectCodexAuthoredOverlap({ stateDir: stateDir2, gitRoot: wtA, changedRelPaths: ['a.mjs', 'b.mjs'], now }).matched, false);
    const winHit = detectCodexAuthoredOverlap({
      stateDir: stateDir2,
      gitRoot: 'c:\\repo\\wt\\',
      changedRelPaths: ['studio/core/auth.mjs'],
      now,
      platform: 'win32',
    });
    assert.equal(winHit.matched, true);
    assert.deepEqual(winHit.jobIds, ['win']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveCheckpointReviewer & evaluateQuotaPolicy enforce Author != Reviewer only in split mode without breaking No-Auto-Substitution', () => {
  assert.equal(resolveCheckpointReviewer('split', 'risk', { codexAuthored: false }), 'codex');
  assert.equal(resolveCheckpointReviewer('split', 'risk', { codexAuthored: true }), 'carbon');
  assert.equal(resolveCheckpointReviewer('split', 'diff', { codexAuthored: true }), 'carbon');
  assert.equal(resolveCheckpointReviewer('split', 'debug', { codexAuthored: true }), 'carbon');
  assert.equal(resolveCheckpointReviewer('split', 'review', { auditSubtype: 'code_audit', codexAuthored: true }), 'carbon');
  assert.equal(daemonResolveCheckpointReviewer('split', 'risk', { codexAuthored: true }), 'carbon');
  // Explicit codex-only mode must NOT silently substitute Carbon/Opus
  assert.equal(resolveCheckpointReviewer('codex', 'risk', { codexAuthored: true }), 'codex');
  assert.equal(daemonResolveCheckpointReviewer('codex', 'risk', { codexAuthored: true }), 'codex');

  const prefs = { opusGateModel: 'split', opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15 };
  const healthyQuota = { claude5hPct: 80, claudeWeeklyPct: 80, gemini5hPct: 80, geminiWeeklyPct: 80, codexFiveHourPct: 90, codexWeeklyPct: 90 };
  const forced = evaluateQuotaPolicy(prefs, healthyQuota, {
    kind: 'risk',
    changedRelPaths: ['core/daemon/worker.mjs'],
    codexAuthored: true,
    codexAuthoredFiles: ['core/daemon/worker.mjs'],
  });
  assert.equal(forced.reviewerModel, 'carbon');
  assert.equal(forced.workerName, 'review-carbon');
  assert.equal(forced.dispatchTool, 'swarm');
  assert.equal(forced.authorOverride, 'codex_authored');
  assert.deepEqual(forced.codexAuthoredFiles, ['core/daemon/worker.mjs']);

  // If Gemini is below floor when Author != Reviewer forces Carbon, block cleanly (NEVER fall back to codex or opus)
  const lowGeminiQuota = { claude5hPct: 80, claudeWeeklyPct: 80, gemini5hPct: 10, geminiWeeklyPct: 80, codexFiveHourPct: 90, codexWeeklyPct: 90 };
  const blocked = evaluateQuotaPolicy(prefs, lowGeminiQuota, {
    kind: 'risk',
    changedRelPaths: ['core/daemon/worker.mjs'],
    codexAuthored: true,
    codexAuthoredFiles: ['core/daemon/worker.mjs'],
  });
  assert.equal(blocked.reviewerModel, 'carbon');
  assert.equal(blocked.healthy, false);
  assert.equal(blocked.quotaBlocked, true);
  assert.equal(blocked.useFallback, false);
  assert.equal(blocked.authorOverride, 'codex_authored');
});

test('End-to-end: runCodexExec -> codex-telemetry.jsonl -> preflight & PostToolUse/Stop hooks force review-carbon in split mode', async () => {
  const tmp = makeTempDir();
  try {
    const { wtDir } = createLinkedWorktreeRepo(tmp);
    const homeDir = path.join(tmp, 'home');
    const codexHome = path.join(homeDir, '.codex');
    const stateDir = path.join(tmp, 'state');
    const pluginDataDir = path.join(tmp, 'plugin-data');
    const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(pluginDataDir, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "gpt-6.3-astra"\n', 'utf8');
    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'tok' } }), 'utf8');
    fs.writeFileSync(
      path.join(stateDir, 'studio-prefs.json'),
      JSON.stringify({
        codexPluginEnabled: true,
        codexExecEnabled: true,
        opusGateMode: 'auto',
        opusGateModel: 'split',
        opusGateCheckpoints: { plan: true, risk: true, debug: true, stop: true },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(stateDir, 'quota-state.json'),
      JSON.stringify({
        claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 },
        gemini: { fiveHourRemainingPct: 85, weeklyRemainingPct: 85 },
        codex: { fiveHourRemainingPct: 90, weeklyRemainingPct: 90 },
      }),
      'utf8'
    );

    const nowMs = Date.now();
    const execRes = await runCodexExec({
      cwd: wtDir,
      prompt: 'Update auth.mjs',
      owned_files: ['core/daemon/auth.mjs'],
      homeDir,
      codexHome,
      stateDir,
      env: {},
      now: () => nowMs,
      execFileSyncFn: (cmd, args) => (cmd === 'codex' ? 'codex-cli 0.177.3\n' : execFileSync(cmd, args, { encoding: 'utf8' })),
      spawnFn: (_bin, args) => {
        const c = makeFakeChild(79102);
        setImmediate(() => {
          fs.writeFileSync(path.join(wtDir, 'core', 'daemon', 'auth.mjs'), 'export const v = 2;\nexport const lock = true;\n', 'utf8');
          c.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thr-author-1' })}\n`);
          fs.writeFileSync(
            args[args.indexOf('-o') + 1],
            JSON.stringify({
              status: 'DONE',
              summary: 'Updated auth.mjs',
              files_modified: ['core/daemon/auth.mjs'],
              commands_run: [],
              verification: 'ok',
              risks_or_notes: [],
            }),
            'utf8'
          );
          c.emit('close', 0, null);
        });
        return c;
      },
    });
    assert.equal(execRes.ok, true);

    const telLines = fs.readFileSync(path.join(stateDir, 'codex-telemetry.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(telLines.length, 1);
    assert.deepEqual(telLines[0].owned_files, ['core/daemon/auth.mjs']);
    assert.deepEqual(telLines[0].changed_files, ['core/daemon/auth.mjs']);

    // 1. Preflight on Codex-authored file forces review-carbon; unrelated file stays codex_review
    const preAuthored = evaluatePreflight(
      { kind: 'diff', cwd: wtDir, files: 'core/daemon/auth.mjs', model: 'Gemini 4 Neon (XHigh)', cid: 'cid-pre-1' },
      { stateDir, pluginDataDir, proposalsDir, now: nowMs + 1000 },
      () => false
    );
    assert.equal(preAuthored.action, 'run_swarm');
    assert.equal(preAuthored.reviewerModel, 'carbon');
    assert.equal(preAuthored.workerName, 'review-carbon');
    assert.equal(preAuthored.dispatchTool, 'swarm');
    assert.equal(preAuthored.authorOverride, 'codex_authored');
    assert.deepEqual(preAuthored.codexAuthoredFiles, ['core/daemon/auth.mjs']);

    const preOther = evaluatePreflight(
      { kind: 'diff', cwd: wtDir, files: 'core/daemon/other.mjs', model: 'Gemini 4 Neon (XHigh)', cid: 'cid-pre-2' },
      { stateDir, pluginDataDir, proposalsDir, now: nowMs + 1000 },
      () => false
    );
    assert.equal(preOther.action, 'run_swarm');
    assert.equal(preOther.reviewerModel, 'codex');
    assert.equal(preOther.dispatchTool, 'codex_review');
    assert.equal(preOther.authorOverride, undefined);

    // 2. PostToolUse(codex_exec) attributes touched file without any edit_file call,
    // and Stop(risk) auto-continues directly to review-opus instead of codex_review!
    const cid = 'cid-codex-only-edits';
    const postPayload = {
      hookEventName: 'PostToolUse',
      conversationId: cid,
      cwd: wtDir,
      modelName: 'Gemini 4 Neon (XHigh)',
      toolCall: {
        name: 'mcp_maga-codex_maga-codex_codex_exec',
        args: { cwd: wtDir, owned_files: ['core/daemon/auth.mjs'] },
      },
      toolResult: { output: JSON.stringify(execRes) },
    };
    const extracted = extractCodexExecTouchedAbsFiles(postPayload);
    assert.deepEqual(extracted, [path.join(wtDir, 'core', 'daemon', 'auth.mjs')]);

    const hookOpts = { stateDir, pluginDataDir, proposalsDir, now: nowMs + 2000 };
    evaluateHookEvent(postPayload, hookOpts);
    const stopRes = evaluateHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: cid,
        cwd: wtDir,
        modelName: 'Gemini 4 Neon (XHigh)',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      hookOpts
    );
    assert.ok(stopRes && stopRes.decision === 'continue', 'Stop hook must trigger auto-continue review for Codex-authored high-risk edit');
    assert.match(stopRes.reason, /review-carbon/);
    assert.match(stopRes.reason, /Codex-authored -> Carbon/);
    assert.doesNotMatch(stopRes.reason, /codex_review/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Codex convergence cap: 2 consecutive REVISE or resume budget exhausted escalates to review-opus, APPROVE resets', () => {
  const tmp = makeTempDir('agy-codex-escalate-');
  try {
    const { mainDir, wtDir } = createLinkedWorktreeRepo(tmp);
    const stateDir = path.join(tmp, 'state');
    const pluginDataDir = path.join(tmp, 'plugin-data');
    const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(pluginDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'studio-prefs.json'),
      JSON.stringify({
        codexPluginEnabled: true,
        opusGateMode: 'auto',
        opusGateModel: 'split',
        opusGateMaxAutoPerSession: 3,
        opusGateCheckpoints: { plan: true, risk: true, debug: true, stop: true },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(stateDir, 'quota-state.json'),
      JSON.stringify({
        claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 },
        gemini: { fiveHourRemainingPct: 85, weeklyRemainingPct: 85 },
        codex: { fiveHourRemainingPct: 90, weeklyRemainingPct: 90 },
      }),
      'utf8'
    );

    const authAbs = path.join(wtDir, 'core', 'daemon', 'auth.mjs');
    fs.writeFileSync(authAbs, 'export const v = 2;\nexport const guard = true;\n', 'utf8');
    const nowMs = Date.now();
    const hookOpts = { stateDir, pluginDataDir, proposalsDir, now: nowMs };

    // (a) 1st REVISE -> needs_revision (consecutiveCodexRevises: 1); 2nd REVISE on same worktree -> escalate_opus + systemMessage + Stop routes to review-opus
    const cidLoop = 'cid-codex-revise-loop';
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidLoop,
        cwd: wtDir,
        modelName: 'Gemini 4 Neon (XHigh)',
        toolCall: { name: 'edit_file', args: { Path: authAbs } },
      },
      hookOpts
    );

    const stopInitial = evaluateHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: cidLoop,
        cwd: wtDir,
        modelName: 'Gemini 4 Neon (XHigh)',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      hookOpts
    );
    assert.equal(stopInitial.decision, 'continue');
    assert.match(stopInitial.reason, /codex_review/);
    assert.match(stopInitial.reason, /ephemeral: false/);
    assert.match(stopInitial.reason, /codex_resume_budget_exceeded/);

    const revisePayload1 = {
      hookEventName: 'PostToolUse',
      conversationId: cidLoop,
      cwd: wtDir,
      modelName: 'Gemini 4 Neon (XHigh)',
      toolCall: { name: 'mcp_maga-codex_maga-codex_codex_review', args: { cwd: wtDir, mode: 'code_review' } },
      toolResult: { output: JSON.stringify({ verdict: 'REVISE', blocking_count: 1, findings: [{ severity: 'P1', title: 'State race' }] }) },
    };
    const postRev1 = evaluateHookEvent(revisePayload1, hookOpts);
    assert.deepEqual(postRev1, {}, '1st REVISE must not emit escalation systemMessage');
    const saved1 = JSON.parse(fs.readFileSync(path.join(pluginDataDir, `${cidLoop}.json`), 'utf8'));
    assert.equal(saved1.lastReviewOutcome, 'needs_revision');
    assert.equal(saved1.consecutiveCodexRevises, 1);
    assert.equal(saved1.codexEscalationRequired, false);

    const revisePayload2 = {
      ...revisePayload1,
      toolResult: { output: JSON.stringify({ verdict: 'REVISE', blocking_count: 1, findings: [{ severity: 'P1', title: 'Same cluster' }] }) },
    };
    const postRev2 = evaluateHookEvent(revisePayload2, hookOpts);
    assert.match(postRev2?.systemMessage || '', /\[MAGA Review Gate · Escalate\]/);
    assert.match(postRev2?.systemMessage || '', /review-opus/);
    const saved2 = JSON.parse(fs.readFileSync(path.join(pluginDataDir, `${cidLoop}.json`), 'utf8'));
    assert.equal(saved2.lastReviewOutcome, 'escalate_opus');
    assert.equal(saved2.consecutiveCodexRevises, 2);
    assert.equal(saved2.codexEscalationRequired, true);

    const stopEscalated = evaluateHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: cidLoop,
        cwd: wtDir,
        modelName: 'Gemini 4 Neon (XHigh)',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      hookOpts
    );
    assert.equal(stopEscalated.decision, 'continue');
    assert.match(stopEscalated.reason, /review-opus/);
    assert.match(stopEscalated.reason, /Codex loop -> Opus/);
    assert.doesNotMatch(stopEscalated.reason, /codex_review/);

    // (c) APPROVE resets consecutiveCodexRevises: 0 & codexEscalationRequired: false
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidLoop,
        cwd: wtDir,
        modelName: 'Gemini 4 Neon (XHigh)',
        toolCall: { name: 'mcp_maga-codex_maga-codex_codex_review', args: { cwd: wtDir, mode: 'code_review' } },
        toolResult: { output: JSON.stringify({ verdict: 'APPROVE', blocking_count: 0, findings: [] }) },
      },
      hookOpts
    );
    const savedApproved = JSON.parse(fs.readFileSync(path.join(pluginDataDir, `${cidLoop}.json`), 'utf8'));
    assert.equal(savedApproved.lastReviewOutcome, 'approved');
    assert.equal(savedApproved.consecutiveCodexRevises, 0);
    assert.equal(savedApproved.lastCodexReviseRoot, '');
    assert.equal(savedApproved.codexEscalationRequired, false);

    // (b) codex_resume_budget_exceeded payload -> escalate_opus + escalate: 'review-opus'
    const budgetConv = { consecutiveCodexRevises: 0, lastCodexReviseRoot: '', codexEscalationRequired: false };
    const budgetPayload = {
      toolResult: {
        output: JSON.stringify({
          ok: false,
          error: 'codex_resume_budget_exceeded',
          code: 'codex_resume_budget_exceeded',
          escalate: 'review-opus',
        }),
      },
    };
    const budgetRes = evaluateCodexCompletion({ payload: budgetPayload, gitRoot: wtDir, conv: budgetConv, now: nowMs });
    assert.equal(budgetRes.outcome, 'escalate_opus');
    assert.equal(budgetRes.escalate, 'review-opus');
    assert.equal(budgetRes.approved, false);
    assert.equal(budgetRes.source, 'payload');
    assert.equal(budgetConv.lastReviewerModel, 'codex');
    assert.equal(budgetConv.lastReviewOutcome, 'escalate_opus');
    assert.equal(budgetConv.codexEscalationRequired, true);

    const cidBudget = 'cid-codex-budget-exceeded';
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidBudget,
        cwd: wtDir,
        modelName: 'Gemini 4 Neon (XHigh)',
        toolCall: { name: 'edit_file', args: { Path: authAbs } },
      },
      hookOpts
    );
    const postBudget = evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidBudget,
        cwd: wtDir,
        modelName: 'Gemini 4 Neon (XHigh)',
        toolCall: { name: 'mcp_maga-codex_maga-codex_codex_review', args: { cwd: wtDir } },
        ...budgetPayload,
      },
      hookOpts
    );
    assert.match(postBudget?.systemMessage || '', /\[MAGA Review Gate · Escalate\]/);
    const stopBudget = evaluateHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: cidBudget,
        cwd: wtDir,
        modelName: 'Gemini 4 Neon (XHigh)',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      hookOpts
    );
    assert.equal(stopBudget.decision, 'continue');
    assert.match(stopBudget.reason, /review-opus/);
    assert.match(stopBudget.reason, /Codex loop -> Opus/);

    // Direct evaluateCodexCompletion: different worktree resets consecutive count to 1; receipt branch matches escalation + APPROVE reset
    const unitConv = { consecutiveCodexRevises: 0, lastCodexReviseRoot: '', codexEscalationRequired: false };
    const r1 = evaluateCodexCompletion({
      payload: { toolResult: { output: JSON.stringify({ verdict: 'REVISE', blocking_count: 1 }) } },
      gitRoot: wtDir,
      conv: unitConv,
      now: nowMs,
    });
    assert.equal(r1.outcome, 'needs_revision');
    assert.equal(unitConv.consecutiveCodexRevises, 1);

    const rDiffRoot = evaluateCodexCompletion({
      payload: { toolResult: { output: JSON.stringify({ verdict: 'REVISE', blocking_count: 1 }) } },
      gitRoot: mainDir,
      conv: unitConv,
      now: nowMs,
    });
    assert.equal(rDiffRoot.outcome, 'needs_revision');
    assert.equal(unitConv.consecutiveCodexRevises, 1);

    const r2SameRoot = evaluateCodexCompletion({
      payload: { toolResult: { output: JSON.stringify({ verdict: 'REVISE', blocking_count: 1 }) } },
      gitRoot: mainDir,
      conv: unitConv,
      now: nowMs,
    });
    assert.equal(r2SameRoot.outcome, 'escalate_opus');
    assert.equal(r2SameRoot.escalate, 'review-opus');
    assert.equal(r2SameRoot.consecutiveRevises, 2);
    assert.equal(unitConv.codexEscalationRequired, true);

    const rApprove = evaluateCodexCompletion({
      payload: { toolResult: { output: JSON.stringify({ verdict: 'APPROVE', blocking_count: 0 }) } },
      gitRoot: mainDir,
      conv: unitConv,
      now: nowMs,
    });
    assert.equal(rApprove.approved, true);
    assert.equal(unitConv.consecutiveCodexRevises, 0);
    assert.equal(unitConv.codexEscalationRequired, false);

    // Receipt branch parity: 2 consecutive REVISE receipts escalate; APPROVE receipt resets
    const rcptStateDir = path.join(tmp, 'rcpt-state');
    fs.mkdirSync(rcptStateDir, { recursive: true });
    const rcptPath = path.join(rcptStateDir, 'codex-review-receipts.jsonl');
    const rcptConv = { consecutiveCodexRevises: 0, lastCodexReviseRoot: '', codexEscalationRequired: false, consumedCodexReceiptIds: [] };
    const appendRcpt = (rec) => fs.appendFileSync(rcptPath, `${JSON.stringify({ ts: nowMs, canonical_cwd: wtDir, mode: 'code_review', ...rec })}\n`, 'utf8');
    appendRcpt({ job_id: 'rcpt-rev-1', verdict: 'REVISE', blocking_count: 1 });
    const rr1 = evaluateCodexCompletion({ stateDir: rcptStateDir, gitRoot: wtDir, conv: rcptConv, now: nowMs + 10 });
    assert.equal(rr1.outcome, 'needs_revision');
    assert.equal(rr1.source, 'receipt');
    assert.equal(rcptConv.consecutiveCodexRevises, 1);

    appendRcpt({ job_id: 'rcpt-rev-2', verdict: 'REVISE', blocking_count: 1 });
    const rr2 = evaluateCodexCompletion({ stateDir: rcptStateDir, gitRoot: wtDir, conv: rcptConv, now: nowMs + 20 });
    assert.equal(rr2.outcome, 'escalate_opus');
    assert.equal(rr2.escalate, 'review-opus');
    assert.equal(rr2.consecutiveRevises, 2);
    assert.equal(rr2.source, 'receipt');
    assert.equal(rcptConv.codexEscalationRequired, true);

    appendRcpt({ job_id: 'rcpt-app-1', verdict: 'APPROVE', blocking_count: 0 });
    const rr3 = evaluateCodexCompletion({ stateDir: rcptStateDir, gitRoot: wtDir, conv: rcptConv, now: nowMs + 30 });
    assert.equal(rr3.approved, true);
    assert.equal(rr3.source, 'receipt');
    assert.equal(rcptConv.consecutiveCodexRevises, 0);
    assert.equal(rcptConv.lastCodexReviseRoot, '');
    assert.equal(rcptConv.codexEscalationRequired, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
