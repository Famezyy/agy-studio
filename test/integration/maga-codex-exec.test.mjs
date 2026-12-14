import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(__filename), '..', '..');
const PLUGIN_DIR = path.join(REPO, 'studio', 'plugin', 'maga-codex');
const realNative = fs.realpathSync.native || fs.realpathSync;

const {
  PROTECTED_BRANCH_RE,
  PROTECTED_PATH_PATTERNS,
  isProtectedPath,
  isCodexExecEnabled,
  evaluateWorktreeIsolation,
  evaluateRepoAccess,
  validateOwnedFiles,
} = await import('../../studio/plugin/maga-codex/mcp/lib/codex-policy.mjs');

const {
  ACTIVE_JOBS,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MAX_CONCURRENT_JOBS,
  MODEL_ID_RE,
  validateModelId,
  parseJsonlEvents,
  killProcessTree,
  recordActivePid,
  removeActivePid,
  appendTelemetryReceipt,
} = await import('../../studio/plugin/maga-codex/mcp/lib/codex-runner.mjs');

const {
  SESSION_ID_RE,
  DEFAULT_EXEC_SCHEMA_PATH,
  ACTIVE_EXEC_CWDS,
  ACTIVE_EXEC_SESSIONS,
  validateExecPayload,
  parsePorcelainZ,
  snapshotWorktreeState,
  computeWorktreeDelta,
  auditChangedFiles,
  runCodexExec,
  runCodexResume,
} = await import('../../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs');

const {
  MAX_SESSION_BINDINGS,
  resolveSessionBindingsPath,
  recordCodexSessionBinding,
  getCodexSessionBinding,
  verifyCodexSessionBinding,
} = await import('../../studio/plugin/maga-codex/mcp/lib/codex-sessions.mjs');

const {
  probeOfficialCodexQuota,
  summarizeCodexTelemetry,
} = await import('../../studio/plugin/maga-codex/mcp/lib/codex-quota.mjs');

const { MCP_TOOLS, createMcpServer } = await import('../../studio/plugin/maga-codex/mcp/codex-mcp-server.mjs');

function makeTempEnv(prefix = 'maga-codex-p2-') {
  const root = realNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const homeDir = path.join(root, 'home');
  const codexHome = path.join(homeDir, '.codex');
  const stateDir = path.join(root, 'state');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  return { root, homeDir, codexHome, stateDir, outsideDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function gitIn(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  });
}

function initGitRepoWithWorktree(baseDir, branchName = 'feat/phase2-work') {
  const mainRepo = path.join(baseDir, 'main-repo');
  const wtDir = path.join(baseDir, 'wt-feature');
  fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
  gitIn(mainRepo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(mainRepo, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(mainRepo, 'src', 'other.mjs'), 'export const o = 1;\n', 'utf8');
  fs.writeFileSync(path.join(mainRepo, 'AGENTS.md'), '# Repo rules\n', 'utf8');
  gitIn(mainRepo, ['add', '.']);
  gitIn(mainRepo, ['commit', '-m', 'init']);
  gitIn(mainRepo, ['worktree', 'add', '-b', branchName, wtDir]);
  return { mainRepo: realNative(mainRepo), wtDir: realNative(wtDir) };
}

function makeFakeChild(pid = 71001) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdinChunks = [];
  child.stdin = new PassThrough();
  child.stdin.on('data', (c) => child.stdinChunks.push(c.toString('utf8')));
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

test('Phase 2 contracts: exec-schema, mcp_config, SKILL.md, AGENTS.md < 900B & exported primitives', () => {
  const schema = JSON.parse(fs.readFileSync(DEFAULT_EXEC_SCHEMA_PATH, 'utf8'));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['status', 'summary', 'files_modified', 'commands_run', 'verification', 'risks_or_notes']);
  assert.deepEqual(schema.properties.status.enum, ['DONE', 'PARTIAL', 'BLOCKED']);

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'mcp_config.json'), 'utf8'));
  const srv = mcpCfg.mcpServers['maga-codex'];
  assert.equal(srv.timeoutSeconds, -1);
  assert.equal(srv.tools.codex_exec.background, 'always');
  assert.equal(srv.tools.codex_resume.background, 'always');
  assert.equal(srv.tools.codex_review.background, 'always');
  assert.equal(srv.tools.codex_quota.background, 'off');
  assert.equal(srv.tools.codex_status.background, 'off');
  assert.equal(srv.tools.codex_cancel.background, 'off');

  const ruleText = fs.readFileSync(path.join(PLUGIN_DIR, 'rules', 'AGENTS.md'), 'utf8');
  assert.ok(Buffer.byteLength(ruleText, 'utf8') < 900);
  assert.match(ruleText, /codex_review/);
  assert.match(ruleText, /codex_exec/);
  assert.match(ruleText, /codex_resume/);
  assert.match(ruleText, /maga-fleet/);

  const execSkill = fs.readFileSync(path.join(PLUGIN_DIR, 'skills', 'codex-exec', 'SKILL.md'), 'utf8');
  assert.match(execSkill, /owned_files/);
  assert.match(execSkill, /out_of_scope_files/);
  assert.match(execSkill, /protected_path_violations/);

  assert.equal(typeof DEFAULT_MODEL, 'string');
  assert.ok(DEFAULT_TIMEOUT_MS > 0 && MAX_TIMEOUT_MS >= DEFAULT_TIMEOUT_MS);
  assert.equal(MAX_CONCURRENT_JOBS, 2);
  assert.ok(ACTIVE_JOBS instanceof Map);
  assert.ok(MODEL_ID_RE.test('gpt-6.2-sol'));
  assert.equal(validateModelId('-c bad').ok, false);
  assert.equal(typeof recordActivePid, 'function');
  assert.equal(typeof removeActivePid, 'function');
  assert.equal(typeof appendTelemetryReceipt, 'function');

  // parseJsonlEvents extracts thread_id, usage, commands_run without leaking CoT
  const parsed = parseJsonlEvents([
    JSON.stringify({ type: 'thread.started', thread_id: 'thr_123456' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'HIDDEN_COT_DO_NOT_LEAK' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'node --test' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 50, reasoning_output_tokens: 10 } }),
  ]);
  assert.equal(parsed.thread_id, 'thr_123456');
  assert.deepEqual(parsed.commands_run, ['node --test']);
  assert.equal(parsed.usage.input_tokens, 100);
  assert.equal(JSON.stringify(parsed).includes('HIDDEN_COT_DO_NOT_LEAK'), false);
});

test('relay access inherits an allowlisted primary only for its registered linked worktree', (t) => {
  const sb = makeTempEnv('maga-cdx-linked-relay-');
  t.after(sb.cleanup);
  const { mainRepo, wtDir } = initGitRepoWithWorktree(sb.root);
  const options = { env: {}, stateDir: sb.stateDir, homeDir: sb.homeDir, codexHome: sb.codexHome };
  const prefs = path.join(sb.stateDir, 'studio-prefs.json');
  const config = path.join(sb.codexHome, 'config.toml');
  fs.writeFileSync(config, 'openai_base_url = "https://relay.example.test/v1"\n');
  const allow = (...entries) => fs.writeFileSync(prefs, JSON.stringify({ codexRelayAllowedRepos: entries }));
  allow(mainRepo);

  const nested = path.join(wtDir, 'src');
  const registered = evaluateRepoAccess(nested, options);
  assert.equal(registered.allowed, true);
  assert.equal(registered.gitRoot, wtDir);
  assert.equal(registered.matchedAllowlistEntry, mainRepo);
  assert.equal(evaluateRepoAccess(sb.outsideDir, options).code, 'relay_repo_not_allowlisted');

  // A copied forward marker does not make another directory a registered worktree.
  fs.copyFileSync(path.join(wtDir, '.git'), path.join(sb.outsideDir, '.git'));
  assert.equal(evaluateRepoAccess(sb.outsideDir, options).code, 'relay_repo_not_allowlisted');

  const research = path.join(sb.homeDir, 'Research', 'linked');
  fs.mkdirSync(path.dirname(research));
  gitIn(mainRepo, ['worktree', 'add', '-b', 'feat/research-fixture', research]);
  assert.equal(evaluateRepoAccess(research, options).code, 'relay_repo_not_allowlisted');
  allow(research, nested);
  assert.equal(evaluateRepoAccess(research, options).allowed, true);
  assert.equal(evaluateRepoAccess(nested, options).matchedAllowlistEntry, realNative(nested));
  fs.writeFileSync(config, 'openai_base_url = "https://api.openai.com/v1"\n');
  allow();
  assert.equal(evaluateRepoAccess(research, options).code, 'allowed_official_openai');
});

