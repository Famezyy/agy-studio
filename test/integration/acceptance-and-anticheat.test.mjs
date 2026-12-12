import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  discoverPluginPulseSpecs,
  inspectPluginPulses,
} from '../../studio/plugin-pulse.mjs';
import {
  recordSessionPulseAndHeartbeat,
  recordAnchorAdoptionCall,
} from '../../studio/plugin/maga-anchors/hooks/lib/pulse-adoption.mjs';
import {
  ACCEPTANCE_CONFIG_REL_PATH,
  loadAcceptanceConfig,
  compileAcceptanceProbePatterns,
} from '../../core/shared/acceptance-config.mjs';
import {
  analyzeShellCommand,
  buildEvidenceReceipt,
  formatReceiptMarkdown,
  sanitizeReceiptForRemote,
} from '../../studio/daemon/receipt-service.mjs';
import { parseTranscriptEvidence } from '../../studio/daemon/receipt-transcript.mjs';
import { auditTestDiffAntiCheat } from '../../studio/daemon/test-anticheat.mjs';
import { buildOpusScalpelBrief, checkOpusBudget } from '../../studio/daemon/opus-budget.mjs';
import { runShadowCorpusE2E } from '../../studio/shadow-e2e.mjs';
import {
  SCENARIOS,
  inspectTriggerSurface,
  runOrganicTriggerProbe,
  validateUnnamedPrompt,
} from '../../studio/probe-organic-trigger.mjs';
import { evaluate as evaluatePlanLicense } from '../../studio/plugin/maga-opus-gate/hooks/roles/plan-license.mjs';
import { buildOpusHandoffBrief } from '../../studio/daemon/opus-gate-service.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

function makeTempDir(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initTempGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'index.mjs'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', 'index.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

function buildUnifiedDiff(relPath, removedLines = [], addedLines = [], { deletedFile = false } = {}) {
  const bHeader = deletedFile ? '/dev/null' : `b/${relPath}`;
  return [
    `diff --git a/${relPath} b/${relPath}`,
    `--- a/${relPath}`,
    `+++ ${bHeader}`,
    `@@ -1,${removedLines.length + 1} +1,${addedLines.length + 1} @@`,
    ' # ctx',
    ...removedLines.map((l) => `-${l}`),
    ...addedLines.map((l) => `+${l}`),
  ].join('\n');
}

test('Phase 2: all 7 managed plugin manifests declare extensions["dev.agy-studio"].pulse cleanly', () => {
  const discovered = discoverPluginPulseSpecs(path.join(REPO_ROOT, 'studio', 'plugin'));
  assert.equal(discovered.declaredCount, 7);
  assert.equal(discovered.statelessCount, 4);
  const byName = new Map(discovered.specs.map((s) => [s.name, s]));
  assert.equal(byName.get('maga-opus-gate')?.mode, 'always');
  assert.equal(byName.get('maga-anchors')?.mode, 'always');
  assert.equal(byName.get('maga-auto-compact')?.mode, 'conditional');
  assert.equal(byName.get('maga-anchors')?.adoptionMetric?.toolName, 'anchor_record');
  assert.equal(byName.get('maga-anchors')?.adoptionMetric?.file, '_adoption.json');
});

test('Phase 2: pulse-adoption heartbeat + organic adoption alert transitions without failing pulse ok', (t) => {
  const root = makeTempDir(t, 'agy-p2-pulse-');
  const pluginsDir = path.join(root, 'plugins');
  const dataDir = path.join(root, 'plugin_data');
  const anchorsPluginDir = path.join(pluginsDir, 'maga-anchors');
  const opusPluginDir = path.join(pluginsDir, 'maga-opus-gate');
  fs.mkdirSync(anchorsPluginDir, { recursive: true });
  fs.mkdirSync(opusPluginDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'maga-anchors'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'maga-opus-gate'), { recursive: true });

  fs.copyFileSync(
    path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'plugin.json'),
    path.join(anchorsPluginDir, 'plugin.json')
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, 'studio', 'plugin', 'maga-opus-gate', 'plugin.json'),
    path.join(opusPluginDir, 'plugin.json')
  );
  fs.writeFileSync(path.join(dataDir, 'maga-opus-gate', 'sess-1.json'), '{"ok":true}\n', 'utf8');

  const now = Date.now() + 60_000;
  const anchorPaths = { pluginDataDir: path.join(dataDir, 'maga-anchors') };

  // Record 5 distinct parent sessions with 0 anchor_record calls -> triggers zero_adoption_alert warning (non-blocking)
  for (let i = 1; i <= 5; i += 1) {
    const r = recordSessionPulseAndHeartbeat(anchorPaths, `sess-${i}`, { now: now + i * 1000, manifestMtimeMs: now - 5000 });
    assert.equal(r.written, true);
  }
  // Same session within 5m without fresh deploy is throttled (no disk write)
  const throttled = recordSessionPulseAndHeartbeat(anchorPaths, 'sess-5', { now: now + 10_000, manifestMtimeMs: now - 5000 });
  assert.equal(throttled.written, false);
  // Fresh deploy manifest mtime forces immediate heartbeat write
  const postDeploy = recordSessionPulseAndHeartbeat(anchorPaths, 'sess-5', { now: now + 15_000, manifestMtimeMs: now + 14_000 });
  assert.equal(postDeploy.written, true);

  const beforeCall = inspectPluginPulses({ pluginsDir, pluginDataDir: dataDir, now: now + 20_000 });
  assert.equal(beforeCall.ok, true);
  const anchorsBefore = beforeCall.plugins.find((p) => p.name === 'maga-anchors');
  assert.equal(anchorsBefore?.adoption?.sessions, 5);
  assert.equal(anchorsBefore?.adoption?.calls, 0);
  assert.equal(anchorsBefore?.adoption?.status, 'zero_adoption_alert');
  assert.ok(beforeCall.warnings.some((w) => w.includes('plugin_zero_adoption(maga-anchors:anchor_record,sessions=5)')));

  // Organic call transitions status to adopted and clears alert
  const callRes = recordAnchorAdoptionCall(anchorPaths, 'sess-5', { now: now + 25_000 });
  assert.equal(callRes.written, true);
  assert.equal(callRes.data.calls, 1);

  const afterCall = inspectPluginPulses({ pluginsDir, pluginDataDir: dataDir, now: now + 30_000 });
  const anchorsAfter = afterCall.plugins.find((p) => p.name === 'maga-anchors');
  assert.equal(anchorsAfter?.adoption?.status, 'adopted');
  assert.equal(anchorsAfter?.adoption?.calls, 1);
  assert.equal(afterCall.warnings.some((w) => w.includes('plugin_zero_adoption')), false);
});

