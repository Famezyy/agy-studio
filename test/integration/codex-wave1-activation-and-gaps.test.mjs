/**
 * Spec-First TDD integration tests for Codex Bidirectional Workflow — Wave 1.
 * Covers:
 *   1. Prefs & quota snapshot (`codexExecEnabled`, `codexPlanType`, `updatedAt`, `isCodexProHintEligible`)
 *   2. Unified write-delegation classifier (`isCodexWriteDelegationTool`)
 *   3. All 6 Fleet Nudges delegation recognition checks (prefixed MCP + wrapped `call_mcp_tool`)
 *   4. Advisory symmetric Fleet hint wording gated on `isCodexProHintEligible` (zero new hooks)
 *   5. Two mechanical Author != Reviewer gap fixes (Rung-2 escalation proposal & >10-file preflight overlap)
 *   6. `codex_exec` non-empty `owned_files` schema/runtime guard & `maga-codex` rule byte budget
 *
 * Hermetic (Law 8 / I8): `mkdtemp` + explicit DI paths only; zero live host state.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import * as quotaProbe from '../../studio/plugin/maga-opus-gate/hooks/lib/quota-probe.mjs';
import * as fleetNudges from '../../studio/plugin/maga-opus-gate/hooks/lib/fleet-nudges.mjs';
import { evaluateHookEvent } from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import { evaluatePreflight } from '../../studio/plugin/maga-opus-gate/hooks/lib/gate-preflight.mjs';
import { MCP_TOOLS } from '../../studio/plugin/maga-codex/mcp/codex-mcp-server.mjs';
import { runCodexExec } from '../../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO = fs.realpathSync.native(path.resolve(path.dirname(__filename), '..', '..'));
const CODEX_RULES_PATH = path.join(REPO, 'studio', 'plugin', 'maga-codex', 'rules', 'AGENTS.md');

function makeTempEnv(prefix = 'codex-wave1-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const stateDir = path.join(root, 'state');
  const conversationsDir = path.join(root, 'conversations');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  const quotaStateFile = path.join(stateDir, 'quota-state.json');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(proposalsDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  return {
    root,
    stateDir,
    conversationsDir,
    proposalsDir,
    pluginDataDir,
    prefsFile,
    quotaStateFile,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function createLinkedWorktreeRepo(baseDir) {
  const mainDir = path.join(baseDir, 'repo-main');
  const wtDir = path.join(baseDir, 'repo-wt');
  fs.mkdirSync(path.join(mainDir, 'core', 'daemon'), { recursive: true });
  fs.writeFileSync(path.join(mainDir, 'core', 'daemon', 'auth.mjs'), 'export const authVersion = 1;\n', 'utf8');
  fs.writeFileSync(path.join(mainDir, 'core', 'daemon', 'other.mjs'), 'export const otherVersion = 1;\n', 'utf8');
  const git = (cwd, args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
  git(mainDir, ['init', '-b', 'main']);
  git(mainDir, ['add', '.']);
  git(mainDir, ['commit', '-m', 'init']);
  git(mainDir, ['worktree', 'add', '-b', 'feat/codex-wave1', wtDir]);
  return {
    mainDir: fs.realpathSync.native(mainDir),
    wtDir: fs.realpathSync.native(wtDir),
  };
}

function writeJsonl(filePath, rows) {
  fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

function appendJsonl(filePath, rows) {
  fs.appendFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

test('Wave 1.1: Prefs & Quota Snapshot (codexExecEnabled, codexPlanType, updatedAt, isCodexProHintEligible)', (t) => {
  const env = makeTempEnv('codex-w1-prefs-');
  t.after(env.cleanup);

  const now = Date.parse('2026-12-14T03:00:00.000Z');

  // 1. Default & strict boolean parsing for codexExecEnabled
  assert.equal(quotaProbe.GATE_DEFAULT_PREFS.codexExecEnabled, false, 'GATE_DEFAULT_PREFS.codexExecEnabled must default to false');
  assert.equal(quotaProbe.loadPrefs(path.join(env.stateDir, 'missing.json')).codexExecEnabled, false);

  fs.writeFileSync(env.prefsFile, JSON.stringify({ opusGateMode: 'semi' }), 'utf8');
  assert.equal(quotaProbe.loadPrefs(env.prefsFile).codexExecEnabled, false);

  fs.writeFileSync(env.prefsFile, JSON.stringify({ codexExecEnabled: false }), 'utf8');
  assert.equal(quotaProbe.loadPrefs(env.prefsFile).codexExecEnabled, false);

  fs.writeFileSync(env.prefsFile, JSON.stringify({ codexExecEnabled: 'true' }), 'utf8');
  assert.equal(quotaProbe.loadPrefs(env.prefsFile).codexExecEnabled, false, 'truthy string must not enable codexExecEnabled');

  fs.writeFileSync(env.prefsFile, JSON.stringify({ codexExecEnabled: 1 }), 'utf8');
  assert.equal(quotaProbe.loadPrefs(env.prefsFile).codexExecEnabled, false, 'truthy number must not enable codexExecEnabled');

  fs.writeFileSync(env.prefsFile, JSON.stringify({ codexExecEnabled: true }), 'utf8');
  assert.equal(quotaProbe.loadPrefs(env.prefsFile).codexExecEnabled, true);

  // 2. resolveQuotaSnapshot exposes codexPlanType (string|null) and updatedAt (number|null)
  const missingSnap = quotaProbe.resolveQuotaSnapshot(path.join(env.stateDir, 'missing-quota.json'));
  assert.equal(missingSnap.codexPlanType, null);
  assert.equal(missingSnap.updatedAt, null);

  fs.writeFileSync(
    env.quotaStateFile,
    JSON.stringify({
      schema: 1,
      updatedAt: now - 60_000,
      codexPlanType: 'prolite',
      codex: { fiveHourRemainingPct: null, weeklyRemainingPct: 97 },
    }),
    'utf8'
  );
  const proSnap = quotaProbe.resolveQuotaSnapshot(env.quotaStateFile);
  assert.equal(proSnap.codexPlanType, 'prolite');
  assert.equal(proSnap.updatedAt, now - 60_000);
  assert.equal(proSnap.codexFiveHourPct, null);
  assert.equal(proSnap.codexWeeklyPct, 97);

  fs.writeFileSync(
    env.quotaStateFile,
    JSON.stringify({ schema: 1, codexPlanType: '', codex: { fiveHourRemainingPct: 50, weeklyRemainingPct: 50 } }),
    'utf8'
  );
  const emptyMetaSnap = quotaProbe.resolveQuotaSnapshot(env.quotaStateFile);
  assert.equal(emptyMetaSnap.codexPlanType, null);
  assert.equal(emptyMetaSnap.updatedAt, null);

  // 3. isCodexProHintEligible gate matrix
  assert.equal(
    typeof quotaProbe.isCodexProHintEligible,
    'function',
    'quota-probe.mjs must export isCodexProHintEligible'
  );
  const eligiblePrefs = { codexPluginEnabled: true, codexExecEnabled: true };
  const eligibleQuota = {
    codexPlanType: 'prolite',
    codexFiveHourPct: null,
    codexWeeklyPct: 97,
    updatedAt: now - 60_000,
  };

  assert.equal(quotaProbe.isCodexProHintEligible(eligiblePrefs, eligibleQuota, { now }), true);
  assert.equal(
    quotaProbe.isCodexProHintEligible(
      eligiblePrefs,
      { codexPlanType: 'pro', codexFiveHourPct: 20, codexWeeklyPct: 20, updatedAt: now - 60_000 },
      { now }
    ),
    true
  );

  // Ineligible conditions must fail closed to false
  const negativeCases = [
    ['codexExecEnabled: false', { ...eligiblePrefs, codexExecEnabled: false }, eligibleQuota],
    ['codexPluginEnabled: false', { ...eligiblePrefs, codexPluginEnabled: false }, eligibleQuota],
    ['codexPlanType: plus', eligiblePrefs, { ...eligibleQuota, codexPlanType: 'plus' }],
    ['codexPlanType: null', eligiblePrefs, { ...eligibleQuota, codexPlanType: null }],
    ['stale cache (>30m)', eligiblePrefs, { ...eligibleQuota, updatedAt: now - (30 * 60 * 1000 + 1) }],
    ['missing updatedAt', eligiblePrefs, { ...eligibleQuota, updatedAt: null }],
    ['no valid window (both null)', eligiblePrefs, { ...eligibleQuota, codexFiveHourPct: null, codexWeeklyPct: null }],
    ['weekly window < 20', eligiblePrefs, { ...eligibleQuota, codexFiveHourPct: null, codexWeeklyPct: 19 }],
    ['5h window < 20', eligiblePrefs, { ...eligibleQuota, codexFiveHourPct: 19, codexWeeklyPct: 97 }],
  ];
  for (const [label, prefsCase, quotaCase] of negativeCases) {
    assert.equal(
      quotaProbe.isCodexProHintEligible(prefsCase, quotaCase, { now }),
      false,
      `expected isCodexProHintEligible=false for: ${label}`
    );
  }
});

test('Wave 1.2: Unified Delegation Classifier (isCodexWriteDelegationTool)', () => {
  assert.equal(
    typeof fleetNudges.isCodexWriteDelegationTool,
    'function',
    'fleet-nudges.mjs must export isCodexWriteDelegationTool'
  );

  const positiveCases = [
    ['codex_exec', undefined],
    ['codex_resume', undefined],
    ['mcp_maga-codex_maga-codex_codex_exec', {}],
    ['mcp_maga-codex_maga-codex_codex_resume', {}],
    ['call_mcp_tool', { ToolName: 'codex_exec' }],
    ['call_mcp_tool', { tool_name: 'codex_resume' }],
  ];
  for (const [name, args] of positiveCases) {
    assert.equal(
      fleetNudges.isCodexWriteDelegationTool(name, args),
      true,
      `expected true for (${name}, ${JSON.stringify(args)})`
    );
  }

  const negativeCases = [
    ['codex_status', undefined],
    ['codex_quota', undefined],
    ['codex_review', undefined],
    ['codex_cancel', undefined],
    ['edit_file', { Path: '/repo/a.mjs' }],
    ['call_mcp_tool', { ToolName: 'codex_review' }],
    ['call_mcp_tool', { ToolName: 'codex_status' }],
    ['call_mcp_tool', {}],
  ];
  for (const [name, args] of negativeCases) {
    assert.equal(
      fleetNudges.isCodexWriteDelegationTool(name, args),
      false,
      `expected false for (${name}, ${JSON.stringify(args)})`
    );
  }
});

test('Wave 1.3: All 6 Fleet Nudges integration checks recognize prefixed codex_exec & wrapped call_mcp_tool codex_resume', (t) => {
  const env = makeTempEnv('codex-w1-nudges-');
  t.after(env.cleanup);

  const variants = [
    {
      id: 'prefixed',
      toolCall: { name: 'mcp_maga-codex_maga-codex_codex_exec', args: { cwd: '/repo', owned_files: ['src/a.mjs'] } },
    },
    {
      id: 'wrapped',
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'maga-codex', ToolName: 'codex_resume', Arguments: { cwd: '/repo', session_id: 'thr-1', owned_files: ['src/a.mjs'] } },
      },
    },
  ];

  for (const v of variants) {
    // (a) & (b): Plan/explore boundary prevents streak trigger AND resets exploreMuted / exploreDelegationEpoch
    const tpExplore = path.join(env.root, `explore-${v.id}.jsonl`);
    let step = 0;
    writeJsonl(tpExplore, [
      { step_index: step++, type: 'USER_INPUT', status: 'DONE', content: 'Inspect parser module' },
      ...Array.from({ length: 4 }, (_, i) => ({
        step_index: step++,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'read_file', args: { Path: `/repo/mod/pre${i}.mjs` } }],
      })),
      { step_index: step++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [v.toolCall] },
      ...Array.from({ length: 3 }, (_, i) => ({
        step_index: step++,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'read_file', args: { Path: `/repo/mod/post${i}.mjs` } }],
      })),
    ]);
    const convExplore = { fleetNudges: { exploreIgnoredCount: 2, exploreMuted: true } };
    const beforeThreshold = fleetNudges.evaluateFleetPreInvocationNudge(convExplore, tpExplore, { cid: `cid_exp_${v.id}` });
    assert.equal(beforeThreshold, null, `[${v.id}] delegation boundary must break exploration streak (only 3 reads after)`);
    assert.equal(convExplore.fleetNudges.exploreMuted, false, `[${v.id}] must reset exploreMuted`);
    assert.equal(convExplore.fleetNudges.exploreIgnoredCount, 0, `[${v.id}] must reset exploreIgnoredCount`);
    assert.ok(
      typeof convExplore.fleetNudges.exploreDelegationEpoch === 'string' &&
        convExplore.fleetNudges.exploreDelegationEpoch.length > 0,
      `[${v.id}] must record exploreDelegationEpoch`
    );

    // 3 more reads -> 6 consecutive reads since delegation (NOT 10), confirming allowed exploration boundary
    appendJsonl(
      tpExplore,
      Array.from({ length: 3 }, (_, i) => ({
        step_index: step++,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'read_file', args: { Path: `/repo/mod/post_more${i}.mjs` } }],
      }))
    );
    const afterThreshold = fleetNudges.evaluateFleetPreInvocationNudge(convExplore, tpExplore, { cid: `cid_exp_${v.id}` });
    assert.match(
      afterThreshold?.injectSteps?.[0]?.systemMessage?.systemMessage || '',
      /\[MAGA Fleet · Exploration\] 6 consecutive/,
      `[${v.id}] post-delegation exploration streak should count 6 from delegation boundary`
    );

    // (c): Counts as recent delegation suppressing Context-pressure nudge
    const tpCtx = path.join(env.root, `ctx-${v.id}.jsonl`);
    writeJsonl(tpCtx, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Heavy refactor' },
      ...Array.from({ length: 6 }, (_, i) => ({
        step_index: i + 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 10_000,
        cache_read_tokens: 200_000,
        tool_calls: [{ name: i % 2 === 0 ? 'read_file' : 'edit_file', args: { Path: `/repo/mod/c${i}.mjs` } }],
      })),
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 10_000,
        cache_read_tokens: 205_000,
        tool_calls: [v.toolCall],
      },
      {
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 10_000,
        cache_read_tokens: 210_000,
        tool_calls: [{ name: 'read_file', args: { Path: '/repo/mod/c8.mjs' } }],
      },
    ]);
    const convCtx = {};
    const ctxRes = fleetNudges.evaluateFleetPreInvocationNudge(convCtx, tpCtx, { cid: `cid_ctx_${v.id}` });
    assert.equal(ctxRes, null, `[${v.id}] recent Codex write delegation must suppress Context-pressure nudge`);

    // (d): Resets inline edit fan-out streak (3 edits in dirA -> delegation -> 3 edits in dirB must NOT fire Parallel Workers)
    const tpFanout = path.join(env.root, `fanout-${v.id}.jsonl`);
    writeJsonl(tpFanout, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Edit two modules' },
      ...Array.from({ length: 3 }, (_, i) => ({
        step_index: i + 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'edit_file', args: { Path: `/repo/areaA/a${i}.mjs` } }],
      })),
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [v.toolCall] },
      ...Array.from({ length: 3 }, (_, i) => ({
        step_index: i + 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'edit_file', args: { Path: `/repo/areaB/b${i}.mjs` } }],
      })),
    ]);
    const convFanout = {};
    const fanoutRes = fleetNudges.evaluateFleetPreInvocationNudge(convFanout, tpFanout, { cid: `cid_fan_${v.id}` });
    assert.equal(fanoutRes, null, `[${v.id}] Codex write delegation must reset inline edit fan-out streak`);
  }

  // (e): buildPlanDelegationOverwrite recognizes codex_exec via PLAN_MENTIONS_DELEGATION_RE
  const basePlan = '1. Refactor core/parser.mjs and core/validator.mjs\n2. Run npm test across 4 modules\n3. Verify logs across 4 files.';
  const controlOverwrite = fleetNudges.buildPlanDelegationOverwrite(basePlan);
  assert.match(controlOverwrite?.plan || '', /Execution license:/, 'control plan without delegation must get overwrite');

  const codexPlan = '1. Delegate core/parser.mjs refactor to `codex_exec` in isolated worktree\n2. Run npm test across 4 modules\n3. Verify logs across 4 files.';
  assert.equal(
    fleetNudges.buildPlanDelegationOverwrite(codexPlan),
    null,
    'plan mentioning codex_exec must be recognized as already specifying delegation'
  );
});

test('Wave 1.4: Advisory symmetric Fleet hint wording gated on isCodexProHintEligible (zero new hooks)', (t) => {
  const env = makeTempEnv('codex-w1-hints-');
  t.after(env.cleanup);

  const now = Date.parse('2026-12-14T03:00:00.000Z');

  // Shared reusable transcript fixtures for the 3 PreInvocation hints
  const tpContext = path.join(env.root, 'hint-context.jsonl');
  writeJsonl(tpContext, [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Refactor backend' },
    ...Array.from({ length: 6 }, (_, i) => ({
      step_index: i + 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      input_tokens: 10_000,
      cache_read_tokens: 200_000,
      tool_calls: [{ name: i % 2 === 0 ? 'read_file' : 'edit_file', args: { Path: `/repo/mod/f${i}.mjs` } }],
    })),
  ]);

  const tpExplore = path.join(env.root, 'hint-explore.jsonl');
  writeJsonl(tpExplore, [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Investigate module' },
    ...Array.from({ length: 6 }, (_, i) => ({
      step_index: i + 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'read_file', args: { Path: `/repo/mod/r${i}.mjs` } }],
    })),
  ]);

  const tpParallel = path.join(env.root, 'hint-parallel.jsonl');
  writeJsonl(tpParallel, [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Edit across areas' },
    ...[
      '/repo/areaA/a1.mjs',
      '/repo/areaA/a2.mjs',
      '/repo/areaA/a3.mjs',
      '/repo/areaB/b1.mjs',
      '/repo/areaB/b2.mjs',
      '/repo/areaB/b3.mjs',
    ].map((filePath, i) => ({
      step_index: i + 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'edit_file', args: { Path: filePath } }],
    })),
  ]);

  const rawPlan = '1. Refactor core/parser.mjs and core/validator.mjs\n2. Run npm test across 4 modules\n3. Verify logs across 4 files.';

  function collectFourHints({ prefs, quota, tag }) {
    fs.writeFileSync(
      env.prefsFile,
      JSON.stringify({ opusGateMode: 'off', fleetDelegationEnabled: true, ...prefs }),
      'utf8'
    );
    fs.writeFileSync(env.quotaStateFile, JSON.stringify(quota), 'utf8');
    const hookOpts = {
      stateDir: env.stateDir,
      conversationsDir: env.conversationsDir,
      proposalsDir: env.proposalsDir,
      pluginDataDir: env.pluginDataDir,
      studioPrefsFile: env.prefsFile,
      quotaStateFile: env.quotaStateFile,
      fleetEnabled: true,
      now,
    };

    const ctxRes = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: `cid_ctx_${tag}`, modelName: 'gemini-4-neon-xhigh', transcriptPath: tpContext },
      hookOpts
    );
    const expRes = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: `cid_exp_${tag}`, modelName: 'gemini-4-neon-xhigh', transcriptPath: tpExplore },
      hookOpts
    );
    const parRes = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: `cid_par_${tag}`, modelName: 'gemini-4-neon-xhigh', transcriptPath: tpParallel },
      hookOpts
    );
    const planRes = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: `cid_plan_${tag}`,
        modelName: 'gemini-4-neon-xhigh',
        toolCall: { name: 'exit_plan_mode', args: { plan: rawPlan } },
      },
      hookOpts
    );

    const hints = {
      context: ctxRes?.injectSteps?.[0]?.systemMessage?.systemMessage || '',
      exploration: expRes?.injectSteps?.[0]?.systemMessage?.systemMessage || '',
      parallelWorkers: parRes?.injectSteps?.[0]?.systemMessage?.systemMessage || '',
      planExit: planRes?.overwrite?.plan || '',
    };
    assert.match(hints.context, /\[MAGA Fleet · Context 210k\]/, `[${tag}] baseline Context hint must fire`);
    assert.match(hints.exploration, /\[MAGA Fleet · Exploration\]/, `[${tag}] baseline Exploration hint must fire`);
    assert.match(hints.parallelWorkers, /\[MAGA Fleet · Parallel Workers\]/, `[${tag}] baseline Parallel Workers hint must fire`);
    assert.match(hints.planExit, /Execution license:/, `[${tag}] baseline Plan-Exit overwrite must fire`);
    return hints;
  }

  // 1. Eligible Codex Pro: all 4 hints include codex_exec + single-writer warning
  const eligibleHints = collectFourHints({
    tag: 'eligible',
    prefs: { codexPluginEnabled: true, codexExecEnabled: true },
    quota: {
      schema: 1,
      updatedAt: now - 60_000,
      codexPlanType: 'prolite',
      codex: { fiveHourRemainingPct: null, weeklyRemainingPct: 97 },
    },
  });
  for (const [kind, text] of Object.entries(eligibleHints)) {
    assert.match(text, /\bcodex_exec\b/, `[eligible:${kind}] hint must mention codex_exec`);
    assert.match(text, /single[- ]writer|never parallel/i, `[eligible:${kind}] hint must include single-writer warning`);
  }

  // 2. Stale cache (>30m), non-Pro plan ('plus'), or codexExecEnabled=false: NONE mention codex_exec
  const ineligibleRuns = [
    {
      tag: 'stale',
      prefs: { codexPluginEnabled: true, codexExecEnabled: true },
      quota: {
        schema: 1,
        updatedAt: now - (31 * 60 * 1000),
        codexPlanType: 'prolite',
        codex: { fiveHourRemainingPct: null, weeklyRemainingPct: 97 },
      },
    },
    {
      tag: 'plus',
      prefs: { codexPluginEnabled: true, codexExecEnabled: true },
      quota: {
        schema: 1,
        updatedAt: now - 60_000,
        codexPlanType: 'plus',
        codex: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 },
      },
    },
    {
      tag: 'disabled',
      prefs: { codexPluginEnabled: true, codexExecEnabled: false },
      quota: {
        schema: 1,
        updatedAt: now - 60_000,
        codexPlanType: 'prolite',
        codex: { fiveHourRemainingPct: null, weeklyRemainingPct: 97 },
      },
    },
  ];
  for (const run of ineligibleRuns) {
    const hints = collectFourHints(run);
    for (const [kind, text] of Object.entries(hints)) {
      assert.doesNotMatch(text, /\bcodex_exec\b/i, `[${run.tag}:${kind}] ineligible hint must NOT mention codex_exec`);
    }
  }
});

test('Wave 1.5a: Rung-2 escalation proposal in roles/escalation.mjs enforces Author != Reviewer on Codex-authored overlap', (t) => {
  const env = makeTempEnv('codex-w1-rung2-');
  t.after(env.cleanup);

  const { wtDir } = createLinkedWorktreeRepo(env.root);
  const nowMs = Date.parse('2026-12-14T03:00:00.000Z');
  const authAbs = path.join(wtDir, 'core', 'daemon', 'auth.mjs');
  fs.writeFileSync(authAbs, 'export const authVersion = 2;\n', 'utf8');

  fs.writeFileSync(
    env.prefsFile,
    JSON.stringify({
      codexPluginEnabled: true,
      codexExecEnabled: true,
      opusGateMode: 'semi',
      opusGateModel: 'split',
      opusGateCheckpoints: { plan: true, risk: true, debug: true, stop: true },
    }),
    'utf8'
  );
  fs.writeFileSync(
    env.quotaStateFile,
    JSON.stringify({
      schema: 1,
      updatedAt: nowMs - 30_000,
      claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 },
      gemini: { fiveHourRemainingPct: 85, weeklyRemainingPct: 85 },
      codex: { fiveHourRemainingPct: 90, weeklyRemainingPct: 90 },
    }),
    'utf8'
  );
  writeJsonl(path.join(env.stateDir, 'codex-telemetry.jsonl'), [
    {
      ts: new Date(nowMs - 60_000).toISOString(),
      kind: 'exec',
      job_id: 'exec-rung2-1',
      ok: true,
      cwd: wtDir,
      changed_files_count: 1,
      owned_files: ['core/daemon/auth.mjs'],
      changed_files: ['core/daemon/auth.mjs'],
    },
  ]);

  const cid = 'cid_rung2_codex_overlap';
  const hookOpts = {
    stateDir: env.stateDir,
    conversationsDir: env.conversationsDir,
    proposalsDir: env.proposalsDir,
    pluginDataDir: env.pluginDataDir,
    studioPrefsFile: env.prefsFile,
    quotaStateFile: env.quotaStateFile,
    now: nowMs,
  };

  // Attribute touched high-risk file to conversation
  evaluateHookEvent(
    {
      hookEventName: 'PostToolUse',
      conversationId: cid,
      cwd: wtDir,
      modelName: 'Gemini 4 Neon (XHigh)',
      toolCall: {
        name: 'mcp_maga-codex_maga-codex_codex_exec',
        args: { cwd: wtDir, owned_files: ['core/daemon/auth.mjs'] },
      },
      toolResult: {
        output: JSON.stringify({ ok: true, changed_files: ['core/daemon/auth.mjs'], files_modified: ['core/daemon/auth.mjs'] }),
      },
    },
    hookOpts
  );

  // Trigger Rung-2 escalation via 5 identical command failures
  for (let i = 1; i <= 5; i += 1) {
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: wtDir,
        stepIdx: i,
        modelName: 'Gemini 4 Neon (XHigh)',
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
        error: 'AssertionError: auth handshake failed at core/daemon/auth.mjs:12',
      },
      { ...hookOpts, now: nowMs + i * 1000 }
    );
  }

  const proposalPath = path.join(env.proposalsDir, `${cid}.json`);
  assert.equal(fs.existsSync(proposalPath), true, 'Rung-2 escalation must emit a debug proposal');
  const prop = JSON.parse(fs.readFileSync(proposalPath, 'utf8'));
  assert.equal(prop.kind, 'debug');
  assert.equal(prop.escalationRung, 2);
  assert.equal(prop.reviewerModel, 'carbon', 'Rung-2 debug proposal overlapping Codex-authored file must route to carbon, not codex');
  assert.equal(prop.workerName, 'review-carbon');
  assert.equal(prop.authorOverride, 'codex_authored');
  assert.ok(
    Array.isArray(prop.codexAuthoredFiles) && prop.codexAuthoredFiles.includes('core/daemon/auth.mjs'),
    'Rung-2 proposal must include matched codexAuthoredFiles'
  );
});

test('Wave 1.5b: gate-preflight.mjs detects Codex-authored overlap beyond the 10-file display cap while keeping proposal bounded', (t) => {
  const env = makeTempEnv('codex-w1-preflight12-');
  t.after(env.cleanup);

  const { wtDir } = createLinkedWorktreeRepo(env.root);
  const nowMs = Date.parse('2026-12-14T03:00:00.000Z');

  fs.writeFileSync(
    env.prefsFile,
    JSON.stringify({
      codexPluginEnabled: true,
      codexExecEnabled: true,
      opusGateMode: 'semi',
      opusGateModel: 'split',
      opusGateCheckpoints: { plan: true, risk: true, debug: true, stop: true },
    }),
    'utf8'
  );
  fs.writeFileSync(
    env.quotaStateFile,
    JSON.stringify({
      schema: 1,
      updatedAt: nowMs - 30_000,
      claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 },
      gemini: { fiveHourRemainingPct: 85, weeklyRemainingPct: 85 },
      codex: { fiveHourRemainingPct: 90, weeklyRemainingPct: 90 },
    }),
    'utf8'
  );
  writeJsonl(path.join(env.stateDir, 'codex-telemetry.jsonl'), [
    {
      ts: new Date(nowMs - 60_000).toISOString(),
      kind: 'exec',
      job_id: 'exec-12th-file',
      ok: true,
      cwd: wtDir,
      changed_files_count: 1,
      owned_files: ['core/daemon/auth.mjs'],
      changed_files: ['core/daemon/auth.mjs'],
    },
  ]);

  // 12 files where ONLY files[11] overlaps the recent Codex exec
  const files = [
    ...Array.from({ length: 11 }, (_, i) => `src/unrelated-${String(i + 1).padStart(2, '0')}.mjs`),
    'core/daemon/auth.mjs',
  ];
  assert.equal(files.length, 12);
  assert.equal(files[11], 'core/daemon/auth.mjs');

  const cid = 'cid_preflight_12files';
  const preRes = evaluatePreflight(
    { kind: 'diff', cwd: wtDir, files, model: 'Gemini 4 Neon (XHigh)', cid },
    {
      stateDir: env.stateDir,
      conversationsDir: env.conversationsDir,
      proposalsDir: env.proposalsDir,
      pluginDataDir: env.pluginDataDir,
      studioPrefsFile: env.prefsFile,
      quotaStateFile: env.quotaStateFile,
      now: nowMs,
    },
    () => false
  );

  assert.equal(preRes.reviewerModel, 'carbon', 'overlap on 12th file must route to carbon, not codex');
  assert.equal(preRes.workerName, 'review-carbon');
  assert.equal(preRes.dispatchTool, 'swarm');
  assert.equal(preRes.authorOverride, 'codex_authored');
  assert.deepEqual(preRes.codexAuthoredFiles, ['core/daemon/auth.mjs']);

  const proposalPath = path.join(env.proposalsDir, `${cid}.json`);
  assert.equal(fs.existsSync(proposalPath), true, 'semi-mode preflight must persist proposal');
  const prop = JSON.parse(fs.readFileSync(proposalPath, 'utf8'));
  assert.ok(prop.highRiskFiles.length <= 10, `proposal display file list must stay bounded <=10 (got ${prop.highRiskFiles.length})`);
  assert.equal(prop.reviewerModel, 'carbon');
  assert.equal(prop.authorOverride, 'codex_authored');
});

test('Wave 1.6: codex_exec non-empty owned_files schema/runtime guard & maga-codex AGENTS.md byte budget', async (t) => {
  const env = makeTempEnv('codex-w1-scope-');
  t.after(env.cleanup);

  // 1. MCP tool schema enforces minItems: 1 on codex_exec.owned_files
  const execTool = MCP_TOOLS.find((tool) => tool.name === 'codex_exec');
  assert.ok(execTool, 'MCP_TOOLS must export codex_exec tool definition');
  assert.equal(
    execTool.inputSchema?.properties?.owned_files?.minItems,
    1,
    'codex_exec inputSchema.properties.owned_files.minItems must be 1'
  );

  // 2. runCodexExec fails closed with codex_owned_files_required before spawning CLI
  const { wtDir } = createLinkedWorktreeRepo(env.root);
  const homeDir = path.join(env.root, 'home');
  const codexHome = path.join(homeDir, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "gpt-6.3-astra"\n', 'utf8');
  fs.writeFileSync(
    path.join(codexHome, 'auth.json'),
    JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fake-test-token-not-secret' } }),
    'utf8'
  );
  fs.writeFileSync(
    env.prefsFile,
    JSON.stringify({ codexPluginEnabled: true, codexExecEnabled: true }),
    'utf8'
  );

  let spawned = false;
  const execRes = await runCodexExec({
    cwd: wtDir,
    prompt: 'test',
    owned_files: [],
    homeDir,
    codexHome,
    stateDir: env.stateDir,
    env: {},
    execFileSyncFn: (cmd, args, opts) =>
      cmd === 'codex' ? 'codex-cli 0.177.3\n' : execFileSync(cmd, args, { encoding: 'utf8', ...(opts || {}) }),
    spawnFn: () => {
      spawned = true;
      throw new Error('CLI must not be spawned when owned_files is empty');
    },
  });
  assert.equal(execRes.ok, false);
  assert.equal(execRes.error, 'codex_owned_files_required');
  assert.equal(spawned, false, 'runCodexExec must reject empty owned_files before spawning Codex CLI');

  // 3. maga-codex rules/AGENTS.md stays strictly under 600 UTF-8 bytes
  const rulesText = fs.readFileSync(CODEX_RULES_PATH, 'utf8');
  const rulesBytes = Buffer.byteLength(rulesText, 'utf8');
  assert.ok(
    rulesBytes > 0 && rulesBytes < 600,
    `studio/plugin/maga-codex/rules/AGENTS.md must stay strictly < 600 UTF-8 bytes (got ${rulesBytes})`
  );
});