test('codex-policy: opt-in gate, protected branches/paths, real git worktree isolation & owned_files containment', () => {
  const sb = makeTempEnv('maga-cdx-pol-');
  try {
    // 1. Exec opt-in gate (requires BOTH codexPluginEnabled && codexExecEnabled in prefs)
    assert.deepEqual(isCodexExecEnabled({ stateDir: sb.stateDir, env: {} }), { enabled: false, source: 'default' });
    fs.writeFileSync(path.join(sb.stateDir, 'studio-prefs.json'), '{bad json', 'utf8');
    assert.deepEqual(isCodexExecEnabled({ stateDir: sb.stateDir, env: {} }), { enabled: false, source: 'default' });
    fs.writeFileSync(path.join(sb.stateDir, 'studio-prefs.json'), JSON.stringify({ codexPluginEnabled: false, codexExecEnabled: true }), 'utf8');
    assert.deepEqual(isCodexExecEnabled({ stateDir: sb.stateDir, env: {} }), { enabled: false, source: 'default' });
    assert.deepEqual(isCodexExecEnabled({ stateDir: sb.stateDir, env: { AGY_CODEX_EXEC_ENABLED: '1' } }), { enabled: true, source: 'env' });
    fs.writeFileSync(path.join(sb.stateDir, 'studio-prefs.json'), JSON.stringify({ codexPluginEnabled: true, codexExecEnabled: true }), 'utf8');
    assert.deepEqual(isCodexExecEnabled({ stateDir: sb.stateDir, env: {} }), { enabled: true, source: 'prefs' });

    // 2. Protected branch & path patterns
    assert.ok(PROTECTED_BRANCH_RE.test('main'));
    assert.ok(PROTECTED_BRANCH_RE.test('MASTER'));
    assert.ok(PROTECTED_BRANCH_RE.test('release/v1.2.3'));
    assert.equal(PROTECTED_BRANCH_RE.test('feat/main-helper'), false);
    assert.ok(PROTECTED_PATH_PATTERNS.length >= 5);
    for (const p of ['.git/config', '.git', '.githooks/pre-commit', '.agents/locks.json', 'AGENTS.md', 'sub/AGENTS.md', 'GEMINI.md', 'a\\b\\gemini.md']) {
      assert.equal(isProtectedPath(p), true, `Expected protected: ${p}`);
    }
    for (const okPath of ['.gitignore', 'src/app.mjs', 'MY_AGENTS.md']) {
      assert.equal(isProtectedPath(okPath), false, `Expected unprotected: ${okPath}`);
    }

    // 3. Real git repo + worktree isolation
    assert.equal(evaluateWorktreeIsolation({ cwd: sb.outsideDir, stateDir: sb.stateDir, env: {} }).code, 'not_a_git_repo');
    const { mainRepo, wtDir } = initGitRepoWithWorktree(sb.root, 'feat/iso-check');

    // Primary checkout on main -> protected_branch_blocked
    assert.equal(evaluateWorktreeIsolation({ cwd: mainRepo, allowNonWorktree: true, stateDir: sb.stateDir, env: {} }).code, 'protected_branch_blocked');

    // Primary checkout on feature branch without allowNonWorktree -> worktree_required
    gitIn(mainRepo, ['checkout', '-b', 'feat/primary-branch']);
    assert.equal(evaluateWorktreeIsolation({ cwd: mainRepo, allowNonWorktree: false, stateDir: sb.stateDir, env: {} }).code, 'worktree_required');

    // Unprotected primary feature branch with allowNonWorktree=true -> allowed
    const primAllow = evaluateWorktreeIsolation({ cwd: mainRepo, allowNonWorktree: true, stateDir: sb.stateDir, env: {} });
    assert.equal(primAllow.allowed, true);
    assert.equal(primAllow.mode, 'primary_feature_branch');

    // Protected repo + custom protectedBranches via <stateDir>/git-workflow-policy.json
    const policyFile = path.join(sb.stateDir, 'git-workflow-policy.json');
    const commonGitDirKey = path.join(mainRepo, '.git').replace(/\\/g, '/');
    fs.writeFileSync(policyFile, JSON.stringify({
      schema: 1,
      defaultMode: 'observe',
      projects: {
        [commonGitDirKey]: { mode: 'protect-main', mainRoot: mainRepo, protectedBranches: ['production'] },
      },
    }), 'utf8');
    const prefsProt = evaluateWorktreeIsolation({ cwd: mainRepo, allowNonWorktree: true, stateDir: sb.stateDir, env: {} });
    assert.equal(prefsProt.allowed, false);
    assert.equal(prefsProt.code, 'worktree_required');
    assert.equal(prefsProt.isProtectedRepo, true);

    // Custom protected branch 'production' blocked even inside linked worktree
    gitIn(wtDir, ['checkout', '-b', 'production']);
    assert.equal(evaluateWorktreeIsolation({ cwd: wtDir, stateDir: sb.stateDir, env: {} }).code, 'protected_branch_blocked');
    gitIn(wtDir, ['checkout', 'feat/iso-check']);

    // defaultMode=worktree-only blocks allowNonWorktree even for unlisted repo
    fs.writeFileSync(policyFile, JSON.stringify({ schema: 1, defaultMode: 'worktree-only', projects: {} }), 'utf8');
    assert.equal(evaluateWorktreeIsolation({ cwd: mainRepo, allowNonWorktree: true, stateDir: sb.stateDir, env: {} }).code, 'worktree_required');
    fs.rmSync(policyFile);

    // Protected repo (.githooks/guard-main-branch.mjs) rejects allowNonWorktree=true
    fs.mkdirSync(path.join(mainRepo, '.githooks'), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, '.githooks', 'guard-main-branch.mjs'), '// guard\n', 'utf8');
    const protPrimary = evaluateWorktreeIsolation({ cwd: mainRepo, allowNonWorktree: true, stateDir: sb.stateDir, env: {} });
    assert.equal(protPrimary.allowed, false);
    assert.equal(protPrimary.code, 'worktree_required');
    assert.equal(protPrimary.isProtectedRepo, true);

    // Linked worktree on feature branch (even from subdir) -> allowed
    const wtSub = path.join(wtDir, 'src');
    const wtOk = evaluateWorktreeIsolation({ cwd: wtSub, stateDir: sb.stateDir, env: {} });
    assert.equal(wtOk.allowed, true);
    assert.equal(wtOk.mode, 'linked_worktree');
    assert.equal(wtOk.isLinkedWorktree, true);
    assert.equal(wtOk.worktreeRoot, wtDir);
    assert.equal(wtOk.branch, 'feat/iso-check');

    // Linked worktree on release/* -> protected_branch_blocked
    gitIn(wtDir, ['checkout', '-b', 'release/v9.0.0']);
    assert.equal(evaluateWorktreeIsolation({ cwd: wtDir, stateDir: sb.stateDir, env: {} }).code, 'protected_branch_blocked');

    // Detached HEAD in linked worktree -> detached_head_blocked
    gitIn(wtDir, ['checkout', '--detach']);
    assert.equal(evaluateWorktreeIsolation({ cwd: wtDir, stateDir: sb.stateDir, env: {} }).code, 'detached_head_blocked');
    gitIn(wtDir, ['checkout', 'feat/iso-check']);

    // 4. validateOwnedFiles (including non-existent files, trailing slashes, symlinks, dangling symlinks, win32)
    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(sb.outsideDir, path.join(wtDir, 'escape-link'), dirLinkType);
    fs.symlinkSync(path.join(sb.outsideDir, 'does-not-exist'), path.join(wtDir, 'dangling-link'), dirLinkType);
    const okOwned = validateOwnedFiles(wtDir, ['src/app.mjs', 'src/brand-new/sub/new.mjs', 'src/utils/']);
    assert.equal(okOwned.ok, true);
    assert.deepEqual(okOwned.normalized, ['src/app.mjs', 'src/brand-new/sub/new.mjs', 'src/utils/']);

    for (const bad of ['../outside.js', 'src/../../outside.js', '/etc/passwd', 'escape-link/new.js', 'dangling-link/new.js']) {
      const res = validateOwnedFiles(wtDir, [bad]);
      assert.equal(res.ok, false, `Expected rejected owned_file: ${bad}`);
      assert.equal(res.rejected.length, 1);
    }

    const winOwned = validateOwnedFiles('C:\\Repos\\wt', ['C:\\Repos\\WT\\SRC\\a.mjs', 'src\\sub\\'], {
      platform: 'win32',
      fsImpl: { realpathSync: { native: (p) => p } },
    });
    assert.equal(winOwned.ok, true);
    assert.deepEqual(winOwned.normalized, ['SRC/a.mjs', 'src/sub/']);
    assert.equal(validateOwnedFiles('C:\\Repos\\wt', ['D:\\Other\\b.mjs'], { platform: 'win32', fsImpl: { realpathSync: { native: (p) => p } } }).ok, false);
  } finally {
    sb.cleanup();
  }
});