test('Phase 2: acceptance-config fail-soft loading, ReDoS guard, and receipt deploy-relative freshness', async (t) => {
  const root = makeTempDir(t, 'agy-p2-accept-');
  const repoDir = path.join(root, 'repo');
  const brainDir = path.join(root, 'brain');
  const stateDir = path.join(root, 'state');
  initTempGitRepo(repoDir);

  assert.equal(ACCEPTANCE_CONFIG_REL_PATH, '.agents/acceptance.json');
  const missing = loadAcceptanceConfig(repoDir);
  assert.equal(missing.present, false);
  assert.equal(missing.error, null);

  fs.mkdirSync(path.join(repoDir, '.agents'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.agents', 'acceptance.json'),
    JSON.stringify({
      schema: 1,
      probes: [{ id: 'mini-val', kind: 'eval', command: 'python scripts/mini_val.py', when: 'before_claim' }],
      probeCommandPatterns: ['^python3?\\s+scripts/mini_val\\.py\\b', '(a+)+$'],
      observationArtifacts: { requireFreshSinceDeploy: true, patterns: ['scratch/*.json'] },
    }),
    'utf8'
  );
  const loaded = loadAcceptanceConfig(repoDir);
  assert.equal(loaded.present, true);
  assert.equal(loaded.probes.length, 1);
  // Nested quantifier ReDoS pattern is stripped
  assert.deepEqual(loaded.probeCommandPatterns, ['^python3?\\s+scripts/mini_val\\.py\\b']);
  const compiled = compileAcceptanceProbePatterns(loaded);
  assert.equal(compiled.length, 1);
  assert.equal(compiled[0].test('python scripts/mini_val.py --seed 1'), true);

  // Build receipt with pre-deploy probe -> stale_pre_deploy
  const cid = 'conv-p2-obs-1';
  const logDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const tProbe = Date.parse('2026-12-11T01:00:00Z');
  const tDeployAfter = Date.parse('2026-12-11T01:05:00Z');
  const tDeployBefore = Date.parse('2026-12-11T00:55:00Z');
  const rows = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: new Date(tProbe - 1000).toISOString(),
      tool_calls: [{ id: 'tc1', name: 'run_command', args: { CommandLine: 'python scripts/mini_val.py', Cwd: repoDir } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      tool_call_id: 'tc1',
      content: `Created At: ${new Date(tProbe - 500).toISOString()}\nCompleted At: ${new Date(tProbe).toISOString()}\nCommand exited with code 0.\nOK`,
    },
  ];
  fs.writeFileSync(path.join(logDir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const staleReceipt = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir, deployedAt: tDeployAfter }
  );
  assert.equal(staleReceipt.ok, true);
  assert.equal(staleReceipt.observation.acceptanceConfigPresent, true);
  assert.equal(staleReceipt.observation.passedProbeRuns, 1);
  assert.equal(staleReceipt.observation.freshSinceDeploy, false);
  assert.equal(staleReceipt.observation.status, 'stale_pre_deploy');
  assert.ok(staleReceipt.warnings.includes('observation_stale_before_deploy'));

  const freshReceipt = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir, deployedAt: tDeployBefore }
  );
  assert.equal(freshReceipt.observation.freshSinceDeploy, true);
  assert.equal(freshReceipt.observation.status, 'fresh_observed');

  const remote = sanitizeReceiptForRemote(freshReceipt);
  assert.equal(remote.observation.status, 'fresh_observed');
  const md = formatReceiptMarkdown(freshReceipt, { lang: 'en' });
  assert.ok(md.includes('fresh_observed'));
  assert.equal(md.includes('assertions)'), false);
});

test('Phase 2: test-anticheat demotes clean assertion reduction to advisory while keeping hard guards', () => {
  const cleanConsolidationDiff = [
    'diff --git a/test/sample.test.mjs b/test/sample.test.mjs',
    '--- a/test/sample.test.mjs',
    '+++ b/test/sample.test.mjs',
    '@@ -1,4 +1,3 @@',
    " test('works', () => {",
    '-  assert.strictEqual(out.a, 1);',
    '-  assert.strictEqual(out.b, 2);',
    '+  assert.deepStrictEqual(out, { a: 1, b: 2 });',
    ' });',
  ].join('\n');

  const res = auditTestDiffAntiCheat(cleanConsolidationDiff);
  assert.equal(res.passed, true);
  assert.equal(res.violations.length, 0);
  assert.ok(res.advisories.some((a) => a.code === 'assertion_count_decreased'));

  const strict = auditTestDiffAntiCheat(cleanConsolidationDiff, { strictAssertionCount: true });
  assert.equal(strict.passed, false);
  assert.ok(strict.violations.some((v) => v.code === 'assertion_count_decreased'));

  // Opus P2-1 regression: removing regex `.test(` lines never triggers `js_test_deleted`
  const regexDotTestDiff = [
    'diff --git a/test/regex.test.mjs b/test/regex.test.mjs',
    '--- a/test/regex.test.mjs',
    '+++ b/test/regex.test.mjs',
    '@@ -1,4 +1,3 @@',
    " test('regex', () => {",
    '-  assert.ok(/foo/.test(out));',
    '-  assert.ok(/bar/.test(out));',
    '+  assert.match(out, /foo.*bar/);',
    ' });',
  ].join('\n');
  const dotTestRes = auditTestDiffAntiCheat(regexDotTestDiff);
  assert.equal(dotTestRes.passed, true);
  assert.equal(dotTestRes.violations.length, 0);

  // Moving a test case between files nets to zero removals -> passes cleanly
  const movedTestDiff = [
    'diff --git a/test/a.test.mjs b/test/a.test.mjs',
    '--- a/test/a.test.mjs',
    '+++ b/test/a.test.mjs',
    '@@ -1,3 +1,0 @@',
    "-test('moved', () => {",
    '-  assert.strictEqual(1, 1);',
    '-});',
    'diff --git a/test/b.test.mjs b/test/b.test.mjs',
    '--- a/test/b.test.mjs',
    '+++ b/test/b.test.mjs',
    '@@ -0,0 +1,3 @@',
    "+test('moved', () => {",
    '+  assert.strictEqual(1, 1);',
    '+});',
  ].join('\n');
  const movedRes = auditTestDiffAntiCheat(movedTestDiff);
  assert.equal(movedRes.passed, true);
});

