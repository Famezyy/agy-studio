import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  evaluateHookEvent,
  evaluateLocksPreToolUse,
} from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import {
  MCP_TOOLS,
  dispatchJsonRpcMessage,
  handleToolCall,
} from '../../studio/plugin/maga-anchors/mcp/anchors-mcp-server.mjs';
import {
  createMilestoneHandoff,
  getAnchorsStatus,
  handleAnchorsRpc,
  handleWorkingGuidelinesRpc,
  syncAnchorsPlugin,
} from '../../studio/daemon/memory-rules-service.mjs';
import {
  createRepoWorktreeAsync,
  removeRepoWorktreeAsync,
} from '../../core/daemon/worktrees.mjs';

function makeTempEnv() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'apsis-unified-mem-')));
  const repoRoot = path.join(root, 'repo');
  const nestedSubrepo = path.join(repoRoot, 'upstream', 'visionencoder');
  const antigravityDir = path.join(root, 'antigravity');
  const stateDir = path.join(antigravityDir, 'anti-claude');
  const pluginDataDir = path.join(antigravityDir, 'plugin_data', 'maga-anchors');
  const brainDir = path.join(antigravityDir, 'brain');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');

  fs.mkdirSync(repoRoot, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repoRoot });
  fs.mkdirSync(nestedSubrepo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: nestedSubrepo });

  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.writeFileSync(
    prefsFile,
    JSON.stringify({ anchorsMode: 'semi', conversationMemoryEnabled: true }),
    'utf8'
  );

  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { root, repoRoot, nestedSubrepo, antigravityDir, stateDir, pluginDataDir, brainDir, prefsFile, cleanup };
}

function writeCheckpointTranscript(brainDir, cid, checkpoints = 1) {
  const logDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const lines = [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'hi' }),
  ];
  for (let i = 0; i < checkpoints; i += 1) {
    lines.push(
      JSON.stringify({
        step_index: i + 1,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        step_type: 23,
        status: 'DONE',
        content: `# Resuming from compaction ${i + 1}`,
      })
    );
  }
  fs.writeFileSync(path.join(logDir, 'transcript_full.jsonl'), `${lines.join('\n')}\n`, 'utf8');
}

test('MCP server exposes strictly the 4 clean-slate tools (anchor, memory_note, rule_propose, mission_propose) without legacy milestone_record', async () => {
  const names = MCP_TOOLS.map((t) => t.name);
  assert.deepEqual(names, ['anchor', 'memory_note', 'rule_propose', 'mission_propose']);

  const listRes = await dispatchJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.deepEqual(
    listRes.result.tools.map((t) => t.name),
    ['anchor', 'memory_note', 'rule_propose', 'mission_propose']
  );

  // Reject path traversal in rule_propose
  const badProp = await handleToolCall('rule_propose', {
    target: '../outside.md',
    diff: '+ bad',
    why: 'escape',
  });
  assert.equal(badProp.isError, true);
});

