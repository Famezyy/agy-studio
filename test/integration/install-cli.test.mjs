/**
 * Antigravity CLI (agy) statusline & installer regression tests.
 * Every test runs install.mjs against a throw-away HOME using Anti-Claude's built-in core/.
 * Network, launchd, CDP and font copying are disabled through env switches.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALL = path.join(REPO, 'install.mjs');
const STATUSLINE = path.join(REPO, 'cli', 'statusline.mjs');

function parseTrailingJson(s) {
  const starts = s.startsWith('{') ? [0] : [];
  for (let i = s.indexOf('\n{'); i !== -1; i = s.indexOf('\n{', i + 1)) starts.push(i + 1);
  for (let j = starts.length - 1; j >= 0; j--) {
    try {
      return JSON.parse(s.slice(starts[j]).trim());
    } catch {}
  }
  return null;
}

function makeCliHome({ withSettings = true, settingsContent = null, withDesktop = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-claude-cli-test-'));
  const cliDir = path.join(home, '.gemini', 'antigravity-cli');
  fs.mkdirSync(cliDir, { recursive: true });
  if (withSettings) {
    const data = settingsContent ?? {
      model: 'Gemini 4 Neon',
      statusLine: { type: 'command', command: 'model tokens', enabled: false },
      toolPermission: 'always-proceed'
    };
    fs.writeFileSync(path.join(cliDir, 'settings.json'), JSON.stringify(data, null, 2));
  }
  fs.writeFileSync(path.join(home, '.gemini', 'AGENTS.md'), '# my rules\n');

  if (withDesktop) {
    const agy = path.join(home, '.gemini', 'antigravity');
    fs.mkdirSync(agy, { recursive: true });
    fs.writeFileSync(path.join(agy, 'antigravity_state.pbtxt'), 'product_skin: PRODUCT_SKIN_NON_TECHNICAL\n');
    fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(path.join(home, '.gemini', 'config', 'config.json'), JSON.stringify({ userSettings: { verboseConversationSteps: false } }));
  }

  return {
    home,
    cliDir,
    read: (rel) => fs.readFileSync(path.join(home, rel), 'utf8'),
    exists: (rel) => fs.existsSync(path.join(home, rel)),
    cleanup: () => fs.rmSync(home, { recursive: true, force: true })
  };
}

function makeHome({ withPreExistingUserFiles = false, withAllUserFiles = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-claude-test-'));
  const agy = path.join(home, '.gemini', 'antigravity');
  const userDir = path.join(agy, 'anti-claude', 'user');
  fs.mkdirSync(agy, { recursive: true });
  if (withPreExistingUserFiles) {
    fs.mkdirSync(userDir, { recursive: true });
    const u = (f, c) => fs.writeFileSync(path.join(userDir, f), c);
    u('custom.css', '/* my original css */\n');
    u('config.json', JSON.stringify({ enabled: true, modules: { i18n: true } }, null, 2));
    if (withAllUserFiles) {
      u('custom.js', '/* my original js */\n');
      u('i18n.override.json', '{"Hello":"你好"}\n');
    }
  }
  fs.writeFileSync(path.join(agy, 'antigravity_state.pbtxt'), 'foo: 1\nproduct_skin: PRODUCT_SKIN_NON_TECHNICAL\n');
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'config', 'config.json'), JSON.stringify({ userSettings: { verboseConversationSteps: false, other: 1 } }));
  fs.writeFileSync(path.join(home, '.gemini', 'AGENTS.md'), '# my rules\n');
  return {
    home,
    user: (f) => path.join(userDir, f),
    read: (rel) => fs.readFileSync(path.join(home, rel), 'utf8'),
    readUser: (f) => fs.readFileSync(path.join(userDir, f), 'utf8'),
    exists: (rel) => fs.existsSync(path.join(home, rel)),
    cleanup: () => fs.rmSync(home, { recursive: true, force: true })
  };
}

