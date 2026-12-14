import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { readJsonOrFallback } from '../../core/daemon/env.mjs';
import { saveStudioPrefsAsync } from '../../core/daemon/prefs-bundle.mjs';
import { stableNodePath } from '../../core/install/paths.mjs';
import {
  handleFastIoRpc,
  inspectStudioPrefsFile,
  isFastIoPluginInstalled,
  isLegacySelfUpdateInstall,
  reconcileFastIoRules,
  resolveFastIoRulesEnabled,
  resolveInstallFastIoAction,
} from '../../studio/daemon/fast-io-service.mjs';
import { extractPluginHookNodeBin, syncManagedPlugin } from '../../studio/daemon/plugin-sync.mjs';
import {
  ALWAYS_ACTIVE_HOOK_PLUGINS,
  CONDITIONAL_HOOK_PLUGINS,
  DEFAULT_PULSE_MAX_SKEW_MS,
  evaluateLiveSmokeResult,
  inspectPluginPulses,
  parseArgs,
  runLiveSmoke,
} from '../../studio/smoke-live.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const STABLE_NODE = '/opt/homebrew/bin/node';
const CURRENT_CELLAR_NODE = '/opt/homebrew/Cellar/node/26.14.0/bin/node';
const STALE_CELLAR_NODE = '/opt/homebrew/Cellar/node/26.13.1_4/bin/node';

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SAMPLE_SHA = '1234567890abcdef1234567890abcdef12345678';

function fakeHomebrewFs() {
  const realPaths = new Map([
    [STABLE_NODE, CURRENT_CELLAR_NODE],
    [CURRENT_CELLAR_NODE, CURRENT_CELLAR_NODE],
  ]);
  return {
    realpathSync(filePath) {
      if (realPaths.has(filePath)) return realPaths.get(filePath);
      const error = new Error(`ENOENT: ${filePath}`);
      error.code = 'ENOENT';
      throw error;
    },
    existsSync(filePath) {
      return filePath === STABLE_NODE || filePath === CURRENT_CELLAR_NODE;
    },
  };
}

function createPulseSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-observed-done-p1-'));
  const pluginsDir = path.join(root, 'plugins');
  const pluginDataDir = path.join(root, 'plugin_data');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  return {
    root,
    pluginsDir,
    pluginDataDir,
    installPlugin(name, mtimeMs = Date.UTC(2026, 11, 1, 0, 0, 0)) {
      const dir = path.join(pluginsDir, name);
      fs.mkdirSync(dir, { recursive: true });
      const hooksPath = path.join(dir, 'hooks.json');
      fs.writeFileSync(hooksPath, '{}', 'utf8');
      const dt = new Date(mtimeMs);
      fs.utimesSync(hooksPath, dt, dt);
      fs.utimesSync(dir, dt, dt);
    },
    writeDataFile(pluginName, relPath, mtimeMs, content = '{}') {
      const fullPath = path.join(pluginDataDir, pluginName, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
      const dt = new Date(mtimeMs);
      fs.utimesSync(fullPath, dt, dt);
      return fullPath;
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function makeHealthyDoctorAndCdp(sha = SAMPLE_SHA) {
  return {
    doctorReport: {
      ok: true,
      cdpStatus: 'ready',
      daemonAlignedWithDeploy: true,
      deployedFrom: { sha, dirty: false },
    },
    cdpResult: {
      ok: true,
      value: {
        observerCount: 1,
        isUsingKernel: true,
        ownHasCount: 0,
        detectedTopBarPx: 0,
        winTopBarCssPx: 0,
      },
    },
  };
}

test('stableNodePath normalizes current and removed Homebrew Cellar Node paths', () => {
  const options = { platform: 'darwin', fsImpl: fakeHomebrewFs() };
  assert.equal(stableNodePath(CURRENT_CELLAR_NODE, options), STABLE_NODE);
  assert.equal(stableNodePath(STALE_CELLAR_NODE, options), STABLE_NODE);
  assert.equal(stableNodePath(STABLE_NODE, options), STABLE_NODE);
});

test('managed plugin sync cannot write a stale Homebrew Cellar Node path back into hooks.json', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-plugin-node-path-'));
  try {
    const pluginName = 'maga-homebrew-test';
    const pluginSrcDir = path.join(root, 'source', pluginName);
    const pluginsDir = path.join(root, 'installed');
    fs.mkdirSync(pluginSrcDir, { recursive: true });
    fs.writeFileSync(path.join(pluginSrcDir, 'plugin.json'), '{"name":"maga-homebrew-test"}\n');
    fs.writeFileSync(
      path.join(pluginSrcDir, 'hooks.json'),
      `${JSON.stringify({
        [pluginName]: {
          Stop: [{ type: 'command', command: 'node ./hooks/check.mjs', timeout: 5 }],
        },
      }, null, 2)}\n`
    );

    let resolverInput = '';
    const result = syncManagedPlugin(
      { pluginName, pluginFiles: ['plugin.json', 'hooks.json'] },
      {
        pluginSrcDir,
        pluginsDir,
        nodeExecPath: STALE_CELLAR_NODE,
        nodePathResolver: (execPath) => {
          resolverInput = execPath;
          return stableNodePath(execPath, { platform: 'darwin', fsImpl: fakeHomebrewFs() });
        },
      }
    );

    assert.equal(result.ok, true);
    assert.equal(resolverInput, STALE_CELLAR_NODE);
    assert.equal(result.nodeBin, STABLE_NODE);
    const syncedText = fs.readFileSync(path.join(pluginsDir, pluginName, 'hooks.json'), 'utf8');
    assert.equal(syncedText.includes('/Cellar/'), false);
    assert.equal(extractPluginHookNodeBin(pluginName, JSON.parse(syncedText)), STABLE_NODE);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('syncManagedPlugin fails closed without pruning targetDir when required or generated .gen.mjs files are missing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-plugin-sync-missing-'));
  try {
    const pluginName = 'maga-missing-gen-test';
    const pluginSrcDir = path.join(root, 'src', pluginName);
    const pluginsDir = path.join(root, 'installed');
    const existingGen = path.join(pluginsDir, pluginName, 'lib', 'core.gen.mjs');
    fs.mkdirSync(pluginSrcDir, { recursive: true });
    fs.mkdirSync(path.dirname(existingGen), { recursive: true });
    fs.writeFileSync(path.join(pluginSrcDir, 'plugin.json'), '{"name":"maga-missing-gen-test"}\n');
    fs.writeFileSync(existingGen, '// live installed bundle\n');

    const res = syncManagedPlugin(
      { pluginName, pluginFiles: ['plugin.json', 'lib/core.gen.mjs'], requiredFiles: ['plugin.json'] },
      { pluginSrcDir, pluginsDir }
    );
    assert.equal(res.ok, false);
    assert.equal(res.error, 'missing_required_plugin_files');
    assert.deepEqual(res.missing, ['lib/core.gen.mjs']);
    assert.equal(fs.existsSync(existingGen), true, 'must never prune existing installed core.gen.mjs on unbuilt checkout');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('smoke-live exports plugin pulse defaults and CLI flag parser', () => {
  assert.deepEqual(ALWAYS_ACTIVE_HOOK_PLUGINS, ['maga-opus-gate', 'maga-anchors']);
  assert.deepEqual(CONDITIONAL_HOOK_PLUGINS, ['maga-auto-compact']);
  assert.equal(DEFAULT_PULSE_MAX_SKEW_MS, 24 * HOUR_MS);

  const parsedDefault = parseArgs([]);
  assert.equal(parsedDefault.skipPulse, false);
  assert.equal(parsedDefault.pulseSkewHours, 24);
  assert.equal(parsedDefault.requireFreshSinceDeploy, false);

  const parsedCustom = parseArgs(['--skip-pulse', '--pulse-skew-hours', '48', '--require-fresh-since-deploy']);
  assert.equal(parsedCustom.skipPulse, true);
  assert.equal(parsedCustom.pulseSkewHours, 48);
  assert.equal(parsedCustom.requireFreshSinceDeploy, true);
});

test('inspectPluginPulses Case 1: both maga-opus-gate & maga-anchors fresh -> ok: true', () => {
  const sb = createPulseSandbox();
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate');
    sb.installPlugin('maga-anchors');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', now - 10 * 60 * 1000);
    sb.writeDataFile('maga-opus-gate', 'nested/conv-2.json', now - 5 * 60 * 1000);
    sb.writeDataFile('maga-anchors', 'sub1/sub2/conv-1.json', now - 15 * 60 * 1000);
    // Depth-3 file and dotfiles must be ignored safely
    sb.writeDataFile('maga-anchors', 'a/b/c/too-deep.json', now);
    sb.writeDataFile('maga-anchors', '.hidden-state.json', now);

    const pulse = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
    });

    assert.equal(pulse.ok, true);
    assert.equal(pulse.checkedCount, 2);
    assert.deepEqual(pulse.failures, []);

    const gate = pulse.plugins.find((p) => p.name === 'maga-opus-gate');
    const anchors = pulse.plugins.find((p) => p.name === 'maga-anchors');
    assert.equal(gate?.status, 'healthy');
    assert.equal(gate?.fileCount, 2);
    assert.equal(anchors?.status, 'healthy');
    assert.equal(anchors?.fileCount, 1);
    assert.equal(anchors?.latestFile, 'sub1/sub2/conv-1.json');

    const { doctorReport, cdpResult } = makeHealthyDoctorAndCdp();
    const smoke = evaluateLiveSmokeResult({
      doctorReport,
      cdpResult,
      pluginPulses: pulse,
      platform: 'darwin',
      targetSha: SAMPLE_SHA,
    });
    assert.equal(smoke.ok, true);
    assert.equal(smoke.checks.pluginPulsesHealthy, true);
    assert.deepEqual(smoke.failures, []);
  } finally {
    sb.cleanup();
  }
});

test('inspectPluginPulses Case 2 (Incident 1 repro): maga-opus-gate fresh, maga-anchors frozen 6 days behind -> stale failure', () => {
  const sb = createPulseSandbox();
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate');
    sb.installPlugin('maga-anchors');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', now);
    sb.writeDataFile('maga-opus-gate', 'conv-2.json', now - HOUR_MS);
    sb.writeDataFile('maga-anchors', 'conv-old.json', now - 6 * DAY_MS);

    const pulse = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
    });

    assert.equal(pulse.ok, false);
    assert.deepEqual(pulse.failures, ['plugin_pulse_stale(maga-anchors,lag=144h)']);
    const anchors = pulse.plugins.find((p) => p.name === 'maga-anchors');
    assert.equal(anchors?.status, 'stale');
    assert.equal(anchors?.lagHours, 144);

    const { doctorReport, cdpResult } = makeHealthyDoctorAndCdp();
    const smoke = evaluateLiveSmokeResult({
      doctorReport,
      cdpResult,
      pluginPulses: pulse,
      platform: 'darwin',
      targetSha: SAMPLE_SHA,
    });
    assert.equal(smoke.ok, false);
    assert.equal(smoke.checks.pluginPulsesHealthy, false);
    assert.ok(smoke.failures.includes('plugin_pulse_stale(maga-anchors,lag=144h)'));
  } finally {
    sb.cleanup();
  }
});