test('rule_propose advertises a lookaround-free pattern with the same path limits as the handler', () => {
  const { pattern, maxLength } = MCP_TOOLS.find(t => t.name === 'rule_propose').inputSchema.properties.target;
  assert.doesNotMatch(pattern, /\(\?<?[!=]/);
  const re = new RegExp(pattern);
  for (const [target, valid] of [
    ['AGENTS.md', true], ['GEMINI.md', true], ['.agents/rules/a.b-c_d.md', true],
    ['.agents/rules/' + 'a'.repeat(64) + '.md', true],
    ['.agents/rules/' + 'a'.repeat(65) + '.md', false],
    ['.agents/rules/a..b.md', false], ['.agents/rules/a..md', false],
    ['.agents/rules/../x.md', false], ['.agents/rules/.x.md', false],
  ]) {
    assert.equal(target.length <= maxLength && re.test(target), valid, target);
    assert.equal(handleToolCall('rule_propose', { target, diff: '+ rule', why: 'test' }).isError, !valid, target);
  }
});

test('AC1: cid-keyed session anchors survive compaction across nested sub-repos and sibling directories (zero worktree_mismatch)', async () => {
  const env = makeTempEnv();
  const cid = '8d8ad66e-0f56-4398-8d88-c4d74f3006ac';
  const hookOpts = {
    antigravityDir: env.antigravityDir,
    stateDir: env.stateDir,
    pluginDataDir: env.pluginDataDir,
    brainDir: env.brainDir,
    prefsFile: env.prefsFile,
  };
  try {
    // 1. Record anchor while CWD is inside nested sub-repo (levi-ascend/upstream/visionencoder reproduction)
    const mcpOut = await handleToolCall('anchor', {
      kind: 'veto',
      text: 'Never merge research finetune configs into main before 32-card ablation finishes.',
    });
    assert.equal(mcpOut.isError, false);
    const parsedMcp = JSON.parse(mcpOut.content[0].text);
    assert.equal(parsedMcp.ok, true);

    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: env.nestedSubrepo,
        toolCall: {
          name: 'mcp_maga-anchors_maga-anchors_anchor',
          args: {
            kind: 'veto',
            text: 'Never merge research finetune configs into main before 32-card ablation finishes.',
          },
        },
        toolResult: { output: mcpOut.content[0].text },
      },
      hookOpts
    );

    const sessionMd = path.join(env.pluginDataDir, 'sessions', `${cid}.md`);
    assert.equal(fs.existsSync(sessionMd), true);
    assert.match(fs.readFileSync(sessionMd, 'utf8'), /32-card ablation/);

    // 2. Compaction happens; PreInvocation now fires from outer parent workspace (env.repoRoot)
    writeCheckpointTranscript(env.brainDir, cid, 1);
    const preRes = evaluateHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: cid,
        cwd: env.repoRoot,
      },
      hookOpts
    );
    assert.ok(Array.isArray(preRes.injectSteps) && preRes.injectSteps.length >= 1, 'Expected post-compaction re-anchor step');
    const injectedText = preRes.injectSteps.map((s) => s?.systemMessage?.systemMessage || '').join('\n');
    assert.match(injectedText, /32-card ablation/);

    // Second PreInvocation at the same checkpoint generation must not spam duplicate re-anchors
    const secondRes = evaluateHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: cid,
        cwd: env.repoRoot,
      },
      hookOpts
    );
    assert.equal(Boolean(secondRes.injectSteps?.length), false);
  } finally {
    env.cleanup();
  }
});