function runCliInstall(h, args, env = {}) {
  const r = spawnSync(process.execPath, [INSTALL, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: h.home,
      USERPROFILE: h.home,
      APPDATA: path.join(h.home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(h.home, 'AppData', 'Local'),
      ANTI_CLAUDE_NO_NETWORK: '1',
      ANTI_CLAUDE_NO_LAUNCHD: '1',
      ANTI_CLAUDE_NO_CDP: '1',
      ANTI_CLAUDE_NO_FONTS: '1',
      ANTI_CLAUDE_NO_CLI: '1',
      ...env
    }
  });
  return { status: r.status, out: parseTrailingJson(r.stdout || ''), stdout: r.stdout, stderr: r.stderr };
}

function runDesktopInstall(h, args, env = {}) {
  return runCliInstall(h, args, { FAKE_VERIFY_OK: '1', ...env });
}

// ============================================================================
// 1. CLI statusline & --cli / --cli-only installer flows
// ============================================================================

test('statusline formats full telemetry payload and adapts to narrow terminals', async () => {
  const { formatStatusLine, stripAnsi } = await import(pathToFileURL(STATUSLINE).href);
  const payload = {
    model: { display_name: 'Gemini 4 Neon' },
    context_window: { used_percentage: 38, context_window_size: 256000 },
    vcs: { branch: 'main', dirty: true },
    workspace: { current_dir: '/Users/dev/Anti-Claude' },
    agent_state: 'working',
    terminal_width: 120
  };

  const full = formatStatusLine(payload, { noColor: true });
  assert.equal(full, 'Gemini 4 Neon · ▓▓▓░░░░░ 38% · main* · Anti-Claude · ● Working');

  const idle = formatStatusLine({ ...payload, agent_state: 'idle' }, { noColor: true });
  assert.doesNotMatch(idle, /Idle|Working/);

  const coloredHigh = formatStatusLine({ ...payload, context_window: { used_percentage: 90 } }, { noColor: false });
  assert.match(coloredHigh, /\x1b\[31m/); // red threshold >= 85%

  const narrow = formatStatusLine({ ...payload, terminal_width: 34 }, { noColor: true });
  assert.ok(stripAnsi(narrow).length <= 32, `narrow line too wide: ${narrow}`);
  assert.match(narrow, /Gemini 4 Neon/);
  assert.match(narrow, /38%/);
});

test('statusline CLI process handles valid JSON and ignores malformed stdin cleanly', () => {
  const ok = spawnSync(process.execPath, [STATUSLINE], {
    encoding: 'utf8',
    input: JSON.stringify({
      model: { display_name: 'Gemini 4 Neon' },
      context_window: { used_percentage: 25 },
      vcs: { branch: 'feat/cli', dirty: false },
      agent_state: 'thinking'
    }),
    env: { ...process.env, NO_COLOR: '1' }
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), 'Gemini 4 Neon · ▓▓░░░░░░ 25% · feat/cli · ● Thinking');

  const bad = spawnSync(process.execPath, [STATUSLINE], {
    encoding: 'utf8',
    input: '{not valid json',
    env: { ...process.env, NO_COLOR: '1' }
  });
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, '');
});

