import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { dispatchRpc } from '../../core/daemon/rpc/dispatch.mjs';
import {
  dismissWorkingGuideline,
  getWorkingGuidelines,
  handleWorkingGuidelinesRpc,
  saveWorkingGuideline,
  undoWorkingGuideline,
} from '../../studio/daemon/working-guidelines-service.mjs';
import { evaluatePreInvocationCharterSync } from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';

function makeTempFixture(prefix = 'agy-guidelines-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const antigravityDir = path.join(root, 'antigravity');
  const stateDir = path.join(antigravityDir, 'anti-claude');
  const brainDir = path.join(antigravityDir, 'brain');
  const conversationsDir = path.join(antigravityDir, 'conversations');
  const convWtDir = path.join(stateDir, 'conv-worktrees');
  const pluginDataDir = path.join(stateDir, 'anchors-data');
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'demo-repo');
  for (const d of [stateDir, brainDir, conversationsDir, convWtDir, pluginDataDir, homeDir, repoDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return {
    root,
    antigravityDir,
    stateDir,
    brainDir,
    conversationsDir,
    convWtDir,
    pluginDataDir,
    homeDir,
    repoDir,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function initGitRepo(repoDir) {
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'tester@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test User'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'chore: init'], { stdio: 'ignore' });
}

function writeTranscript(brainDir, cid, rows) {
  const logDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const lines = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  fs.writeFileSync(path.join(logDir, 'transcript_full.jsonl'), lines, 'utf8');
}

function bindConvToRepo(convWtDir, cid, repoRoot, updatedAt = Date.now()) {
  fs.mkdirSync(convWtDir, { recursive: true });
  fs.writeFileSync(
    path.join(convWtDir, `${cid}.json`),
    JSON.stringify({ cid, repoRoot, worktreePath: repoRoot, updatedAt }, null, 2),
    'utf8'
  );
}

test('getWorkingGuidelines: project & global scopes aggregate repo rules, personal prefs, gitProtection, deterministicLocks, sources, and ruleHealth', async () => {
  const fx = makeTempFixture('wg-agg-');
  try {
    initGitRepo(fx.repoDir);

    // 1. Write AGENTS.md with HTML comments, headings, code fences, nested sub-bullets, and 6 top-level rules
    fs.writeFileSync(
      path.join(fx.repoDir, 'AGENTS.md'),
      [
        '<!-- hidden html comment',
        '- should never appear -->',
        '# Project Rules',
        '```bash',
        '- fenced bullet must be ignored',
        '```',
        '- **Always run** `npm test` before merge',
        '  - nested detail skipped',
        '- Keep daemon services pure and acyclic',
        '- Never commit build outputs',
        '- Use atomic JSON writes for state',
        '- Preserve macOS and Windows path parity',
        '- Sixth bullet must be capped at 5',
      ].join('\n'),
      'utf8'
    );

    // 2. Write .agents/locks.json
    fs.mkdirSync(path.join(fx.repoDir, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(fx.repoDir, '.agents', 'locks.json'),
      JSON.stringify(
        {
          lockedFiles: [{ path: 'config/frozen.json', quote: 'Production schema locked' }],
          paramLocks: [{ key: 'BATCH_SIZE', expected: '32', scope: 'train', quote: 'Verified optimal batch size' }],
          bannedPatterns: [{ id: 'no-force', pattern: 'git push --force', quote: 'Never force push' }],
        },
        null,
        2
      ),
      'utf8'
    );

    // 3. Configure git-workflow-policy.json for worktree-only on this repo
    const commonDirKey = path.join(fx.repoDir, '.git').replace(/\\/g, '/').toLowerCase();
    fs.writeFileSync(
      path.join(fx.stateDir, 'git-workflow-policy.json'),
      JSON.stringify(
        {
          schema: 1,
          defaultMode: 'observe',
          projects: {
            [commonDirKey]: {
              mode: 'worktree-only',
              displayRoot: fx.repoDir,
              commonDir: path.join(fx.repoDir, '.git'),
              gates: { remoteKill: true },
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const baseOpts = {
      stateDir: fx.stateDir,
      antigravityDir: fx.antigravityDir,
      brainDir: fx.brainDir,
      conversationsDir: fx.conversationsDir,
      convWtDir: fx.convWtDir,
      homeDir: fx.homeDir,
      lang: 'en',
      now: 1_750_000_000_000,
    };

    // 4. Save one project guideline and one global guideline
    const pSave = saveWorkingGuideline(
      { text: 'Use node --test for quick checks', scope: 'project', repoRoot: fx.repoDir },
      baseOpts
    );
    assert.equal(pSave.ok, true);
    const gSave = saveWorkingGuideline(
      { text: 'Lead with concise plain-language summaries', scope: 'global' },
      { ...baseOpts, now: 1_750_000_001_000 }
    );
    assert.equal(gSave.ok, true);

    // 5. Query project scope
    const proj = await getWorkingGuidelines({ scope: 'project', repoRoot: fx.repoDir }, baseOpts);
    assert.equal(proj.ok, true);
    assert.equal(proj.scope, 'project');
    assert.equal(proj.repoRoot, fx.repoDir);

    const repoRules = proj.alwaysFollow.filter((it) => it.sourceKind === 'repo_rules');
    assert.equal(repoRules.length, 5, 'repo rules must cap at 5 top-level bullets');
    assert.equal(repoRules.some((r) => /fenced|hidden|nested|Sixth/i.test(r.text)), false);
    assert.equal(repoRules.every((r) => r.removable === false), true);

    const personal = proj.alwaysFollow.filter((it) => it.sourceKind === 'personal_pref');
    assert.equal(personal.length, 2, 'project scope includes both project and global personal prefs');
    assert.equal(personal.every((p) => p.removable === true), true);

    const gitItem = proj.alwaysFollow.find((it) => it.sourceKind === 'git_policy');
    assert.ok(gitItem, 'worktree-only repo includes git_policy bullet');
    assert.match(gitItem.text, /isolated worktree/i);

    const lockItem = proj.alwaysFollow.find((it) => it.sourceKind === 'locks');
    assert.ok(lockItem, 'active locks.json adds locks summary bullet');

    const behaviorItem = proj.alwaysFollow.find((it) => it.sourceKind === 'behavior_plugin');
    assert.ok(behaviorItem, 'fastIoRulesEnabled default includes behavior_plugin bullet');

    assert.deepEqual(proj.gitProtection, {
      repoRoot: fx.repoDir,
      effectiveMode: 'worktree-only',
      overrideMode: 'worktree-only',
      localGuardrailActive: false,
      remoteKill: true,
    });
    assert.equal(proj.deterministicLocks.present, true);
    assert.equal(proj.deterministicLocks.lockedFilesCount, 1);
    assert.equal(proj.deterministicLocks.paramLocksCount, 1);
    assert.equal(proj.deterministicLocks.bannedPatternsCount, 1);
    assert.equal(proj.deterministicLocks.items.length, 3);

    const sourceKinds = new Set(proj.sources.map((s) => s.kind));
    for (const expectedKind of ['repo_rules', 'personal_pref', 'behavior_plugin', 'git_policy', 'locks']) {
      assert.equal(sourceKinds.has(expectedKind), true, `sources must contain ${expectedKind}`);
    }
    assert.ok(Array.isArray(proj.ruleHealth));
    assert.equal(proj.lastUndoable?.id, gSave.undoId);
    assert.deepEqual(proj.prefs, {
      conversationMemoryEnabled: true,
      learnFromCorrectionsEnabled: true,
      fastIoRulesEnabled: true,
    });

    // 6. Query global scope: project-only prefs, gitProtection, deterministicLocks, ruleHealth must be omitted/null
    const glob = await getWorkingGuidelines({ scope: 'global', repoRoot: fx.repoDir }, baseOpts);
    assert.equal(glob.ok, true);
    assert.equal(glob.scope, 'global');
    assert.equal(glob.repoRoot, '');
    assert.equal(glob.gitProtection, null);
    assert.equal(glob.deterministicLocks.present, false);
    assert.deepEqual(glob.ruleHealth, []);
    const globPersonal = glob.alwaysFollow.filter((it) => it.sourceKind === 'personal_pref');
    assert.equal(globPersonal.length, 1);
    assert.equal(globPersonal[0].scope, 'global');
  } finally {
    fx.cleanup();
  }
});

test('Trigger 1 (recurring >= 2 chats vs single-chat suppression) & AGENTS.md coverage suppression', async () => {
  const fx = makeTempFixture('wg-t1-');
  try {
    const now = 1_750_000_000_000;
    const baseOpts = {
      stateDir: fx.stateDir,
      antigravityDir: fx.antigravityDir,
      brainDir: fx.brainDir,
      conversationsDir: fx.conversationsDir,
      convWtDir: fx.convWtDir,
      homeDir: fx.homeDir,
      lang: 'en',
      now,
    };

    const makeCorrectionChat = (cid, tsIso, correctionText) => {
      writeTranscript(fx.brainDir, cid, [
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, created_at: tsIso, content: 'Run the test suite' },
        {
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          step_index: 1,
          created_at: tsIso,
          tool_calls: [{ id: 'c1', name: 'run_command', args: { CommandLine: 'pnpm test' } }],
        },
        { type: 'GENERIC', source: 'MODEL', step_index: 2, tool_call_id: 'c1', content: 'Command exited with code 0.' },
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 3, created_at: tsIso, content: correctionText },
        // Repeat inside the SAME chat to verify single-chat repetition never triggers chatCount >= 2
        {
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          step_index: 4,
          created_at: tsIso,
          tool_calls: [{ id: 'c2', name: 'run_command', args: { CommandLine: 'pnpm test' } }],
        },
        { type: 'GENERIC', source: 'MODEL', step_index: 5, tool_call_id: 'c2', content: 'Command exited with code 0.' },
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 6, created_at: tsIso, content: correctionText },
      ]);
      bindConvToRepo(fx.convWtDir, cid, fx.repoDir, Date.parse(tsIso));
    };

    // Single chat only -> MUST NOT trigger
    makeCorrectionChat('conv-alpha-01', '2026-06-01T10:00:00Z', "Don't use pnpm here, use npm test instead");
    const singleRes = await getWorkingGuidelines({ scope: 'project', repoRoot: fx.repoDir }, baseOpts);
    assert.equal(singleRes.pendingSuggestion, null, 'single-chat correction must be suppressed');

    // Second independent chat with same normalized correction -> MUST trigger
    makeCorrectionChat('conv-beta-02', '2026-06-02T10:00:00Z', "Please don't use pnpm here, use npm test instead!");
    const recurringRes = await getWorkingGuidelines({ scope: 'project', repoRoot: fx.repoDir }, baseOpts);
    assert.ok(recurringRes.pendingSuggestion, 'recurring correction across >= 2 chats must surface suggestion');
    assert.equal(recurringRes.pendingSuggestion.trigger, 'recurring');
    assert.equal(recurringRes.pendingSuggestion.chatCount, 2);
    assert.equal(recurringRes.pendingSuggestion.targetKind, 'personal_pref');
    assert.equal(recurringRes.pendingSuggestion.requiresRepoApproval, false);

    // If AGENTS.md already covers the rule, suggestion must be suppressed
    fs.writeFileSync(
      path.join(fx.repoDir, 'AGENTS.md'),
      "# Repo Rules\n- Don't use pnpm here, use npm test instead\n",
      'utf8'
    );
    const coveredRes = await getWorkingGuidelines({ scope: 'project', repoRoot: fx.repoDir }, baseOpts);
    assert.equal(coveredRes.pendingSuggestion, null, 'rule already covered by AGENTS.md must be suppressed');
  } finally {
    fx.cleanup();
  }
});

test('Trigger 2 (explicit durable rule outside code fences, repo_proposal classification) & learnFromCorrectionsEnabled: false', async () => {
  const fx = makeTempFixture('wg-t2-');
  try {
    const now = 1_750_000_000_000;
    const baseOpts = {
      stateDir: fx.stateDir,
      antigravityDir: fx.antigravityDir,
      brainDir: fx.brainDir,
      conversationsDir: fx.conversationsDir,
      convWtDir: fx.convWtDir,
      homeDir: fx.homeDir,
      lang: 'zh',
      now,
    };

    // 1. Durable phrase ONLY inside fenced code block -> MUST NOT trigger
    writeTranscript(fx.brainDir, 'conv-fenced-01', [
      {
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        step_index: 0,
        created_at: '2026-06-01T12:00:00Z',
        content: '看看这段示例文档：\n```md\nFrom now on, always delete dist before build.\n以后都不要使用 yarn。\n```\n帮我格式化。',
      },
    ]);
    bindConvToRepo(fx.convWtDir, 'conv-fenced-01', fx.repoDir, now - 10_000);
    const fencedRes = await getWorkingGuidelines({ scope: 'project', repoRoot: fx.repoDir }, baseOpts);
    assert.equal(fencedRes.pendingSuggestion, null, 'durable-intent text inside code fences must not trigger');

    // 2. Explicit Chinese durable rule outside code fences -> triggers Trigger 2 (`personal_pref`)
    writeTranscript(fx.brainDir, 'conv-explicit-02', [
      {
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        step_index: 0,
        created_at: '2026-06-02T12:00:00Z',
        content: '以后提交代码前都必须先跑 schema 校验，不要跳过。',
      },
    ]);
    bindConvToRepo(fx.convWtDir, 'conv-explicit-02', fx.repoDir, now - 5_000);
    const explicitRes = await getWorkingGuidelines({ scope: 'project', repoRoot: fx.repoDir }, baseOpts);
    assert.ok(explicitRes.pendingSuggestion);
    assert.equal(explicitRes.pendingSuggestion.trigger, 'explicit_rule');
    assert.equal(explicitRes.pendingSuggestion.targetKind, 'personal_pref');
    assert.equal(explicitRes.pendingSuggestion.requiresRepoApproval, false);

    // 3. learnFromCorrectionsEnabled: false suppresses pendingSuggestion completely
    const disabledRes = await getWorkingGuidelines(
      { scope: 'project', repoRoot: fx.repoDir },
      { ...baseOpts, prefs: { learnFromCorrectionsEnabled: false } }
    );
    assert.equal(disabledRes.pendingSuggestion, null);
    assert.equal(disabledRes.prefs.learnFromCorrectionsEnabled, false);

    // 4. Dismiss personal_pref suggestion and verify repo_proposal suggestion surfaces with requiresRepoApproval: true
    const dismissRes = dismissWorkingGuideline({ sig: explicitRes.pendingSuggestion.sig }, baseOpts);
    assert.equal(dismissRes.ok, true);

    writeTranscript(fx.brainDir, 'conv-repo-prop-03', [
      {
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        step_index: 0,
        created_at: '2026-06-03T12:00:00Z',
        content: 'From now on, always update AGENTS.md with every new RPC endpoint.',
      },
    ]);
    bindConvToRepo(fx.convWtDir, 'conv-repo-prop-03', fx.repoDir, now - 1_000);
    const repoPropRes = await getWorkingGuidelines({ scope: 'project', repoRoot: fx.repoDir }, baseOpts);
    assert.ok(repoPropRes.pendingSuggestion);
    assert.equal(repoPropRes.pendingSuggestion.trigger, 'explicit_rule');
    assert.equal(repoPropRes.pendingSuggestion.targetKind, 'repo_proposal');
    assert.equal(repoPropRes.pendingSuggestion.requiresRepoApproval, true);
  } finally {
    fx.cleanup();
  }
});

test('saveWorkingGuideline, undoWorkingGuideline, dismissWorkingGuideline & hard safety boundary against locks.json / repo_proposal', async () => {
  const fx = makeTempFixture('wg-mut-');
  try {
    const agentsPath = path.join(fx.repoDir, 'AGENTS.md');
    const locksPath = path.join(fx.repoDir, '.agents', 'locks.json');
    fs.mkdirSync(path.dirname(locksPath), { recursive: true });
    fs.writeFileSync(agentsPath, '# Original AGENTS\n- Keep clean\n', 'utf8');
    fs.writeFileSync(locksPath, '{"lockedFiles":[]}\n', 'utf8');

    const now = 1_750_000_000_000;
    const baseOpts = {
      stateDir: fx.stateDir,
      antigravityDir: fx.antigravityDir,
      brainDir: fx.brainDir,
      conversationsDir: fx.conversationsDir,
      convWtDir: fx.convWtDir,
      homeDir: fx.homeDir,
      now,
    };

    // Empty text rejected
    assert.deepEqual(saveWorkingGuideline({ text: '   ' }, baseOpts), { ok: false, error: 'empty_guideline_text' });

    // Hard boundary 1: locks.json targetKind OR text referencing .agents/locks.json refused
    assert.deepEqual(
      saveWorkingGuideline({ text: 'Lock schema file', scope: 'project', repoRoot: fx.repoDir, targetKind: 'locks' }, baseOpts),
      { ok: false, error: 'locks_require_manual_edit' }
    );
    assert.deepEqual(
      saveWorkingGuideline({ text: 'Add LR=1e-4 into .agents/locks.json', scope: 'project', repoRoot: fx.repoDir }, baseOpts),
      { ok: false, error: 'locks_require_manual_edit' }
    );

    // Hard boundary 2: repo_proposal refused with previewText; AGENTS.md & locks.json stay untouched
    const propRes = saveWorkingGuideline(
      { text: 'Require invariant check in AGENTS.md', scope: 'project', repoRoot: fx.repoDir, targetKind: 'repo_proposal' },
      baseOpts
    );
    assert.deepEqual(propRes, {
      ok: false,
      error: 'repo_approval_required',
      previewText: 'Require invariant check in AGENTS.md',
    });
    assert.equal(fs.readFileSync(agentsPath, 'utf8'), '# Original AGENTS\n- Keep clean\n');
    assert.equal(fs.readFileSync(locksPath, 'utf8'), '{"lockedFiles":[]}\n');

    // Save + dedup + undo round-trip
    const s1 = saveWorkingGuideline(
      { sig: 'rule:abc123', text: 'Always check logs before retrying', scope: 'project', repoRoot: fx.repoDir },
      baseOpts
    );
    assert.equal(s1.ok, true);
    assert.ok(s1.undoId);

    const s2 = saveWorkingGuideline(
      { sig: 'rule:abc123', text: 'Always check logs before retrying', scope: 'project', repoRoot: fx.repoDir },
      { ...baseOpts, now: now + 500 }
    );
    assert.equal(s2.ok, true);
    assert.equal(s2.savedItem.id, s1.savedItem.id, 'dedup must update existing item instead of duplicating');

    const u1 = undoWorkingGuideline({ id: s1.undoId }, baseOpts);
    assert.equal(u1.ok, true);
    assert.equal(u1.removed?.id, s1.savedItem.id);

    const afterUndo = await getWorkingGuidelines({ scope: 'project', repoRoot: fx.repoDir }, baseOpts);
    assert.equal(afterUndo.alwaysFollow.filter((x) => x.sourceKind === 'personal_pref').length, 0);
    assert.equal(afterUndo.lastUndoable, null);

    // RPC router handles all 4 canonical actions
    const rpcSave = await handleWorkingGuidelinesRpc(
      'studio.guidelines.save',
      { text: 'Prefer focused diffs', scope: 'global' },
      baseOpts
    );
    assert.equal(rpcSave.ok, true);
    const rpcGet = await handleWorkingGuidelinesRpc('studio.guidelines.get', { scope: 'global' }, baseOpts);
    assert.equal(rpcGet.ok, true);
    assert.equal(rpcGet.alwaysFollow.some((it) => it.text === 'Prefer focused diffs'), true);
    const rpcUndo = await handleWorkingGuidelinesRpc('studio.guidelines.undo', { id: rpcSave.undoId }, baseOpts);
    assert.equal(rpcUndo.ok, true);
    const rpcDismiss = await handleWorkingGuidelinesRpc('studio.guidelines.dismiss', { sig: 'rule:dismiss-me' }, baseOpts);
    assert.equal(rpcDismiss.ok, true);

    // Live daemon RPC dispatcher accepts canonical studio.guidelines.* actions cleanly
    const dispatched = await dispatchRpc({ reqId: 'wg-1', action: 'studio.guidelines.save', payload: { text: '' } });
    assert.deepEqual(dispatched, { reqId: 'wg-1', result: { ok: false, error: 'empty_guideline_text' } });
  } finally {
    fx.cleanup();
  }
});

test('anchor-guard PreInvocation injects saved guidelines once per hash, matches worktree via git mainRoot, redacts secrets, and respects conversationMemoryEnabled: false', () => {
  const fx = makeTempFixture('wg-guard-');
  try {
    initGitRepo(fx.repoDir);
    const otherRepo = path.join(fx.root, 'other-repo');
    fs.mkdirSync(otherRepo, { recursive: true });

    // Create a sibling linked worktree of fx.repoDir
    const wtDir = path.join(fx.root, 'demo-repo-wt', 'feat-check');
    fs.mkdirSync(path.dirname(wtDir), { recursive: true });
    execFileSync('git', ['-C', fx.repoDir, 'worktree', 'add', '-b', 'feat/check', wtDir, 'main'], { stdio: 'ignore' });

    const storeOpts = { stateDir: fx.stateDir, antigravityDir: fx.antigravityDir, now: 1_750_000_000_000 };
    const fakeSecret = ['sk', 'syntheticGuidelineToken000111222'].join('-');
    saveWorkingGuideline({ text: 'Global habit: keep answers crisp', scope: 'global' }, storeOpts);
    saveWorkingGuideline(
      { text: `Repo habit: never print ${fakeSecret} in output`, scope: 'project', repoRoot: fx.repoDir },
      storeOpts
    );
    saveWorkingGuideline({ text: 'Other repo rule: must not bleed', scope: 'project', repoRoot: otherRepo }, storeOpts);

    const hookOpts = {
      stateDir: fx.stateDir,
      antigravityDir: fx.antigravityDir,
      brainDir: fx.brainDir,
      conversationsDir: fx.conversationsDir,
      pluginDataDir: fx.pluginDataDir,
    };

    // 1. First PreInvocation from linked worktree injects BOTH global + mainRoot guidelines silently (NO user_markdown)
    const first = evaluatePreInvocationCharterSync(
      { hookEventName: 'PreInvocation', conversationId: 'cid-guard-01', cwd: wtDir },
      hookOpts
    );
    assert.ok(Array.isArray(first.injectSteps) && first.injectSteps.length === 1);
    const step = first.injectSteps[0];
    const msg = step.systemMessage?.systemMessage || '';
    assert.ok(msg.startsWith('[AGY Studio · Saved Working Guidelines]'));
    assert.ok(msg.length <= 800, `injected guidelines must stay <= 800 chars (got ${msg.length})`);
    assert.equal(step.systemMessage?.metadata?.user_markdown, undefined, 'must never emit user_markdown narration');
    assert.match(msg, /Global habit: keep answers crisp/);
    assert.match(msg, /Repo habit: never print \[REDACTED_TOKEN\] in output/);
    assert.equal(msg.includes(fakeSecret), false, 'secrets must be redacted');
    assert.equal(msg.includes('Other repo rule'), false, 'unrelated repo guidelines must not bleed');

    // 2. Second PreInvocation with identical active guidelines MUST NOT re-inject
    const second = evaluatePreInvocationCharterSync(
      { hookEventName: 'PreInvocation', conversationId: 'cid-guard-01', cwd: wtDir },
      hookOpts
    );
    assert.deepEqual(second, {}, 'identical guidelines hash must suppress duplicate injection');

    // 3. Adding a new guideline changes the hash -> injects once again
    saveWorkingGuideline(
      { text: 'Repo habit 2: verify invariants before merge', scope: 'project', repoRoot: fx.repoDir },
      { ...storeOpts, now: 1_750_000_005_000 }
    );
    const third = evaluatePreInvocationCharterSync(
      { hookEventName: 'PreInvocation', conversationId: 'cid-guard-01', cwd: wtDir },
      hookOpts
    );
    assert.equal(third.injectSteps?.length, 1);
    assert.match(third.injectSteps[0].systemMessage.systemMessage, /Repo habit 2: verify invariants before merge/);

    // 4. conversationMemoryEnabled: false suppresses injection completely on a fresh conversation
    fs.writeFileSync(
      path.join(fx.stateDir, 'studio-prefs.json'),
      JSON.stringify({ schemaVersion: 3, conversationMemoryEnabled: false }),
      'utf8'
    );
    const memOff = evaluatePreInvocationCharterSync(
      { hookEventName: 'PreInvocation', conversationId: 'cid-guard-02', cwd: wtDir },
      hookOpts
    );
    assert.deepEqual(memOff, {}, 'conversationMemoryEnabled: false must disable guideline injection');
  } finally {
    fx.cleanup();
  }
});

test('anchor-guard PreInvocation re-injects saved working guidelines once per completed auto-compact generation', () => {
  const fx = makeTempFixture('wg-compact-reinject-');
  try {
    initGitRepo(fx.repoDir);
    const cid = 'cid-compact-gl-01';
    const storeOpts = { stateDir: fx.stateDir, antigravityDir: fx.antigravityDir, now: 1_750_000_000_000 };
    saveWorkingGuideline({ text: 'Always verify invariants before merging', scope: 'project', repoRoot: fx.repoDir }, storeOpts);
    saveWorkingGuideline({ text: 'Keep reports outcome-first', scope: 'global' }, storeOpts);

    const dbPath = path.join(fx.conversationsDir, `${cid}.db`);
    const runDb = (fn) => {
      const db = new DatabaseSync(dbPath);
      try {
        fn(db);
      } finally {
        db.close();
      }
    };
    runDb((db) => {
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);');
      db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)').run(0, 14, 3);
    });

    const hookOpts = {
      stateDir: fx.stateDir,
      antigravityDir: fx.antigravityDir,
      brainDir: fx.brainDir,
      conversationsDir: fx.conversationsDir,
      pluginDataDir: fx.pluginDataDir,
    };
    const payload = { hookEventName: 'PreInvocation', conversationId: cid, cwd: fx.repoDir };

    // 1. Hop 0 (no completed compaction checkpoint yet): injects saved guidelines
    const hop0 = evaluatePreInvocationCharterSync(payload, hookOpts);
    const hop0Gl = (hop0.injectSteps || []).filter((s) =>
      String(s?.systemMessage?.systemMessage || '').startsWith('[AGY Studio · Saved Working Guidelines]')
    );
    assert.equal(hop0Gl.length, 1, 'Hop 0 must inject saved working guidelines');
    assert.match(hop0Gl[0].systemMessage.systemMessage, /Always verify invariants before merging/);

    // 2. Turn 2 in the same generation (including while a checkpoint is still in-progress status=1): deduplicates
    const turn2 = evaluatePreInvocationCharterSync(payload, hookOpts);
    assert.deepEqual(turn2, {}, 'same compaction generation must suppress duplicate guideline injection');
    runDb((db) => {
      db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)').run(12, 23, 1);
    });
    const inProgressCp = evaluatePreInvocationCharterSync(payload, hookOpts);
    assert.deepEqual(inProgressCp, {}, 'incomplete compaction checkpoint (status != 3) must not re-inject yet');

    // 3. Compaction checkpoint completes (step_type: 23, status: 3) -> re-injects ONCE for new generation
    runDb((db) => {
      db.prepare('UPDATE steps SET status = 3 WHERE idx = 12').run();
    });
    const postCompact1 = evaluatePreInvocationCharterSync(payload, hookOpts);
    const postCompact1Gl = (postCompact1.injectSteps || []).filter((s) =>
      String(s?.systemMessage?.systemMessage || '').startsWith('[AGY Studio · Saved Working Guidelines]')
    );
    assert.equal(postCompact1Gl.length, 1, 'completed compaction checkpoint must re-inject saved working guidelines once');
    assert.match(postCompact1Gl[0].systemMessage.systemMessage, /Keep reports outcome-first/);

    // 4. Subsequent turn in the same post-compact generation deduplicates cleanly
    const postCompact2 = evaluatePreInvocationCharterSync(payload, hookOpts);
    assert.deepEqual(postCompact2, {}, 'follow-up turn after compaction re-injection must deduplicate');

    // 5. A second compaction generation (idx: 28) re-injects once again
    runDb((db) => {
      db.prepare('INSERT INTO steps (idx, step_type, status) VALUES (?, ?, ?)').run(28, 23, 3);
    });
    const postCompactGen2 = evaluatePreInvocationCharterSync(payload, hookOpts);
    const postCompactGen2Gl = (postCompactGen2.injectSteps || []).filter((s) =>
      String(s?.systemMessage?.systemMessage || '').startsWith('[AGY Studio · Saved Working Guidelines]')
    );
    assert.equal(postCompactGen2Gl.length, 1, 'second compaction generation must re-inject once again');
  } finally {
    fx.cleanup();
  }
});