test('AC2: memory_note writes topic card + MEMORY.md index (capped at 3/session), while rule_propose queues pending chip without silent rule mutation', async () => {
  const env = makeTempEnv();
  const cid = '3a206201-8987-48fb-a22c-03264984b3c4';
  const hookOpts = {
    antigravityDir: env.antigravityDir,
    stateDir: env.stateDir,
    pluginDataDir: env.pluginDataDir,
    brainDir: env.brainDir,
    prefsFile: env.prefsFile,
  };
  try {
    const agentsPath = path.join(env.repoRoot, 'AGENTS.md');
    fs.writeFileSync(agentsPath, '# Repo Router\n- Core rule.\n', 'utf8');

    // 1. memory_note writes directly to .agents/memory/<topic>.md + MEMORY.md + memory-journal.jsonl
    const noteOut = await handleToolCall('memory_note', {
      topic: 'host-quirks',
      text: 'Antigravity trigger:glob does not dynamically load on background read_file calls.',
    });
    assert.equal(noteOut.isError, false);
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: env.repoRoot,
        toolCall: {
          name: 'mcp_maga-anchors_maga-anchors_memory_note',
          args: {
            topic: 'host-quirks',
            text: 'Antigravity trigger:glob does not dynamically load on background read_file calls.',
          },
        },
        toolResult: { output: noteOut.content[0].text },
      },
      hookOpts
    );

    const topicFile = path.join(env.repoRoot, '.agents', 'memory', 'host-quirks.md');
    const indexFile = path.join(env.repoRoot, '.agents', 'memory', 'MEMORY.md');
    const journalFile = path.join(env.stateDir, 'memory-journal.jsonl');
    assert.equal(fs.existsSync(topicFile), true);
    assert.equal(fs.existsSync(indexFile), true);
    assert.equal(fs.existsSync(journalFile), true);
    assert.match(fs.readFileSync(topicFile, 'utf8'), /trigger:glob/);
    assert.match(fs.readFileSync(indexFile, 'utf8'), /host-quirks\.md/);

    // 2. rule_propose NEVER mutates rules directly; queues pending entry in rule-proposals.jsonl
    const propOut = await handleToolCall('rule_propose', {
      target: '.agents/rules/reporting.md',
      diff: '- Keep user-facing report main prose free of file paths and layer codes.',
      why: 'Prevent completion reports from regressing into code-diff ledgers',
    });
    assert.equal(propOut.isError, false);
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: env.repoRoot,
        toolCall: {
          name: 'mcp_maga-anchors_maga-anchors_rule_propose',
          args: {
            target: '.agents/rules/reporting.md',
            diff: '- Keep user-facing report main prose free of file paths and layer codes.',
            why: 'Prevent completion reports from regressing into code-diff ledgers',
          },
        },
        toolResult: { output: propOut.content[0].text },
      },
      hookOpts
    );

    assert.equal(fs.existsSync(path.join(env.repoRoot, '.agents', 'rules', 'reporting.md')), false);
    assert.equal(fs.readFileSync(agentsPath, 'utf8'), '# Repo Router\n- Core rule.\n');
    const proposalsRaw = fs.readFileSync(path.join(env.stateDir, 'rule-proposals.jsonl'), 'utf8').trim();
    const proposal = JSON.parse(proposalsRaw.split('\n')[0]);
    assert.equal(proposal.status, 'pending');
    assert.equal(proposal.target, '.agents/rules/reporting.md');
    assert.equal(proposal.cid, cid);
  } finally {
    env.cleanup();
  }
});

test('AC3: Why-Pin removal guard blocks deleting pinned clauses unless moved to a child rule or explicitly retired, while preserving .agents/locks.json', () => {
  const env = makeTempEnv();
  const cid = '19eaac64-adc7-4d78-948c-de56e6057436';
  const hookOpts = {
    antigravityDir: env.antigravityDir,
    stateDir: env.stateDir,
    pluginDataDir: env.pluginDataDir,
    brainDir: env.brainDir,
    prefsFile: env.prefsFile,
  };
  try {
    const agentsPath = path.join(env.repoRoot, 'AGENTS.md');
    const pinnedLine =
      '- Keep the main report body free of file paths and layer codes. <!-- why: 2026-12-08 cid:19eaac64 reporting-redline -->';
    fs.writeFileSync(agentsPath, `# Router\n${pinnedLine}\n`, 'utf8');

    // 1. Silent deletion of why-pinned clause -> blocked with force_ask showing original why
    const blocked = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cid,
        cwd: env.repoRoot,
        toolCall: {
          name: 'write_file',
          args: {
            Path: agentsPath,
            Content: '# Router\n- Short summary.\n',
          },
        },
      },
      hookOpts
    );
    assert.equal(blocked.decision, 'force_ask');
    assert.match(blocked.reason, /reporting-redline|2026-12-08/);

    // 2. Moving the pinned clause into .agents/rules/reporting.md -> allowed!
    fs.mkdirSync(path.join(env.repoRoot, '.agents', 'rules'), { recursive: true });
    fs.writeFileSync(
      path.join(env.repoRoot, '.agents', 'rules', 'reporting.md'),
      `---\ntrigger: model_decision\ndescription: Reporting style\n---\n${pinnedLine}\n`,
      'utf8'
    );
    const movedAllow = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cid,
        cwd: env.repoRoot,
        toolCall: {
          name: 'write_file',
          args: {
            Path: agentsPath,
            Content: '# Router\n- See .agents/rules/reporting.md.\n',
          },
        },
      },
      hookOpts
    );
    assert.equal(movedAllow.decision, 'allow');

    // 3. Deterministic .agents/locks.json still blocks overriding locked parameters
    fs.writeFileSync(
      path.join(env.repoRoot, '.agents', 'locks.json'),
      JSON.stringify({ paramLocks: [{ key: 'LR', expected: '1e-4', quote: 'frozen LR' }] }),
      'utf8'
    );
    const lockHit = evaluateLocksPreToolUse(
      {
        hookEventName: 'PreToolUse',
        conversationId: cid,
        cwd: env.repoRoot,
        toolCall: { name: 'run_command', args: { CommandLine: 'python train.py --lr 5e-3' } },
      },
      hookOpts
    );
    assert.equal(lockHit.decision, 'force_ask');
    assert.match(lockHit.reason, /frozen LR/);
  } finally {
    env.cleanup();
  }
});

