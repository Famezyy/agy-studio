import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const realpathNative = fs.realpathSync.native || fs.realpathSync;
const HERMETIC_STATE = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-codex-wiring-state-')));
process.env.ANTI_CLAUDE_STATE_DIR = HERMETIC_STATE;
process.on('exit', () => {
  try {
    fs.rmSync(HERMETIC_STATE, { recursive: true, force: true });
  } catch {}
});

const { buildPinnedMcpConfigJson } = await import('../../studio/daemon/plugin-sync.mjs');
const {
  CODEX_ACTIONS,
  CODEX_PLUGIN_FILES,
  CODEX_PLUGIN_NAME,
  backupActiveAuthToSlot,
  classifyAuthFile,
  handleCodexRpc,
  isCodexPluginInstalled,
  probeLocalCodexStatus,
  rewriteCodexConfigToml,
  saveCodexConfig,
  startCodexOAuthLogin,
  syncCodexPlugin,
} = await import('../../studio/daemon/codex-service.mjs');
const { classifyCodexTransport, parseCodexConfigToml } = await import('../../core/shared/codex-core.mjs');
const { RPC_CONTRACT } = await import('../../studio/shared/rpc-contract.mjs');
const { STATE_REGISTRY } = await import('../../studio/daemon/state-gc.mjs');
const { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } = await import('../../studio/shared/prefs-schema.mjs');
const {
  INSTALL_MANIFEST,
  MANAGED_PLUGINS_DEFAULT,
  MANAGED_PLUGINS_OPTIONAL,
  buildInstallPlan,
} = await import('../../studio/install-manifest.mjs');
const { readRemoteStudioPrefs } = await import('../../core/daemon/remote/studio-bridge.mjs');
const {
  evaluateQuotaPolicy,
  isSelfOrHigherModel,
  loadPrefs,
  resolveReviewerSpec,
} = await import('../../studio/plugin/maga-opus-gate/hooks/lib/quota-probe.mjs');
const { evaluateHookEvent, evaluatePreflight } = await import(
  '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs'
);
const { buildOpusHandoffBrief, getOpusGateStatus } = await import('../../studio/daemon/opus-gate-service.mjs');
const { createStudioPrefsRuntime } = await import('../../studio/modules/studio-prefs.mjs');
const { bindSettingsRootEvents, loadCodexStatusIfNeeded } = await import('../../studio/modules/settings/events.mjs');
const { renderL1, renderL2Models, renderL3Codex, renderL3OpusGate } = await import('../../studio/modules/settings/views.mjs');
const { REVIEWER_META, createOpusGatePillRuntime, normalizeReviewerModel } = await import(
  '../../studio/modules/opus-gate-pill.mjs'
);
const { createAutonomyPillRuntime, resolveAutonomyPillViewModel } = await import(
  '../../studio/modules/autonomy-pill.mjs'
);

let JSDOM = null;
try {
  JSDOM = createRequire(process.env.JSDOM_FROM || import.meta.url)('jsdom').JSDOM;
} catch {}
const skipDom = JSDOM ? false : 'jsdom not installed';