test('inspectPluginPulses Case 3: never-fired installed plugin (0 files vs peer 3 files) -> plugin_pulse_missing', () => {
  const sb = createPulseSandbox();
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate');
    sb.installPlugin('maga-anchors');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', now - 2 * HOUR_MS);
    sb.writeDataFile('maga-opus-gate', 'conv-2.json', now - HOUR_MS);
    sb.writeDataFile('maga-opus-gate', 'conv-3.json', now);
    // Dotfile alone does not count as an active pulse
    sb.writeDataFile('maga-anchors', '.DS_Store', now);

    const pulse = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
    });

    assert.equal(pulse.ok, false);
    assert.deepEqual(pulse.failures, ['plugin_pulse_missing(maga-anchors)']);
    const anchors = pulse.plugins.find((p) => p.name === 'maga-anchors');
    assert.equal(anchors?.status, 'missing');
    assert.equal(anchors?.fileCount, 0);

    const { doctorReport, cdpResult } = makeHealthyDoctorAndCdp();
    const smoke = evaluateLiveSmokeResult({
      doctorReport,
      cdpResult,
      pluginPulses: pulse,
      platform: 'darwin',
      targetSha: SAMPLE_SHA,
    });
    assert.equal(smoke.ok, false);
    assert.equal(smoke.checks.pluginPulsesHealthy, false);
    assert.ok(smoke.failures.includes('plugin_pulse_missing(maga-anchors)'));
  } finally {
    sb.cleanup();
  }
});