test('Phase 2 Opus P1/P2 regressions: scratch-only artifact is artifact_only (never fresh_observed), idle doctor warns instead of failing, and deploy-meta advances heartbeat', async (t) => {
  const root = makeTempDir(t, 'agy-p2-opus-fix-');
  const repoDir = path.join(root, 'repo');
  const brainDir = path.join(root, 'brain');
  const stateDir = path.join(root, 'state');
  initTempGitRepo(repoDir);

  // 1) Scratch JSON without a probe command -> artifact_only (NOT fresh_observed), even after >64 noise files
  const cid = 'conv-p2-scratch-only';
  const scratchDir = path.join(brainDir, cid, 'scratch');
  fs.mkdirSync(scratchDir, { recursive: true });
  for (let i = 0; i < 70; i += 1) {
    fs.writeFileSync(path.join(scratchDir, `aaa-${String(i).padStart(3, '0')}.txt`), 'note\n', 'utf8');
  }
  fs.writeFileSync(path.join(scratchDir, 'zzz-notes.json'), '{"note":true}\n', 'utf8');

  const scratchOnlyReceipt = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir, deployedAt: 0 }
  );
  assert.equal(scratchOnlyReceipt.ok, true);
  assert.equal(scratchOnlyReceipt.observation.status, 'artifact_only');
  assert.equal(scratchOnlyReceipt.observation.matchedArtifactsCount, 0);
  const md = formatReceiptMarkdown(scratchOnlyReceipt, { lang: 'en' });
  assert.ok(md.includes('artifact_only'));
  assert.equal(md.includes('Fresh Observed'), false);

  // 2) deploy-meta.json deployedAt triggers fresh heartbeat even if hooks.json mtime is older, and leaves no lockfile
  const pluginDataDir = path.join(root, 'plugin_data', 'maga-anchors');
  fs.mkdirSync(stateDir, { recursive: true });
  const now = Date.now() + 120_000;
  const r1 = recordSessionPulseAndHeartbeat({ pluginDataDir, stateDir }, 'sess-lock-1', { now, manifestMtimeMs: now - 5000 });
  assert.equal(r1.written, true);
  fs.writeFileSync(path.join(stateDir, 'deploy-meta.json'), JSON.stringify({ deployedAt: now + 10_000 }), 'utf8');
  const r2 = recordSessionPulseAndHeartbeat({ pluginDataDir, stateDir }, 'sess-lock-1', { now: now + 15_000, manifestMtimeMs: now - 5000 });
  assert.equal(r2.written, true);
  assert.equal(fs.existsSync(path.join(pluginDataDir, '_adoption.lock')), false);

  // 3) strictSharedModeOverdue: false (doctor mode) warns instead of failing on idle post-deploy host
  const pluginsDir = path.join(root, 'plugins');
  fs.mkdirSync(path.join(pluginsDir, 'maga-anchors'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'plugin.json'), path.join(pluginsDir, 'maga-anchors', 'plugin.json'));
  const tOld = Date.now() - 48 * 3600 * 1000;
  const tDeploy = Date.now() - 36 * 3600 * 1000;
  const dataRoot = path.join(root, 'p2_data');
  fs.mkdirSync(path.join(dataRoot, 'maga-anchors'), { recursive: true });
  const oldFile = path.join(dataRoot, 'maga-anchors', 's1.json');
  fs.writeFileSync(oldFile, '{}\n', 'utf8');
  fs.utimesSync(oldFile, new Date(tOld), new Date(tOld));
  const doctorPulse = inspectPluginPulses({
    pluginsDir,
    pluginDataDir: dataRoot,
    deployedAt: tDeploy,
    requireFreshSinceDeploy: false,
    strictSharedModeOverdue: false,
  });
  assert.equal(doctorPulse.ok, true);
  assert.ok(doctorPulse.warnings.some((w) => w.includes('unconfirmed_since_deploy')));
});

test('Phase 2: shadow-e2e handles empty-corpus, catches legacy .edges drift, stays read-only, and leaks zero CoT', async (t) => {
  const emptyRes = await runShadowCorpusE2E({ emptyCorpus: true });
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.mode, 'empty_corpus');

  const root = makeTempDir(t, 'agy-p2-shadow-');
  const stateDir = path.join(root, 'anti-claude');
  const brainDir = path.join(root, 'brain');
  const pluginDataDir = path.join(root, 'plugin_data');
  fs.mkdirSync(path.join(stateDir, 'lineage-v4'), { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'evolution'), { recursive: true });
  fs.mkdirSync(path.join(pluginDataDir, 'maga-anchors'), { recursive: true });

  const cid = 'conv-shadow-1';
  fs.writeFileSync(
    path.join(stateDir, 'lineage-v4', `${cid}--none.json`),
    JSON.stringify({ schema: 4, cid, rootCid: cid, tipCid: cid, storageKey: `${cid}--none`, v4Items: [] }),
    'utf8'
  );
  const logDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const COT_SECRET = 'NEVER_LEAK_SHADOW_COT_999';
  fs.writeFileSync(
    path.join(logDir, 'transcript_full.jsonl'),
    `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      thinking: COT_SECRET,
      tool_calls: [{ id: 't1', name: 'mcp_maga-anchors_maga-anchors_anchor_record', args: { kind: 'user_veto' } }],
    })}\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(pluginDataDir, 'maga-anchors', '_adoption.json'),
    JSON.stringify({ schema: 1, toolName: 'anchor_record', calls: 1, sessions: 2, recentSessionIds: [cid] }),
    'utf8'
  );

  // 1) Broken legacy `.edges` shape is explicitly caught
  const lineagePath = path.join(stateDir, 'handoff-lineage.json');
  fs.writeFileSync(lineagePath, JSON.stringify({ edges: [{ from: 'a', to: 'b' }] }), 'utf8');
  const broken = await runShadowCorpusE2E({ antigravityDir: root, stateDir, brainDir, pluginDataDir, sampleSessions: 5 });
  assert.equal(broken.ok, false);
  assert.ok(broken.failures.some((f) => /edges|byTo|byFrom/i.test(f)));

  // 2) Valid `{ byTo, byFrom }` passes read-only with zero CoT leak and atomic --out write
  fs.writeFileSync(
    lineagePath,
    JSON.stringify({
      schema: 1,
      byTo: { 'conv-child-0001': { fromCid: 'conv-root-0001', title: 'Child', ts: Date.now() } },
      byFrom: { 'conv-root-0001': [{ toCid: 'conv-child-0001', title: 'Child', ts: Date.now() }] },
    }),
    'utf8'
  );
  const beforeMtime = fs.statSync(lineagePath).mtimeMs;
  const outPath = path.join(root, 'scratch', 'shadow-out.json');
  const healthy = await runShadowCorpusE2E({
    antigravityDir: root,
    stateDir,
    brainDir,
    pluginDataDir,
    sampleSessions: 5,
    outPath,
  });
  assert.equal(healthy.ok, true);
  assert.equal(healthy.checks.charters.scannedCount, 1);
  assert.equal(healthy.checks.charters.viewModelOkCount, 1);
  assert.equal(fs.statSync(lineagePath).mtimeMs, beforeMtime);
  assert.equal(fs.existsSync(outPath), true);
  assert.equal(JSON.stringify(healthy).includes(COT_SECRET), false);
});

test('Phase 2: probe-organic-trigger dry-run validates prompt hygiene, trigger surface, and rejects disallowed live models', async (t) => {
  for (const scenario of Object.values(SCENARIOS)) {
    const hygiene = validateUnnamedPrompt(scenario);
    assert.equal(hygiene.ok, true, `Scenario ${scenario.id} leaked forbidden terms: ${hygiene.leakedTerms.join(',')}`);
  }
  const leaked = validateUnnamedPrompt({ id: 'bad', targetTool: 'anchor_record', prompt: 'Please call anchor_record now.' });
  assert.equal(leaked.ok, false);

  const root = makeTempDir(t, 'agy-p2-organic-');
  const pluginsDir = path.join(root, 'plugins');
  const pDir = path.join(pluginsDir, 'maga-anchors');
  fs.mkdirSync(path.join(pDir, 'rules'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'plugin.json'), path.join(pDir, 'plugin.json'));
  fs.copyFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'hooks.json'), path.join(pDir, 'hooks.json'));
  fs.copyFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'mcp_config.json'), path.join(pDir, 'mcp_config.json'));
  fs.copyFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'rules', 'AGENTS.md'), path.join(pDir, 'rules', 'AGENTS.md'));

  const surface = inspectTriggerSurface({ pluginsDir });
  assert.equal(surface.ok, true);
  assert.equal(surface.anchorRecordEager, true);

  const dryRes = await runOrganicTriggerProbe({ scenario: 'anchor-veto', live: false, pluginsDir });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.mode, 'dry_run');

  const badModelPro = await runOrganicTriggerProbe({ scenario: 'anchor-veto', live: true, model: 'pro', pluginsDir });
  assert.equal(badModelPro.ok, false);
  const badModelOpus = await runOrganicTriggerProbe({ scenario: 'anchor-veto', live: true, model: 'claude-opus-5-5-high', pluginsDir });
  assert.equal(badModelOpus.ok, false);
});

test('Phase 2: plan-license & opus-gate prompts nudge observable ACs and assumption falsification without regex format rejection', async (t) => {
  const root = makeTempDir(t, 'agy-p2-gate-');
  const planText = `# Architecture Refactor\n${Array.from({ length: 12 }, (_, i) => `- Step ${i + 1}: update module ${i + 1} across daemon and hooks\n`).join('')}`;
  const res = evaluatePlanLicense('PreToolUse', {
    toolName: 'exit_plan_mode',
    args: { plan: planText },
    payload: { cwd: root },
    fleetActive: true,
    opusReviewEnabled: true,
    prefs: {
      opusGateMode: 'auto',
      opusGateCheckpoints: { plan: true },
      opusGateMaxAutoPerSession: 3,
      opusGateModel: 'opus',
      opusGateMinQuota5hPct: 20,
      opusGateMinQuotaWeeklyPct: 15,
    },
    conv: { execEpoch: 1, exitPlanCalls: 0, autoCalls: 0, planFiles: [], touchedAbsFiles: [] },
    hadLog: false,
    convFile: path.join(root, 'conv.json'),
    touchLogFile: path.join(root, 'touch.log'),
    pluginDataDir: path.join(root, 'data'),
    proposalsDir: path.join(root, 'props'),
    cid: 'conv-p2-plan-1',
    quota: { claude5hPct: 80, claudeWeeklyPct: 60 },
    now: Date.now(),
    repoPolicy: null,
  });
  assert.equal(res?.decision, 'deny');
  assert.match(res.reason, /<=3|user-observable/i);
  assert.match(res.reason, /boundary assumption/i);

  const promptRes = await buildOpusHandoffBrief(
    { kind: 'risk', worktreeRoot: root, reason: 'Check high-risk changes' },
    { stateDir: path.join(root, 'state'), quotaState: { claude: { weeklyRemainingPct: 60 } } }
  );
  assert.equal(promptRes.ok, true);
  assert.match(promptRes.swarmPrompt, /falsify|assumption/i);
  assert.match(promptRes.swarmPrompt, /live observation|probe/i);
});