test('--cli-only installs without Desktop app, configures statusLine + AGENTS.md, and rolls back cleanly', () => {
  const h = makeCliHome({ withSettings: true, withDesktop: false });
  try {
    const beforeSettings = h.read('.gemini/antigravity-cli/settings.json');
    const beforeAgents = h.read('.gemini/AGENTS.md');

    const inst = runCliInstall(h, ['install', '--cli-only']);
    assert.equal(inst.status, 0, inst.stderr);
    assert.equal(inst.out.status, 'ok', JSON.stringify(inst.out));
    assert.equal(inst.out.mode, 'cli-only');
    assert.equal(h.exists('.gemini/antigravity-cli/anti-claude-statusline.mjs'), true);
    assert.equal(h.exists('.gemini/antigravity/theme-patch'), false, 'desktop theme-patch not touched in --cli-only');

    const settings = JSON.parse(h.read('.gemini/antigravity-cli/settings.json'));
    assert.equal(settings.model, 'Gemini 4 Neon', 'unrelated settings preserved');
    assert.equal(settings.toolPermission, 'always-proceed', 'unrelated settings preserved');
    assert.equal(settings.statusLine.enabled, true);
    assert.match(settings.statusLine.command, /anti-claude-statusline\.mjs/);
    assert.equal(h.read('.gemini/AGENTS.md'), beforeAgents, 'install --cli-only leaves ~/.gemini/AGENTS.md untouched');

    const doc = runCliInstall(h, ['doctor']);
    assert.equal(doc.status, 0);
    assert.equal(doc.out.mode, 'cli-only');
    assert.equal(doc.out.antigravityCli.statusLineInstalled, true);
    assert.equal(doc.out.antigravityCli.statusLineEnabled, true);

    const sync = runCliInstall(h, ['sync-upgrade']);
    assert.equal(sync.status, 0, sync.stderr);
    assert.equal(sync.out.mode, 'cli-only');

    const un = runCliInstall(h, ['uninstall']);
    assert.equal(un.status, 0, un.stderr);
    assert.deepEqual(JSON.parse(h.read('.gemini/antigravity-cli/settings.json')), JSON.parse(beforeSettings));
    assert.equal(h.exists('.gemini/antigravity-cli/anti-claude-statusline.mjs'), false);
    assert.equal(h.read('.gemini/AGENTS.md'), beforeAgents);
    assert.equal(h.exists('.gemini/antigravity/anti-claude'), false);

    const un2 = runCliInstall(h, ['uninstall']);
    assert.equal(un2.status, 0);
    assert.equal(un2.out.noop, true);
  } finally {
    h.cleanup();
  }
});

test('--cli-only removes settings.json on uninstall if it did not exist before install', () => {
  const h = makeCliHome({ withSettings: false, withDesktop: false });
  try {
    const inst = runCliInstall(h, ['install', '--cli-only']);
    assert.equal(inst.status, 0, inst.stderr);
    assert.equal(h.exists('.gemini/antigravity-cli/settings.json'), true);

    const un = runCliInstall(h, ['uninstall']);
    assert.equal(un.status, 0, un.stderr);
    assert.equal(h.exists('.gemini/antigravity-cli/settings.json'), false);
    assert.equal(h.exists('.gemini/antigravity-cli/anti-claude-statusline.mjs'), false);
  } finally {
    h.cleanup();
  }
});