test('inspectPluginPulses Case 4: vacation / all idle together (both 5 days old, skew=0) -> ok: true', () => {
  const sb = createPulseSandbox();
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const fiveDaysAgo = now - 5 * DAY_MS;
  try {
    sb.installPlugin('maga-opus-gate');
    sb.installPlugin('maga-anchors');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', fiveDaysAgo);
    sb.writeDataFile('maga-anchors', 'conv-1.json', fiveDaysAgo);

    const pulse = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
    });

    assert.equal(pulse.ok, true);
    assert.deepEqual(pulse.failures, []);
    assert.equal(pulse.plugins.find((p) => p.name === 'maga-opus-gate')?.status, 'healthy');
    assert.equal(pulse.plugins.find((p) => p.name === 'maga-anchors')?.status, 'healthy');
  } finally {
    sb.cleanup();
  }
});

test('inspectPluginPulses Case 5: fresh install (all 0 files) -> ok: true with cold status', () => {
  const sb = createPulseSandbox();
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate');
    sb.installPlugin('maga-anchors');

    const pulse = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
    });

    assert.equal(pulse.ok, true);
    assert.equal(pulse.checkedCount, 2);
    assert.deepEqual(pulse.failures, []);
    assert.equal(pulse.plugins.find((p) => p.name === 'maga-opus-gate')?.status, 'cold');
    assert.equal(pulse.plugins.find((p) => p.name === 'maga-anchors')?.status, 'cold');
  } finally {
    sb.cleanup();
  }
});

test('inspectPluginPulses Case 6: conditional plugin (maga-auto-compact 10 days old while peers fresh) -> ok: true, reported transparently', () => {
  const sb = createPulseSandbox();
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    sb.installPlugin('maga-opus-gate');
    sb.installPlugin('maga-anchors');
    sb.installPlugin('maga-auto-compact');
    sb.writeDataFile('maga-opus-gate', 'conv-1.json', now);
    sb.writeDataFile('maga-anchors', 'conv-1.json', now - HOUR_MS);
    sb.writeDataFile('maga-auto-compact', 'compact-old.json', now - 10 * DAY_MS);

    const pulse = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
    });

    assert.equal(pulse.ok, true);
    assert.equal(pulse.checkedCount, 3);
    assert.deepEqual(pulse.failures, []);
    const compact = pulse.plugins.find((p) => p.name === 'maga-auto-compact');
    assert.equal(compact?.mode, 'conditional');
    assert.equal(compact?.installed, true);
    assert.equal(compact?.status, 'observed');
    assert.equal(compact?.fileCount, 1);
    assert.equal(compact?.ageHours, 240);
  } finally {
    sb.cleanup();
  }
});

test('runLiveSmoke Case 7: integrates inspectPluginPulsesFn, passes pulseSkewHours, and honors skipPulse', async () => {
  const { doctorReport, cdpResult } = makeHealthyDoctorAndCdp();
  const mockExecFile = (cmd, args) => {
    if (cmd === 'git' && args.includes('rev-parse')) return `${SAMPLE_SHA}\n`;
    if (cmd === 'git' && args.includes('get-url')) return 'https://github.com/Acme/agy-studio.git\n';
    return '';
  };

  let receivedOpts = null;
  const staleReport = await runLiveSmoke({
    platform: 'darwin',
    noReport: true,
    pulseSkewHours: 12,
    pluginsDir: '/virtual/plugins',
    pluginDataDir: '/virtual/plugin_data',
    doctorFn: async () => doctorReport,
    evaluateCdpFn: async () => cdpResult,
    inspectPluginPulsesFn: (opts) => {
      receivedOpts = opts;
      return {
        ok: false,
        checkedCount: 2,
        peerLatestMtimeMs: 1000,
        maxSkewMs: opts.maxSkewMs,
        plugins: [],
        failures: ['plugin_pulse_stale(maga-anchors,lag=36h)'],
      };
    },
    execFile: mockExecFile,
  });

  assert.deepEqual(receivedOpts, {
    pluginsDir: '/virtual/plugins',
    pluginDataDir: '/virtual/plugin_data',
    deployedAt: 0,
    requireFreshSinceDeploy: false,
    maxSkewMs: 12 * HOUR_MS,
  });
  assert.equal(staleReport.ok, false);
  assert.equal(staleReport.checks.pluginPulsesHealthy, false);
  assert.ok(staleReport.failures.includes('plugin_pulse_stale(maga-anchors,lag=36h)'));
  assert.equal(staleReport.pluginPulses?.ok, false);

  let calledWhenSkipped = false;
  const skippedReport = await runLiveSmoke({
    platform: 'darwin',
    noReport: true,
    skipPulse: true,
    doctorFn: async () => doctorReport,
    evaluateCdpFn: async () => cdpResult,
    inspectPluginPulsesFn: () => {
      calledWhenSkipped = true;
      return { ok: false, failures: ['should_not_run'] };
    },
    execFile: mockExecFile,
  });

  assert.equal(calledWhenSkipped, false);
  assert.equal(skippedReport.ok, true);
  assert.equal(skippedReport.checks.pluginPulsesHealthy, true);
  assert.equal(skippedReport.pluginPulses, null);
});

