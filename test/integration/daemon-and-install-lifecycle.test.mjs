/**
 * Integration tests for daemon lifecycle, PID & macOS CDP bootstrap, project/sidecar storage,
 * installer & CLI subcommands, and local overview snapshot git status collection.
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
const HERMETIC_DAEMON_STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-daemon-state-'));
process.env.ANTI_CLAUDE_STATE_DIR = HERMETIC_DAEMON_STATE;
process.on('exit', () => {
  try {
    fs.rmSync(HERMETIC_DAEMON_STATE, { recursive: true, force: true });
  } catch {}
});

function parseTrailingJson(s) {
  const str = String(s || '');
  const starts = str.startsWith('{') ? [0] : [];
  for (let i = str.indexOf('\n{'); i !== -1; i = str.indexOf('\n{', i + 1)) starts.push(i + 1);
  for (let j = starts.length - 1; j >= 0; j--) {
    try {
      return JSON.parse(str.slice(starts[j]).trim());
    } catch {}
  }
  return null;
}

function makeSandboxHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-audit-home-'));
  const agy = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(agy, { recursive: true });
  fs.writeFileSync(path.join(agy, 'antigravity_state.pbtxt'), 'product_skin: PRODUCT_SKIN_NON_TECHNICAL\n');
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.gemini', 'config', 'config.json'),
    JSON.stringify({ userSettings: { verboseConversationSteps: false } })
  );
  fs.writeFileSync(path.join(home, '.gemini', 'AGENTS.md'), '# my global rules\n');
  return {
    home,
    cleanup: () => fs.rmSync(home, { recursive: true, force: true })
  };
}

function runInstallCli(home, args, extraEnv = {}) {
  const r = spawnSync(process.execPath, [INSTALL, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      ANTI_CLAUDE_NO_NETWORK: '1',
      ANTI_CLAUDE_NO_LAUNCHD: '1',
      ANTI_CLAUDE_NO_CDP: '1',
      ANTI_CLAUDE_NO_FONTS: '1',
      ANTI_CLAUDE_NO_CLI: '1',
      FAKE_VERIFY_OK: '1',
      ...extraEnv
    }
  });
  return { status: r.status, out: parseTrailingJson(r.stdout), stdout: r.stdout, stderr: r.stderr };
}

test('[Audit #1 & #9-R2] unified WYSIWYG AGENTS.md read/write preserves attachments, strips --- divider on clear, and migrates legacy schema 1', async () => {
  const daemon = await import(pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-proj-partial-'));
  const projDir = path.join(tmpRoot, 'my-proj');
  const legacyDir = path.join(tmpRoot, 'legacy-proj');
  const linkedDir = path.join(tmpRoot, 'linked-lib');
  const extSrc = path.join(tmpRoot, 'spec.md');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.mkdirSync(linkedDir, { recursive: true });
  fs.writeFileSync(extSrc, '# Spec Document\nImportant details.\n');
  fs.writeFileSync(path.join(projDir, 'AGENTS.md'), '# Existing Project Rules\nKeep me intact.\n');

  try {
    /* 1. Direct WYSIWYG read: pre-existing AGENTS.md is immediately surfaced as `instructions` */
    const preRead = daemon.saveProjectContext(
      {
        dirPath: projDir,
        files: [{ action: 'add', sourcePath: extSrc, name: 'spec.md' }],
        extraFolders: [{ name: 'linked-lib', absPath: linkedDir }]
      },
      { registryFile: null }
    );
    assert.equal(preRead.ok, true);
    assert.equal(preRead.instructions, '# Existing Project Rules\nKeep me intact.');
    assert.equal(preRead.hasAgentsMd, true);
    assert.equal(preRead.files.length, 1);
    assert.equal(preRead.extraFolders.length, 1);
    const managedPath = preRead.files[0].absPath;
    assert.equal(fs.existsSync(managedPath), true, 'managed attachment copy created');

    /* 2. Partial update with ONLY `instructions` updates AGENTS.md body while preserving files & folders at bottom */
    const afterInstOnly = daemon.saveProjectContext(
      {
        dirPath: projDir,
        instructions: '# Updated Project Rules\nEdited directly in UI.'
      },
      { registryFile: null }
    );
    assert.equal(afterInstOnly.ok, true);
    assert.equal(afterInstOnly.instructions, '# Updated Project Rules\nEdited directly in UI.');
    assert.equal(afterInstOnly.files.length, 1, 'attachment preserved on instructions-only save');
    assert.equal(afterInstOnly.extraFolders.length, 1, 'linked folder preserved on instructions-only save');
    assert.equal(fs.existsSync(managedPath), true, 'managed copy on disk still exists');
    const diskWithFooter = fs.readFileSync(path.join(projDir, 'AGENTS.md'), 'utf8');
    assert.equal(diskWithFooter.startsWith('# Updated Project Rules\nEdited directly in UI.\n\n---\n\n<!-- BEGIN anti-claude-project -->'), true);

    /* 3. Removing attachments/folders while keeping instructions strips managed footer AND `---` cleanly */
    const filesCleared = daemon.saveProjectContext(
      {
        dirPath: projDir,
        files: [],
        extraFolders: []
      },
      { registryFile: null }
    );
    assert.equal(filesCleared.ok, true);
    assert.equal(filesCleared.files.length, 0);
    assert.equal(fs.existsSync(managedPath), false, 'explicit empty files array removes managed copy');
    const cleanAgents = fs.readFileSync(path.join(projDir, 'AGENTS.md'), 'utf8');
    assert.equal(cleanAgents, '# Updated Project Rules\nEdited directly in UI.\n');
    assert.equal(cleanAgents.includes('---'), false, 'no orphan --- divider left behind');
    assert.equal(fs.existsSync(path.join(projDir, '.anti-claude')), false, '.anti-claude dir removed when only AGENTS.md prose remains');

    /* 4. Legacy schema 1 project merges both outside AGENTS.md rules and legacy managed instructions without loss */
    fs.mkdirSync(path.join(legacyDir, '.anti-claude'), { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, '.anti-claude', 'project-context.json'),
      JSON.stringify({ schema: 1, instructions: 'Legacy modal note', files: [], extraFolders: [], scheduledTasks: [] })
    );
    fs.writeFileSync(
      path.join(legacyDir, 'AGENTS.md'),
      '<!-- BEGIN anti-claude-project -->\n## Project Context & Instructions\n\nLegacy modal note\n<!-- END anti-claude-project -->\n\n---\n\n# Repo Base Rules\n'
    );
    const migrated = daemon.saveProjectContext({ dirPath: legacyDir }, { registryFile: null });
    assert.equal(migrated.instructions, '# Repo Base Rules\n\nLegacy modal note');
    assert.equal(fs.readFileSync(path.join(legacyDir, 'AGENTS.md'), 'utf8'), '# Repo Base Rules\n\nLegacy modal note\n');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('[Audit #7 & R2-#1] PID management never kills unrelated processes and reclaims stale reused PIDs', async () => {
  const daemon = await import(pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href);
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-pid-test-'));
  const pidFile = path.join(tmpState, 'daemon.pid');
  const killed = [];

  try {
    assert.equal(
      daemon.isOwnDaemonProcess(42424, {
        killProbe: () => true,
        commandReader: () => 'sleep 60'
      }),
      false,
      'sleep 60 is not recognized as Anti-Claude daemon'
    );
    assert.equal(
      daemon.isOwnDaemonProcess(42425, {
        killProbe: () => true,
        commandReader: () => '/opt/homebrew/bin/node /Users/dev/Anti-Claude/core/daemon.mjs --user-dir /x'
      }),
      true,
      'node core/daemon.mjs is recognized as Anti-Claude daemon'
    );

    /* Stale PID reused by unrelated process (`sleep 60`): must NOT send SIGTERM */
    fs.writeFileSync(pidFile, '42424\n');
    daemon.claimPidFile({
      pidFile,
      stateDir: tmpState,
      runOnce: false,
      bindExit: false,
      isDaemonFn: () => false,
      killFn: (pid, sig) => killed.push([pid, sig])
    });
    assert.equal(killed.length, 0, 'unrelated process was not killed');
    assert.equal(fs.readFileSync(pidFile, 'utf8').trim(), String(process.pid));

    /* checkPidOwnership reclaims PID file instead of exiting when owner is a live non-daemon PID */
    fs.writeFileSync(pidFile, '42424\n');
    let supersededCalled = false;
    const status = daemon.checkPidOwnership({
      pidFile,
      stateDir: tmpState,
      runOnce: false,
      isDaemonFn: () => false,
      onSuperseded: () => {
        supersededCalled = true;
      }
    });
    assert.equal(status, 'reclaimed_stale');
    assert.equal(supersededCalled, false);
    assert.equal(fs.readFileSync(pidFile, 'utf8').trim(), String(process.pid));
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('[Audit #5] macOS cold-boot waitForMacRelaunchReady waits past 900ms SingletonLock release and launches cleanly', async () => {
  const daemon = await import(pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href);
  let clockMs = 0;
  let opened = 0;

  const res = await daemon.waitForMacRelaunchReady({
    targetPid: 66954,
    isProcessAlive: () => clockMs < 150, // exits at 150ms
    listMainProcs: async () => [], // no replacement process
    hasLock: () => clockMs < 950, // SingletonLock lingers until 950ms (> 350ms initial settle)
    onReadyToOpen: async () => {
      opened += 1;
    },
    nowFn: () => clockMs,
    sleepFn: async (ms) => {
      clockMs += ms;
    },
    pollMs: 120,
    initialSettleMs: 350
  });

  assert.equal(res.relaunched, true);
  assert.equal(opened, 1, 'relaunch executed once SingletonLock cleared at ~950ms');
  assert.ok(clockMs >= 950 && clockMs < 2000);

  /* Also verify abort when Electron's own replacement process spawns during settle */
  let openedWhenReplaced = 0;
  const replaced = await daemon.waitForMacRelaunchReady({
    targetPid: 66955,
    isProcessAlive: () => false,
    listMainProcs: async () => [{ pid: 67001, age: 0, hasCdp: false }],
    hasLock: () => true,
    onReadyToOpen: async () => {
      openedWhenReplaced += 1;
    },
    nowFn: () => 0,
    sleepFn: async () => {}
  });
  assert.equal(replaced.relaunched, false);
  assert.equal(replaced.reason, 'replaced_by_other_instance');
  assert.equal(openedWhenReplaced, 0);
});

test('macOS CDP bootstrap preserves proxy/TLS env vars and space-separated proxy flags without persisting credentials', async () => {
  const bootstrap = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'cdp-bootstrap.mjs')).href);

  const mainBin = '/Applications/Antigravity.app/Contents/MacOS/Antigravity';
  const cmd = `${mainBin} --foo=bar`;
  const psLine =
    `${cmd} HOME=/Users/alice SSH_AUTH_SOCK=/tmp/ssh.sock OPENAI_API_KEY=sk-secret ` +
    `HTTPS_PROXY=http://127.0.0.1:7890 all_proxy=socks5://127.0.0.1:7891 ` +
    `SSL_CERT_FILE=/Users/My User/ca.pem NO_PROXY=localhost, 127.0.0.1 ` +
    `EMPTY_PROXY= HTTP_PROXY= `;
  const envExtracted = bootstrap.extractPreservedEnvFromPsOutput(psLine, cmd);
  assert.deepEqual(envExtracted, {
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    all_proxy: 'socks5://127.0.0.1:7891',
    SSL_CERT_FILE: '/Users/My User/ca.pem',
    NO_PROXY: 'localhost, 127.0.0.1'
  });
  assert.equal(Object.hasOwn(envExtracted, 'SSH_AUTH_SOCK'), false);
  assert.equal(Object.hasOwn(envExtracted, 'OPENAI_API_KEY'), false);
  assert.equal(Object.hasOwn(envExtracted, 'HOME'), false);
  assert.deepEqual(
    bootstrap.extractPreservedEnvFromPsOutput(`${cmd} HTTP_PROXY=http://bad\nvalue`, cmd),
    {}
  );

  const parsedProxy = bootstrap.parseLaunchExtraArgs(
    `${mainBin} --proxy-server=http://127.0.0.1:7890 --proxy-pac-url http://127.0.0.1:7890/pac --proxy-server http://127.0.0.1:8888`,
    mainBin
  );
  assert.equal(parsedProxy.hasCustomProfile, false);
  assert.equal(parsedProxy.hasAmbiguousArgs, false);
  assert.deepEqual(parsedProxy.extraArgs, [
    '--proxy-server=http://127.0.0.1:7890',
    '--proxy-pac-url',
    'http://127.0.0.1:7890/pac',
    '--proxy-server',
    'http://127.0.0.1:8888'
  ]);

  const parsedProfile = bootstrap.parseLaunchExtraArgs(`${mainBin} --user-data-dir=/tmp/prof`, mainBin);
  assert.equal(parsedProfile.hasCustomProfile, true);
  const parsedAmbiguous = bootstrap.parseLaunchExtraArgs(`${mainBin} nonexistent-arg-token`, mainBin);
  assert.equal(parsedAmbiguous.hasAmbiguousArgs, true);

  const openArgs = bootstrap.buildMacOpenArgs(
    '/Applications/Antigravity.app',
    ['--proxy-server', 'http://127.0.0.1:7890'],
    { HTTPS_PROXY: 'http://127.0.0.1:7890', OPENAI_API_KEY: 'sk-secret' },
    true
  );
  assert.deepEqual(openArgs, [
    '-n',
    '-a',
    '/Applications/Antigravity.app',
    '--env',
    'HTTPS_PROXY=http://127.0.0.1:7890',
    '--args',
    '--proxy-server',
    'http://127.0.0.1:7890',
    '--remote-debugging-port=0'
  ]);
  assert.deepEqual(
    bootstrap.buildMacOpenArgs('/Applications/Antigravity.app', [], {}, false),
    ['-a', '/Applications/Antigravity.app', '--args', '--remote-debugging-port=0']
  );

  const diskSafe = bootstrap.stripCredentialEnvForDisk({
    HTTP_PROXY: 'http://user:pass@127.0.0.1:7890',
    ALL_PROXY: 'socks5://u:p@host:1080',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    SSL_CERT_FILE: '/Users/My User/ca.pem'
  });
  assert.deepEqual(diskSafe, {
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    SSL_CERT_FILE: '/Users/My User/ca.pem'
  });
});

