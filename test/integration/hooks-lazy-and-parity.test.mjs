import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { evaluateHookEventAsync } from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import { evaluateCompactHookEvent } from '../../studio/plugin/maga-auto-compact/hooks/compact-check.mjs';
import { checkSubagentRunCommandWaitGuard } from '../../studio/plugin/maga-opus-gate/hooks/lib/fleet-p0.mjs';
import { estimateWaitCommandSeconds } from '../../studio/plugin/maga-opus-gate/hooks/lib/wait-estimator.mjs';
import { detectLandingAction } from '../../studio/plugin/maga-opus-gate/hooks/lib/git-landing.mjs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_KILL_GRACE_MS,
  defaultIsPidAlive,
  killProcessTree,
  resolveCodexExecutable,
  resolveCodexSpawnSpec,
} from '../../core/shared/codex-process.mjs';
import {
  PROTECTED_BRANCHES,
  VALID_WORKFLOW_MODES,
  findNearestGitCandidateDir,
  getDefaultStateDir,
  gitExecEnv,
  hasValidLocalGuardrail,
  isForeignRepoForLocalHook,
  isInsideDir,
  readWorkflowPolicy,
  resolveEffectiveProjectPolicy,
  resolveExistingPrefixRealpath,
  resolveGitContext,
  resolveGitContextDetailed,
  resolveLocalHookCommonDirKey,
} from '../../core/shared/git-workflow-core.mjs';
import { reconcileCodexPlugin, isCodexPluginInstalled } from '../../core/daemon/services/codex-service.mjs';
import { buildPinnedHooksJsonForPlugin, formatPinnedHookCommand } from '../../core/daemon/services/plugin-sync.mjs';
import { buildInstallPlan, formatInstallPlanText } from '../../studio/install-manifest.mjs';
import {
  evaluateHookEvent as evaluateAnchorHookEvent,
} from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import { dispatchJsonRpcMessage } from '../../studio/plugin/maga-anchors/mcp/anchors-mcp-server.mjs';
import {
  buildWtCommandHint,
  evaluateHookPayloadDetailed,
  evaluateHookPayloadWithOptions,
  formatWtCliDisplayPath,
} from '../../studio/plugin/maga-git-workflow/hooks/git-guard.mjs';
import { evaluate as evaluateSubagentWait } from '../../studio/plugin/maga-opus-gate/hooks/roles/subagent-wait.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const realpathNative = fs.realpathSync.native || fs.realpathSync;