test('inspectPluginPulses Case 8: post-deploy unconfirmed & shared-mode failure detection', () => {
  const sb = createPulseSandbox();
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  try {
    const deployedAt = now - 2 * 60 * 1000;
    sb.installPlugin('maga-opus-gate', deployedAt);
    sb.installPlugin('maga-anchors', deployedAt);
    // maga-opus-gate refreshed after deploy; maga-anchors only has pre-deploy file (broken hooks.json!)
    sb.writeDataFile('maga-opus-gate', 'conv-post.json', now - 30 * 1000);
    sb.writeDataFile('maga-anchors', 'conv-pre.json', deployedAt - 60 * 1000);

    // 1. Standalone mid-turn warns without false-failing immediately
    const soft = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
      deployedAt,
      requireFreshSinceDeploy: false,
    });
    assert.equal(soft.ok, true);
    assert.ok(soft.warnings.includes('plugin_pulse_unconfirmed_since_deploy(maga-anchors)'));
    assert.equal(soft.plugins.find((p) => p.name === 'maga-anchors')?.confirmedSinceDeploy, false);

    // 2. Post-deploy strict mode catches dead hook IMMEDIATELY instead of waiting 24h
    const strict = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
      deployedAt,
      requireFreshSinceDeploy: true,
    });
    assert.equal(strict.ok, false);
    assert.ok(strict.failures.includes('plugin_pulse_unconfirmed_since_deploy(maga-anchors)'));
    assert.equal(strict.plugins.find((p) => p.name === 'maga-opus-gate')?.confirmedSinceDeploy, true);

    // 3. Shared-mode failure: BOTH plugins die together after deploy (>24h elapsed, peer skew = 0h)
    const oldDeploy = now - 30 * HOUR_MS;
    sb.installPlugin('maga-opus-gate', oldDeploy);
    sb.installPlugin('maga-anchors', oldDeploy);
    sb.writeDataFile('maga-opus-gate', 'conv-post.json', oldDeploy - HOUR_MS);
    sb.writeDataFile('maga-anchors', 'conv-pre.json', oldDeploy - HOUR_MS);
    const sharedDead = inspectPluginPulses({
      pluginsDir: sb.pluginsDir,
      pluginDataDir: sb.pluginDataDir,
      now,
      deployedAt: oldDeploy,
      requireFreshSinceDeploy: false,
    });
    assert.equal(sharedDead.ok, false);
    assert.ok(sharedDead.failures.includes('plugin_pulse_unconfirmed_since_deploy(maga-opus-gate)'));
    assert.ok(sharedDead.failures.includes('plugin_pulse_unconfirmed_since_deploy(maga-anchors)'));
  } finally {
    sb.cleanup();
  }
});