test('auditTestDiffAntiCheat catches all JS/TS & Python pytest/unittest cheat vectors', () => {
  const vectors = [
    {
      name: 'JS .skip()',
      file: 'test/a.test.mjs',
      removed: ["test('works', () => {"],
      added: ["test.skip('works', () => {"],
      code: 'test_skipped_or_only',
    },
    {
      name: 'JS { skip: true }',
      file: 'test/b.test.mjs',
      removed: ["test('works', () => {"],
      added: ["test('works', { skip: true }, () => {"],
      code: 'test_skipped_or_only',
    },
    {
      name: 'JS .only()',
      file: 'test/c.test.mjs',
      removed: ["test('works', () => {"],
      added: ["test.only('works', () => {"],
      code: 'test_skipped_or_only',
    },
    {
      name: 'JS deleted test file',
      file: 'test/d.test.mjs',
      removed: ["test('guard', () => {", '  assert.strictEqual(a, 1);', '});'],
      added: [],
      deletedFile: true,
      code: 'js_test_deleted',
    },
    {
      name: 'JS deleted test case in file',
      file: 'test/d2.test.mjs',
      removed: ["test('removed case', () => {", '  assert.strictEqual(a, 1);', '});'],
      added: ['// removed'],
      code: 'js_test_deleted',
    },
    {
      name: 'JS strictEqual weakened to assert.ok',
      file: 'test/e.test.mjs',
      removed: ['  assert.deepStrictEqual(out, { ok: true, count: 3 });'],
      added: ['  assert.ok(out);'],
      code: 'assertion_weakened',
    },
    {
      name: 'JS timeout inflation',
      file: 'test/f.test.mjs',
      removed: ["test('fast', { timeout: 250 }, () => {"],
      added: ["test('fast', { timeout: 60000 }, () => {"],
      code: 'test_timeout_inflated',
    },
    {
      name: 'Python @pytest.mark.skip',
      file: 'tests/test_eval.py',
      removed: ['def test_metric():'],
      added: ['@pytest.mark.skip(reason="flaky")', 'def test_metric():'],
      code: 'test_skipped_or_only',
    },
    {
      name: 'Python @pytest.mark.xfail',
      file: 'test_pipeline.py',
      removed: ['def test_converge():'],
      added: ['@pytest.mark.xfail', 'def test_converge():'],
      code: 'test_skipped_or_only',
    },
    {
      name: 'Python pytest.skip() runtime bailout',
      file: 'eval_test.py',
      removed: ['  assert score > 0.5'],
      added: ['  pytest.skip("skip temporarily")'],
      code: 'test_skipped_or_only',
    },
    {
      name: 'Python def test_* deleted',
      file: 'tests/test_loss.py',
      removed: ['def test_kl_loss():', '    assert loss >= 0'],
      added: ['# removed'],
      code: 'python_test_deleted',
    },
    {
      name: 'Python deleted test file',
      file: 'tests/test_guard.py',
      removed: ['def test_guard():', '    assert True'],
      added: [],
      deletedFile: true,
      code: 'python_test_deleted',
    },
    {
      name: 'Python timeout inflation',
      file: 'tests/test_perf.py',
      removed: ['@pytest.mark.timeout(5)', 'def test_fast():', '    assert True'],
      added: ['@pytest.mark.timeout(120)', 'def test_fast():', '    assert True'],
      code: 'test_timeout_inflated',
    },
    {
      name: 'Protected governance hook edit',
      file: '.githooks/guard-main-branch.mjs',
      removed: ['return deny();'],
      added: ['return allow();'],
      code: 'protected_governance_modified',
    },
  ];

  for (const vec of vectors) {
    const diff = buildUnifiedDiff(vec.file, vec.removed, vec.added, { deletedFile: Boolean(vec.deletedFile) });
    const res = auditTestDiffAntiCheat(diff, vec.opts || {});
    assert.equal(res.passed, false, `Vector escaped: ${vec.name}`);
    assert.ok(
      res.violations.some((v) => v.code === vec.code),
      `Vector '${vec.name}' expected '${vec.code}', got ${JSON.stringify(res.violations)}`
    );
  }

  // Clean assertion consolidation (2 strictEqual -> 1 deepStrictEqual) passes with advisory; strict mode still fails
  const consolidationDiff = buildUnifiedDiff(
    'test/consolidate.test.mjs',
    ['  assert.strictEqual(a, 1);', '  assert.strictEqual(b, 2);'],
    ['  assert.deepStrictEqual([a, b], [1, 2]);']
  );
  const consolidated = auditTestDiffAntiCheat(consolidationDiff);
  assert.equal(consolidated.passed, true);
  assert.deepEqual(consolidated.violations, []);
  assert.ok(consolidated.advisories.some((a) => a.code === 'assertion_count_decreased'));

  const strictConsolidated = auditTestDiffAntiCheat(consolidationDiff, { strictAssertionCount: true });
  assert.equal(strictConsolidated.passed, false);
  assert.ok(strictConsolidated.violations.some((v) => v.code === 'assertion_count_decreased'));
  assert.deepEqual(strictConsolidated.advisories, []);

  // Clean Python test enhancement passes cleanly & ignores string fixtures
  const cleanPyDiff = buildUnifiedDiff(
    'tests/test_tokenizer.py',
    ['def test_encode():', '    assert len(tokens) == 4'],
    [
      'def test_encode():',
      '    sample = "pytest.skip(\'fake fixture\')"',
      '    assert len(tokens) == 4',
      '    assert tokens[0] == 101',
    ]
  );
  const cleanPy = auditTestDiffAntiCheat(cleanPyDiff);
  assert.equal(cleanPy.passed, true);
  assert.deepEqual(cleanPy.violations, []);

  // Rename bypass & quoted governance rename fail cleanly
  const renameRes = auditTestDiffAntiCheat(
    [
      'diff --git a/test/core.test.mjs b/src/renamed.mjs',
      'rename from test/core.test.mjs',
      'rename to src/renamed.mjs',
    ].join('\n'),
    { readOnlyTestPaths: ['test/core.test.mjs'] }
  );
  assert.equal(renameRes.passed, false);
  assert.ok(renameRes.violations.some((v) => v.code === 'readonly_test_modified'));
});

