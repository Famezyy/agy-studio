import { test } from 'node:test';
import { deepEqual, equal, ok, match, doesNotMatch } from 'node:assert/strict';
import fs from 'node:fs';
import path, { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALL = join(REPO, 'install.mjs');
const HERMETIC_DAEMON_STATE = fixtureDir('ac-daemon-state-');
process.env.ANTI_CLAUDE_STATE_DIR = HERMETIC_DAEMON_STATE;
process.on('exit', () => { try { fs.rmSync(HERMETIC_DAEMON_STATE, { recursive: true, force: true }); } catch {} });
function parseTrailingJson(s) {
  const str = String(s || ''), starts = str.startsWith('{') ? [0] : [];
  for (let i = str.indexOf('\n{'); i !== -1; i = str.indexOf('\n{', i + 1)) starts.push(i + 1);
  for (let j = starts.length - 1; j >= 0; j--) { try { return JSON.parse(str.slice(starts[j]).trim()); } catch {} }
  return null;
}

function makeSandboxHome() {
  const home = fixtureDir('ac-audit-home-'), agy = join(home, '.gemini', 'antigravity'); ensureDir(agy);
  fs.writeFileSync(join(agy, 'antigravity_state.pbtxt'), 'product_skin: PRODUCT_SKIN_NON_TECHNICAL\n'); ensureDir(join(home, '.gemini', 'config'));
  writeJson(join(home, '.gemini', 'config', 'config.json'), { userSettings: { verboseConversationSteps: false } });
  fs.writeFileSync(join(home, '.gemini', 'AGENTS.md'), '# my global rules\n');
  return { home, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

function runInstallCli(home, args, extraEnv = {}) {
  const r = spawnSync(process.execPath, [INSTALL, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home,
    'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), ANTI_CLAUDE_NO_NETWORK: '1', ANTI_CLAUDE_NO_LAUNCHD: '1', ANTI_CLAUDE_NO_CDP: '1',
    ANTI_CLAUDE_NO_FONTS: '1', ANTI_CLAUDE_NO_CLI: '1', FAKE_VERIFY_OK: '1', ...extraEnv } });
  return { status: r.status, out: parseTrailingJson(r.stdout), stdout: r.stdout, stderr: r.stderr };
}

test('unified WYSIWYG AGENTS.md read/write preserves attachments, strips --- divider on clear, and migrates legacy schema 1', async () => {
  const daemon = await import('../../core/daemon.mjs');
  const tmpRoot = fixtureDir('ac-proj-partial-'), projDir = join(tmpRoot, 'my-proj');
  const legacyDir = join(tmpRoot, 'legacy-proj'), linkedDir = join(tmpRoot, 'linked-lib');
  const extSrc = join(tmpRoot, 'spec.md'); ensureDir(projDir); ensureDir(legacyDir); ensureDir(linkedDir);
  fs.writeFileSync(extSrc, '# Spec Document\nImportant details.\n'); fs.writeFileSync(join(projDir, 'AGENTS.md'), '# Existing Project Rules\nKeep me intact.\n');
  try {
    const preRead = daemon.saveProjectContext({ dirPath: projDir, files: [{ action: 'add', sourcePath: extSrc, name: 'spec.md' }], extraFolders: [{
      name: 'linked-lib', absPath: linkedDir }] }, { registryFile: null });
    expectFields(preRead, { ok: true, instructions: '# Existing Project Rules\nKeep me intact.', hasAgentsMd: true });
    equal(preRead.files.length, 1); equal(preRead.extraFolders.length, 1);
    const managedPath = preRead.files[0].absPath; equal(fs.existsSync(managedPath), true);
    const afterInstOnly = daemon.saveProjectContext({ dirPath: projDir, instructions: '# Updated Project Rules\nEdited directly in UI.' }, { registryFile: null });
    expectFields(afterInstOnly, { ok: true, instructions: '# Updated Project Rules\nEdited directly in UI.' }); equal(afterInstOnly.files.length, 1);
    equal(afterInstOnly.extraFolders.length, 1); equal(fs.existsSync(managedPath), true);
    const diskWithFooter = fs.readFileSync(join(projDir, 'AGENTS.md'), 'utf8');
    equal(diskWithFooter.startsWith('# Updated Project Rules\nEdited directly in UI.\n\n---\n\n<!-- BEGIN anti-claude-project -->'), true);
    const filesCleared = daemon.saveProjectContext({ dirPath: projDir, files: [], extraFolders: [] }, { registryFile: null });
    equal(filesCleared.ok, true); equal(filesCleared.files.length, 0); equal(fs.existsSync(managedPath), false);
    const cleanAgents = fs.readFileSync(join(projDir, 'AGENTS.md'), 'utf8'); equal(cleanAgents, '# Updated Project Rules\nEdited directly in UI.\n');
    equal(cleanAgents.includes('---'), false); equal(fs.existsSync(join(projDir, '.anti-claude')), false); ensureDir(join(legacyDir, '.anti-claude'));
    writeJson(join(legacyDir, '.anti-claude', 'project-context.json'), { schema: 1, instructions: 'Legacy modal note', files: [], extraFolders: [],
      scheduledTasks: [] });
    fs.writeFileSync(join(legacyDir, 'AGENTS.md'), '<!-- BEGIN anti-claude-project -->\n## Project Context & Instructions\n\nLegacy modal note\n<!-- END anti-claude-project -->\n\n---\n\n# Repo Base Rules\n');
    const migrated = daemon.saveProjectContext({ dirPath: legacyDir }, { registryFile: null });
    equal(migrated.instructions, '# Repo Base Rules\n\nLegacy modal note');
    equal(fs.readFileSync(join(legacyDir, 'AGENTS.md'), 'utf8'), '# Repo Base Rules\n\nLegacy modal note\n');
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

test('PID management never kills unrelated processes and reclaims stale reused PIDs', async () => {
  const daemon = await import('../../core/daemon.mjs');
  const tmpState = fixtureDir('ac-pid-test-'), pidFile = join(tmpState, 'daemon.pid'), killed = [];
  try {
    equal(daemon.isOwnDaemonProcess(42424, { killProbe: () => true, commandReader: () => 'sleep 60' }), false);
    equal(daemon.isOwnDaemonProcess(42425, { killProbe: () => true,
      commandReader: () => '/opt/homebrew/bin/node /Users/dev/Anti-Claude/core/daemon.mjs --user-dir /x' }), true);
    fs.writeFileSync(pidFile, '42424\n');
    daemon.claimPidFile({ pidFile, stateDir: tmpState, runOnce: false, bindExit: false, isDaemonFn: () => false, killFn: (pid, sig) => killed.push([pid, sig]) });
    equal(killed.length, 0); equal(fs.readFileSync(pidFile, 'utf8').trim(), String(process.pid)); fs.writeFileSync(pidFile, '42424\n');
    let supersededCalled = false;
    const status = daemon.checkPidOwnership({ pidFile, stateDir: tmpState, runOnce: false, isDaemonFn: () => false, onSuperseded: () => { supersededCalled = true;
    } });
    equal(status, 'reclaimed_stale'); equal(supersededCalled, false); equal(fs.readFileSync(pidFile, 'utf8').trim(), String(process.pid));
  } finally { fs.rmSync(tmpState, { recursive: true, force: true }); }
});

test('macOS cold-boot waitForMacRelaunchReady waits past 900ms SingletonLock release and launches cleanly', { skip: process.platform !== 'darwin' }, async () => {
  const daemon = await import('../../core/daemon.mjs');
  let clockMs = 0;
  let opened = 0;
  const res = await daemon.waitForMacRelaunchReady({ targetPid: 66954, isProcessAlive: () => clockMs < 150, listMainProcs: async () => [],
    hasLock: () => clockMs < 950, onReadyToOpen: async () => { opened += 1; }, nowFn: () => clockMs, sleepFn: async (ms) => { clockMs += ms;
  }, pollMs: 120, initialSettleMs: 350 });
  equal(res.relaunched, true); equal(opened, 1); ok(clockMs >= 950 && clockMs < 2000);
  let openedWhenReplaced = 0;
  const replaced = await daemon.waitForMacRelaunchReady({ targetPid: 66955, isProcessAlive: () => false, listMainProcs: async () => [{ pid: 67001, age: 0,
    hasCdp: false }], hasLock: () => true, onReadyToOpen: async () => { openedWhenReplaced += 1; }, nowFn: () => 0, sleepFn: async () => {} });
  expectFields(replaced, { relaunched: false, reason: 'replaced_by_other_instance' }); equal(openedWhenReplaced, 0);
});

test('macOS CDP bootstrap preserves proxy/TLS env vars and space-separated proxy flags without persisting credentials', { skip: process.platform !== 'darwin' }, async () => {
  const bootstrap = await import('../../core/daemon/cdp-bootstrap.mjs');
  const mainBin = '/Applications/Antigravity.app/Contents/MacOS/Antigravity', cmd = `${mainBin} --foo=bar`;
  const psLine = `${cmd} HOME=/Users/alice SSH_AUTH_SOCK=/tmp/ssh.sock OPENAI_API_KEY=sk-secret ` + `HTTPS_PROXY=http://127.0.0.1:7890 all_proxy=socks5://127.0.0.1:7891 ` + `SSL_CERT_FILE=/Users/My User/ca.pem NO_PROXY=localhost, 127.0.0.1 ` + `EMPTY_PROXY= HTTP_PROXY= `;
  const envExtracted = bootstrap.extractPreservedEnvFromPsOutput(psLine, cmd);
  deepEqual(envExtracted, { HTTPS_PROXY: 'http://127.0.0.1:7890', all_proxy: 'socks5://127.0.0.1:7891', SSL_CERT_FILE: '/Users/My User/ca.pem',
    NO_PROXY: 'localhost, 127.0.0.1' });
  equal(Object.hasOwn(envExtracted, 'SSH_AUTH_SOCK'), false); equal(Object.hasOwn(envExtracted, 'OPENAI_API_KEY'), false);
  equal(Object.hasOwn(envExtracted, 'HOME'), false);
  deepEqual(bootstrap.extractPreservedEnvFromPsOutput(`${cmd} HTTP_PROXY=http://bad\nvalue`, cmd), {});
  const parsedProxy = bootstrap.parseLaunchExtraArgs(`${mainBin} --proxy-server=http://127.0.0.1:7890 --proxy-pac-url http://127.0.0.1:7890/pac --proxy-server http://127.0.0.1:8888`,
    mainBin);
  expectFields(parsedProxy, { hasCustomProfile: false, hasAmbiguousArgs: false, extraArgs: ['--proxy-server=http://127.0.0.1:7890', '--proxy-pac-url',
    'http://127.0.0.1:7890/pac', '--proxy-server', 'http://127.0.0.1:8888'] });
  const parsedProfile = bootstrap.parseLaunchExtraArgs(`${mainBin} --user-data-dir=/tmp/prof`, mainBin); equal(parsedProfile.hasCustomProfile, true);
  const parsedAmbiguous = bootstrap.parseLaunchExtraArgs(`${mainBin} nonexistent-arg-token`, mainBin); equal(parsedAmbiguous.hasAmbiguousArgs, true);
  const openArgs = bootstrap.buildMacOpenArgs('/Applications/Antigravity.app', ['--proxy-server', 'http://127.0.0.1:7890'], { HTTPS_PROXY: 'http://127.0.0.1:7890',
    OPENAI_API_KEY: 'sk-secret' }, true);
  deepEqual(openArgs, ['-n', '-a', '/Applications/Antigravity.app', '--env', 'HTTPS_PROXY=http://127.0.0.1:7890', '--args', '--proxy-server',
    'http://127.0.0.1:7890', '--remote-debugging-port=0']);
  deepEqual(bootstrap.buildMacOpenArgs('/Applications/Antigravity.app', [], {}, false), ['-a', '/Applications/Antigravity.app', '--args',
    '--remote-debugging-port=0']);
  const diskSafe = bootstrap.stripCredentialEnvForDisk({ HTTP_PROXY: 'http://user:pass@127.0.0.1:7890', ALL_PROXY: 'socks5://u:p@host:1080',
    HTTPS_PROXY: 'http://127.0.0.1:7890', SSL_CERT_FILE: '/Users/My User/ca.pem' });
  deepEqual(diskSafe, { HTTPS_PROXY: 'http://127.0.0.1:7890', SSL_CERT_FILE: '/Users/My User/ca.pem' });
});

test('editing native scheduled task preserves multi-folder workspace_uris; foreign sidecar delete is rejected', async () => {
  const daemon = await import('../../core/daemon.mjs');
  const tmpRoot = fixtureDir('ac-sidecar-test-'), projA = join(tmpRoot, 'proj-a'), projB = join(tmpRoot, 'proj-b');
  const unrelatedDir = join(tmpRoot, 'other-proj'), sidecarsDir = join(tmpRoot, 'sidecars'); ensureDir(projA); ensureDir(projB); ensureDir(unrelatedDir);
  try {
    const uriA = pathToFileURL(projA).href, uriB = pathToFileURL(projB).href, uriOther = pathToFileURL(unrelatedDir).href;
    const nativeScDir = join(sidecarsDir, 'native-multi-ws'); ensureDir(nativeScDir);
    fs.writeFileSync(join(nativeScDir, 'sidecar.json'), JSON.stringify({ builtin: 'schedule', display_name: 'Old Name', description: 'Multi-workspace job', args: [
      'CRON_TZ=Asia/Shanghai 0 9 * * *', 'agentapi', 'new-conversation', '--', 'Check status'], restart_policy: 'always', agent_permissions: { workspace_uris: [
      uriA, uriB] } }, null, 2));
    const foreignScDir = join(sidecarsDir, 'foreign-automation'); ensureDir(foreignScDir);
    writeJson(join(foreignScDir, 'sidecar.json'), { builtin: 'schedule', display_name: 'Foreign Job', args: ['0 8 * * *', 'agentapi', 'new-conversation', '--',
      'Do other work'], agent_permissions: { workspace_uris: [uriOther] } });
    const saved = daemon.saveProjectScheduledTask({ dirPath: projA, task: { id: 'sidecar:native-multi-ws', sidecarId: 'native-multi-ws',
      name: 'Renamed Multi-WS Job', description: 'Multi-workspace job', instructions: 'Check status', folderPath: projA, frequency: 'daily', time: '09:00',
      timezone: 'Asia/Shanghai' } }, { sidecarsDir });
    equal(saved.ok, true);
    const updatedSc = readJson(join(nativeScDir, 'sidecar.json')); equal(updatedSc.display_name, 'Renamed Multi-WS Job');
    deepEqual(updatedSc.agent_permissions.workspace_uris, [uriA, uriB]);
    const delForeign = daemon.deleteProjectScheduledTask({ dirPath: projA, taskId: 'sidecar:foreign-automation', sidecarId: 'foreign-automation' }, {
      sidecarsDir });
    expectFields(delForeign, { ok: false, error: 'sidecar_not_in_project' }); equal(fs.existsSync(foreignScDir), true);
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

test('createLocalSkill & createLocalAgent escape colons, hashes, backslashes, and quotes in YAML frontmatter', async () => {
  const daemon = await import('../../core/daemon.mjs');
  const tmpRoot = fixtureDir('ac-yaml-test-'), skillsDir = join(tmpRoot, 'skills'), agentsDir = join(tmpRoot, 'agents');
  try {
    const sk = daemon.createLocalSkill({ name: 'Audit: Check #1', description: 'Path C:\\Users\\test\\notes and "quoted" value', instructions: 'Run check.' }, {
      skillsDir });
    equal(sk.ok, true);
    const skillMd = fs.readFileSync(sk.skillMdPath, 'utf8');
    match(skillMd, /^---\nname: "Audit: Check #1"\ndescription: "Path C:\\\\Users\\\\test\\\\notes and \\"quoted\\" value"\n---/);
    const ag = daemon.createLocalAgent({ name: 'reviewer-pro', description: 'Handles C:\\temp\\x: #tag "safe"', systemPrompt: 'Review carefully.' }, {
      agentsDir });
    equal(ag.ok, true);
    const agentMd = fs.readFileSync(ag.filePath, 'utf8'); match(agentMd, /description: "Handles C:\\\\temp\\\\x: #tag \\"safe\\""/);
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});

test('desktop install and uninstall leave unrelated installations and user settings untouched', () => {
  const h = makeSandboxHome();
  try {
    const root = join(h.home, '.gemini', 'antigravity');
    const foreign = ['theme-patch/user/custom.css', 'claude-ux/install-state.json', 'anti-claude/user/config.json'];
    for (const rel of foreign) { ensureDir(path.dirname(join(root, rel))); fs.writeFileSync(join(root, rel), 'unmanaged'); }
    for (const command of ['install', 'sync-upgrade', 'uninstall']) {
      const result = runInstallCli(h.home, [command]); equal(result.status, 0, result.stderr);
      for (const rel of foreign) equal(fs.readFileSync(join(root, rel), 'utf8'), 'unmanaged');
    }
  } finally { h.cleanup(); }
});

test('--cli-only does not disable existing desktop upgrades; uninstall preserves local-saves backups', () => {
  const h = makeSandboxHome();
  try {
    const cliDir = join(h.home, '.gemini', 'antigravity-cli'); ensureDir(cliDir);
    const inst = runInstallCli(h.home, ['install']); equal(inst.status, 0, inst.stderr);
    const cliInst = runInstallCli(h.home, ['install', '--cli-only']); equal(cliInst.status, 0, cliInst.stderr); equal(cliInst.out.mode, 'desktop+cli');
    const cssPath = join(h.home, '.gemini', 'antigravity', 'anti-claude', 'user', 'custom.css'); fs.rmSync(cssPath, { force: true });
    const sync = runInstallCli(h.home, ['sync-upgrade', '--force']); equal(sync.status, 0, sync.stderr); equal(fs.existsSync(cssPath), true);
    runInstallCli(h.home, ['install', '--no-step-unlock']);
    const reEnabled = runInstallCli(h.home, ['install', '--step-unlock']); equal(reEnabled.status, 0);
    const st = readJson(join(h.home, '.gemini', 'antigravity', 'anti-claude', 'install-state.json')); equal(st.options.stepUnlock, true);
    equal(fs.readFileSync(join(h.home, '.gemini', 'AGENTS.md'), 'utf8'), '# my global rules\n');
    fs.appendFileSync(cssPath, '\n/* precious local tweak before overwrite */\n');
    const ov = runInstallCli(h.home, ['sync-upgrade', '--overwrite-local']); equal(ov.status, 0);
    const un = runInstallCli(h.home, ['uninstall']); equal(un.status, 0, un.stderr); ok(un.out.files.savedLocalEdits.length >= 1);
    const preservedFile = un.out.files.savedLocalEdits.find((p) => p.endsWith('custom.css')); ok(preservedFile && fs.existsSync(preservedFile));
    match(fs.readFileSync(preservedFile, 'utf8'), /precious local tweak before overwrite/);
  } finally { h.cleanup(); }
});

test('validateSourceRoot rejects missing/corrupt JSON and unknown CLI subcommand exits non-zero', async () => {
  const installer = await import(pathToFileURL(INSTALL).href);
  const fakeRoot = fixtureDir('ac-bad-src-');
  try {
    ensureDir(join(fakeRoot, 'core')); ensureDir(join(fakeRoot, 'user')); ensureDir(join(fakeRoot, 'cli'));
    for (const rel of ['install.mjs', 'core/daemon.mjs', 'core/runtime.js', 'user/custom.js', 'cli/statusline.mjs']) { fs.writeFileSync(join(fakeRoot, rel),
      'export const ok = 1;\n'); }
    fs.writeFileSync(join(fakeRoot, 'core', 'base.css'), '/* css */\n'); fs.writeFileSync(join(fakeRoot, 'core', 'i18n.json'), '{corrupt json');
    const res = installer.validateSourceRoot(fakeRoot); equal(res.ok, false); equal(res.problems.length, 2);
  } finally { fs.rmSync(fakeRoot, { recursive: true, force: true }); }
  const h = makeSandboxHome();
  try {
    const typo = runInstallCli(h.home, ['isntall']); equal(typo.status, 1); match(JSON.stringify(typo.out), /unknown command: isntall/);
  } finally { h.cleanup(); }
});

test('CLI statusline measures CJK East Asian display column width accurately', async () => {
  const { formatStatusLine, stringDisplayWidth } = await import('../../cli/statusline.mjs'); equal(stringDisplayWidth('测试模型 · 项目功能开发测试分支'), 31);
  const out28 = formatStatusLine({ model: { display_name: '测试模型' }, vcs: { branch: '项目功能开发测试分支', dirty: false }, terminal_width: 28 }, { noColor: true });
  ok(stringDisplayWidth(out28) <= 26, `expected display width <= 26 on 28-col terminal, got ${stringDisplayWidth(out28)} ("${out28}")`);
  equal(out28, '测试模型');
  const ultraLong = formatStatusLine({ model: { display_name: '超长中文测试模型名称超过二十八列终端宽度上限' }, terminal_width: 28 }, { noColor: false });
  ok(stringDisplayWidth(ultraLong) <= 26, `truncated CJK model width <= 26, got ${stringDisplayWidth(ultraLong)}`);
});

test('preserves backup on corrupt state, respects statusLine on re-install, spares native ac-* sidecars, keeps symlink/mode, valid Win VBS', async () => {
  const installer = await import('../../install.mjs');
  const vbs = installer.buildWinStartupVbs('C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\张三\\Anti-Claude\\core\\daemon.mjs', 'C:\\Users\\张三\\.gemini\\user');
  doesNotMatch(vbs, /""""/);
  for (const pattern of [/ChrW\(24352\)/, /sh\.Run "/]) match(vbs, pattern);
  const h = makeSandboxHome();
  try {
    const agyUserDir = join(h.home, '.gemini', 'antigravity', 'anti-claude', 'user'); ensureDir(agyUserDir);
    fs.writeFileSync(join(agyUserDir, 'custom.css'), '/* original user css */\n');
    const realAgents = join(h.home, 'real-AGENTS.md'); fs.writeFileSync(realAgents, '# Personal Rules\n', { mode: 0o600 });
    const agentsPath = join(h.home, '.gemini', 'AGENTS.md');
    if (process.platform !== 'win32') {
      fs.chmodSync(realAgents, 0o600); fs.rmSync(agentsPath, { force: true }); fs.symlinkSync(realAgents, agentsPath);
    }
    const nativeAcSidecar = join(h.home, '.gemini', 'config', 'sidecars', 'ac-official-report'); ensureDir(nativeAcSidecar);
    writeJson(join(nativeAcSidecar, 'sidecar.json'), { builtin: 'schedule', display_name: 'Official AC Job', args: ['0 9 * * *'] });
    const oursSidecar = join(h.home, '.gemini', 'config', 'sidecars', 'ac-ours-task'); ensureDir(oursSidecar);
    writeJson(join(oursSidecar, 'sidecar.json'), { builtin: 'schedule', created_by: 'anti-claude', display_name: 'Ours', args: ['0 9 * * *'] });
    const cliDir = join(h.home, '.gemini', 'antigravity-cli'); ensureDir(cliDir);
    fs.writeFileSync(join(cliDir, 'settings.json'), JSON.stringify({ toolPermission: 'ask' }, null, 2));
    const inst1 = runInstallCli(h.home, ['install', '--cli']); equal(inst1.status, 0, inst1.stderr);
    if (process.platform !== 'win32') { equal(fs.lstatSync(agentsPath).isSymbolicLink(), true); equal(fs.statSync(realAgents).mode & 0o777, 0o600); }
    const customSettings = readJson(join(cliDir, 'settings.json'));
    customSettings.statusLine = { type: 'command', command: '/usr/local/bin/user-custom-sl', enabled: true };
    fs.writeFileSync(join(cliDir, 'settings.json'), JSON.stringify(customSettings, null, 2));
    const inst2 = runInstallCli(h.home, ['install', '--cli']); equal(inst2.status, 0, inst2.stderr);
    equal(readJson(join(cliDir, 'settings.json')).statusLine.command, '/usr/local/bin/user-custom-sl');
    const stateFile = join(h.home, '.gemini', 'antigravity', 'anti-claude', 'install-state.json'); fs.writeFileSync(stateFile, '{corrupt json');
    const inst3 = runInstallCli(h.home, ['install']); equal(inst3.status, 0, inst3.stderr);
    const bakCss = fs.readFileSync(join(h.home, '.gemini', 'antigravity', 'anti-claude', 'backup', 'custom.css'), 'utf8');
    equal(bakCss, '/* original user css */\n');
    const un = runInstallCli(h.home, ['uninstall']); equal(un.status, 0, un.stderr); equal(fs.existsSync(nativeAcSidecar), true);
    equal(fs.existsSync(oursSidecar), false);
  } finally { h.cleanup(); }
});

test('[claudeUxOverviewPanel] collectOverviewSnapshot discovers disk plugins and respects enablement overrides', async (t) => {
  const { collectOverviewSnapshot } = await import('../../core/daemon.mjs');
  const homeDir = fixtureDir('ac-ov-plugins-', t);
  const configDir = join(homeDir, '.gemini', 'config');
  const pluginsDir = join(configDir, 'plugins');
  function addPlugin(name, manifest, subdir = '') {
    const dir = join(pluginsDir, name);
    ensureDir(join(dir, 'rules'));
    fs.writeFileSync(join(dir, 'rules', 'AGENTS.md'), '# Plugin rules\n');
    if (manifest) {
      ensureDir(join(dir, subdir));
      writeJson(join(dir, subdir, 'plugin.json'), { name, ...manifest });
    }
    return dir;
  }

  const disk = addPlugin('disk', { cli: {} });
  ensureDir(join(disk, 'skills', 'my-skill'));
  fs.writeFileSync(join(disk, 'skills', 'my-skill', 'SKILL.md'), '# Skill\n');
  ensureDir(join(disk, 'agents'));
  fs.writeFileSync(join(disk, 'agents', 'my-agent.md'), '# Agent\n');
  addPlugin('disabled', { disabled: true });
  const forced = addPlugin('forced', { disabled: true, auth: {} }, '.antigravity-plugin');
  addPlugin('blocked', {});
  addPlugin('nested', {}, '.gemini-plugin');
  addPlugin('legacy');
  addPlugin('unrelated');
  addPlugin('.hidden', {});
  writeJson(join(configDir, 'config.json'), {
    plugins: { forced: { enabled: true }, blocked: { enabled: false }, legacy: {} },
  });

  const snap = collectOverviewSnapshot({}, {
    homeDir, configDir, skillsDir: join(configDir, 'skills'), agentsDir: join(configDir, 'agents'),
  });
  deepEqual(snap.rules.map((r) => r.label), [
    'disk/AGENTS.md', 'forced/AGENTS.md', 'legacy/AGENTS.md', 'nested/AGENTS.md',
  ]);
  deepEqual(snap.skills.items.map((s) => s.name), ['my-skill']);
  deepEqual(snap.agents.items.map((a) => a.name), ['my-agent']);
  deepEqual(snap.connectors.map((c) => c.configPath), [
    join(disk, 'plugin.json'), join(forced, '.antigravity-plugin', 'plugin.json'),
  ]);
});

test('[claudeUxOverviewPanel] collectOverviewSnapshot reads local config safely without leaking secrets', async () => {
  const daemon = await import('../../core/daemon.mjs');
  const tmpRoot = fixtureDir('ac-ov-snap-'), homeDir = join(tmpRoot, 'home'), geminiDir = join(homeDir, '.gemini');
  const configDir = join(geminiDir, 'config'), skillsDir = join(configDir, 'skills');
  const agentsDir = join(configDir, 'agents'), builtinSkillsDir = join(geminiDir, 'antigravity', 'builtin', 'skills');
  const projDir = join(tmpRoot, 'demo-proj');
  try {
    ensureDir(join(skillsDir, 'demo-skill')); fs.writeFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), '# Demo Skill\n');
    ensureDir(join(builtinSkillsDir, 'builtin-one')); fs.writeFileSync(join(builtinSkillsDir, 'builtin-one', 'SKILL.md'), '# Builtin\n'); ensureDir(agentsDir);
    fs.writeFileSync(join(agentsDir, 'helper.md'), '# Helper Agent\n'); ensureDir(join(configDir, 'plugins', 'gcalendar'));
    writeJson(join(configDir, 'plugins', 'gcalendar', 'plugin.json'), { name: 'gcalendar', displayName: 'Google Calendar' });
    writeJson(join(configDir, 'config.json'), { plugins: { gcalendar: { installedFrom: { id: 'official/gcalendar', version: '0.0.8' } } } });
    writeJson(join(configDir, 'mcp_config.json'), { mcpServers: { atlassian: { command: '/usr/local/bin/acli', args: ['mcp'], env: {
      SECRET: 'top-secret-token' } }, disabledOne: { disabled: true, args: ['--token=abc'] } } });
    fs.writeFileSync(join(geminiDir, 'AGENTS.md'), '# Global\n'); ensureDir(projDir); fs.writeFileSync(join(projDir, 'AGENTS.md'), '# Project rules\n');
    const snap = daemon.collectOverviewSnapshot({ dirPath: projDir }, { homeDir, geminiDir, configDir, skillsDir, agentsDir, builtinSkillsDir, skipGit: true });
    equal(snap.ok, true); equal(snap.workspace.dirPath, path.resolve(projDir)); equal(snap.rules.length, 2); expectFields(snap.skills, { total: 2, userCount: 1 });
    equal(snap.agents.total, 1); equal(snap.agents.items[0].name, 'helper');
    const connIds = snap.connectors.map((c) => c.id); deepEqual(connIds, ['atlassian', 'gcalendar']);
    const serialized = JSON.stringify(snap); equal(serialized.includes('top-secret-token'), false); equal(serialized.includes('--token=abc'), false);
    const gitInit = spawnSync('git', ['-C', projDir, 'init'], { encoding: 'utf8' });
    if (gitInit.status === 0) {
      spawnSync('git', ['-C', projDir, 'config', 'user.email', 'test@example.com']); spawnSync('git', ['-C', projDir, 'config', 'user.name', 'Tester']);
      spawnSync('git', ['-C', projDir, 'add', 'AGENTS.md']); spawnSync('git', ['-C', projDir, 'commit', '-m', 'init']);
      fs.writeFileSync(join(projDir, 'staged.txt'), 'line1\nline2\n'); spawnSync('git', ['-C', projDir, 'add', 'staged.txt']);
      fs.writeFileSync(join(projDir, 'AGENTS.md'), '# Project rules\nextra unstaged\n');
      const snapAsync = await daemon.collectOverviewSnapshotAsync({ dirPath: projDir }, { homeDir, geminiDir, configDir, skillsDir, agentsDir, builtinSkillsDir });
      ok(snapAsync.workspace.git && snapAsync.workspace.git.branch); equal(snapAsync.workspace.git.added >= 3, true);
      equal(snapAsync.workspace.git.changedFiles >= 2, true);
    }
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});