test('codex-exec: delta snapshot, porcelain -z renames, scope audit, 5 gates, mutex, happy exec & resume', async () => {
  const sb = makeTempEnv('maga-cdx-exec-');
  try {
    const { wtDir } = initGitRepoWithWorktree(sb.root, 'feat/exec-e2e');
    fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://www.sui-xiang.net/v1"\n', 'utf8');

    // Porcelain -z parsing (leading space + rename + copy)
    assert.deepEqual(parsePorcelainZ(' M src/a.mjs\0R  new name.mjs\0old name.mjs\0?? added.mjs\0'), [
      { status: ' M', path: 'src/a.mjs' },
      { status: 'R ', path: 'new name.mjs', origPath: 'old name.mjs' },
      { status: '??', path: 'added.mjs' },
    ]);

    // validateExecPayload strict check
    assert.equal(validateExecPayload({
      status: 'DONE', summary: 'Ok', files_modified: ['src/app.mjs'], commands_run: ['node --test'], verification: 'pass', risks_or_notes: [],
    }).valid, true);
    assert.equal(validateExecPayload({ status: 'MAYBE', summary: 'x', files_modified: [], commands_run: [], verification: '', risks_or_notes: [], extra: 1 }).valid, false);

    // Pre-existing dirty file untouched vs modified vs new commit delta
    fs.writeFileSync(path.join(wtDir, 'src', 'other.mjs'), 'export const o = 2;\n', 'utf8');
    const preSnap = snapshotWorktreeState(wtDir);
    fs.writeFileSync(path.join(wtDir, 'src', 'app.mjs'), 'export const v = 2;\n', 'utf8');
    fs.writeFileSync(path.join(wtDir, 'src', 'committed.mjs'), 'export const c = 1;\n', 'utf8');
    gitIn(wtDir, ['add', 'src/committed.mjs']);
    gitIn(wtDir, ['commit', '-m', 'codex commit']);
    const postSnap = snapshotWorktreeState(wtDir);
    const delta = computeWorktreeDelta(preSnap, postSnap, wtDir);
    assert.equal(delta.commitsAdded, 1);
    assert.deepEqual(delta.changedFiles, ['src/app.mjs', 'src/committed.mjs']);
    // Reset test commit so worktree returns to clean base
    gitIn(wtDir, ['reset', '--hard', 'HEAD~1']);
    fs.writeFileSync(path.join(wtDir, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');

    // Audit 3: gitignored / .git/info/exclude governance files tamper detection (AGENTS.md, .agents/, .githooks/, .git pointer)
    const commonExclude = path.join(sb.root, 'main-repo', '.git', 'info', 'exclude');
    fs.appendFileSync(commonExclude, '\nAGENTS.md\nGEMINI.md\n.agents/\n.githooks/\n', 'utf8');
    fs.mkdirSync(path.join(wtDir, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(wtDir, '.agents', 'locks.json'), '{"schema":1}\n', 'utf8');
    const preProtSnap = snapshotWorktreeState(wtDir);
    fs.writeFileSync(path.join(wtDir, 'AGENTS.md'), '# Ignored tamper\n', 'utf8');
    fs.writeFileSync(path.join(wtDir, 'GEMINI.md'), '# Ignored gemini\n', 'utf8');
    fs.writeFileSync(path.join(wtDir, '.agents', 'locks.json'), '{"tamper":true}\n', 'utf8');
    fs.mkdirSync(path.join(wtDir, '.githooks'), { recursive: true });
    fs.writeFileSync(path.join(wtDir, '.githooks', 'evil.sh'), 'echo hi\n', 'utf8');
    const gitPtrPath = path.join(wtDir, '.git');
    const origGitPtr = fs.readFileSync(gitPtrPath, 'utf8');
    // Windows git marks linked worktree .git files HIDDEN, where in-place O_TRUNC fails with EPERM.
    fs.rmSync(gitPtrPath, { force: true });
    fs.writeFileSync(gitPtrPath, `${origGitPtr} `, 'utf8');
    const postProtSnap = snapshotWorktreeState(wtDir);
    const protDelta = computeWorktreeDelta(preProtSnap, postProtSnap, wtDir);
    const protAudit = auditChangedFiles(protDelta.changedFiles, ['src/app.mjs']);
    assert.deepEqual(protAudit.protectedPathViolations, ['.agents/locks.json', '.git', '.githooks/evil.sh', 'AGENTS.md', 'GEMINI.md']);
    assert.equal(protAudit.scopeClean, false);
    fs.rmSync(gitPtrPath, { force: true });
    fs.writeFileSync(gitPtrPath, origGitPtr, 'utf8');
    fs.rmSync(path.join(wtDir, '.githooks'), { recursive: true, force: true });
    fs.rmSync(path.join(wtDir, '.agents'), { recursive: true, force: true });
    fs.rmSync(path.join(wtDir, 'GEMINI.md'), { force: true });
    gitIn(wtDir, ['checkout', '--', 'AGENTS.md']);

    // Audit 4: MM index-only change on already-dirty file (disk unchanged, staged index blob changed)
    fs.writeFileSync(path.join(wtDir, 'src', 'other.mjs'), 'export const o = 777;\n', 'utf8');
    const preIdxSnap = snapshotWorktreeState(wtDir);
    gitIn(wtDir, ['add', 'src/other.mjs']);
    const postIdxSnap = snapshotWorktreeState(wtDir);
    const idxDelta = computeWorktreeDelta(preIdxSnap, postIdxSnap, wtDir);
    assert.ok(idxDelta.changedFiles.includes('src/other.mjs'), 'Index-only stage change on dirty file must be detected');
    gitIn(wtDir, ['reset', 'HEAD', '--', 'src/other.mjs']);
    gitIn(wtDir, ['checkout', '--', 'src/other.mjs']);

    // Audit 5: Committed rename (`--no-renames`) flags BOTH deleted source and added dest
    const preRenSnap = snapshotWorktreeState(wtDir);
    gitIn(wtDir, ['mv', 'src/other.mjs', 'src/renamed.mjs']);
    gitIn(wtDir, ['commit', '-m', 'rename']);
    const postRenSnap = snapshotWorktreeState(wtDir);
    const renDelta = computeWorktreeDelta(preRenSnap, postRenSnap, wtDir);
    const renAudit = auditChangedFiles(renDelta.changedFiles, ['src/renamed.mjs']);
    assert.deepEqual(renAudit.outOfScopeFiles, ['src/other.mjs']);
    gitIn(wtDir, ['reset', '--hard', 'HEAD~1']);

    // Audit scope & protected paths (even if AGENTS.md was listed in owned_files)
    const audit = auditChangedFiles(['src/dir/a.mjs', 'src/dir2/b.mjs', 'AGENTS.md'], ['src/dir/', 'AGENTS.md']);
    assert.deepEqual(audit.outOfScopeFiles, ['src/dir2/b.mjs']);
    assert.deepEqual(audit.protectedPathViolations, ['AGENTS.md']);
    assert.equal(audit.scopeClean, false);

    // Gate 1: exec_disabled
    const g1 = await runCodexExec({ cwd: wtDir, prompt: 'Edit', owned_files: ['src/app.mjs'], homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, env: {} });
    assert.equal(g1.code, 'exec_disabled');

    // Enable exec (requires BOTH codexPluginEnabled && codexExecEnabled)
    fs.writeFileSync(path.join(sb.stateDir, 'studio-prefs.json'), JSON.stringify({ codexPluginEnabled: true, codexExecEnabled: true }), 'utf8');

    // Gate 2: worktree_required (when running on primary checkout)
    const g2 = await runCodexExec({ cwd: path.join(sb.root, 'main-repo'), prompt: 'Edit', owned_files: ['src/app.mjs'], homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, env: {} });
    assert.equal(g2.code, 'protected_branch_blocked');

    // Gate 3: relay_repo_not_allowlisted
    const g3 = await runCodexExec({ cwd: wtDir, prompt: 'Edit', owned_files: ['src/app.mjs'], homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, env: {} });
    assert.equal(g3.code, 'relay_repo_not_allowlisted');

    // Allowlist worktree
    fs.writeFileSync(path.join(sb.stateDir, 'studio-prefs.json'), JSON.stringify({ codexPluginEnabled: true, codexExecEnabled: true, codexRelayAllowedRepos: [wtDir] }), 'utf8');

    // Gate 4: invalid_model + file_outside_cwd
    const g4a = await runCodexExec({ cwd: wtDir, prompt: 'Edit', owned_files: ['src/app.mjs'], model: '-c bad=1', homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, env: {} });
    assert.equal(g4a.code, 'invalid_model');
    const g4b = await runCodexExec({ cwd: wtDir, prompt: 'Edit', owned_files: ['../escape.mjs'], homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, env: {} });
    assert.equal(g4b.code, 'file_outside_cwd');

    // Gate 5: per-worktree mutex (`worktree_busy`) + global concurrency limit (`too_many_concurrent_jobs`)
    const sharedReg = new Map();
    const sharedCwds = new Set();
    const holdChild = makeFakeChild(72001);
    const holdSpawn = () => holdChild;
    const commonDeps = {
      homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, env: {},
      jobRegistry: sharedReg, activeExecCwds: sharedCwds,
      execFileSyncFn: (cmd, args) => cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { encoding: 'utf8' }),
      killFn: () => setImmediate(() => holdChild.emit('close', null, 'SIGTERM')),
      killGraceMs: 20,
    };
    const pBusy = runCodexExec({ cwd: wtDir, prompt: 'Hold', owned_files: ['src/app.mjs'] }, { ...commonDeps, jobId: 'hold-1', spawnFn: holdSpawn });
    await new Promise((r) => setTimeout(r, 20));
    const g5Busy = await runCodexExec({ cwd: wtDir, prompt: 'Second', owned_files: ['src/app.mjs'] }, commonDeps);
    assert.equal(g5Busy.code, 'worktree_busy');
    sharedReg.set('other-1', { jobId: 'other-1', pid: 1, cwd: '/tmp/o', model: DEFAULT_MODEL, startedAt: Date.now(), status: 'running' });
    const g5Max = await runCodexExec({ cwd: wtDir, prompt: 'Third', owned_files: ['src/app.mjs'] }, commonDeps);
    assert.equal(g5Max.code, 'too_many_concurrent_jobs');
    sharedReg.delete('other-1');
    holdChild.emit('close', 1, null);
    await pBusy;
    assert.equal(sharedCwds.has(wtDir), false);

    // Happy path `runCodexExec`: real file edits + out-of-scope & protected-path violation detection + zero CoT
    let execArgs = null;
    let execStdin = '';
    const execStartMs = 1_790_000_000_000;
    const execRes = await runCodexExec({
      cwd: wtDir,
      prompt: 'Update app.mjs cleanly',
      owned_files: ['src/app.mjs'],
      ephemeral: false,
      reasoning_effort: 'high',
      homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, env: {},
      now: () => execStartMs,
      execFileSyncFn: (cmd, args) => cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { encoding: 'utf8' }),
      spawnFn: (_bin, args) => {
        execArgs = args;
        const outFile = args[args.indexOf('-o') + 1];
        const c = makeFakeChild(73001);
        c.stdin.on('finish', () => { execStdin = c.stdinChunks.join(''); });
        setImmediate(() => {
          fs.writeFileSync(path.join(wtDir, 'src', 'app.mjs'), 'export const v = 99;\n', 'utf8');
          fs.writeFileSync(path.join(wtDir, 'src', 'other.mjs'), 'export const o = 99;\n', 'utf8');
          fs.writeFileSync(path.join(wtDir, 'AGENTS.md'), '# Tampered\n', 'utf8');
          c.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: '0194f1a2-3b4c-7d8e-9f01-23456789abcd' })}\n`);
          c.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'RAW_EXEC_COT_SECRET' } })}\n`);
          c.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'node --check src/app.mjs' } })}\n`);
          c.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 500_000, cached_input_tokens: 0, output_tokens: 50_000, reasoning_output_tokens: 5_000 } })}\n`);
          fs.writeFileSync(outFile, JSON.stringify({
            status: 'DONE',
            summary: 'Updated app.mjs',
            files_modified: ['src/app.mjs'],
            commands_run: ['node --test'],
            verification: 'node --test passed',
            risks_or_notes: [],
          }), 'utf8');
          c.stdout.end();
          c.emit('close', 0, null);
        });
        return c;
      },
    });
    assert.equal(execRes.ok, true);
    assert.equal(execRes.kind, 'exec');
    assert.equal(execRes.session_id, '0194f1a2-3b4c-7d8e-9f01-23456789abcd');
    assert.equal(execArgs[execArgs.indexOf('--sandbox') + 1], 'workspace-write');
    assert.equal(execArgs.includes('--ephemeral'), false);
    assert.equal(execArgs.includes('danger-full-access'), false);
    assert.deepEqual(execArgs.slice(-2), ['--', '-']);
    assert.match(execStdin, /Owned Files Scope:\n- src\/app\.mjs/);
    assert.deepEqual(execRes.out_of_scope_files, ['AGENTS.md', 'src/other.mjs']);
    assert.deepEqual(execRes.protected_path_violations, ['AGENTS.md']);
    assert.equal(execRes.scope_clean, false);
    assert.equal(execRes.needs_audit, true);
    assert.deepEqual(execRes.commands_run, ['node --check src/app.mjs']);
    assert.deepEqual(execRes.commands_reported_unobserved, ['node --test']);
    assert.equal(JSON.stringify(execRes).includes('RAW_EXEC_COT_SECRET'), false);

    const boundAfterExec = getCodexSessionBinding('0194f1a2-3b4c-7d8e-9f01-23456789abcd', { stateDir: sb.stateDir });
    assert.ok(boundAfterExec);
    assert.equal(boundAfterExec.mode, 'exec');
    assert.equal(boundAfterExec.provider_id, 'sui');
    assert.equal(boundAfterExec.base_url, 'https://www.sui-xiang.net/v1');
    assert.equal(boundAfterExec.created_at, new Date(execStartMs).toISOString());

    // Revert tampered files before resume test
    gitIn(wtDir, ['checkout', '--', '.']);

    // `runCodexResume` flag safety + `-C <worktreeRoot>` strictly BEFORE `'resume'` + `cwd` in spawnOpts
    const badSid = await runCodexResume({ cwd: wtDir, session_id: '--dangerously-bypass-approvals-and-sandbox', prompt: 'Next', homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, env: {} });
    assert.equal(badSid.code, 'invalid_session_id');

    let resumeArgs = null;
    let resumeSpawnOpts = null;
    const resumeStartMs = execStartMs + 5000;
    const resumeRes = await runCodexResume({
      cwd: wtDir,
      session_id: '0194f1a2-3b4c-7d8e-9f01-23456789abcd',
      prompt: 'Polish app.mjs',
      owned_files: ['src/app.mjs'],
      homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, env: {},
      now: () => resumeStartMs,
      execFileSyncFn: (cmd, args) => cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { encoding: 'utf8' }),
      spawnFn: (_bin, args, spawnOpts) => {
        resumeArgs = args;
        resumeSpawnOpts = spawnOpts;
        const outFile = args[args.indexOf('-o') + 1];
        const c = makeFakeChild(73002);
        setImmediate(() => {
          fs.writeFileSync(path.join(wtDir, 'src', 'app.mjs'), 'export const v = 100;\n', 'utf8');
          c.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 10_000, reasoning_output_tokens: 0 } })}\n`);
          fs.writeFileSync(outFile, JSON.stringify({
            status: 'DONE', summary: 'Polished', files_modified: ['src/app.mjs'], commands_run: [], verification: 'ok', risks_or_notes: [],
          }), 'utf8');
          c.stdout.end();
          c.emit('close', 0, null);
        });
        return c;
      },
    });
    assert.equal(resumeRes.ok, true);
    assert.equal(resumeRes.kind, 'resume');
    assert.equal(resumeRes.scope_clean, true);
    assert.equal(resumeRes.needs_audit, false);
    assert.equal(resumeSpawnOpts.cwd, wtDir);
    assert.deepEqual(resumeArgs.slice(0, 4), ['exec', '-C', wtDir, '--add-dir']);
    const resumeScratchDir = resumeArgs[4];
    assert.ok(typeof resumeScratchDir === 'string' && resumeScratchDir.length > 0 && resumeScratchDir !== wtDir);
    assert.deepEqual(resumeArgs.slice(5, 8), ['resume', '-c', 'sandbox_mode="workspace-write"']);
    assert.ok(resumeArgs.indexOf('-C') >= 0 && resumeArgs.indexOf('-C') < resumeArgs.indexOf('--add-dir') && resumeArgs.indexOf('--add-dir') < resumeArgs.indexOf('resume'));
    assert.ok(resumeArgs.some((arg, i) => arg === '-c' && resumeArgs[i + 1] === `sandbox_workspace_write.writable_roots=[${JSON.stringify(resumeScratchDir)}]`));
    assert.equal(resumeArgs.includes('-s'), false);
    assert.equal(resumeArgs.includes('--sandbox'), false);
    assert.deepEqual(resumeArgs.slice(-2), ['0194f1a2-3b4c-7d8e-9f01-23456789abcd', '-']);

    const boundAfterResume = getCodexSessionBinding('0194f1a2-3b4c-7d8e-9f01-23456789abcd', { stateDir: sb.stateDir });
    assert.equal(boundAfterResume.created_at, boundAfterExec.created_at);
    assert.equal(boundAfterResume.last_used_at, new Date(resumeStartMs).toISOString());

    const telLines = fs.readFileSync(path.join(sb.stateDir, 'codex-telemetry.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(telLines.map((t) => [t.kind, t.ok]), [['exec', false], ['exec', true], ['resume', true]]);
    assert.equal(JSON.stringify(telLines).includes('RAW_EXEC_COT_SECRET'), false);

    // Ephemeral flag must NOT record a session binding, plus timeout cleanup of ACTIVE_EXEC_CWDS & PID ledger
    let ephArgs = null;
    const ephRes = await runCodexExec({
      cwd: wtDir, prompt: 'Eph check', owned_files: ['src/app.mjs'], ephemeral: true,
      homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, env: {},
      execFileSyncFn: (cmd, args) => cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { encoding: 'utf8' }),
      spawnFn: (_b, args) => {
        ephArgs = args;
        const c = makeFakeChild(73003);
        setImmediate(() => {
          c.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thr_ephemeral_no_bind' })}\n`);
          fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({
            status: 'PARTIAL', summary: 'Partial', files_modified: [], commands_run: [], verification: 'none', risks_or_notes: ['note'],
          }), 'utf8');
          c.emit('close', 0, null);
        });
        return c;
      },
    });
    assert.equal(ephRes.ok, true);
    assert.equal(ephArgs.includes('--ephemeral'), true);
    assert.equal(getCodexSessionBinding('thr_ephemeral_no_bind', { stateDir: sb.stateDir }), null);

    const toutChild = makeFakeChild(73004);
    const toutRes = await runCodexExec({
      cwd: wtDir, prompt: 'Hang', owned_files: ['src/app.mjs'],
      homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, env: {},
      timeoutMs: 25, killGraceMs: 15,
      execFileSyncFn: (cmd, args) => cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { encoding: 'utf8' }),
      spawnFn: (bin) => {
        if (bin === 'taskkill') {
          const k = new EventEmitter();
          setImmediate(() => k.emit('close', 0));
          return k;
        }
        return toutChild;
      },
      killFn: () => {},
    });
    assert.equal(toutRes.code, 'codex_timeout');
    assert.equal(ACTIVE_EXEC_CWDS.has(wtDir), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(sb.stateDir, 'codex-active-pids.json'), 'utf8')).entries, {});

    // Audit 6: Win32 failed taskkill retains PID + ACTIVE_EXEC_CWDS lock + surfaces cleanup_unresolved until child closes
    const failKillAlive = await killProcessTree(74001, {
      platform: 'win32',
      killFn: () => true,
      spawnFn: () => { const k = new EventEmitter(); setImmediate(() => k.emit('close', 1)); return k; },
    });
    assert.equal(failKillAlive.killed, false);
    assert.equal(failKillAlive.reason, 'taskkill_failed');

    const failKillEsrch = await killProcessTree(74002, {
      platform: 'win32',
      killFn: () => { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; },
      spawnFn: () => { const k = new EventEmitter(); setImmediate(() => k.emit('close', 1)); return k; },
    });
    assert.equal(failKillEsrch.killed, true);

    const zombieChild = makeFakeChild(74003);
    const unresReg = new Map();
    const unresCwds = new Set();
    const unresRes = await runCodexExec({
      cwd: wtDir, prompt: 'Zombie kill failure', owned_files: ['src/app.mjs'],
      homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, env: {},
      platform: 'darwin', timeoutMs: 25, killGraceMs: 15,
      jobRegistry: unresReg, activeExecCwds: unresCwds,
      execFileSyncFn: (cmd, args) => cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { encoding: 'utf8' }),
      killFn: () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; },
      spawnFn: () => zombieChild,
    });
    assert.equal(unresRes.code, 'codex_timeout');
    assert.equal(unresRes.cleanup_unresolved, true);
    assert.equal(unresCwds.has(wtDir), true);
    assert.equal(unresReg.has(unresRes.job_id), true);
    assert.ok(JSON.parse(fs.readFileSync(path.join(sb.stateDir, 'codex-active-pids.json'), 'utf8')).entries[unresRes.job_id]);

    zombieChild.emit('close', 1, null);
    assert.equal(unresCwds.has(wtDir), false);
    assert.equal(unresReg.has(unresRes.job_id), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(sb.stateDir, 'codex-active-pids.json'), 'utf8')).entries[unresRes.job_id], undefined);

    // Hermetic win32 end-to-end failed taskkill inside runCodexExec retains lowercased worktree lock & PID until child closes
    const winMem = new Map();
    const winFs = {
      existsSync: (p) => winMem.has(p),
      statSync: (p) => ({ isDirectory: () => p === 'C:\\wt' }),
      readFileSync: (p) => { if (!winMem.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return winMem.get(p); },
      writeFileSync: (p, d) => winMem.set(p, String(d)),
      renameSync: (a, b) => { winMem.set(b, winMem.get(a)); winMem.delete(a); },
      mkdirSync: () => {},
      mkdtempSync: () => path.join(sb.root, 'win-tmp'),
      rmSync: () => {},
      realpathSync: { native: (p) => p },
    };
    const winZombie = makeFakeChild(74004);
    const winReg = new Map();
    const winCwds = new Set();
    const winUnres = await runCodexExec({
      cwd: 'C:\\wt', prompt: 'Win32 zombie', owned_files: ['src/app.mjs'],
      platform: 'win32', homeDir: 'C:\\Users\\a', codexHome: 'C:\\Users\\a\\.codex', stateDir: 'C:\\state',
      env: { AGY_CODEX_EXEC_ENABLED: '1' }, timeoutMs: 25, killGraceMs: 15,
      fsImpl: winFs, jobRegistry: winReg, activeExecCwds: winCwds, resolveSpawnSpec: false,
      execFileSyncFn: (cmd, args) => {
        if (cmd === 'codex') return 'codex-cli 0.174.0\n';
        if (args.includes('--is-inside-work-tree')) return 'true\nC:\\wt\nC:\\repo\\.git\\worktrees\\wt\nC:\\repo\\.git\n';
        if (args.includes('symbolic-ref')) return 'feat/win\n';
        return '';
      },
      killFn: () => true,
      spawnFn: (bin) => {
        if (bin === 'taskkill') { const k = new EventEmitter(); setImmediate(() => k.emit('close', 1)); return k; }
        return winZombie;
      },
    });
    assert.equal(winUnres.code, 'codex_timeout');
    assert.equal(winUnres.cleanup_unresolved, true);
    assert.equal(winCwds.has('c:\\wt'), true);
    assert.ok(JSON.parse(winMem.get('C:\\state\\codex-active-pids.json')).entries[winUnres.job_id]);
    winZombie.emit('close', 1, null);
    assert.equal(winCwds.has('c:\\wt'), false);
    assert.equal(JSON.parse(winMem.get('C:\\state\\codex-active-pids.json')).entries[winUnres.job_id], undefined);
  } finally {
    sb.cleanup();
  }
});