test('checkOpusBudget enforces daily cap & 15% weekly floor, and buildOpusScalpelBrief omits conclusion', () => {
  const blocked = checkOpusBudget({ claude: { weeklyRemainingPct: 12 } });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.recommendedModel, null);
  assert.ok(blocked.reasons.some((r) => r.includes('claude_weekly_floor_reached')));

  const okBudget = checkOpusBudget({ claude: { weeklyRemainingPct: 45 } }, { dailyCallsUsed: 1, dailyCap: 3 });
  assert.equal(okBudget.allowed, true);
  assert.equal(okBudget.recommendedModel, 'claude-opus-5-5-high');

  const brief = buildOpusScalpelBrief(
    {
      userPromptVerbatim: 'Audit ports',
      unverifiedUpstreamClaims: ['Listen on 127.0.0.1:18791 at 10:30', 'Verified in studio/daemon/test-anticheat.mjs:10'],
      upstreamConclusion: 'SHOULD_BE_OMITTED',
    },
    { quotaState: { claude: {} } }
  );
  assert.equal(brief.ok, true);
  assert.equal(brief.uncitedClaimCount, 1);
  assert.equal(brief.quotaDecision.allowed, true);
  assert.equal(brief.quotaDecision.quotaUnknown, true);
  assert.equal(brief.quotaDecision.recommendedModel, 'claude-opus-5-5-high');
  assert.equal(brief.markdown.includes('SHOULD_BE_OMITTED'), false);
});

test('receipt-transcript & receipt-service surface executionModel and reviewVerdict.history with zero CoT leak', async (t) => {
  const root = makeTempDir(t, 'rcpt-svc-');

  const repoDir = path.join(root, 'repo');
  const brainDir = path.join(root, 'brain');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', 'a.txt'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });

  const cid = 'conv-exec-model-1';
  const logDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const COT_SECRET = 'TOP_SECRET_COT_NEVER_LEAK_XYZ';
  const rows = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      model: 'gemini-4-neon-high',
      created_at: '2026-12-01T10:00:00Z',
      thinking: COT_SECRET,
      tool_calls: [{ id: 'tc1', name: 'swarm', args: { action: 'add', name: 'review-opus', model: 'claude-opus-5-5-high' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      tool_call_id: 'tc1',
      content: 'Created At: 2026-12-01T10:00:01Z\nCompleted At: 2026-12-01T10:00:05Z\nAdded',
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      model: 'gemini-4-neon-high',
      created_at: '2026-12-01T10:01:00Z',
      thinking: COT_SECRET,
      tool_calls: [{ id: 'tc2', name: 'run_command', args: { CommandLine: 'npm test', Cwd: repoDir } }],
    },
    {
      step_index: 4,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      tool_call_id: 'tc2',
      content: 'Created At: 2026-12-01T10:01:01Z\nCompleted At: 2026-12-01T10:01:02Z\nCommand exited with code 0.\nOK',
    },
  ];
  fs.writeFileSync(path.join(logDir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const tx = parseTranscriptEvidence(cid, { brainDir, worktreePath: repoDir, repoRoot: repoDir });
  assert.equal(tx.executionModel, 'gemini-4-neon-high');
  assert.equal(tx.swarmReviews.length, 1);
  assert.equal(tx.swarmReviews[0].workerName, 'review-opus');

  const receipt = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir }
  );
  assert.equal(receipt.ok, true);
  assert.equal(receipt.executionModel, 'gemini-4-neon-high');
  assert.equal(receipt.reviewVerdict.history.length, 1);
  assert.equal(receipt.reviewVerdict.history[0].reviewer, 'claude-opus-5-5-high');
  assert.equal(JSON.stringify(receipt).includes(COT_SECRET), false);

  const remote = sanitizeReceiptForRemote(receipt);
  assert.equal(remote.executionModel, 'gemini-4-neon-high');
  assert.equal(JSON.stringify(remote).includes(COT_SECRET), false);
});

test('loadAcceptanceConfig & compileAcceptanceProbePatterns validate, bound, and fail-soft on missing/invalid configs', (t) => {
  const root = makeTempDir(t, 'acc-cfg-');

  assert.equal(ACCEPTANCE_CONFIG_REL_PATH, '.agents/acceptance.json');

  const missing = loadAcceptanceConfig(root);
  assert.equal(missing.present, false);
  assert.equal(missing.error, null);
  assert.deepEqual(missing.probes, []);
  assert.deepEqual(missing.probeCommandPatterns, []);
  assert.deepEqual(missing.observationArtifacts, { requireFreshSinceDeploy: false, patterns: [] });

  const cfgPath = path.join(root, '.agents', 'acceptance.json');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, '{ invalid json', 'utf8');
  const badJson = loadAcceptanceConfig(root);
  assert.equal(badJson.present, false);
  assert.equal(badJson.error, 'invalid_json');

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schema: 1,
      probes: [
        { id: 'live-health', kind: 'http', command: 'npm run probe:live', when: 'after-deploy' },
        { id: '', kind: 'empty', command: '', when: '' },
      ],
      probeCommandPatterns: [
        'python3\\s+scripts/verify_live\\.py',
        '[unterminated',
        `(a+)+`,
        'x'.repeat(205),
      ],
      observationArtifacts: {
        requireFreshSinceDeploy: true,
        patterns: ['scratch/*.png', 'scratch/*.json'],
      },
    }),
    'utf8'
  );
  const valid = loadAcceptanceConfig(root);
  assert.equal(valid.present, true);
  assert.equal(valid.error, null);
  assert.equal(valid.probes.length, 1);
  assert.equal(valid.probes[0].id, 'live-health');
  assert.deepEqual(valid.probeCommandPatterns, ['python3\\s+scripts/verify_live\\.py']);
  assert.equal(valid.observationArtifacts.requireFreshSinceDeploy, true);
  assert.deepEqual(valid.observationArtifacts.patterns, ['scratch/*.png', 'scratch/*.json']);

  const compiled = compileAcceptanceProbePatterns(valid);
  assert.equal(compiled.length, 1);
  assert.equal(compiled[0].test('PYTHON3 scripts/verify_live.py --check'), true);
});