test('AC4: memory-rules-service RPC lifecycle covers plugin sync, status, 3-layer guidelines save/undo/dismiss, and handoff model guardrails', async () => {
  const env = makeTempEnv();
  const cid = '5f92a7b1-2345-4c8d-9abc-1234567890ef';
  const pluginsDir = path.join(env.root, 'plugins');
  const homeDir = path.join(env.root, 'home');
  fs.mkdirSync(path.join(homeDir, '.gemini'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.gemini', 'AGENTS.md'), '# Global Kernel\n- Stay concise.\n', 'utf8');
  fs.writeFileSync(path.join(env.repoRoot, 'AGENTS.md'), '# Repo Router\n- Keep L0 isomorphic.\n', 'utf8');

  const svcOpts = {
    homeDir,
    antigravityDir: env.antigravityDir,
    stateDir: env.stateDir,
    pluginDataDir: env.pluginDataDir,
    brainDir: env.brainDir,
    prefsFile: env.prefsFile,
    pluginsDir,
    now: Date.parse('2026-12-14T12:00:00.000Z'),
  };
  const hookOpts = {
    antigravityDir: env.antigravityDir,
    stateDir: env.stateDir,
    pluginDataDir: env.pluginDataDir,
    brainDir: env.brainDir,
    prefsFile: env.prefsFile,
    now: svcOpts.now,
  };

  try {
    // 1. syncAnchorsPlugin installs and removes managed plugin cleanly
    const syncOn = syncAnchorsPlugin({ remove: false }, svcOpts);
    assert.equal(syncOn.ok, true);
    assert.equal(syncOn.installed, true);
    const syncOff = await handleAnchorsRpc('anchors.plugin.sync', { remove: true }, svcOpts);
    assert.equal(syncOff.ok, true);
    assert.equal(syncOff.installed, false);
    syncAnchorsPlugin({ remove: false }, svcOpts);

    // 2. Seed session anchor + memory_note + 2 rule_propose entries via hooks + compaction checkpoint
    writeCheckpointTranscript(env.brainDir, cid, 3);
    const ancOut = await handleToolCall('anchor', { kind: 'veto', text: 'Keep core/shared zero-plugin.' });
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: env.repoRoot,
        toolCall: { name: 'mcp_maga-anchors_maga-anchors_anchor', args: { kind: 'veto', text: 'Keep core/shared zero-plugin.' } },
        toolResult: { output: ancOut.content[0].text },
      },
      hookOpts
    );

    const noteOut = await handleToolCall('memory_note', { topic: 'build-tips', text: 'Run npm run build:hooks after core/shared edits.' });
    const parsedNote = JSON.parse(noteOut.content[0].text);
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: env.repoRoot,
        toolCall: { name: 'mcp_maga-anchors_maga-anchors_memory_note', args: { topic: 'build-tips', text: 'Run npm run build:hooks after core/shared edits.' } },
        toolResult: { output: noteOut.content[0].text },
      },
      hookOpts
    );

    const prop1Out = await handleToolCall('rule_propose', {
      target: '.agents/rules/reporting.md',
      diff: '+ - Lead completion summaries with user-visible behavior.',
      why: 'Keep user summaries outcome-first',
    });
    const parsedProp1 = JSON.parse(prop1Out.content[0].text);
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: env.repoRoot,
        toolCall: {
          name: 'mcp_maga-anchors_maga-anchors_rule_propose',
          args: { target: '.agents/rules/reporting.md', diff: '+ - Lead completion summaries with user-visible behavior.', why: 'Keep user summaries outcome-first' },
        },
        toolResult: { output: prop1Out.content[0].text },
      },
      hookOpts
    );

    const prop2Out = await handleToolCall('rule_propose', {
      target: '.agents/rules/testing.md',
      diff: '- Keep unit tests pure in-memory.',
      why: 'Avoid child processes in unit tier',
    });
    const parsedProp2 = JSON.parse(prop2Out.content[0].text);
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: env.repoRoot,
        toolCall: {
          name: 'mcp_maga-anchors_maga-anchors_rule_propose',
          args: { target: '.agents/rules/testing.md', diff: '- Keep unit tests pure in-memory.', why: 'Avoid child processes in unit tier' },
        },
        toolResult: { output: prop2Out.content[0].text },
      },
      hookOpts
    );

    // 3. getAnchorsStatus reads sessions/<cid>.md + rule-proposals.jsonl + memory-journal.jsonl + G=3
    const status = getAnchorsStatus({ cascadeId: cid, repoRoot: env.repoRoot }, svcOpts);
    assert.equal(status.ok, true);
    assert.equal(status.pluginInstalled, true);
    assert.equal(status.compactionCount, 3);
    assert.equal(status.handoffRecommended, true);
    assert.equal(status.sessionAnchors.length, 1);
    assert.equal(status.sessionAnchors[0].kind, 'veto');
    assert.equal(status.pendingProposals.length, 2);
    assert.equal(status.recentMemoryNote?.noteId, parsedNote.noteId);

    // 4. studio.guidelines.save applies proposal into .agents/rules/reporting.md with frontmatter + auto-injected Why-Pin
    const saveRes = await handleWorkingGuidelinesRpc(
      'studio.guidelines.save',
      { proposalId: parsedProp1.proposalId, cascadeId: cid, repoRoot: env.repoRoot },
      svcOpts
    );
    assert.equal(saveRes.ok, true);
    const reportingRulePath = path.join(env.repoRoot, '.agents', 'rules', 'reporting.md');
    assert.equal(fs.existsSync(reportingRulePath), true);
    const reportingContent = fs.readFileSync(reportingRulePath, 'utf8');
    assert.match(reportingContent, /^---\ntrigger: model_decision\ndescription: Keep user summaries outcome-first\n---/);
    assert.match(reportingContent, /- Lead completion summaries with user-visible behavior\. <!-- why: 2026-12-14 cid:5f92a7b1 Keep user summaries outcome-first -->/);

    // 5. studio.guidelines.get exposes all 3 layers (AGENTS.md + .agents/rules/reporting.md + .agents/memory/MEMORY.md)
    const gl = await handleWorkingGuidelinesRpc('studio.guidelines.get', { cascadeId: cid, repoRoot: env.repoRoot }, svcOpts);
    assert.equal(gl.ok, true);
    assert.equal(gl.rootAgents.exists, true);
    assert.equal(gl.onDemandRules.length, 1);
    assert.equal(gl.onDemandRules[0].relPath, '.agents/rules/reporting.md');
    assert.equal(gl.onDemandRules[0].trigger, 'model_decision');
    assert.equal(gl.memory.exists, true);
    assert.equal(gl.memory.topicCount, 1);
    assert.equal(gl.pendingProposals.length, 1);
    assert.equal(gl.pendingProposals[0].proposalId, parsedProp2.proposalId);

    // 6. studio.guidelines.dismiss marks second proposal dismissed
    const disRes = await handleWorkingGuidelinesRpc('studio.guidelines.dismiss', { proposalId: parsedProp2.proposalId }, svcOpts);
    assert.equal(disRes.ok, true);
    assert.equal(getAnchorsStatus({ cascadeId: cid, repoRoot: env.repoRoot }, svcOpts).pendingCount, 0);

    // 7. studio.guidelines.undo rolls back noteId (removing empty topic card & MEMORY.md link) AND rolls back applied proposalId
    const topicCardPath = path.join(env.repoRoot, '.agents', 'memory', 'build-tips.md');
    const memIndexPath = path.join(env.repoRoot, '.agents', 'memory', 'MEMORY.md');
    assert.equal(fs.existsSync(topicCardPath), true);
    const undoNote = await handleWorkingGuidelinesRpc(
      'studio.guidelines.undo',
      { noteId: parsedNote.noteId, repoRoot: env.repoRoot },
      svcOpts
    );
    assert.equal(undoNote.ok, true);
    assert.equal(undoNote.kind, 'memory_note');
    assert.equal(fs.existsSync(topicCardPath), false);
    assert.doesNotMatch(fs.readFileSync(memIndexPath, 'utf8'), /build-tips\.md/);

    const undoProp = await handleWorkingGuidelinesRpc(
      'studio.guidelines.undo',
      { proposalId: parsedProp1.proposalId, repoRoot: env.repoRoot },
      svcOpts
    );
    assert.equal(undoProp.ok, true);
    assert.equal(undoProp.kind, 'rule_proposal');
    assert.equal(fs.existsSync(reportingRulePath), false);

    // 8. createMilestoneHandoff supports prompt_ready, blocks top-level claude-opus-*, and maps 'pro' -> 'gemini-4-neon-xhigh'
    const promptReady = await createMilestoneHandoff(
      { cascadeId: cid, repoRoot: env.repoRoot, fromTitle: 'Unified Memory', userInitiated: true, promptOnly: true, lang: 'en' },
      svcOpts
    );
    assert.equal(promptReady.ok, true);
    assert.equal(promptReady.mode, 'prompt_ready');
    assert.equal(promptReady.fallbackTitle, 'Unified Memory (cont.)');
    assert.match(promptReady.handoffPrompt, /Keep core\/shared zero-plugin/);

    const opusBlocked = await createMilestoneHandoff(
      { cascadeId: cid, repoRoot: env.repoRoot, userInitiated: true, model: 'claude-opus-5-5-high' },
      { ...svcOpts, lsAddress: '127.0.0.1:43210', csrfToken: 'fake-csrf-token', fetchImpl: async () => ({ ok: true }) }
    );
    assert.deepEqual(opusBlocked, { ok: false, error: 'disallowed_top_level_opus_model' });

    const wirePayloads = [];
    const newCid = '7a11b22c-3344-4556-8778-99aabbccddee';
    const proMapped = await createMilestoneHandoff(
      { cascadeId: cid, repoRoot: env.repoRoot, userInitiated: true, model: 'pro', archiveParent: true },
      {
        ...svcOpts,
        lsAddress: '127.0.0.1:43210',
        csrfToken: 'fake-csrf-token',
        fetchImpl: async (url, init) => {
          wirePayloads.push({ url, body: JSON.parse(init.body) });
          return { ok: true, json: async () => ({ conversation: { id: newCid } }) };
        },
      }
    );
    assert.equal(proMapped.ok, true);
    assert.equal(proMapped.mode, 'created');
    assert.equal(proMapped.newConversationId, newCid);
    assert.equal(wirePayloads[0].body.model, 'gemini-4-neon-xhigh');
    assert.equal(wirePayloads[1].body.annotations?.archived, true);
  } finally {
    env.cleanup();
  }
});