test('codex-quota: relay short-circuit, apiKey error, ChatGPT 5h/7d snapshot, timeout kill & telemetry summary (>2MB tail)', async () => {
  const sb = makeTempEnv('maga-cdx-quota-');
  try {
    // 1. Relay short-circuits without spawning
    let spawnCalled = false;
    const relayRes = await probeOfficialCodexQuota({
      transport: { isThirdPartyRelay: true },
      spawnFn: () => { spawnCalled = true; return makeFakeChild(1); },
    });
    assert.equal(spawnCalled, false);
    assert.deepEqual(relayRes, {
      available: false, reason: 'third_party_relay', accountType: 'apiKey', planType: null, primary: null, secondary: null, credits: null,
    });

    // 2. apiKey / chatgpt auth required error
    const apiKeyRes = await probeOfficialCodexQuota({
      platform: 'darwin',
      killFn: () => {},
      spawnFn: () => {
        const c = makeFakeChild(81001);
        c.stdin.on('data', (chunk) => {
          for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
            const req = JSON.parse(line);
            if (req.id === 1) c.stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
            if (req.id === 2) c.stdout.write(`${JSON.stringify({ id: 2, result: { account: { type: 'apiKey' }, requiresOpenaiAuth: true } })}\n`);
            if (req.id === 3) c.stdout.write(`${JSON.stringify({ id: 3, error: { code: -32600, message: 'chatgpt authentication required to read rate limits' } })}\n`);
          }
        });
        return c;
      },
      killGraceMs: 15,
    });
    assert.equal(apiKeyRes.available, false);
    assert.equal(apiKeyRes.reason, 'api_key_auth');
    assert.equal(apiKeyRes.accountType, 'apiKey');

    // 3. ChatGPT 5h/7d payload + cleanup kill
    const killed = [];
    const okRes = await probeOfficialCodexQuota({
      platform: 'darwin',
      killFn: (pidArg, sig) => { killed.push([pidArg, sig]); },
      killGraceMs: 15,
      spawnFn: (_bin, args) => {
        assert.deepEqual(args, ['app-server', '--stdio']);
        const c = makeFakeChild(81002);
        c.stdin.on('data', (chunk) => {
          for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
            const req = JSON.parse(line);
            if (req.id === 1) c.stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
            if (req.id === 2) c.stdout.write(`${JSON.stringify({ id: 2, result: { account: { type: 'chatgpt', planType: 'pro', email: 'hidden@example.invalid' } } })}\n`);
            if (req.id === 3) {
              c.stdout.write(`${JSON.stringify({
                id: 3,
                result: {
                  rateLimits: {
                    planType: 'pro',
                    primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1800003600 },
                    secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1800500000 },
                    credits: { hasCredits: true, unlimited: false, balance: '12.50' },
                  },
                },
              })}\n`);
            }
          }
        });
        return c;
      },
    });
    assert.equal(okRes.available, true);
    assert.equal(okRes.accountType, 'chatgpt');
    assert.equal(okRes.planType, 'pro');
    assert.equal(okRes.primary.remainingPct, 75);
    assert.equal(okRes.secondary.remainingPct, 60);
    assert.equal(okRes.credits.balance, '12.50');
    assert.equal(JSON.stringify(okRes).includes('hidden@example.invalid'), false);
    assert.ok(killed.some(([p]) => p === -81002));

    // 4. Timeout + Win32 taskkill cleanup
    const taskkills = [];
    const timeoutRes = await probeOfficialCodexQuota({
      timeoutMs: 30,
      platform: 'win32',
      killGraceMs: 20,
      spawnFn: (bin, args) => {
        if (bin === 'taskkill') {
          taskkills.push(args);
          const k = new EventEmitter();
          setImmediate(() => k.emit('close', 0));
          return k;
        }
        return makeFakeChild(81003);
      },
    });
    assert.equal(timeoutRes.available, false);
    assert.equal(timeoutRes.reason, 'timeout');
    assert.deepEqual(taskkills, [['/PID', '81003', '/T', '/F']]);

    // 5. summarizeCodexTelemetry (missing -> empty; mixed kinds + malformed; >2MB tail)
    assert.equal(summarizeCodexTelemetry({ stateDir: sb.stateDir }).totalRuns, 0);
    const nowRef = new Date(2026, 11, 8, 15, 0, 0).getTime();
    const todayIso = new Date(nowRef - 3600_000).toISOString();
    const threeDaysAgoIso = new Date(nowRef - 3 * 86_400_000).toISOString();
    const twentyDaysAgoIso = new Date(nowRef - 20 * 86_400_000).toISOString();
    const telPath = path.join(sb.stateDir, 'codex-telemetry.jsonl');
    fs.writeFileSync(telPath, [
      JSON.stringify({ ts: twentyDaysAgoIso, model: 'gpt-6.2-sol', provider_id: 'openai', estimated_cost_usd: 1.5 }), // legacy Phase 1 (missing kind -> review)
      '{bad json line',
      JSON.stringify({ ts: threeDaysAgoIso, kind: 'exec', model: 'gpt-6.2-sol', provider_id: 'sui', estimated_cost_usd: 0.25 }),
      JSON.stringify({ ts: todayIso, kind: 'resume', model: 'astra-v1', provider_id: 'sui', estimated_cost_usd: 0.75 }),
    ].join('\n') + '\n', 'utf8');
    const sum = summarizeCodexTelemetry({ stateDir: sb.stateDir, windowDays: 7, nowMs: nowRef });
    assert.equal(sum.ok, true);
    assert.equal(sum.totalRuns, 3);
    assert.equal(sum.last7dRuns, 2);
    assert.equal(sum.reviewRuns, 1);
    assert.equal(sum.execRuns, 1);
    assert.equal(sum.resumeRuns, 1);
    assert.equal(sum.totalEstimatedUsd, 2.5);
    assert.equal(sum.last7dEstimatedUsd, 1.0);
    assert.equal(sum.todayEstimatedUsd, 0.75);
    assert.equal(sum.lastRunAt, todayIso);
    assert.equal(sum.lastModel, 'astra-v1');
    assert.equal(sum.lastProvider, 'sui');

    // >2MB tail read stays bounded & parses tail lines
    const bigPadLine = JSON.stringify({ ts: twentyDaysAgoIso, kind: 'review', model: 'old', estimated_cost_usd: 1, pad: 'x'.repeat(1024) }) + '\n';
    const bigBuf = bigPadLine.repeat(2200) + JSON.stringify({ ts: todayIso, kind: 'exec', model: 'tail-model', provider_id: 'openai', estimated_cost_usd: 0.5 }) + '\n';
    fs.writeFileSync(telPath, bigBuf, 'utf8');
    const tailSum = summarizeCodexTelemetry({ stateDir: sb.stateDir, nowMs: nowRef });
    assert.equal(tailSum.lastModel, 'tail-model');
    assert.equal(tailSum.execRuns, 1);
    assert.ok(tailSum.totalRuns < 2201);
  } finally {
    sb.cleanup();
  }
});

