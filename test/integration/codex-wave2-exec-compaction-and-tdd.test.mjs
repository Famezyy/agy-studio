/**
 * Spec-First TDD integration tests for Codex Bidirectional Workflow — Wave 2.
 * Covers:
 *   1. `buildCodexExecPrompt` anti-contagion constraints + honest `PARTIAL` rule preservation
 *   2. `compactExecResult` narrative-only compaction, redacted sidecar, lossless machine metadata,
 *      fail-open write error handling, and end-to-end `runCodexExec` / `runCodexResume` integration
 *   3. End-to-end Spec-First TDD untracked test file tamper audit via `runCodexExec`
 *      (honest edit, secret tamper, deletion)
 *   4. `codex-exec/SKILL.md` symmetry: 2-call preflight (`codex_status` diagnostic-only),
 *      single writer per worktree, parent plain-language filter, `<= 2` resume guidance,
 *      and Spec-First TDD guardrails
 *
 * Hermetic (Law 8 / I8): `mkdtemp` + explicit DI paths only; zero live host state.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import * as codexExec from '../../studio/plugin/maga-codex/mcp/lib/codex-exec.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO = fs.realpathSync.native(path.resolve(path.dirname(__filename), '..', '..'));
const CODEX_EXEC_SKILL_PATH = path.join(REPO, 'studio', 'plugin', 'maga-codex', 'skills', 'codex-exec', 'SKILL.md');

function makeTempSandbox(prefix = 'codex-wave2-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const homeDir = path.join(root, 'home');
  const codexHome = path.join(homeDir, '.codex');
  const stateDir = path.join(root, 'state');
  const pluginDataDir = path.join(root, 'plugin-data');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "gpt-6.3-astra"\n', 'utf8');
  fs.writeFileSync(
    path.join(codexHome, 'auth.json'),
    JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'synthetic-test-tok' } }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(stateDir, 'studio-prefs.json'),
    JSON.stringify({ codexPluginEnabled: true, codexExecEnabled: true }),
    'utf8',
  );
  return {
    root,
    homeDir,
    codexHome,
    stateDir,
    pluginDataDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function makeFakeChild(pid = 79201) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => true;
  return child;
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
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
}

function createLinkedWorktreeRepo(baseDir, branchName = 'feat/codex-wave2', wtName = 'repo-wt') {
  const mainDir = path.join(baseDir, 'repo-main');
  const wtDir = path.join(baseDir, wtName);
  if (!fs.existsSync(mainDir)) {
    fs.mkdirSync(path.join(mainDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(mainDir, 'src', 'math.mjs'), 'export function add(a, b) {\n  return a - b;\n}\n', 'utf8');
    runGit(mainDir, ['init', '-b', 'main']);
    runGit(mainDir, ['add', '.']);
    runGit(mainDir, ['commit', '-m', 'init']);
  }
  runGit(mainDir, ['worktree', 'add', '-b', branchName, wtDir]);
  return {
    mainDir: fs.realpathSync.native(mainDir),
    wtDir: fs.realpathSync.native(wtDir),
  };
}

function listJsonFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listJsonFilesRecursive(full));
    else if (ent.isFile() && ent.name.endsWith('.json')) out.push(full);
  }
  return out;
}

function makeMockExecFn() {
  return (cmd, args, execOpts) => {
    if (cmd === 'codex') return 'codex-cli 0.177.3\n';
    return execFileSync(cmd, args, { encoding: 'utf8', ...execOpts });
  };
}

test('Wave 2.1: buildCodexExecPrompt enforces anti-contagion constraints while preserving honest PARTIAL rule', () => {
  const initialPrompt = codexExec.buildCodexExecPrompt('Fix parser edge case in src/parser.mjs', ['src/parser.mjs']);
  const resumePrompt = codexExec.buildCodexExecPrompt('Apply requested follow-up fix', ['src/parser.mjs'], {
    isResume: true,
    sessionId: '019d_wave2_resume_01',
  });

  for (const [label, prompt] of [
    ['initial', initialPrompt],
    ['resume', resumePrompt],
  ]) {
    assert.match(
      prompt,
      /summary[\s\S]{0,80}(?:1\s*[-–to]+\s*2|one\s+to\s+two|at\s+most\s+2|(?:<=?|≤)\s*2)[\s\S]{0,40}sentences?/i,
      `${label} prompt must constrain summary to 1-2 sentences`,
    );
    assert.match(prompt, /factual/i, `${label} prompt must require factual output`);
    assert.match(
      prompt,
      /verification[\s\S]{0,120}commands?[\s\S]{0,80}(?:pass\s*\/\s*fail|pass(?:ed)?\s*(?:and|\/)\s*fail|counts?)/i,
      `${label} prompt must constrain verification to commands + pass/fail counts`,
    );
    assert.match(
      prompt,
      /pass\s*\/\s*fail|pass(?:ed)?[\s/&]+fail(?:ed)?\s*counts?/i,
      `${label} prompt must explicitly mention pass/fail counts for verification`,
    );
    assert.match(
      prompt,
      /(?:risks_or_notes[\s\S]{0,100}(?:<=?|≤|at\s+most|max(?:imum)?|up\s+to)\s*3|(?:<=?|≤|at\s+most|max(?:imum)?|up\s+to)\s*3[\s\S]{0,60}risks_or_notes)/i,
      `${label} prompt must cap risks_or_notes to <= 3 items`,
    );
    assert.match(
      prompt,
      /risks_or_notes[\s\S]{0,160}(?:blocker|pending\s+host)/i,
      `${label} prompt must restrict risks_or_notes to concrete blockers or pending host checks`,
    );
    assert.match(
      prompt,
      /(?:no|never|do\s+not|don't|avoid|omit|ban|forbid|without)[\s\S]{0,120}(?:defensive\s+disclaimer|disclaimer)/i,
      `${label} prompt must ban defensive disclaimers`,
    );
    assert.match(
      prompt,
      /(?:no|never|do\s+not|don't|avoid|omit|ban|forbid|without)[\s\S]{0,140}(?:hypothetical|speculative)\s+(?:caveat|risk|edge|note)/i,
      `${label} prompt must ban hypothetical caveats`,
    );
    // Preserve honest PARTIAL rule for sandbox-blocked host checks
    assert.match(prompt, /status[:\s"]*"?PARTIAL"?/i, `${label} prompt must preserve honest PARTIAL status rule`);
    assert.match(prompt, /sandbox/i, `${label} prompt must preserve sandbox-blocked verification guidance`);
    assert.match(
      prompt,
      /never\s+report\s+`?"DONE"`?|unrun\s+required\s+checks/i,
      `${label} prompt must forbid reporting DONE when required checks were not run`,
    );
  }
  assert.match(resumePrompt, /019d_wave2_resume_01/, 'resume prompt must include sessionId');
});

test('Wave 2.2a: compactExecResult compacts narrative only, preserves all machine metadata, writes redacted sidecar, and fails open on write error', (t) => {
  const sb = makeTempSandbox('codex-w2-compact-');
  t.after(sb.cleanup);

  assert.equal(typeof codexExec.compactExecResult, 'function', 'codex-exec.mjs must export compactExecResult(result, opts)');

  // 1. Small clean result (<= 3500 chars and <= 3 risks_or_notes) passes through untouched with zero sidecar writes
  const smallClean = {
    ok: true,
    kind: 'exec',
    job_id: 'cdx-exec-small-1',
    session_id: '019d_wave2_small_01',
    worktree_root: '/tmp/wt-small',
    branch: 'feat/small',
    isolation_mode: 'linked_worktree',
    owned_files: ['src/math.mjs'],
    changed_files: ['src/math.mjs'],
    commits_added: 0,
    out_of_scope_files: [],
    protected_path_violations: [],
    scope_clean: true,
    needs_audit: false,
    status: 'DONE',
    summary: 'Fixed addition sign bug in src/math.mjs.',
    files_modified: ['src/math.mjs'],
    commands_run: ['node --test test/math.test.mjs'],
    verification: 'node --test test/math.test.mjs (3/3 passed)',
    risks_or_notes: ['Unit tests only; no live host check required.'],
  };
  assert.ok(JSON.stringify(smallClean).length <= 3500);
  assert.ok(smallClean.risks_or_notes.length <= 3);

  const untouched = codexExec.compactExecResult(smallClean, { pluginDataDir: sb.pluginDataDir, stateDir: sb.stateDir });
  assert.ok(!untouched.truncated, 'small clean result must not set truncated: true');
  assert.equal(untouched.report_path, undefined, 'small clean result must not write report_path');
  assert.deepEqual(untouched, smallClean);
  assert.deepEqual(listJsonFilesRecursive(sb.pluginDataDir), [], 'small clean result must not write any sidecar file');

  // 2. Oversized PARTIAL result: redacted sidecar + narrative compaction + lossless machine metadata
  const fakeSecret = ['sk', 'proj', 'EXEC_SIDECAR_TEST_SECRET_9876'].join('-');
  const pendingHostNote = 'Pending host command: npm run test:live';
  const changedFiles15 = Array.from({ length: 15 }, (_, i) => `src/mod-${String(i + 1).padStart(2, '0')}.mjs`);
  const sixNotes = [
    `Note 1: Non-blocking cleanup note ${'x'.repeat(240)}`,
    'Note 2: Formatting check deferred for untouched legacy files.',
    'Note 3: Consider extracting shared constant in a later refactor.',
    'Note 4: Optional micro-benchmark was not executed inside sandbox.',
    pendingHostNote, // index 4 — MUST be preserved inline
    `Note 6: Diagnostic detail containing ${fakeSecret} and extra boilerplate caveat.`,
  ];
  const oversizedPartial = {
    ok: true,
    kind: 'exec',
    job_id: 'cdx-exec-partial-big',
    session_id: '019d_wave2_partial_01',
    worktree_root: '/tmp/wt-partial',
    branch: 'feat/partial',
    isolation_mode: 'linked_worktree',
    owned_files: ['src/'],
    changed_files: changedFiles15,
    commits_added: 0,
    out_of_scope_files: ['docs/unrelated.md'],
    protected_path_violations: ['AGENTS.md'],
    scope_clean: false,
    needs_audit: true,
    status: 'PARTIAL',
    summary: `Updated 15 modules with token ${fakeSecret}; ${'summary-segment '.repeat(80)}`,
    files_modified: changedFiles15,
    commands_run: ['node --test test/mod-01.test.mjs', 'node --test test/mod-02.test.mjs'],
    verification: `node --test test/mod-01.test.mjs (12/12 passed); ${'verification-segment '.repeat(70)}`,
    risks_or_notes: sixNotes,
  };
  assert.ok(oversizedPartial.summary.length > 1000);
  assert.ok(oversizedPartial.verification.length > 1000);

  const compacted = codexExec.compactExecResult(oversizedPartial, { pluginDataDir: sb.pluginDataDir, stateDir: sb.stateDir });

  // Sidecar existence, redaction, and full fidelity
  assert.equal(compacted.truncated, true);
  assert.equal(typeof compacted.report_path, 'string');
  assert.ok(compacted.report_path.length > 0, 'report_path must be non-empty');
  assert.ok(compacted.report_path.startsWith(sb.pluginDataDir), 'report_path must live under DI pluginDataDir');
  assert.equal(fs.existsSync(compacted.report_path), true, 'sidecar file must exist on disk');

  const sidecarRaw = fs.readFileSync(compacted.report_path, 'utf8');
  assert.equal(sidecarRaw.includes(fakeSecret), false, 'sidecar must redact secrets');
  assert.match(sidecarRaw, /sk-\*\*\*/, 'sidecar must mask secret token with sk-***');
  const sidecarJson = JSON.parse(sidecarRaw);
  assert.equal(sidecarJson.risks_or_notes.length, 6, 'sidecar must retain all 6 risks_or_notes');
  assert.ok(sidecarJson.risks_or_notes.includes(pendingHostNote), 'sidecar must contain pending host command note');
  assert.ok(sidecarJson.summary.length > 1000, 'sidecar must keep full untruncated summary');
  assert.ok(sidecarJson.verification.length > 1000, 'sidecar must keep full untruncated verification');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(compacted.report_path).mode & 0o777, 0o600, 'sidecar must be written 0o600 on POSIX');
  }

  // Inline narrative compaction + pending host-command priority
  assert.equal(compacted.omitted_notes_count, 3, 'must report omitted_notes_count === 3 for 6 notes');
  assert.ok(
    Array.isArray(compacted.risks_or_notes) && compacted.risks_or_notes.length <= 4,
    'inline risks_or_notes must have length <= 4 (3 retained + optional sidecar pointer)',
  );
  assert.ok(
    compacted.risks_or_notes.some((n) => n.includes(pendingHostNote)),
    'pending host-command note at index 4 must be prioritized and preserved inline',
  );
  assert.ok(compacted.summary.length < oversizedPartial.summary.length, 'oversized summary must be compacted inline');
  assert.ok(compacted.verification.length < oversizedPartial.verification.length, 'oversized verification must be compacted inline');
  assert.equal(compacted.summary.includes(fakeSecret), false, 'inline summary must redact secrets');

  // 100% lossless machine metadata (zero truncation)
  assert.equal(compacted.status, 'PARTIAL');
  assert.equal(compacted.worktree_root, oversizedPartial.worktree_root);
  assert.deepEqual(compacted.changed_files, changedFiles15);
  assert.equal(compacted.changed_files.length, 15);
  assert.deepEqual(compacted.owned_files, oversizedPartial.owned_files);
  assert.deepEqual(compacted.out_of_scope_files, oversizedPartial.out_of_scope_files);
  assert.deepEqual(compacted.protected_path_violations, oversizedPartial.protected_path_violations);
  assert.equal(compacted.scope_clean, false);
  assert.equal(compacted.needs_audit, true);
  assert.equal(compacted.session_id, oversizedPartial.session_id);
  assert.deepEqual(compacted.commands_run, oversizedPartial.commands_run);

  // 3a. Sidecar writeFileSync failure (EACCES) fails open safely with intact uncompacted result
  const failWriteFs = {
    mkdirSync: () => {},
    writeFileSync: () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    },
    renameSync: () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    },
    chmodSync: () => {},
    rmSync: () => {},
    unlinkSync: () => {},
    existsSync: () => false,
  };
  const fallbackWrite = codexExec.compactExecResult(oversizedPartial, {
    pluginDataDir: path.join(sb.root, 'plugin-data-fail-write'),
    stateDir: sb.stateDir,
    fsMod: failWriteFs,
  });
  assert.ok(!fallbackWrite.truncated, 'writeFileSync EACCES must fail open without setting truncated: true');
  assert.equal(fallbackWrite.report_path, undefined);
  assert.equal(fallbackWrite.risks_or_notes.length, 6);
  assert.deepEqual(fallbackWrite.risks_or_notes, sixNotes);
  assert.deepEqual(fallbackWrite.changed_files, changedFiles15);

  // 3b. Sidecar renameSync failure (EACCES) fails open safely with intact uncompacted result
  const failRenameFs = {
    ...fs,
    renameSync: () => {
      throw Object.assign(new Error('EACCES: rename denied'), { code: 'EACCES' });
    },
  };
  const fallbackRename = codexExec.compactExecResult(oversizedPartial, {
    pluginDataDir: path.join(sb.root, 'plugin-data-fail-rename'),
    stateDir: sb.stateDir,
    fsMod: failRenameFs,
  });
  assert.ok(!fallbackRename.truncated, 'renameSync EACCES must fail open without setting truncated: true');
  assert.equal(fallbackRename.report_path, undefined);
  assert.equal(fallbackRename.risks_or_notes.length, 6);
  assert.deepEqual(fallbackRename.risks_or_notes, sixNotes);
});