function makeTempWorkspace(prefix = 'codex-wiring-') {
  const root = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const stateDir = path.join(root, 'state');
  const pluginsDir = path.join(root, 'plugins');
  const srcPluginDir = path.join(root, 'src-maga-codex');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  const codexHome = path.join(root, 'codex-home');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(srcPluginDir, { recursive: true });
  fs.mkdirSync(proposalsDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  return {
    root,
    stateDir,
    pluginsDir,
    srcPluginDir,
    proposalsDir,
    pluginDataDir,
    codexHome,
    studioPrefsFile: path.join(stateDir, 'studio-prefs.json'),
    quotaStateFile: path.join(stateDir, 'quota-state.json'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function populateSyntheticCodexPluginSrc(srcDir) {
  for (const rel of CODEX_PLUGIN_FILES) {
    const abs = path.join(srcDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (rel === 'mcp_config.json') {
      fs.writeFileSync(
        abs,
        JSON.stringify(
          {
            mcpServers: {
              'maga-codex': {
                command: 'node',
                args: ['${PLUGIN_ROOT}/mcp/codex-mcp-server.mjs'],
                env: { PLUGIN_DIR: '${PLUGIN_ROOT}' },
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );
    } else {
      fs.writeFileSync(abs, `// synthetic ${rel}\n`, 'utf8');
    }
  }
}

test('buildPinnedMcpConfigJson pins unquoted absolute nodeBin and expands ${PLUGIN_ROOT} across OS paths', () => {
  const raw = JSON.stringify({
    mcpServers: {
      'maga-codex': {
        command: 'node',
        args: ['${PLUGIN_ROOT}/mcp/codex-mcp-server.mjs', '--root', '${PLUGIN_ROOT}'],
        env: {
          MAGA_CODEX_ROOT: '${PLUGIN_ROOT}',
          PLAIN: 'unchanged',
        },
      },
      other: {
        command: 'python3',
        args: ['${PLUGIN_ROOT}/helper.py'],
      },
    },
  });

  const winOut = buildPinnedMcpConfigJson(raw, {
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    pluginDir: 'C:\\Users\\Alice Smith\\.gemini\\config\\plugins\\maga-codex',
  });
  const winParsed = JSON.parse(winOut);
  assert.equal(winParsed.mcpServers['maga-codex'].command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(winParsed.mcpServers['maga-codex'].command.startsWith("'"), false);
  assert.equal(winParsed.mcpServers['maga-codex'].command.startsWith('"'), false);
  assert.equal(
    winParsed.mcpServers['maga-codex'].args[0],
    'C:\\Users\\Alice Smith\\.gemini\\config\\plugins\\maga-codex\\mcp\\codex-mcp-server.mjs'
  );
  assert.equal(
    winParsed.mcpServers['maga-codex'].args[2],
    'C:\\Users\\Alice Smith\\.gemini\\config\\plugins\\maga-codex'
  );
  assert.equal(
    winParsed.mcpServers['maga-codex'].env.MAGA_CODEX_ROOT,
    'C:\\Users\\Alice Smith\\.gemini\\config\\plugins\\maga-codex'
  );
  assert.equal(winParsed.mcpServers['maga-codex'].env.PLAIN, 'unchanged');
  assert.equal(winParsed.mcpServers.other.command, 'python3');

  const macOut = buildPinnedMcpConfigJson(raw, {
    nodeBin: '/opt/homebrew/bin/node',
    pluginDir: '/Users/alice/.gemini/config/plugins/maga-codex',
  });
  const macParsed = JSON.parse(macOut);
  assert.equal(macParsed.mcpServers['maga-codex'].command, '/opt/homebrew/bin/node');
  assert.equal(
    macParsed.mcpServers['maga-codex'].args[0],
    '/Users/alice/.gemini/config/plugins/maga-codex/mcp/codex-mcp-server.mjs'
  );
});

test('syncCodexPlugin installs, pins mcp_config.json, never copies auth secrets, and removes cleanly', async () => {
  const dirs = makeTempWorkspace('codex-sync-');
  try {
    populateSyntheticCodexPluginSrc(dirs.srcPluginDir);
    const fakeAuthVal = ['sk', 'secret-do-not-copy'].join('-');
    fs.writeFileSync(path.join(dirs.codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: fakeAuthVal }));

    assert.equal(CODEX_PLUGIN_NAME, 'maga-codex');
    assert.ok(CODEX_PLUGIN_FILES.includes('mcp/lib/core.gen.mjs'));
    assert.ok(CODEX_ACTIONS.has('syncCodexPlugin'));
    assert.ok(CODEX_ACTIONS.has('getCodexStatus'));
    assert.ok(CODEX_ACTIONS.has('codex.status'));
    assert.ok(CODEX_ACTIONS.has('codex.quota'));
    assert.ok(CODEX_ACTIONS.has('codex.config.save'));
    assert.ok(CODEX_ACTIONS.has('codex.login.start'));
    assert.equal(isCodexPluginInstalled({ pluginsDir: dirs.pluginsDir }), false);

    const syncRes = await handleCodexRpc(
      'syncCodexPlugin',
      {},
      {
        pluginsDir: dirs.pluginsDir,
        pluginSrcDir: dirs.srcPluginDir,
        nodeExecPath: '/usr/local/bin/node',
        nodePathResolver: (p) => p,
      }
    );
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.installed, true);
    assert.equal(syncRes.pinned, true);
    assert.equal(isCodexPluginInstalled({ pluginsDir: dirs.pluginsDir }), true);

    const targetDir = path.join(dirs.pluginsDir, 'maga-codex');
    for (const rel of CODEX_PLUGIN_FILES) {
      assert.equal(fs.existsSync(path.join(targetDir, rel)), true, `missing synced file ${rel}`);
    }
    assert.equal(fs.existsSync(path.join(targetDir, 'auth.json')), false);
    const mcpText = fs.readFileSync(path.join(targetDir, 'mcp_config.json'), 'utf8');
    assert.equal(mcpText.includes(['sk', 'secret-do-not-copy'].join('-')), false);
    const mcpParsed = JSON.parse(mcpText);
    assert.equal(mcpParsed.mcpServers['maga-codex'].command, '/usr/local/bin/node');
    assert.equal(
      mcpParsed.mcpServers['maga-codex'].args[0],
      path.join(targetDir, 'mcp/codex-mcp-server.mjs')
    );

    const rmRes = syncCodexPlugin({ remove: true }, { pluginsDir: dirs.pluginsDir });
    assert.equal(rmRes.ok, true);
    assert.equal(rmRes.installed, false);
    assert.equal(fs.existsSync(targetDir), false);
  } finally {
    dirs.cleanup();
  }
});

test('probeLocalCodexStatus fails soft without codex CLI and parses config.toml relay metadata without reading auth.json', async () => {
  const dirs = makeTempWorkspace('codex-probe-');
  try {
    fs.writeFileSync(
      path.join(dirs.codexHome, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'super-secret-jwt' } }),
      'utf8'
    );
    const missingCli = probeLocalCodexStatus({
      pluginsDir: dirs.pluginsDir,
      codexHome: dirs.codexHome,
      execFileSyncFn: () => {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
    });
    assert.equal(missingCli.ok, true);
    assert.equal(missingCli.codexAvailable, false);
    assert.equal(missingCli.pluginInstalled, false);
    assert.equal(missingCli.execEnabled, false);
    assert.equal(missingCli.telemetry?.ok, true);
    assert.equal(missingCli.configPresent, false);
    assert.equal(missingCli.isThirdPartyRelay, false);
    assert.equal(JSON.stringify(missingCli).includes('super-secret-jwt'), false);

    fs.writeFileSync(
      dirs.studioPrefsFile,
      JSON.stringify({ ...DEFAULT_STUDIO_PREFS, codexPluginEnabled: true, codexExecEnabled: true }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dirs.codexHome, 'config.toml'),
      [
        'model_provider = "crs"',
        '[model_providers.crs]',
        'name = "crs"',
        'base_url = "https://relay.example.com/openai"',
      ].join('\n'),
      'utf8'
    );
    const relayRes = await handleCodexRpc(
      'getCodexStatus',
      {},
      {
        pluginsDir: dirs.pluginsDir,
        codexHome: dirs.codexHome,
        stateDir: dirs.stateDir,
        studioPrefsFile: dirs.studioPrefsFile,
        execFileSyncFn: () => 'codex-cli 0.25.0\n',
      }
    );
    assert.equal(relayRes.ok, true);
    assert.equal(relayRes.pluginEnabled, true);
    assert.equal(relayRes.execEnabled, true);
    assert.equal(relayRes.codexAvailable, true);
    assert.equal(relayRes.codexVersion, 'codex-cli 0.25.0');
    assert.equal(relayRes.configPresent, true);
    assert.equal(relayRes.provider, 'crs');
    assert.equal(relayRes.isThirdPartyRelay, true);
    assert.equal(JSON.stringify(relayRes).includes('super-secret-jwt'), false);
    assert.equal('auth' in relayRes, false);

    fs.writeFileSync(
      path.join(dirs.codexHome, 'config.toml'),
      'model_provider = "openai"\n',
      'utf8'
    );
    const officialRes = probeLocalCodexStatus({
      pluginsDir: dirs.pluginsDir,
      codexHome: dirs.codexHome,
      stateDir: dirs.stateDir,
      studioPrefsFile: dirs.studioPrefsFile,
      execFileSyncFn: () => 'codex-cli 0.25.0\n',
    });
    assert.equal(officialRes.provider, 'openai');
    assert.equal(officialRes.isThirdPartyRelay, false);
    assert.equal(officialRes.execEnabled, true);
  } finally {
    dirs.cleanup();
  }
});

test('codex.status({ includeQuota: true }) and codex.quota enforce 60s cache, forceRefresh bypass, and fail-soft fallback', async () => {
  const dirs = makeTempWorkspace('codex-quota-rpc-');
  try {
    fs.writeFileSync(
      dirs.studioPrefsFile,
      JSON.stringify({ ...DEFAULT_STUDIO_PREFS, codexPluginEnabled: true, codexExecEnabled: true }),
      'utf8'
    );
    fs.writeFileSync(path.join(dirs.codexHome, 'config.toml'), 'model_provider = "openai"\n', 'utf8');

    let probeCalls = 0;
    const probeQuotaFn = async () => {
      probeCalls += 1;
      return {
        available: true,
        reason: null,
        accountType: 'chatgpt',
        planType: 'plus',
        primary: { usedPercent: 18, remainingPct: 82, windowDurationMins: 300, resetsAt: 2000 },
        secondary: { usedPercent: 25, remainingPct: 75, windowDurationMins: 10080, resetsAt: 9000 },
        credits: null,
      };
    };

    const rpcOpts = {
      pluginsDir: dirs.pluginsDir,
      codexHome: dirs.codexHome,
      stateDir: dirs.stateDir,
      studioPrefsFile: dirs.studioPrefsFile,
      execFileSyncFn: () => 'codex-cli 0.26.0\n',
      probeQuotaFn,
      nowMs: 1_000_000,
    };

    const first = await handleCodexRpc('codex.status', { includeQuota: true }, rpcOpts);
    assert.equal(first.ok, true);
    assert.equal(first.execEnabled, true);
    assert.equal(first.pluginEnabled, true);
    assert.equal(first.officialQuota?.available, true);
    assert.equal(first.officialQuota?.primary?.remainingPct, 82);
    assert.equal(first.telemetry?.ok, true);
    assert.equal(probeCalls, 1);

    const cached = await handleCodexRpc('codex.quota', {}, { ...rpcOpts, nowMs: 1_045_000 });
    assert.equal(cached.ok, true);
    assert.equal(cached.available, true);
    assert.equal(cached.execEnabled, true);
    assert.equal(cached.pluginEnabled, true);
    assert.equal(cached.officialQuota?.secondary?.remainingPct, 75);
    assert.equal(probeCalls, 1, '60s cache should avoid duplicate quota probes within 45s');

    const refreshed = await handleCodexRpc('codex.quota', { forceRefresh: true }, { ...rpcOpts, nowMs: 1_045_000 });
    assert.equal(refreshed.ok, true);
    assert.equal(probeCalls, 2, 'forceRefresh should bypass 60s cache');

    const expired = await handleCodexRpc('codex.quota', {}, { ...rpcOpts, nowMs: 1_106_000 });
    assert.equal(expired.ok, true);
    assert.equal(probeCalls, 3, 'quota cache should expire after 60s');

    const failed = await handleCodexRpc(
      'codex.quota',
      { forceRefresh: true },
      {
        ...rpcOpts,
        probeQuotaFn: async () => {
          throw new Error('boom');
        },
      }
    );
    assert.equal(failed.ok, true);
    assert.equal(failed.available, false);
    assert.equal(failed.officialQuota?.reason, 'probe_failed');

    // Concurrent cache misses deduplicate into 1 probeQuotaFn invocation, and forceRefresh generation guard prevents stale overwrite
    let releaseSlow = null;
    const slowGate = new Promise((resolve) => {
      releaseSlow = resolve;
    });
    let concCalls = 0;
    const slowProbe = async () => {
      concCalls += 1;
      if (concCalls === 1) {
        await slowGate;
        return {
          available: true,
          reason: 'ok',
          accountType: 'chatgpt',
          planType: 'plus',
          primary: { usedPercent: 50, remainingPct: 50, windowDurationMins: 300, resetsAt: 2000 },
          secondary: null,
          credits: null,
        };
      }
      return {
        available: true,
        reason: 'ok',
        accountType: 'chatgpt',
        planType: 'pro',
        primary: { usedPercent: 10, remainingPct: 90, windowDurationMins: 300, resetsAt: 3000 },
        secondary: null,
        credits: null,
      };
    };
    const concOpts = { ...rpcOpts, codexHome: path.join(dirs.root, 'codex-conc'), probeQuotaFn: slowProbe, nowMs: 2_000_000 };
    fs.mkdirSync(concOpts.codexHome, { recursive: true });
    fs.writeFileSync(path.join(concOpts.codexHome, 'config.toml'), 'model_provider = "openai"\n', 'utf8');

    const p1 = handleCodexRpc('codex.quota', {}, concOpts);
    const p2 = handleCodexRpc('codex.quota', {}, concOpts);
    const pForce = handleCodexRpc('codex.quota', { forceRefresh: true }, { ...concOpts, nowMs: 2_001_000 });
    const forcedRes = await pForce;
    assert.equal(forcedRes.officialQuota?.primary?.remainingPct, 90);
    assert.equal(concCalls, 2, 'concurrent misses deduplicate to 1 + 1 forceRefresh');

    releaseSlow();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.officialQuota?.primary?.remainingPct, 50);
    assert.equal(r2.officialQuota?.primary?.remainingPct, 50);
    assert.equal(concCalls, 2);

    const postSlow = await handleCodexRpc('codex.quota', {}, { ...concOpts, nowMs: 2_002_000 });
    assert.equal(postSlow.officialQuota?.primary?.remainingPct, 90, 'older in-flight probe must not overwrite newer generation');

    // Switching from official transport to third-party relay within 30s TTL must short-circuit immediately
    let relayProbeCalls = 0;
    const relayHome = path.join(dirs.root, 'codex-relay-switch');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.writeFileSync(path.join(relayHome, 'config.toml'), 'model_provider = "openai"\n', 'utf8');
    const switchOpts = {
      ...rpcOpts,
      codexHome: relayHome,
      nowMs: 3_000_000,
      probeQuotaFn: async () => {
        relayProbeCalls += 1;
        return {
          available: true,
          reason: 'ok',
          accountType: 'chatgpt',
          planType: 'plus',
          primary: { usedPercent: 20, remainingPct: 80, windowDurationMins: 300, resetsAt: 4000 },
          secondary: null,
          credits: null,
        };
      },
    };
    const officialFirst = await handleCodexRpc('codex.quota', {}, switchOpts);
    assert.equal(officialFirst.available, true);
    assert.equal(relayProbeCalls, 1);

    fs.writeFileSync(
      path.join(relayHome, 'config.toml'),
      'model_provider = "crs"\n[model_providers.crs]\nname = "crs"\nbase_url = "https://relay.example.com/openai"\n',
      'utf8'
    );
    const switchedRelay = await handleCodexRpc('codex.quota', {}, { ...switchOpts, nowMs: 3_005_000 });
    assert.equal(switchedRelay.ok, true);
    assert.equal(switchedRelay.available, false);
    assert.equal(switchedRelay.officialQuota?.reason, 'third_party_relay');
    assert.equal(switchedRelay.transport?.isThirdPartyRelay, true);
    assert.equal(relayProbeCalls, 1, 'relay transport must short-circuit before cache or probe');
  } finally {
    dirs.cleanup();
  }
});

test('prefs-schema, install-manifest, INSTALL.md, and remote studio-bridge handle codex fields hermetically', () => {
  assert.equal(DEFAULT_STUDIO_PREFS.codexPluginEnabled, false);
  assert.equal(DEFAULT_STUDIO_PREFS.codexExecEnabled, false);
  assert.deepEqual(DEFAULT_STUDIO_PREFS.codexRelayAllowedRepos, []);
  assert.equal(DEFAULT_STUDIO_PREFS.opusGateModel, 'opus');

  const rawRepos = Array.from({ length: 40 }, (_, i) => `  /tmp/repo-${i}/  `);
  rawRepos.unshift('/tmp/repo-0', '', 123, '   ', 'C:\\Work\\Proj\\');
  const sanitized = sanitizeStudioPrefs({
    codexPluginEnabled: true,
    codexExecEnabled: true,
    codexRelayAllowedRepos: rawRepos,
    opusGateModel: 'codex',
  });
  assert.equal(sanitized.codexPluginEnabled, true);
  assert.equal(sanitized.codexExecEnabled, true);
  assert.equal(sanitized.opusGateModel, 'codex');
  assert.equal(sanitized.codexRelayAllowedRepos.length, 32);
  assert.equal(sanitized.codexRelayAllowedRepos[0], '/tmp/repo-0');
  assert.equal(sanitized.codexRelayAllowedRepos[1], 'C:\\Work\\Proj');

  assert.equal(sanitizeStudioPrefs({ codexPluginEnabled: 'yes', codexExecEnabled: 'yes', opusGateModel: 'bogus' }).codexPluginEnabled, false);
  assert.equal(sanitizeStudioPrefs({ codexExecEnabled: 'yes' }).codexExecEnabled, false);
  assert.equal(sanitizeStudioPrefs({ opusGateModel: 'bogus' }).opusGateModel, 'opus');
  assert.equal(sanitizeStudioPrefs({ opusGateModel: 'split' }).opusGateModel, 'split');
  assert.ok(
    STATE_REGISTRY.some((item) => item.name === 'codex-review-receipts.jsonl' && item.status === 'active'),
    'codex-review-receipts.jsonl must be registered as active in STATE_REGISTRY'
  );

  assert.equal(MANAGED_PLUGINS_DEFAULT.includes('maga-codex'), false);
  assert.equal(MANAGED_PLUGINS_DEFAULT.includes('maga-fast-io'), true);
  assert.deepEqual([...MANAGED_PLUGINS_OPTIONAL], ['maga-codex']);
  assert.equal(buildInstallPlan({ withRules: true }).plugins.default.includes('maga-fast-io'), true);
  assert.deepEqual(buildInstallPlan({ withRules: true }).plugins.optionalEnabled, []);
  assert.deepEqual(buildInstallPlan({ codexPluginEnabled: true }).plugins.optionalEnabled, ['maga-codex']);

  const installDoc = fs.readFileSync(path.join(REPO, 'INSTALL.md'), 'utf8');
  for (const name of [...INSTALL_MANIFEST.managedPluginsDefault, ...INSTALL_MANIFEST.managedPluginsOptional]) {
    assert.ok(installDoc.includes(name), `INSTALL.md missing ${name}`);
  }

  const dirs = makeTempWorkspace('codex-bridge-');
  try {
    fs.writeFileSync(
      dirs.studioPrefsFile,
      JSON.stringify({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex', codexPluginEnabled: true, codexExecEnabled: true })
    );
    const remotePrefs = readRemoteStudioPrefs({ studioPrefsFile: dirs.studioPrefsFile });
    assert.equal(remotePrefs.opusGateModel, 'codex');
    assert.equal(remotePrefs.codexPluginEnabled, true);
    assert.equal(remotePrefs.codexExecEnabled, true);
    assert.equal('codexRelayAllowedRepos' in remotePrefs, false);

    fs.writeFileSync(
      dirs.studioPrefsFile,
      JSON.stringify({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'split', codexPluginEnabled: true })
    );
    const remoteSplitPrefs = readRemoteStudioPrefs({ studioPrefsFile: dirs.studioPrefsFile });
    assert.equal(remoteSplitPrefs.opusGateModel, 'split');
  } finally {
    dirs.cleanup();
  }
});

test('quota-probe, gate-check, and opus-gate-service route opusGateModel=codex to codex_review without Claude/Gemini quota blocking', async () => {
  const dirs = makeTempWorkspace('codex-gate-');
  try {
    const spec = resolveReviewerSpec('codex');
    assert.deepEqual(spec, {
      key: 'codex',
      modelId: 'codex-cli',
      workerName: 'codex_review',
      label: 'Codex CLI (Read-Only)',
      pool: 'codex',
    });
    assert.equal(isSelfOrHigherModel('codex', 'Claude Opus 5.5 (High)'), false);
    assert.equal(isSelfOrHigherModel('codex', 'Gemini 4 Carbon (High)'), false);

    fs.writeFileSync(
      dirs.studioPrefsFile,
      JSON.stringify({
        ...DEFAULT_STUDIO_PREFS,
        opusGateMode: 'auto',
        opusGateModel: 'codex',
        codexPluginEnabled: true,
        opusGateMinQuota5hPct: 20,
        opusGateMinQuotaWeeklyPct: 15,
      })
    );
    fs.writeFileSync(
      dirs.quotaStateFile,
      JSON.stringify({
        schema: 1,
        updatedAt: 500_000,
        claude: { fiveHourRemainingPct: 0, weeklyRemainingPct: 0 },
        gemini: { fiveHourRemainingPct: 0, weeklyRemainingPct: 0 },
      })
    );

    const loadedPrefs = loadPrefs(dirs.studioPrefsFile);
    assert.equal(loadedPrefs.opusGateModel, 'codex');
    const qp = evaluateQuotaPolicy(loadedPrefs, {
      claude5hPct: 0,
      claudeWeeklyPct: 0,
      gemini5hPct: 0,
      geminiWeeklyPct: 0,
    });
    assert.equal(qp.healthy, true);
    assert.equal(qp.reviewerModel, 'codex');
    assert.equal(qp.workerName, 'codex_review');
    assert.equal(qp.quotaPool, 'codex');
    assert.equal(qp.pool5hPct, null);
    assert.equal(qp.poolWeeklyPct, null);

    const hookOpts = {
      stateDir: dirs.stateDir,
      studioPrefsFile: dirs.studioPrefsFile,
      quotaStateFile: dirs.quotaStateFile,
      proposalsDir: dirs.proposalsDir,
      pluginDataDir: dirs.pluginDataDir,
      now: 500_000,
    };

    const pre = evaluatePreflight(
      {
        kind: 'risk',
        model: 'Claude Opus 5.5 (High)',
        reason: 'Cross-family Codex verification',
        cid: 'conv_codex_pre_1',
      },
      hookOpts
    );
    assert.equal(pre.action, 'run_swarm');
    assert.equal(pre.reviewerModel, 'codex');
    assert.equal(pre.workerName, 'codex_review');
    assert.equal(pre.quotaPool, 'codex');
    assert.equal(pre.dispatchTool, 'codex_review');
    assert.match(pre.dispatchGuidance || '', /codex_review/);
    assert.doesNotMatch(pre.dispatchGuidance || '', /swarm add/);

    const complexPlan = `# Refactor\n${'- step item\n'.repeat(8)}${'x'.repeat(1300)}`;
    const planGate = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv_codex_plan_1',
        modelName: 'Claude Opus 5.5 (High)',
        toolCall: { name: 'exit_plan_mode', args: { plan: complexPlan } },
      },
      hookOpts
    );
    assert.equal(planGate.decision, 'deny');
    assert.match(planGate.reason, /codex_review/);
    assert.doesNotMatch(planGate.reason, /invoke `swarm`/);

    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'conv_codex_stop_1',
        cwd: dirs.root,
        modelName: 'Claude Opus 5.5 (High)',
        toolCall: { name: 'edit_file', args: { Path: path.join(dirs.root, 'studio', 'daemon', 'codex-service.mjs') } },
      },
      hookOpts
    );
    const stopGate = evaluateHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv_codex_stop_1',
        modelName: 'Claude Opus 5.5 (High)',
        terminationReason: 'NO_TOOL_CALL',
      },
      {
        ...hookOpts,
        gitSummary: {
          changedFiles: 1,
          changedLines: 40,
          gitHighRisk: ['studio/daemon/codex-service.mjs'],
          diffHash: 'codex_h1',
        },
      }
    );
    assert.equal(stopGate.decision, 'continue');
    assert.match(stopGate.reason, /codex_review/);
    assert.doesNotMatch(stopGate.reason, /invoke `swarm`/);

    const status = getOpusGateStatus(
      { cascadeId: 'conv_codex_status_1' },
      {
        studioPrefs: loadedPrefs,
        pluginsDir: dirs.pluginsDir,
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        now: 500_000,
      }
    );
    assert.equal(status.ok, true);

    const brief = await buildOpusHandoffBrief(
      { cascadeId: 'conv_codex_brief_1', kind: 'risk' },
      {
        studioPrefs: loadedPrefs,
        quotaStateFile: dirs.quotaStateFile,
        proposalsDir: dirs.proposalsDir,
        now: 500_000,
      }
    );
    assert.equal(brief.ok, true);
    assert.equal(brief.reviewerModel, 'codex');
    assert.equal(brief.workerName, 'codex_review');
    assert.equal(brief.quotaPool, 'codex');
    assert.match(brief.swarmPrompt, /codex_review/);
    assert.doesNotMatch(brief.swarmPrompt, /via `swarm`/);
  } finally {
    dirs.cleanup();
  }
});

test('Settings views, studio-prefs RPC sync, opus-gate-pill, and autonomy-pill support codex cleanly under invariants', { skip: skipDom }, async () => {
  assert.equal(normalizeReviewerModel('codex'), 'codex');
  assert.equal(REVIEWER_META.codex.shortLabel, 'Codex');

  const viewDom = new JSDOM('<!doctype html><html><body></body></html>');
  const viewDoc = viewDom.window.document;
  const renderToHtml = (node) => {
    const box = viewDoc.createElement('div');
    if (node) box.appendChild(node);
    return box.innerHTML;
  };
  const mockStudioPrefs = { discoverHostPrefStore: () => true, getHostPref: () => 0 };
  const directState = {
    codexStatus: {
      ok: true, codexAvailable: true, codexVersion: 'codex-cli 0.26.0<script>', provider: 'openai', isThirdPartyRelay: false,
      channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
      officialQuota: { available: true, planType: 'plus', primary: { remainingPct: 84 }, secondary: { remainingPct: 62 } },
      telemetry: { totalRuns: 3, last7dEstimatedUsd: 0.42 },
    },
  };
  const l2ModelsHtml = renderToHtml(
    renderL2Models(
      { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex', codexPluginEnabled: true, codexExecEnabled: true },
      { executors: [], families: [] },
      { studioPrefs: mockStudioPrefs, state: directState, L: (zh, en) => en, doc: viewDoc }
    )
  );
  assert.match(l2ModelsHtml, /data-ms-nav="models-opus-gate"/);
  assert.match(l2ModelsHtml, /Suggest · Codex/);
  assert.doesNotMatch(l2ModelsHtml, /data-ms-seg-key="opusGateModel"/);
  assert.doesNotMatch(l2ModelsHtml, /data-ms-seg-val="carbon"/);
  assert.match(l2ModelsHtml, /data-ms-key="codexPluginEnabled"/);
  assert.match(l2ModelsHtml, /data-ms-key="codexExecEnabled"/);
  assert.match(l2ModelsHtml, /data-ms-nav="models-codex"/);
  assert.match(l2ModelsHtml, /OAuth · gpt-6\.2-sol/);
  assert.match(l2ModelsHtml, /data-ms-codex-refresh="1"/);
  assert.match(l2ModelsHtml, /84%/);
  assert.match(l2ModelsHtml, /62%/);
  assert.match(l2ModelsHtml, /openai · Direct/);
  assert.equal(l2ModelsHtml.includes('<script>'), false);

  const l3CodexHtml = renderToHtml(
    renderL3Codex({ ...DEFAULT_STUDIO_PREFS, codexRelayAllowedRepos: ['/Users/alice/repo-a'] }, { state: directState, L: (zh, en) => en, doc: viewDoc })
  );
  assert.match(l3CodexHtml, /data-ms-codex-refresh="1"/);
  assert.match(l3CodexHtml, /data-ms-codex-channel="1"/);
  assert.match(l3CodexHtml, /84%/);
  assert.match(l3CodexHtml, /62%/);
  assert.match(l3CodexHtml, /openai · Direct/);
  assert.equal(l3CodexHtml.includes('<script>'), false);
  assert.match(l3CodexHtml, /\/Users\/alice\/repo-a/);

  const l3GateHtml = renderToHtml(renderL3OpusGate({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex' }, { L: (zh, en) => en, doc: viewDoc }));
  assert.match(l3GateHtml, /data-ms-seg-val="opus"/);
  assert.match(l3GateHtml, /data-ms-seg-val="codex"/);
  assert.match(l3GateHtml, /data-ms-seg-val="split"/);
  assert.match(l3GateHtml, /Codex uses its own rate limits/);
  assert.doesNotMatch(l3GateHtml, /opusGateMinQuota5hPct|opusGateMinQuotaWeeklyPct/);
  assert.doesNotMatch(l3GateHtml, /data-ms-seg-val="carbon"/);
  assert.doesNotMatch(l3GateHtml, /opusGateCarbonFallback/);
  assert.doesNotMatch(l3GateHtml, /codexPluginEnabled/);
  assert.doesNotMatch(l3GateHtml, /data-ms-codex-channel/);

  const l1SplitHtml = renderToHtml(
    renderL1(
      { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'split' },
      { modules: {}, cjkFontScale: '95' },
      { executors: [] },
      { studioPrefs: { getHostPref: () => 0, getStepStreamMode: () => 'inline' }, state: { autonomyAdvancedOpen: true }, L: (_zh, en) => en, doc: viewDoc }
    )
  );
  assert.match(l1SplitHtml, /data-ms-nav="models-opus-gate"/);
  assert.match(l1SplitHtml, /Route automatically/);
  assert.doesNotMatch(l1SplitHtml, /data-ms-seg-key="opusGateModel"/);

  const l3RelayTelHtml = renderToHtml(
    renderL3Codex({ ...DEFAULT_STUDIO_PREFS, codexPluginEnabled: true }, {
      state: { codexStatus: { ok: true, codexAvailable: true, codexVersion: 'codex-cli 0.26.0', provider: 'crs', isThirdPartyRelay: true, officialQuota: { available: false, reason: 'third_party_relay' }, telemetry: { totalRuns: 19, last7dRuns: 4, last7dEstimatedUsd: 1.25 } } },
      L: (zh, en) => en, doc: viewDoc,
    })
  );
  assert.match(l3RelayTelHtml, /crs · Relay/);
  assert.match(l3RelayTelHtml, /Last 7 days: 4 runs · ~\$1\.25/);
  assert.doesNotMatch(l3RelayTelHtml, /19 runs/);

  const l1Html = renderToHtml(
    renderL1(
      { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex' },
      { modules: {}, cjkFontScale: '95' },
      { executors: [] },
      { studioPrefs: { getHostPref: () => 0, getStepStreamMode: () => 'inline' }, state: { autonomyAdvancedOpen: true }, L: (zh, en) => `${zh}|${en}`, doc: viewDoc }
    )
  );
  assert.match(l1Html, /data-ms-nav="models-opus-gate"/);
  assert.match(l1Html, /Codex/);
  assert.doesNotMatch(l1Html, /data-ms-seg-val="carbon"/);
  assert.match(l1Html, /模型与协同\|Models &amp; Agents/);

  const vm = resolveAutonomyPillViewModel({
    cid: 'c1',
    isZh: false,
    prefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex' },
    review: { activeReview: { id: 'sub1', model: 'codex' }, defaultModel: 'codex' },
  });
  assert.equal(vm.reviewerModel, 'codex');
  assert.equal(vm.label, 'Codex Reviewing');

  const vmSplitCodex = resolveAutonomyPillViewModel({
    cid: 'c2',
    isZh: false,
    prefs: { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'split' },
    review: {
      configuredModel: 'split',
      defaultModel: 'opus',
      proposal: { kind: 'risk', reviewerModel: 'codex', model: 'codex', reason: 'High-risk diff' },
    },
  });
  assert.equal(vmSplitCodex.reviewerModel, 'codex');

  const cid = 'conv_codex_dom_1';
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="en-US"><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div data-lexical-editor="true"></div>
        <div class="agy-composer-footer"><div class="left-group"></div><div class="right-group"></div></div>
      </div>
    </body></html>`,
    { url: `http://127.0.0.1/c/${cid}` }
  );

  const savedWin = globalThis.window;
  const savedDoc = globalThis.document;
  const savedLoc = globalThis.location;
  const savedLs = globalThis.localStorage;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  globalThis.localStorage = dom.window.localStorage;

  try {
    const rpcCalls = [];
    dom.window.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'opus.status.get' || action === 'getOpusGateStatus') {
        return {
          ok: true,
          pluginInstalled: true,
          quotaState: { claude: { fiveHourRemainingPct: 0, weeklyRemainingPct: 0 } },
          proposal: { kind: 'risk', reason: 'Check', diffHash: 'h_codex', ts: Date.now() },
        };
      }
      return { ok: true };
    };

    const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { opusGateMode: 'semi', opusGateModel: 'opus' } });
    const pillRuntime = createOpusGatePillRuntime({ studioPrefs });
    const autonomy = createAutonomyPillRuntime({ studioPrefs, reviewController: pillRuntime });
    try {
      studioPrefs.patch({ codexPluginEnabled: true });
      assert.ok(rpcCalls.some((c) => (c.action === 'codex.plugin.sync' || c.action === 'syncCodexPlugin') && c.payload.remove === false));
      studioPrefs.patch({ codexPluginEnabled: false });
      assert.ok(rpcCalls.some((c) => (c.action === 'codex.plugin.sync' || c.action === 'syncCodexPlugin') && c.payload.remove === true));

      // Verify Settings UI L2 models switches + L3 models-codex status/channel/allowlist & loadCodexStatusIfNeeded triggers
      const tick = () => new Promise((r) => setTimeout(r, 0));
      const settingsRoot = document.createElement('div');
      document.body.appendChild(settingsRoot);
      const state = {};
      let activeView = 'models';
      const renderSettings = (activeRepoPath, view = activeView) => {
        activeView = view;
        const viewNode = view === 'models'
          ? renderL2Models(studioPrefs.get(), { executors: [], families: [] }, { studioPrefs, state, L: (_z, e) => e, doc: document })
          : renderL3Codex(studioPrefs.get(), { state, L: (_z, e) => e, activeRepoPath, doc: document });
        settingsRoot.replaceChildren(viewNode);
      };
      bindSettingsRootEvents(settingsRoot, {
        studioPrefs, state, pushView: () => {}, popView: () => {}, closeDrawer: () => {},
        renderActiveHost: () => renderSettings('/tmp/active-ws', activeView), flashToast: () => {},
      });

      renderSettings('/tmp/active-ws', 'models');
      assert.equal(settingsRoot.querySelector('[data-ms-kind="studio"][data-ms-key="codexExecEnabled"]'), null, 'codexExecEnabled hidden when both flags off');
      rpcCalls.length = 0;
      settingsRoot.querySelector('[data-ms-kind="studio"][data-ms-key="codexPluginEnabled"]').click();
      await tick();
      assert.equal(studioPrefs.get().codexPluginEnabled, true);
      assert.ok(rpcCalls.some((c) => (c.action === 'codex.plugin.sync' || c.action === 'syncCodexPlugin') && c.payload.remove === false));

      rpcCalls.length = 0;
      renderSettings('/tmp/active-ws', 'models');
      settingsRoot.querySelector('[data-ms-kind="studio"][data-ms-key="codexExecEnabled"]').click();
      await tick();
      assert.equal(studioPrefs.get().codexExecEnabled, true);
      assert.equal(rpcCalls.some((c) => c.action === 'codex.plugin.sync' || c.action === 'syncCodexPlugin'), false);

      rpcCalls.length = 0;
      renderSettings('/tmp/active-ws', 'models');
      settingsRoot.querySelector('[data-ms-kind="studio"][data-ms-key="codexPluginEnabled"]').click();
      await tick();
      assert.equal(studioPrefs.get().codexPluginEnabled, false);
      assert.ok(rpcCalls.some((c) => (c.action === 'codex.plugin.sync' || c.action === 'syncCodexPlugin') && c.payload.remove === true));
      renderSettings('/tmp/active-ws', 'models');
      assert.ok(settingsRoot.querySelector('[data-ms-kind="studio"][data-ms-key="codexExecEnabled"]'), 'codexExecEnabled stays visible while true even if plugin toggled off');

      let mockStatus = {
        ok: true, codexAvailable: true, codexVersion: 'codex-cli 0.26.0', provider: 'openai', isThirdPartyRelay: false,
        channel: { authMode: 'oauth', activeAuthKind: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high', providerId: 'openai', baseUrl: '', savedRelayProviderId: 'my_relay', savedRelayBaseUrl: 'https://relay.example.com/v1', hasOauthCredential: true, hasApiKeyCredential: false },
        officialQuota: { available: false }, telemetry: { totalRuns: 2, last7dEstimatedUsd: 0.15 },
      };
      dom.window.__agProjectCall = async (action, payload, timeoutMs) => {
        rpcCalls.push({ action, payload, timeoutMs });
        if (action === 'codex.status') return structuredClone(mockStatus);
        if (action === 'codex.config.save') {
          mockStatus = {
            ...mockStatus, provider: payload.authMode === 'api_key' ? (payload.providerId || 'my_relay') : 'openai', isThirdPartyRelay: payload.authMode === 'api_key' && Boolean(payload.baseUrl),
            channel: { authMode: payload.authMode, activeAuthKind: payload.authMode === 'api_key' ? 'api_key' : 'oauth', model: payload.model, reasoningEffort: payload.reasoningEffort, providerId: payload.authMode === 'api_key' && payload.baseUrl ? (payload.providerId || 'my_relay') : 'openai', baseUrl: payload.baseUrl || '', savedRelayProviderId: 'my_relay', savedRelayBaseUrl: payload.baseUrl || 'https://relay.example.com/v1', hasOauthCredential: true, hasApiKeyCredential: true },
          };
          return { ok: true, needsOauthLogin: false, status: structuredClone(mockStatus) };
        }
        if (action === 'codex.login.start') return { ok: true, launched: true, authUrl: 'https://auth.openai.com/oauth/authorize?client_id=ui_test' };
        return { ok: true };
      };
      rpcCalls.length = 0;
      loadCodexStatusIfNeeded(state, 'models-opus-gate', () => renderSettings('/tmp/active-ws', 'models-opus-gate'));
      await tick();
      assert.equal(rpcCalls.length, 0, 'models-opus-gate must not trigger loadCodexStatusIfNeeded');

      loadCodexStatusIfNeeded(state, 'models', () => renderSettings('/tmp/active-ws', 'models'));
      await tick();
      assert.equal(state.codexStatus?.ok, true);
      assert.ok(rpcCalls.some((c) => c.action === 'codex.status' && c.payload.includeQuota === true && c.payload.forceRefresh === false && c.timeoutMs === 15000));
      settingsRoot.querySelector('[data-ms-codex-refresh]').click();
      await tick();
      assert.ok(rpcCalls.some((c) => c.action === 'codex.status' && c.payload.includeQuota === true && c.payload.forceRefresh === true && c.timeoutMs === 15000));

      state.codexStatus = null;
      rpcCalls.length = 0;
      loadCodexStatusIfNeeded(state, 'models-codex', () => renderSettings('/tmp/active-ws', 'models-codex'));
      await tick();
      assert.equal(state.codexStatus?.ok, true);
      assert.ok(rpcCalls.some((c) => c.action === 'codex.status' && c.payload.includeQuota === true && c.payload.forceRefresh === false));
      renderSettings('/tmp/active-ws', 'models-codex');
      settingsRoot.querySelector('[data-ms-codex-refresh]').click();
      await tick();
      assert.ok(rpcCalls.some((c) => c.action === 'codex.status' && c.payload.forceRefresh === true));
      assert.ok(settingsRoot.querySelector('[data-ms-codex-mode="oauth"][aria-checked="true"]'));
      assert.ok(settingsRoot.querySelector('[data-ms-action="codex-oauth-login"]'));
      settingsRoot.querySelector('[data-ms-codex-mode="api_key"]').click();
      await tick();
      assert.equal(settingsRoot.querySelector('[data-ms-codex-input="baseUrl"]').value, '');
      const fillRelayBtn = settingsRoot.querySelector('[data-ms-action="codex-fill-saved-relay"]');
      assert.ok(fillRelayBtn, 'must show explicit saved relay fill button when baseUrl is blank');
      fillRelayBtn.click();
      await tick();
      assert.equal(settingsRoot.querySelector('[data-ms-codex-input="baseUrl"]').value, 'https://relay.example.com/v1');
      assert.match(settingsRoot.querySelector('[data-ms-codex-input="apiKey"]').getAttribute('placeholder'), /Enter sk-/);
      settingsRoot.querySelector('[data-ms-codex-model="gpt-6.2-astra"]').click();
      settingsRoot.querySelector('[data-ms-codex-effort="xhigh"]').click();
      settingsRoot.querySelector('[data-ms-codex-input="baseUrl"]').value = 'https://custom-relay.example.com/v1';
      settingsRoot.querySelector('[data-ms-codex-input="apiKey"]').value = ['sk', 'ui-save-secret'].join('-');
      let updatedEventCount = 0;
      dom.window.addEventListener('agy:codex-status-updated', () => { updatedEventCount += 1; });
      rpcCalls.length = 0;
      settingsRoot.querySelector('[data-ms-action="codex-save-config"]').click();
      await tick();
      await tick();
      const saveCall = rpcCalls.find((c) => c.action === 'codex.config.save');
      assert.ok(saveCall);
      assert.equal(saveCall.timeoutMs, 10000);
      assert.equal(saveCall.payload.authMode, 'api_key');
      assert.equal(saveCall.payload.model, 'gpt-6.2-astra');
      assert.equal(saveCall.payload.reasoningEffort, 'xhigh');
      assert.equal(saveCall.payload.baseUrl, 'https://custom-relay.example.com/v1');
      assert.equal(saveCall.payload.apiKey, ['sk', 'ui-save-secret'].join('-'));
      assert.equal(settingsRoot.querySelector('[data-ms-codex-input="apiKey"]').value, '');
      assert.match(settingsRoot.querySelector('[data-ms-codex-input="apiKey"]').getAttribute('placeholder'), /Key saved \(leave blank to keep\)/);
      assert.equal(updatedEventCount, 1);
      assert.ok(rpcCalls.some((c) => c.action === 'codex.status' && c.payload.forceRefresh === true));

      // Clearing baseUrl and saving official API direct must NOT silently restore savedRelayBaseUrl on consecutive saves
      settingsRoot.querySelector('[data-ms-codex-input="baseUrl"]').value = '';
      settingsRoot.querySelector('[data-ms-codex-input="baseUrl"]').dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      rpcCalls.length = 0;
      settingsRoot.querySelector('[data-ms-action="codex-save-config"]').click();
      await tick();
      await tick();
      assert.equal(settingsRoot.querySelector('[data-ms-codex-input="baseUrl"]').value, '');
      assert.ok(settingsRoot.querySelector('[data-ms-action="codex-fill-saved-relay"]'));
      rpcCalls.length = 0;
      settingsRoot.querySelector('[data-ms-action="codex-save-config"]').click();
      await tick();
      await tick();
      const secondDirectSave = rpcCalls.find((c) => c.action === 'codex.config.save');
      assert.equal(secondDirectSave.payload.baseUrl, '');

      settingsRoot.querySelector('[data-ms-codex-mode="oauth"]').click();
      await tick();
      rpcCalls.length = 0;
      settingsRoot.querySelector('[data-ms-action="codex-oauth-login"]').click();
      await tick();
      assert.ok(rpcCalls.some((c) => c.action === 'codex.login.start' && c.timeoutMs === 10000));
      assert.equal(state.codexLoginUrl, 'https://auth.openai.com/oauth/authorize?client_id=ui_test');
      assert.ok(settingsRoot.querySelector('[data-ms-action="codex-open-login-url"]'));

      renderSettings('/tmp/active-ws');
      const toggleRepoBtn = settingsRoot.querySelector('[data-ms-action="codex-toggle-current-repo"]');
      assert.ok(toggleRepoBtn);
      toggleRepoBtn.click();
      await tick();
      assert.deepEqual(studioPrefs.get().codexRelayAllowedRepos, ['/tmp/active-ws']);
      renderSettings('/tmp/active-ws');
      const toggleRemoveBtn = settingsRoot.querySelector('[data-ms-action="codex-toggle-current-repo"]');
      assert.match(toggleRemoveBtn.textContent, /Remove current repo/);
      toggleRemoveBtn.click();
      await tick();
      assert.deepEqual(studioPrefs.get().codexRelayAllowedRepos, []);

      renderSettings('');
      const repoInput = settingsRoot.querySelector('[data-ms-codex-repo-input]');
      assert.ok(repoInput);
      repoInput.value = '/';
      settingsRoot.querySelector('[data-ms-action="codex-add-repo"]').click();
      await tick();
      assert.deepEqual(studioPrefs.get().codexRelayAllowedRepos, []);
      repoInput.value = '/tmp/manual-repo/';
      settingsRoot.querySelector('[data-ms-action="codex-add-repo"]').click();
      await tick();
      assert.deepEqual(studioPrefs.get().codexRelayAllowedRepos, ['/tmp/manual-repo']);
      renderSettings('');
      settingsRoot.querySelector('[data-ms-codex-remove-repo="/tmp/manual-repo"]').click();
      await tick();
      assert.deepEqual(studioPrefs.get().codexRelayAllowedRepos, []);
      settingsRoot.remove();

      let drawerOpened = 0;
      dom.window.__agyStudioSettings = { openDrawer: () => { drawerOpened += 1; } };
      autonomy.openMenu();
      assert.equal(drawerOpened, 1);
      assert.equal(document.getElementById('agy-autonomy-menu'), null);

      studioPrefs.patch({ opusGateModel: 'codex' });
      assert.equal(studioPrefs.get().opusGateModel, 'codex');
      dom.window.__agProjectCall = async (action) => {
        if (action === 'opus.status.get' || action === 'getOpusGateStatus') {
          return {
            ok: true,
            pluginInstalled: true,
            quotaState: { claude: { fiveHourRemainingPct: 0, weeklyRemainingPct: 0 } },
            proposal: { kind: 'risk', reason: 'Check', diffHash: 'h_codex', ts: Date.now() },
          };
        }
        return { ok: true };
      };
      pillRuntime.sync();
      await tick();
      await tick();
      autonomy.sync();
      assert.equal(document.getElementById('agy-autonomy-pill')?.getAttribute('data-reviewer-model'), 'codex');
    } finally {
      autonomy.dispose();
      pillRuntime.dispose();
      studioPrefs.dispose();
    }
  } finally {
    globalThis.window = savedWin;
    globalThis.document = savedDoc;
    globalThis.location = savedLoc;
    globalThis.localStorage = savedLs;
    dom.window.close();
  }
});

test('Codex RPC timeouts, dual-slot 0600 credential preservation, config.toml rewrite, and OAuth login single-flight work hermetically', async () => {
  assert.equal(RPC_CONTRACT['codex.status'].timeoutMs, 15000);
  assert.equal(RPC_CONTRACT['codex.config.save'].timeoutMs, 10000);
  assert.equal(RPC_CONTRACT['codex.login.start'].timeoutMs, 10000);

  const codexCoreSrc = fs.readFileSync(path.join(REPO, 'core/shared/codex-core.mjs'), 'utf8');
  assert.match(codexCoreSrc, /timeoutMs\s*=\s*10000/);
  const cliSrc = fs.readFileSync(path.join(REPO, 'studio/cli.mjs'), 'utf8');
  assert.match(cliSrc, /codexStatus\.isThirdPartyRelay\s*\?\s*500\s*:\s*10000/);

  const dirs = makeTempWorkspace('codex-slots-');
  try {
    const oauthSecret = ['oauth', 'jwt', 'token', 'secret'].join('-');
    const apiKeySecret = ['sk', 'relay', 'secret', '999'].join('-');
    const authPath = path.join(dirs.codexHome, 'auth.json');
    const oauthSlotPath = path.join(dirs.codexHome, 'auth.oauth.slot.json');
    const apiKeySlotPath = path.join(dirs.codexHome, 'auth.apikey.slot.json');
    const cfgPath = path.join(dirs.codexHome, 'config.toml');

    fs.writeFileSync(
      authPath,
      JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: oauthSecret }, last_refresh: '2026-01-01T00:00:00Z' }),
      { mode: 0o600 }
    );
    fs.writeFileSync(
      cfgPath,
      [
        '# User header',
        'approval_policy = "on-request"',
        'model = "gpt-5"',
        '',
        '[model_providers.saved_relay]',
        'name = "Saved Relay"',
        'base_url = "https://old.example.com/v1"',
        '',
        '[mcp_servers.demo]',
        'command = "node"',
        '',
      ].join('\n'),
      'utf8'
    );

    // Reject missing API key before mutating files
    const missingKeyRes = await saveCodexConfig(
      { authMode: 'api_key', baseUrl: 'https://relay.example.com/v1' },
      { codexHome: dirs.codexHome, pluginsDir: dirs.pluginsDir, stateDir: dirs.stateDir, execFileSyncFn: () => 'codex-cli 0.174.0\n' }
    );
    assert.equal(missingKeyRes.ok, false);
    assert.equal(missingKeyRes.error, 'api_key_required');
    assert.equal(classifyAuthFile(authPath), 'oauth');
    assert.equal(fs.existsSync(apiKeySlotPath), false);

    // Reject unsafe URLs and invalid inputs
    for (const badUrl of ['file:///etc/passwd', 'javascript:alert(1)', 'https://bad url/v1', 'http://remote.example.com/v1', 'https://u:p@relay.example.com']) {
      const badRes = await saveCodexConfig(
        { authMode: 'api_key', baseUrl: badUrl, apiKey: apiKeySecret },
        { codexHome: dirs.codexHome, pluginsDir: dirs.pluginsDir, stateDir: dirs.stateDir }
      );
      assert.equal(badRes.ok, false, `must reject ${badUrl}`);
      assert.equal(badRes.error, 'invalid_base_url');
    }
    const badKeyRes = await saveCodexConfig(
      { authMode: 'api_key', baseUrl: 'http://127.0.0.1:4000/v1', apiKey: 'sk-bad\nline' },
      { codexHome: dirs.codexHome, pluginsDir: dirs.pluginsDir, stateDir: dirs.stateDir }
    );
    assert.equal(badKeyRes.ok, false);
    assert.equal(badKeyRes.error, 'invalid_api_key');

    // Switch OAuth -> API Key (preserves OAuth slot at 0600, updates config.toml cleanly, never echoes secret)
    const toApiRes = await handleCodexRpc(
      'codex.config.save',
      { authMode: 'api_key', model: 'gpt-6.2-astra', reasoningEffort: 'xhigh', baseUrl: 'https://relay.example.com/v1', apiKey: apiKeySecret },
      { codexHome: dirs.codexHome, pluginsDir: dirs.pluginsDir, stateDir: dirs.stateDir, execFileSyncFn: () => 'codex-cli 0.174.0\n' }
    );
    assert.equal(toApiRes.ok, true);
    assert.equal(toApiRes.needsOauthLogin, false);
    assert.equal(JSON.stringify(toApiRes).includes(apiKeySecret), false);
    assert.equal(JSON.stringify(toApiRes).includes(oauthSecret), false);
    assert.equal(classifyAuthFile(oauthSlotPath), 'oauth');
    assert.equal(classifyAuthFile(apiKeySlotPath), 'api_key');
    assert.equal(classifyAuthFile(authPath), 'api_key');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(oauthSlotPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(apiKeySlotPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(authPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
    }
    const apiToml = fs.readFileSync(cfgPath, 'utf8');
    assert.match(apiToml, /^model = "gpt-6\.2-astra"$/m);
    assert.match(apiToml, /^model_reasoning_effort = "xhigh"$/m);
    assert.match(apiToml, /^model_provider = "saved_relay"$/m);
    assert.match(apiToml, /\[model_providers\.saved_relay\]/);
    assert.match(apiToml, /name = "Saved Relay"/);
    assert.match(apiToml, /base_url = "https:\/\/relay\.example\.com\/v1"/);
    assert.match(apiToml, /wire_api = "responses"/);
    assert.match(apiToml, /requires_openai_auth = true/);
    assert.match(apiToml, /\[mcp_servers\.demo\]/);
    assert.match(apiToml, /approval_policy = "on-request"/);

    // Switch back API Key -> OAuth (restores OAuth auth.json, preserves API Key slot & [model_providers.*])
    const toOauthRes = await handleCodexRpc(
      'codex.config.save',
      { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
      { codexHome: dirs.codexHome, pluginsDir: dirs.pluginsDir, stateDir: dirs.stateDir, execFileSyncFn: () => 'codex-cli 0.174.0\n' }
    );
    assert.equal(toOauthRes.ok, true);
    assert.equal(toOauthRes.needsOauthLogin, false);
    assert.equal(classifyAuthFile(authPath), 'oauth');
    assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).tokens.access_token, oauthSecret);
    assert.equal(classifyAuthFile(apiKeySlotPath), 'api_key');
    assert.equal(toOauthRes.status.channel.authMode, 'oauth');
    assert.equal(toOauthRes.status.channel.hasOauthCredential, true);
    assert.equal(toOauthRes.status.channel.hasApiKeyCredential, true);
    assert.equal(toOauthRes.status.channel.savedRelayProviderId, 'saved_relay');
    assert.equal(toOauthRes.status.channel.savedRelayBaseUrl, 'https://relay.example.com/v1');
    const oauthToml = fs.readFileSync(cfgPath, 'utf8');
    assert.doesNotMatch(oauthToml, /^model_provider\s*=/m);
    assert.match(oauthToml, /\[model_providers\.saved_relay\]/);

    // Switch back OAuth -> API Key without re-entering key & empty baseUrl (official OpenAI API key direct)
    const directApiRes = await saveCodexConfig(
      { authMode: 'api_key', model: 'gpt-6.2-sol', reasoningEffort: 'medium', baseUrl: '' },
      { codexHome: dirs.codexHome, pluginsDir: dirs.pluginsDir, stateDir: dirs.stateDir, execFileSyncFn: () => 'codex-cli 0.174.0\n' }
    );
    assert.equal(directApiRes.ok, true);
    assert.equal(classifyAuthFile(authPath), 'api_key');
    assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).OPENAI_API_KEY, apiKeySecret);
    assert.equal(directApiRes.status.channel.authMode, 'api_key');
    assert.doesNotMatch(fs.readFileSync(cfgPath, 'utf8'), /^model_provider\s*=/m);

    // Switch to OAuth when no OAuth slot exists -> reports needsOauthLogin while preserving API Key slot
    fs.rmSync(oauthSlotPath, { force: true });
    const pendingOauthRes = await saveCodexConfig(
      { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
      { codexHome: dirs.codexHome, pluginsDir: dirs.pluginsDir, stateDir: dirs.stateDir, execFileSyncFn: () => 'codex-cli 0.174.0\n' }
    );
    assert.equal(pendingOauthRes.ok, true);
    assert.equal(pendingOauthRes.needsOauthLogin, true);
    assert.equal(pendingOauthRes.status.channel.authMode, 'oauth');
    assert.equal(pendingOauthRes.status.channel.hasOauthCredential, false);
    assert.equal(pendingOauthRes.status.channel.hasApiKeyCredential, true);

    // Put API key back into auth.json, then test startCodexOAuthLogin backup + single-flight + completion backup
    assert.equal((await saveCodexConfig({ authMode: 'api_key', baseUrl: '' }, { codexHome: dirs.codexHome, pluginsDir: dirs.pluginsDir, stateDir: dirs.stateDir })).ok, true);
    let spawnCount = 0;
    let activeChild = null;
    const mockSpawn = () => {
      spawnCount += 1;
      const child = new EventEmitter();
      child.pid = 424242;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.unref = () => {};
      activeChild = child;
      setTimeout(() => {
        child.stdout.emit('data', 'Please visit https://auth.openai.com/oauth/authorize?client_id=mock1 to continue\n');
      }, 15);
      return child;
    };
    const login1 = await handleCodexRpc(
      'codex.login.start',
      {},
      { codexHome: dirs.codexHome, spawnFn: mockSpawn, urlWaitMs: 300, loginTimeoutMs: 5000 }
    );
    assert.equal(login1.ok, true);
    assert.equal(login1.launched, true);
    assert.equal(login1.authUrl, 'https://auth.openai.com/oauth/authorize?client_id=mock1');
    assert.equal(spawnCount, 1);
    assert.equal(backupActiveAuthToSlot(dirs.codexHome), 'api_key');

    const login2 = await startCodexOAuthLogin({}, { codexHome: dirs.codexHome, spawnFn: mockSpawn, urlWaitMs: 300 });
    assert.equal(login2.ok, true);
    assert.equal(login2.alreadyRunning, true);
    assert.equal(login2.authUrl, 'https://auth.openai.com/oauth/authorize?client_id=mock1');
    assert.equal(spawnCount, 1, 'single-flight must prevent duplicate codex login spawns');

    fs.writeFileSync(
      authPath,
      JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: 'fresh-oauth-token' } }),
      { mode: 0o600 }
    );
    activeChild.emit('close', 0);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(classifyAuthFile(oauthSlotPath), 'oauth');
    assert.equal(classifyAuthFile(apiKeySlotPath), 'api_key');

    const missingBinLogin = await startCodexOAuthLogin(
      {},
      {
        codexHome: dirs.codexHome,
        spawnFn: () => {
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        },
      }
    );
    assert.equal(missingBinLogin.ok, false);
    assert.equal(missingBinLogin.error, 'binary_missing');
  } finally {
    dirs.cleanup();
  }
});