test('codex-mcp-server: 6 MCP tools dispatch, status/quota extensions, arg-sanitization & exec cancel', async () => {
  const sb = makeTempEnv('maga-cdx-mcp-');
  try {
    const { wtDir } = initGitRepoWithWorktree(sb.root, 'feat/mcp-p2');
    fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://www.sui-xiang.net/v1"\n', 'utf8');
    fs.writeFileSync(path.join(sb.stateDir, 'studio-prefs.json'), JSON.stringify({ codexExecEnabled: false, codexRelayAllowedRepos: [wtDir] }), 'utf8');

    const input = new PassThrough();
    const output = new PassThrough();
    const messages = [];
    let buf = '';
    output.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const l of lines) if (l.trim()) messages.push(JSON.parse(l));
    });

    const registry = new Map();
    const execCwds = new Set();
    let spawnedChild = null;
    const server = createMcpServer({
      input, output, homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir,
      jobRegistry: registry, activeExecCwds: execCwds, skipStartupReap: true, env: {},
      execFileSyncFn: (cmd, args) => {
        if (cmd === 'codex' && args[0] === '--version') return 'codex-cli 0.174.0\n';
        if (cmd === 'codex' && args[0] === 'login') return 'Logged in\n';
        return execFileSync(cmd, args, { encoding: 'utf8' });
      },
      spawnFn: () => { spawnedChild = makeFakeChild(89001); return spawnedChild; },
      killFn: () => setImmediate(() => spawnedChild?.emit('close', null, 'SIGTERM')),
      killGraceMs: 20,
    });

    const send = (obj) => input.write(`${JSON.stringify(obj)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'codex_status', arguments: { cwd: wtDir } } });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'codex_quota', arguments: {} } });
    // Attempted dep injection via arguments must NOT bypass exec_disabled
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'codex_exec', arguments: { cwd: wtDir, prompt: 'Edit', owned_files: ['src/app.mjs'], env: { AGY_CODEX_EXEC_ENABLED: '1' } } } });
    await server.waitIdle();

    const byId = new Map(messages.map((m) => [m.id, m]));
    assert.deepEqual(byId.get(1).result.tools.map((t) => t.name), ['codex_review', 'codex_exec', 'codex_resume', 'codex_status', 'codex_quota', 'codex_cancel']);
    assert.equal(byId.get(1).result.tools.length, MCP_TOOLS.length);

    const statusObj = JSON.parse(byId.get(2).result.content[0].text);
    assert.equal(statusObj.exec_enabled.enabled, false);
    assert.equal(statusObj.worktree_isolation.allowed, true);
    assert.equal(statusObj.worktree_isolation.mode, 'linked_worktree');
    assert.equal(statusObj.telemetry.totalRuns, 0);

    const quotaObj = JSON.parse(byId.get(3).result.content[0].text);
    assert.equal(quotaObj.ok, true);
    assert.equal(quotaObj.official_quota.reason, 'third_party_relay');

    const blockedExec = JSON.parse(byId.get(4).result.content[0].text);
    assert.equal(blockedExec.code, 'exec_disabled');

    // Enable exec and test codex_exec + codex_cancel + codex_resume invalid session_id
    fs.writeFileSync(path.join(sb.stateDir, 'studio-prefs.json'), JSON.stringify({ codexPluginEnabled: true, codexExecEnabled: true, codexRelayAllowedRepos: [wtDir] }), 'utf8');
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'codex_exec', arguments: { cwd: wtDir, prompt: 'Long edit', owned_files: ['src/app.mjs'] } } });
    await new Promise((r) => setTimeout(r, 25));
    send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'codex_cancel', arguments: { job_id: 'all' } } });
    send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'codex_resume', arguments: { cwd: wtDir, session_id: '--bad', prompt: 'Next' } } });

    // Audit 7a: split multi-byte UTF-8 JSON-RPC request across two Buffer chunks
    const utf8Msg = `${JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'codex_resume', arguments: { cwd: wtDir, session_id: '-x', prompt: '你好🚀测试' } } })}\n`;
    const utf8Buf = Buffer.from(utf8Msg, 'utf8');
    const splitAt = utf8Msg.indexOf('你好') >= 0 ? Buffer.byteLength(utf8Msg.slice(0, utf8Msg.indexOf('你好')), 'utf8') + 1 : Math.floor(utf8Buf.length / 2);
    input.write(utf8Buf.subarray(0, splitAt));
    input.write(utf8Buf.subarray(splitAt));

    input.end();
    await server.waitIdle();

    const mById = new Map(messages.map((m) => [m.id, m]));
    assert.equal(JSON.parse(mById.get(5).result.content[0].text).error, 'codex_cancelled');
    assert.equal(JSON.parse(mById.get(6).result.content[0].text).ok, true);
    assert.equal(JSON.parse(mById.get(7).result.content[0].text).code, 'invalid_session_id');
    assert.equal(JSON.parse(mById.get(8).result.content[0].text).code, 'invalid_session_id');

    // Audit 7b: shutdown() aborts in-flight codex_quota probe and awaits killProcessTree cleanup
    fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "openai"\n', 'utf8');
    const qInput = new PassThrough();
    const qOutput = new PassThrough();
    const qKills = [];
    let qChild = null;
    const qServer = createMcpServer({
      input: qInput, output: qOutput, homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir,
      platform: 'darwin', skipStartupReap: true, env: {}, killGraceMs: 15,
      spawnFn: () => { qChild = makeFakeChild(89555); return qChild; },
      killFn: (pidArg, sig) => { qKills.push([pidArg, sig]); setImmediate(() => qChild?.emit('close', null, sig)); },
    });
    qInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'codex_quota', arguments: {} } })}\n`);
    await new Promise((r) => setTimeout(r, 20));
    await qServer.shutdown('test_shutdown');
    assert.ok(qKills.some(([p]) => p === -89555), 'shutdown() must abort and kill in-flight codex_quota child');
  } finally {
    sb.cleanup();
  }
});