function makeTempDir(t, prefix) {
  const dir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.local'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', 'app.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

test('anchor-guard.mjs CLI & fast paths run cleanly with zero node:sqlite loads on PreToolUse / PostToolUse / Stop', (t) => {
  const tmp = makeTempDir(t, 'agy-anchor-lazy-');
  const pluginRoot = path.join(tmp, 'maga-anchors');
  const hooksDir = path.join(pluginRoot, 'hooks');
  const libDir = path.join(hooksDir, 'lib');
  const mcpDir = path.join(pluginRoot, 'mcp');
  const stateDir = path.join(tmp, 'state');
  const pluginDataDir = path.join(tmp, 'plugin-data');
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(mcpDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });

  const srcPluginDir = path.join(REPO, 'studio', 'plugin', 'maga-anchors');
  fs.copyFileSync(path.join(srcPluginDir, 'hooks', 'anchor-guard.mjs'), path.join(hooksDir, 'anchor-guard.mjs'));
  fs.copyFileSync(path.join(srcPluginDir, 'hooks', 'lib', 'anchor-paths.mjs'), path.join(libDir, 'anchor-paths.mjs'));
  fs.copyFileSync(path.join(srcPluginDir, 'hooks', 'lib', 'core.gen.mjs'), path.join(libDir, 'core.gen.mjs'));
  fs.copyFileSync(path.join(srcPluginDir, 'hooks', 'lib', 'reanchor.mjs'), path.join(libDir, 'reanchor.mjs'));
  fs.copyFileSync(path.join(srcPluginDir, 'hooks', 'lib', 'rule-guard.mjs'), path.join(libDir, 'rule-guard.mjs'));
  fs.copyFileSync(path.join(srcPluginDir, 'mcp', 'anchors-mcp-server.mjs'), path.join(mcpDir, 'anchors-mcp-server.mjs'));

  const env = {
    ...process.env,
    ANTI_CLAUDE_STATE_DIR: stateDir,
    PLUGIN_DATA: pluginDataDir,
    ANTI_CLAUDE_CONVERSATIONS_DIR: path.join(tmp, 'conversations'),
    ANTI_CLAUDE_BRAIN_DIR: path.join(tmp, 'brain'),
  };
  const runHook = (payload) =>
    JSON.parse(
      execFileSync(process.execPath, [path.join(hooksDir, 'anchor-guard.mjs')], {
        input: JSON.stringify(payload),
        env,
        encoding: 'utf8',
      }).trim()
    );

  assert.deepEqual(
    runHook({ hookEventName: 'PreToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'read_file', args: { Path: path.join(tmp, 'a.txt') } } }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    runHook({ hookEventName: 'PreToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'edit_file', args: { Path: path.join(tmp, 'a.txt') } } }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    runHook({ hookEventName: 'PreToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'run_command', args: { CommandLine: 'echo ok', Cwd: tmp } } }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    runHook({ hookEventName: 'PostToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'edit_file', args: { Path: path.join(tmp, 'a.txt') } }, toolResult: { output: 'ok' } }),
    {}
  );
  assert.deepEqual(
    runHook({ hookEventName: 'Stop', conversationId: 'conv_lazy_1' }),
    {}
  );

  // Verify node:sqlite is NOT loaded during import of sqlite.mjs, anchor-guard (incl. Stop without .db & readCompactionGenerationCount without .db), or compact-check fast path
  const sqliteUrl = pathToFileURL(path.join(REPO, 'core', 'shared', 'sqlite.mjs')).href;
  const guardUrl = pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-anchors', 'hooks', 'anchor-guard.mjs')).href;
  const compactUrl = pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'hooks', 'compact-check.mjs')).href;
  const sqliteCheck = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { getDatabaseSync, inspectSqliteFiles } from ${JSON.stringify(sqliteUrl)};
       import { evaluateLocksPreToolUse, evaluateHookEvent, readCompactionGenerationCount } from ${JSON.stringify(guardUrl)};
       import { evaluateCompactHookEvent, readConversationContextSnapshot } from ${JSON.stringify(compactUrl)};
       const opts = { stateDir: ${JSON.stringify(stateDir)}, pluginDataDir: ${JSON.stringify(pluginDataDir)}, conversationsDir: ${JSON.stringify(path.join(tmp, 'conversations'))} };
       inspectSqliteFiles(${JSON.stringify(path.join(tmp, 'missing.db'))});
       evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', conversationId: 'conv_nosql_1', cwd: ${JSON.stringify(tmp)}, toolCall: { name: 'read_file', args: {} } }, opts);
       evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: 'conv_nosql_1', cwd: ${JSON.stringify(tmp)}, toolCall: { name: 'run_command', args: { CommandLine: 'echo ok' } }, toolResult: { output: 'ok' } }, opts);
       evaluateHookEvent({ hookEventName: 'Stop', conversationId: 'conv_nosql_1' }, opts);
       readCompactionGenerationCount('conv_nosql_1', opts);
       evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_nosql_1', stopReason: 'TOOL_CALL' }, opts);
       readConversationContextSnapshot('conv_nosql_1', opts);
       const sqliteLoads = (process.moduleLoadList || []).filter((x) => /sqlite/i.test(x));
       console.log(JSON.stringify({ sqliteLoads, hasGetter: typeof getDatabaseSync === 'function' }));`,
    ],
    { encoding: 'utf8' }
  ).trim();
  const parsedSqliteCheck = JSON.parse(sqliteCheck);
  assert.equal(parsedSqliteCheck.hasGetter, true);
  assert.deepEqual(
    parsedSqliteCheck.sqliteLoads,
    [],
    'sqlite.mjs import and anchor-guard/compact-check fast/missing-db paths must never eagerly load node:sqlite'
  );
});

test('git-guard.mjs fast-path lazy dispatch skips t0-guards & secret-scanner on non-matching tools, edit_file & SessionStart', (t) => {
  const tmp = makeTempDir(t, 'agy-git-lazy-');
  const pluginDir = path.join(tmp, 'maga-git-workflow');
  const hooksDir = path.join(pluginDir, 'hooks');
  const libDir = path.join(pluginDir, 'lib');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const srcPluginDir = path.join(REPO, 'studio', 'plugin', 'maga-git-workflow');
  fs.copyFileSync(path.join(srcPluginDir, 'hooks', 'git-guard.mjs'), path.join(hooksDir, 'git-guard.mjs'));
  for (const rel of ['core.gen.mjs', 'worktree-core.mjs', 'shell-parser.mjs', 'repo-profile.mjs']) {
    fs.copyFileSync(path.join(srcPluginDir, 'lib', rel), path.join(libDir, rel));
  }
  // Sabotage both heavy lazy modules
  fs.writeFileSync(path.join(libDir, 't0-guards.mjs'), "throw new Error('EAGER_LOAD_T0');\n", 'utf8');
  fs.writeFileSync(path.join(libDir, 'secret-scanner.mjs'), "throw new Error('EAGER_LOAD_SECRET');\n", 'utf8');

  const env = { ...process.env, ANTI_CLAUDE_STATE_DIR: stateDir, ANTI_CLAUDE_PLUGINS_DIR: tmp };
  const runGuard = (payload) =>
    JSON.parse(
      execFileSync(process.execPath, [path.join(hooksDir, 'git-guard.mjs')], {
        input: JSON.stringify(payload),
        env,
        encoding: 'utf8',
      }).trim()
    );

  // Non-matching tools & events fast-exit cleanly without loading t0-guards or secret-scanner
  assert.deepEqual(
    runGuard({ hookEventName: 'PreToolUse', cwd: tmp, toolCall: { name: 'read_file', args: { Path: path.join(tmp, 'a.txt') } } }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    runGuard({ hookEventName: 'PreToolUse', cwd: tmp, toolCall: { name: 'edit_file', args: { Path: path.join(tmp, 'a.txt') } } }),
    { decision: 'allow' }
  );
  assert.deepEqual(runGuard({ hookEventName: 'SessionStart', cwd: tmp }), {});
  assert.deepEqual(runGuard({ hookEventName: 'PostToolUse', cwd: tmp, toolCall: { name: 'run_command', args: {} } }), {});
  assert.deepEqual(
    runGuard({
      hookEventName: 'PostToolUse',
      conversationId: 'conv_lazy_post_1',
      cwd: tmp,
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test', Cwd: tmp } },
    }),
    {}
  );

  // Restore t0-guards ONLY while keeping secret-scanner sabotaged -> non-commit/push run_command succeeds & T0 guard fires
  fs.copyFileSync(path.join(srcPluginDir, 'lib', 't0-guards.mjs'), path.join(libDir, 't0-guards.mjs'));
  assert.deepEqual(
    runGuard({ hookEventName: 'PreToolUse', cwd: tmp, toolCall: { name: 'run_command', args: { CommandLine: 'git status', Cwd: tmp } } }),
    { decision: 'allow' }
  );
  assert.equal(
    runGuard({ hookEventName: 'PreToolUse', cwd: tmp, toolCall: { name: 'run_command', args: { CommandLine: 'kubectl delete pod trainer-0', Cwd: tmp } } }).decision,
    'force_ask'
  );
});

test('maga-anchors 3-tool matching handles prefixed MCP tool names, hooks.json matcher & plugin.json metadata', (t) => {
  const hooksCfg = JSON.parse(fs.readFileSync(path.join(REPO, 'studio', 'plugin', 'maga-anchors', 'hooks.json'), 'utf8'));
  const postMatcher = hooksCfg['maga-anchors'].PostToolUse[0].matcher;
  const matcherTokens = new Set(postMatcher.split('|'));
  for (const tool of ['anchor', 'memory_note', 'rule_propose']) {
    assert.ok(matcherTokens.has(tool));
    assert.ok(matcherTokens.has(`mcp_maga-anchors_${tool}`));
    assert.ok(matcherTokens.has(`mcp_maga-anchors_maga-anchors_${tool}`));
    assert.ok(matcherTokens.has(`default_api:mcp_maga-anchors_maga-anchors_${tool}`));
    assert.ok(new RegExp(`^(?:${postMatcher})$`).test(`mcp_maga-anchors_maga-anchors_${tool}`));
  }

  // plugin.json metadata reflects unified 3-tool rules/memory/locks contract
  const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO, 'studio', 'plugin', 'maga-anchors', 'plugin.json'), 'utf8'));
  assert.doesNotMatch(pluginJson.description, /verbatim user-correction|CoT comprehension/i);
  assert.match(pluginJson.description, /Three-tool unified session anchors/i);
  assert.match(pluginJson.description, /\.agents\/locks\.json/);
  assert.equal(pluginJson.extensions?.['dev.agy-studio']?.pulse?.adoptionMetric?.toolName, 'anchor');

  // End-to-end PostToolUse with prefixed MCP name updates _adoption.json & sessions/<cid>.md, while ignoring foreign servers
  const tmp = makeTempDir(t, 'agy-anchor-adopt-');
  const opts = {
    antigravityDir: tmp,
    stateDir: path.join(tmp, 'state'),
    pluginDataDir: path.join(tmp, 'plugin-data'),
    conversationsDir: path.join(tmp, 'conversations'),
    brainDir: path.join(tmp, 'brain'),
    now: 1796970000000,
  };
  evaluateAnchorHookEvent(
    {
      hookEventName: 'PostToolUse',
      conversationId: 'conv_adopt_prefixed_1',
      cwd: tmp,
      toolCall: { name: 'mcp_other-server_anchor', args: { kind: 'veto', text: 'Foreign server ignored' } },
      toolResult: { output: '{"ok":true}' },
    },
    opts
  );
  assert.equal(fs.existsSync(path.join(opts.pluginDataDir, '_adoption.json')), false);

  evaluateAnchorHookEvent(
    {
      hookEventName: 'PostToolUse',
      conversationId: 'conv_adopt_prefixed_1',
      cwd: tmp,
      toolCall: {
        name: 'default_api:mcp_maga-anchors_maga-anchors_anchor',
        args: { kind: 'veto', text: 'Never bypass sibling worktree isolation.' },
      },
      toolResult: { output: '{"ok":true,"anchorId":"anc-123","kind":"veto","text":"Never bypass sibling worktree isolation."}' },
    },
    opts
  );
  const adoption = JSON.parse(fs.readFileSync(path.join(opts.pluginDataDir, '_adoption.json'), 'utf8'));
  assert.equal(adoption.calls, 1);
  assert.equal(adoption.sessions, 1);
  assert.equal(adoption.toolName, 'anchor');
  assert.match(fs.readFileSync(path.join(opts.pluginDataDir, 'sessions', 'conv_adopt_prefixed_1.md'), 'utf8'), /sibling worktree isolation/);
});

test('git-guard.mjs emits platform-aware wt.mjs hints (no ~ on Windows, concise ~ on POSIX)', (t) => {
  const winPathDefault = formatWtCliDisplayPath({ platform: 'win32' });
  assert.equal(winPathDefault.includes('~'), false, 'Windows hint must never emit unexpanded ~');
  assert.match(winPathDefault, /^".*\\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt\.mjs"$/);

  const winPathCustomHome = formatWtCliDisplayPath({ platform: 'win32', homeDir: 'C:\\Users\\Alice Smith' });
  assert.equal(winPathCustomHome, '"C:\\Users\\Alice Smith\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt.mjs"');

  const posixPath = formatWtCliDisplayPath({ platform: 'darwin' });
  assert.equal(posixPath, '~/.gemini/config/plugins/maga-git-workflow/bin/wt.mjs');

  const winGlobalHint = buildWtCommandHint({ mainRoot: 'C:\\work\\repo' }, { platform: 'win32', homeDir: 'C:\\Users\\Dev' });
  assert.equal(
    winGlobalHint,
    'node "C:\\Users\\Dev\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt.mjs" new feat/<slug> --repo "C:\\work\\repo"'
  );
  const winLocalHint = buildWtCommandHint({ mainRoot: 'C:\\work\\repo' }, { platform: 'win32', isLocalRepoHook: true, homeDir: 'C:\\Users\\Dev' });
  assert.equal(winLocalHint.includes('~'), false);
  assert.match(winLocalHint, /C:\\Users\\Dev\\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt\.mjs/);

  const posixGlobalHint = buildWtCommandHint({ mainRoot: '/work/repo' }, { platform: 'linux' });
  assert.equal(posixGlobalHint, 'node ~/.gemini/config/plugins/maga-git-workflow/bin/wt.mjs new feat/<slug> --repo "/work/repo"');

  // Verify live evaluateHookPayloadWithOptions propagates platform to deny hint
  const tmp = makeTempDir(t, 'agy-git-hint-');
  const repoDir = path.join(tmp, 'repo');
  initGitRepo(repoDir);
  const res = evaluateHookPayloadWithOptions(
    {
      hookEventName: 'PreToolUse',
      cwd: repoDir,
      toolCall: { name: 'edit_file', args: { Path: path.join(repoDir, 'app.mjs') } },
    },
    {
      platform: 'win32',
      homeDir: 'C:\\Users\\Alice',
      forcedPolicy: { mode: 'worktree-only' },
    }
  );
  assert.equal(res.decision, 'deny');
  assert.equal(res.reason.includes('~/.gemini'), false);
  assert.ok(res.reason.includes('C:\\Users\\Alice\\.gemini\\config\\plugins\\maga-git-workflow\\bin\\wt.mjs'));
});

test('uninstall.ps1 nvm/fnm lookup parity, maga-codex plan visibility & reconcileCodexPlugin prune behavior', (t) => {
  // 1. uninstall.ps1 nvm/fnm/fnm_multishells + HashSet parity
  const uninstallPs1 = fs.readFileSync(path.join(REPO, 'uninstall.ps1'), 'utf8');
  assert.match(uninstallPs1, /nvm\\\*\\node\.exe/);
  assert.match(uninstallPs1, /fnm\\node-versions\\\*\\installation\\node\.exe/);
  assert.match(uninstallPs1, /fnm_multishells\\\*\\node\.exe/);
  assert.match(uninstallPs1, /HashSet\[string\]\(\[System\.StringComparer\]::OrdinalIgnoreCase\)/);

  // 2. install-manifest.mjs + install.sh + install.ps1 expose maga-fast-io default-on and maga-codex opt-in off
  const defaultPlan = buildInstallPlan({ platform: 'darwin' });
  assert.equal(defaultPlan.options.withRules, true);
  assert.equal(defaultPlan.options.noRules, false);
  assert.equal(defaultPlan.options.codexPlugin, false);
  assert.equal(defaultPlan.plugins.default.length, 6);
  assert.equal(defaultPlan.plugins.default.includes('maga-fast-io'), true);
  assert.deepEqual(defaultPlan.plugins.optionalAvailable, ['maga-codex']);
  assert.deepEqual(defaultPlan.plugins.optionalEnabled, []);
  const defaultText = formatInstallPlanText(defaultPlan);
  assert.match(defaultText, /conduct rules \(maga-fast-io\)=enabled \(default\)/);
  assert.match(defaultText, /codex plugin=off \(opt-in\)/);
  assert.match(defaultText, /maga-codex/);

  const noRulesPlan = buildInstallPlan({ platform: 'darwin', noRules: true });
  assert.equal(noRulesPlan.options.withRules, false);
  assert.equal(noRulesPlan.options.noRules, true);
  assert.equal(noRulesPlan.plugins.default.length, 5);
  assert.equal(noRulesPlan.plugins.default.includes('maga-fast-io'), false);
  assert.match(formatInstallPlanText(noRulesPlan), /conduct rules \(maga-fast-io\)=disabled \(--no-rules\)/);

  const enabledPlan = buildInstallPlan({ platform: 'win32', codexPluginEnabled: true });
  assert.equal(enabledPlan.options.codexPlugin, true);
  assert.deepEqual(enabledPlan.plugins.optionalEnabled, ['maga-codex']);
  assert.ok(enabledPlan.touches.some((item) => item.id === 'optional-codex-plugin' && item.path.includes('maga-codex')));

  const installSh = fs.readFileSync(path.join(REPO, 'install.sh'), 'utf8');
  const installPs1 = fs.readFileSync(path.join(REPO, 'install.ps1'), 'utf8');
  assert.match(installSh, /maga-codex/);
  assert.match(installSh, /codex plugin=off \(opt-in\)/);
  assert.match(installPs1, /maga-codex/);
  assert.match(installPs1, /codex plugin=off \(opt-in\)/);

  // 3. reconcileCodexPlugin installs when enabled, prunes when disabled (leaving ~/.codex untouched), skips when absent
  const tmp = makeTempDir(t, 'agy-codex-reconcile-');
  const pluginsDir = path.join(tmp, 'plugins');
  const codexHome = path.join(tmp, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const fakeAuthPath = path.join(codexHome, 'auth.json');
  fs.writeFileSync(fakeAuthPath, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'test-fake-token-000' }), 'utf8');

  const skipRes = reconcileCodexPlugin({ codexPluginEnabled: false }, { pluginsDir });
  assert.equal(skipRes.ok, true);
  assert.equal(skipRes.skipped, true);
  assert.equal(skipRes.installed, false);

  const installRes = reconcileCodexPlugin({ codexPluginEnabled: true }, { pluginsDir });
  assert.equal(installRes.ok, true);
  assert.equal(installRes.installed, true);
  assert.equal(isCodexPluginInstalled({ pluginsDir }), true);

  // Failed removal must NOT report pruned: true
  const failedRemoveRes = reconcileCodexPlugin(
    { codexPluginEnabled: false },
    {
      pluginsDir,
      syncCodexFn: () => ({ ok: false, error: 'rm_failed', installed: true }),
    }
  );
  assert.equal(failedRemoveRes.ok, false);
  assert.equal(failedRemoveRes.pruned, false, 'failed codex plugin removal must never report pruned: true');
  assert.equal(isCodexPluginInstalled({ pluginsDir }), true);

  const pruneRes = reconcileCodexPlugin({ codexPluginEnabled: false }, { pluginsDir });
  assert.equal(pruneRes.ok, true);
  assert.equal(pruneRes.pruned, true);
  assert.equal(pruneRes.installed, false);
  assert.equal(pruneRes.reason, 'opt_in_disabled');
  assert.equal(isCodexPluginInstalled({ pluginsDir }), false);
  assert.equal(fs.existsSync(fakeAuthPath), true, 'pruning maga-codex must never touch user ~/.codex/auth.json');
});

test('core/shared/codex-process.mjs: executable resolution, win32 cmd shim quoting, pid liveness & process tree kill', async () => {
  assert.equal(DEFAULT_KILL_GRACE_MS, 1500);

  // POSIX resolution respects CODEX_BIN only when codexBin === 'codex'
  assert.equal(resolveCodexExecutable('codex', { platform: 'darwin', env: { CODEX_BIN: '/opt/bin/codex' } }), '/opt/bin/codex');
  assert.equal(resolveCodexExecutable('/custom/codex', { platform: 'darwin', env: { CODEX_BIN: '/opt/bin/codex' } }), '/custom/codex');

  // Win32 resolution prefers .exe over .cmd shim and falls back to .cmd wrapped in ComSpec
  const fakeExe = 'C:\\Users\\Dev\\AppData\\Local\\Programs\\codex\\codex.exe';
  const fakeCmd = 'C:\\Users\\Dev Name\\AppData\\Roaming\\npm\\codex.cmd';
  const mockFsExe = { existsSync: (p) => p === fakeExe };
  assert.equal(
    resolveCodexExecutable('codex', {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\Dev\\AppData\\Local', APPDATA: 'C:\\Users\\Dev\\AppData\\Roaming', PATH: '' },
      fsMod: mockFsExe,
    }),
    fakeExe
  );
  const directSpec = resolveCodexSpawnSpec('codex', ['exec', 'hi'], {
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\Dev\\AppData\\Local', PATH: '' },
    fsMod: mockFsExe,
  });
  assert.equal(directSpec.usedCmdShim, false);
  assert.equal(directSpec.command, fakeExe);

  const mockFsCmd = { existsSync: (p) => p === fakeCmd };
  const shimSpec = resolveCodexSpawnSpec('codex', ['review', '--prompt', 'hello "world" & ok'], {
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\Dev Name\\AppData\\Roaming', ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATH: '' },
    fsMod: mockFsCmd,
  });
  assert.equal(shimSpec.usedCmdShim, true);
  assert.equal(shimSpec.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(shimSpec.spawnOptsPatch.windowsVerbatimArguments, true);
  assert.equal(shimSpec.args[0], '/d');
  assert.match(shimSpec.args[3], /codex\.cmd/);

  // defaultIsPidAlive
  assert.equal(defaultIsPidAlive(-1), false);
  assert.equal(defaultIsPidAlive(0), false);
  assert.equal(defaultIsPidAlive(1234, () => {}), true);
  assert.equal(
    defaultIsPidAlive(1234, () => {
      const e = new Error('eperm');
      e.code = 'EPERM';
      throw e;
    }),
    true
  );
  assert.equal(
    defaultIsPidAlive(1234, () => {
      const e = new Error('esrch');
      e.code = 'ESRCH';
      throw e;
    }),
    false
  );

  // killProcessTree: invalid pid, POSIX already_exited, POSIX sigterm->close, POSIX sigkill escalation, win32 taskkill
  assert.deepEqual(await killProcessTree(0), { killed: false, reason: 'invalid_pid' });

  const goneRes = await killProcessTree(4242, {
    platform: 'darwin',
    killFn: () => {
      const e = new Error('gone');
      e.code = 'ESRCH';
      throw e;
    },
  });
  assert.deepEqual(goneRes, { killed: true, method: 'already_exited' });

  const signals = [];
  const fakeChild = new EventEmitter();
  const termPromise = killProcessTree(4243, {
    platform: 'darwin',
    child: fakeChild,
    killGraceMs: 500,
    killFn: (target, sig) => signals.push([target, sig]),
  });
  fakeChild.emit('close');
  assert.deepEqual(await termPromise, { killed: true, method: 'sigterm_group' });
  assert.deepEqual(signals, [[-4243, 'SIGTERM']]);

  const escalSignals = [];
  const escalRes = await killProcessTree(4244, {
    platform: 'darwin',
    killGraceMs: 1,
    killFn: (target, sig) => escalSignals.push([target, sig]),
  });
  assert.equal(escalRes.killed, true);
  assert.equal(escalRes.method, 'sigkill_escalation');
  assert.deepEqual(escalSignals, [[-4244, 'SIGTERM'], [-4244, 'SIGKILL']]);

  const winRes = await killProcessTree(5555, {
    platform: 'win32',
    spawnFn: () => {
      const proc = new EventEmitter();
      queueMicrotask(() => proc.emit('close', 0));
      return proc;
    },
  });
  assert.deepEqual(winRes, { killed: true, method: 'taskkill', code: 0 });
});

test('core/shared/git-workflow-core.mjs: repo discovery, context, policy resolution & local guardrail validation', (t) => {
  assert.ok(PROTECTED_BRANCHES.has('main'));
  assert.ok(VALID_WORKFLOW_MODES.includes('worktree-only'));
  assert.equal(gitExecEnv().GIT_OPTIONAL_LOCKS, '0');

  const tmp = makeTempDir(t, 'agy-git-core-');
  assert.equal(getDefaultStateDir(path.join(tmp, 'st')), path.resolve(tmp, 'st'));

  // Non-git dir & non-existent nested path prefix realpath
  const plainDir = path.join(tmp, 'plain');
  fs.mkdirSync(plainDir, { recursive: true });
  assert.equal(findNearestGitCandidateDir(plainDir).hasGitHint, false);
  assert.equal(resolveGitContext(plainDir), null);
  const futureFile = path.join(plainDir, 'nested', 'new.txt');
  assert.equal(isInsideDir(futureFile, plainDir), true);
  assert.equal(isInsideDir(tmp, plainDir), false);
  assert.equal(resolveExistingPrefixRealpath(futureFile), path.join(plainDir, 'nested', 'new.txt'));

  // Real git repo + linked worktree
  const repoDir = path.join(tmp, 'repo-main');
  const wtDir = path.join(tmp, 'repo-wt');
  initGitRepo(repoDir);
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-b', 'feat/core-test', wtDir, 'main'], { stdio: 'ignore' });

  const mainDetail = resolveGitContextDetailed(repoDir);
  assert.equal(mainDetail.error, null);
  assert.equal(mainDetail.ctx.branch, 'main');
  assert.equal(mainDetail.ctx.isLinkedWorktree, false);

  const wtCtx = resolveGitContext(wtDir);
  assert.equal(wtCtx.branch, 'feat/core-test');
  assert.equal(wtCtx.isLinkedWorktree, true);
  assert.equal(wtCtx.commonDirKey, mainDetail.ctx.commonDirKey);

  // readWorkflowPolicy: missing, corrupt, and valid
  const missingPol = readWorkflowPolicy({ stateDir: path.join(tmp, 'empty-state') });
  assert.equal(missingPol.defaultMode, 'observe');
  const corruptPath = path.join(tmp, 'corrupt.json');
  fs.writeFileSync(corruptPath, '{bad json', 'utf8');
  assert.equal(readWorkflowPolicy({ policyFile: corruptPath }).defaultMode, 'observe');

  const validPolPath = path.join(tmp, 'policy.json');
  fs.writeFileSync(
    validPolPath,
    JSON.stringify({
      defaultMode: 'protect-main',
      blockPushTags: true,
      projects: {
        [mainDetail.ctx.commonDirKey]: { mode: 'worktree-only', localOnlyPaths: ['AGENTS.md'] },
      },
    }),
    'utf8'
  );
  const loadedPol = readWorkflowPolicy({ policyFile: validPolPath });
  assert.equal(loadedPol.defaultMode, 'protect-main');
  assert.equal(loadedPol.blockPushTags, true);
  const eff = resolveEffectiveProjectPolicy(wtCtx, loadedPol);
  assert.equal(eff.mode, 'worktree-only');
  assert.deepEqual(eff.localOnlyPaths, ['AGENTS.md']);

  // Local hook foreign-repo isolation
  const otherRepo = path.join(tmp, 'other-repo');
  initGitRepo(otherRepo);
  const otherCtx = resolveGitContext(otherRepo);
  const localOpts = { isLocalRepoHook: true, localRepoRoot: repoDir };
  assert.equal(resolveLocalHookCommonDirKey(localOpts), mainDetail.ctx.commonDirKey);
  assert.equal(isForeignRepoForLocalHook(wtCtx, localOpts), false);
  assert.equal(isForeignRepoForLocalHook(otherCtx, localOpts), true);

  // hasValidLocalGuardrail: false when missing or forged, true when pointing inside .agents/hooks with engine marker
  assert.equal(hasValidLocalGuardrail(repoDir), false);
  fs.mkdirSync(path.join(repoDir, '.agents', 'hooks'), { recursive: true });
  const localHookScript = path.join(repoDir, '.agents', 'hooks', 'guard.mjs');
  fs.writeFileSync(localHookScript, '// delegates to studio/plugin/maga-git-workflow/hooks/git-guard.mjs\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, '.agents', 'hooks.json'),
    JSON.stringify({ 'maga-git-guardrail': { PreToolUse: [{ hooks: [{ command: 'node ./hooks/guard.mjs' }] }] } }),
    'utf8'
  );
  assert.equal(hasValidLocalGuardrail(repoDir), true);

  // Forged hook without engine marker fails validation
  fs.writeFileSync(localHookScript, 'console.log("noop");\n', 'utf8');
  assert.equal(hasValidLocalGuardrail(repoDir), false);
});

test('studio/plugin/maga-opus-gate/hooks/roles/subagent-wait.mjs: depth limit, receipt cap, wait guard & budget evaluation', (t) => {
  const tmp = makeTempDir(t, 'agy-subagent-wait-');
  const baseCtx = {
    fleetActive: true,
    cid: 'child_conv_1',
    pluginDataDir: tmp,
    now: 1796970000000,
    payload: { cwd: tmp },
    repoPolicy: null,
  };

  // Inactive fleet or irrelevant event returns null
  assert.equal(evaluateSubagentWait('PreToolUse', { ...baseCtx, fleetActive: false, toolName: 'invoke_subagent', args: {} }), null);
  assert.equal(evaluateSubagentWait('PostToolUse', { ...baseCtx, toolName: 'invoke_subagent', args: {} }), null);

  // Nested invoke_subagent is strictly denied
  const nestedRes = evaluateSubagentWait('PreToolUse', { ...baseCtx, toolName: 'invoke_subagent', args: {} });
  assert.equal(nestedRes.decision, 'deny');
  assert.match(nestedRes.reason, /Depth Limit|max_depth = 1/);

  // send_message > 6144 chars is denied; <= 6144 chars passes
  const oversizeRes = evaluateSubagentWait('PreToolUse', {
    ...baseCtx,
    toolName: 'send_message',
    args: { Message: 'x'.repeat(6145) },
  });
  assert.equal(oversizeRes.decision, 'deny');
  assert.match(oversizeRes.reason, /Receipt Cap|6144/);

  const okMsgRes = evaluateSubagentWait('PreToolUse', {
    ...baseCtx,
    toolName: 'send_message',
    args: { Message: 'Concise structured receipt.' },
  });
  assert.equal(okMsgRes, null);

  // run_command with ConversationService/CreateConversation requesting disallowed opus model is denied
  const createConvRes = evaluateSubagentWait('PreToolUse', {
    ...baseCtx,
    toolName: 'run_command',
    args: {
      CommandLine: `curl -s https://192.0.2.1/ConversationService/CreateConversation -d '{"model":"claude-opus-5-5-high"}'`,
    },
  });
  assert.equal(createConvRes?.decision, 'deny');
  assert.match(createConvRes.reason, /CreateConversation Guard/);

  // PreInvocation returns null under budget ceiling
  const preInvRes = evaluateSubagentWait('PreInvocation', baseCtx);
  assert.equal(preInvRes, null);
});