test('AC5: wt:new creates cross-worktree .agents/{rules,memory} symlinks/junctions sharing live edits, and wt:clean removes worktrees without touching mainRoot files', async () => {
  const env = makeTempEnv();
  const mainRepo = path.join(env.root, 'wt-main-repo');
  const convWtDir = path.join(env.stateDir, 'conv-worktrees');
  fs.mkdirSync(mainRepo, { recursive: true });
  fs.mkdirSync(convWtDir, { recursive: true });
  try {
    // Seed initial commit on main so git worktree add has a valid HEAD
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: mainRepo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: mainRepo });
    fs.writeFileSync(path.join(mainRepo, 'README.md'), '# Main Repo\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: mainRepo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: mainRepo });

    // Seed untracked 3-layer .agents/rules/ui.md and .agents/memory/MEMORY.md in mainRoot
    const mainRulesDir = path.join(mainRepo, '.agents', 'rules');
    const mainMemDir = path.join(mainRepo, '.agents', 'memory');
    fs.mkdirSync(mainRulesDir, { recursive: true });
    fs.mkdirSync(mainMemDir, { recursive: true });
    fs.writeFileSync(path.join(mainRulesDir, 'ui.md'), '---\ntrigger: glob\nglobs: ["studio/modules/**"]\n---\n- Pure DOM only.\n', 'utf8');
    fs.writeFileSync(path.join(mainMemDir, 'MEMORY.md'), '- [gotchas](.agents/memory/gotchas.md)\n', 'utf8');
    fs.writeFileSync(path.join(mainMemDir, 'gotchas.md'), '- [2026-12-14] Keep symlinks untracked.\n', 'utf8');

    const created = await createRepoWorktreeAsync(mainRepo, {
      type: 'feat',
      slug: 'shared-rule-tree',
      allowUnregistered: true,
      convWtDir,
    });
    assert.equal(created.ok, true, `createRepoWorktreeAsync failed: ${JSON.stringify(created)}`);
    const wtPath = created.worktreePath;

    const wtRulesDir = path.join(wtPath, '.agents', 'rules');
    const wtMemDir = path.join(wtPath, '.agents', 'memory');
    assert.equal(fs.lstatSync(wtRulesDir).isSymbolicLink(), true, 'sibling worktree .agents/rules must be a symlink/junction');
    assert.equal(fs.lstatSync(wtMemDir).isSymbolicLink(), true, 'sibling worktree .agents/memory must be a symlink/junction');

    // Live bidirectional edits are immediately visible across mainRoot and sibling worktree
    fs.writeFileSync(path.join(wtRulesDir, 'from-wt.md'), '- Shared rule authored from worktree.\n', 'utf8');
    assert.equal(fs.readFileSync(path.join(mainRulesDir, 'from-wt.md'), 'utf8'), '- Shared rule authored from worktree.\n');

    fs.appendFileSync(path.join(mainMemDir, 'MEMORY.md'), '- [perf](.agents/memory/perf.md)\n', 'utf8');
    assert.match(fs.readFileSync(path.join(wtMemDir, 'MEMORY.md'), 'utf8'), /perf\.md/);

    // Both mainRoot and sibling worktree stay clean under git status (.git/info/exclude)
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: mainRepo, encoding: 'utf8' }).trim(), '');
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: wtPath, encoding: 'utf8' }).trim(), '');

    // Removing the sibling worktree unlinks symlinks cleanly and leaves mainRoot/.agents/{rules,memory} 100% intact
    const removed = await removeRepoWorktreeAsync(mainRepo, {
      worktreePath: wtPath,
      deleteBranch: true,
      allowUnregistered: true,
      convWtDir,
    });
    assert.equal(removed.ok, true, `removeRepoWorktreeAsync failed: ${JSON.stringify(removed)}`);
    assert.equal(fs.existsSync(wtPath), false);
    assert.match(fs.readFileSync(path.join(mainRulesDir, 'ui.md'), 'utf8'), /Pure DOM only/);
    assert.equal(fs.readFileSync(path.join(mainRulesDir, 'from-wt.md'), 'utf8'), '- Shared rule authored from worktree.\n');
    assert.match(fs.readFileSync(path.join(mainMemDir, 'MEMORY.md'), 'utf8'), /perf\.md/);
    assert.match(fs.readFileSync(path.join(mainMemDir, 'gotchas.md'), 'utf8'), /Keep symlinks untracked/);
  } finally {
    env.cleanup();
  }
});