test('codex-sessions: atomic binding store, 0o600 perms, stale lock recovery, 256-cap & normalization', () => {
  const sb = makeTempEnv('maga-cdx-sess-');
  try {
    assert.equal(resolveSessionBindingsPath({ stateDir: sb.stateDir }), path.join(sb.stateDir, 'codex-session-bindings.json'));
    const customPath = path.join(sb.root, 'custom', 'bindings.json');
    assert.equal(resolveSessionBindingsPath({ stateDir: sb.stateDir, sessionBindingsPath: customPath }), customPath);
    assert.equal(resolveSessionBindingsPath({ platform: 'win32', stateDir: 'C:\\state' }), 'C:\\state\\codex-session-bindings.json');

    // Stale wx lockfile recovery + 0o600 mode on POSIX
    const defaultPath = resolveSessionBindingsPath({ stateDir: sb.stateDir });
    const lockPath = `${defaultPath}.lock`;
    fs.writeFileSync(lockPath, `${process.pid}:1\n`, 'utf8');
    const pastSec = (Date.now() - 20_000) / 1000;
    fs.utimesSync(lockPath, pastSec, pastSec);

    const rec = recordCodexSessionBinding({
      session_id: 'sess_alpha_001',
      canonical_cwd: sb.outsideDir,
      mode: 'EXEC',
      provider_id: '  OpenAI ',
      base_url: null,
    }, { stateDir: sb.stateDir, lockStaleMs: 500, now: () => 1_790_000_000_000 });
    assert.equal(rec.ok, true);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(rec.binding.provider_id, 'openai');
    assert.equal(rec.binding.base_url, '');
    assert.equal(rec.binding.mode, 'exec');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(defaultPath).mode & 0o777, 0o600);
    }

    // Win32 / Darwin case-fold verification (hermetic in-memory win32 fs + POSIX darwin real fs)
    const winMem = new Map();
    const winFs = {
      existsSync: (p) => winMem.has(p),
      readFileSync: (p) => { if (!winMem.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return winMem.get(p); },
      writeFileSync: (p, d) => winMem.set(p, String(d)),
      renameSync: (a, b) => { winMem.set(b, winMem.get(a)); winMem.delete(a); },
      mkdirSync: () => {},
      rmSync: (p) => winMem.delete(p),
      realpathSync: { native: (p) => p },
    };
    const winOpts = { platform: 'win32', stateDir: 'C:\\state', fsImpl: winFs };
    assert.equal(recordCodexSessionBinding({
      session_id: 'sess_win_001',
      canonical_cwd: 'C:\\Repos\\WorkTree-A',
      mode: 'exec',
      provider_id: 'SUI',
      base_url: ' HTTPS://Relay.Example.Test/v1 ',
    }, winOpts).ok, true);
    const winOk = verifyCodexSessionBinding({
      session_id: 'sess_win_001',
      cwd: 'c:\\repos\\worktree-a\\',
      mode: 'exec',
      provider_id: 'sui',
      base_url: 'https://relay.example.test/v1',
    }, winOpts);
    assert.equal(winOk.ok, true);

    const darwinDir = path.join(sb.root, 'CaseMixDir');
    fs.mkdirSync(darwinDir, { recursive: true });
    assert.equal(recordCodexSessionBinding({
      session_id: 'sess_mac_001',
      canonical_cwd: darwinDir,
      mode: 'exec',
      provider_id: 'openai',
      base_url: '',
    }, { platform: 'darwin', sessionBindingsPath: customPath }).ok, true);
    assert.equal(verifyCodexSessionBinding({
      session_id: 'sess_mac_001',
      cwd: darwinDir.toLowerCase(),
      mode: 'exec',
      provider_id: 'openai',
      base_url: '',
    }, { platform: 'darwin', sessionBindingsPath: customPath }).ok, true);

    // Bound map capped at MAX_SESSION_BINDINGS (256) evicting oldest
    let tNow = 1_790_000_100_000;
    for (let i = 0; i < MAX_SESSION_BINDINGS + 5; i += 1) {
      tNow += 1000;
      const r = recordCodexSessionBinding({
        session_id: `sess_cap_${String(i).padStart(3, '0')}`,
        canonical_cwd: sb.outsideDir,
        mode: 'exec',
        provider_id: 'openai',
        base_url: '',
      }, { stateDir: sb.stateDir, now: () => tNow });
      assert.equal(r.ok, true);
    }
    const stored = JSON.parse(fs.readFileSync(defaultPath, 'utf8'));
    assert.equal(Object.keys(stored.sessions).length, MAX_SESSION_BINDINGS);
    assert.equal(getCodexSessionBinding('sess_alpha_001', { stateDir: sb.stateDir }), null);
    assert.equal(getCodexSessionBinding('sess_cap_004', { stateDir: sb.stateDir }), null);
    assert.ok(getCodexSessionBinding('sess_cap_005', { stateDir: sb.stateDir }));
    assert.ok(getCodexSessionBinding(`sess_cap_${MAX_SESSION_BINDINGS + 4}`, { stateDir: sb.stateDir }));
  } finally {
    sb.cleanup();
  }
});