test('anchors-mcp-server stdio & in-process tools/call pair cleanly with PostToolUse adoption & session anchor persistence', async (t) => {
  const tmp = makeTempDir(t, 'agy-anchor-mcp-adopt-');
  const agyDir = path.join(tmp, 'antigravity');
  const stateDir = path.join(agyDir, 'anti-claude');
  const pluginDataDir = path.join(agyDir, 'plugin_data', 'maga-anchors');
  const brainDir = path.join(agyDir, 'brain');
  const conversationsDir = path.join(agyDir, 'conversations');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });

  const now = 1796970500000;
  const recordArgs = {
    kind: 'dead_end',
    text: 'Setting rgba alpha on nested host layers compounds to ~99.4% opacity.',
  };

  // 1. In-process MCP tools/call validates & issues anchorId receipt
  const mcpResp = await dispatchJsonRpcMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'anchor', arguments: recordArgs } }
  );
  const parsedToolRes = JSON.parse(mcpResp.result.content[0].text);
  assert.equal(parsedToolRes.ok, true);
  assert.match(parsedToolRes.anchorId, /^anc:[0-9a-f]+$/);

  // 2. PostToolUse persists session markdown & updates _adoption.json
  const hookOpts = { antigravityDir: agyDir, stateDir, pluginDataDir, brainDir, conversationsDir, now: now + 500 };
  evaluateAnchorHookEvent(
    {
      hookEventName: 'PostToolUse',
      conversationId: 'conv_mcp_dedup_1',
      cwd: tmp,
      toolCall: { name: 'mcp_maga-anchors_maga-anchors_anchor', args: recordArgs },
      toolResult: { output: JSON.stringify(parsedToolRes) },
    },
    hookOpts
  );
  const adoptionPath = path.join(pluginDataDir, '_adoption.json');
  const adoption = JSON.parse(fs.readFileSync(adoptionPath, 'utf8'));
  assert.equal(adoption.calls, 1);
  assert.equal(adoption.sessions, 1);
  assert.ok(adoption.sessionIds.includes('conv_mcp_dedup_1'));

  // 3. Child-process stdio MCP server execution (isDirectEntryExecution) returns clean JSON-RPC without stdout log pollution
  const mcpServerPath = path.join(REPO, 'studio', 'plugin', 'maga-anchors', 'mcp', 'anchors-mcp-server.mjs');
  const childOut = execFileSync(process.execPath, [mcpServerPath], {
    input:
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'anchor',
          arguments: {
            kind: 'quant',
            text: 'Lock batch size to 32 for eval parity.',
          },
        },
      }) + '\n',
    encoding: 'utf8',
  }).trim();
  const childJson = JSON.parse(childOut);
  assert.equal(childJson.id, 2);
  assert.equal(JSON.parse(childJson.result.content[0].text).ok, true);
});