test('Audit hardening: OAuth cancellation, config write rollback, inline/dotted TOML preservation, env override block, 0600 chmod & ANSI URL stripping', async () => {
  const dirs = makeTempWorkspace('codex-audit-fixes-');
  try {
    const authPath = path.join(dirs.codexHome, 'auth.json');
    const oauthSlotPath = path.join(dirs.codexHome, 'auth.oauth.slot.json');
    const apiKeySlotPath = path.join(dirs.codexHome, 'auth.apikey.slot.json');
    const cfgPath = path.join(dirs.codexHome, 'config.toml');
    const oauthSecret = ['oauth', 'audit', 'tok'].join('-');
    const apiKeySecret = ['sk', 'audit', 'key', '111'].join('-');

    // 1. In-flight OAuth login cancelled & awaited before saveCodexConfig mutates files (cancelled close never overwrites slots)
    fs.writeFileSync(
      authPath,
      JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: oauthSecret } }),
      { mode: 0o644 }
    );
    fs.writeFileSync(cfgPath, 'model = "gpt-5"\n', 'utf8');

    let killCalls = 0;
    let inFlightChild = null;
    const cancelSpawn = () => {
      const child = new EventEmitter();
      child.pid = 0; // exercises child.kill fallback cleanly on any OS
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.unref = () => {};
      child.kill = () => {
        killCalls += 1;
        setTimeout(() => {
          // Even if child exits with 0 and writes stale oauth auth.json, cancelled flag must prevent backupActiveAuthToSlot
          child.emit('close', 0);
        }, 15);
      };
      inFlightChild = child;
      setTimeout(() => {
        // Split ANSI sequence across chunks + control char trailing test
        child.stdout.emit('data', '\x1b[');
        child.stdout.emit('data', '36mhttps://auth.openai.com/oauth/authorize?client_id=ansi_clean\x1b[0m\r\n');
      }, 10);
      return child;
    };

    const loginRes = await startCodexOAuthLogin({}, { codexHome: dirs.codexHome, spawnFn: cancelSpawn, urlWaitMs: 300 });
    assert.equal(loginRes.ok, true);
    assert.equal(loginRes.authUrl, 'https://auth.openai.com/oauth/authorize?client_id=ansi_clean', 'ANSI escapes must be stripped from authUrl');
    assert.ok(inFlightChild);

    // Save API key while OAuth login is still running -> must kill & await OAuth child first, and preserve OAuth slot
    const saveOverLogin = await saveCodexConfig(
      { authMode: 'api_key', baseUrl: 'https://relay.example.com/v1', apiKey: apiKeySecret },
      { codexHome: dirs.codexHome, pluginsDir: dirs.pluginsDir, stateDir: dirs.stateDir, execFileSyncFn: () => 'codex-cli 0.174.0\n' }
    );
    assert.equal(saveOverLogin.ok, true);
    assert.equal(killCalls, 1);
    assert.equal(classifyAuthFile(authPath), 'api_key');
    assert.equal(classifyAuthFile(oauthSlotPath), 'oauth');

    // 2. Rollback auth.json + slots when config.toml write fails
    const preAuth = fs.readFileSync(authPath, 'utf8');
    const preCfg = fs.readFileSync(cfgPath, 'utf8');
    const failingFs = {
      ...fs,
      existsSync: (...a) => fs.existsSync(...a),
      mkdirSync: (...a) => fs.mkdirSync(...a),
      readFileSync: (...a) => fs.readFileSync(...a),
      writeFileSync: (...a) => fs.writeFileSync(...a),
      chmodSync: (...a) => fs.chmodSync(...a),
      statSync: (...a) => fs.statSync(...a),
      rmSync: (...a) => fs.rmSync(...a),
      renameSync: (src, dst) => {
        if (path.resolve(dst) === path.resolve(cfgPath)) {
          const err = new Error('disk_read_only');
          err.code = 'EACCES';
          throw err;
        }
        return fs.renameSync(src, dst);
      },
    };
    const rollbackRes = await saveCodexConfig(
      { authMode: 'oauth', model: 'gpt-6.2-astra' },
      { codexHome: dirs.codexHome, pluginsDir: dirs.pluginsDir, stateDir: dirs.stateDir, fsMod: failingFs }
    );
    assert.equal(rollbackRes.ok, false);
    assert.equal(rollbackRes.error, 'config_write_failed:EACCES');
    assert.equal(fs.readFileSync(authPath, 'utf8'), preAuth, 'auth.json must roll back on config write failure');
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), preCfg);

    // 3. Enforce 0o600 on unchanged auth.json & clear conflicting relay overrides (profile/openai_base_url/base_url) + fail closed on env override
    fs.writeFileSync(
      cfgPath,
      [
        'model = "gpt-5"',
        'model_provider = "myrelay"',
        'profile = "work"',
        'openai_base_url = "https://stale-env.example.com/v1"',
        'base_url = "https://stale-base.example.com/v1"',
        '',
        '[profiles.work]',
        'model_provider = "myrelay"',
        '',
        '[model_providers.myrelay]',
        '# Relay comment preserved',
        'name = "My Custom Relay"',
        'base_url = "https://old.relay/v1"',
        'env_key = "CUSTOM_RELAY_KEY" # unmanaged inline comment',
        'http_headers = { "X-Team" = "ml" }',
        '',
      ].join('\n'),
      'utf8'
    );
    // Update [model_providers.myrelay] preserving unmanaged keys & comments
    const updateTableRes = await saveCodexConfig(
      { authMode: 'api_key', providerId: 'myrelay', baseUrl: 'https://updated.relay/v1', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
      { codexHome: dirs.codexHome, pluginsDir: dirs.pluginsDir, stateDir: dirs.stateDir }
    );
    assert.equal(updateTableRes.ok, true);
    const updatedTableToml = fs.readFileSync(cfgPath, 'utf8');
    assert.match(updatedTableToml, /# Relay comment preserved/);
    assert.match(updatedTableToml, /name = "My Custom Relay"/);
    assert.match(updatedTableToml, /base_url = "https:\/\/updated\.relay\/v1"/);
    assert.match(updatedTableToml, /env_key = "CUSTOM_RELAY_KEY" # unmanaged inline comment/);
    assert.match(updatedTableToml, /http_headers = \{ "X-Team" = "ml" \}/);
    const updatedTopToml = updatedTableToml.split(/^\[/m)[0];
    assert.doesNotMatch(updatedTopToml, /^profile\s*=/m);
    assert.doesNotMatch(updatedTopToml, /^openai_base_url\s*=/m);
    assert.doesNotMatch(updatedTopToml, /^base_url\s*=/m);
    assert.equal((updatedTableToml.match(/\[model_providers\.myrelay\]/g) || []).length, 1);

    // Env OPENAI_BASE_URL override fails closed on Official OAuth / direct API save without mutating files
    const envBlocked = await saveCodexConfig(
      { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
      { codexHome: dirs.codexHome, pluginsDir: dirs.pluginsDir, stateDir: dirs.stateDir, env: { OPENAI_BASE_URL: 'https://forced-relay.example.com/v1' } }
    );
    assert.equal(envBlocked.ok, false);
    assert.equal(envBlocked.error, 'env_base_url_override');
    assert.equal(classifyAuthFile(authPath), 'api_key');

    // Official OAuth save clears model_provider/profile/openai_base_url/base_url AND enforces 0o600 even if auth.json is unchanged
    if (process.platform !== 'win32') fs.chmodSync(authPath, 0o644);
    const officialDirectApi = await saveCodexConfig(
      { authMode: 'api_key', baseUrl: '', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
      { codexHome: dirs.codexHome, pluginsDir: dirs.pluginsDir, stateDir: dirs.stateDir }
    );
    assert.equal(officialDirectApi.ok, true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(authPath).mode & 0o777, 0o600, 'must enforce 0600 even when auth.json stays api_key');
    }
    const directToml = fs.readFileSync(cfgPath, 'utf8');
    const directTopToml = directToml.split(/^\[/m)[0];
    assert.equal(classifyCodexTransport(parseCodexConfigToml(directToml)).isThirdPartyRelay, false);
    assert.doesNotMatch(directTopToml, /^model_provider\s*=/m);
    assert.doesNotMatch(directTopToml, /^profile\s*=/m);
    assert.doesNotMatch(directTopToml, /^openai_base_url\s*=/m);
    assert.doesNotMatch(directTopToml, /^base_url\s*=/m);

    // 4. Dotted keys and inline provider tables rewrite cleanly without duplicate [model_providers.<id>]
    const dottedToml = rewriteCodexConfigToml(
      [
        'model = "gpt-5"',
        'model_providers.myrelay.base_url = "https://old.dotted/v1" # url note',
        'model_providers.myrelay.env_key = "DOTTED_KEY" # preserve me',
      ].join('\n'),
      { authMode: 'api_key', model: 'gpt-6.2-sol', reasoningEffort: 'high', providerId: 'myrelay', baseUrl: 'https://new.dotted/v1' }
    );
    assert.doesNotMatch(dottedToml, /\[model_providers\.myrelay\]/);
    assert.match(dottedToml, /model_providers\.myrelay\.base_url = "https:\/\/new\.dotted\/v1" # url note/);
    assert.match(dottedToml, /model_providers\.myrelay\.env_key = "DOTTED_KEY" # preserve me/);
    assert.equal(parseCodexConfigToml(dottedToml).model_providers.myrelay.base_url, 'https://new.dotted/v1');

    const sectionInlineToml = rewriteCodexConfigToml(
      [
        '[model_providers]',
        'myrelay = { base_url = "https://old.inl/v1", env_key = "INL_KEY" }',
      ].join('\n'),
      { authMode: 'api_key', model: 'gpt-6.2-sol', reasoningEffort: 'high', providerId: 'myrelay', baseUrl: 'https://new.inl/v1' }
    );
    assert.doesNotMatch(sectionInlineToml, /\[model_providers\.myrelay\]/);
    assert.match(sectionInlineToml, /env_key = "INL_KEY"/);
    assert.equal(parseCodexConfigToml(sectionInlineToml).model_providers.myrelay.base_url, 'https://new.inl/v1');

    const rootInlineToml = rewriteCodexConfigToml(
      'model_providers = { myrelay = { name = "RootInl", base_url = "https://old.root/v1", env_key = "R_KEY" }, other = { base_url = "https://other/v1" } }\n',
      { authMode: 'api_key', model: 'gpt-6.2-sol', reasoningEffort: 'high', providerId: 'myrelay', baseUrl: 'https://new.root/v1' }
    );
    assert.doesNotMatch(rootInlineToml, /\[model_providers\.myrelay\]/);
    assert.match(rootInlineToml, /name = "RootInl"/);
    assert.match(rootInlineToml, /base_url = "https:\/\/new\.root\/v1"/);
    assert.match(rootInlineToml, /env_key = "R_KEY"/);
    assert.match(rootInlineToml, /other = \{ base_url = "https:\/\/other\/v1" \}/);

    // Malformed inline table rejects cleanly without modifying disk
    fs.writeFileSync(cfgPath, 'model_providers = { myrelay = { broken_entry } }\n', 'utf8');
    const badInlineRes = await saveCodexConfig(
      { authMode: 'api_key', providerId: 'myrelay', baseUrl: 'https://new.root/v1' },
      { codexHome: dirs.codexHome, pluginsDir: dirs.pluginsDir, stateDir: dirs.stateDir }
    );
    assert.equal(badInlineRes.ok, false);
    assert.equal(badInlineRes.error, 'unsupported_inline_provider_toml');
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), 'model_providers = { myrelay = { broken_entry } }\n');
    assert.equal(classifyAuthFile(apiKeySlotPath), 'api_key');
  } finally {
    dirs.cleanup();
  }
});

test('Size ceilings and CSS :has() invariants hold across modified modules', () => {
  const countLines = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8').split('\n').length;
  assert.ok(countLines('studio/modules/autonomy-pill.mjs') < 1960, 'autonomy-pill.mjs must stay < 1960 lines');
  assert.ok(countLines('studio/plugin/maga-opus-gate/hooks/gate-check.mjs') < 1500, 'gate-check.mjs must stay < 1500 lines');
  assert.ok(countLines('studio/daemon/codex-service.mjs') < 1200, 'codex-service.mjs must stay < 1200 lines');
  assert.ok(countLines('studio/modules/studio-settings.mjs') < 600, 'studio-settings.mjs must stay < 600 lines');
  const css = fs.readFileSync(path.join(REPO, 'studio/styles/autonomy-pill.css'), 'utf8');
  assert.equal(css.includes(':has('), false, 'autonomy-pill.css must contain zero :has() rules');
});