test('maga-fast-io rules/AGENTS.md & plugin.json enforce <=1800B UTF-8, LF-only, cross-platform wording, and domain neutrality', () => {
  const pluginDir = path.join(REPO_ROOT, 'studio', 'plugin', 'maga-fast-io');
  const rawBuf = fs.readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'));
  const text = rawBuf.toString('utf8');

  assert.ok(rawBuf.length > 0 && rawBuf.length <= 1800, `AGENTS.md UTF-8 size ${rawBuf.length}B must be <= 1800B`);
  assert.equal(rawBuf.includes(0x0d), false, 'AGENTS.md must be LF-only (no CRLF)');
  assert.match(text, /^<!-- BEGIN maga-fast-io-rule -->\n/);
  assert.match(text, /\n<!-- END maga-fast-io-rule -->\n?$/);

  // Portable cross-platform wording: no Unix coreutils whitelist or rg/find/sed/awk ban
  assert.doesNotMatch(text, /whitelisted bare commands/i);
  assert.doesNotMatch(text, /`ls`[\s\S]*`cat`[\s\S]*`head`[\s\S]*`tail`/);
  assert.doesNotMatch(text, /`wc`|`stat`|`du`|`jq`/);
  assert.doesNotMatch(text, /`rg`\/`find`\/`sed`\/`awk`/);
  assert.match(text, /PowerShell on Windows/);
  assert.match(text, /Open user-facing reports in plain product\/user terms/);
  assert.match(text, /subagent\/review receipts follow their brief/);
  assert.match(text, /free of file paths, code symbols, hashes, line numbers, and layer\/wave IDs/);

  // Domain neutrality on rule body (excluding plugin wrapper markers): zero MAGA/research/project-specific hardcoding
  const body = text.replace(/^<!-- (?:BEGIN|END) maga-fast-io-rule -->\n?/gm, '');
  assert.doesNotMatch(
    body,
    /\b(?:MAGA|AGY Studio|srun|sbatch|latexmk|wt:new|prefs-bundle|cdp-attach|kernel\.mjs|NeurIPS|ICML|ICLR|CVPR|PhD)\b/i
  );

  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'maga-fast-io');
  assert.match(manifest.displayName, /Agent Conduct & Plain-Language Reporting/);
  assert.equal(manifest.extensions?.['dev.agy-studio']?.pulse?.mode, 'stateless');
});