test('git-guard.mjs enforces hard T0 guards without PostToolUse consent cache and keeps hooks.json macOS/Windows parity', (t) => {
  const tmp = makeTempDir(t, 'agy-t0-hard-e2e-');
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(stateDir, { recursive: true });
  initGitRepo(repoDir);

  const cid = 'conv_t0_hard_e2e_1';
  const runCmd = (hookEventName, commandLine, extra = {}) =>
    evaluateHookPayloadDetailed(
      {
        hookEventName,
        conversationId: extra.cid ?? cid,
        cwd: repoDir,
        toolCall: { name: 'run_command', args: { CommandLine: commandLine, Cwd: repoDir } },
      },
      { stateDir, ...(extra.opts || {}) }
    );

  // 1. Live CLI PreToolUse enforces hard force_ask and records fatigue telemetry; PostToolUse is a strict no-op
  const guardBin = path.join(REPO, 'studio', 'plugin', 'maga-git-workflow', 'hooks', 'git-guard.mjs');
  const cliEnv = { ...process.env, ANTI_CLAUDE_STATE_DIR: stateDir };
  const execCli = (payload) =>
    JSON.parse(execFileSync(process.execPath, [guardBin], { input: JSON.stringify(payload), env: cliEnv, encoding: 'utf8' }).trim());

  const k8sCmd = 'kubectl delete pod trainer-0 -n train-ns';
  assert.equal(
    execCli({
      hookEventName: 'PreToolUse',
      conversationId: cid,
      cwd: repoDir,
      toolCall: { name: 'run_command', args: { CommandLine: k8sCmd, Cwd: repoDir } },
    }).decision,
    'force_ask'
  );
  assert.deepEqual(
    execCli({
      hookEventName: 'PostToolUse',
      conversationId: cid,
      cwd: repoDir,
      toolCall: { name: 'run_command', args: { CommandLine: k8sCmd, Cwd: repoDir } },
      toolResult: { output: 'Command exited with code 0' },
    }),
    {}
  );
  // Repeat call STILL triggers force_ask (no PostToolUse consent cache)
  assert.equal(
    execCli({
      hookEventName: 'PreToolUse',
      conversationId: cid,
      cwd: repoDir,
      toolCall: { name: 'run_command', args: { CommandLine: k8sCmd, Cwd: repoDir } },
    }).decision,
    'force_ask'
  );
  assert.equal(fs.existsSync(path.join(stateDir, 't0-guard-consent')), false, 'must not create t0-guard-consent state');

  // 2. Hard-guard regressions: bundled SSH flags, comments, cwd-aware substitutions, hardened kubectl, dedicated PGID
  for (const cmd of [
    'ssh -tto HostName=gpu2 gpu1 scancel 42',
    'ssh -ttF /tmp/cfg gpu1 scancel 42',
    'ssh -ttF/tmp/cfg gpu1 scancel 42',
    "# don't log this\necho $(scancel 42)",
    'cd ~; echo $(rm -rf .ssh); cd /tmp',
    'echo $(cd ~; rm -rf .ssh); cd /tmp',
    'kubectl delete all --all -A',
    'kubectl delete --wait pod p',
    'kubectl delete --wait -f app.yaml',
    'kubectl delete pod p -nprod',
  ]) {
    const res = runCmd('PreToolUse', cmd);
    assert.equal(res.result.decision, 'force_ask', `Expected force_ask for '${cmd}'`);
    assert.ok(res.forceAskEvent && res.forceAskEvent.cid === cid);
  }
  assert.equal(runCmd('PreToolUse', "echo '$(rm -rf ~/.ssh)'").result.decision, 'allow');

  // Dedicated host allows explicit numeric PGID kill while keeping broadcast/system/dynamic kills blocked
  const dedOpts = { forcedPolicy: { mode: 'observe', gates: { remoteKill: 'dedicated' } } };
  assert.equal(runCmd('PreToolUse', 'ssh gpu1 "kill -TERM -- -268219"', { opts: dedOpts }).result.decision, 'allow');
  for (const catKill of ['ssh gpu1 "kill -9 -1"', 'ssh gpu1 "kill -9 0"', 'ssh gpu1 "kill -TERM -$PGID"']) {
    assert.equal(runCmd('PreToolUse', catKill, { opts: dedOpts }).result.decision, 'force_ask', `Dedicated must block '${catKill}'`);
  }

  // 3. hooks.json has SessionStart + PreToolUse ONLY (NO PostToolUse) & preserves macOS/Windows pinning parity
  const rawHooksText = fs.readFileSync(path.join(REPO, 'studio', 'plugin', 'maga-git-workflow', 'hooks.json'), 'utf8');
  const hooksJson = JSON.parse(rawHooksText);
  const pluginHooks = hooksJson['maga-git-workflow'];
  assert.ok(Array.isArray(pluginHooks?.SessionStart) && pluginHooks.SessionStart.length === 1);
  assert.ok(Array.isArray(pluginHooks?.PreToolUse) && pluginHooks.PreToolUse.length === 1);
  assert.equal(pluginHooks?.PostToolUse, undefined, 'maga-git-workflow hooks.json must NOT register PostToolUse');
  const preCmd = pluginHooks.PreToolUse[0].hooks[0].command;
  assert.equal(preCmd, 'node ./hooks/git-guard.mjs');

  const posixPinned = JSON.parse(buildPinnedHooksJsonForPlugin('maga-git-workflow', rawHooksText, '/opt/homebrew/bin/node', { platform: 'darwin' }));
  assert.equal(posixPinned['maga-git-workflow'].PreToolUse[0].hooks[0].command, "'/opt/homebrew/bin/node' ./hooks/git-guard.mjs");
  assert.equal(posixPinned['maga-git-workflow'].PostToolUse, undefined);

  const winSimple = formatPinnedHookCommand(preCmd, 'C:\\nodejs\\node.exe', { platform: 'win32' });
  assert.equal(winSimple, 'C:\\nodejs\\node.exe ./hooks/git-guard.mjs');
  const winSpaced = formatPinnedHookCommand(preCmd, 'C:\\Program Files (x86)\\nodejs\\node.exe', {
    platform: 'win32',
    resolveShortPathFn: () => 'C:\\PROGRA~2\\nodejs\\node.exe',
  });
  assert.equal(winSpaced, 'C:\\PROGRA~2\\nodejs\\node.exe ./hooks/git-guard.mjs');
});