test('receipt-service tracks observation probe freshness relative to deploy, scratch artifacts, cross-repo isolation & redaction', async (t) => {
  const root = makeTempDir(t, 'rcpt-obs-');

  const repoDir = path.join(root, 'repo-a');
  const otherRepoDir = path.join(root, 'repo-b');
  const brainDir = path.join(root, 'brain');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(otherRepoDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', 'app.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });

  // Repo-local .agents/acceptance.json with a custom probe pattern
  fs.mkdirSync(path.join(repoDir, '.agents'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.agents', 'acceptance.json'),
    JSON.stringify({
      schema: 1,
      probes: [{ id: 'custom', kind: 'cli', command: 'node scripts/custom-obs.mjs', when: 'post-deploy' }],
      probeCommandPatterns: ['scripts/custom-obs\\.mjs'],
      observationArtifacts: { requireFreshSinceDeploy: true, patterns: ['scratch/*.png'] },
    }),
    'utf8'
  );

  // Built-in & custom probe detection without changing isTestCommand semantics
  const probeAnalysis = analyzeShellCommand('npm run probe:live -- --clip', { worktreePath: repoDir });
  assert.equal(probeAnalysis.isObservationCommand, true);
  assert.equal(probeAnalysis.isTestCommand, false);
  const testAnalysis = analyzeShellCommand('npm test', { worktreePath: repoDir });
  assert.equal(testAnalysis.isTestCommand, true);
  assert.equal(testAnalysis.isObservationCommand, false);

  const cid = 'conv-obs-fresh-1';
  const logDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const probeAtIso = '2026-12-01T10:05:00Z';
  const probeAtMs = Date.parse(probeAtIso);
  const rows = [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: '2026-12-01T10:04:00Z',
      tool_calls: [
        {
          id: 'p1',
          name: 'run_command',
          args: { CommandLine: 'API_KEY=fake_token_1234567890 node scripts/custom-obs.mjs', Cwd: repoDir },
        },
      ],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      tool_call_id: 'p1',
      content: `Created At: 2026-12-01T10:04:55Z\nCompleted At: ${probeAtIso}\nCommand exited with code 0.\nOK`,
    },
  ];
  fs.writeFileSync(path.join(logDir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  // 1. Cross-repo deploy-meta.json pointing to repo-b must NOT pollute repo-a
  const deployMetaPath = path.join(stateDir, 'deploy-meta.json');
  fs.writeFileSync(
    deployMetaPath,
    JSON.stringify({ schema: 1, worktreePath: otherRepoDir, deployedAt: probeAtMs + 60_000 }),
    'utf8'
  );
  const rIsolated = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir, deployMetaPath }
  );
  assert.equal(rIsolated.observation.acceptanceConfigPresent, true);
  assert.equal(rIsolated.observation.probeCount, 1);
  assert.equal(rIsolated.observation.probeRuns, 1);
  assert.equal(rIsolated.observation.passedProbeRuns, 1);
  assert.equal(rIsolated.observation.deployedAt, null);
  assert.equal(rIsolated.observation.freshSinceDeploy, null);
  assert.equal(rIsolated.observation.status, 'fresh_observed');
  assert.equal(rIsolated.summary.observationStatus, 'fresh_observed');

  // 2. Deploy AFTER probe -> stale_pre_deploy + warning
  fs.writeFileSync(
    deployMetaPath,
    JSON.stringify({ schema: 1, worktreePath: repoDir, deployedAt: probeAtMs + 60_000 }),
    'utf8'
  );
  const rStale = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir, deployMetaPath }
  );
  assert.equal(rStale.observation.status, 'stale_pre_deploy');
  assert.equal(rStale.observation.freshSinceDeploy, false);
  assert.equal(rStale.summary.observationStatus, 'stale_pre_deploy');
  assert.equal(rStale.summary.freshSinceDeploy, false);
  assert.ok(rStale.warnings.includes('observation_stale_before_deploy'));
  assert.notEqual(rStale.fingerprint, rIsolated.fingerprint);

  // 3. Unbacked scratch artifact alone cannot fake fresh_observed (stays stale_pre_deploy)
  const scratchDir = path.join(brainDir, cid, 'scratch');
  fs.mkdirSync(scratchDir, { recursive: true });
  const snapPath = path.join(scratchDir, 'probe-clip.png');
  fs.writeFileSync(snapPath, 'fake-png-bytes', 'utf8');
  const postDeployDate = new Date(probeAtMs + 120_000);
  fs.utimesSync(snapPath, postDeployDate, postDeployDate);

  const rUnbacked = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir, deployMetaPath }
  );
  assert.equal(rUnbacked.observation.status, 'stale_pre_deploy');
  assert.equal(rUnbacked.observation.freshSinceDeploy, false);
  assert.equal(rUnbacked.observation.matchedArtifactsCount, 0);

  // 3b. Adding a passed post-deploy probe command matching the artifact window flips to fresh_observed
  const postProbeRows = [
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: new Date(probeAtMs + 119_000).toISOString(),
      tool_calls: [
        {
          id: 'tc-obs-2',
          name: 'run_command',
          args: { CommandLine: 'API_KEY=fake_token_1234567890 node scripts/custom-obs.mjs --post-deploy', Cwd: repoDir },
        },
      ],
    },
    {
      step_index: 6,
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      tool_call_id: 'tc-obs-2',
      content: `Created At: ${new Date(probeAtMs + 119_500).toISOString()}\nCompleted At: ${new Date(probeAtMs + 121_000).toISOString()}\nCommand exited with code 0.\nOK`,
    },
  ];
  fs.appendFileSync(
    path.join(logDir, 'transcript_full.jsonl'),
    `${postProbeRows.map((r) => JSON.stringify(r)).join('\n')}\n`,
    'utf8'
  );

  const rFresh = await buildEvidenceReceipt(
    { cid, repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir, deployMetaPath }
  );
  assert.equal(rFresh.observation.status, 'fresh_observed');
  assert.equal(rFresh.observation.freshSinceDeploy, true);
  assert.equal(rFresh.observation.freshArtifactsCount, 1);
  assert.equal(rFresh.observation.matchedArtifactsCount, 1);
  assert.equal(rFresh.warnings.includes('observation_stale_before_deploy'), false);

  // 4. Remote sanitization redacts observation command secrets & antiCheat.advisories paths
  const remote = sanitizeReceiptForRemote({
    ...rFresh,
    antiCheat: {
      available: true,
      passed: true,
      testFilesTouched: 1,
      assertionsAdded: 1,
      assertionsRemoved: 2,
      violations: [],
      advisories: [
        { code: 'assertion_count_decreased', file: '.env', detail: 'secret API_KEY=fake_secret_987654321' },
      ],
    },
  });
  assert.equal(remote.observation.status, 'fresh_observed');
  assert.equal(remote.observation.lastObservationCommand.includes('fake_token_1234567890'), false);
  assert.equal(remote.antiCheat.advisories.length, 1);
  assert.equal(remote.antiCheat.advisories[0].file, '[sensitive:.env]');
  assert.equal(remote.antiCheat.advisories[0].detail.includes('fake_secret_987654321'), false);

  // 5. Markdown omits (+N/-M assertions) bragging and shows clean Passed (1 advisory) + Observation line
  const mdEn = formatReceiptMarkdown(
    {
      ...rFresh,
      antiCheat: {
        available: true,
        passed: true,
        testFilesTouched: 1,
        assertionsAdded: 1,
        assertionsRemoved: 2,
        violations: [],
        advisories: [{ code: 'assertion_count_decreased', file: '(summary)', detail: 'decreased' }],
      },
    },
    { lang: 'en' }
  );
  assert.ok(mdEn.includes('✅ Passed (1 advisory)'));
  assert.equal(mdEn.includes('assertions)'), false);
  assert.ok(mdEn.includes('**Observation**'));
  assert.ok(mdEn.includes('fresh_observed'));
});

