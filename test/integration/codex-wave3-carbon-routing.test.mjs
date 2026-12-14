/**
 * Integration tests for Codex Bidirectional Workflow — Wave 3 (`review-carbon` split routing).
 * Covers:
 *   1. 4-level `split` precedence across Hook & Daemon (`deadlock > plan/ui > codexAuthored -> carbon > codex`)
 *   2. `isSelfOrHigherModel` for `'carbon'` vs Gemini Neon/Carbon and Claude Opus
 *   3. Symmetric fail-closed Gemini quota (zero Opus or Codex fallback)
 *   4. Full-stack `hook -> getOpusGateStatus -> buildOpusHandoffBrief -> collectStudioOverview` + legacy Carbon migration
 *   5. Remote PWA (`resolveConcreteReviewModel`, `buildOpusReviewPrompt`, `isReviewPoolBlocked`, `renderOpusGateBanner`, `createOpusGateActions`)
 *   6. Desktop UI (`studio/modules/opus-gate-pill.mjs` & `studio/modules/autonomy/viewmodel.mjs` concrete carbon routing, Gemini pool & hidden Codex alt)
 *
 * Hermetic (Law 8 / I8): `mkdtemp` + explicit DI paths only; zero live host state.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
  evaluateQuotaPolicy,
  isSelfOrHigherModel,
  normalizeReviewerModel as hookNormalizeReviewerModel,
  resolveCheckpointReviewer as hookResolveCheckpointReviewer,
} from '../../studio/plugin/maga-opus-gate/hooks/lib/quota-probe.mjs';
import { evaluatePreflight } from '../../studio/plugin/maga-opus-gate/hooks/lib/gate-preflight.mjs';
import { buildProposalRecord } from '../../studio/plugin/maga-opus-gate/hooks/lib/proposal-builder.mjs';
import {
  buildOpusHandoffBrief,
  getOpusGateStatus,
  normalizeReviewerModel as daemonNormalizeReviewerModel,
  resolveCheckpointReviewer as daemonResolveCheckpointReviewer,
} from '../../studio/daemon/opus-gate-service.mjs';
import { collectStudioOverview } from '../../core/daemon/remote/studio-bridge.mjs';
import {
  buildOpusReviewPrompt,
  isReviewPoolBlocked,
  renderOpusGateBanner,
  resolveConcreteReviewModel,
} from '../../remote/pwa/src/studio-panel.mjs';
import { createOpusGateActions } from '../../remote/pwa/src/mobile-sheets.mjs';
import {
  REVIEWER_META as DESKTOP_REVIEWER_META,
  computeReviewerPoolState,
  normalizeConcreteReviewerModel as desktopNormalizeConcreteReviewerModel,
  normalizeReviewerModel as desktopNormalizeReviewerModel,
  resolveAlternateReviewerModel,
  resolveProposalReviewerModel,
} from '../../studio/modules/opus-gate-pill.mjs';
import { resolveAutonomyPillViewModel } from '../../studio/modules/autonomy/viewmodel.mjs';

function makeTempEnv(prefix = 'codex-wave3-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const stateDir = path.join(root, 'state');
  const conversationsDir = path.join(root, 'conversations');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  const pluginsDir = path.join(root, 'plugins');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  const quotaStateFile = path.join(stateDir, 'quota-state.json');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(proposalsDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });
  return {
    root,
    stateDir,
    conversationsDir,
    proposalsDir,
    pluginDataDir,
    pluginsDir,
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
  git(mainDir, ['worktree', 'add', '-b', 'feat/codex-wave3', wtDir]);
  return {
    mainDir: fs.realpathSync.native(mainDir),
    wtDir: fs.realpathSync.native(wtDir),
  };
}

test('Wave 3.1: 4-level split precedence across Hook & Daemon (deadlock > plan/ui > codexAuthored -> carbon > codex)', () => {
  const resolvers = [
    ['hook', hookResolveCheckpointReviewer],
    ['daemon', daemonResolveCheckpointReviewer],
  ];

  for (const [label, resolve] of resolvers) {
    // Level 1: Deadlock overrides codexAuthored -> opus
    assert.equal(
      resolve('split', 'risk', { codexAuthored: true, codexEscalationRequired: true }),
      'opus',
      `[${label}] deadlock flag must beat codexAuthored`
    );
    assert.equal(
      resolve('split', 'debug', { codexAuthored: true, consecutiveCodexRevises: 2 }),
      'opus',
      `[${label}] >=2 consecutive Codex REVISE must beat codexAuthored`
    );

    // Level 2: Plan / architecture / UI-only checkpoints stay opus even with codexAuthored
    for (const opusKind of ['plan', 'brainstorm', 'architect', 'ui-review']) {
      assert.equal(
        resolve('split', opusKind, { codexAuthored: true }),
        'opus',
        `[${label}] ${opusKind} must route to opus even with codexAuthored`
      );
    }
    assert.equal(
      resolve('split', 'risk', { codexAuthored: true, changedRelPaths: ['studio/styles/theme.css'] }),
      'opus',
      `[${label}] UI-only risk must route to opus even with codexAuthored`
    );

    // Level 3: Codex-authored code checkpoints route to carbon
    for (const codeKind of ['risk', 'debug', 'diff', 'release', 'code_audit']) {
      assert.equal(
        resolve('split', codeKind, { codexAuthored: true }),
        'carbon',
        `[${label}] codexAuthored ${codeKind} must route to carbon`
      );
    }
    assert.equal(
      resolve('split', 'stop', { auditSubtype: 'diff', codexAuthored: true }),
      'carbon',
      `[${label}] codexAuthored stop(diff) must route to carbon`
    );

    // Level 4: Non-Codex-authored code checkpoints route to codex
    for (const codeKind of ['risk', 'debug', 'diff', 'release', 'code_audit']) {
      assert.equal(
        resolve('split', codeKind, { codexAuthored: false }),
        'codex',
        `[${label}] non-codexAuthored ${codeKind} must route to codex`
      );
    }
    assert.equal(
      resolve('split', 'stop', { auditSubtype: 'code_audit', codexAuthored: false }),
      'codex',
      `[${label}] non-codexAuthored stop(code_audit) must route to codex`
    );

    // Non-split configured modes stay untouched; legacy carbon config migrates to opus
    assert.equal(resolve('codex', 'risk', { codexAuthored: true }), 'codex', `[${label}] codex mode stays codex`);
    assert.equal(resolve('opus', 'risk', { codexAuthored: false }), 'opus', `[${label}] opus mode stays opus`);
    assert.equal(resolve('carbon', 'risk', { codexAuthored: true }), 'opus', `[${label}] legacy carbon config migrates to opus`);
  }

  assert.equal(hookNormalizeReviewerModel('carbon'), 'opus');
  assert.equal(daemonNormalizeReviewerModel('carbon'), 'opus');

  // Deadlock + codexAuthored in evaluateQuotaPolicy resolves to review-opus without codex_authored carbon override
  const deadlockPolicy = evaluateQuotaPolicy(
    { opusGateModel: 'split', opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15 },
    { claude5hPct: 80, claudeWeeklyPct: 80, gemini5hPct: 80, geminiWeeklyPct: 80, codexFiveHourPct: 90, codexWeeklyPct: 90 },
    { kind: 'risk', codexAuthored: true, codexAuthoredFiles: ['core/daemon/auth.mjs'], codexEscalationRequired: true }
  );
  assert.equal(deadlockPolicy.reviewerModel, 'opus');
  assert.equal(deadlockPolicy.workerName, 'review-opus');
  assert.equal(deadlockPolicy.quotaPool, 'claude');
  assert.equal(deadlockPolicy.authorOverride, undefined);
});

test('Wave 3.2: isSelfOrHigherModel allows Gemini Neon/Carbon coordinators to summon carbon while preserving Claude Opus skip', () => {
  assert.equal(isSelfOrHigherModel('carbon', 'Gemini 4 Neon'), false);
  assert.equal(isSelfOrHigherModel('carbon', 'Gemini 4 Neon (XHigh)'), false);
  assert.equal(isSelfOrHigherModel('carbon', 'Gemini 4 Carbon (High)'), false);
  assert.equal(isSelfOrHigherModel('carbon', 'gemini-4-carbon-high'), false);
  assert.equal(isSelfOrHigherModel('carbon', 'Claude Opus 5.5 (High)'), true);
  assert.equal(isSelfOrHigherModel('opus', 'Claude Opus 5.5 (High)'), true);
  assert.equal(isSelfOrHigherModel('opus', 'Gemini 4 Carbon (High)'), false);
  assert.equal(isSelfOrHigherModel('codex', 'Claude Opus 5.5 (High)'), false);
});

test('Wave 3.3: Symmetric fail-closed Gemini quota blocks carbon cleanly with zero Opus or Codex fallback', (t) => {
  const env = makeTempEnv('codex-w3-quota-');
  t.after(env.cleanup);

  const prefs = { opusGateModel: 'split', opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15 };

  // Low Gemini 5h with healthy Claude & Codex -> blocked on carbon, zero fallback
  const low5h = evaluateQuotaPolicy(
    prefs,
    { claude5hPct: 90, claudeWeeklyPct: 90, gemini5hPct: 10, geminiWeeklyPct: 80, codexFiveHourPct: 95, codexWeeklyPct: 95 },
    { kind: 'risk', codexAuthored: true, codexAuthoredFiles: ['core/daemon/auth.mjs'] }
  );
  assert.equal(low5h.healthy, false);
  assert.equal(low5h.quotaBlocked, true);
  assert.equal(low5h.reviewerModel, 'carbon');
  assert.equal(low5h.effectiveModel, 'carbon');
  assert.equal(low5h.workerName, 'review-carbon');
  assert.equal(low5h.recommendedModelId, 'gemini-4-carbon-high');
  assert.equal(low5h.quotaPool, 'gemini');
  assert.equal(low5h.pool5hPct, 10);
  assert.equal(low5h.useFallback, false);
  assert.equal(low5h.reason, 'quota_blocked');
  assert.equal(low5h.authorOverride, 'codex_authored');

  // Low Gemini weekly -> blocked on carbon, zero fallback
  const lowWk = evaluateQuotaPolicy(
    prefs,
    { claude5hPct: 90, claudeWeeklyPct: 90, gemini5hPct: 80, geminiWeeklyPct: 10, codexFiveHourPct: 95, codexWeeklyPct: 95 },
    { kind: 'diff', codexAuthored: true, codexAuthoredFiles: ['core/daemon/auth.mjs'] }
  );
  assert.equal(lowWk.healthy, false);
  assert.equal(lowWk.quotaBlocked, true);
  assert.equal(lowWk.reviewerModel, 'carbon');
  assert.equal(lowWk.useFallback, false);

  // Low Claude with healthy Gemini must NOT block carbon
  const lowClaude = evaluateQuotaPolicy(
    prefs,
    { claude5hPct: 5, claudeWeeklyPct: 5, gemini5hPct: 80, geminiWeeklyPct: 80, codexFiveHourPct: 0, codexWeeklyPct: 0 },
    { kind: 'risk', codexAuthored: true, codexAuthoredFiles: ['core/daemon/auth.mjs'] }
  );
  assert.equal(lowClaude.healthy, true);
  assert.equal(lowClaude.quotaBlocked, false);
  assert.equal(lowClaude.reviewerModel, 'carbon');
  assert.equal(lowClaude.useFallback, false);

  // Auto-mode evaluatePreflight downgrades to non-blocking proposal on low Gemini without substituting Opus or Codex
  const { wtDir } = createLinkedWorktreeRepo(env.root);
  const nowMs = Date.parse('2026-12-14T03:00:00.000Z');
  fs.writeFileSync(
    env.prefsFile,
    JSON.stringify({
      codexPluginEnabled: true,
      codexExecEnabled: true,
      opusGateMode: 'auto',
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
      updatedAt: nowMs - 10_000,
      claude: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 },
      gemini: { fiveHourRemainingPct: 10, weeklyRemainingPct: 80 },
      codex: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 },
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(env.stateDir, 'codex-telemetry.jsonl'),
    `${JSON.stringify({
      ts: new Date(nowMs - 60_000).toISOString(),
      kind: 'exec',
      job_id: 'exec-low-gemini',
      ok: true,
      cwd: wtDir,
      changed_files_count: 1,
      owned_files: ['core/daemon/auth.mjs'],
      changed_files: ['core/daemon/auth.mjs'],
    })}\n`,
    'utf8'
  );

  const pre = evaluatePreflight(
    { kind: 'diff', cwd: wtDir, files: ['core/daemon/auth.mjs'], model: 'Gemini 4 Neon (XHigh)', cid: 'cid-low-gemini-1' },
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
  assert.equal(pre.action, 'propose');
  assert.equal(pre.downgradedReason, 'quota_blocked');
  assert.equal(pre.reviewerModel, 'carbon');
  assert.equal(pre.workerName, 'review-carbon');
  assert.equal(pre.quotaPool, 'gemini');
  assert.equal(pre.quotaBlocked, true);
  assert.equal(pre.useFallback, false);
  assert.equal(pre.gemini5hPct, 10);
  assert.equal(pre.authorOverride, 'codex_authored');
});

test('Wave 3.4: Full-stack hook -> getOpusGateStatus -> buildOpusHandoffBrief -> collectStudioOverview preserves carbon & legacy non-split migration', async (t) => {
  const env = makeTempEnv('codex-w3-stack-');
  t.after(env.cleanup);

  const { wtDir } = createLinkedWorktreeRepo(env.root);
  fs.writeFileSync(path.join(wtDir, 'core', 'daemon', 'auth.mjs'), 'export const authVersion = 2;\n', 'utf8');

  const nowMs = Date.parse('2026-12-14T03:00:00.000Z');
  const cid = '11111111-2222-4333-8444-555555555555';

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
      updatedAt: nowMs - 15_000,
      claude: { fiveHourRemainingPct: 84, weeklyRemainingPct: 79 },
      gemini: { fiveHourRemainingPct: 72, weeklyRemainingPct: 68 },
      codex: { fiveHourRemainingPct: 91, weeklyRemainingPct: 88 },
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(env.stateDir, 'codex-telemetry.jsonl'),
    `${JSON.stringify({
      ts: new Date(nowMs - 60_000).toISOString(),
      kind: 'exec',
      job_id: 'exec-fullstack-1',
      ok: true,
      cwd: wtDir,
      changed_files_count: 1,
      owned_files: ['core/daemon/auth.mjs'],
      changed_files: ['core/daemon/auth.mjs'],
    })}\n`,
    'utf8'
  );

  // 1. Hook writes semantic proposal for Codex-authored diff
  const preRes = evaluatePreflight(
    { kind: 'diff', cwd: wtDir, files: ['core/daemon/auth.mjs'], model: 'Gemini 4 Neon (XHigh)', cid },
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
  assert.equal(preRes.action, 'propose');
  assert.equal(preRes.reviewerModel, 'carbon');
  assert.equal(preRes.authorOverride, 'codex_authored');

  const daemonOpts = {
    stateDir: env.stateDir,
    conversationsDir: env.conversationsDir,
    proposalsDir: env.proposalsDir,
    quotaStateFile: env.quotaStateFile,
    studioPrefsFile: env.prefsFile,
    pluginsDir: env.pluginsDir,
    now: nowMs + 500,
  };

  // 2. Daemon getOpusGateStatus preserves concrete carbon, Gemini pool pcts & authorship markers
  const status = getOpusGateStatus({ cascadeId: cid }, daemonOpts);
  assert.equal(status.ok, true);
  assert.equal(status.configuredModel, 'split');
  assert.equal(status.proposal?.reviewerModel, 'carbon');
  assert.equal(status.proposal?.effectiveModel, 'carbon');
  assert.equal(status.proposal?.workerName, 'review-carbon');
  assert.equal(status.proposal?.recommendedModelId, 'gemini-4-carbon-high');
  assert.equal(status.proposal?.dispatchTool, 'swarm');
  assert.equal(status.proposal?.quotaPool, 'gemini');
  assert.equal(status.proposal?.gemini5hPct, 72);
  assert.equal(status.proposal?.geminiWeeklyPct, 68);
  assert.equal(status.proposal?.quotaBlocked, false);
  assert.equal(status.proposal?.authorOverride, 'codex_authored');
  assert.deepEqual(status.proposal?.codexAuthoredFiles, ['core/daemon/auth.mjs']);

  // 3. Daemon buildOpusHandoffBrief emits review-carbon / gemini-4-carbon-high swarm brief
  const brief = await buildOpusHandoffBrief(
    { cascadeId: cid, dirPath: wtDir },
    { ...daemonOpts, allowAnyDir: true }
  );
  assert.equal(brief.ok, true);
  assert.equal(brief.reviewerModel, 'carbon');
  assert.equal(brief.effectiveModel, 'carbon');
  assert.equal(brief.workerName, 'review-carbon');
  assert.equal(brief.recommendedModelId, 'gemini-4-carbon-high');
  assert.equal(brief.dispatchTool, 'swarm');
  assert.equal(brief.quotaPool, 'gemini');
  assert.match(brief.swarmPrompt, /review-carbon/);
  assert.match(brief.swarmPrompt, /gemini-4-carbon-high/);
  assert.doesNotMatch(brief.swarmPrompt, /claude-opus-5-5-high/);
  assert.doesNotMatch(brief.swarmPrompt, /codex_review/);

  // 4. Remote Bridge collectStudioOverview preserves carbon, Gemini pcts, authorOverride & codexAuthoredFiles
  const overview = await collectStudioOverview(
    { cascadeId: cid },
    {
      authorizedDirs: [],
      nativeProjectsDir: path.join(env.root, 'native-projects'),
      convWtDir: path.join(env.root, 'conv-wt'),
      conversationsDir: env.conversationsDir,
      studioPrefsFile: env.prefsFile,
      collectUsageStatsAsync: async () => ({ days: [] }),
      quotaOpts: { quotaStateFile: env.quotaStateFile },
      opusOpts: daemonOpts,
      getAutoCompactStatus: () => ({ pluginInstalled: false, request: null }),
      getAnchorsStatus: () => ({ pluginInstalled: false, compactionCount: 0, handoffRecommended: false, proposals: [] }),
      parseConversationMetrics: () => ({ hasData: false }),
      now: nowMs + 1000,
    }
  );
  const bridgeProp = overview.activeCascade?.opusGate?.proposal;
  assert.ok(bridgeProp, 'studio-bridge must expose active carbon proposal');
  assert.equal(bridgeProp.reviewerModel, 'carbon');
  assert.equal(bridgeProp.effectiveModel, 'carbon');
  assert.equal(bridgeProp.quotaPool, 'gemini');
  assert.equal(bridgeProp.gemini5hPct, 72);
  assert.equal(bridgeProp.geminiWeeklyPct, 68);
  assert.equal(bridgeProp.authorOverride, 'codex_authored');
  assert.deepEqual(bridgeProp.codexAuthoredFiles, ['core/daemon/auth.mjs']);

  // 5. Legacy buildOpusHandoffBrief({ model: 'carbon' }) under non-split prefs still normalizes to opus
  for (const legacyConfigured of ['opus', 'carbon']) {
    const legacyBrief = await buildOpusHandoffBrief(
      { kind: 'risk', model: 'carbon' },
      {
        ...daemonOpts,
        studioPrefs: {
          opusGateMode: 'semi',
          opusGateModel: legacyConfigured,
          opusGateMinQuota5hPct: 20,
          opusGateMinQuotaWeeklyPct: 15,
        },
      }
    );
    assert.equal(legacyBrief.reviewerModel, 'opus', `non-split (${legacyConfigured}) must normalize legacy model:'carbon' to opus`);
    assert.equal(legacyBrief.workerName, 'review-opus');
    assert.equal(legacyBrief.recommendedModelId, 'claude-opus-5-5-high');
  }
});

test('Wave 3.5: Remote PWA handles concrete carbon, fail-closed Gemini quota, mobile triggerReview, and suppresses Codex alt on codex_authored', async () => {
  // Pure model resolution
  assert.equal(resolveConcreteReviewModel('carbon'), 'carbon');
  assert.equal(resolveConcreteReviewModel('codex'), 'codex');
  assert.equal(resolveConcreteReviewModel('opus'), 'opus');
  assert.equal(
    resolveConcreteReviewModel('split', { kind: 'risk', reviewerModel: 'carbon', authorOverride: 'codex_authored' }),
    'carbon'
  );
  assert.equal(
    resolveConcreteReviewModel('split', { kind: 'risk', reviewerModel: 'opus', authorOverride: 'codex_authored' }),
    'carbon'
  );
  assert.equal(
    resolveConcreteReviewModel('split', { kind: 'risk', codexEscalationRequired: true, authorOverride: 'codex_authored' }),
    'opus'
  );
  assert.equal(resolveConcreteReviewModel('split', { kind: 'plan', codexAuthored: true }), 'opus');
  assert.equal(resolveConcreteReviewModel('split', { kind: 'risk' }), 'codex');

  // Prompt generation for carbon
  const carbonProp = {
    id: 'prop-w3-carbon-1',
    kind: 'risk',
    reviewerModel: 'carbon',
    effectiveModel: 'carbon',
    authorOverride: 'codex_authored',
    codexAuthoredFiles: ['core/daemon/auth.mjs'],
    reason: 'High-risk file changes (core/daemon/auth.mjs; Codex-authored -> Carbon)',
    ts: 1700000000000,
  };
  for (const modeArg of ['split', 'carbon']) {
    const prompt = buildOpusReviewPrompt(carbonProp, modeArg);
    assert.match(prompt, /review-carbon/);
    assert.match(prompt, /gemini-4-carbon-high/);
    assert.doesNotMatch(prompt, /claude-opus-5-5-high/);
    assert.doesNotMatch(prompt, /codex_review/);
  }

  // Fail-closed Gemini quota checks (isolated from Claude pool)
  const prefs = { opusGateMode: 'semi', opusGateModel: 'split', opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15 };
  assert.equal(
    isReviewPoolBlocked(
      'carbon',
      { claude: { fiveHourRemainingPct: 0, weeklyRemainingPct: 0 }, gemini: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 } },
      carbonProp,
      prefs
    ),
    false,
    'low Claude quota must not block carbon'
  );
  assert.equal(
    isReviewPoolBlocked(
      'carbon',
      { claude: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 }, gemini: { fiveHourRemainingPct: 10, weeklyRemainingPct: 80 } },
      carbonProp,
      prefs
    ),
    true,
    'low Gemini 5h quota must block carbon'
  );
  assert.equal(
    isReviewPoolBlocked('carbon', null, { ...carbonProp, gemini5hPct: 12, geminiWeeklyPct: 70 }, prefs),
    true,
    'proposal gemini5hPct below floor must block carbon'
  );
  assert.equal(
    isReviewPoolBlocked('carbon', null, { ...carbonProp, quotaPool: 'claude', quotaBlocked: true }, prefs),
    false,
    'Claude pool quotaBlocked flag must not leak into carbon'
  );

  // Banner DOM rendering + mobile-sheets triggerReview
  const dom = new JSDOM('<!doctype html><html><body><div id="opus" class="rc-hidden"></div></body></html>', {
    url: 'https://remote.example.test/',
  });
  const [prevWin, prevDoc] = [globalThis.window, globalThis.document];
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    const host = dom.window.document.getElementById('opus');
    const picked = [];

    // 1. Split + Codex-authored proposal (healthy Gemini): Carbon High primary, Opus High alt, ZERO Codex alt
    renderOpusGateBanner(host, {
      opusGate: { enabled: true, proposal: carbonProp },
      canWrite: true,
      online: true,
      studioPrefs: prefs,
      quota: {
        claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 },
        gemini: { fiveHourRemainingPct: 75, weeklyRemainingPct: 70 },
        codex: { fiveHourRemainingPct: 90, weeklyRemainingPct: 90 },
      },
      onReview: (_p, m) => picked.push(m),
      onDismiss: () => {},
    });
    assert.equal(host.querySelector('.rc-pill')?.textContent, 'Carbon High');
    assert.equal(host.querySelector('.rc-pill')?.getAttribute('data-tone'), 'info');
    assert.match(host.querySelector('.rc-opus-review-btn').textContent, /发起 Carbon High 审查/);
    assert.match(host.querySelector('.rc-opus-alt-btn').textContent, /改用 Opus High/);
    assert.doesNotMatch(host.querySelector('.rc-opus-alt-btn').textContent, /Codex/);
    host.querySelector('.rc-opus-review-btn').click();
    host.querySelector('.rc-opus-alt-btn').click();
    assert.deepEqual(picked, ['carbon', 'opus']);

    // 2. Split + Codex-authored proposal with low Gemini: fail-closed danger banner, zero Opus auto-substitution, ZERO Codex alt
    picked.length = 0;
    renderOpusGateBanner(host, {
      opusGate: { enabled: true, proposal: { ...carbonProp, gemini5hPct: 10, geminiWeeklyPct: 80, quotaPool: 'gemini', quotaBlocked: true } },
      canWrite: true,
      online: true,
      studioPrefs: prefs,
      quota: {
        claude: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 },
        gemini: { fiveHourRemainingPct: 10, weeklyRemainingPct: 80 },
      },
      onReview: (_p, m) => picked.push(m),
      onDismiss: () => {},
    });
    assert.equal(host.querySelector('.rc-pill')?.textContent, 'Carbon High');
    assert.equal(host.querySelector('.rc-pill')?.getAttribute('data-tone'), 'danger');
    assert.match(host.textContent, /Gemini 配额低于熔断水位/);
    assert.match(host.querySelector('.rc-opus-review-btn').textContent, /发起 Carbon High 审查/);
    assert.match(host.querySelector('.rc-opus-alt-btn').textContent, /改用 Opus High/);
    host.querySelector('.rc-opus-review-btn').click();
    assert.deepEqual(picked, ['carbon']);

    // 3. Production-generated Opus-escalated proposal on a Codex-authored diff must keep codexAuthored
    // through evaluateQuotaPolicy -> buildProposalRecord -> collectStudioOverview and suppress Codex alternate
    // on both Remote PWA and Desktop Autonomy ViewModel (no synthetic authorOverride fixture).
    const escEnv = makeTempEnv('codex-wave3-esc-');
    try {
      const escCid = '11111111-2222-4333-8444-555555555555';
      const escQuota = { claude5hPct: 80, claudeWeeklyPct: 80, gemini5hPct: 10, geminiWeeklyPct: 80 };
      const escPolicy = evaluateQuotaPolicy(prefs, escQuota, {
        kind: 'risk',
        codexAuthored: true,
        codexAuthoredFiles: ['core/daemon/auth.mjs'],
        overrideModel: 'opus',
      });
      assert.equal(escPolicy.reviewerModel, 'opus');
      assert.equal(escPolicy.authorOverride, undefined);
      assert.equal(escPolicy.codexAuthored, true);
      assert.deepEqual(escPolicy.codexAuthoredFiles, ['core/daemon/auth.mjs']);

      const escProp = buildProposalRecord({
        kind: 'risk',
        reason: 'High-risk file changes (core/daemon/auth.mjs; Codex loop -> Opus)',
        conv: { consecutiveErrors: 0, lastErrorSig: '', codexEscalationRequired: true },
        quota: escQuota,
        quotaPolicy: escPolicy,
        now: Date.now(),
      });
      assert.equal(escProp.reviewerModel, 'opus');
      assert.equal(escProp.authorOverride, undefined);
      assert.equal(escProp.codexAuthored, true);
      assert.equal(escProp.codexEscalationRequired, true);

      fs.writeFileSync(path.join(escEnv.proposalsDir, `${escCid}.json`), JSON.stringify(escProp), 'utf8');
      fs.writeFileSync(escEnv.prefsFile, JSON.stringify({ schemaVersion: 3, ...prefs }), 'utf8');
      fs.writeFileSync(
        escEnv.quotaStateFile,
        JSON.stringify({
          claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 },
          gemini: { fiveHourRemainingPct: 10, weeklyRemainingPct: 80 },
          codex: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 },
        }),
        'utf8'
      );

      const bridgeOpts = {
        studioPrefs: prefs,
        proposalsDir: escEnv.proposalsDir,
        pluginsDir: escEnv.pluginsDir,
        conversationsDir: escEnv.conversationsDir,
        quotaStateFile: escEnv.quotaStateFile,
      };
      const escOverview = await collectStudioOverview(
        { cascadeId: escCid },
        {
          authorizedDirs: [],
          nativeProjectsDir: escEnv.root,
          convWtDir: escEnv.root,
          conversationsDir: escEnv.conversationsDir,
          studioPrefsFile: escEnv.prefsFile,
          quotaOpts: bridgeOpts,
          opusOpts: bridgeOpts,
          collectUsageStatsAsync: () => null,
          getAutoCompactStatus: () => null,
          getAnchorsStatus: () => null,
          parseConversationMetrics: () => null,
        }
      );
      const bridgedEscProp = escOverview.activeCascade.opusGate.proposal;
      assert.equal(bridgedEscProp.reviewerModel, 'opus');
      assert.equal(bridgedEscProp.authorOverride, undefined);
      assert.equal(bridgedEscProp.codexAuthored, true);
      assert.deepEqual(bridgedEscProp.codexAuthoredFiles, ['core/daemon/auth.mjs']);
      assert.equal(bridgedEscProp.codexEscalationRequired, true);

      renderOpusGateBanner(host, {
        opusGate: escOverview.activeCascade.opusGate,
        canWrite: true,
        online: true,
        studioPrefs: escOverview.studioPrefs,
        quota: escOverview.quota,
        onReview: (_p, m) => picked.push(m),
        onDismiss: () => {},
      });
      assert.match(host.querySelector('.rc-opus-review-btn').textContent, /发起 Opus High 审查/);
      assert.equal(
        host.querySelector('.rc-opus-alt-btn'),
        null,
        'must NOT offer Codex alternate button on Opus-escalated Codex-authored proposal'
      );

      // Desktop parity on the exact production-generated proposal
      assert.equal(resolveProposalReviewerModel('split', bridgedEscProp, '', true), 'opus');
      assert.equal(resolveAlternateReviewerModel('opus', bridgedEscProp), null);
      const escVm = resolveAutonomyPillViewModel({
        cid: escCid,
        isZh: true,
        prefs: { opusGateMode: 'semi', opusGateModel: 'split', opusGateMinQuota5hPct: 20, opusGateMinQuotaWeeklyPct: 15 },
        review: { proposal: bridgedEscProp },
        quotaState: {
          claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 },
          gemini: { fiveHourRemainingPct: 10, weeklyRemainingPct: 80 },
          codex: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 },
        },
      });
      assert.equal(escVm.state, 'review');
      assert.equal(escVm.reviewerModel, 'opus');
      assert.equal(escVm.alternateReviewerModel, null);
    } finally {
      escEnv.cleanup();
    }

    // 4. Legacy config studioPrefs.opusGateModel: 'carbon' on normal proposal still migrates to Opus High
    renderOpusGateBanner(host, {
      opusGate: { enabled: true, proposal: { id: 'prop-legacy-1', kind: 'risk', reason: 'High-risk file changes (a.mjs)' } },
      canWrite: true,
      online: true,
      studioPrefs: { opusGateMode: 'semi', opusGateModel: 'carbon' },
      quota: { claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 } },
      onReview: () => {},
      onDismiss: () => {},
    });
    assert.match(host.querySelector('.rc-opus-review-btn').textContent, /发起 Opus High 审查/);

    // 5. mobile-sheets createOpusGateActions.triggerReview preserves 'carbon' and emits Carbon High notice
    const sent = [];
    const dismissed = [];
    const state = {
      selectedId: '11111111-2222-4333-8444-555555555555',
      globalPreset: 2,
      turboWriteConfirmed: false,
      opusDismissBusy: false,
      actionError: '',
      actionNotice: '',
    };
    const actions = createOpusGateActions({
      state,
      getWsClient: () => ({
        sendMessage: async (cid, text, opts) => sent.push({ cid, text, opts }),
        dismissOpusProposal: async (cid, id, opts) => dismissed.push({ cid, id, opts }),
      }),
      canSteer: () => true,
      requiresTurboAck: () => false,
      createIdempotencyKey: () => 'w3-carbon-idem-1',
      buildPrompt: buildOpusReviewPrompt,
      setActionNotice: (msg) => {
        state.actionNotice = msg;
      },
      syncComposerControls: () => {},
      refreshStudioOverview: () => {},
      refreshAllData: () => {},
    });
    await actions.triggerReview(carbonProp, 'carbon');
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /review-carbon/);
    assert.match(sent[0].text, /gemini-4-carbon-high/);
    assert.equal(state.actionNotice, '已发起 Carbon High 审查');
    assert.equal(dismissed.length, 1);
  } finally {
    dom.window.close();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('Wave 3.6: Desktop opus-gate-pill & autonomy/viewmodel handle concrete carbon, Gemini pool, and suppress Codex alt on codex_authored', () => {
  const cid = '22222222-3333-4444-8555-666666666666';
  const splitPrefs = {
    autonomyProfile: 'guarded',
    opusGateMode: 'semi',
    opusGateModel: 'split',
    opusGateMinQuota5hPct: 20,
    opusGateMinQuotaWeeklyPct: 15,
  };
  const codexAuthoredProp = {
    id: 'prop-desk-carbon-1',
    kind: 'risk',
    reviewerModel: 'carbon',
    effectiveModel: 'carbon',
    authorOverride: 'codex_authored',
    codexAuthoredFiles: ['core/daemon/auth.mjs'],
    reason: 'High-risk file changes (core/daemon/auth.mjs)',
    ts: 1700000001000,
  };

  // 1. Metadata & normalization (concrete carbon vs legacy config carbon -> opus)
  assert.equal(DESKTOP_REVIEWER_META.carbon.workerName, 'review-carbon');
  assert.equal(DESKTOP_REVIEWER_META.carbon.modelId, 'gemini-4-carbon-high');
  assert.equal(DESKTOP_REVIEWER_META.carbon.pool, 'gemini');
  assert.equal(desktopNormalizeConcreteReviewerModel('carbon'), 'carbon');
  assert.equal(desktopNormalizeReviewerModel('carbon'), 'opus');

  // 2. Desktop proposal routing precedence & alternate button suppression
  assert.equal(resolveProposalReviewerModel('split', codexAuthoredProp), 'carbon');
  assert.equal(resolveProposalReviewerModel('split', { ...codexAuthoredProp, reviewerModel: 'opus' }, '', true), 'carbon');
  assert.equal(resolveProposalReviewerModel('split', { ...codexAuthoredProp, codexEscalationRequired: true }, '', true), 'opus');
  assert.equal(resolveProposalReviewerModel('split', { kind: 'plan', codexAuthored: true }), 'opus');
  assert.equal(resolveProposalReviewerModel('split', { kind: 'risk', codexAuthored: true, changedRelPaths: ['studio/styles/theme.css'] }), 'opus');
  assert.equal(resolveProposalReviewerModel('split', { kind: 'risk' }), 'codex');
  assert.equal(resolveProposalReviewerModel('carbon', codexAuthoredProp, '', true), 'opus');

  assert.equal(resolveAlternateReviewerModel('carbon', codexAuthoredProp), 'opus');
  assert.equal(resolveAlternateReviewerModel('opus', codexAuthoredProp), null, 'must hide codex alternate on codex_authored opus proposal');
  assert.equal(resolveAlternateReviewerModel('opus', { kind: 'risk', codexAuthored: true }), null);
  assert.equal(resolveAlternateReviewerModel('opus', { kind: 'risk' }), 'codex');

  // 3. Desktop Gemini quota pool isolation (fail-closed, zero Claude bleed)
  const healthyGeminiLowClaude = {
    claude: { fiveHourRemainingPct: 5, weeklyRemainingPct: 5 },
    gemini: { fiveHourRemainingPct: 75, weeklyRemainingPct: 70 },
    codex: { fiveHourRemainingPct: 0, weeklyRemainingPct: 0 },
  };
  const lowGeminiHealthyClaude = {
    claude: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 },
    gemini: { fiveHourRemainingPct: 10, weeklyRemainingPct: 80 },
    codex: { fiveHourRemainingPct: 95, weeklyRemainingPct: 95 },
  };

  const poolOk = computeReviewerPoolState('carbon', healthyGeminiLowClaude, codexAuthoredProp, splitPrefs, false);
  assert.equal(poolOk.spec.key, 'carbon');
  assert.equal(poolOk.spec.pool, 'gemini');
  assert.equal(poolOk.quotaBlocked, false);
  assert.equal(poolOk.fiveHourPct, 75);
  assert.equal(poolOk.weeklyPct, 70);
  assert.match(poolOk.quotaText, /Gemini 5h 75%.*70%/);

  const poolBlocked = computeReviewerPoolState('carbon', lowGeminiHealthyClaude, codexAuthoredProp, splitPrefs, false);
  assert.equal(poolBlocked.spec.pool, 'gemini');
  assert.equal(poolBlocked.quotaBlocked, true);
  assert.equal(poolBlocked.fiveHourPct, 10);

  assert.equal(
    computeReviewerPoolState('carbon', null, { ...codexAuthoredProp, quotaPool: 'claude', quotaBlocked: true }, splitPrefs, false).quotaBlocked,
    false,
    'Claude quotaBlocked flag must not leak into Desktop carbon pool'
  );
  assert.equal(
    computeReviewerPoolState('carbon', null, { ...codexAuthoredProp, gemini5hPct: 12, geminiWeeklyPct: 70 }, splitPrefs, false).quotaBlocked,
    true,
    'proposal gemini5hPct below floor must fail-closed on Desktop carbon'
  );

  // 4. Autonomy pill viewmodel: carbon healthy, carbon low-Gemini danger, deadlock opus (no codex alt), reviewing carbon, legacy config
  const vmCarbonOk = resolveAutonomyPillViewModel({
    cid,
    isZh: false,
    prefs: splitPrefs,
    review: {
      configuredModel: 'split',
      defaultModel: 'opus',
      quotaState: healthyGeminiLowClaude,
      proposal: codexAuthoredProp,
    },
  });
  assert.equal(vmCarbonOk.state, 'review');
  assert.equal(vmCarbonOk.tone, 'review');
  assert.equal(vmCarbonOk.reviewerModel, 'carbon');
  assert.equal(vmCarbonOk.reviewerLabel, 'Carbon');
  assert.equal(vmCarbonOk.quotaPool, 'gemini');
  assert.equal(vmCarbonOk.quotaBlocked, false);
  assert.equal(vmCarbonOk.alternateReviewerModel, 'opus');
  assert.match(vmCarbonOk.quotaText, /Gemini 5h 75%.*70%/);

  const vmCarbonBlocked = resolveAutonomyPillViewModel({
    cid,
    isZh: false,
    prefs: splitPrefs,
    review: {
      configuredModel: 'split',
      defaultModel: 'opus',
      quotaState: lowGeminiHealthyClaude,
      proposal: { ...codexAuthoredProp, gemini5hPct: 10, geminiWeeklyPct: 80, quotaPool: 'gemini', quotaBlocked: true },
    },
  });
  assert.equal(vmCarbonBlocked.state, 'review');
  assert.equal(vmCarbonBlocked.tone, 'danger');
  assert.equal(vmCarbonBlocked.reviewerModel, 'carbon');
  assert.equal(vmCarbonBlocked.quotaPool, 'gemini');
  assert.equal(vmCarbonBlocked.quotaBlocked, true);
  assert.equal(vmCarbonBlocked.alternateReviewerModel, 'opus');

  const vmDeadlockOpus = resolveAutonomyPillViewModel({
    cid,
    isZh: false,
    prefs: splitPrefs,
    review: {
      configuredModel: 'split',
      defaultModel: 'opus',
      quotaState: lowGeminiHealthyClaude,
      proposal: { ...codexAuthoredProp, codexEscalationRequired: true },
    },
  });
  assert.equal(vmDeadlockOpus.state, 'review');
  assert.equal(vmDeadlockOpus.reviewerModel, 'opus');
  assert.equal(vmDeadlockOpus.quotaPool, 'claude');
  assert.equal(vmDeadlockOpus.quotaBlocked, false);
  assert.equal(vmDeadlockOpus.alternateReviewerModel, null, 'codex_authored escalated to opus must hide codex alternate');

  const vmReviewingCarbon = resolveAutonomyPillViewModel({
    cid,
    isZh: false,
    prefs: splitPrefs,
    review: {
      configuredModel: 'split',
      defaultModel: 'opus',
      activeReview: { id: 'sub-carbon-1', model: 'carbon', label: 'review-carbon', linkedOpen: false },
    },
  });
  assert.equal(vmReviewingCarbon.state, 'reviewing');
  assert.equal(vmReviewingCarbon.reviewerModel, 'carbon');
  assert.equal(vmReviewingCarbon.reviewerLabel, 'Carbon');
  assert.equal(vmReviewingCarbon.tightLabel, 'Carbon');

  const vmLegacyConfig = resolveAutonomyPillViewModel({
    cid,
    isZh: false,
    prefs: { ...splitPrefs, opusGateModel: 'carbon' },
    review: {
      configuredModel: 'carbon',
      defaultModel: 'opus',
      quotaState: lowGeminiHealthyClaude,
      proposal: { id: 'prop-desk-legacy-1', kind: 'risk', reason: 'High-risk file changes (a.mjs)' },
    },
  });
  assert.equal(vmLegacyConfig.state, 'review');
  assert.equal(vmLegacyConfig.reviewerModel, 'opus');
  assert.equal(vmLegacyConfig.quotaPool, 'claude');
  assert.equal(vmLegacyConfig.alternateReviewerModel, 'codex');
});