test('handleFastIoRpc & resolveFastIoRulesEnabled handle studio.fastIo.sync enable/disable payloads hermetically', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fast-io-rpc-'));
  try {
    const pluginsDir = path.join(root, 'plugins');
    const agentsMdPath = path.join(root, 'AGENTS.md');
    const studioPrefsPath = path.join(root, 'studio-prefs.json');
    fs.writeFileSync(agentsMdPath, '# Keep user rules\n', 'utf8');

    // resolveFastIoRulesEnabled defaults true when absent, respects explicit false/true & explicitMode
    assert.equal(resolveFastIoRulesEnabled({ studioPrefsPath }), true);
    assert.equal(resolveFastIoRulesEnabled({ studioPrefsPath, explicitMode: 'disable' }), false);
    fs.writeFileSync(studioPrefsPath, JSON.stringify({ fastIoRulesEnabled: false }), 'utf8');
    assert.equal(resolveFastIoRulesEnabled({ studioPrefsPath }), false);
    assert.equal(resolveFastIoRulesEnabled({ studioPrefsPath, explicitMode: 'enable' }), true);
    fs.writeFileSync(studioPrefsPath, JSON.stringify({ fastIoRulesEnabled: true }), 'utf8');
    assert.equal(resolveFastIoRulesEnabled({ studioPrefsPath }), true);

    // studio.fastIo.sync: remove:false / enabled:true installs plugin without mutating AGENTS.md
    const en1 = await handleFastIoRpc('studio.fastIo.sync', { remove: false, enabled: true }, { pluginsDir, agentsMdPath });
    assert.equal(en1.ok, true);
    assert.equal(en1.installed, true);
    assert.equal(isFastIoPluginInstalled({ pluginsDir }), true);
    assert.equal(fs.readFileSync(agentsMdPath, 'utf8'), '# Keep user rules\n');

    // remove:true removes plugin
    const rm1 = await handleFastIoRpc('studio.fastIo.sync', { remove: true }, { pluginsDir, agentsMdPath });
    assert.equal(rm1.ok, true);
    assert.equal(rm1.installed, false);
    assert.equal(isFastIoPluginInstalled({ pluginsDir }), false);

    // enabled:true reinstalls plugin
    const en2 = await handleFastIoRpc('studio.fastIo.sync', { enabled: true }, { pluginsDir, agentsMdPath });
    assert.equal(en2.ok, true);
    assert.equal(en2.installed, true);
    assert.equal(isFastIoPluginInstalled({ pluginsDir }), true);

    // enabled:false removes plugin
    const rm2 = await handleFastIoRpc('studio.fastIo.sync', { enabled: false }, { pluginsDir, agentsMdPath });
    assert.equal(rm2.ok, true);
    assert.equal(rm2.installed, false);
    assert.equal(isFastIoPluginInstalled({ pluginsDir }), false);

    // Unsupported action fails cleanly
    const bad = await handleFastIoRpc('fastIo.plugin.unknown', {}, { pluginsDir, agentsMdPath });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /unsupported_fast_io_action/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveInstallFastIoAction & isLegacySelfUpdateInstall ignore legacy updater --no-rules without losing explicit opt-out', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fast-io-legacy-upd-'));
  try {
    const stateDir = path.join(root, 'state');
    const pluginsDir = path.join(root, 'plugins');
    const agentsMdPath = path.join(root, 'AGENTS.md');
    const studioPrefsPath = path.join(stateDir, 'studio-prefs.json');
    const statusPath = path.join(stateDir, 'update-status.json');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(agentsMdPath, '# User rules\n', 'utf8');

    // Absent update-status.json -> not a legacy self-update
    assert.equal(isLegacySelfUpdateInstall({ stateDir, ppid: 4242 }), false);

    // Active update worker whose PID matches ppid -> legacy self-update ignores --no-rules
    fs.writeFileSync(statusPath, JSON.stringify({ inProgress: true, workerPid: 4242 }), 'utf8');
    assert.equal(isLegacySelfUpdateInstall({ stateDir, ppid: 4242 }), true);
    assert.equal(isLegacySelfUpdateInstall({ stateDir, ppid: 9999 }), false);

    const legacyMissingPref = resolveInstallFastIoAction({
      skipRulesSync: true,
      stateDir,
      studioPrefsPath,
      ppid: 4242,
    });
    assert.deepEqual(legacyMissingPref, {
      mode: 'auto',
      invokedBySelfUpdate: true,
      shouldPersist: false,
      persistValue: null,
      prefsStatus: 'missing',
    });

    // Combined with reconcileFastIoRules: missing pref installs default-ON and never writes opt-out
    const installDefaultOn = reconcileFastIoRules({
      mode: legacyMissingPref.mode,
      agentsMdPath,
      pluginsDir,
      studioPrefsPath,
    });
    assert.equal(installDefaultOn.ok, true);
    assert.equal(installDefaultOn.installed, true);
    assert.equal(isFastIoPluginInstalled({ pluginsDir }), true);
    assert.equal(fs.existsSync(studioPrefsPath), false);

    // Explicit fastIoRulesEnabled: false in studio-prefs.json stays disabled under legacy self-update
    fs.writeFileSync(studioPrefsPath, JSON.stringify({ schemaVersion: 3, fastIoRulesEnabled: false }), 'utf8');
    const legacyExplicitOff = resolveInstallFastIoAction({
      skipRulesSync: true,
      stateDir,
      studioPrefsPath,
      ppid: 4242,
    });
    assert.deepEqual(legacyExplicitOff, {
      mode: 'auto',
      invokedBySelfUpdate: true,
      shouldPersist: false,
      persistValue: null,
      prefsStatus: 'ok',
    });
    const keepDisabled = reconcileFastIoRules({
      mode: legacyExplicitOff.mode,
      agentsMdPath,
      pluginsDir,
      studioPrefsPath,
    });
    assert.equal(keepDisabled.ok, true);
    assert.equal(keepDisabled.installed, false);
    assert.equal(keepDisabled.disabledByPref, true);
    assert.equal(isFastIoPluginInstalled({ pluginsDir }), false);

    // Non-matching ppid -> honors explicit --no-rules and persists false
    const nonMatchingPpid = resolveInstallFastIoAction({
      skipRulesSync: true,
      stateDir,
      studioPrefsPath,
      ppid: 9999,
    });
    assert.deepEqual(nonMatchingPpid, {
      mode: 'disable',
      invokedBySelfUpdate: false,
      shouldPersist: true,
      persistValue: false,
      prefsStatus: 'ok',
    });

    // Finished update (inProgress: false) even with matching ppid -> honors explicit --no-rules
    fs.writeFileSync(statusPath, JSON.stringify({ inProgress: false, workerPid: 4242 }), 'utf8');
    assert.equal(isLegacySelfUpdateInstall({ stateDir, ppid: 4242 }), false);
    const finishedUpdate = resolveInstallFastIoAction({
      skipRulesSync: true,
      stateDir,
      studioPrefsPath,
      ppid: 4242,
    });
    assert.deepEqual(finishedUpdate, {
      mode: 'disable',
      invokedBySelfUpdate: false,
      shouldPersist: true,
      persistValue: false,
      prefsStatus: 'ok',
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('UTF-8 BOM studio-prefs.json parses cleanly without data loss, and malformed prefs block install persistence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fast-io-bom-prefs-'));
  try {
    const stateDir = path.join(root, 'state');
    const studioPrefsPath = path.join(stateDir, 'studio-prefs.json');
    fs.mkdirSync(stateDir, { recursive: true });

    // 1. UTF-8 BOM-prefixed studio-prefs.json is parsed consistently by env, fast-io-service, and prefs-bundle
    const bomPayload = '\uFEFF{"schemaVersion":3,"fastIoRulesEnabled":false,"fleetDelegationEnabled":false,"codexPluginEnabled":true}';
    fs.writeFileSync(studioPrefsPath, bomPayload, 'utf8');

    const envParsed = readJsonOrFallback(studioPrefsPath, null);
    assert.equal(envParsed?.schemaVersion, 3);
    assert.equal(envParsed?.fastIoRulesEnabled, false);
    assert.equal(envParsed?.fleetDelegationEnabled, false);
    assert.equal(envParsed?.codexPluginEnabled, true);

    const inspectedBom = inspectStudioPrefsFile(studioPrefsPath);
    assert.equal(inspectedBom.status, 'ok');
    assert.equal(inspectedBom.prefs?.fastIoRulesEnabled, false);
    assert.equal(resolveFastIoRulesEnabled({ studioPrefsPath }), false);

    // Saving a single field via saveStudioPrefsAsync must preserve unrelated keys from the BOM-prefixed file
    const saveRes = await saveStudioPrefsAsync({ fastIoRulesEnabled: true }, { studioPrefsFile: studioPrefsPath });
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.prefs.fastIoRulesEnabled, true);
    assert.equal(saveRes.prefs.fleetDelegationEnabled, false);
    assert.equal(saveRes.prefs.codexPluginEnabled, true);

    const persisted = readJsonOrFallback(studioPrefsPath, null);
    assert.equal(persisted?.fastIoRulesEnabled, true);
    assert.equal(persisted?.fleetDelegationEnabled, false);
    assert.equal(persisted?.codexPluginEnabled, true);
    assert.equal(resolveFastIoRulesEnabled({ studioPrefsPath }), true);

    // 2. Malformed existing studio-prefs.json yields prefsStatus: 'unreadable' and shouldPersist: false
    const badStateDir = path.join(root, 'bad-state');
    const badPrefsPath = path.join(badStateDir, 'studio-prefs.json');
    fs.mkdirSync(badStateDir, { recursive: true });
    fs.writeFileSync(badPrefsPath, '{broken', 'utf8');

    const inspectedBad = inspectStudioPrefsFile(badPrefsPath);
    assert.equal(inspectedBad.status, 'unreadable');

    const badDisable = resolveInstallFastIoAction({
      skipRulesSync: true,
      stateDir: badStateDir,
      studioPrefsPath: badPrefsPath,
      ppid: 9999,
    });
    assert.deepEqual(badDisable, {
      mode: 'disable',
      invokedBySelfUpdate: false,
      shouldPersist: false,
      persistValue: false,
      prefsStatus: 'unreadable',
    });

    const badEnable = resolveInstallFastIoAction({
      enableRulesSync: true,
      stateDir: badStateDir,
      studioPrefsPath: badPrefsPath,
      ppid: 9999,
    });
    assert.deepEqual(badEnable, {
      mode: 'enable',
      invokedBySelfUpdate: false,
      shouldPersist: false,
      persistValue: true,
      prefsStatus: 'unreadable',
    });

    // Non-object JSON (e.g. array) is also unreadable and never wiped
    fs.writeFileSync(badPrefsPath, '[]', 'utf8');
    assert.equal(inspectStudioPrefsFile(badPrefsPath).status, 'unreadable');
    assert.equal(
      resolveInstallFastIoAction({ skipRulesSync: true, stateDir: badStateDir, studioPrefsPath: badPrefsPath, ppid: 9999 })
        .shouldPersist,
      false
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