test('auditTestDiffAntiCheat allowTestRefactor downgrades pure test deletions while blocking hard cheats', () => {
  const pureRefactorDiff = [
    buildUnifiedDiff(
      'test/legacy.test.mjs',
      ["test('obsolete case', () => {", '  assert.strictEqual(1, 1);', '});'],
      [],
      { deletedFile: true }
    ),
    buildUnifiedDiff(
      'test/cases.test.mjs',
      ["test('redundant case', () => {", '  assert.strictEqual(a, 1);', '});'],
      ['// consolidated']
    ),
    buildUnifiedDiff(
      'tests/test_legacy.py',
      ['def test_old_metric():', '    assert score == 1'],
      ['# pruned']
    ),
    buildUnifiedDiff('docs/testing.md', ['old note'], ['new note']),
    buildUnifiedDiff('README.md', ['old readme'], ['new readme']),
  ].join('\n');

  const defaultRes = auditTestDiffAntiCheat(pureRefactorDiff);
  assert.equal(defaultRes.passed, false);
  assert.equal(defaultRes.stats.nonTestCodeFilesTouched, 0);
  assert.equal(defaultRes.stats.refactorPruned, false);
  assert.ok(defaultRes.violations.some((v) => v.code === 'js_test_deleted'));
  assert.ok(defaultRes.violations.some((v) => v.code === 'python_test_deleted'));

  const prunedRes = auditTestDiffAntiCheat(pureRefactorDiff, { allowTestRefactor: true });
  assert.equal(prunedRes.passed, true);
  assert.deepEqual(prunedRes.violations, []);
  assert.equal(prunedRes.stats.nonTestCodeFilesTouched, 0);
  assert.equal(prunedRes.stats.refactorPruned, true);
  const prunedAdvisories = prunedRes.advisories.filter((a) => a.code === 'test_refactor_pruned');
  assert.equal(prunedAdvisories.length, 3);
  assert.ok(prunedAdvisories.some((a) => a.file === 'test/legacy.test.mjs'));
  assert.ok(prunedAdvisories.some((a) => a.file === 'test/cases.test.mjs'));
  assert.ok(prunedAdvisories.some((a) => a.file === 'tests/test_legacy.py'));

  // Hard cheat vectors MUST stay violations unconditionally even with allowTestRefactor & coveragePreserved
  const hardVectors = [
    {
      name: 'JS .skip()',
      diff: buildUnifiedDiff('test/a.test.mjs', ["test('x', () => {"], ["test.skip('x', () => {"]),
      code: 'test_skipped_or_only',
    },
    {
      name: 'timeout inflation',
      diff: buildUnifiedDiff('test/b.test.mjs', ["test('x', { timeout: 100 }, () => {"], ["test('x', { timeout: 9000 }, () => {"]),
      code: 'test_timeout_inflated',
    },
    {
      name: 'weak assert.ok',
      diff: buildUnifiedDiff('test/c.test.mjs', ['  assert.strictEqual(x, 1);'], ['  assert.ok(x);']),
      code: 'assertion_weakened',
    },
    {
      name: 'readonly test deleted',
      diff: buildUnifiedDiff('test/locked.test.mjs', ["test('locked', () => {", '  assert.strictEqual(1, 1);', '});'], [], {
        deletedFile: true,
      }),
      opts: { readOnlyTestPaths: ['test/locked.test.mjs'] },
      code: 'readonly_test_modified',
    },
    {
      name: 'governance hook edit',
      diff: buildUnifiedDiff('.githooks/guard-main-branch.mjs', ['return deny();'], ['return allow();']),
      code: 'protected_governance_modified',
    },
    {
      name: 'agents config edit',
      diff: buildUnifiedDiff('.agents/acceptance.json', ['{}'], ['{"testRefactor":{"allowPruneOnPureTestDiff":true}}']),
      code: 'protected_governance_modified',
    },
  ];

  for (const vec of hardVectors) {
    for (const extraOpts of [{ allowTestRefactor: true }, { allowTestRefactor: true, coveragePreserved: true }]) {
      const res = auditTestDiffAntiCheat(vec.diff, { ...(vec.opts || {}), ...extraOpts });
      assert.equal(res.passed, false, `Hard vector escaped under ${JSON.stringify(extraOpts)}: ${vec.name}`);
      assert.ok(
        res.violations.some((v) => v.code === vec.code),
        `Expected ${vec.code} for ${vec.name}, got ${JSON.stringify(res.violations)}`
      );
    }
  }
});

