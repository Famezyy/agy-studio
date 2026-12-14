/**
 * Hermetic Corpus-Replay Regression Suite for Low-Friction Governance & Irreversible T0 Safety:
 * - Zero write-time sanitization popups on external scratch, notes, SSH config, or repo scripts
 * - Scope-aware shell locks & zero hook-layer shell tombstones in `research-cluster` repos
 * - E1 read-only shell command fix (`python3 -c "json.load(open('.agents/locks.json'))"`, `cp locks.json /tmp/bak`)
 * - Slow-path gitignore auto-exemption on `worktree-only` & `protect-main` (no manual `localOnlyPaths` needed)
 * - Git-boundary secret scanning (`--cached`, `-a`/`-am`, `git add -A && git commit`, pathspec, `git push`, `--no-verify`/`-n`)
 * - T0 Irreversible Guards (`DeleteConversation`, high-value `rm -rf`, cluster job kills, destructive SSH)
 * - `fleet` non-blocking migration (`studio-prefs.json` legacy `opusGateMode: 'auto'` -> `'semi'`)
 * - `research-cluster` repo profile silencing routine `opus-gate` checkpoints
 * - 30-min deduplicated consent for `lockedFiles` & tail-preserving Handoff + parent schedule handover
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  evaluateActionLoopPostToolUse,
  evaluateLocksPreToolUse,
} from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import {
  evaluateHookPayload,
  resolveEffectiveProjectPolicy,
} from '../../studio/plugin/maga-git-workflow/hooks/git-guard.mjs';
import {
  resolveProjectMode,
  resolveRepoPolicyForDir,
} from '../../studio/plugin/maga-git-workflow/lib/repo-profile.mjs';
import { loadGitWorkflowPolicy, setGitWorkflowPolicy } from '../../studio/daemon/git-workflow-service.mjs';
import { evaluateHookEvent } from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import { createMilestoneHandoff } from '../../studio/daemon/anchors-service.mjs';
import {
  AUTONOMY_PROFILE_PRESETS,
  resolveAutonomyProfileState,
  sanitizeStudioPrefs,
} from '../../studio/shared/prefs-schema.mjs';

const realpathNative = fs.realpathSync.native || fs.realpathSync;

function createTempRepo(prefix = 'maga-lfg-repo-') {
  const dir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const git = (...args) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\n', 'utf8');
  git('add', 'README.md');
  git('commit', '-m', 'init');
  return { dir, git };
}

test('Corpus replay: external scratch, notes, SSH config & research scripts incur zero anchor-guard popups', () => {
  const { dir: ssclRepo } = createTempRepo('maga-lfg-sscl-');
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-lfg-state-')));
  const brainDir = path.join(stateDir, 'brain', '01441a38-test');
  const notesDir = path.join(stateDir, 'notes');
  const sshDir = path.join(stateDir, 'dot-ssh');
  fs.mkdirSync(path.join(ssclRepo, '.agents'), { recursive: true });
  fs.mkdirSync(path.join(brainDir, 'scratch', 'trackB_queue'), { recursive: true });
  fs.mkdirSync(notesDir, { recursive: true });
  fs.mkdirSync(sshDir, { recursive: true });

  const privateVmPath = '/VM/' + 'testuser/sscl_tpami/code';
  const privatePem = 'KeyPair-' + '3623.pem';
  const privateIp = '10.' + '249.1.49';

  try {
    fs.writeFileSync(
      path.join(ssclRepo, '.agents', 'locks.json'),
      JSON.stringify({
        schema_version: 2,
        lockedFiles: [{ id: 'eval', path: 'scripts/eval_alpha_sweep.py', quote: 'Locked eval harness' }],
        tombstone_rules: [
          {
            id: 'TS-002',
            scope: 'fvit_ovcoco',
            pattern: '(?:^|\\b)MAX_EPOCHS=(?!3\\b)\\d+',
            message: 'F-ViT OV-COCO locked to 3 epochs',
          },
          {
            id: 'TS-013',
            scope: 'sanitization_and_shared_state',
            pattern: `${'/VM/' + '[A-Za-z0-9_.-]+/'}|${'KeyPair-' + '[A-Za-z0-9_-]+\\.pem'}`,
            message: 'Tracked files must not leak private cluster paths or keys',
          },
        ],
      }),
      'utf8'
    );

    // 1. Replay 01441a38 L1138 & 582347ef L187: scratch scripts with /VM/ & private IP -> allow
    assert.deepEqual(
      evaluateLocksPreToolUse(
        {
          hookEventName: 'PreToolUse',
          cwd: ssclRepo,
          artifactDirectoryPath: brainDir,
          toolCall: {
            name: 'write_file',
            args: {
              Path: path.join(brainDir, 'scratch', 'trackB_queue', '98b0_export.sh'),
              Content: `#!/usr/bin/env bash\nROOT=${privateVmPath}\nHOST=${privateIp}\n`,
            },
          },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );

    // 2. Replay eb702cdf & e48c9434: external notes & ~/.ssh/config containing KeyPair-*.pem -> allow
    for (const target of [
      path.join(notesDir, '64NPU_manual.md'),
      path.join(sshDir, 'config'),
    ]) {
      assert.deepEqual(
        evaluateLocksPreToolUse(
          {
            hookEventName: 'PreToolUse',
            cwd: ssclRepo,
            toolCall: {
              name: 'write_file',
              args: { Path: target, Content: `IdentityFile ~/.ssh/${privatePem}\nHost ${privateIp}\n` },
            },
          },
          { stateDir }
        ),
        { decision: 'allow' }
      );
    }

    // 3. Scope-aware TS-002: OV-DQUO MAX_EPOCHS=30 does NOT match scope `fvit_ovcoco` -> allow
    assert.deepEqual(
      evaluateLocksPreToolUse(
        {
          hookEventName: 'PreToolUse',
          cwd: ssclRepo,
          toolCall: {
            name: 'run_command',
            args: { CommandLine: 'MAX_EPOCHS=30 bash run_ovdquo_coco.sh' },
          },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );

    // 4. When repo is explicitly registered as `research-cluster`, ALL hook-layer shell tombstones are skipped
    const commonKey = path.join(ssclRepo, '.git').replace(/\\/g, '/');
    const policyKey = process.platform === 'darwin' || process.platform === 'win32' ? commonKey.toLowerCase() : commonKey;
    fs.writeFileSync(
      path.join(stateDir, 'git-workflow-policy.json'),
      JSON.stringify({
        schema: 1,
        defaultMode: 'observe',
        projects: {
          [policyKey]: { mode: 'observe', profile: 'research-cluster', displayRoot: ssclRepo, commonDir: path.join(ssclRepo, '.git') },
        },
      }),
      'utf8'
    );
    assert.deepEqual(
      evaluateLocksPreToolUse(
        {
          hookEventName: 'PreToolUse',
          cwd: ssclRepo,
          toolCall: {
            name: 'run_command',
            args: { CommandLine: 'MAX_EPOCHS=6 bash run_fvit_ovcoco.sh' },
          },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );

    // 5. Locked eval file inside repo STILL prompts once, then 30-min deduplicated consent caches after successful PostToolUse
    const cid = 'conv-consent-dedup-01';
    const evalAbs = path.join(ssclRepo, 'scripts', 'eval_alpha_sweep.py');
    const firstAsk = evaluateLocksPreToolUse(
      {
        hookEventName: 'PreToolUse',
        conversationId: cid,
        cwd: ssclRepo,
        toolCall: { name: 'edit_file', args: { Path: evalAbs } },
      },
      { stateDir, now: 1_000_000 }
    );
    assert.equal(firstAsk.decision, 'force_ask');

    evaluateActionLoopPostToolUse(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: ssclRepo,
        toolCall: { name: 'edit_file', args: { Path: evalAbs } },
        toolResult: { output: 'OK', isError: false },
      },
      { stateDir, now: 1_001_000 }
    );

    assert.deepEqual(
      evaluateLocksPreToolUse(
        {
          hookEventName: 'PreToolUse',
          conversationId: cid,
          cwd: ssclRepo,
          toolCall: { name: 'edit_file', args: { Path: evalAbs } },
        },
        { stateDir, now: 1_050_000 }
      ),
      { decision: 'allow' },
      'follow-up edit within 30 min reuses consent without re-popping'
    );

    assert.equal(
      evaluateLocksPreToolUse(
        {
          hookEventName: 'PreToolUse',
          conversationId: cid,
          cwd: ssclRepo,
          toolCall: { name: 'edit_file', args: { Path: evalAbs } },
        },
        { stateDir, now: 1_001_000 + 31 * 60 * 1000 }
      ).decision,
      'force_ask',
      'consent expires after 30 min'
    );
  } finally {
    fs.rmSync(ssclRepo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('E1 read-only shell fix, slow-path gitignore exemption, and Git-boundary secret scanning', async () => {
  const { dir: repo, git } = createTempRepo('maga-lfg-git-');
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-lfg-git-state-')));
  const privateIp = '10.' + '249.1.49';
  const privateVmPath = '/VM/' + 'testuser/sscl_tpami/code';
  const customSecret = 'CLUSTER_' + 'INTERNAL_SECRET_99';

  try {
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.agents', 'locks.json'), JSON.stringify({ schema: 1 }), 'utf8');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ENV.md\nscratch/\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'ENV.md'),
      `HOST=${privateIp}\n><!-- SANITIZE_LITERALS: ${customSecret}, usr55, tiny -->\n`,
      'utf8'
    );
    git('add', '.gitignore', '.agents/locks.json');
    git('commit', '-m', 'add gitignore and locks');

    // Configure repo as `worktree-only` with EMPTY localOnlyPaths to verify slow-path gitignore auto-exemption
    await setGitWorkflowPolicy(
      { dirPath: repo, mode: 'worktree-only' },
      { stateDir, allowUnregistered: true, authorizedDirs: [repo] }
    );

    // 1. Slow-path gitignore auto-exemption allows untracked ENV.md & scratch/ even without localOnlyPaths
    assert.deepEqual(
      evaluateHookPayload(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'ENV.md') } },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateHookPayload(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'write_file', args: { Path: path.join(repo, 'scratch', 'run_exp.sh'), Content: '#!/bin/sh\n' } },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );
    // Tracked README.md is still protected on primary checkout in `live-daemon` (`worktree-only`)
    assert.equal(
      evaluateHookPayload(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'README.md') } },
        },
        { stateDir }
      ).decision,
      'deny'
    );

    // 2. E1 fix: read-only python3 open() and `cp .agents/locks.json /tmp/bak` are allowed; write-mode open() and redirects are denied
    assert.deepEqual(
      evaluateHookPayload(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'run_command', args: { CommandLine: `python3 -c "import json; print(json.load(open('.agents/locks.json')))"` } },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateHookPayload(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'run_command', args: { CommandLine: 'cp .agents/locks.json /tmp/locks-backup.json' } },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );
    assert.equal(
      evaluateHookPayload(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'run_command', args: { CommandLine: `python3 -c "open('.agents/locks.json', 'w').write('{}')"` } },
        },
        { stateDir }
      ).decision,
      'deny'
    );
    assert.equal(
      evaluateHookPayload(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'run_command', args: { CommandLine: 'echo "{}" > .agents/locks.json' } },
        },
        { stateDir }
      ).decision,
      'deny'
    );

    // 3. Switch repo to `research-cluster` (`observe`) + test Git-boundary secret scanning precision
    await setGitWorkflowPolicy(
      { dirPath: repo, mode: 'observe', sanitizeExclude: ['docs/legacy.patch'] },
      { stateDir, allowUnregistered: true, authorizedDirs: [repo] }
    );

    // Partial commit: clean file is staged, unrelated unstaged tracked file has debug IP -> plain `git commit -m` MUST allow!
    fs.writeFileSync(path.join(repo, 'clean.txt'), 'clean change\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'README.md'), `# Repo\nlocal_debug=${privateIp}\n`, 'utf8');
    git('add', 'clean.txt');
    assert.deepEqual(
      evaluateHookPayload(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "add clean file"' } },
        },
        { stateDir }
      ),
      { decision: 'allow' },
      'partial commit only scans --cached, not unrelated unstaged debug files'
    );

    // `git commit -am` picks up unstaged README.md with private IP -> DENY!
    const amDeny = evaluateHookPayload(
      {
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -am "oops leak"' } },
      },
      { stateDir }
    );
    assert.equal(amDeny.decision, 'deny');
    assert.match(amDeny.reason, /private_ipv4/);

    // Compound `git add -A && git commit` catches untracked file with ENV.md SANITIZE_LITERALS -> DENY!
    git('checkout', '--', 'README.md');
    fs.writeFileSync(path.join(repo, 'leaked_script.sh'), `#!/bin/sh\necho ${customSecret}\n`, 'utf8');
    const compoundDeny = evaluateHookPayload(
      {
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: 'git add -A && git commit -m "ship script"' } },
      },
      { stateDir }
    );
    assert.equal(compoundDeny.decision, 'deny');
    assert.match(compoundDeny.reason, /env_sanitize_literal/);

    // `--no-verify` and `-n` are denied on git commit & git push
    for (const bypassCmd of ['git commit --no-verify -m "x"', 'git commit -nm "x"', 'git push --no-verify origin main']) {
      assert.equal(
        evaluateHookPayload(
          {
            hookEventName: 'PreToolUse',
            cwd: repo,
            toolCall: { name: 'run_command', args: { CommandLine: bypassCmd } },
          },
          { stateDir }
        ).decision,
        'deny',
        `must block ${bypassCmd}`
      );
    }

    // `sanitizeExclude` exempts legacy patch file even with `/VM/` path
    fs.rmSync(path.join(repo, 'leaked_script.sh'), { force: true });
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'legacy.patch'), `+path=${privateVmPath}\n`, 'utf8');
    git('add', 'docs/legacy.patch');
    assert.deepEqual(
      evaluateHookPayload(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "archive legacy patch"' } },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );

    // P0-1 & P0-2 regression: new branch without upstream still scans on `git push -u`, catching 192.158.*, /data1/, and 5-char SANITIZE_LITERALS
    git('commit', '-m', 'archive legacy patch');
    git('checkout', '-b', 'feat/new-untracked-push');
    fs.writeFileSync(
      path.join(repo, 'pushed_leak.txt'),
      `subnet=${'192.' + '158.1.9'} data=${'/data1/' + 'alice/ckpt'} tok=usr55\n`,
      'utf8'
    );
    git('add', 'pushed_leak.txt');
    git('commit', '-m', 'manual commit bypassing pre-commit');
    const pushDeny = evaluateHookPayload(
      {
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: 'git push -u origin feat/new-untracked-push' } },
      },
      { stateDir }
    );
    assert.equal(pushDeny.decision, 'deny');
    assert.match(pushDeny.reason, /private_ipv4|private_cluster_path|env_sanitize_literal/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('T0 Irreversible Guards: DeleteConversation, high-value rm -rf, cluster kills vs zero-friction normal SSH/reads', () => {
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-lfg-t0-')));
  const agRoot = path.dirname(stateDir);
  const cid = 'conv-self-9999';
  const ownScratch = path.join(agRoot, 'brain', cid, 'scratch', 'tmp');

  try {
    // 1. DeleteConversation RPC -> force_ask; UpdateConversation(archived) & rg DeleteConversation -> allow
    const delAsk = evaluateHookPayload(
      {
        hookEventName: 'PreToolUse',
        conversationId: cid,
        cwd: stateDir,
        toolCall: {
          name: 'run_command',
          args: {
            CommandLine: `curl -s -X POST http://127.0.0.1:4242/product.v1.ConversationService/DeleteConversation -d '{"cascadeId":"11111111-1111-1111-1111-111111111111"}'`,
          },
        },
      },
      { stateDir, agRoot }
    );
    assert.equal(delAsk.decision, 'force_ask');
    assert.match(delAsk.reason, /DeleteConversation/);
    assert.match(delAsk.reason, /archived: true/);

    for (const safeCmd of [
      'rg DeleteConversation docs/',
      `curl -s -X POST http://127.0.0.1:4242/product.v1.ConversationService/UpdateConversation -d '{"annotations":{"archived":true}}'`,
      'rm -rf /tmp/smoke_test_dir',
      `rm -rf "${ownScratch}"`,
      `ssh ascend64-0 'rm -rf "/tmp/quoted_smoke"'`,
      `ssh ascend64-0 'bash -s' <<'EOF'\ncat > ${'/mnt/' + 'shared/VisionProj/cfg.yaml'} <<'Y'\nbs: 2\nY\nrm -rf /tmp/smoke\nEOF`,
    ]) {
      assert.deepEqual(
        evaluateHookPayload(
          {
            hookEventName: 'PreToolUse',
            conversationId: cid,
            cwd: stateDir,
            toolCall: { name: 'run_command', args: { CommandLine: safeCmd } },
          },
          { stateDir, agRoot }
        ),
        { decision: 'allow' },
        `safe command must allow: ${safeCmd}`
      );
    }

    // 2. Destructive cluster kills & high-value rm -rf -> force_ask (including kubectl -n, ssh heredoc, ~/Research/*)
    for (const dangerCmd of [
      'scancel 49201',
      'kubectl delete pod sg-train-01',
      'kubectl -n crater delete pod sg-train-01',
      'ssh ascend64-0 "pkill -9 -f sft.py"',
      `ssh ascend64-0 'bash -s' <<'EOF'\necho stop\npkill -9 -f train.py\nEOF`,
      `rm -rf ${'/VM/' + 'testuser/sscl_tpami/checkpoints'}`,
      'rm -rf ~/Research/notes/experiments',
      `rm -rf "${path.join(agRoot, 'brain', 'other-conv-1234')}"`,
    ]) {
      assert.equal(
        evaluateHookPayload(
          {
            hookEventName: 'PreToolUse',
            conversationId: cid,
            cwd: stateDir,
            toolCall: { name: 'run_command', args: { CommandLine: dangerCmd } },
          },
          { stateDir, agRoot }
        ).decision,
        'force_ask',
        `dangerous irreversible command must force_ask: ${dangerCmd}`
      );
    }

    // P1-3 regression: repo-local hook wrapper skips T0 guards to avoid double-prompting alongside global plugin
    assert.deepEqual(
      evaluateHookPayload(
        {
          hookEventName: 'PreToolUse',
          conversationId: cid,
          cwd: stateDir,
          toolCall: { name: 'run_command', args: { CommandLine: 'scancel 49201' } },
        },
        { stateDir, agRoot, isLocalRepoHook: true }
      ),
      { decision: 'allow' }
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Fleet non-blocking migration, research-cluster opus-gate suppression & tail-preserving Handoff with schedule notice', async () => {
  const { dir: repo } = createTempRepo('maga-lfg-fleet-');
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-lfg-fleet-state-')));
  const brainDir = path.join(stateDir, 'brain');
  const cid = 'conv-handoff-tail-01';

  try {
    // 1. Persisted `schema: 1` `fleet` with `opusGateMode: 'auto'` migrates once to v3 (`schema: 3`, `schemaVersion: 3`) `'semi'`,
    // while an explicit `schema: 2`+ user override back to `'auto'` under `fleet` is respected and persisted.
    const migrated = sanitizeStudioPrefs({
      schema: 1,
      autonomyProfile: 'fleet',
      opusGateMode: 'auto',
      autoCompactMode: 'auto',
      autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: true },
      autoCompactHighWaterPct: 80,
    });
    assert.equal(AUTONOMY_PROFILE_PRESETS.fleet.opusGateMode, 'semi');
    assert.equal(migrated.schema, 3);
    assert.equal(migrated.schemaVersion, 3);
    assert.equal(migrated.autonomyProfile, 'fleet');
    assert.equal(migrated.opusGateMode, 'semi');
    assert.equal(resolveAutonomyProfileState(migrated).isCustom, false);

    const explicitAuto = sanitizeStudioPrefs({
      schema: 2,
      autonomyProfile: 'fleet',
      opusGateMode: 'auto',
      autoCompactMode: 'auto',
      autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: true },
      autoCompactHighWaterPct: 80,
    });
    assert.equal(explicitAuto.schema, 3);
    assert.equal(explicitAuto.schemaVersion, 3);
    assert.equal(explicitAuto.opusGateMode, 'auto');
    assert.equal(resolveAutonomyProfileState(explicitAuto).isCustom, true);

    // 2. `research-cluster` repo suppresses routine opus-gate `Stop` / `PreToolUse` even when prefs has `opusGateMode: 'auto'`
    await setGitWorkflowPolicy(
      { dirPath: repo, mode: 'observe' },
      { stateDir, allowUnregistered: true, authorizedDirs: [repo] }
    );
    const prefsFile = path.join(stateDir, 'studio-prefs.json');
    fs.writeFileSync(prefsFile, JSON.stringify({ opusGateMode: 'auto', opusGateModel: 'opus' }), 'utf8');
    const stopRes = evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: 'conv-res-01', cwd: repo, terminationReason: 'NO_TOOL_CALL' },
      {
        stateDir,
        studioPrefsFile: prefsFile,
        proposalsDir: path.join(stateDir, 'opus-gate-proposals'),
        pluginDataDir: path.join(stateDir, 'opus-gate-data'),
        gitSummary: { changedFiles: 5, changedLines: 240, gitHighRisk: ['studio/core/kernel.mjs'], diffHash: 'h1' },
      }
    );
    assert.deepEqual(stopRes, {});

    // 3. Tail-preserving Handoff preserves Next Steps even when Task Overview is 4000+ chars & includes active parent schedules
    const logsDir = path.join(brainDir, cid, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const hugeBg = `## Task Overview\n${'Background detail line.\n'.repeat(180)}\n\n## Next Steps\n1. CRITICAL_TAIL_NEXT_STEP_KEEP_ME\n`;
    fs.writeFileSync(
      path.join(logsDir, 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'CHECKPOINT', content: hugeBg })}\n`,
      'utf8'
    );
    const handoff = await createMilestoneHandoff(
      { cascadeId: cid, repoRoot: repo, userInitiated: true, promptOnly: true },
      {
        stateDir,
        brainDir,
        activeParentSchedulesOverride: [
          { taskId: `${cid}/task-1219`, stepIdx: 1219, summary: 'cron `35 * * * *`', preview: 'Check Track B pod' },
        ],
      }
    );
    assert.equal(handoff.ok, true);
    assert.match(handoff.handoffPrompt, /CRITICAL_TAIL_NEXT_STEP_KEEP_ME/, 'tail-preserving digest keeps Next Steps intact');
    assert.match(handoff.handoffPrompt, /Active Parent Schedules/, 'surfaces active parent cron for handover');
    assert.match(handoff.handoffPrompt, /task-1219/);
    assert.match(handoff.handoffPrompt, /continue directly with the unfinished next step/i);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Relaxed T0 guards & heredoc-aware parsing: real levi/sscl script creation replays allow while Opus P0/P1 boundaries hold', () => {
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-lfg-relaxed-')));
  const agRoot = path.dirname(stateDir);
  const cid = 'conv-relaxed-t0-01';
  const researchCwd = path.join(os.homedir(), 'Research', 'code', 'proj-a', 'upstream', 'VisionProj');
  const sharedMount = '/mnt/' + 'shared';
  const sfsProj = '/mnt/' + 'sfs/team_a/VisionProj_run';
  const sharedProj = `${sharedMount}/VisionProj`;
  const vmProj = '/VM/' + 'testuser/proj_b';
  const localWtCache = path.join(os.homedir(), 'Research', 'code', 'proj-a', 'upstream', 'VisionProj-wt', 'eval-chat', 'pkg', '**', '__pycache__');

  const evalCmd = (CommandLine, cwd = researchCwd) =>
    evaluateHookPayload(
      {
        hookEventName: 'PreToolUse',
        conversationId: cid,
        cwd,
        toolCall: { name: 'run_command', args: { CommandLine } },
      },
      { stateDir, agRoot }
    );

  try {
    // 1. Real research false-positive replays MUST all allow:
    const safeCorpus = [
      // SSH heredoc writing remote .sh script containing rm -rf "$BASE_CACHE"
      `ssh -o BatchMode=yes -o ConnectTimeout=10 host-a bash -s <<'REMOTE'\nset -euo pipefail\ncd ${sharedProj}\ncat <<'EOF' > scripts/eval/run_dp_task.sh\n#!/bin/bash\nBASE_CACHE="/tmp/lmms_eval_hf_datasets_dp_\${MASTER_PORT}"\nif [ ! -f "$BASE_CACHE/.ready" ]; then\n  rm -rf "$BASE_CACHE"\nfi\nEOF\nchmod +x scripts/eval/run_dp_task.sh\nREMOTE`,
      // SSH heredoc writing script containing rm -rf "$out_path" + local __pycache__ 2>/dev/null
      `ssh -o BatchMode=yes host-b 'bash -s' <<'EOF'\nset -euo pipefail\ncat > scripts/eval/run_eval.sh <<'EOS'\n#!/bin/bash\nrm -rf "$out_path"\nmkdir -p "$out_path"\nEOS\nEOF`,
      `rm -rf ${localWtCache} 2>/dev/null`,
      // Nested docker exec inside ssh <<'REMOTE' with BASE_CACHE=/tmp/...
      `ssh -o BatchMode=yes host-a bash -s <<'REMOTE'\ndocker exec -i npu-box bash -s <<'DOCKER'\nBASE_CACHE="/tmp/lmms_eval_hf_datasets_dp_base"\nrm -rf "$BASE_CACHE"\nDOCKER\nREMOTE`,
      // rsync + remote ssh clearing __pycache__ & stray subdir
      `rsync -avz -e "ssh -o BatchMode=yes" ./main.py "host-c:${vmProj}/code/downstream/pkg/" && ssh -o BatchMode=yes host-c 'ROOT=${vmProj}\nrm -rf "$ROOT/code/downstream/pkg/src/__pycache__"\nrm -rf "$ROOT/code/downstream/pkg/Users"'`,
      // Remote .tmp_* smoke dirs (literal and via var)
      `ssh -o BatchMode=yes host-a 'bash -s' << 'EOF'\nrm -rf ${sharedProj}/.tmp_w0_smoke_s0a\nSMK=${sharedProj}/.tmp_w0_smoke_chain\nrm -rf "$SMK"\nEOF`,
      // mktemp variable cleanup inside Research cwd
      `TMPV="$(mktemp -d)"\nls -la "\${TMPV}"\nrm -rf "\${TMPV}"`,
      // Subdirs inside Research repo & archive, plus component false-positives and single work_dirs run
      `rm -rf configs/runs`,
      `rm -rf ~/Research/archive/proj-a/runs`,
      `rm -rf src/checkpoint_utils/`,
      `rm -rf work_dirs/smoke_run_01`,
      // Remote literal numeric PID kills & parent-PID pkill + upstream git reset --hard
      `ssh host-b 'kill -9 3214001 && pkill -9 -P 3214001'`,
      `ssh host-a 'cd ${sharedProj} && git fetch && git reset --hard origin/main'`,
      // Remote pure file-write `ssh host "cat > ..." <<'EOF'`
      `ssh host-a "cat > ${sharedProj}/run_smoke.sh" <<'EOF'\n#!/bin/bash\nrm -rf /\nEOF`,
      // Real Dec 5 & Dec 6 incident replays: `_tmp_*` verify dirs, sub-shard dataset cleanup, `/dev/shm/*`, disposable `rsync --delete`
      `ssh -o ServerAliveInterval=30 -o ConnectTimeout=15 ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; pkill -f "[_ ]tmp_verify_anyres_8bvit" || true; sleep 1; docker exec -w ${sharedMount}/_tmp_verify_anyres_8bvit box-a .venv/bin/python -u scripts/train/smoke.py --cpu && rm -rf ${sharedMount}/_tmp_verify_anyres_8bvit && echo "CLEANED_OK"'`,
      `ssh -o ConnectTimeout=15 ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; rm -rf ${sharedMount}/_tmp_verify_anyres_8bvit && mv /tmp/verify_anyres_8bvit ${sharedMount}/_tmp_verify_anyres_8bvit'`,
      `ssh -o ConnectTimeout=25 host-b 'REPO=${sfsProj}; rm -rf "$REPO/datasets/prepared/s0_5/w1_scale_1m_64f/train" "$REPO/datasets/prepared/s0_5/w1_scale_1m_64f_raw/train"'`,
      `ssh host-a 'rm -rf ${sharedMount}/_tmp_verify/datasets/train'`,
      `ssh host-a 'rm -rf /dev/shm/nccl_tmp_01'`,
      `ssh host-a 'rsync -a --delete ./a/ ${sharedMount}/_tmp_sync/'`,
    ];
    for (const cmd of safeCorpus) {
      assert.deepEqual(evalCmd(cmd), { decision: 'allow' }, `expected allow for:\n${cmd}`);
    }

    // 2. Opus P0 & P1 security boundaries MUST still trigger force_ask:
    const dangerCorpus = [
      // Unquoted file-write heredoc containing dangerous $(...) command substitution
      `cat <<EOF > x.sh\necho $(rm -rf /)\nEOF`,
      // Piped cat heredocs MUST NOT be stripped
      `cat <<'EOF' | bash\nrm -rf ~\nEOF`,
      `cat <<'EOF' | ssh host-a bash -s\npkill -9 -f train.py\nEOF`,
      // Unterminated heredoc fails closed
      `cat <<'EOF' > x.sh\nrm -rf /`,
      // Local catastrophic targets: .git, ~/.gemini, repo root, Research/*, unset-var/*
      `rm -rf .git`,
      `rm -rf ~/.gemini`,
      `rm -rf ~/Research/code/proj-a`,
      `rm -rf *`,
      `rm -rf "$UNSET_VAR"/*`,
      // Remote catastrophic rm & non-upstream git reset & broad/PGID/dynamic kills
      `ssh host-a 'rm -rf /home/alice'`,
      `ssh host-a 'rm -rf ${sharedProj}'`,
      `ssh host-a 'rm -rf ${vmProj}/checkpoints'`,
      `ssh host-a 'rm -rf work_dirs'`,
      `ssh host-a 'kill -9 -1'`,
      `ssh host-a 'kill -TERM -12345'`,
      `ssh host-a 'kill $(pgrep python)'`,
      `ssh host-a 'pgrep python | xargs kill -9'`,
      `ssh host-a 'fuser -k /dev/davinci0'`,
      `ssh host-a 'git reset --hard HEAD~2'`,
      `ssh host-a 'git clean -fd'`,
      `ssh host-a 'rsync -a --delete ./a/ ./b/'`,
      // Anti-bypass security boundaries: path traversal out of `_tmp_*` & container-root wipes
      `ssh host-a 'rm -rf ${sharedMount}/_tmp_verify/../VisionProj'`,
      `ssh host-a 'rm -rf ${sharedProj}/datasets'`,
      `ssh host-a 'rm -rf ${sharedProj}/datasets/*'`,
      `ssh host-a 'rm -rf ${sharedProj}/checkpoints'`,
      `ssh host-a 'rm -rf ${sharedProj}/weights'`,
    ];
    for (const cmd of dangerCorpus) {
      const res = evalCmd(cmd, path.join(os.homedir(), 'Research'));
      assert.equal(res.decision, 'force_ask', `expected force_ask for:\n${cmd}`);
    }

    // Also verify git-guard header tamper is preserved when file-write heredoc targets `.agents/locks.json`
    const { dir: lockRepo } = createTempRepo('maga-lfg-lockhdr-');
    try {
      fs.mkdirSync(path.join(lockRepo, '.agents'), { recursive: true });
      fs.writeFileSync(path.join(lockRepo, '.agents', 'locks.json'), JSON.stringify({ schema: 1 }), 'utf8');
      const tamperRes = evalCmd(`cat <<'EOF' > .agents/locks.json\n{}\nEOF`, lockRepo);
      assert.equal(tamperRes.decision, 'deny');
      assert.match(tamperRes.reason, /Lock Guard/);
    } finally {
      fs.rmSync(lockRepo, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Profile drift resolution & nearest-ancestor inheritance across git-guard, anchor-guard, opus-gate & service', async () => {
  const { dir: parentObs, git: gitObs } = createTempRepo('maga-lfg-parent-obs-');
  const { dir: parentWt } = createTempRepo('maga-lfg-parent-wt-');
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-lfg-inherit-')));

  try {
    // Nested independent Git repo inside parentObs (`levi-ascend/upstream/VisionEncoder` pattern)
    const childObs = path.join(parentObs, 'upstream', 'VisionEncoder');
    fs.mkdirSync(childObs, { recursive: true });
    const execGit = (cwd, ...args) =>
      execFileSync('git', ['-C', cwd, ...args], {
        encoding: 'utf8',
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    execGit(childObs, 'init', '-b', 'main');
    execGit(childObs, 'config', 'user.email', 't@example.com');
    execGit(childObs, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(childObs, 'train.py'), 'print(1)\n', 'utf8');
    execGit(childObs, 'add', 'train.py');
    execGit(childObs, 'commit', '-m', 'init');

    // Nested repo inside parentWt (`worktree-only` parent)
    const childWt = path.join(parentWt, 'vendor', 'sub');
    fs.mkdirSync(childWt, { recursive: true });
    execGit(childWt, 'init', '-b', 'main');
    execGit(childWt, 'config', 'user.email', 't@example.com');
    execGit(childWt, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(childWt, 'lib.mjs'), 'export const x = 1;\n', 'utf8');
    execGit(childWt, 'add', 'lib.mjs');
    execGit(childWt, 'commit', '-m', 'init');

    // Configure a Git mode and its gates directly.
    await setGitWorkflowPolicy(
      { dirPath: parentObs, mode: 'worktree-only', defaultMode: 'observe' },
      { stateDir, allowUnregistered: true, authorizedDirs: [parentObs, parentWt] }
    );
    await setGitWorkflowPolicy(
      { dirPath: parentObs, mode: 'observe', gates: { review: 'off', shellLocks: 'launcher' } },
      { stateDir, allowUnregistered: true, authorizedDirs: [parentObs, parentWt] }
    );
    await setGitWorkflowPolicy(
      { dirPath: parentWt, mode: 'worktree-only' },
      { stateDir, allowUnregistered: true, authorizedDirs: [parentObs, parentWt] }
    );

    const policyFile = path.join(stateDir, 'git-workflow-policy.json');
    const saved = loadGitWorkflowPolicy({ policyFile });
    const obsKey = Object.keys(saved.projects).find((k) => saved.projects[k].displayRoot === parentObs);
    assert.ok(obsKey);
    assert.equal(saved.projects[obsKey].mode, 'observe');
    assert.deepEqual(saved.projects[obsKey].gates, { review: 'off', shellLocks: 'launcher', remoteKill: 'guarded' });

    // 2. Deliberately corrupt policy entry with drifted profile (`mode: 'observe', profile: 'live-daemon'`)
    const corrupted = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
    corrupted.projects[obsKey].profile = 'live-daemon';
    fs.writeFileSync(policyFile, JSON.stringify(corrupted, null, 2), 'utf8');

    assert.equal(resolveProjectMode({ mode: 'observe', profile: 'live-daemon' }), 'observe');
    assert.equal(resolveProjectMode({ mode: 'protect-main', profile: 'live-daemon' }), 'protect-main');

    // 3. Nested repo inherits nearest registered ancestor symmetrically in repo-profile, git-guard, anchor-guard, and opus-gate
    const obsPolicy = resolveRepoPolicyForDir(childObs, { stateDir });
    assert.equal(obsPolicy.mode, 'observe');
    assert.equal(obsPolicy.gates.review, 'off');
    assert.equal(obsPolicy.source, 'ancestor');

    const wtPolicy = resolveRepoPolicyForDir(childWt, { stateDir });
    assert.equal(wtPolicy.mode, 'worktree-only');
    assert.equal(wtPolicy.gates.shellLocks, 'hook');
    assert.equal(wtPolicy.source, 'ancestor');

    // git-guard allows direct edit in childObs (inheriting observe) and denies in childWt (inheriting worktree-only)
    assert.deepEqual(
      evaluateHookPayload(
        {
          hookEventName: 'PreToolUse',
          cwd: childObs,
          toolCall: { name: 'edit_file', args: { Path: path.join(childObs, 'train.py') } },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );
    assert.equal(
      evaluateHookPayload(
        {
          hookEventName: 'PreToolUse',
          cwd: childWt,
          toolCall: { name: 'edit_file', args: { Path: path.join(childWt, 'lib.mjs') } },
        },
        { stateDir }
      ).decision,
      'deny'
    );

    // anchor-guard respects drifted observe->research-cluster and ancestor inheritance
    fs.mkdirSync(path.join(childObs, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(childObs, '.agents', 'locks.json'),
      JSON.stringify({
        schema_version: 2,
        tombstone_rules: [{ id: 'TS-X', scope: 'global', pattern: 'MAX_EPOCHS=(?!3)\\d+', message: 'locked' }],
      }),
      'utf8'
    );
    assert.deepEqual(
      evaluateLocksPreToolUse(
        {
          hookEventName: 'PreToolUse',
          cwd: childObs,
          toolCall: { name: 'run_command', args: { CommandLine: 'MAX_EPOCHS=10 python train.py' } },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );

    // opus-gate respects drifted observe->research-cluster and ancestor inheritance
    const prefsFile = path.join(stateDir, 'studio-prefs.json');
    fs.writeFileSync(prefsFile, JSON.stringify({ opusGateMode: 'auto', opusGateModel: 'opus' }), 'utf8');
    assert.deepEqual(
      evaluateHookEvent(
        { hookEventName: 'Stop', conversationId: 'conv-nested-obs', cwd: childObs, terminationReason: 'NO_TOOL_CALL' },
        {
          stateDir,
          studioPrefsFile: prefsFile,
          proposalsDir: path.join(stateDir, 'opus-gate-proposals'),
          pluginDataDir: path.join(stateDir, 'opus-gate-data'),
          gitSummary: { changedFiles: 2, changedLines: 80, gitHighRisk: [], diffHash: 'h2' },
        }
      ),
      {}
    );

    void gitObs;
  } finally {
    fs.rmSync(parentObs, { recursive: true, force: true });
    fs.rmSync(parentWt, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Remote kill precision (Layer 1 ERE disambiguation + Layer 2 gates.remoteKill dedicated host & ancestor inheritance)', async () => {
  const { dir: parentRepo, git } = createTempRepo('maga-lfg-remotekill-');
  const nestedRepo = path.join(parentRepo, 'upstream', 'VisionProj');
  const wtDir = `${parentRepo}-wt`;
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-lfg-rk-state-')));
  const agRoot = path.dirname(stateDir);
  const cid = 'conv-remote-kill-01';
  const sharedMount = '/mnt/' + 'shared';
  const sfsProj = '/mnt/' + 'sfs/team_a/VisionProj_run';
  const sharedProj = `${sharedMount}/VisionProj`;

  const evalCmd = (CommandLine, cwd = parentRepo) =>
    evaluateHookPayload(
      {
        hookEventName: 'PreToolUse',
        conversationId: cid,
        cwd,
        toolCall: { name: 'run_command', args: { CommandLine } },
      },
      { stateDir, agRoot }
    );

  try {
    fs.mkdirSync(nestedRepo, { recursive: true });
    execFileSync('git', ['-C', nestedRepo, 'init', '-b', 'main'], { stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['-C', nestedRepo, 'config', 'user.email', 'test@example.com'], { stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['-C', nestedRepo, 'config', 'user.name', 'Test User'], { stdio: ['ignore', 'pipe', 'pipe'] });
    fs.writeFileSync(path.join(nestedRepo, 'run.py'), 'print(1)\n', 'utf8');
    execFileSync('git', ['-C', nestedRepo, 'add', 'run.py'], { stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['-C', nestedRepo, 'commit', '-m', 'init'], { stdio: ['ignore', 'pipe', 'pipe'] });
    git('worktree', 'add', '-b', 'feat/rk-test', wtDir);

    // Layer 1 (default 'guarded' mode): scoped experiment patterns & kill -0 MUST allow
    const guardedSafeCorpus = [
      `ssh ascend64-0 'pkill -TERM -f "torchrun.*native_caption_alignment"'`,
      `ssh ascend64-0 'pkill -KILL -f "[t]orchrun.*native_caption"'`,
      `ssh ascend64-0 'pkill -TERM -f "[s]0\\.sh.*native_caption_alignment"'`,
      `ssh ascend64-0 'pkill -TERM -f "[b]aseline_tmerge_midtrain_gbs64_s2_img25_vid20"'`,
      `ssh ascend64-0 'pkill -9 -f "[l]evi/training/run\\.py"'`,
      `ssh ascend64-0 'pkill -TERM -f "[r]un_w1_[23]_s0_32npu\\.sh|[l]aunch_64npu_910b_v2\\.sh|[s]cripts/train/run\\.sh"'`,
      `ssh host-a 'pkill -f "docker pull quay.io/ascend/vllm-ascend:v0.19.1rc1"'`,
      `ssh host-a 'kill -0 "$PID"'`,
      `ssh host-a 'kill -s 0 "$PID"'`,
      `ssh host-a 'kill --signal=0 "$PID"'`,
      `ssh host-a 'kill -SIGNULL "$PID"'`,
    ];
    for (const cmd of guardedSafeCorpus) {
      assert.deepEqual(evalCmd(cmd), { decision: 'allow' }, `Layer 1 guarded mode must allow: ${cmd}`);
    }

    // Layer 1 (default 'guarded' mode): broad framework kills, catastrophic patterns & PGID kills MUST still force_ask
    const guardedBlockedCorpus = [
      `ssh host-a 'pkill -9 -f python'`,
      `ssh host-a 'pkill -9 -f sft.py'`,
      `ssh host-a 'pkill -9 -f train.py'`,
      `ssh host-a 'pkill -f "[s]wift/cli/sft.py"'`,
      `ssh host-a 'pkill -f "[t]orch.distributed.run"'`,
      `ssh host-a 'pkill -f "my_exp|python"'`,
      `ssh host-a 'pkill -f ".*"'`,
      `ssh host-a 'pkill -f "[a-z]+"'`,
      `ssh host-a 'pkill -f "sshd"'`,
      `ssh host-a 'pkill -u root python'`,
      `ssh host-a 'kill -9 -1'`,
      `ssh host-a 'kill -TERM -12345'`,
      `ssh host-a 'kill -TERM "$PID"'`,
    ];
    for (const cmd of guardedBlockedCorpus) {
      assert.equal(evalCmd(cmd).decision, 'force_ask', `Layer 1 guarded mode must force_ask: ${cmd}`);
    }

    // Layer 2: enable `gates: { remoteKill: 'dedicated' }` on parentRepo (inherits to nestedRepo & wtDir)
    await setGitWorkflowPolicy(
      {
        dirPath: parentRepo,
        mode: 'observe',
        gates: { review: 'off', shellLocks: 'launcher', remoteKill: 'dedicated' },
      },
      { stateDir, allowUnregistered: true, authorizedDirs: [parentRepo] }
    );

    const dedicatedAllowedCorpus = [
      `ssh host-a 'pkill -f "[s]wift/cli/sft.py"'`,
      `ssh host-a 'pkill -9 -f "[l]evi/training/run\\.py|[t]orch\\.distributed\\.run"'`,
      `ssh host-a 'pkill -9 -f python'`,
      `ssh host-a 'kill -TERM "$PID"'`,
      `ssh host-a 'kill -TERM -12345'`,
      `ssh host-a 'pgrep -f swift | xargs kill -9'`,
      `ssh host-a 'fuser -k /dev/davinci0'`,
      `ssh host-a 'fuser -k 29500/tcp'`,
      `ssh host-a 'fuser -k -n tcp 29500'`,
      `ssh host-a 'rm -rf exps/S0/smoke/model.pt'`,
      `ssh host-a 'rsync -a --delete ./scripts/ ${sharedProj}/scripts/'`,
      `ssh host-a 'git reset --hard HEAD~2'`,
      `ssh host-a 'git clean -fd'`,
      `ssh -o ServerAliveInterval=30 -o ConnectTimeout=15 ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; pkill -f "[_ ]tmp_verify_anyres_8bvit" || true; sleep 1; docker exec -w ${sharedMount}/_tmp_verify_anyres_8bvit box-a .venv/bin/python -u scripts/train/smoke.py --cpu && rm -rf ${sharedMount}/_tmp_verify_anyres_8bvit && echo "CLEANED_OK"'`,
      `ssh -o ConnectTimeout=15 ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; rm -rf ${sharedMount}/_tmp_verify_anyres_8bvit && mv /tmp/verify_anyres_8bvit ${sharedMount}/_tmp_verify_anyres_8bvit'`,
      `ssh -o ConnectTimeout=25 host-b 'REPO=${sfsProj}; rm -rf "$REPO/datasets/prepared/s0_5/w1_scale_1m_64f/train" "$REPO/datasets/prepared/s0_5/w1_scale_1m_64f_raw/train"'`,
      `ssh host-a 'rm -rf ${sharedMount}/_tmp_verify/datasets/train'`,
      `ssh host-a 'rm -rf /dev/shm/nccl_tmp_01'`,
      `ssh host-a 'rsync -a --delete ./a/ ${sharedMount}/_tmp_sync/'`,
    ];
    for (const cwd of [parentRepo, nestedRepo, wtDir]) {
      for (const cmd of dedicatedAllowedCorpus) {
        assert.deepEqual(evalCmd(cmd, cwd), { decision: 'allow' }, `Dedicated mode (${cwd}) must allow: ${cmd}`);
      }
    }

    // Layer 2 security floor: destructive deletes, scheduler kills, system daemons & broadcast/system/dynamic-PGID kills STILL force_ask
    const dedicatedHardFloorCorpus = [
      `ssh host-a 'rm -rf ${sharedProj}'`,
      `ssh host-a 'rm -rf ${sharedMount}/_tmp_verify/../VisionProj'`,
      `ssh host-a 'rm -rf ${sharedProj}/datasets'`,
      `ssh host-a 'rm -rf ${sharedProj}/checkpoints/*'`,
      `ssh host-a 'rm -rf ${sharedProj}/weights'`,
      `scancel 49201`,
      `kubectl delete pod x`,
      `ssh host-a 'pkill -u ma-user swift'`,
      `ssh host-a 'pkill -f ".*"'`,
      `ssh host-a 'pkill -f "sshd"'`,
      `ssh host-a 'pkill -f "bash"'`,
      `ssh host-a 'kill -9 -1'`,
      `ssh host-a 'kill -9 0'`,
      `ssh host-a 'kill -TERM -$PGID'`,
      `ssh host-a 'kill -9 1'`,
      `ssh host-a 'fuser -k /'`,
      `ssh host-a 'rsync -a --delete ./a/ ${sharedProj}'`,
      `ssh host-a 'rsync -a --delete ./a/ ~/'`,
    ];
    for (const cmd of dedicatedHardFloorCorpus) {
      assert.equal(evalCmd(cmd, nestedRepo).decision, 'force_ask', `Dedicated mode hard floor must force_ask: ${cmd}`);
    }
  } finally {
    fs.rmSync(wtDir, { recursive: true, force: true });
    fs.rmSync(parentRepo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