const GATE_CHECK_PATH = path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'gate-check.mjs');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = createRequire(import.meta.url)('node:sqlite'));
} catch {}

function makeTempEnv(prefix = 'fleet-reform-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const stateDir = path.join(root, 'state');
  const conversationsDir = path.join(root, 'conversations');
  const brainDir = path.join(root, 'brain');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  const quotaStateFile = path.join(stateDir, 'quota-state.json');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  return {
    root,
    stateDir,
    conversationsDir,
    brainDir,
    proposalsDir,
    pluginDataDir,
    prefsFile,
    quotaStateFile,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function encodeProtoStringField(fieldNo, value) {
  const bytes = Buffer.from(String(value), 'utf8');
  const tag = (fieldNo << 3) | 2;
  const parts = [tag];
  let len = bytes.length;
  while (len >= 0x80) {
    parts.push((len & 0x7f) | 0x80);
    len >>= 7;
  }
  parts.push(len);
  return Buffer.concat([Buffer.from(parts), bytes]);
}

function createAnchorFixtureDb(conversationsDir, cid, { parentId = '', rootId = '', checkpointCount = 3 } = {}) {
  const dbPath = path.join(conversationsDir, `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE trajectory_metadata_blob (data BLOB);');
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);');
    const chunks = [];
    if (parentId) chunks.push(encodeProtoStringField(5, parentId));
    if (rootId) chunks.push(encodeProtoStringField(6, rootId));
    if (chunks.length) {
      db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(Buffer.concat(chunks));
    }
    const ins = db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)');
    for (let i = 0; i < checkpointCount; i += 1) {
      ins.run(i * 10 + 1, 23, 3);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

test('gate-check.mjs lazy role dispatch loads ONLY active event roles', async (t) => {
  const env = makeTempEnv('fleet-lazy-gate-');
  t.after(env.cleanup);

  const gateSrc = fs.readFileSync(GATE_CHECK_PATH, 'utf8');
  assert.equal(
    /^\s*import\s+[\s\S]*?from\s+['"]\.\/roles\//m.test(gateSrc),
    false,
    'gate-check.mjs must NOT eagerly static-import ./roles/*'
  );

  fs.writeFileSync(env.prefsFile, JSON.stringify({ opusGateMode: 'semi', opusGateModel: 'opus' }), 'utf8');
  const hookSrc = [
    'let port;',
    'export function initialize(data) { port = data.port; }',
    'export async function resolve(specifier, context, nextResolve) {',
    '  const res = await nextResolve(specifier, context);',
    '  const idx = res.url.indexOf("/hooks/roles/");',
    '  if (idx !== -1) {',
    '    const tail = res.url.slice(idx + "/hooks/roles/".length).split(/[?#]/, 1)[0];',
    '    if (tail) port.postMessage(tail);',
    '  }',
    '  return res;',
    '}',
  ].join('\n');
  const traceRolesLoaded = (payload, extraOpts = {}) => {
    const driver = [
      "import module from 'node:module';",
      'const loaded = [];',
      'const { port1, port2 } = new MessageChannel();',
      'port1.on("message", (name) => loaded.push(name));',
      'port1.unref();',
      `module.register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(hookSrc)}), { data: { port: port2 }, transferList: [port2] });`,
      `const { evaluateHookEventAsync } = await import(${JSON.stringify(pathToFileURL(GATE_CHECK_PATH).href)});`,
      `const out = await evaluateHookEventAsync(${JSON.stringify(payload)}, ${JSON.stringify({
        stateDir: env.stateDir,
        proposalsDir: env.proposalsDir,
        pluginDataDir: env.pluginDataDir,
        studioPrefsFile: env.prefsFile,
        quotaStateFile: env.quotaStateFile,
        fleetEnabled: true,
        ...extraOpts,
      })});`,
      'await new Promise((r) => setTimeout(r, 15));',
      'process.stdout.write(JSON.stringify({ out, loaded: [...new Set(loaded)].sort() }) + "\\n");',
    ].join('\n');
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', driver], { encoding: 'utf8' });
    return JSON.parse(stdout.trim().split('\n').pop());
  };

  // 1. Fast-skip paths load ZERO roles
  assert.deepEqual(traceRolesLoaded({ hookEventName: 'UnknownEvent', conversationId: 'conv_skip_1' }).loaded, []);
  assert.deepEqual(traceRolesLoaded({ hookEventName: 'PreInvocation', conversationId: 'bad' }).loaded, []);
  assert.deepEqual(
    traceRolesLoaded({ hookEventName: 'PreToolUse', conversationId: 'conv_skip_2', toolCall: { name: 'manage_task', args: {} } }).loaded,
    []
  );

  // 2. PreToolUse(swarm) loads ONLY swarm-model-guard.mjs
  const swarmRes = traceRolesLoaded({
    hookEventName: 'PreToolUse',
    conversationId: 'conv_lazy_swarm',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'review-opus' } },
  });
  assert.deepEqual(swarmRes.loaded, ['swarm-model-guard.mjs']);
  assert.equal(swarmRes.out.decision, 'deny');

  // 3. PreInvocation loads ONLY escalation.mjs
  const preInvRes = traceRolesLoaded({ hookEventName: 'PreInvocation', conversationId: 'conv_lazy_preinv' });
  assert.deepEqual(preInvRes.loaded, ['escalation.mjs']);

  // 4. Stop (opusReviewEnabled) loads ONLY review-gate.mjs (note: review-gate imports roles/escalation.mjs)
  const stopRes = traceRolesLoaded({ hookEventName: 'Stop', conversationId: 'conv_lazy_stop', terminationReason: 'NO_TOOL_CALL' });
  assert.equal(stopRes.loaded.includes('review-gate.mjs'), true);
  assert.equal(stopRes.loaded.includes('fleet-guards.mjs'), false);
  assert.equal(stopRes.loaded.includes('plan-license.mjs'), false);
  assert.equal(stopRes.loaded.includes('swarm-model-guard.mjs'), false);

  // 5. Async API + CLI stdin execution produce identical results
  const asyncRes = await evaluateHookEventAsync(
    { hookEventName: 'PreToolUse', conversationId: 'conv_cli_check', toolCall: { name: 'swarm', args: { action: 'add', name: 'review-opus' } } },
    { stateDir: env.stateDir, studioPrefsFile: env.prefsFile, fleetEnabled: true }
  );
  assert.equal(asyncRes.decision, 'deny');

  const cliOut = JSON.parse(
    execFileSync(process.execPath, [GATE_CHECK_PATH], {
      input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: 'swarm', args: { action: 'add', name: 'review-opus' } } }),
      encoding: 'utf8',
    }).trim()
  );
  assert.equal(cliOut.decision, 'deny');
});

test('anchor-guard.mjs Stop hot path opens <cid>.db zero times', { skip: !DatabaseSync }, (t) => {
  const env = makeTempEnv('anchor-single-db-');
  t.after(env.cleanup);

  let opens = 0;
  let closes = 0;
  class CountingDatabaseSync extends DatabaseSync {
    constructor(...args) {
      opens += 1;
      super(...args);
    }
    close() {
      closes += 1;
      return super.close();
    }
  }

  // 1. Clean-slate anchor-guard Stop hot path performs ZERO SQLite opens and skips redundant state writes when no transcript delta exists
  const parentCid = 'conv_anchor_parent_1';
  createAnchorFixtureDb(env.conversationsDir, parentCid, { rootId: parentCid, checkpointCount: 3 });
  const baseOpts = {
    stateDir: env.stateDir,
    conversationsDir: env.conversationsDir,
    brainDir: env.brainDir,
    pluginDataDir: env.pluginDataDir,
    DatabaseSyncImpl: CountingDatabaseSync,
  };
  const stopRes = evaluateAnchorHookEvent({ hookEventName: 'Stop', conversationId: parentCid }, baseOpts);
  assert.deepEqual(stopRes, {});
  assert.equal(opens, 0, 'SQLite-free anchor-guard Stop path opens 0 SQLite handles');
  assert.equal(closes, 0);
  assert.equal(fs.existsSync(path.join(env.pluginDataDir, `${parentCid}.json`)), false);

  // 2. Child conversations also perform 0 DB opens and write no state
  const childCid = 'conv_anchor_child_2';
  createAnchorFixtureDb(env.conversationsDir, childCid, { parentId: parentCid, rootId: parentCid, checkpointCount: 4 });
  assert.deepEqual(evaluateAnchorHookEvent({ hookEventName: 'Stop', conversationId: childCid }, baseOpts), {});
  assert.equal(opens, 0);
  assert.equal(closes, 0);
  assert.equal(fs.existsSync(path.join(env.pluginDataDir, `${childCid}.json`)), false);

  assert.deepEqual(
    evaluateAnchorHookEvent({ hookEventName: 'Stop', conversationId: childCid, isSubagent: true }, baseOpts),
    {}
  );
  assert.equal(opens, 0);
  assert.equal(closes, 0);
});

test('compact-check.mjs fast-exits before prefs/SQLite on non-NO_TOOL_CALL, invalid cid, subagent, or off mode', (t) => {
  const env = makeTempEnv('compact-fast-exit-');
  t.after(env.cleanup);

  const requestsDir = path.join(env.stateDir, 'auto-compact-requests');
  const opts = {
    stateDir: env.stateDir,
    conversationsDir: env.conversationsDir,
    requestsDir,
    pluginDataDir: env.pluginDataDir,
    studioPrefsFile: env.prefsFile,
  };

  // Write invalid prefs JSON to verify fast-exit paths never even fail or touch DB/requests
  fs.writeFileSync(env.prefsFile, JSON.stringify({ autoCompactMode: 'off' }), 'utf8');
  assert.deepEqual(
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_fast_1', terminationReason: 'TOOL_CALL' }, opts),
    {}
  );
  assert.deepEqual(
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: '../bad', terminationReason: 'NO_TOOL_CALL' }, opts),
    {}
  );
  assert.deepEqual(
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_fast_sub', isSubagent: true, terminationReason: 'NO_TOOL_CALL' }, opts),
    {}
  );
  assert.deepEqual(
    evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_fast_off', terminationReason: 'NO_TOOL_CALL' }, opts),
    {}
  );
  assert.equal(fs.existsSync(requestsDir), false, 'fast-exit paths must not create auto-compact requests dir');
});

test('estimateWaitCommandSeconds: replays 10+ historical negative FP shapes (<=120) and blocks positive sleep/loop controls', () => {
  const negativeFps = [
    ["cat > \"$SCRIPT\" <<'EOF'\nimport time\nwhile True:\n    time.sleep(5)\nEOF", 0],
    ["cat > /tmp/monitor.sh <<'EOF'\nwhile true; do sleep 5; done\nEOF", 0],
    ["cat <<'EOF' > /tmp/poller.sh\nfor i in $(seq 1 30); do sleep 10; done\nEOF", 0],
    ["tee /tmp/run.sh >/dev/null <<'EOF'\nwhile true; do sleep 5; done\nEOF", 0],
    ["cat >> /tmp/run.sh <<-'EOF'\n\twhile true; do sleep 10; done\n\tEOF\nsleep 30", 30],
    ['sleep 60; for i in {0..7}; do grep x log; done', 60],
    ['sleep 85\nssh 192.0.2.10 "for ip in a b; do grep ok /tmp/log; done"', 85],
    ['(while true; do echo tick; sleep 5; done) &', 0],
    ['{ while true; do date; sleep 5; done; } >/tmp/mon.log 2>&1 &', 0],
    ['for i in {0..7}; do echo $i; done && sleep 90', 90],
    ['while true; do grep -q done log && break; done; sleep 45', 45],
    ["ssh 192.0.2.10 'bash -s' <<'OUTER'\ncat > /tmp/bg.sh <<'INNER'\nwhile true; do sleep 5; done\nINNER\nsleep 15\nOUTER", 15],
    ['while true; sleep 5', 0],
  ];
  for (const [cmd, expected] of negativeFps) {
    const est = estimateWaitCommandSeconds(cmd);
    assert.equal(est, expected, `unexpected wait estimate for negative FP:\n${cmd}`);
    assert.ok(est <= 120, `negative FP must be <=120s: ${cmd}`);
    assert.equal(checkSubagentRunCommandWaitGuard('run_command', { CommandLine: cmd }), null, `must allow negative FP: ${cmd}`);
  }

  const positiveControls = [
    ['for i in $(seq 1 18); do tail -n 5 app.log; sleep 10; done', 180],
    ["ssh 192.0.2.10 'bash -s' <<'EOF'\nsleep 180\nEOF", 180],
    ["bash <<'EOF'\nsleep 180\nEOF", 180],
    ["sh <<'EOF'\nfor i in {1..15}; do sleep 10; done\nEOF", 150],
    ["python - <<'EOF'\nsleep 180\nEOF", 180],
    ['while true; do sleep 5; done', Infinity],
    ['while :; do grep -q ok log && break; sleep 5; done', Infinity],
    ['while [ 1 ]; do sleep 5; done', Infinity],
    ['until false; do sleep 5; done', Infinity],
    ['(while true; do sleep 5; done) & wait', Infinity],
    ['for i in 1 2; do for j in 1 2 3 4; do sleep 20; done; done', 160],
  ];
  for (const [cmd, expected] of positiveControls) {
    const est = estimateWaitCommandSeconds(cmd);
    assert.equal(est, expected, `unexpected wait estimate for positive control:\n${cmd}`);
    const guard = checkSubagentRunCommandWaitGuard('run_command', { CommandLine: cmd });
    assert.equal(guard?.decision, 'deny', `must block positive control: ${cmd}`);
  }
});

test('wait estimator handles nested loops, subshells and background job lifetimes', () => {
  assert.equal(estimateWaitCommandSeconds('until grep -q done run.log; do sleep 10; done'), Infinity);
  assert.equal(estimateWaitCommandSeconds('until (test -f ready); do sleep 5; done'), Infinity);
  assert.equal(estimateWaitCommandSeconds('while true; do echo done; sleep 5; done'), Infinity);
  assert.equal(estimateWaitCommandSeconds('for x in done a; do sleep 70; done'), 140);
  assert.equal(estimateWaitCommandSeconds('result=$(sleep 180; tail -n 1 run.log)'), 180);
  assert.equal(estimateWaitCommandSeconds("echo '$(sleep 180)'"), 0);
  assert.equal(estimateWaitCommandSeconds("cat <<'EOF'\n$(sleep 180)\nEOF"), 0);
  assert.equal(
    estimateWaitCommandSeconds('ssh host bash -s <<EOF >monitor.log 2>&1 &\nwhile true; do sleep 5; done\nEOF'),
    0
  );
  assert.equal(
    estimateWaitCommandSeconds('bash -s <<EOF &\nsleep 180\nEOF\nwait'),
    180
  );
  assert.equal(estimateWaitCommandSeconds('sleep 90 & sleep 90 & wait'), 90);
  assert.equal(
    estimateWaitCommandSeconds('(while true; do sleep 5; done) & job=$!; sleep 2 & wait $!; kill $job'),
    2
  );
  assert.equal(
    estimateWaitCommandSeconds(
      '( while true; do echo tick; sleep 5; done ) &\nMON_PID=$!\nbash launch.sh\nkill $MON_PID 2>/dev/null || true\nwait $MON_PID 2>/dev/null || true'
    ),
    0
  );
  // Codex R2 P1 regression: foreground loop/brace background jobs propagate to outer wait, while subshell ( ... ) stays isolated
  assert.equal(
    estimateWaitCommandSeconds('for log in a.log b.log; do (until grep -q READY "$log"; do sleep 5; done) & done; wait'),
    Infinity
  );
  assert.equal(
    estimateWaitCommandSeconds('for log in a.log b.log; do until grep -q done "$log"; do sleep 10; done & done; wait'),
    Infinity
  );
  assert.equal(estimateWaitCommandSeconds('{ sleep 180 & }; wait'), 180);
  assert.equal(estimateWaitCommandSeconds('( sleep 180 & ); wait'), 0);
  assert.equal(
    estimateWaitCommandSeconds('(while true; do sleep 5; done) & MON_PID=$!; kill -0 $MON_PID; wait $MON_PID'),
    Infinity
  );
  // Codex R3 P1 regressions: outer-job/inner-wait in foreground brace group, PID rebinding after kill, and multi-iter loop PID overwrite
  assert.equal(
    estimateWaitCommandSeconds('for log in a.log b.log; do (until grep -q READY "$log"; do sleep 5; done) & done; { wait; echo complete; }'),
    Infinity
  );
  assert.equal(estimateWaitCommandSeconds('sleep 180 & pid=$!; { wait "$pid"; }'), 180);
  assert.equal(estimateWaitCommandSeconds('sleep 180 & pid=$!; { kill "$pid"; }; wait'), 0);
  assert.equal(
    estimateWaitCommandSeconds('{ sleep 1 & pid=$!; kill "$pid"; wait "$pid" || true; }; sleep 180 & pid=$!; wait "$pid"'),
    180
  );
  assert.equal(
    estimateWaitCommandSeconds('for x in a b; do sleep 180 & pid=$!; done; kill "$pid"; wait'),
    180
  );
  // Codex R4 P1/P2 regressions: loop PID carryover, non-assignment echo args, until condition scope & isolated bg brace wait
  assert.equal(
    estimateWaitCommandSeconds('sleep 1 & pid=$!; for x in a b; do wait "$pid"; sleep 180 & pid=$!; done; kill "$pid"; wait'),
    181
  );
  assert.equal(
    estimateWaitCommandSeconds('sleep 180 & pid=$!; sleep 1 & echo "pid=$!"; wait "$pid"'),
    180
  );
  assert.equal(
    estimateWaitCommandSeconds('sleep 180 & pid=$!; until wait "$pid"; do echo retry; done'),
    Infinity
  );
  assert.equal(
    estimateWaitCommandSeconds('sleep 180 & pid=$!; { sleep 1 & wait; } & wait $!; kill "$pid"; wait'),
    1
  );
  // Background for-loop bounded simulation & background while-loop isolated unbounded check
  assert.equal(
    estimateWaitCommandSeconds('sleep 180 & pid=$!; for x in a b; do wait; sleep 150 & done & wait $!; kill "$pid"; wait'),
    150
  );
  assert.equal(
    estimateWaitCommandSeconds('sleep 180 & pid=$!; while wait "$pid"; do sleep 1; done & wait $!; kill "$pid"; wait'),
    1
  );
});

test('landing scan distinguishes here-strings from backslash-quoted heredocs', () => {
  assert.equal(detectLandingAction('cat <<< "$OUT"\ngit push origin main', REPO)?.action, 'push');
  assert.equal(detectLandingAction('cat <<\\EOF\ngit push origin main\nEOF', REPO), null);
  assert.equal(detectLandingAction('cat <<-\\EOF\n\tgit push origin main\n\tEOF\ngit merge topic', REPO)?.action, 'merge');
});