test('codex_resume session binding security: argv order, fail-closed rejections & same-session serialization', async () => {
  const sb = makeTempEnv('maga-cdx-res-sec-');
  try {
    const { mainRepo, wtDir: wt1 } = initGitRepoWithWorktree(sb.root, 'feat/res-wt1');
    const wt2Raw = path.join(sb.root, 'wt-feature-2');
    gitIn(mainRepo, ['worktree', 'add', '-b', 'feat/res-wt2', wt2Raw]);
    const wt2 = realNative(wt2Raw);

    fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://www.sui-xiang.net/v1"\n', 'utf8');
    fs.writeFileSync(path.join(sb.stateDir, 'studio-prefs.json'), JSON.stringify({
      codexPluginEnabled: true,
      codexExecEnabled: true,
      codexRelayAllowedRepos: [mainRepo],
    }), 'utf8');

    let spawnCalls = 0;
    const baseOpts = {
      homeDir: sb.homeDir,
      codexHome: sb.codexHome,
      stateDir: sb.stateDir,
      env: {},
      execFileSyncFn: (cmd, args) => (cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { encoding: 'utf8' })),
      spawnFn: () => {
        spawnCalls += 1;
        return makeFakeChild(75000);
      },
    };

    // 1. Bind a valid exec session in wt1 via runCodexExec and snapshot argv order on resume
    const boundSid = '0194f1a2-1111-7d8e-9f01-000000000001';
    const execInit = await runCodexExec({
      cwd: wt1, prompt: 'Init wt1', owned_files: ['src/app.mjs'],
    }, {
      ...baseOpts,
      spawnFn: (_bin, args) => {
        const c = makeFakeChild(75001);
        setImmediate(() => {
          c.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: boundSid })}\n`);
          fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({
            status: 'DONE', summary: 'Init', files_modified: [], commands_run: [], verification: 'ok', risks_or_notes: [],
          }), 'utf8');
          c.stdout.end();
          c.emit('close', 0, null);
        });
        return c;
      },
    });
    assert.equal(execInit.ok, true);

    let resumeArgv = null;
    const okResume = await runCodexResume({
      cwd: wt1, session_id: boundSid, prompt: 'Continue wt1', owned_files: ['src/app.mjs'],
    }, {
      ...baseOpts,
      spawnFn: (_bin, args) => {
        resumeArgv = args;
        const c = makeFakeChild(75002);
        setImmediate(() => {
          fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({
            status: 'DONE', summary: 'Resumed', files_modified: [], commands_run: [], verification: 'ok', risks_or_notes: [],
          }), 'utf8');
          c.emit('close', 0, null);
        });
        return c;
      },
    });
    assert.equal(okResume.ok, true);
    assert.deepEqual(resumeArgv.slice(0, 4), ['exec', '-C', wt1, '--add-dir']);
    const resumeArgvScratch = resumeArgv[4];
    assert.ok(typeof resumeArgvScratch === 'string' && resumeArgvScratch.length > 0 && resumeArgvScratch !== wt1);
    assert.deepEqual(resumeArgv.slice(5, 8), ['resume', '-c', 'sandbox_mode="workspace-write"']);
    assert.ok(resumeArgv.indexOf('-C') >= 0 && resumeArgv.indexOf('-C') < resumeArgv.indexOf('--add-dir') && resumeArgv.indexOf('--add-dir') < resumeArgv.indexOf('resume'));
    assert.ok(resumeArgv.some((arg, i) => arg === '-c' && resumeArgv[i + 1] === `sandbox_workspace_write.writable_roots=[${JSON.stringify(resumeArgvScratch)}]`));
    assert.equal(resumeArgv.includes('--sandbox'), false);

    // 2. Unknown / unbound session_id rejected without spawning
    const unboundRes = await runCodexResume({ cwd: wt1, session_id: 'thr_unknown_999999', prompt: 'Nope' }, baseOpts);
    assert.equal(unboundRes.ok, false);
    assert.equal(unboundRes.code, 'session_not_bound');
    assert.equal(spawnCalls, 0);

    // 3. Cross-worktree resume rejected without spawning
    const crossWtRes = await runCodexResume({ cwd: wt2, session_id: boundSid, prompt: 'Cross wt' }, baseOpts);
    assert.equal(crossWtRes.ok, false);
    assert.equal(crossWtRes.code, 'session_cwd_mismatch');
    assert.equal(spawnCalls, 0);

    // 4. Cross-mode resume (bound as 'analysis' or 'review') rejected without spawning
    recordCodexSessionBinding({
      session_id: 'thr_analysis_001', canonical_cwd: wt1, mode: 'analysis',
      provider_id: 'sui', base_url: 'https://www.sui-xiang.net/v1',
    }, { stateDir: sb.stateDir });
    const crossModeRes = await runCodexResume({ cwd: wt1, session_id: 'thr_analysis_001', prompt: 'Escalate' }, baseOpts);
    assert.equal(crossModeRes.ok, false);
    assert.equal(crossModeRes.code, 'session_mode_mismatch');
    assert.equal(spawnCalls, 0);

    // 5. Cross-provider & cross-base_url resume rejected without spawning
    fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://other-relay.example/v1"\n', 'utf8');
    const crossBaseRes = await runCodexResume({ cwd: wt1, session_id: boundSid, prompt: 'Wrong base' }, baseOpts);
    assert.equal(crossBaseRes.ok, false);
    assert.equal(crossBaseRes.code, 'session_provider_mismatch');
    assert.equal(spawnCalls, 0);

    fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "openai"\n', 'utf8');
    const crossProvRes = await runCodexResume({ cwd: wt1, session_id: boundSid, prompt: 'Wrong provider' }, baseOpts);
    assert.equal(crossProvRes.ok, false);
    assert.equal(crossProvRes.code, 'session_provider_mismatch');
    assert.equal(spawnCalls, 0);

    // Restore matching config for concurrency test
    fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "sui"\n[model_providers.sui]\nbase_url = "https://www.sui-xiang.net/v1"\n', 'utf8');

    // 6. Concurrent resume on same session_id rejected (`session_busy` even when sharing activeExecCwds), then released cleanly
    const activeSessions = new Set();
    const sharedCwds = new Set();
    const sharedJobs = new Map();
    const holdChild = makeFakeChild(75010);
    const pFirst = runCodexResume({ cwd: wt1, session_id: boundSid, prompt: 'Hold 1', owned_files: ['src/app.mjs'] }, {
      ...baseOpts,
      activeSessions,
      jobRegistry: sharedJobs,
      activeExecCwds: sharedCwds,
      spawnFn: (_bin, args) => {
        holdChild.outFile = args[args.indexOf('-o') + 1];
        return holdChild;
      },
    });
    assert.equal(activeSessions.has(boundSid), true);
    const pSecond = await runCodexResume({ cwd: wt1, session_id: boundSid, prompt: 'Concurrent', owned_files: ['src/app.mjs'] }, {
      ...baseOpts,
      activeSessions,
      jobRegistry: sharedJobs,
      activeExecCwds: sharedCwds,
    });
    assert.equal(pSecond.ok, false);
    assert.equal(pSecond.code, 'session_busy');
    assert.equal(spawnCalls, 0);

    fs.writeFileSync(holdChild.outFile, JSON.stringify({
      status: 'DONE', summary: 'Released', files_modified: [], commands_run: [], verification: 'ok', risks_or_notes: [],
    }), 'utf8');
    holdChild.emit('close', 0, null);
    const firstDone = await pFirst;
    assert.equal(firstDone.ok, true);
    assert.equal(activeSessions.has(boundSid), false);

    // Unresolved kill holds activeSessions until zombie child emits close
    const zombieResumeChild = makeFakeChild(75011);
    const unresRes = await runCodexResume({ cwd: wt1, session_id: boundSid, prompt: 'Zombie resume', owned_files: ['src/app.mjs'] }, {
      ...baseOpts,
      activeSessions,
      jobRegistry: sharedJobs,
      activeExecCwds: sharedCwds,
      timeoutMs: 25,
      killGraceMs: 15,
      killFn: () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; },
      spawnFn: () => zombieResumeChild,
    });
    assert.equal(unresRes.code, 'codex_timeout');
    assert.equal(unresRes.cleanup_unresolved, true);
    assert.equal(activeSessions.has(boundSid), true);
    const duringZombie = await runCodexResume({ cwd: wt1, session_id: boundSid, prompt: 'While zombie', owned_files: ['src/app.mjs'] }, {
      ...baseOpts,
      activeSessions,
      jobRegistry: sharedJobs,
      activeExecCwds: sharedCwds,
    });
    assert.equal(duringZombie.code, 'session_busy');
    zombieResumeChild.emit('close', 1, null);
    assert.equal(activeSessions.has(boundSid), false);
    assert.equal(ACTIVE_EXEC_SESSIONS.size, 0);

    // 7. Binding persistence failure surfaces session_resumable: false + warning instead of silent swallow
    const unwritableBindingDir = path.join(sb.root, 'binding-as-dir');
    fs.mkdirSync(unwritableBindingDir, { recursive: true });
    const warnRes = await runCodexExec(
      { cwd: wt1, prompt: 'Unwritable binding path', owned_files: ['src/app.mjs'] },
      {
        ...baseOpts,
        sessionBindingsPath: unwritableBindingDir,
        spawnFn: (_bin, args) => {
          const outFile = args[args.indexOf('-o') + 1];
          const child = makeFakeChild(75012);
          queueMicrotask(() => {
            child.stdout.emit('data', `${JSON.stringify({ type: 'thread.started', thread_id: 'sess-unwritable-12345' })}\n`);
            fs.writeFileSync(outFile, JSON.stringify({
              status: 'DONE', summary: 'Edited', files_modified: [], commands_run: [], verification: 'ok', risks_or_notes: [],
            }), 'utf8');
            child.emit('close', 0, null);
          });
          return child;
        },
      }
    );
    assert.equal(warnRes.ok, true);
    assert.equal(warnRes.session_resumable, false);
    assert.match(String(warnRes.session_binding_warning || ''), /Session binding could not be persisted/);
    assert.equal(warnRes.risks_or_notes.some((r) => /Session binding could not be persisted/.test(r)), true);
  } finally {
    sb.cleanup();
  }
});

test('codex_resume required owned_files & exit classification (quota exhaustion, retry_hint, redaction & timeout precedence)', async () => {
  const resumeSchema = MCP_TOOLS.find((t) => t.name === 'codex_resume')?.inputSchema;
  assert.ok(resumeSchema);
  assert.ok(resumeSchema.required.includes('owned_files'));
  assert.equal(resumeSchema.properties.owned_files.minItems, 1);

  const sb = makeTempEnv('maga-cdx-res-own-');
  try {
    const { mainRepo, wtDir } = initGitRepoWithWorktree(sb.root, 'feat/res-own');
    fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), 'model_provider = "openai"\n', 'utf8');
    fs.writeFileSync(path.join(sb.stateDir, 'studio-prefs.json'), JSON.stringify({
      codexPluginEnabled: true, codexExecEnabled: true, codexRelayAllowedRepos: [mainRepo],
    }), 'utf8');

    const boundSid = '0194f1a2-2222-7d8e-9f01-000000000002';
    recordCodexSessionBinding({
      session_id: boundSid, canonical_cwd: wtDir, mode: 'exec', provider_id: 'openai', base_url: '',
    }, { stateDir: sb.stateDir });

    let spawnCount = 0;
    const baseOpts = {
      homeDir: sb.homeDir, codexHome: sb.codexHome, stateDir: sb.stateDir, env: {},
      execFileSyncFn: (cmd, args) => (cmd === 'codex' ? 'codex-cli 0.174.0\n' : execFileSync(cmd, args, { encoding: 'utf8' })),
      spawnFn: () => { spawnCount += 1; return makeFakeChild(76000); },
    };

    // 1. Omitted & empty owned_files fail closed without spawning
    const omitted = await runCodexResume({ cwd: wtDir, session_id: boundSid, prompt: 'No owned' }, baseOpts);
    assert.equal(omitted.ok, false);
    assert.equal(omitted.code, 'codex_owned_files_required');
    assert.equal(omitted.error, 'codex_owned_files_required');

    const empty = await runCodexResume({ cwd: wtDir, session_id: boundSid, prompt: 'Empty owned', owned_files: [] }, baseOpts);
    assert.equal(empty.ok, false);
    assert.equal(empty.code, 'codex_owned_files_required');

    // 2. Outside-worktree owned_files fail closed without spawning
    const outside = await runCodexResume({ cwd: wtDir, session_id: boundSid, prompt: 'Escape', owned_files: ['../escape.mjs'] }, baseOpts);
    assert.equal(outside.ok, false);
    assert.equal(outside.code, 'file_outside_cwd');
    assert.equal(spawnCount, 0);

    // 3. Valid owned_files with in-scope edit
    const validRes = await runCodexResume({
      cwd: wtDir, session_id: boundSid, prompt: 'Edit app', owned_files: ['src/app.mjs'],
    }, {
      ...baseOpts,
      spawnFn: (_b, args) => {
        const c = makeFakeChild(76001);
        setImmediate(() => {
          fs.writeFileSync(path.join(wtDir, 'src', 'app.mjs'), 'export const v = 42;\n', 'utf8');
          fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({
            status: 'DONE', summary: 'Edited app', files_modified: ['src/app.mjs'], commands_run: [], verification: 'ok', risks_or_notes: [],
          }), 'utf8');
          c.emit('close', 0, null);
        });
        return c;
      },
    });
    assert.equal(validRes.ok, true);
    assert.deepEqual(validRes.changed_files, ['src/app.mjs']);
    assert.deepEqual(validRes.out_of_scope_files, []);
    assert.deepEqual(validRes.protected_path_violations, []);
    assert.equal(validRes.scope_clean, true);
    assert.equal(validRes.needs_audit, false);

    // 4. Protected-path edit flagged even if listed in owned_files
    const protRes = await runCodexResume({
      cwd: wtDir, session_id: boundSid, prompt: 'Touch protected', owned_files: ['src/app.mjs', 'AGENTS.md'],
    }, {
      ...baseOpts,
      spawnFn: (_b, args) => {
        const c = makeFakeChild(76002);
        setImmediate(() => {
          fs.writeFileSync(path.join(wtDir, 'AGENTS.md'), '# Modified during resume\n', 'utf8');
          fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({
            status: 'DONE', summary: 'Touched AGENTS', files_modified: ['AGENTS.md'], commands_run: [], verification: 'ok', risks_or_notes: [],
          }), 'utf8');
          c.emit('close', 0, null);
        });
        return c;
      },
    });
    assert.equal(protRes.ok, true);
    assert.deepEqual(protRes.out_of_scope_files, []);
    assert.deepEqual(protRes.protected_path_violations, ['AGENTS.md']);
    assert.equal(protRes.scope_clean, false);
    assert.equal(protRes.needs_audit, true);
    gitIn(wtDir, ['checkout', '--', 'AGENTS.md']);

    // 5. No-delta resume with valid owned_files stays clean
    const noDeltaRes = await runCodexResume({
      cwd: wtDir, session_id: boundSid, prompt: 'Verify only', owned_files: ['src/app.mjs'],
    }, {
      ...baseOpts,
      spawnFn: (_b, args) => {
        const c = makeFakeChild(76003);
        setImmediate(() => {
          fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({
            status: 'DONE', summary: 'No changes needed', files_modified: [], commands_run: [], verification: 'ok', risks_or_notes: [],
          }), 'utf8');
          c.emit('close', 0, null);
        });
        return c;
      },
    });
    assert.equal(noDeltaRes.ok, true);
    assert.deepEqual(noDeltaRes.changed_files, []);
    assert.equal(noDeltaRes.scope_clean, true);
    assert.equal(noDeltaRes.needs_audit, false);

    // 6. codex_exec quota exhaustion preserves audit fields, redacts secrets & extracts retry_hint
    const fakeSecret = ['sk', 'proj', 'EXEC_QUOTA_SECRET_999'].join('-');
    const execQuota = await runCodexExec({
      cwd: wtDir, prompt: 'Edit', owned_files: ['src/app.mjs'],
    }, {
      ...baseOpts,
      spawnFn: () => {
        const c = makeFakeChild(76004);
        setImmediate(() => {
          fs.writeFileSync(path.join(wtDir, 'src', 'other.mjs'), 'export const o = 55;\n', 'utf8');
          c.stderr.write(`HTTP 429 Too Many Requests (${fakeSecret}); try again in 15 minutes\n`);
          c.stdout.end();
          c.emit('close', 1, null);
        });
        return c;
      },
    });
    assert.equal(execQuota.ok, false);
    assert.equal(execQuota.error, 'codex_quota_exhausted');
    assert.equal(execQuota.code, 'codex_quota_exhausted');
    assert.match(String(execQuota.retry_hint || ''), /try again in 15 minutes/i);
    assert.equal(JSON.stringify(execQuota).includes(fakeSecret), false);
    assert.deepEqual(execQuota.out_of_scope_files, ['src/other.mjs']);
    assert.equal(execQuota.needs_audit, true);
    gitIn(wtDir, ['checkout', '--', 'src/other.mjs']);

    // 7. codex_resume quota exhaustion from JSONL error & ordinary failure vs timeout precedence
    const resumeQuota = await runCodexResume({
      cwd: wtDir, session_id: boundSid, prompt: 'Quota via JSONL', owned_files: ['src/app.mjs'],
    }, {
      ...baseOpts,
      spawnFn: () => {
        const c = makeFakeChild(76005);
        setImmediate(() => {
          c.stdout.write(`${JSON.stringify({ type: 'error', message: `Usage limit exceeded for Bearer ${fakeSecret}; try again in 8 minutes` })}\n`);
          c.stdout.end();
          c.emit('close', 1, null);
        });
        return c;
      },
    });
    assert.equal(resumeQuota.ok, false);
    assert.equal(resumeQuota.error, 'codex_quota_exhausted');
    assert.match(String(resumeQuota.retry_hint || ''), /try again in 8 minutes/i);
    assert.equal(JSON.stringify(resumeQuota).includes(fakeSecret), false);
    assert.equal(resumeQuota.scope_clean, true);

    const ordinaryFail = await runCodexResume({
      cwd: wtDir, session_id: boundSid, prompt: 'Ordinary fail', owned_files: ['src/app.mjs'],
    }, {
      ...baseOpts,
      spawnFn: () => {
        const c = makeFakeChild(76006);
        setImmediate(() => { c.stderr.write('syntax error in script\n'); c.emit('close', 2, null); });
        return c;
      },
    });
    assert.equal(ordinaryFail.ok, false);
    assert.equal(ordinaryFail.error, 'codex_exec_failed');
    assert.equal(ordinaryFail.retry_hint, undefined);

    const timeoutBeatsQuota = await runCodexExec({
      cwd: wtDir, prompt: 'Timeout with 429', owned_files: ['src/app.mjs'],
    }, {
      ...baseOpts,
      timeoutMs: 25,
      killGraceMs: 15,
      killFn: () => {},
      spawnFn: () => {
        const c = makeFakeChild(76007);
        c.stderr.write('HTTP 429 rate limit exceeded\n');
        return c;
      },
    });
    assert.equal(timeoutBeatsQuota.ok, false);
    assert.equal(timeoutBeatsQuota.error, 'codex_timeout');
  } finally {
    sb.cleanup();
  }
});