test('[Audit #14 & R2-#8] editing native scheduled task preserves multi-folder workspace_uris; foreign sidecar delete is rejected', async () => {
  const daemon = await import(pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-sidecar-test-'));
  const projA = path.join(tmpRoot, 'proj-a');
  const projB = path.join(tmpRoot, 'proj-b');
  const unrelatedDir = path.join(tmpRoot, 'other-proj');
  const sidecarsDir = path.join(tmpRoot, 'sidecars');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.mkdirSync(unrelatedDir, { recursive: true });

  try {
    const uriA = pathToFileURL(projA).href;
    const uriB = pathToFileURL(projB).href;
    const uriOther = pathToFileURL(unrelatedDir).href;

    const nativeScDir = path.join(sidecarsDir, 'native-multi-ws');
    fs.mkdirSync(nativeScDir, { recursive: true });
    fs.writeFileSync(
      path.join(nativeScDir, 'sidecar.json'),
      JSON.stringify(
        {
          builtin: 'schedule',
          display_name: 'Old Name',
          description: 'Multi-workspace job',
          args: ['CRON_TZ=Asia/Shanghai 0 9 * * *', 'agentapi', 'new-conversation', '--', 'Check status'],
          restart_policy: 'always',
          agent_permissions: { workspace_uris: [uriA, uriB] }
        },
        null,
        2
      )
    );

    const foreignScDir = path.join(sidecarsDir, 'foreign-automation');
    fs.mkdirSync(foreignScDir, { recursive: true });
    fs.writeFileSync(
      path.join(foreignScDir, 'sidecar.json'),
      JSON.stringify({
        builtin: 'schedule',
        display_name: 'Foreign Job',
        args: ['0 8 * * *', 'agentapi', 'new-conversation', '--', 'Do other work'],
        agent_permissions: { workspace_uris: [uriOther] }
      })
    );

    /* Rename native task without changing folderPath -> both workspace_uris must survive */
    const saved = daemon.saveProjectScheduledTask(
      {
        dirPath: projA,
        task: {
          id: 'sidecar:native-multi-ws',
          sidecarId: 'native-multi-ws',
          name: 'Renamed Multi-WS Job',
          description: 'Multi-workspace job',
          instructions: 'Check status',
          folderPath: projA,
          frequency: 'daily',
          time: '09:00',
          timezone: 'Asia/Shanghai'
        }
      },
      { sidecarsDir }
    );
    assert.equal(saved.ok, true);
    const updatedSc = JSON.parse(fs.readFileSync(path.join(nativeScDir, 'sidecar.json'), 'utf8'));
    assert.equal(updatedSc.display_name, 'Renamed Multi-WS Job');
    assert.deepEqual(updatedSc.agent_permissions.workspace_uris, [uriA, uriB], 'both workspace_uris preserved');

    /* Attempting to delete a sidecar belonging to another project must be blocked */
    const delForeign = daemon.deleteProjectScheduledTask(
      { dirPath: projA, taskId: 'sidecar:foreign-automation', sidecarId: 'foreign-automation' },
      { sidecarsDir }
    );
    assert.equal(delForeign.ok, false);
    assert.equal(delForeign.error, 'sidecar_not_in_project');
    assert.equal(fs.existsSync(foreignScDir), true, 'foreign sidecar untouched');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('[Audit R2-#10] createLocalSkill & createLocalAgent escape colons, hashes, backslashes, and quotes in YAML frontmatter', async () => {
  const daemon = await import(pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-yaml-test-'));
  const skillsDir = path.join(tmpRoot, 'skills');
  const agentsDir = path.join(tmpRoot, 'agents');

  try {
    const sk = daemon.createLocalSkill(
      {
        name: 'Audit: Check #1',
        description: 'Path C:\\Users\\test\\notes and "quoted" value',
        instructions: 'Run check.'
      },
      { skillsDir }
    );
    assert.equal(sk.ok, true);
    const skillMd = fs.readFileSync(sk.skillMdPath, 'utf8');
    assert.match(skillMd, /^---\nname: "Audit: Check #1"\ndescription: "Path C:\\\\Users\\\\test\\\\notes and \\"quoted\\" value"\n---/);

    const ag = daemon.createLocalAgent(
      {
        name: 'reviewer-pro',
        description: 'Handles C:\\temp\\x: #tag "safe"',
        systemPrompt: 'Review carefully.'
      },
      { agentsDir }
    );
    assert.equal(ag.ok, true);
    const agentMd = fs.readFileSync(ag.filePath, 'utf8');
    assert.match(agentMd, /description: "Handles C:\\\\temp\\\\x: #tag \\"safe\\""/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('[Audit #2 & R2-#2] first-time install preserves standalone theme-patch user files and archives extra custom files', () => {
  const h = makeSandboxHome();
  try {
    const legacyPatchDir = path.join(h.home, '.gemini', 'antigravity', 'theme-patch');
    const legacyUserDir = path.join(legacyPatchDir, 'user');
    fs.mkdirSync(legacyUserDir, { recursive: true });
    fs.writeFileSync(path.join(legacyUserDir, 'custom.css'), '/* standalone theme-patch custom css */\n');
    fs.writeFileSync(path.join(legacyUserDir, 'my-extra-snippet.css'), 'body { --my-var: 1; }\n');

    const inst = runInstallCli(h.home, ['install']);
    assert.equal(inst.status, 0, inst.stderr);
    assert.ok(inst.out.legacyMigration.backupDir, 'standalone theme-patch archived to backupDir');
    assert.equal(
      fs.readFileSync(path.join(inst.out.legacyMigration.backupDir, 'user', 'my-extra-snippet.css'), 'utf8'),
      'body { --my-var: 1; }\n',
      'custom extra file preserved in archive'
    );
    assert.equal(
      fs.readFileSync(path.join(inst.out.legacyMigration.backupDir, 'user', 'custom.css'), 'utf8'),
      '/* standalone theme-patch custom css */\n'
    );

    /* Uninstalling restores the user's pre-existing custom.css */
    const un = runInstallCli(h.home, ['uninstall']);
    assert.equal(un.status, 0, un.stderr);
    assert.equal(
      fs.readFileSync(path.join(h.home, '.gemini', 'antigravity', 'anti-claude', 'user', 'custom.css'), 'utf8'),
      '/* standalone theme-patch custom css */\n',
      'pre-existing standalone custom.css restored on uninstall'
    );
  } finally {
    h.cleanup();
  }
});

test('[Audit #3] migrating from v1 with user-modified CSS preserves modified CSS and writes new template to incoming/', () => {
  const h = makeSandboxHome();
  try {
    const agy = path.join(h.home, '.gemini', 'antigravity');
    const legacyUserDir = path.join(agy, 'theme-patch', 'user');
    const legacyBak = path.join(legacyUserDir, '.backup-before-claude-ux');
    fs.mkdirSync(legacyBak, { recursive: true });
    for (const f of ['custom.css', 'custom.js', 'config.json', 'i18n.override.json']) {
      fs.writeFileSync(path.join(legacyBak, f), `/* stock ${f} */\n`);
      fs.copyFileSync(path.join(REPO, 'user', f), path.join(legacyUserDir, f));
    }
    /* User customized v1 custom.css */
    fs.writeFileSync(path.join(legacyUserDir, 'custom.css'), '/* user v1 custom css modification */\n.my-rule { color: red; }\n');

    const up = runInstallCli(h.home, ['sync-upgrade']);
    assert.equal(up.status, 0, up.stderr);
    const liveCss = fs.readFileSync(path.join(agy, 'anti-claude', 'user', 'custom.css'), 'utf8');
    assert.match(liveCss, /user v1 custom css modification/, 'modified v1 CSS was NOT overwritten');
    assert.equal(
      fs.existsSync(path.join(agy, 'anti-claude', 'incoming', 'custom.css')),
      true,
      'new template saved alongside in incoming/custom.css for comparison'
    );
  } finally {
    h.cleanup();
  }
});

test('[Audit #9 & #10 & R2-#5] --cli-only does not disable existing desktop upgrades; uninstall preserves local-saves backups', () => {
  const h = makeSandboxHome();
  try {
    const cliDir = path.join(h.home, '.gemini', 'antigravity-cli');
    fs.mkdirSync(cliDir, { recursive: true });

    /* 1. Install Desktop first */
    const inst = runInstallCli(h.home, ['install']);
    assert.equal(inst.status, 0, inst.stderr);

    /* 2. Run `install --cli-only` on top of existing Desktop install */
    const cliInst = runInstallCli(h.home, ['install', '--cli-only']);
    assert.equal(cliInst.status, 0, cliInst.stderr);
    assert.equal(cliInst.out.mode, 'desktop+cli', 'existing desktop mode preserved');

    /* Remove desktop custom.css -> sync-upgrade must still restore it! */
    const cssPath = path.join(h.home, '.gemini', 'antigravity', 'anti-claude', 'user', 'custom.css');
    fs.rmSync(cssPath, { force: true });
    const sync = runInstallCli(h.home, ['sync-upgrade', '--force']);
    assert.equal(sync.status, 0, sync.stderr);
    assert.equal(fs.existsSync(cssPath), true, 'desktop CSS restored by sync-upgrade after --cli-only');

    /* Positive flags re-enable previously disabled options */
    runInstallCli(h.home, ['install', '--no-step-unlock', '--no-agents-rule']);
    const reEnabled = runInstallCli(h.home, ['install', '--step-unlock', '--agents-rule']);
    assert.equal(reEnabled.status, 0);
    const st = JSON.parse(
      fs.readFileSync(path.join(h.home, '.gemini', 'antigravity', 'anti-claude', 'install-state.json'), 'utf8')
    );
    assert.equal(st.options.stepUnlock, true);
    assert.equal(st.options.agentsRule, true);

    /* 3. Edit CSS, run `sync-upgrade --overwrite-local` (creates only copy in local-saves/), then `uninstall` */
    fs.appendFileSync(cssPath, '\n/* precious local tweak before overwrite */\n');
    const ov = runInstallCli(h.home, ['sync-upgrade', '--overwrite-local']);
    assert.equal(ov.status, 0);

    const un = runInstallCli(h.home, ['uninstall']);
    assert.equal(un.status, 0, un.stderr);
    assert.ok(un.out.files.savedLocalEdits.length >= 1, 'local-saves backup preserved and listed on uninstall');
    const preservedFile = un.out.files.savedLocalEdits.find((p) => p.endsWith('custom.css'));
    assert.ok(preservedFile && fs.existsSync(preservedFile), 'preserved backup exists outside removed state dir');
    assert.match(fs.readFileSync(preservedFile, 'utf8'), /precious local tweak before overwrite/);
  } finally {
    h.cleanup();
  }
});

test('[Audit #11 & R2-M6] validateSourceRoot rejects missing/corrupt JSON and unknown CLI subcommand exits non-zero', async () => {
  const installer = await import(pathToFileURL(INSTALL).href);
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-bad-src-'));
  try {
    fs.mkdirSync(path.join(fakeRoot, 'core'), { recursive: true });
    fs.mkdirSync(path.join(fakeRoot, 'user'), { recursive: true });
    fs.mkdirSync(path.join(fakeRoot, 'cli'), { recursive: true });
    for (const rel of ['install.mjs', 'core/daemon.mjs', 'core/runtime.js', 'user/custom.js', 'cli/statusline.mjs']) {
      fs.writeFileSync(path.join(fakeRoot, rel), 'export const ok = 1;\n');
    }
    fs.writeFileSync(path.join(fakeRoot, 'core', 'base.css'), '/* css */\n');
    /* 1 invalid JSON + 2 missing JSON files */
    fs.writeFileSync(path.join(fakeRoot, 'core', 'i18n.json'), '{corrupt json');

    const res = installer.validateSourceRoot(fakeRoot);
    assert.equal(res.ok, false, 'validation must fail on corrupt and missing JSON');
    assert.equal(res.problems.length, 3);
  } finally {
    fs.rmSync(fakeRoot, { recursive: true, force: true });
  }

  const h = makeSandboxHome();
  try {
    const typo = runInstallCli(h.home, ['isntall']);
    assert.equal(typo.status, 1, 'unknown subcommand exits with status 1');
    assert.match(JSON.stringify(typo.out), /unknown command: isntall/);
  } finally {
    h.cleanup();
  }
});

test('[Audit #16] CLI statusline measures CJK East Asian display column width accurately', async () => {
  const { formatStatusLine, stringDisplayWidth } = await import(pathToFileURL(path.join(REPO, 'cli', 'statusline.mjs')).href);

  assert.equal(stringDisplayWidth('测试模型 · 项目功能开发测试分支'), 31);

  const out28 = formatStatusLine(
    {
      model: { display_name: '测试模型' },
      vcs: { branch: '项目功能开发测试分支', dirty: false },
      terminal_width: 28
    },
    { noColor: true }
  );
  assert.ok(
    stringDisplayWidth(out28) <= 26,
    `expected display width <= 26 on 28-col terminal, got ${stringDisplayWidth(out28)} ("${out28}")`
  );
  assert.equal(out28, '测试模型');

  const ultraLong = formatStatusLine(
    {
      model: { display_name: '超长中文测试模型名称超过二十八列终端宽度上限' },
      terminal_width: 28
    },
    { noColor: false }
  );
  assert.ok(stringDisplayWidth(ultraLong) <= 26, `truncated CJK model width <= 26, got ${stringDisplayWidth(ultraLong)}`);
});

test('[Audit-2026-11-21 · Installer] preserves backup on corrupt state, respects statusLine on re-install, spares native ac-* sidecars, keeps symlink/mode, valid Win VBS', async () => {
  const installer = await import(pathToFileURL(path.join(REPO, 'install.mjs')).href);

  /* Bug #36: Windows VBS quoting for space + CJK username */
  const vbs = installer.buildWinStartupVbs(
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\Users\\张三\\Anti-Claude\\core\\daemon.mjs',
    'C:\\Users\\张三\\.gemini\\user'
  );
  assert.doesNotMatch(vbs, /""""/, 'VBS does not double-escape quotes into invalid quadruple quotes');
  assert.match(vbs, /ChrW\(24352\)/, 'VBS encodes CJK characters with ChrW()');
  assert.match(vbs, /sh\.Run "/, 'VBS emits clean WScript.Shell Run invocation');

  const h = makeSandboxHome();
  try {
    /* Pre-existing user CSS and symlinked AGENTS.md with 0600 permissions */
    const agyUserDir = path.join(h.home, '.gemini', 'antigravity', 'anti-claude', 'user');
    fs.mkdirSync(agyUserDir, { recursive: true });
    fs.writeFileSync(path.join(agyUserDir, 'custom.css'), '/* original user css */\n', 'utf8');

    const realAgents = path.join(h.home, 'real-AGENTS.md');
    fs.writeFileSync(realAgents, '# Personal Rules\n', { mode: 0o600 });
    const agentsPath = path.join(h.home, '.gemini', 'AGENTS.md');
    if (process.platform !== 'win32') {
      fs.chmodSync(realAgents, 0o600);
      fs.rmSync(agentsPath, { force: true });
      fs.symlinkSync(realAgents, agentsPath);
    }

    /* Official automation whose folder happens to start with ac- (no created_by: 'anti-claude') */
    const nativeAcSidecar = path.join(h.home, '.gemini', 'config', 'sidecars', 'ac-official-report');
    fs.mkdirSync(nativeAcSidecar, { recursive: true });
    fs.writeFileSync(
      path.join(nativeAcSidecar, 'sidecar.json'),
      JSON.stringify({ builtin: 'schedule', display_name: 'Official AC Job', args: ['0 9 * * *'] })
    );
    const oursSidecar = path.join(h.home, '.gemini', 'config', 'sidecars', 'ac-ours-task');
    fs.mkdirSync(oursSidecar, { recursive: true });
    fs.writeFileSync(
      path.join(oursSidecar, 'sidecar.json'),
      JSON.stringify({ builtin: 'schedule', created_by: 'anti-claude', display_name: 'Ours', args: ['0 9 * * *'] })
    );

    /* CLI settings setup */
    const cliDir = path.join(h.home, '.gemini', 'antigravity-cli');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(path.join(cliDir, 'settings.json'), JSON.stringify({ toolPermission: 'ask' }, null, 2));

    const inst1 = runInstallCli(h.home, ['install', '--cli']);
    assert.equal(inst1.status, 0, inst1.stderr);

    /* Bug #35: symlink & 0600 mode preserved on AGENTS.md */
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(agentsPath).isSymbolicLink(), true, 'AGENTS.md symlink preserved');
      assert.equal(fs.statSync(realAgents).mode & 0o777, 0o600, 'AGENTS.md target 0600 mode preserved');
    }

    /* Bug #6: User sets custom statusLine, then re-runs install -> custom statusLine must be respected */
    const customSettings = JSON.parse(fs.readFileSync(path.join(cliDir, 'settings.json'), 'utf8'));
    customSettings.statusLine = { type: 'command', command: '/usr/local/bin/user-custom-sl', enabled: true };
    fs.writeFileSync(path.join(cliDir, 'settings.json'), JSON.stringify(customSettings, null, 2));

    const inst2 = runInstallCli(h.home, ['install', '--cli']);
    assert.equal(inst2.status, 0, inst2.stderr);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(cliDir, 'settings.json'), 'utf8')).statusLine.command,
      '/usr/local/bin/user-custom-sl',
      're-running install preserves user custom statusLine'
    );

    /* Bug #5: Corrupt install-state.json -> re-running install must NOT overwrite original backup/custom.css */
    const stateFile = path.join(h.home, '.gemini', 'antigravity', 'anti-claude', 'install-state.json');
    fs.writeFileSync(stateFile, '{corrupt json', 'utf8');
    const inst3 = runInstallCli(h.home, ['install']);
    assert.equal(inst3.status, 0, inst3.stderr);
    const bakCss = fs.readFileSync(
      path.join(h.home, '.gemini', 'antigravity', 'anti-claude', 'backup', 'custom.css'),
      'utf8'
    );
    assert.equal(bakCss, '/* original user css */\n', 'pre-install backup survives corrupt install-state.json');

    /* Bug #3: Uninstall deletes anti-claude sidecar but spares native ac-* sidecar */
    const un = runInstallCli(h.home, ['uninstall']);
    assert.equal(un.status, 0, un.stderr);
    assert.equal(fs.existsSync(nativeAcSidecar), true, 'official ac-* sidecar is NOT deleted on uninstall');
    assert.equal(fs.existsSync(oursSidecar), false, 'anti-claude owned sidecar is removed on uninstall');
  } finally {
    h.cleanup();
  }
});

test('[claudeUxOverviewPanel] collectOverviewSnapshot reads local config safely without leaking secrets', async () => {
  const daemon = await import(pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ov-snap-'));
  const homeDir = path.join(tmpRoot, 'home');
  const geminiDir = path.join(homeDir, '.gemini');
  const configDir = path.join(geminiDir, 'config');
  const skillsDir = path.join(configDir, 'skills');
  const agentsDir = path.join(configDir, 'agents');
  const builtinSkillsDir = path.join(geminiDir, 'antigravity', 'builtin', 'skills');
  const projDir = path.join(tmpRoot, 'demo-proj');

  try {
    fs.mkdirSync(path.join(skillsDir, 'demo-skill'), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, 'demo-skill', 'SKILL.md'), '# Demo Skill\n');
    fs.mkdirSync(path.join(builtinSkillsDir, 'builtin-one'), { recursive: true });
    fs.writeFileSync(path.join(builtinSkillsDir, 'builtin-one', 'SKILL.md'), '# Builtin\n');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(path.join(agentsDir, 'helper.md'), '# Helper Agent\n');
    fs.mkdirSync(path.join(configDir, 'plugins', 'gcalendar'), { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'plugins', 'gcalendar', 'plugin.json'),
      JSON.stringify({ name: 'gcalendar', displayName: 'Google Calendar' })
    );
    fs.writeFileSync(
      path.join(configDir, 'config.json'),
      JSON.stringify({
        plugins: {
          gcalendar: { installedFrom: { id: 'official/gcalendar', version: '0.0.8' } }
        }
      })
    );
    fs.writeFileSync(
      path.join(configDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          atlassian: { command: '/usr/local/bin/acli', args: ['mcp'], env: { SECRET: 'top-secret-token' } },
          disabledOne: { disabled: true, args: ['--token=abc'] }
        }
      })
    );
    fs.writeFileSync(path.join(geminiDir, 'AGENTS.md'), '# Global\n');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'AGENTS.md'), '# Project rules\n');

    const snap = daemon.collectOverviewSnapshot(
      { dirPath: projDir },
      { homeDir, geminiDir, configDir, skillsDir, agentsDir, builtinSkillsDir, skipGit: true }
    );
    assert.equal(snap.ok, true);
    assert.equal(snap.workspace.dirPath, path.resolve(projDir));
    assert.equal(snap.rules.length, 2);
    assert.equal(snap.skills.total, 2);
    assert.equal(snap.skills.userCount, 1);
    assert.equal(snap.agents.total, 1);
    assert.equal(snap.agents.items[0].name, 'helper');
    const connIds = snap.connectors.map((c) => c.id);
    assert.deepEqual(connIds, ['atlassian', 'gcalendar']);
    const serialized = JSON.stringify(snap);
    assert.equal(serialized.includes('top-secret-token'), false, 'MCP env secrets never leak');
    assert.equal(serialized.includes('--token=abc'), false, 'disabled MCP args never leak');

    /* Verify async git status counts both staged and unstaged changes without blocking */
    const gitInit = spawnSync('git', ['-C', projDir, 'init'], { encoding: 'utf8' });
    if (gitInit.status === 0) {
      spawnSync('git', ['-C', projDir, 'config', 'user.email', 'test@example.com']);
      spawnSync('git', ['-C', projDir, 'config', 'user.name', 'Tester']);
      spawnSync('git', ['-C', projDir, 'add', 'AGENTS.md']);
      spawnSync('git', ['-C', projDir, 'commit', '-m', 'init']);
      fs.writeFileSync(path.join(projDir, 'staged.txt'), 'line1\nline2\n');
      spawnSync('git', ['-C', projDir, 'add', 'staged.txt']);
      fs.writeFileSync(path.join(projDir, 'AGENTS.md'), '# Project rules\nextra unstaged\n');
      const snapAsync = await daemon.collectOverviewSnapshotAsync(
        { dirPath: projDir },
        { homeDir, geminiDir, configDir, skillsDir, agentsDir, builtinSkillsDir }
      );
      assert.ok(snapAsync.workspace.git && snapAsync.workspace.git.branch, 'async git branch detected');
      assert.equal(snapAsync.workspace.git.added >= 3, true, 'async git diff HEAD counts staged + unstaged additions');
      assert.equal(snapAsync.workspace.git.changedFiles >= 2, true, 'porcelain v2 counts staged + unstaged files');
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