test('desktop+cli install supports --cli and --no-cli, and respects user statusLine overrides', () => {
  const h = makeCliHome({ withSettings: true, withDesktop: true });
  try {
    const noCli = runCliInstall(h, ['install', '--no-cli']);
    assert.equal(noCli.status, 0, noCli.stderr);
    assert.equal(noCli.out.mode, 'desktop');
    assert.equal(h.exists('.gemini/antigravity-cli/anti-claude-statusline.mjs'), false);

    const withCli = runCliInstall(h, ['install', '--cli']);
    assert.equal(withCli.status, 0, withCli.stderr);
    assert.equal(withCli.out.mode, 'desktop+cli');
    assert.equal(h.exists('.gemini/antigravity-cli/anti-claude-statusline.mjs'), true);

    /* User switches to their own custom statusLine; sync-upgrade and uninstall must respect it */
    const customSettings = JSON.parse(h.read('.gemini/antigravity-cli/settings.json'));
    customSettings.statusLine = { type: 'command', command: '/usr/local/bin/my-statusline.sh', enabled: true };
    fs.writeFileSync(path.join(h.cliDir, 'settings.json'), JSON.stringify(customSettings, null, 2));

    const sync = runCliInstall(h, ['sync-upgrade']);
    assert.equal(sync.status, 0, sync.stderr);
    assert.equal(sync.out.cliLayer.settings.action, 'user_override_respected');
    assert.equal(JSON.parse(h.read('.gemini/antigravity-cli/settings.json')).statusLine.command, '/usr/local/bin/my-statusline.sh');

    const un = runCliInstall(h, ['uninstall']);
    assert.equal(un.status, 0, un.stderr);
    assert.equal(un.out.cli.settings, 'user_override_kept');
    assert.equal(JSON.parse(h.read('.gemini/antigravity-cli/settings.json')).statusLine.command, '/usr/local/bin/my-statusline.sh');
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// 2. Desktop installer, rollback, sync-upgrade & legacy migrations
// ============================================================================

test('fresh install deploys standalone user layer without mutating host config/pbtxt and uninstall removes state cleanly', () => {
  const h = makeHome({ withPreExistingUserFiles: false });
  try {
    const before = {
      pbtxt: h.read('.gemini/antigravity/antigravity_state.pbtxt'),
      configJson: h.read('.gemini/config/config.json'),
      agents: h.read('.gemini/AGENTS.md')
    };
    const inst = runDesktopInstall(h, ['install']);
    assert.equal(inst.status, 0, inst.stderr);
    assert.equal(inst.out.status, 'ok', JSON.stringify(inst.out));
    assert.equal(h.exists('.gemini/antigravity/theme-patch'), false, 'no external theme-patch directory created');
    assert.match(h.readUser('custom.js'), /__agClaudeUxDispose/);
    assert.equal(
      h.read('.gemini/antigravity/antigravity_state.pbtxt'),
      before.pbtxt,
      'install.mjs never writes antigravity_state.pbtxt'
    );
    assert.equal(
      h.read('.gemini/config/config.json'),
      before.configJson,
      'install.mjs never writes ~/.gemini/config/config.json'
    );
    assert.equal(h.read('.gemini/AGENTS.md'), before.agents, 'install.mjs leaves ~/.gemini/AGENTS.md untouched');

    const un = runDesktopInstall(h, ['uninstall']);
    assert.equal(un.status, 0, un.stderr);
    assert.equal(h.read('.gemini/antigravity/antigravity_state.pbtxt'), before.pbtxt);
    assert.equal(h.read('.gemini/config/config.json'), before.configJson);
    assert.equal(h.read('.gemini/AGENTS.md'), before.agents);
    assert.equal(h.exists('.gemini/antigravity/anti-claude'), false);
  } finally {
    h.cleanup();
  }
});

test('uninstall still restores legacy pre-v2.0 pbtxt and config.json step-unlock records', () => {
  const h = makeHome({ withPreExistingUserFiles: false });
  try {
    const inst = runDesktopInstall(h, ['install']);
    assert.equal(inst.status, 0, inst.stderr);

    // Simulate a legacy pre-v2.0 install that had mutated pbtxt & config.json and recorded rollback metadata
    const statePath = path.join(h.home, '.gemini', 'antigravity', 'anti-claude', 'install-state.json');
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    st.settings = {
      pbtxt: { changed: true, before: 'PRODUCT_SKIN_NON_TECHNICAL' },
      verbose: { changed: true, hadKey: true, before: false },
    };
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
    fs.writeFileSync(
      path.join(h.home, '.gemini', 'antigravity', 'antigravity_state.pbtxt'),
      'foo: 1\nproduct_skin: PRODUCT_SKIN_DEVELOPER\n'
    );
    fs.writeFileSync(
      path.join(h.home, '.gemini', 'config', 'config.json'),
      JSON.stringify({ userSettings: { verboseConversationSteps: true, other: 1 } })
    );

    const un = runDesktopInstall(h, ['uninstall']);
    assert.equal(un.status, 0, un.stderr);
    assert.match(h.read('.gemini/antigravity/antigravity_state.pbtxt'), /PRODUCT_SKIN_NON_TECHNICAL/);
    const cfg = JSON.parse(h.read('.gemini/config/config.json'));
    assert.equal(cfg.userSettings.verboseConversationSteps, false);
    assert.equal(cfg.userSettings.other, 1);
  } finally {
    h.cleanup();
  }
});

test('pre-existing user files are backed up on install and restored on uninstall; second uninstall is a no-op', () => {
  const h = makeHome({ withPreExistingUserFiles: true, withAllUserFiles: false });
  try {
    const beforeCss = h.readUser('custom.css');
    const beforeCfg = h.readUser('config.json');
    runDesktopInstall(h, ['install']);
    assert.ok(fs.existsSync(h.user('custom.js')));

    const un = runDesktopInstall(h, ['uninstall']);
    assert.equal(un.status, 0, un.stderr);
    assert.equal(fs.existsSync(h.user('custom.js')), false);
    assert.equal(fs.existsSync(h.user('i18n.override.json')), false);
    assert.equal(h.readUser('custom.css'), beforeCss);
    assert.equal(h.readUser('config.json'), beforeCfg);
    assert.equal(h.exists('.gemini/antigravity/anti-claude/install-state.json'), false);

    const again = runDesktopInstall(h, ['uninstall']);
    assert.equal(again.status, 0);
    assert.equal(again.out.noop, true);
    assert.equal(h.readUser('custom.css'), beforeCss);
  } finally {
    h.cleanup();
  }
});

test('sync keeps user edits: JSON overrides survive, edited CSS is not overwritten', () => {
  const h = makeHome();
  try {
    runDesktopInstall(h, ['install']);
    const cfg = JSON.parse(h.readUser('config.json'));
    assert.equal(cfg.modules.i18n, false, 'default config keeps English UI (i18n: false)');
    cfg.modules.i18n = true;
    cfg.contextLimit = 999;
    fs.writeFileSync(h.user('config.json'), JSON.stringify(cfg, null, 2));
    fs.appendFileSync(h.user('custom.css'), '\n/* my tweak */\n');

    const s = runDesktopInstall(h, ['sync-upgrade', '--force']);
    assert.equal(s.status, 0, s.stderr);
    const after = JSON.parse(h.readUser('config.json'));
    assert.equal(after.modules.i18n, true);
    assert.equal(after.contextLimit, 999);
    assert.match(h.readUser('custom.css'), /my tweak/);

    /* explicit overwrite saves the local copy first */
    const o = runDesktopInstall(h, ['sync-upgrade', '--overwrite-local']);
    assert.equal(o.status, 0);
    assert.doesNotMatch(h.readUser('custom.css'), /my tweak/);
    const saves = fs.readdirSync(path.join(h.home, '.gemini/antigravity/anti-claude/local-saves'));
    assert.ok(saves.some((f) => f.endsWith('custom.css')));
  } finally {
    h.cleanup();
  }
});

test('uninstall keeps post-install edits in a saved copy', () => {
  const h = makeHome({ withPreExistingUserFiles: true });
  try {
    runDesktopInstall(h, ['install']);
    fs.appendFileSync(h.user('custom.css'), '\n/* edited after install */\n');
    const un = runDesktopInstall(h, ['uninstall']);
    assert.equal(un.out.files.savedLocalEdits.length, 1);
    assert.match(fs.readFileSync(un.out.files.savedLocalEdits[0], 'utf8'), /edited after install/);
    assert.equal(h.readUser('custom.css'), '/* my original css */\n');
  } finally {
    h.cleanup();
  }
});

test('background sync does not re-add a removed AGENTS.md rule or re-force step settings', () => {
  const h = makeHome();
  try {
    runDesktopInstall(h, ['install']);
    fs.writeFileSync(path.join(h.home, '.gemini/AGENTS.md'), '# my rules\n');
    fs.writeFileSync(path.join(h.home, '.gemini/antigravity/antigravity_state.pbtxt'), 'product_skin: PRODUCT_SKIN_NON_TECHNICAL\n');
    const s = runDesktopInstall(h, ['sync-upgrade']);
    assert.equal(s.out.ruleStatus, 'absent_respected');
    assert.doesNotMatch(h.read('.gemini/AGENTS.md'), /anti-claude|antigravity-claude-ux/);
    assert.match(h.read('.gemini/antigravity/antigravity_state.pbtxt'), /NON_TECHNICAL/);
  } finally {
    h.cleanup();
  }
});

test('live verify ok:false is reported as partial, not success', () => {
  const h = makeHome();
  try {
    const r = runDesktopInstall(h, ['install'], { FAKE_VERIFY_OK: '0' });
    assert.equal(r.status, 0);
    assert.equal(r.out.ok, false);
    assert.equal(r.out.status, 'partial');
    assert.equal(r.out.verify.ok, false);
    assert.ok(r.out.warnings.some((w) => /verify/.test(w)));
  } finally {
    h.cleanup();
  }
});

test('legacy theme-patch installs migrate user overrides to anti-claude/user and retire theme-patch cleanly', () => {
  const h = makeHome({ withPreExistingUserFiles: false });
  try {
    /* Simulate <= v2.3.9 layout: state in anti-claude/, live files in theme-patch/user/, wrapper script in scripts/ */
    const agy = path.join(h.home, '.gemini/antigravity');
    const legacyUserDir = path.join(agy, 'theme-patch/user');
    const stateDir = path.join(agy, 'anti-claude');
    fs.mkdirSync(legacyUserDir, { recursive: true });
    fs.mkdirSync(path.join(stateDir, 'base'), { recursive: true });
    fs.mkdirSync(path.join(stateDir, 'backup'), { recursive: true });
    fs.mkdirSync(path.join(agy, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(agy, 'scripts/antigravity-font-daemon.mjs'), '// legacy wrapper\n');

    const filesMeta = {};
    for (const f of ['config.json', 'custom.css', 'custom.js', 'i18n.override.json']) {
      const tmpl = fs.readFileSync(path.join(REPO, 'user', f), 'utf8');
      fs.writeFileSync(path.join(stateDir, 'base', f), tmpl);
      fs.writeFileSync(path.join(stateDir, 'backup', f), '/* stock upstream */\n');
      fs.writeFileSync(path.join(legacyUserDir, f), tmpl);
      filesMeta[f] = { existedBefore: true, deployedSha: 'legacy' };
    }
    /* User enabled i18n in legacy theme-patch/user/config.json */
    const customCfg = JSON.parse(fs.readFileSync(path.join(legacyUserDir, 'config.json'), 'utf8'));
    customCfg.modules.i18n = true;
    fs.writeFileSync(path.join(legacyUserDir, 'config.json'), JSON.stringify(customCfg, null, 2));

    fs.writeFileSync(
      path.join(stateDir, 'install-state.json'),
      JSON.stringify({
        schema: 2,
        installedAt: Date.now() - 10000,
        options: { desktop: true, cli: false, stepUnlock: true, agentsRule: true, autoUpdate: false },
        files: filesMeta,
        settings: {},
        agentsRule: { inserted: false },
        sync: {}
      })
    );

    const s = runDesktopInstall(h, ['sync-upgrade']);
    assert.equal(s.status, 0, s.stderr);
    assert.equal(h.exists('.gemini/antigravity/theme-patch'), false, 'legacy theme-patch dir removed');
    assert.equal(h.exists('.gemini/antigravity/scripts/antigravity-font-daemon.mjs'), false, 'legacy wrapper removed');
    const migratedCfg = JSON.parse(h.readUser('config.json'));
    assert.equal(migratedCfg.modules.i18n, true, 'user config override migrated from theme-patch/user');

    const un = runDesktopInstall(h, ['uninstall']);
    assert.equal(un.status, 0, un.stderr);
    assert.equal(h.exists('.gemini/antigravity/anti-claude'), false, 'cleanly removed on uninstall after retiring theme-patch');
  } finally {
    h.cleanup();
  }
});

test('v1 installs are migrated, retire theme-patch, and uninstall cleanly', () => {
  const h = makeHome({ withPreExistingUserFiles: false });
  try {
    const agy = path.join(h.home, '.gemini/antigravity');
    const legacyUserDir = path.join(agy, 'theme-patch/user');
    const legacyBak = path.join(legacyUserDir, '.backup-before-claude-ux');
    fs.mkdirSync(legacyBak, { recursive: true });
    fs.writeFileSync(path.join(agy, 'antigravity_state.pbtxt'), 'product_skin: PRODUCT_SKIN_DEVELOPER\n');
    fs.writeFileSync(path.join(h.home, '.gemini/config/config.json'), JSON.stringify({ userSettings: { verboseConversationSteps: true } }));
    for (const f of ['custom.css', 'custom.js', 'config.json', 'i18n.override.json']) {
      fs.writeFileSync(path.join(legacyBak, f), `/* v1 bak ${f} */\n`);
      fs.copyFileSync(path.join(REPO, 'user', f), path.join(legacyUserDir, f));
    }
    const s = runDesktopInstall(h, ['sync-upgrade']);
    assert.equal(s.status, 0, s.stderr);
    assert.equal(h.exists('.gemini/antigravity/theme-patch'), false);
    const un = runDesktopInstall(h, ['uninstall']);
    assert.equal(un.status, 0);
    assert.match(un.out.settings.note, /v1/);
    assert.equal(h.exists('.gemini/antigravity/anti-claude'), false);
  } finally {
    h.cleanup();
  }
});

test('legacy claude-ux v2 installs migrate automatically to anti-claude and upgrade AGENTS.md marker', () => {
  const h = makeHome({ withPreExistingUserFiles: false });
  try {
    runDesktopInstall(h, ['install']);
    /* Simulate a pre-rename claude-ux install on disk */
    fs.renameSync(path.join(h.home, '.gemini/antigravity/anti-claude'), path.join(h.home, '.gemini/antigravity/claude-ux'));
    fs.writeFileSync(
      path.join(h.home, '.gemini/AGENTS.md'),
      '<!-- BEGIN antigravity-claude-ux -->\nold block\n<!-- END antigravity-claude-ux -->\n\n---\n\n# my rules\n'
    );
    const s = runDesktopInstall(h, ['sync-upgrade']);
    assert.equal(s.status, 0, s.stderr);
    assert.equal(h.exists('.gemini/antigravity/claude-ux'), false, 'old claude-ux state dir migrated away');
    assert.equal(h.exists('.gemini/antigravity/anti-claude/install-state.json'), true, 'new anti-claude state dir created');
    assert.equal(s.out.ruleStatus, 'retired_legacy_block');
    assert.doesNotMatch(h.read('.gemini/AGENTS.md'), /BEGIN anti-claude|BEGIN antigravity-claude-ux/);
    assert.match(h.read('.gemini/AGENTS.md'), /# my rules/);

    const un = runDesktopInstall(h, ['uninstall']);
    assert.equal(un.status, 0, un.stderr);
    assert.equal(h.read('.gemini/AGENTS.md'), '# my rules\n');
    assert.equal(h.exists('.gemini/antigravity/anti-claude'), false);
  } finally {
    h.cleanup();
  }
});

test('pure helpers: scheduling, 3-way merge, trailing JSON, semver', async () => {
  const m = await import(pathToFileURL(INSTALL).href);
  let now = 1_700_000_000_000;
  const sync = {};
  let checks = 0;
  for (let i = 0; i < 9; i++) {
    if (m.shouldCheckRemote(sync, { now })) {
      checks++;
      sync.lastRemoteCheckAt = now;
    }
    sync.lastAppliedAt = now;
    now += 12 * 3600 * 1000;
  }
  assert.equal(checks, 9);

  const base = { modules: { i18n: true, a: 1 }, preset: 'x' };
  const local = { modules: { i18n: false, a: 1 }, preset: 'x', mine: true };
  const remote = { modules: { i18n: true, a: 2, b: 3 }, preset: 'y' };
  assert.deepEqual(m.threeWayMergeJson(base, local, remote), { modules: { i18n: false, a: 2, b: 3 }, preset: 'y', mine: true });

  assert.deepEqual(m.parseTrailingJson('[daemon] hi\n{"x":1}\nnoise? no\n{\n  "ok": false\n}\n'), { ok: false });
  assert.ok(m.compareSemver('5.4.0', '5.3.9') > 0);
  assert.equal(m.compareSemver('5.3.0', '5.3.0'), 0);
});