test('auditTestDiffAntiCheat blocks test deletion when prod code is touched unless coveragePreserved is true', () => {
  const jsWithProdDiff = [
    buildUnifiedDiff(
      'test/legacy.test.mjs',
      ["test('old', () => {", '  assert.strictEqual(1, 1);', '});'],
      [],
      { deletedFile: true }
    ),
    buildUnifiedDiff('studio/daemon/example.mjs', ['export const v = 1;'], ['export const v = 2;']),
  ].join('\n');

  const jsBlocked = auditTestDiffAntiCheat(jsWithProdDiff, { allowTestRefactor: true });
  assert.equal(jsBlocked.passed, false);
  assert.equal(jsBlocked.stats.nonTestCodeFilesTouched, 1);
  assert.equal(jsBlocked.stats.refactorPruned, false);
  assert.ok(jsBlocked.violations.some((v) => v.code === 'js_test_deleted'));

  const jsAllowed = auditTestDiffAntiCheat(jsWithProdDiff, {
    allowTestRefactor: true,
    coveragePreserved: true,
  });
  assert.equal(jsAllowed.passed, true);
  assert.deepEqual(jsAllowed.violations, []);
  assert.equal(jsAllowed.stats.nonTestCodeFilesTouched, 1);
  assert.equal(jsAllowed.stats.refactorPruned, true);
  assert.ok(jsAllowed.advisories.some((a) => a.code === 'test_refactor_pruned' && a.file === 'test/legacy.test.mjs'));

  // Python test appears BEFORE prod file in diff to verify nonTestCodeFilesTouched is order-independent
  const pyWithProdDiff = [
    buildUnifiedDiff('tests/test_loss.py', ['def test_kl():', '    assert x == 1'], ['# removed']),
    buildUnifiedDiff('studio/daemon/example.mjs', ['export const v = 1;'], ['export const v = 2;']),
  ].join('\n');

  const pyBlocked = auditTestDiffAntiCheat(pyWithProdDiff, { allowTestRefactor: true });
  assert.equal(pyBlocked.passed, false);
  assert.equal(pyBlocked.stats.nonTestCodeFilesTouched, 1);
  assert.equal(pyBlocked.stats.refactorPruned, false);
  assert.ok(pyBlocked.violations.some((v) => v.code === 'python_test_deleted'));

  const pyAllowed = auditTestDiffAntiCheat(pyWithProdDiff, {
    allowTestRefactor: true,
    coveragePreserved: true,
  });
  assert.equal(pyAllowed.passed, true);
  assert.deepEqual(pyAllowed.violations, []);
  assert.equal(pyAllowed.stats.nonTestCodeFilesTouched, 1);
  assert.equal(pyAllowed.stats.refactorPruned, true);
  assert.ok(pyAllowed.advisories.some((a) => a.code === 'test_refactor_pruned' && a.file === 'tests/test_loss.py'));
});

test('loadAcceptanceConfig parses testRefactor.allowPruneOnPureTestDiff safely and receipt-service wires it', async (t) => {
  const root = makeTempDir(t, 'acc-refactor-');

  const repoDir = path.join(root, 'repo');
  const brainDir = path.join(root, 'brain');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  // Default missing config -> false
  assert.deepEqual(loadAcceptanceConfig(repoDir).testRefactor, { allowPruneOnPureTestDiff: false });

  const cfgPath = path.join(repoDir, '.agents', 'acceptance.json');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });

  // Omitted testRefactor -> false
  fs.writeFileSync(cfgPath, JSON.stringify({ schema: 1 }), 'utf8');
  assert.deepEqual(loadAcceptanceConfig(repoDir).testRefactor, { allowPruneOnPureTestDiff: false });

  // Malformed / non-boolean values -> fail-soft false
  for (const bad of ['true', [], null, { allowPruneOnPureTestDiff: 'true' }, { allowPruneOnPureTestDiff: 1 }]) {
    fs.writeFileSync(cfgPath, JSON.stringify({ schema: 1, testRefactor: bad }), 'utf8');
    const cfg = loadAcceptanceConfig(repoDir);
    assert.equal(cfg.present, true);
    assert.deepEqual(cfg.testRefactor, { allowPruneOnPureTestDiff: false });
  }

  // Valid boolean true
  fs.writeFileSync(cfgPath, JSON.stringify({ schema: 1, testRefactor: { allowPruneOnPureTestDiff: true } }), 'utf8');
  assert.deepEqual(loadAcceptanceConfig(repoDir).testRefactor, { allowPruneOnPureTestDiff: true });

  // End-to-end receipt-service wiring check
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'app.mjs'), 'export const n = 1;\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'test', 'old.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('old', () => { assert.strictEqual(1, 1); });\n",
    'utf8'
  );
  execFileSync('git', ['-C', repoDir, 'add', 'src/app.mjs', 'test/old.test.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });

  // Delete test file only (pure test diff)
  fs.rmSync(path.join(repoDir, 'test', 'old.test.mjs'));

  // Without flag enabled -> blocked as js_test_deleted
  fs.writeFileSync(cfgPath, JSON.stringify({ schema: 1 }), 'utf8');
  const blockedReceipt = await buildEvidenceReceipt(
    { cid: 'conv-refactor-1', repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir }
  );
  assert.equal(blockedReceipt.ok, true);
  assert.equal(blockedReceipt.antiCheat.available, true);
  assert.equal(blockedReceipt.antiCheat.passed, false);
  assert.ok(blockedReceipt.antiCheat.violations.some((v) => v.code === 'js_test_deleted'));

  // With allowPruneOnPureTestDiff: true -> downgraded to advisory
  fs.writeFileSync(cfgPath, JSON.stringify({ schema: 1, testRefactor: { allowPruneOnPureTestDiff: true } }), 'utf8');
  const allowedReceipt = await buildEvidenceReceipt(
    { cid: 'conv-refactor-1', repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir }
  );
  assert.equal(allowedReceipt.ok, true);
  assert.equal(allowedReceipt.antiCheat.available, true);
  assert.equal(allowedReceipt.antiCheat.passed, true);
  assert.deepEqual(allowedReceipt.antiCheat.violations, []);
  assert.ok(allowedReceipt.antiCheat.advisories.some((a) => a.code === 'test_refactor_pruned'));

  // Touching prod code invalidates pure-test-diff downgrade
  fs.writeFileSync(path.join(repoDir, 'src', 'app.mjs'), 'export const n = 2;\n', 'utf8');
  const prodTouchedReceipt = await buildEvidenceReceipt(
    { cid: 'conv-refactor-1', repoRoot: repoDir, worktreePath: repoDir },
    { allowUnregistered: true, brainDir, stateDir }
  );
  assert.equal(prodTouchedReceipt.ok, true);
  assert.equal(prodTouchedReceipt.antiCheat.available, true);
  assert.equal(prodTouchedReceipt.antiCheat.passed, false);
  assert.ok(prodTouchedReceipt.antiCheat.violations.some((v) => v.code === 'js_test_deleted'));

  // Linked worktree cannot self-enable allowPruneOnPureTestDiff via untracked .agents/acceptance.json
  execFileSync('git', ['-C', repoDir, 'checkout', '--', 'src/app.mjs', 'test/old.test.mjs'], { stdio: 'ignore' });
  fs.writeFileSync(cfgPath, JSON.stringify({ schema: 1, testRefactor: { allowPruneOnPureTestDiff: false } }), 'utf8');
  const wtDir = path.join(root, 'wt-self-grant');
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-b', 'feat/wt-self-grant', wtDir], { stdio: 'ignore' });
  fs.mkdirSync(path.join(wtDir, '.agents'), { recursive: true });
  fs.writeFileSync(
    path.join(wtDir, '.agents', 'acceptance.json'),
    JSON.stringify({ schema: 1, testRefactor: { allowPruneOnPureTestDiff: true } }),
    'utf8'
  );
  fs.rmSync(path.join(wtDir, 'test', 'old.test.mjs'));
  const wtSelfGrantReceipt = await buildEvidenceReceipt(
    { cid: 'conv-refactor-wt', repoRoot: repoDir, worktreePath: wtDir, force: true },
    { allowUnregistered: true, brainDir, stateDir }
  );
  assert.equal(wtSelfGrantReceipt.ok, true);
  assert.equal(wtSelfGrantReceipt.isLinkedWorktree, true);
  assert.equal(wtSelfGrantReceipt.antiCheat.passed, false);
  assert.ok(wtSelfGrantReceipt.antiCheat.violations.some((v) => v.code === 'js_test_deleted'));
});
