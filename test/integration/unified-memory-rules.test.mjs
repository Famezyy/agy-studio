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

test('MCP server exposes strictly the 3 clean-slate tools (anchor, memory_note, rule_propose) without legacy milestone_record', async () => {
  const names = MCP_TOOLS.map((t) => t.name);
  assert.deepEqual(names, ['anchor', 'memory_note', 'rule_propose']);

  const listRes = await dispatchJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.deepEqual(
    listRes.result.tools.map((t) => t.name),
    ['anchor', 'memory_note', 'rule_propose']
  );

  // Reject path traversal in rule_propose
  const badProp = await handleToolCall('rule_propose', {
    target: '../outside.md',
    diff: '+ bad',
    why: 'escape',
  });
  assert.equal(badProp.isError, true);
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
