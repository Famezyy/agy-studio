/**
 * Spec-First TDD integration tests for Codex Bidirectional Workflow — Wave 1.
 * Covers:
 *   1. Prefs & quota snapshot (`codexExecEnabled`, `codexPlanType`, `updatedAt`, `isCodexProHintEligible`)
 *   2. Unified write-delegation classifier (`isCodexWriteDelegationTool`)
 *   3. Plan license Codex hint gated on `isCodexProHintEligible` (zero new hooks)
 *   4. Two mechanical Author != Reviewer gap fixes (Rung-2 escalation proposal & >10-file preflight overlap)
 *   5. `codex_exec` non-empty `owned_files` schema/runtime guard & `maga-codex` rule byte budget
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
import { buildPlanDelegationOverwrite } from '../../studio/plugin/maga-opus-gate/hooks/lib/fleet-p0.mjs';
import { isCodexWriteDelegationTool } from '../../studio/plugin/maga-opus-gate/hooks/roles/review-gate.mjs';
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
      isCodexWriteDelegationTool(name, args),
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
      isCodexWriteDelegationTool(name, args),
      false,
      `expected false for (${name}, ${JSON.stringify(args)})`
    );
  }
});

test('Wave 1.3: execution license skips plans that already delegate to Codex', () => {
  const basePlan = '1. Refactor core/parser.mjs and core/validator.mjs\n2. Run npm test across 4 modules\n3. Verify logs across 4 files.';
  const controlOverwrite = buildPlanDelegationOverwrite(basePlan);
  assert.match(controlOverwrite?.plan || '', /Execution license:/, 'control plan without delegation must get overwrite');

  const codexPlan = '1. Delegate core/parser.mjs refactor to `codex_exec` in isolated worktree\n2. Run npm test across 4 modules\n3. Verify logs across 4 files.';
  assert.equal(
    buildPlanDelegationOverwrite(codexPlan),
    null,
    'plan mentioning codex_exec must be recognized as already specifying delegation'
  );
});

test('Wave 1.4: Plan license Codex hint gated on isCodexProHintEligible (zero new hooks)', (t) => {
  const env = makeTempEnv('codex-w1-hints-');
  t.after(env.cleanup);

  const now = Date.parse('2026-12-14T03:00:00.000Z');

  const rawPlan = '1. Refactor core/parser.mjs and core/validator.mjs\n2. Run npm test across 4 modules\n3. Verify logs across 4 files.';

  function getPlanHint({ prefs, quota, tag }) {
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

    const planRes = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: `cid_plan_${tag}`,
        modelName: 'gemini-4-neon-xhigh',
        toolCall: { name: 'exit_plan_mode', args: { plan: rawPlan } },
      },
      hookOpts
    );

    const plan = planRes?.overwrite?.plan || '';
    assert.match(plan, /Execution license:/, `[${tag}] baseline Plan-Exit overwrite must fire`);
    return plan;
  }

  const eligiblePlan = getPlanHint({
    tag: 'eligible',
    prefs: { codexPluginEnabled: true, codexExecEnabled: true },
    quota: {
      schema: 1,
      updatedAt: now - 60_000,
      codexPlanType: 'prolite',
      codex: { fiveHourRemainingPct: null, weeklyRemainingPct: 97 },
    },
  });
  assert.match(eligiblePlan, /\bcodex_exec\b/, `[eligible] hint must mention codex_exec`);
  assert.match(eligiblePlan, /single[- ]writer|never parallel/i, `[eligible] hint must include single-writer warning`);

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
    assert.doesNotMatch(getPlanHint(run), /\bcodex_exec\b/i, `[${run.tag}] ineligible hint must NOT mention codex_exec`);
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