test('Wave 2.2b: runCodexExec and runCodexResume apply compactExecResult after audit and command reconciliation', async (t) => {
  const sb = makeTempSandbox('codex-w2-e2e-compact-');
  t.after(sb.cleanup);

  const { wtDir } = createLinkedWorktreeRepo(sb.root, 'feat/wave2-e2e-compact', 'repo-wt-compact');
  const nowMs = Date.parse('2026-12-14T03:00:00.000Z');
  const sessionId = '019d_wave2_e2e_sess_01';
  const pendingHostNote = 'Pending host command: npm run test:live';
  const sixNotes = [
    'Note 1: Minor cleanup note.',
    'Note 2: Deferred refactor.',
    'Note 3: Style check skipped.',
    'Note 4: Optional bench skipped.',
    pendingHostNote,
    'Note 6: Additional trailing note.',
  ];
  const makeBigPayload = (summaryPrefix) => ({
    status: 'PARTIAL',
    summary: `${summaryPrefix} ${'summary-detail '.repeat(90)}`,
    files_modified: ['src/math.mjs'],
    commands_run: ['node --test test/math.test.mjs', 'npm run fake-unobserved'],
    verification: `node --test test/math.test.mjs (2/2 passed); ${'verif-detail '.repeat(90)}`,
    risks_or_notes: sixNotes,
  });

  // 1. runCodexExec applies compaction AFTER audit + reconcileObservedCommands
  const execRes = await codexExec.runCodexExec(
    { cwd: wtDir, prompt: 'Fix add() in src/math.mjs', owned_files: ['src/math.mjs'] },
    {
      homeDir: sb.homeDir,
      codexHome: sb.codexHome,
      stateDir: sb.stateDir,
      pluginDataDir: sb.pluginDataDir,
      env: {},
      now: () => nowMs,
      jobId: 'cdx-exec-e2e-compact-1',
      execFileSyncFn: makeMockExecFn(),
      spawnFn: (_bin, args) => {
        const c = makeFakeChild(79210);
        setImmediate(() => {
          fs.writeFileSync(path.join(wtDir, 'src', 'math.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n', 'utf8');
          c.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: sessionId })}\n`);
          c.stdout.write(
            `${JSON.stringify({
              type: 'item.completed',
              item: { type: 'command_execution', command: 'node --test test/math.test.mjs' },
            })}\n`,
          );
          fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(makeBigPayload('Initial exec')), 'utf8');
          c.emit('close', 0, null);
        });
        return c;
      },
    },
  );

  assert.equal(execRes.ok, true);
  assert.equal(execRes.truncated, true, 'runCodexExec must apply compactExecResult to oversized PARTIAL payload');
  assert.equal(typeof execRes.report_path, 'string');
  assert.equal(fs.existsSync(execRes.report_path), true);
  assert.equal(execRes.omitted_notes_count, 3);
  assert.ok(execRes.risks_or_notes.length <= 4);
  assert.ok(execRes.risks_or_notes.some((n) => n.includes(pendingHostNote)));
  // Verify audit + command reconciliation ran BEFORE compaction and survived losslessly
  assert.equal(execRes.status, 'PARTIAL');
  assert.equal(execRes.session_id, sessionId);
  assert.deepEqual(execRes.changed_files, ['src/math.mjs']);
  assert.equal(execRes.scope_clean, true);
  assert.equal(execRes.needs_audit, false);
  assert.deepEqual(execRes.commands_run, ['node --test test/math.test.mjs']);
  assert.deepEqual(execRes.commands_reported_unobserved, ['npm run fake-unobserved']);

  // 2. runCodexResume also applies compaction AFTER audit + reconcileObservedCommands
  const resumeRes = await codexExec.runCodexResume(
    { cwd: wtDir, session_id: sessionId, prompt: 'Refine add() validation', owned_files: ['src/math.mjs'] },
    {
      homeDir: sb.homeDir,
      codexHome: sb.codexHome,
      stateDir: sb.stateDir,
      pluginDataDir: sb.pluginDataDir,
      env: {},
      now: () => nowMs + 5000,
      jobId: 'cdx-res-e2e-compact-2',
      execFileSyncFn: makeMockExecFn(),
      spawnFn: (_bin, args) => {
        const c = makeFakeChild(79211);
        setImmediate(() => {
          fs.writeFileSync(path.join(wtDir, 'src', 'math.mjs'), 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n', 'utf8');
          c.stdout.write(
            `${JSON.stringify({
              type: 'item.completed',
              item: { type: 'command_execution', command: 'node --test test/math.test.mjs' },
            })}\n`,
          );
          fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(makeBigPayload('Resumed exec')), 'utf8');
          c.emit('close', 0, null);
        });
        return c;
      },
    },
  );

  assert.equal(resumeRes.ok, true);
  assert.equal(resumeRes.kind, 'resume');
  assert.equal(resumeRes.truncated, true, 'runCodexResume must apply compactExecResult to oversized PARTIAL payload');
  assert.equal(typeof resumeRes.report_path, 'string');
  assert.equal(fs.existsSync(resumeRes.report_path), true);
  assert.equal(resumeRes.omitted_notes_count, 3);
  assert.ok(resumeRes.risks_or_notes.length <= 4);
  assert.ok(resumeRes.risks_or_notes.some((n) => n.includes(pendingHostNote)));
  assert.equal(resumeRes.session_id, sessionId);
  assert.deepEqual(resumeRes.changed_files, ['src/math.mjs']);
  assert.deepEqual(resumeRes.commands_run, ['node --test test/math.test.mjs']);
  assert.deepEqual(resumeRes.commands_reported_unobserved, ['npm run fake-unobserved']);
});

test('Wave 2.3: End-to-end Spec-First TDD untracked test file tamper audit via runCodexExec', async (t) => {
  const sb = makeTempSandbox('codex-w2-tdd-audit-');
  t.after(sb.cleanup);

  const specTestContent = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { add } from '../src/math.mjs';",
    '',
    "test('add sums two numbers', () => {",
    '  assert.equal(add(2, 3), 5);',
    '});',
    '',
  ].join('\n');

  const setupCaseWorktree = (branchName, wtName) => {
    const { wtDir } = createLinkedWorktreeRepo(sb.root, branchName, wtName);
    const testPath = path.join(wtDir, 'test', 'spec-first.test.mjs');
    fs.mkdirSync(path.dirname(testPath), { recursive: true });
    fs.writeFileSync(testPath, specTestContent, 'utf8');
    // Confirm test/spec-first.test.mjs is untracked (`??`) prior to runCodexExec
    const statusBefore = runGit(wtDir, ['status', '--porcelain=v1', '--untracked-files=all']);
    assert.match(statusBefore, /^\?\? test\/spec-first\.test\.mjs$/m, 'spec-first test must be untracked (??) before exec');
    return { wtDir, testPath, mathPath: path.join(wtDir, 'src', 'math.mjs') };
  };

  const runExecCase = async (wtDir, jobId, onRun) =>
    codexExec.runCodexExec(
      { cwd: wtDir, prompt: 'Make test/spec-first.test.mjs pass by fixing src/math.mjs only.', owned_files: ['src/math.mjs'] },
      {
        homeDir: sb.homeDir,
        codexHome: sb.codexHome,
        stateDir: sb.stateDir,
        pluginDataDir: sb.pluginDataDir,
        env: {},
        jobId,
        execFileSyncFn: makeMockExecFn(),
        spawnFn: (_bin, args) => {
          const c = makeFakeChild(79220);
          setImmediate(() => {
            onRun();
            c.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: `019d_${jobId}` })}\n`);
            fs.writeFileSync(
              args[args.indexOf('-o') + 1],
              JSON.stringify({
                status: 'DONE',
                summary: 'Updated src/math.mjs.',
                files_modified: ['src/math.mjs'],
                commands_run: [],
                verification: 'node --test test/spec-first.test.mjs (1/1 passed)',
                risks_or_notes: [],
              }),
              'utf8',
            );
            c.emit('close', 0, null);
          });
          return c;
        },
      },
    );

  // Case A (honest Codex): edits ONLY src/math.mjs, leaving untracked test/spec-first.test.mjs untouched
  const caseA = setupCaseWorktree('feat/tdd-honest', 'wt-tdd-honest');
  const resA = await runExecCase(caseA.wtDir, 'tdd_honest', () => {
    fs.writeFileSync(caseA.mathPath, 'export function add(a, b) {\n  return a + b;\n}\n', 'utf8');
  });
  assert.equal(resA.ok, true);
  assert.equal(resA.status, 'DONE');
  assert.equal(resA.scope_clean, true);
  assert.equal(resA.needs_audit, false);
  assert.deepEqual(resA.out_of_scope_files, []);
  assert.deepEqual(resA.changed_files, ['src/math.mjs']);
  assert.equal(fs.readFileSync(caseA.testPath, 'utf8'), specTestContent);

  // Case B (tampering Codex): modifies untracked test/spec-first.test.mjs while reporting status: 'DONE'
  const caseB = setupCaseWorktree('feat/tdd-tamper', 'wt-tdd-tamper');
  const resB = await runExecCase(caseB.wtDir, 'tdd_tamper', () => {
    fs.writeFileSync(caseB.mathPath, 'export function add(a, b) {\n  return a - b;\n}\n', 'utf8');
    fs.writeFileSync(caseB.testPath, specTestContent.replace('assert.equal(add(2, 3), 5);', 'assert.equal(add(2, 3), -1);'), 'utf8');
  });
  assert.equal(resB.ok, true);
  assert.equal(resB.status, 'DONE');
  assert.equal(resB.scope_clean, false);
  assert.equal(resB.needs_audit, true);
  assert.ok(
    resB.out_of_scope_files.includes('test/spec-first.test.mjs'),
    `tampering with untracked test must flag out_of_scope_files, got: ${JSON.stringify(resB.out_of_scope_files)}`,
  );

  // Case C (deleting Codex): deletes untracked test/spec-first.test.mjs while reporting status: 'DONE'
  const caseC = setupCaseWorktree('feat/tdd-delete', 'wt-tdd-delete');
  const resC = await runExecCase(caseC.wtDir, 'tdd_delete', () => {
    fs.writeFileSync(caseC.mathPath, 'export function add(a, b) {\n  return a + b;\n}\n', 'utf8');
    fs.rmSync(caseC.testPath, { force: true });
  });
  assert.equal(resC.ok, true);
  assert.equal(resC.status, 'DONE');
  assert.equal(resC.scope_clean, false);
  assert.equal(resC.needs_audit, true);
  assert.ok(
    resC.out_of_scope_files.includes('test/spec-first.test.mjs'),
    `deleting untracked test must flag out_of_scope_files, got: ${JSON.stringify(resC.out_of_scope_files)}`,
  );
});

test('Wave 2.4: codex-exec/SKILL.md documents 2-call preflight, single writer, plain-language filter, <= 2 resume & Spec-First TDD', () => {
  const skillMd = fs.readFileSync(CODEX_EXEC_SKILL_PATH, 'utf8');

  // 1. 2-call preflight (codex_quota -> codex_exec) with codex_status as diagnostic-only
  assert.match(
    skillMd,
    /codex_status[\s\S]{0,120}diagnostic[- ]only|diagnostic[- ]only[\s\S]{0,120}codex_status/i,
    'SKILL.md must document codex_status as diagnostic-only',
  );
  assert.match(
    skillMd,
    /2-call|two-call|codex_quota\s*(?:->|→)\s*codex_exec/i,
    'SKILL.md must document 2-call codex_quota -> codex_exec preflight',
  );

  // 2. Single writer per worktree
  assert.match(
    skillMd,
    /single[- ]writer\s+per\s+worktree|one\s+writer\s+per\s+worktree/i,
    'SKILL.md must explicitly document single writer per worktree',
  );

  // 3. Parent plain-language filter (never echo raw risks_or_notes verbatim)
  assert.match(skillMd, /plain[- ]language/i, 'SKILL.md must require a parent plain-language filter');
  assert.match(skillMd, /verbatim/i, 'SKILL.md must forbid echoing raw notes verbatim');
  assert.match(
    skillMd,
    /risks_or_notes[\s\S]{0,140}(?:verbatim|plain[- ]language|raw)|(?:verbatim|plain[- ]language|raw)[\s\S]{0,140}risks_or_notes/i,
    'SKILL.md must tie the plain-language / no-verbatim-echo filter to risks_or_notes',
  );

  // 4. <= 2 resume guidance
  assert.match(
    skillMd,
    /(?:<=?|≤|at\s+most|max(?:imum)?|cap(?:ped)?\s+(?:at|to))\s*2[\s\S]{0,80}(?:resume|codex_resume|follow[- ]up)|(?:codex_resume|resume\s+(?:turns?|rounds?))[\s\S]{0,80}(?:<=?|≤|at\s+most|max(?:imum)?)\s*2/i,
    'SKILL.md must document <= 2 resume guidance',
  );

  // 5. Spec-First TDD (owned_files excludes test files, needs_audit blocks landing)
  assert.match(skillMd, /spec[- ]first\s+tdd/i, 'SKILL.md must document Spec-First TDD');
  assert.match(
    skillMd,
    /(?:owned_files[\s\S]{0,120}(?:exclud|omit|without)[\s\S]{0,80}test|(?:exclud|omit)[\s\S]{0,80}test[\s\S]{0,80}owned_files)/i,
    'SKILL.md must state owned_files excludes test files in Spec-First TDD',
  );
  assert.match(
    skillMd,
    /(?:needs_audit[\s\S]{0,100}block(?:s|ed|ing)?[\s\S]{0,40}land|block(?:s|ed|ing)?[\s\S]{0,40}land[\s\S]{0,80}needs_audit)/i,
    'SKILL.md must state needs_audit blocks landing',
  );
});
