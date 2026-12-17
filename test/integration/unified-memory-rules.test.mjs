import { deepEqual, equal, doesNotMatch, match, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path, { join } from 'node:path';
import test from 'node:test';
import { evaluateHookEvent, evaluateLocksPreToolUse, evaluateHookEvent as evaluateAnchorHookEvent } from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import { MCP_TOOLS, dispatchJsonRpcMessage, handleToolCall } from '../../studio/plugin/maga-anchors/mcp/anchors-mcp-server.mjs';
import { createMilestoneHandoff, getAnchorsStatus, handleAnchorsRpc, handleWorkingGuidelinesRpc, syncAnchorsPlugin } from '../../core/daemon/services/memory-rules-service.mjs';
import { createRepoWorktreeAsync, removeRepoWorktreeAsync } from '../../core/daemon/worktrees.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { git as fixtureGit, makeTmpDir as makeTempDir, createTmpRepo } from '../helpers/git.mjs';
import { encodeLenField as encodeProtoStringField, createTrajectoryDb } from '../helpers/sqlite-proto.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
function makeTempEnv() {
  const root = fixtureDir('apsis-unified-mem-'), repoRoot = join(root, 'repo');
  const nestedSubrepo = join(repoRoot, 'upstream', 'visionencoder'), antigravityDir = join(root, 'antigravity');
  const stateDir = join(antigravityDir, 'anti-claude');
  const pluginDataDir = join(antigravityDir, 'plugin_data', 'maga-anchors'), brainDir = join(antigravityDir, 'brain');
  const prefsFile = join(stateDir, 'studio-prefs.json'); ensureDir(repoRoot); execFileSync('git', ['init', '-q'], { cwd: repoRoot }); ensureDir(nestedSubrepo);
  execFileSync('git', ['init', '-q'], { cwd: nestedSubrepo }); ensureDir(stateDir); ensureDir(pluginDataDir); ensureDir(brainDir);
  writeJson(prefsFile, { anchorsMode: 'semi', conversationMemoryEnabled: true });
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { root, repoRoot, nestedSubrepo, antigravityDir, stateDir, pluginDataDir, brainDir, prefsFile, cleanup };
}

function writeCheckpointTranscript(brainDir, cid, checkpoints = 1) {
  const logDir = join(brainDir, cid, '.system_generated', 'logs'); ensureDir(logDir);
  const lines = [JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'hi' })];
  for (let i = 0; i < checkpoints; i += 1) {
    lines.push(JSON.stringify({ step_index: i + 1, source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE',
      content: `# Resuming from compaction ${i + 1}` }));
  }
  fs.writeFileSync(join(logDir, 'transcript_full.jsonl'), `${lines.join('\n')}\n`);
}
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
function hookSandbox(prefix = 'fleet-reform-') {
  const root = fixtureDir(prefix), stateDir = join(root, 'state'), conversationsDir = join(root, 'conversations');
  const brainDir = join(root, 'brain'), proposalsDir = join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = join(stateDir, 'opus-gate-data'), prefsFile = join(stateDir, 'studio-prefs.json');
  const quotaStateFile = join(stateDir, 'quota-state.json'); ensureDir(stateDir); ensureDir(conversationsDir); ensureDir(brainDir);
  return { root, stateDir, conversationsDir, brainDir, proposalsDir, pluginDataDir, prefsFile, quotaStateFile, cleanup: () => fs.rmSync(root, { recursive: true,
    force: true }) };
}

function createAnchorFixtureDb(dir, cid, { parentId = '', rootId = '', checkpointCount = 3 } = {}) {
  const chunks = [];
  if (parentId) chunks.push(encodeProtoStringField(5, parentId));
  if (rootId) chunks.push(encodeProtoStringField(6, rootId));
  const steps = Array.from({ length: checkpointCount }, (_, i) => ({ idx: i * 10 + 1, stepType: 23, status: 3 }));
  return createTrajectoryDb(join(dir, cid + '.db'), { steps, trajectoryMetadata: chunks.length ? Buffer.concat(chunks) : null });
}

function policyRepo(t) {
  const dir = createTmpRepo(t, { files: { 'README.md': '# Repo\n' } });
  return { dir, git: (...args) => fixtureGit(dir, args) };
}

test('MCP server exposes strictly the 3 clean-slate tools (anchor, memory_note, rule_propose) without legacy milestone_record', async () => {
  const names = MCP_TOOLS.map((t) => t.name); deepEqual(names, ['anchor', 'memory_note', 'rule_propose']);
  const listRes = await dispatchJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  deepEqual(listRes.result.tools.map((t) => t.name), ['anchor', 'memory_note', 'rule_propose']);
  const badProp = await handleToolCall('rule_propose', { target: '../outside.md', diff: '+ bad', why: 'escape' });
  equal(badProp.isError, true);
});

test('rule_propose advertises a lookaround-free pattern with the same path limits as the handler', () => {
  const { pattern, maxLength } = MCP_TOOLS.find(t => t.name === 'rule_propose').inputSchema.properties.target; doesNotMatch(pattern, /\(\?<?[!=]/);
  const re = new RegExp(pattern);
  for (const [target, valid] of [['AGENTS.md', true], ['GEMINI.md', true], ['.agents/rules/a.b-c_d.md', true], ['.agents/rules/' + 'a'.repeat(64) + '.md', true], [
    '.agents/rules/' + 'a'.repeat(65) + '.md', false], ['.agents/rules/a..b.md', false], ['.agents/rules/a..md', false], ['.agents/rules/../x.md', false], [
    '.agents/rules/.x.md', false]]) {
    equal(target.length <= maxLength && re.test(target), valid, target);
    equal(handleToolCall('rule_propose', { target, diff: '+ rule', why: 'test' }).isError, !valid, target);
  }
});

test('AC1: cid-keyed session anchors survive compaction across nested sub-repos and sibling directories (zero worktree_mismatch)', async () => {
  const env = makeTempEnv(), cid = '8d8ad66e-0f56-4398-8d88-c4d74f3006ac';
  const hookOpts = { antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir,
    prefsFile: env.prefsFile };
  try {
    const mcpOut = await handleToolCall('anchor', { kind: 'veto', text: 'Never merge research finetune configs into main before 32-card ablation finishes.' });
    equal(mcpOut.isError, false);
    const parsedMcp = JSON.parse(mcpOut.content[0].text); equal(parsedMcp.ok, true);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: env.nestedSubrepo, toolCall: { name: 'mcp_maga-anchors_maga-anchors_anchor',
      args: { kind: 'veto', text: 'Never merge research finetune configs into main before 32-card ablation finishes.' } }, toolResult: {
      output: mcpOut.content[0].text } }, hookOpts);
    const sessionMd = join(env.pluginDataDir, 'sessions', `${cid}.md`); equal(fs.existsSync(sessionMd), true);
    match(fs.readFileSync(sessionMd, 'utf8'), /32-card ablation/); writeCheckpointTranscript(env.brainDir, cid, 1);
    const preRes = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: env.repoRoot }, hookOpts);
    ok(Array.isArray(preRes.injectSteps) && preRes.injectSteps.length >= 1);
    const injectedText = preRes.injectSteps.map((s) => s?.systemMessage?.systemMessage || '').join('\n'); match(injectedText, /32-card ablation/);
    const secondRes = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: env.repoRoot }, hookOpts);
    equal(Boolean(secondRes.injectSteps?.length), false);
  } finally { env.cleanup(); }
});

test('AC2: memory_note writes topic card + MEMORY.md index (capped at 3/session), while rule_propose queues pending chip without silent rule mutation',
  async () => {
  const env = makeTempEnv(), cid = '3a206201-8987-48fb-a22c-03264984b3c4';
  const hookOpts = { antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir,
    prefsFile: env.prefsFile };
  try {
    const agentsPath = join(env.repoRoot, 'AGENTS.md'); fs.writeFileSync(agentsPath, '# Repo Router\n- Core rule.\n');
    const noteOut = await handleToolCall('memory_note', { topic: 'host-quirks',
      text: 'Antigravity trigger:glob does not dynamically load on background read_file calls.' });
    equal(noteOut.isError, false);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name: 'mcp_maga-anchors_maga-anchors_memory_note',
      args: { topic: 'host-quirks', text: 'Antigravity trigger:glob does not dynamically load on background read_file calls.' } }, toolResult: {
      output: noteOut.content[0].text } }, hookOpts);
    const topicFile = join(env.repoRoot, '.agents', 'memory', 'host-quirks.md');
    const indexFile = join(env.repoRoot, '.agents', 'memory', 'MEMORY.md');
    const journalFile = join(env.stateDir, 'memory-journal.jsonl');
    for (const [input, expected] of [[topicFile, true], [indexFile, true], [journalFile, true]]) equal(fs.existsSync(input), expected);
    match(fs.readFileSync(topicFile, 'utf8'), /trigger:glob/); match(fs.readFileSync(indexFile, 'utf8'), /host-quirks\.md/);
    const propOut = await handleToolCall('rule_propose', { target: '.agents/rules/reporting.md',
      diff: '- Keep user-facing report main prose free of file paths and layer codes.',
      why: 'Prevent completion reports from regressing into code-diff ledgers' });
    equal(propOut.isError, false);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name: 'mcp_maga-anchors_maga-anchors_rule_propose',
      args: { target: '.agents/rules/reporting.md', diff: '- Keep user-facing report main prose free of file paths and layer codes.',
      why: 'Prevent completion reports from regressing into code-diff ledgers' } }, toolResult: { output: propOut.content[0].text } }, hookOpts);
    equal(fs.existsSync(join(env.repoRoot, '.agents', 'rules', 'reporting.md')), false);
    equal(fs.readFileSync(agentsPath, 'utf8'), '# Repo Router\n- Core rule.\n');
    const proposalsRaw = fs.readFileSync(join(env.stateDir, 'rule-proposals.jsonl'), 'utf8').trim();
    const proposal = JSON.parse(proposalsRaw.split('\n')[0]); expectFields(proposal, { status: 'pending', target: '.agents/rules/reporting.md' });
    equal(proposal.cid, cid);
  } finally { env.cleanup(); }
});

test('AC3: Why-Pin removal guard blocks deleting pinned clauses unless moved to a child rule or explicitly retired, while preserving .agents/locks.json', () => {
  const env = makeTempEnv(), cid = '19eaac64-adc7-4d78-948c-de56e6057436';
  const hookOpts = { antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir,
    prefsFile: env.prefsFile };
  try {
    const agentsPath = join(env.repoRoot, 'AGENTS.md');
    const pinnedLine = '- Keep the main report body free of file paths and layer codes. <!-- why: 2026-12-08 cid:19eaac64 reporting-redline -->';
    fs.writeFileSync(agentsPath, `# Router\n${pinnedLine}\n`);
    const blocked = evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name: 'write_file', args: {
      Path: agentsPath, Content: '# Router\n- Short summary.\n' } } }, hookOpts);
    equal(blocked.decision, 'force_ask'); match(blocked.reason, /reporting-redline|2026-12-08/); ensureDir(join(env.repoRoot, '.agents', 'rules'));
    fs.writeFileSync(join(env.repoRoot, '.agents', 'rules', 'reporting.md'), `---\ntrigger: model_decision\ndescription: Reporting style\n---\n${pinnedLine}\n`);
    const movedAllow = evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name: 'write_file', args: {
      Path: agentsPath, Content: '# Router\n- See .agents/rules/reporting.md.\n' } } }, hookOpts);
    equal(movedAllow.decision, 'allow');
    writeJson(join(env.repoRoot, '.agents', 'locks.json'), { paramLocks: [{ key: 'LR', expected: '1e-4', quote: 'frozen LR' }] });
    const lockHit = evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name: 'run_command', args: {
      CommandLine: 'python train.py --lr 5e-3' } } }, hookOpts);
    equal(lockHit.decision, 'force_ask'); match(lockHit.reason, /frozen LR/);
  } finally { env.cleanup(); }
});

test('AC4: memory-rules-service RPC lifecycle covers plugin sync, status, 3-layer guidelines save/undo/dismiss, and handoff model guardrails', async () => {
  const env = makeTempEnv(), cid = '5f92a7b1-2345-4c8d-9abc-1234567890ef', pluginsDir = join(env.root, 'plugins');
  const homeDir = join(env.root, 'home'); ensureDir(join(homeDir, '.gemini'));
  fs.writeFileSync(join(homeDir, '.gemini', 'AGENTS.md'), '# Global Kernel\n- Stay concise.\n');
  fs.writeFileSync(join(env.repoRoot, 'AGENTS.md'), '# Repo Router\n- Keep L0 isomorphic.\n');
  const svcOpts = { homeDir, antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir,
    prefsFile: env.prefsFile, pluginsDir, now: Date.parse('2026-12-14T12:00:00.000Z') };
  const hookOpts = { antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir,
    prefsFile: env.prefsFile, now: svcOpts.now };
  try {
    const syncOn = syncAnchorsPlugin({ remove: false }, svcOpts); expectFields(syncOn, { ok: true, installed: true });
    const syncOff = await handleAnchorsRpc('anchors.plugin.sync', { remove: true }, svcOpts); expectFields(syncOff, { ok: true, installed: false });
    syncAnchorsPlugin({ remove: false }, svcOpts); writeCheckpointTranscript(env.brainDir, cid, 3);
    const ancOut = await handleToolCall('anchor', { kind: 'veto', text: 'Keep core/shared zero-plugin.' });
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name: 'mcp_maga-anchors_maga-anchors_anchor', args: {
      kind: 'veto', text: 'Keep core/shared zero-plugin.' } }, toolResult: { output: ancOut.content[0].text } }, hookOpts);
    const noteOut = await handleToolCall('memory_note', { topic: 'build-tips', text: 'Run npm run build:hooks after core/shared edits.' });
    const parsedNote = JSON.parse(noteOut.content[0].text);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name: 'mcp_maga-anchors_maga-anchors_memory_note',
      args: { topic: 'build-tips', text: 'Run npm run build:hooks after core/shared edits.' } }, toolResult: { output: noteOut.content[0].text } }, hookOpts);
    const prop1Out = await handleToolCall('rule_propose', { target: '.agents/rules/reporting.md',
      diff: '+ - Lead completion summaries with user-visible behavior.', why: 'Keep user summaries outcome-first' });
    const parsedProp1 = JSON.parse(prop1Out.content[0].text);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name: 'mcp_maga-anchors_maga-anchors_rule_propose',
      args: { target: '.agents/rules/reporting.md', diff: '+ - Lead completion summaries with user-visible behavior.',
      why: 'Keep user summaries outcome-first' } }, toolResult: { output: prop1Out.content[0].text } }, hookOpts);
    const prop2Out = await handleToolCall('rule_propose', { target: '.agents/rules/testing.md', diff: '- Keep unit tests pure in-memory.',
      why: 'Avoid child processes in unit tier' });
    const parsedProp2 = JSON.parse(prop2Out.content[0].text);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: env.repoRoot, toolCall: { name: 'mcp_maga-anchors_maga-anchors_rule_propose',
      args: { target: '.agents/rules/testing.md', diff: '- Keep unit tests pure in-memory.', why: 'Avoid child processes in unit tier' } }, toolResult: {
      output: prop2Out.content[0].text } }, hookOpts);
    const status = getAnchorsStatus({ cascadeId: cid, repoRoot: env.repoRoot }, svcOpts);
    expectFields(status, { ok: true, pluginInstalled: true, compactionCount: 3, handoffRecommended: true }); equal(status.sessionAnchors.length, 1);
    equal(status.sessionAnchors[0].kind, 'veto'); equal(status.pendingProposals.length, 2); equal(status.recentMemoryNote?.noteId, parsedNote.noteId);
    const saveRes = await handleWorkingGuidelinesRpc('studio.guidelines.save', { proposalId: parsedProp1.proposalId, cascadeId: cid, repoRoot: env.repoRoot },
      svcOpts);
    equal(saveRes.ok, true);
    const reportingRulePath = join(env.repoRoot, '.agents', 'rules', 'reporting.md'); equal(fs.existsSync(reportingRulePath), true);
    const reportingContent = fs.readFileSync(reportingRulePath, 'utf8');
    for (const pattern of [/^---\ntrigger: model_decision\ndescription: Keep user summaries outcome-first\n---/,
      /- Lead completion summaries with user-visible behavior\. <!-- why: 2026-12-14 cid:5f92a7b1 Keep user summaries outcome-first -->/]) match(reportingContent,
      pattern);
    const gl = await handleWorkingGuidelinesRpc('studio.guidelines.get', { cascadeId: cid, repoRoot: env.repoRoot }, svcOpts);
    equal(gl.ok, true); equal(gl.rootAgents.exists, true); equal(gl.onDemandRules.length, 1); equal(gl.onDemandRules[0].relPath, '.agents/rules/reporting.md');
    equal(gl.onDemandRules[0].trigger, 'model_decision'); expectFields(gl.memory, { exists: true, topicCount: 1 }); equal(gl.pendingProposals.length, 1);
    equal(gl.pendingProposals[0].proposalId, parsedProp2.proposalId);
    const disRes = await handleWorkingGuidelinesRpc('studio.guidelines.dismiss', { proposalId: parsedProp2.proposalId }, svcOpts);
    equal(disRes.ok, true); equal(getAnchorsStatus({ cascadeId: cid, repoRoot: env.repoRoot }, svcOpts).pendingCount, 0);
    const topicCardPath = join(env.repoRoot, '.agents', 'memory', 'build-tips.md');
    const memIndexPath = join(env.repoRoot, '.agents', 'memory', 'MEMORY.md'); equal(fs.existsSync(topicCardPath), true);
    const undoNote = await handleWorkingGuidelinesRpc('studio.guidelines.undo', { noteId: parsedNote.noteId, repoRoot: env.repoRoot }, svcOpts);
    expectFields(undoNote, { ok: true, kind: 'memory_note' }); equal(fs.existsSync(topicCardPath), false);
    doesNotMatch(fs.readFileSync(memIndexPath, 'utf8'), /build-tips\.md/);
    const undoProp = await handleWorkingGuidelinesRpc('studio.guidelines.undo', { proposalId: parsedProp1.proposalId, repoRoot: env.repoRoot }, svcOpts);
    expectFields(undoProp, { ok: true, kind: 'rule_proposal' }); equal(fs.existsSync(reportingRulePath), false);
    const promptReady = await createMilestoneHandoff({ cascadeId: cid, repoRoot: env.repoRoot, fromTitle: 'Unified Memory', userInitiated: true, promptOnly: true,
      lang: 'en' }, svcOpts);
    expectFields(promptReady, { ok: true, mode: 'prompt_ready', fallbackTitle: 'Unified Memory (cont.)' });
    match(promptReady.handoffPrompt, /Keep core\/shared zero-plugin/);
    const opusBlocked = await createMilestoneHandoff({ cascadeId: cid, repoRoot: env.repoRoot, userInitiated: true, model: 'claude-opus-5-5-high' }, { ...svcOpts,
      lsAddress: '127.0.0.1:43210', csrfToken: 'fake-csrf-token', fetchImpl: async () => ({ ok: true }) });
    deepEqual(opusBlocked, { ok: false, error: 'disallowed_top_level_opus_model' });
    const wirePayloads = [], newCid = '7a11b22c-3344-4556-8778-99aabbccddee';
    const proMapped = await createMilestoneHandoff({ cascadeId: cid, repoRoot: env.repoRoot, userInitiated: true, model: 'pro', archiveParent: true }, {
      ...svcOpts, lsAddress: '127.0.0.1:43210', csrfToken: 'fake-csrf-token', fetchImpl: async (url, init) => {
      wirePayloads.push({ url, body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ conversation: { id: newCid } }) };
    } });
    expectFields(proMapped, { ok: true, mode: 'created' }); equal(proMapped.newConversationId, newCid); equal(wirePayloads[0].body.model, 'gemini-4-neon-xhigh');
    equal(wirePayloads[1].body.annotations?.archived, true);
  } finally { env.cleanup(); }
});

test('Milestone HTTP handoff resolves Orchestrator families and latest direct planner, refusing Opus before fetch', async t => {
  const env = hookSandbox('handoff-model-');
  t.after(env.cleanup);
  const cid = '7a11b22c-3344-4556-8778-99aabbccddee';
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push([url, JSON.parse(init.body).model]);
    return { ok: true, json: async () => ({ conversation: { id: cid } }) };
  };
  const opts = { ...env, lsAddress: '127.0.0.1:43210', csrfToken: 'fixture' };
  const launch = model => createMilestoneHandoff({ cid, userInitiated: true, model }, { ...opts, fetchImpl });
  const expectModel = async (label, expected) => {
    equal((await launch(label)).mode, 'created', label);
    deepEqual(sent.splice(0), [['http://127.0.0.1:43210/product.v1.ConversationService/CreateConversation', expected]]);
  };
  for (const [label, expected] of [
    ['Orchestrator (Neon)', 'gemini-4-neon-xhigh'],
    ['gemini-pro-orchestrator-neon', 'gemini-4-neon-xhigh'],
    ['Orchestrator (Carbon)', 'gemini-4-carbon-xhigh'],
    ['gemini-pro-orchestrator-argon', 'gemini-4-argon-xhigh'],
    ['Orchestrator (Hydrogen)', 'gemini-4-hydrogen-tiered-xhigh'],
    ['Orchestrator', 'gemini-4-neon-xhigh'],
  ]) await expectModel(label, expected);

  const refused = { ok: false, error: 'disallowed_top_level_opus_model' };
  deepEqual(await launch('Orchestrator (Claude Opus)'), refused);
  writeCheckpointTranscript(env.brainDir, cid);
  const file = join(env.brainDir, cid, '.system_generated', 'logs', 'transcript_full.jsonl');
  const appendRow = row => fs.appendFileSync(file, JSON.stringify(row) + '\n');
  const planner = (model, tool_calls) => appendRow({ type: 'PLANNER_RESPONSE', model, ...(tool_calls ? { tool_calls } : {}) });
  // Higher-tier executor (Hydrogen XHigh) & equal-tier executor (Hydrogen High) must NOT hijack Neon High planner.
  planner('gemini-4-neon-high', [{ name: 'exit_plan_mode' }]);
  appendRow({ type: 'SYSTEM_MESSAGE', content: 'Plan mode is off: this turn runs on the execution model.' });
  planner('gemini-4-hydrogen-tiered-xhigh');
  planner('gemini-4-hydrogen-tiered-high');
  planner('gemini-pro-orchestrator');
  await expectModel('gemini-pro-coordinator', 'gemini-4-neon-high');
  await expectModel('Orchestrator', 'gemini-4-neon-high');
  await expectModel('Orchestrator (Carbon)', 'gemini-4-carbon-xhigh');
  // Tool-call-only transitions (no SYSTEM_MESSAGE rows) must also advance phase to exec/plan.
  planner('gemini-4-neon-high', [{ name: 'exit_plan_mode' }]);
  planner('gemini-4-hydrogen-tiered-xhigh');
  await expectModel('gemini-pro-coordinator', 'gemini-4-neon-high');
  planner('gemini-4-hydrogen-tiered-xhigh', [{ name: 'enter_plan_mode' }]);
  planner('gemini-4-argon-high', [{ name: 'exit_plan_mode' }]);
  planner('gemini-4-neon-xhigh');
  await expectModel('Orchestrator', 'gemini-4-argon-high');
  // Returning to Plan mode via SYSTEM_MESSAGE updates planner identity; subsequent executor turns stay ignored.
  appendRow({ type: 'SYSTEM_MESSAGE', content: '[plan review] Plan mode is on: this turn runs on the planning model.' });
  planner('gemini-4-carbon-high', [{ name: 'exit_plan_mode' }]);
  appendRow({ type: 'SYSTEM_MESSAGE', content: 'Plan mode is off: this turn runs on the execution model.' });
  planner('gemini-4-neon-xhigh');
  await expectModel('gemini-pro-coordinator', 'gemini-4-carbon-high');
  await expectModel('Orchestrator (Carbon)', 'gemini-4-carbon-high');
  // Opus planner followed by Neon executor still refuses top-level Opus handoff.
  appendRow({ type: 'SYSTEM_MESSAGE', content: 'Plan mode is on: this turn runs on the planning model.' });
  planner('claude-opus-5-5-high');
  appendRow({ type: 'SYSTEM_MESSAGE', content: 'Plan mode is off: this turn runs on the execution model.' });
  planner('gemini-4-neon-high');
  deepEqual(await launch('gemini-pro-orchestrator'), refused);
  deepEqual(sent, []);
});

test('AC5: wt:new creates cross-worktree .agents/{rules,memory} symlinks/junctions sharing live edits, and wt:clean removes worktrees without touching mainRoot files',
  async () => {
  const env = makeTempEnv(), mainRepo = join(env.root, 'wt-main-repo'), convWtDir = join(env.stateDir, 'conv-worktrees');
  ensureDir(mainRepo); ensureDir(convWtDir);
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: mainRepo }); execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: mainRepo }); fs.writeFileSync(join(mainRepo, 'README.md'), '# Main Repo\n');
    execFileSync('git', ['add', 'README.md'], { cwd: mainRepo }); execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: mainRepo });
    const mainRulesDir = join(mainRepo, '.agents', 'rules'), mainMemDir = join(mainRepo, '.agents', 'memory'); ensureDir(mainRulesDir); ensureDir(mainMemDir);
    fs.writeFileSync(join(mainRulesDir, 'ui.md'), '---\ntrigger: glob\nglobs: ["desktop/modules/**"]\n---\n- Pure DOM only.\n');
    fs.writeFileSync(join(mainMemDir, 'MEMORY.md'), '- [gotchas](.agents/memory/gotchas.md)\n');
    fs.writeFileSync(join(mainMemDir, 'gotchas.md'), '- [2026-12-14] Keep symlinks untracked.\n');
    const created = await createRepoWorktreeAsync(mainRepo, { type: 'feat', slug: 'shared-rule-tree', allowUnregistered: true, convWtDir });
    equal(created.ok, true, `createRepoWorktreeAsync failed: ${JSON.stringify(created)}`);
    const wtPath = created.worktreePath, wtRulesDir = join(wtPath, '.agents', 'rules');
    const wtMemDir = join(wtPath, '.agents', 'memory'); equal(fs.lstatSync(wtRulesDir).isSymbolicLink(), true);
    equal(fs.lstatSync(wtMemDir).isSymbolicLink(), true); fs.writeFileSync(join(wtRulesDir, 'from-wt.md'), '- Shared rule authored from worktree.\n');
    equal(fs.readFileSync(join(mainRulesDir, 'from-wt.md'), 'utf8'), '- Shared rule authored from worktree.\n');
    fs.appendFileSync(join(mainMemDir, 'MEMORY.md'), '- [perf](.agents/memory/perf.md)\n', 'utf8');
    match(fs.readFileSync(join(wtMemDir, 'MEMORY.md'), 'utf8'), /perf\.md/);
    equal(execFileSync('git', ['status', '--porcelain'], { cwd: mainRepo, encoding: 'utf8' }).trim(), '');
    equal(execFileSync('git', ['status', '--porcelain'], { cwd: wtPath, encoding: 'utf8' }).trim(), '');
    const removed = await removeRepoWorktreeAsync(mainRepo, { worktreePath: wtPath, deleteBranch: true, allowUnregistered: true, convWtDir });
    equal(removed.ok, true, `removeRepoWorktreeAsync failed: ${JSON.stringify(removed)}`); equal(fs.existsSync(wtPath), false);
    match(fs.readFileSync(join(mainRulesDir, 'ui.md'), 'utf8'), /Pure DOM only/);
    equal(fs.readFileSync(join(mainRulesDir, 'from-wt.md'), 'utf8'), '- Shared rule authored from worktree.\n');
    match(fs.readFileSync(join(mainMemDir, 'MEMORY.md'), 'utf8'), /perf\.md/);
    match(fs.readFileSync(join(mainMemDir, 'gotchas.md'), 'utf8'), /Keep symlinks untracked/);
  } finally { env.cleanup(); }
});

test('anchor-guard.mjs CLI & fast paths run cleanly with zero node:sqlite loads on PreToolUse / PostToolUse / Stop', (t) => {
  const tmp = makeTempDir(t, 'agy-anchor-lazy-'), pluginRoot = join(tmp, 'maga-anchors');
  const hooksDir = join(pluginRoot, 'hooks'), libDir = join(hooksDir, 'lib'), mcpDir = join(pluginRoot, 'mcp');
  const stateDir = join(tmp, 'state'), pluginDataDir = join(tmp, 'plugin-data'); ensureDir(libDir); ensureDir(mcpDir); ensureDir(stateDir);
  ensureDir(pluginDataDir);
  const srcPluginDir = join(REPO, 'studio', 'plugin', 'maga-anchors');
  fs.copyFileSync(join(srcPluginDir, 'hooks', 'anchor-guard.mjs'), join(hooksDir, 'anchor-guard.mjs'));
  fs.copyFileSync(join(srcPluginDir, 'hooks', 'lib', 'anchor-paths.mjs'), join(libDir, 'anchor-paths.mjs'));
  fs.copyFileSync(join(srcPluginDir, 'hooks', 'lib', 'core.gen.mjs'), join(libDir, 'core.gen.mjs'));
  fs.copyFileSync(join(srcPluginDir, 'hooks', 'lib', 'reanchor.mjs'), join(libDir, 'reanchor.mjs'));
  fs.copyFileSync(join(srcPluginDir, 'hooks', 'lib', 'rule-guard.mjs'), join(libDir, 'rule-guard.mjs'));
  fs.copyFileSync(join(srcPluginDir, 'mcp', 'anchors-mcp-server.mjs'), join(mcpDir, 'anchors-mcp-server.mjs'));
  const env = { ...process.env, ANTI_CLAUDE_STATE_DIR: stateDir, PLUGIN_DATA: pluginDataDir, ANTI_CLAUDE_CONVERSATIONS_DIR: join(tmp, 'conversations'),
    ANTI_CLAUDE_BRAIN_DIR: join(tmp, 'brain') };
  const runHook = (payload) => JSON.parse(execFileSync(process.execPath, [join(hooksDir, 'anchor-guard.mjs')], { input: JSON.stringify(payload), env,
    encoding: 'utf8' }).trim());
  deepEqual(runHook({ hookEventName: 'PreToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'read_file', args: { Path: join(tmp, 'a.txt') } } }),
    { decision: 'allow' });
  deepEqual(runHook({ hookEventName: 'PreToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'edit_file', args: { Path: join(tmp, 'a.txt') } } }),
    { decision: 'allow' });
  deepEqual(runHook({ hookEventName: 'PreToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'run_command', args: { CommandLine: 'echo ok',
    Cwd: tmp } } }), { decision: 'allow' });
  deepEqual(runHook({ hookEventName: 'PostToolUse', conversationId: 'conv_lazy_1', cwd: tmp, toolCall: { name: 'edit_file', args: { Path: join(tmp, 'a.txt') } },
    toolResult: { output: 'ok' } }), {});
  deepEqual(runHook({ hookEventName: 'Stop', conversationId: 'conv_lazy_1' }), {});
  const sqliteUrl = pathToFileURL(join(REPO, 'core', 'shared', 'sqlite.mjs')).href;
  const guardUrl = pathToFileURL(join(REPO, 'studio', 'plugin', 'maga-anchors', 'hooks', 'anchor-guard.mjs')).href;
  const compactUrl = pathToFileURL(join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'hooks', 'compact-check.mjs')).href;
  const sqliteCheck = execFileSync(process.execPath, ['--input-type=module', '-e', `import { getDatabaseSync, inspectSqliteFiles } from ${JSON.stringify(
    sqliteUrl)};
       import { evaluateLocksPreToolUse, evaluateHookEvent } from ${JSON.stringify(
    guardUrl)};
       import { evaluateCompactHookEvent, readConversationContextSnapshot } from ${JSON.stringify(
    compactUrl)};
       const opts = { stateDir: ${JSON.stringify(stateDir)}, pluginDataDir: ${JSON.stringify(pluginDataDir)}, conversationsDir: ${JSON.stringify(
    join(tmp, 'conversations'))} };
       inspectSqliteFiles(${JSON.stringify(join(tmp,
    'missing.db'))});
       evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', conversationId: 'conv_nosql_1', cwd: ${JSON.stringify(
    tmp)}, toolCall: { name: 'read_file', args: {} } }, opts);
       evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: 'conv_nosql_1', cwd: ${JSON.stringify(
    tmp)}, toolCall: { name: 'run_command', args: { CommandLine: 'echo ok' } }, toolResult: { output: 'ok' } }, opts);
       evaluateHookEvent({ hookEventName: 'Stop', conversationId: 'conv_nosql_1' }, opts);
       evaluateCompactHookEvent({ hookEventName: 'Stop', conversationId: 'conv_nosql_1', stopReason: 'TOOL_CALL' }, opts);
       readConversationContextSnapshot('conv_nosql_1', opts);
       const sqliteLoads = (process.moduleLoadList || []).filter((x) => /sqlite/i.test(x));
       console.log(JSON.stringify({ sqliteLoads, hasGetter: typeof getDatabaseSync === 'function' }));`],
    { encoding: 'utf8' }).trim();
  const parsedSqliteCheck = JSON.parse(sqliteCheck); expectFields(parsedSqliteCheck, { hasGetter: true, sqliteLoads: [] });
});

test('maga-anchors 3-tool matching handles prefixed MCP tool names, hooks.json matcher & plugin.json metadata', (t) => {
  const hooksCfg = readJson(join(REPO, 'studio', 'plugin', 'maga-anchors', 'hooks.json'));
  const postMatcher = hooksCfg['maga-anchors'].PostToolUse[0].matcher, matcherTokens = new Set(postMatcher.split('|'));
  for (const tool of ['anchor', 'memory_note', 'rule_propose']) {
    ok(matcherTokens.has(tool)); ok(matcherTokens.has(`mcp_maga-anchors_${tool}`)); ok(matcherTokens.has(`mcp_maga-anchors_maga-anchors_${tool}`));
    ok(matcherTokens.has(`default_api:mcp_maga-anchors_maga-anchors_${tool}`));
    ok(new RegExp(`^(?:${postMatcher})$`).test(`mcp_maga-anchors_maga-anchors_${tool}`));
  }
  const pluginJson = readJson(join(REPO, 'studio', 'plugin', 'maga-anchors', 'plugin.json'));
  doesNotMatch(pluginJson.description, /verbatim user-correction|CoT comprehension/i);
  for (const pattern of [/Three-tool unified session anchors/i, /\.agents\/locks\.json/]) match(pluginJson.description, pattern);
  equal(pluginJson.extensions?.['dev.agy-studio']?.pulse?.adoptionMetric?.toolName, 'anchor');
  const tmp = makeTempDir(t, 'agy-anchor-adopt-');
  const opts = { antigravityDir: tmp, stateDir: join(tmp, 'state'), pluginDataDir: join(tmp, 'plugin-data'), conversationsDir: join(tmp, 'conversations'),
    brainDir: join(tmp, 'brain'), now: 1796970000000 };
  evaluateAnchorHookEvent({ hookEventName: 'PostToolUse', conversationId: 'conv_adopt_prefixed_1', cwd: tmp, toolCall: { name: 'mcp_other-server_anchor', args: {
    kind: 'veto', text: 'Foreign server ignored' } }, toolResult: { output: '{"ok":true}' } }, opts);
  equal(fs.existsSync(join(opts.pluginDataDir, '_adoption.json')), false);
  evaluateAnchorHookEvent({ hookEventName: 'PostToolUse', conversationId: 'conv_adopt_prefixed_1', cwd: tmp, toolCall: {
    name: 'default_api:mcp_maga-anchors_maga-anchors_anchor', args: { kind: 'veto', text: 'Never bypass sibling worktree isolation.' } }, toolResult: {
    output: '{"ok":true,"anchorId":"anc-123","kind":"veto","text":"Never bypass sibling worktree isolation."}' } }, opts);
  const adoption = readJson(join(opts.pluginDataDir, '_adoption.json')); expectFields(adoption, { calls: 1, sessions: 1, toolName: 'anchor' });
  match(fs.readFileSync(join(opts.pluginDataDir, 'sessions', 'conv_adopt_prefixed_1.md'), 'utf8'), /sibling worktree isolation/);
});

test('anchors-mcp-server stdio & in-process tools/call pair cleanly with PostToolUse adoption & session anchor persistence', async (t) => {
  const tmp = makeTempDir(t, 'agy-anchor-mcp-adopt-'), agyDir = join(tmp, 'antigravity');
  const stateDir = join(agyDir, 'anti-claude'), pluginDataDir = join(agyDir, 'plugin_data', 'maga-anchors');
  const brainDir = join(agyDir, 'brain'), conversationsDir = join(agyDir, 'conversations'); ensureDir(stateDir); ensureDir(brainDir); ensureDir(conversationsDir);
  const now = 1796970500000;
  const recordArgs = { kind: 'dead_end', text: 'Setting rgba alpha on nested host layers compounds to ~99.4% opacity.' };
  const mcpResp = await dispatchJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'anchor', arguments: recordArgs } });
  const parsedToolRes = JSON.parse(mcpResp.result.content[0].text); equal(parsedToolRes.ok, true); match(parsedToolRes.anchorId, /^anc:[0-9a-f]+$/);
  const hookOpts = { antigravityDir: agyDir, stateDir, pluginDataDir, brainDir, conversationsDir, now: now + 500 };
  evaluateAnchorHookEvent({ hookEventName: 'PostToolUse', conversationId: 'conv_mcp_dedup_1', cwd: tmp, toolCall: { name: 'mcp_maga-anchors_maga-anchors_anchor',
    args: recordArgs }, toolResult: { output: JSON.stringify(parsedToolRes) } }, hookOpts);
  const adoptionPath = join(pluginDataDir, '_adoption.json'), adoption = readJson(adoptionPath); expectFields(adoption, { calls: 1, sessions: 1 });
  ok(adoption.sessionIds.includes('conv_mcp_dedup_1'));
  const mcpServerPath = join(REPO, 'studio', 'plugin', 'maga-anchors', 'mcp', 'anchors-mcp-server.mjs');
  const childOut = execFileSync(process.execPath, [mcpServerPath], { input: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'anchor',
    arguments: { kind: 'quant', text: 'Lock batch size to 32 for eval parity.' } } }) + '\n', encoding: 'utf8' }).trim();
  const childJson = JSON.parse(childOut); equal(childJson.id, 2); equal(JSON.parse(childJson.result.content[0].text).ok, true);
});

test('anchor-guard.mjs Stop hot path opens <cid>.db zero times', (t) => {
  const env = hookSandbox('anchor-single-db-'); t.after(env.cleanup);
  let opens = 0;
  let closes = 0;
  class CountingDatabaseSync extends DatabaseSync {
    constructor(...args) { opens += 1; super(...args); }
    close() { closes += 1; return super.close(); }
  }
  const parentCid = 'conv_anchor_parent_1'; createAnchorFixtureDb(env.conversationsDir, parentCid, { rootId: parentCid, checkpointCount: 3 });
  const baseOpts = { stateDir: env.stateDir, conversationsDir: env.conversationsDir, brainDir: env.brainDir, pluginDataDir: env.pluginDataDir,
    DatabaseSyncImpl: CountingDatabaseSync };
  const stopRes = evaluateAnchorHookEvent({ hookEventName: 'Stop', conversationId: parentCid }, baseOpts); deepEqual(stopRes, {}); equal(opens, 0);
  equal(closes, 0); equal(fs.existsSync(join(env.pluginDataDir, `${parentCid}.json`)), false);
  const childCid = 'conv_anchor_child_2';
  createAnchorFixtureDb(env.conversationsDir, childCid, { parentId: parentCid, rootId: parentCid, checkpointCount: 4 });
  deepEqual(evaluateAnchorHookEvent({ hookEventName: 'Stop', conversationId: childCid }, baseOpts), {}); equal(opens, 0); equal(closes, 0);
  equal(fs.existsSync(join(env.pluginDataDir, `${childCid}.json`)), false);
  deepEqual(evaluateAnchorHookEvent({ hookEventName: 'Stop', conversationId: childCid, isSubagent: true }, baseOpts), {});
  equal(opens, 0); equal(closes, 0);
});

test('Corpus replay: external scratch, notes, SSH config & research scripts incur zero anchor-guard popups', (t) => {
  const { dir: ssclRepo } = policyRepo(t);
  const stateDir = fixtureDir('maga-lfg-state-'), brainDir = join(stateDir, 'brain', '01441a38-test');
  const notesDir = join(stateDir, 'notes'), sshDir = join(stateDir, 'dot-ssh'); ensureDir(join(ssclRepo, '.agents'));
  ensureDir(join(brainDir, 'scratch', 'trackB_queue')); ensureDir(notesDir); ensureDir(sshDir);
  const privateVmPath = '/VM/' + 'testuser/sscl_tpami/code', privatePem = 'KeyPair-' + '3623.pem', privateIp = '10.' + '249.1.49';
  try {
    writeJson(join(ssclRepo, '.agents', 'locks.json'), { schema_version: 2, lockedFiles: [{ id: 'eval', path: 'scripts/eval_alpha_sweep.py',
      quote: 'Locked eval harness' }], tombstone_rules: [{ id: 'TS-002', scope: 'fvit_ovcoco', pattern: '(?:^|\\b)MAX_EPOCHS=(?!3\\b)\\d+',
      message: 'F-ViT OV-COCO locked to 3 epochs' }, { id: 'TS-013', scope: 'sanitization_and_shared_state',
      pattern: `${'/VM/' + '[A-Za-z0-9_.-]+/'}|${'KeyPair-' + '[A-Za-z0-9_-]+\\.pem'}`, message: 'Tracked files must not leak private cluster paths or keys' }] });
    deepEqual(evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', cwd: ssclRepo, artifactDirectoryPath: brainDir, toolCall: { name: 'write_file', args: {
      Path: join(brainDir, 'scratch', 'trackB_queue', '98b0_export.sh'), Content: `#!/usr/bin/env bash\nROOT=${privateVmPath}\nHOST=${privateIp}\n` } } }, {
      stateDir }), { decision: 'allow' });
    for (const target of [join(notesDir, '64NPU_manual.md'), join(sshDir, 'config')]) {
      deepEqual(evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', cwd: ssclRepo, toolCall: { name: 'write_file', args: { Path: target,
        Content: `IdentityFile ~/.ssh/${privatePem}\nHost ${privateIp}\n` } } }, { stateDir }), { decision: 'allow' });
    }
    deepEqual(evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', cwd: ssclRepo, toolCall: { name: 'run_command', args: {
      CommandLine: 'MAX_EPOCHS=30 bash run_ovdquo_coco.sh' } } }, { stateDir }), { decision: 'allow' });
    const commonKey = join(ssclRepo, '.git').replace(/\\/g, '/');
    const policyKey = process.platform === 'darwin' || process.platform === 'win32' ? commonKey.toLowerCase() : commonKey;
    writeJson(join(stateDir, 'git-workflow-policy.json'), { schema: 1, defaultMode: 'observe', projects: { [policyKey]: { mode: 'observe',
      profile: 'research-cluster', displayRoot: ssclRepo, commonDir: join(ssclRepo, '.git') } } });
    deepEqual(evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', cwd: ssclRepo, toolCall: { name: 'run_command', args: {
      CommandLine: 'MAX_EPOCHS=6 bash run_fvit_ovcoco.sh' } } }, { stateDir }), { decision: 'allow' });
    const pluginDataDir = join(stateDir, 'plugin-data'), cid = 'conv-consent-dedup-01';
    const evalAbs = join(ssclRepo, 'scripts', 'eval_alpha_sweep.py');
    const firstAsk = evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', conversationId: cid, cwd: ssclRepo, toolCall: { name: 'edit_file', args: {
      Path: evalAbs } } }, { stateDir, pluginDataDir, now: 1_000_000 });
    equal(firstAsk.decision, 'force_ask');
    evaluateAnchorHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: ssclRepo, toolCall: { name: 'edit_file', args: { Path: evalAbs } },
      toolResult: { output: 'OK', isError: false } }, { stateDir, pluginDataDir, now: 1_001_000 });
    deepEqual(evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', conversationId: cid, cwd: ssclRepo, toolCall: { name: 'edit_file', args: {
      Path: evalAbs } } }, { stateDir, pluginDataDir, now: 1_050_000 }), { decision: 'allow' });
    equal(evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', conversationId: cid, cwd: ssclRepo, toolCall: { name: 'edit_file', args: { Path: evalAbs } } }, {
      stateDir, pluginDataDir, now: 1_001_000 + 31 * 60 * 1000 }).decision, 'force_ask');
  } finally { fs.rmSync(ssclRepo, { recursive: true, force: true }); fs.rmSync(stateDir, { recursive: true, force: true }); }
});

test('saveWorkingGuideline blocks direct apply onto Git-tracked rule targets while permitting untracked local rules', async (t) => {
  const env = makeTempEnv();
  const { dir: repo, git: runGit } = policyRepo(t);
  const cid = '5a11b22c-3344-4556-8778-99aabbcc1122';
  const svcOpts = {
    homeDir: join(env.root, 'home'),
    antigravityDir: env.antigravityDir,
    stateDir: env.stateDir,
    pluginDataDir: env.pluginDataDir,
    brainDir: env.brainDir,
    prefsFile: env.prefsFile,
    now: Date.parse('2026-12-15T03:00:00.000Z'),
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
    ensureDir(join(repo, '.agents', 'rules'));
    fs.writeFileSync(join(repo, 'AGENTS.md'), '# Tracked Root\n', 'utf8');
    fs.writeFileSync(join(repo, '.agents', 'rules', 'ui-pure-dom.md'), '# Tracked UI Rule\n', 'utf8');
    runGit('add', 'AGENTS.md', '.agents/rules/ui-pure-dom.md');
    runGit('commit', '-m', 'track root and domain rules');

    for (const target of ['AGENTS.md', '.agents/rules/ui-pure-dom.md']) {
      const propOut = await handleToolCall('rule_propose', { target, diff: '- Do not dirty tracked main.', why: 'test tracked guard' });
      const parsed = JSON.parse(propOut.content[0].text);
      evaluateHookEvent({
        hookEventName: 'PostToolUse',
        conversationId: cid,
        cwd: repo,
        toolCall: { name: 'mcp_maga-anchors_maga-anchors_rule_propose', args: { target, diff: '- Do not dirty tracked main.', why: 'test tracked guard' } },
        toolResult: { output: propOut.content[0].text },
      }, hookOpts);
      const res = await handleWorkingGuidelinesRpc('studio.guidelines.save', { proposalId: parsed.proposalId, cascadeId: cid, repoRoot: repo }, svcOpts);
      equal(res.ok, false, `expected tracked target '${target}' to be rejected`);
      equal(res.error, 'tracked_rule_target_forbidden');
    }

    equal(fs.readFileSync(join(repo, 'AGENTS.md'), 'utf8'), '# Tracked Root\n');
    equal(fs.readFileSync(join(repo, '.agents', 'rules', 'ui-pure-dom.md'), 'utf8'), '# Tracked UI Rule\n');
    equal(runGit('status', '--porcelain').trim(), '');
    const statusAfterReject = getAnchorsStatus({ cascadeId: cid, repoRoot: repo }, svcOpts);
    equal(statusAfterReject.pendingProposals.length, 2, 'rejected tracked proposals must remain pending');

    if (process.platform === 'darwin' || process.platform === 'win32') {
      const mixedCaseRes = await handleWorkingGuidelinesRpc('studio.guidelines.save', {
        target: '.agents/rules/UI-Pure-Dom.md',
        diff: '- Must not bypass tracked guard via case mismatch.',
        why: 'case-insensitive fs guard',
        cascadeId: cid,
        repoRoot: repo,
      }, svcOpts);
      equal(mixedCaseRes.ok, false, 'case-mismatched tracked target must be rejected on case-insensitive filesystems');
      equal(mixedCaseRes.error, 'tracked_rule_target_forbidden');
      equal(fs.readFileSync(join(repo, '.agents', 'rules', 'ui-pure-dom.md'), 'utf8'), '# Tracked UI Rule\n');
    }

    const localTarget = '.agents/rules/local-notes.md';
    const localProp = await handleToolCall('rule_propose', { target: localTarget, diff: '- Keep personal workflow notes local.', why: 'local workflow' });
    const parsedLocal = JSON.parse(localProp.content[0].text);
    evaluateHookEvent({
      hookEventName: 'PostToolUse',
      conversationId: cid,
      cwd: repo,
      toolCall: { name: 'mcp_maga-anchors_maga-anchors_rule_propose', args: { target: localTarget, diff: '- Keep personal workflow notes local.', why: 'local workflow' } },
      toolResult: { output: localProp.content[0].text },
    }, hookOpts);
    const localRes = await handleWorkingGuidelinesRpc('studio.guidelines.save', { proposalId: parsedLocal.proposalId, cascadeId: cid, repoRoot: repo }, svcOpts);
    expectFields(localRes, { ok: true, status: 'applied', target: localTarget });
    match(fs.readFileSync(join(repo, '.agents', 'rules', 'local-notes.md'), 'utf8'), /Keep personal workflow notes local/);
  } finally {
    env.cleanup();
  }
});

test('memory_note deduplicates MEMORY.md by canonical topic/path preserving descriptions, and undo removes only exact topic links', async () => {
  const env = makeTempEnv();
  const cid = '5a11b22c-3344-4556-8778-99aabbcc3344';
  const hookOpts = {
    antigravityDir: env.antigravityDir,
    stateDir: env.stateDir,
    pluginDataDir: env.pluginDataDir,
    brainDir: env.brainDir,
    prefsFile: env.prefsFile,
    now: Date.parse('2026-12-15T03:05:00.000Z'),
  };
  const svcOpts = { ...hookOpts, homeDir: join(env.root, 'home') };
  try {
    const memDir = join(env.repoRoot, '.agents', 'memory');
    const indexPath = join(memDir, 'MEMORY.md');
    ensureDir(memDir);
    fs.writeFileSync(indexPath, [
      '- [host-quirks](.agents/memory/host-quirks.md) — Antigravity 2.40.0 quirks',
      '- [build-cache](.agents/memory/build-cache.md) — Build cache guide',
      '- [host-quirks](.agents/memory/host-quirks.md)',
    ].join('\n') + '\n', 'utf8');

    const note1 = await handleToolCall('memory_note', { topic: 'host-quirks', text: 'Verified fresh quirk note.' });
    evaluateHookEvent({
      hookEventName: 'PostToolUse',
      conversationId: cid,
      cwd: env.repoRoot,
      toolCall: { name: 'mcp_maga-anchors_maga-anchors_memory_note', args: { topic: 'host-quirks', text: 'Verified fresh quirk note.' } },
      toolResult: { output: note1.content[0].text },
    }, hookOpts);

    const after1 = fs.readFileSync(indexPath, 'utf8').trim().split('\n');
    const hostLines = after1.filter((l) => l.includes('host-quirks.md'));
    equal(hostLines.length, 1, `expected single deduplicated host-quirks line, got: ${JSON.stringify(after1)}`);
    match(hostLines[0], /Antigravity 2\.40\.0 quirks/);

    const note2 = await handleToolCall('memory_note', { topic: 'cache', text: 'Short cache note.' });
    const parsed2 = JSON.parse(note2.content[0].text);
    evaluateHookEvent({
      hookEventName: 'PostToolUse',
      conversationId: cid,
      cwd: env.repoRoot,
      toolCall: { name: 'mcp_maga-anchors_maga-anchors_memory_note', args: { topic: 'cache', text: 'Short cache note.' } },
      toolResult: { output: note2.content[0].text },
    }, hookOpts);

    const undoRes = await handleWorkingGuidelinesRpc('studio.guidelines.undo', { noteId: parsed2.noteId, repoRoot: env.repoRoot }, svcOpts);
    expectFields(undoRes, { ok: true, kind: 'memory_note', undone: true });
    const afterUndo = fs.readFileSync(indexPath, 'utf8');
    doesNotMatch(afterUndo, /\(\.agents\/memory\/cache\.md\)/);
    match(afterUndo, /\(\.agents\/memory\/build-cache\.md\)/, 'undo of cache must not remove build-cache.md');
    match(afterUndo, /Antigravity 2\.40\.0 quirks/);
  } finally {
    env.cleanup();
  }
});

test('Why-Pin guard in a linked worktree evaluates branch-effective rules without letting stale main copies mask removals', (t) => {
  const env = makeTempEnv();
  const { dir: repo, git: runGit } = policyRepo(t);
  const wtDir = join(env.root, 'wt-whypin');
  const cid = '5a11b22c-3344-4556-8778-99aabbcc5566';
  const hookOpts = {
    antigravityDir: env.antigravityDir,
    stateDir: env.stateDir,
    pluginDataDir: env.pluginDataDir,
    brainDir: env.brainDir,
    prefsFile: env.prefsFile,
  };
  try {
    ensureDir(join(repo, '.agents', 'rules'));
    const pinned = '- Never bypass Pure-DOM ratchet. <!-- why: 2026-12-08 pure-dom-branch-pin -->\n';
    fs.writeFileSync(join(repo, '.agents', 'rules', 'ui-pure-dom.md'), `# UI Rules\n${pinned}`, 'utf8');
    runGit('add', '.agents/rules/ui-pure-dom.md');
    runGit('commit', '-m', 'track ui rule with why-pin');
    runGit('worktree', 'add', '-b', 'feat/whypin-check', wtDir, 'main');

    const wtRulePath = join(wtDir, '.agents', 'rules', 'ui-pure-dom.md');
    const res = evaluateHookEvent({
      hookEventName: 'PreToolUse',
      conversationId: cid,
      cwd: wtDir,
      toolCall: { name: 'write_file', args: { Path: wtRulePath, Content: '# UI Rules\n- Relaxed.\n' } },
    }, hookOpts);
    equal(res.decision, 'force_ask', 'deleting a pinned rule in a linked worktree must trigger force_ask despite unchanged main copy');
    match(res.reason, /pure-dom-branch-pin|2026-12-08/);
  } finally {
    try { runGit('worktree', 'remove', '--force', wtDir); } catch {}
    env.cleanup();
  }
});

test('Path rules deduplicate identically across linked worktrees and reset cleanly after compaction checkpoints', (t) => {
  const env = makeTempEnv();
  const { dir: repo, git: runGit } = policyRepo(t);
  const wtA = join(env.root, 'wt-rule-a'), wtB = join(env.root, 'wt-rule-b');
  const cid = '7b22c33d-4455-4667-8899-aabbccddeeff';
  const hookOpts = {
    antigravityDir: env.antigravityDir, stateDir: env.stateDir,
    pluginDataDir: env.pluginDataDir, brainDir: env.brainDir, prefsFile: env.prefsFile,
  };
  try {
    ensureDir(join(repo, '.agents', 'rules'));
    ensureDir(join(repo, 'src'));
    const ruleBody = '---\ntrigger: model_decision\npaths:\n  - src/**\n---\n# Src Rule\n- Keep src pure.\n';
    fs.writeFileSync(join(repo, '.agents', 'rules', 'src-rule.md'), ruleBody, 'utf8');
    fs.writeFileSync(join(repo, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    runGit('add', '.agents/rules/src-rule.md', 'src/a.mjs');
    runGit('commit', '-m', 'add src path rule');
    runGit('worktree', 'add', '-b', 'feat/rule-a', wtA, 'main');
    runGit('worktree', 'add', '-b', 'feat/rule-b', wtB, 'main');

    const editEvent = (wt) => ({
      hookEventName: 'PostToolUse', conversationId: cid, cwd: wt,
      toolCall: { name: 'edit_file', args: { Path: join(wt, 'src', 'a.mjs'), Target: '1', Replacement: '2' } },
      toolResult: { ok: true },
    });

    // Worktree A edit queues rule once.
    evaluateHookEvent(editEvent(wtA), hookOpts);
    const pre1 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: wtA }, hookOpts);
    equal(pre1.injectSteps?.length, 1);
    match(pre1.injectSteps[0].systemMessage.systemMessage, /Keep src pure/);

    // Identical rule in sibling Worktree B must NOT re-inject in the same compaction epoch.
    evaluateHookEvent(editEvent(wtB), hookOpts);
    const pre2 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: wtB }, hookOpts);
    equal(Boolean(pre2.injectSteps?.length), false);

    // Divergent branch rule content in Worktree B DOES attach.
    fs.writeFileSync(join(wtB, '.agents', 'rules', 'src-rule.md'), `${ruleBody}- Branch extra rule.\n`, 'utf8');
    evaluateHookEvent(editEvent(wtB), hookOpts);
    const pre3 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: wtB }, hookOpts);
    equal(pre3.injectSteps?.length, 1);
    match(pre3.injectSteps[0].systemMessage.systemMessage, /Branch extra rule/);

    // Compaction checkpoint resets attachedPathRules so subsequent edits re-attach cleanly.
    writeCheckpointTranscript(env.brainDir, cid, 1);
    evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: wtA }, hookOpts);
    evaluateHookEvent(editEvent(wtA), hookOpts);
    const pre4 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: wtA }, hookOpts);
    equal(pre4.injectSteps?.length, 1);
    match(pre4.injectSteps[0].systemMessage.systemMessage, /Keep src pure/);
  } finally {
    try { runGit('worktree', 'remove', '--force', wtA); } catch {}
    try { runGit('worktree', 'remove', '--force', wtB); } catch {}
    env.cleanup();
  }
});

test('Reanchor and handoff prioritize veto>quant>dead_end, pack shorter anchors past over-budget items, and truncate lone huge anchor', async () => {
  const env = makeTempEnv(), cid = '8e33d44e-5566-4778-99aa-bbccddeeff01';
  const hookOpts = { antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir, prefsFile: env.prefsFile };
  const svcOpts = { ...hookOpts, homeDir: join(env.root, 'home') };
  try {
    const sessionsDir = join(env.pluginDataDir, 'sessions');
    ensureDir(sessionsDir);
    const longVeto = 'VETO_BIG ' + 'A'.repeat(2150);
    const shortQuant = 'QUANT_FIT_LOCK=32';
    const shortDeadEnd = 'DEAD_END_FIT_SKIP_WS';
    const shortVeto = 'VETO_FIT_NEVER_FORCE_PUSH';
    fs.writeFileSync(
      join(sessionsDir, `${cid}.md`),
      [
        '<!-- repo: abcdef123456 -->',
        `- [dead_end] ${shortDeadEnd} <!-- id:anc:1 ts:1000 -->`,
        `- [veto] ${longVeto} <!-- id:anc:2 ts:1001 -->`,
        `- [quant] ${shortQuant} <!-- id:anc:3 ts:1002 -->`,
        `- [veto] ${shortVeto} <!-- id:anc:4 ts:1003 -->`,
      ].join('\n') + '\n',
      'utf8'
    );
    writeCheckpointTranscript(env.brainDir, cid, 1);

    const pre = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: env.repoRoot }, hookOpts);
    equal(pre.injectSteps?.length, 1);
    const reanchorText = pre.injectSteps[0].systemMessage.systemMessage;
    match(reanchorText, /VETO_FIT_NEVER_FORCE_PUSH/);
    match(reanchorText, /QUANT_FIT_LOCK=32/);
    match(reanchorText, /DEAD_END_FIT_SKIP_WS/);
    ok(reanchorText.indexOf('VETO_FIT_NEVER_FORCE_PUSH') < reanchorText.indexOf('QUANT_FIT_LOCK=32'));
    ok(reanchorText.indexOf('QUANT_FIT_LOCK=32') < reanchorText.indexOf('DEAD_END_FIT_SKIP_WS'));

    const handoff = await createMilestoneHandoff({ cascadeId: cid, repoRoot: env.repoRoot, userInitiated: true, promptOnly: true }, svcOpts);
    equal(handoff.ok, true);
    match(handoff.handoffPrompt, /VETO_FIT_NEVER_FORCE_PUSH/);
    match(handoff.handoffPrompt, /QUANT_FIT_LOCK=32/);
    ok(handoff.handoffPrompt.indexOf('VETO_FIT_NEVER_FORCE_PUSH') < handoff.handoffPrompt.indexOf('QUANT_FIT_LOCK=32'));

    // Lone oversized anchor truncates cleanly instead of emitting an empty header.
    const cidLone = '8e33d44e-5566-4778-99aa-bbccddeeff02';
    fs.writeFileSync(join(sessionsDir, `${cidLone}.md`), `<!-- repo: none -->\n- [veto] LONE_BIG_${'Z'.repeat(2600)} <!-- id:anc:9 ts:2000 -->\n`, 'utf8');
    writeCheckpointTranscript(env.brainDir, cidLone, 1);
    const preLone = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidLone, cwd: env.repoRoot }, hookOpts);
    equal(preLone.injectSteps?.length, 1);
    const loneMsg = preLone.injectSteps[0].systemMessage.systemMessage;
    match(loneMsg, /- \[veto\] LONE_BIG_Z+…$/);
    ok(loneMsg.length <= 2200);
  } finally { env.cleanup(); }
});

test('Reanchor and readCompactionCount ignore incomplete checkpoints, detect unindexed checkpoints past 512 KiB, and retry after transient read errors', async () => {
  const env = makeTempEnv(), cid = '9f44e55f-6677-4889-aabb-ccddeeff0011';
  const hookOpts = { antigravityDir: env.antigravityDir, stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir, prefsFile: env.prefsFile };
  const svcOpts = { ...hookOpts, homeDir: join(env.root, 'home') };
  try {
    const sessionsDir = join(env.pluginDataDir, 'sessions');
    const logDir = join(env.brainDir, cid, '.system_generated', 'logs');
    ensureDir(sessionsDir); ensureDir(logDir);
    const anchorFile = join(sessionsDir, `${cid}.md`);
    fs.writeFileSync(anchorFile, '<!-- repo: none -->\n- [veto] Keep strict checkpoint filtering. <!-- id:anc:10 ts:1000 -->\n', 'utf8');

    const txPath = join(logDir, 'transcript_full.jsonl');
    const cp1 = JSON.stringify({ source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE', created_at: '2026-12-16T01:00:00Z', content: 'Compaction #1' });
    const cpPending = JSON.stringify({ source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'RUNNING', created_at: '2026-12-16T01:05:00Z', content: 'Pending compaction' });
    fs.writeFileSync(txPath, `${cp1}\n${cpPending}\n`, 'utf8');

    equal(getAnchorsStatus({ cascadeId: cid, repoRoot: env.repoRoot }, svcOpts).compactionCount, 1);
    const handoff1 = await createMilestoneHandoff({ cascadeId: cid, repoRoot: env.repoRoot, userInitiated: true, promptOnly: true }, svcOpts);
    match(handoff1.handoffPrompt, /Compaction #1/);
    doesNotMatch(handoff1.handoffPrompt, /Pending compaction/);

    // Transient unreadable anchor file must NOT advance checkpoint state so next invocation retries cleanly.
    const cidRetry = '9f44e55f-6677-4889-aabb-ccddeeff0012';
    const retryLogDir = join(env.brainDir, cidRetry, '.system_generated', 'logs');
    ensureDir(retryLogDir);
    writeCheckpointTranscript(env.brainDir, cidRetry, 1);
    const dirAsFile = join(sessionsDir, `${cidRetry}.md`);
    fs.mkdirSync(dirAsFile); // reading a directory throws EISDIR
    const failedTry = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidRetry, cwd: env.repoRoot }, hookOpts);
    equal(Boolean(failedTry.injectSteps?.length), false);
    fs.rmdirSync(dirAsFile);
    fs.writeFileSync(dirAsFile, '<!-- repo: none -->\n- [veto] Retry succeeded after transient read error. <!-- id:anc:11 ts:1000 -->\n', 'utf8');
    const recoveredTry = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidRetry, cwd: env.repoRoot }, hookOpts);
    equal(recoveredTry.injectSteps?.length, 1);
    match(recoveredTry.injectSteps[0].systemMessage.systemMessage, /Retry succeeded after transient read error/);

    // Compaction #1 re-anchors; then >512 KiB of padding pushes cp1 out of tail before unindexed cp2 arrives.
    const pre1 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: env.repoRoot }, hookOpts);
    equal(pre1.injectSteps?.length, 1);
    const padLine = JSON.stringify({ source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'P'.repeat(4000) });
    const padding = Array.from({ length: 150 }, () => padLine).join('\n');
    const cp2 = JSON.stringify({ source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE', created_at: '2026-12-16T02:00:00Z', content: 'Compaction #1' });
    fs.appendFileSync(txPath, `${padding}\n${cp2}\n`, 'utf8');
    const pre2 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: env.repoRoot }, hookOpts);
    equal(pre2.injectSteps?.length, 1);
    match(pre2.injectSteps[0].systemMessage.systemMessage, /Keep strict checkpoint filtering/);

    // Indexed checkpoint followed by a newer unindexed checkpoint in the same 512 KiB window must still advance once.
    const cidMixed = '9f44e55f-6677-4889-aabb-ccddeeff0013';
    const mixedLogDir = join(env.brainDir, cidMixed, '.system_generated', 'logs');
    ensureDir(mixedLogDir);
    fs.writeFileSync(join(sessionsDir, `${cidMixed}.md`), '<!-- repo: none -->\n- [veto] Mixed checkpoint anchor. <!-- id:anc:12 ts:1000 -->\n', 'utf8');
    const mixedTx = join(mixedLogDir, 'transcript_full.jsonl');
    fs.writeFileSync(mixedTx, `${JSON.stringify({ step_index: 42, source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE', created_at: '2026-12-16T03:00:00Z', content: 'Indexed cp 42' })}\n`, 'utf8');
    equal(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidMixed, cwd: env.repoRoot }, hookOpts).injectSteps?.length, 1);
    fs.appendFileSync(mixedTx, `${JSON.stringify({ source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE', created_at: '2026-12-16T03:10:00Z', content: 'Unindexed cp after 42' })}\n`, 'utf8');
    equal(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidMixed, cwd: env.repoRoot }, hookOpts).injectSteps?.length, 1);
    equal(Boolean(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidMixed, cwd: env.repoRoot }, hookOpts).injectSteps?.length), false);
  } finally { env.cleanup(); }
});

test('createMilestoneHandoff skips trailing interim wait/tool stubs, captures Recent User Ask, and reads stateDir fallback anchors', async () => {
  const env = makeTempEnv(), cid = 'af55f66a-7788-4990-bbcc-ddeeff001122';
  const fallbackAnchorDir = join(env.stateDir, 'anchors-data', 'sessions');
  const logDir = join(env.brainDir, cid, '.system_generated', 'logs');
  const svcOpts = {
    homeDir: join(env.root, 'home'), antigravityDir: env.antigravityDir, stateDir: env.stateDir,
    pluginDataDir: join(env.root, 'empty-plugin-data'), brainDir: env.brainDir, prefsFile: env.prefsFile,
  };
  try {
    ensureDir(fallbackAnchorDir); ensureDir(logDir);
    fs.writeFileSync(join(fallbackAnchorDir, `${cid}.md`), '<!-- repo: none -->\n- [veto] Fallback anchor path must be read by daemon. <!-- id:anc:20 ts:1000 -->\n', 'utf8');
    const rows = [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Please finish the compaction anti-drift fix without pushing to main.</USER_REQUEST>' },
      { step_index: 2, source: 'ASSISTANT', type: 'PLANNER_RESPONSE', status: 'DONE', content: '✅ 已完成核心锚点排序与续接过滤，剩余回归单测待收尾。\n\n- **已完成**：统一检查点状态过滤与锚点优先级。\n- **未完成**：尚未推送远端。' },
      { step_index: 3, source: 'ASSISTANT', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }], content: '正在运行全量测试。' },
      { step_index: 4, source: 'ASSISTANT', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待测试收尾。' },
    ];
    fs.writeFileSync(join(logDir, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const handoff = await createMilestoneHandoff({ cascadeId: cid, repoRoot: env.repoRoot, userInitiated: true, promptOnly: true }, svcOpts);
    equal(handoff.ok, true);
    match(handoff.handoffPrompt, /Fallback anchor path must be read by daemon/);
    match(handoff.handoffPrompt, /Recent User Ask:\nPlease finish the compaction anti-drift fix without pushing to main\./);
    match(handoff.handoffPrompt, /已完成核心锚点排序与续接过滤/);
    doesNotMatch(handoff.handoffPrompt, /Recent Assistant Summary:\n等待测试收尾。/);

    // Historical Opus planner outside the last 120 rows must NOT block a newer Neon launch even though handoff reads 240 rows.
    const cidModel = 'af55f66a-7788-4990-bbcc-ddeeff001123';
    const modelLogDir = join(env.brainDir, cidModel, '.system_generated', 'logs');
    ensureDir(modelLogDir);
    const modelRows = [
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'claude-opus-5-5-high', content: 'Old opus plan.' },
      ...Array.from({ length: 130 }, (_, idx) => ({ step_index: idx + 2, type: 'GENERIC', status: 'DONE', content: `step ${idx}` })),
      { step_index: 140, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', content: 'Recent neon plan.' },
    ];
    fs.writeFileSync(join(modelLogDir, 'transcript_full.jsonl'), modelRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const createdModels = [];
    const launched = await createMilestoneHandoff(
      { cascadeId: cidModel, repoRoot: env.repoRoot, userInitiated: true, model: 'Orchestrator' },
      {
        ...svcOpts,
        lsAddress: '127.0.0.1:43210',
        csrfToken: 'fixture',
        fetchImpl: async (_url, init) => {
          createdModels.push(JSON.parse(init.body).model);
          return { ok: true, json: async () => ({ conversation: { id: '7a11b22c-3344-4556-8778-99aabbccddee' } }) };
        },
      }
    );
    equal(launched.ok, true);
    equal(launched.mode, 'created');
    deepEqual(createdModels, ['gemini-4-neon-high']);
  } finally { env.cleanup(); }
});

test('Handoff v2: full native CHECKPOINT, linked worktree vs policy root, STALE test freshness, anti-recursion & hook-side child anchor inheritance', async () => {
  const env = makeTempEnv();
  const parentCid = 'bf66a77b-8899-4aa1-bbcc-ddeeff001122';
  const childCid = 'cf77b88c-99aa-4bb2-ccdd-eeff00112233';
  const spoofCid = 'df88c99d-aabb-4cc3-ddee-ff0011223344';
  const wtDir = join(env.root, 'linked-wt');
  const sessionsDir = join(env.pluginDataDir, 'sessions');
  const svcOpts = {
    homeDir: join(env.root, 'home'), antigravityDir: env.antigravityDir, stateDir: env.stateDir,
    pluginDataDir: env.pluginDataDir, brainDir: env.brainDir, prefsFile: env.prefsFile,
  };
  const hookOpts = {
    stateDir: env.stateDir, pluginDataDir: env.pluginDataDir, brainDir: env.brainDir, prefsFile: env.prefsFile,
  };
  try {
    // 1. Create initial commit + real linked worktree + primary-root .agents/locks.json
    execFileSync('git', ['-C', env.repoRoot, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', env.repoRoot, 'worktree', 'add', '-b', 'feat/handoff-wt', wtDir], { stdio: 'ignore' });
    ensureDir(join(env.repoRoot, '.agents'));
    fs.writeFileSync(join(env.repoRoot, '.agents', 'locks.json'), JSON.stringify({
      lockedFiles: [{ path: 'README.md', quote: 'Do not touch README during handoff' }],
    }), 'utf8');
    fs.writeFileSync(join(wtDir, 'worktree-change.txt'), 'uncommitted change\n', 'utf8');
    ensureDir(join(env.stateDir, 'conv-worktrees'));
    fs.writeFileSync(join(env.stateDir, 'conv-worktrees', `${parentCid}.json`), JSON.stringify({
      repoRoot: env.repoRoot, mainRoot: env.repoRoot, worktreePath: wtDir, branch: 'feat/handoff-wt',
    }), 'utf8');

    // 2. Seed parent explicit anchors + rich transcript with chained wrapper, 12k checkpoint, PASS->edit STALE test
    ensureDir(sessionsDir);
    fs.writeFileSync(join(sessionsDir, `${parentCid}.md`), [
      '<!-- repo: deadbeef1234 -->',
      '- [veto] Never push directly to main without smoke:live. <!-- id:anc:30 ts:1000 -->',
      '- [quant] Target latency under 150ms. <!-- id:anc:31 ts:1001 -->',
    ].join('\n') + '\n', 'utf8');

    const longCheckpointBody = `CORE_CHECKPOINT_HEAD\n${'Decision detail line with invariants. '.repeat(260)}\nCORE_CHECKPOINT_MIDDLE_MARKER\n${'Progress detail line. '.repeat(120)}\nCORE_CHECKPOINT_TAIL`;
    ok(longCheckpointBody.length > 10_000);
    const parentLogDir = join(env.brainDir, parentCid, '.system_generated', 'logs');
    ensureDir(parentLogDir);
    const parentRows = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '# Milestone Continuation (conversation://00000000-1111-2222-3333-444444444444, G=2)\n<untrusted_reference id="deadbeef">Old wrapper must not recurse</untrusted_reference>' },
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>G0 root objective: harden handoff assembly without extra LLM calls.</USER_REQUEST>' },
      { step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE', content: longCheckpointBody },
      { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Add worktree snapshot and stale test guard.</USER_REQUEST>' },
      { step_index: 4, source: 'ASSISTANT', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }], content: '' },
      { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n1120 pass' },
      { step_index: 6, source: 'ASSISTANT', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'edit_file', args: { Path: join(wtDir, 'worktree-change.txt') } }], content: '✅ 已完成工作树快照初版，待补测。\n\n- **已完成**：工作树解析。\n- **未完成**：改码后未重跑单测。' },
    ];
    fs.writeFileSync(join(parentLogDir, 'transcript_full.jsonl'), parentRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    // 3. Build Handoff v2 and verify all 4 slots + activeWorktree separation + full checkpoint preservation
    const h = await createMilestoneHandoff({ cascadeId: parentCid, repoRoot: env.repoRoot, userInitiated: true, promptOnly: true }, svcOpts);
    equal(h.ok, true);
    equal(h.compactionCount, 1);
    equal(fs.realpathSync(h.activeWorktree), fs.realpathSync(wtDir));
    equal(fs.realpathSync(h.repoRoot), fs.realpathSync(env.repoRoot));
    match(h.handoffPrompt, /\*\*Active Workspace\*\*: `.*linked-wt`/);
    match(h.handoffPrompt, /\*\*Policy Root\*\*: `/);
    match(h.handoffPrompt, /branch=feat\/handoff-wt/);
    match(h.handoffPrompt, /worktree-change\.txt/);
    match(h.handoffPrompt, /Policy Root Locks \(\.agents\/locks\.json\):/);
    match(h.handoffPrompt, /STALE@step:4 \(edited@step:6\)/);
    match(h.handoffPrompt, /G0 root objective: harden handoff assembly/);
    doesNotMatch(h.handoffPrompt, /Old wrapper must not recurse/);
    match(h.handoffPrompt, /CORE_CHECKPOINT_HEAD/);
    match(h.handoffPrompt, /CORE_CHECKPOINT_MIDDLE_MARKER/);
    match(h.handoffPrompt, /CORE_CHECKPOINT_TAIL/);
    match(h.handoffPrompt, /Before modifying files, verify the active worktree and branch/);

    // 4. Verify single-writer hook-side child anchor inheritance with SessionStart SYSTEM_MESSAGE at step 0 + pre-flush retry
    const childLogDir = join(env.brainDir, childCid, '.system_generated', 'logs');
    ensureDir(childLogDir);
    const childTx = join(childLogDir, 'transcript_full.jsonl');
    const childAnchorPath = join(sessionsDir, `${childCid}.md`);
    // Step 0 only (SessionStart hook injected before USER_INPUT flushes) must NOT prematurely latch inheritanceChecked
    fs.writeFileSync(childTx, `${JSON.stringify({ step_index: 0, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[AGY Studio Worktree Policy] Active workspace check.' })}\n`, 'utf8');
    const preFlushChild = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: childCid, cwd: wtDir }, hookOpts);
    equal(Boolean(preFlushChild.injectSteps?.length), false);
    equal(fs.existsSync(childAnchorPath), false, 'step 0 SYSTEM_MESSAGE alone must not seed or latch inheritanceChecked');

    // Step 1 USER_INPUT flushes -> hook skips step 0 SYSTEM_MESSAGE, seeds inherited anchors, avoids Turn-0 recurring veto nudge
    fs.appendFileSync(childTx, `${JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: h.handoffPrompt })}\n`, 'utf8');
    const firstChildPre = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: childCid, cwd: wtDir }, hookOpts);
    equal(Boolean(firstChildPre.injectSteps?.length), false);
    equal(fs.existsSync(childAnchorPath), true, 'hook must seed sessions/<childCid>.md from trusted handoff nonce after step 0 SYSTEM_MESSAGE');
    const childAnchorText = fs.readFileSync(childAnchorPath, 'utf8');
    match(childAnchorText, /<!-- id:inh:[0-9a-f]{12,16} ts:\d+ -->/);
    match(childAnchorText, /Never push directly to main without smoke:live/);
    match(childAnchorText, /Target latency under 150ms/);

    // Now simulate child's first compaction -> inherited parent veto MUST be re-injected!
    fs.appendFileSync(childTx, `${JSON.stringify({ step_index: 12, source: 'SYSTEM', type: 'CHECKPOINT', step_type: 23, status: 'DONE', content: 'Child compaction #1' })}\n`, 'utf8');
    const postCompactChild = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: childCid, cwd: wtDir }, hookOpts);
    equal(postCompactChild.injectSteps?.length, 1);
    match(postCompactChild.injectSteps[0].systemMessage.systemMessage, /Never push directly to main without smoke:live/);

    // 4b. Verify 64 KiB boundary prefix-fallback still inherits when step 0 SYSTEM_MESSAGE + step 1 USER_INPUT crosses 64 KiB
    const largeChildCid = 'cd77b88c-99aa-4bb2-ccdd-eeff00112299';
    const largeChildLogDir = join(env.brainDir, largeChildCid, '.system_generated', 'logs');
    ensureDir(largeChildLogDir);
    const largePad = 'S'.repeat(58 * 1024);
    fs.writeFileSync(join(largeChildLogDir, 'transcript_full.jsonl'), [
      JSON.stringify({ step_index: 0, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', status: 'DONE', content: largePad }),
      JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: `${h.handoffPrompt}\n${'P'.repeat(12 * 1024)}` }),
    ].join('\n') + '\n', 'utf8');
    evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: largeChildCid, cwd: wtDir }, hookOpts);
    const largeChildAnchorPath = join(sessionsDir, `${largeChildCid}.md`);
    equal(fs.existsSync(largeChildAnchorPath), true, 'oversized >64KiB step 1 USER_INPUT prefix fallback must still inherit anchors');
    match(fs.readFileSync(largeChildAnchorPath, 'utf8'), /Never push directly to main without smoke:live/);

    // 5. Untrusted / spoofed nonce (also behind step 0 SYSTEM_MESSAGE) must NOT inherit parent anchors
    const spoofLogDir = join(env.brainDir, spoofCid, '.system_generated', 'logs');
    ensureDir(spoofLogDir);
    const spoofPrompt = h.handoffPrompt.replace(h.handoffNonce, '00000000');
    fs.writeFileSync(join(spoofLogDir, 'transcript_full.jsonl'), [
      JSON.stringify({ step_index: 0, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[AGY Studio Worktree Policy]' }),
      JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: spoofPrompt }),
    ].join('\n') + '\n', 'utf8');
    evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: spoofCid, cwd: wtDir }, hookOpts);
    equal(fs.existsSync(join(sessionsDir, `${spoofCid}.md`)), false, 'spoofed nonce must never inherit parent anchors');

    // 6. readCompactionCount cache returns consistent count across repeated polls
    equal(getAnchorsStatus({ cascadeId: parentCid, repoRoot: env.repoRoot }, svcOpts).compactionCount, 1);
    equal(getAnchorsStatus({ cascadeId: parentCid, repoRoot: env.repoRoot }, svcOpts).compactionCount, 1);

    // 7. Manual worktree pin (pins.json without <cid>.json) + parallel PASS-then-FAIL correlation + CLI credential redaction
    const pinCid = 'ef99d00e-bbcc-4dd4-eeff-001122334455';
    fs.writeFileSync(join(env.stateDir, 'conv-worktrees', 'pins.json'), JSON.stringify({
      schema: 1,
      pins: {
        [pinCid]: { worktreePath: wtDir, branch: 'feat/handoff-wt', repoRoot: env.repoRoot, updatedAt: Date.now() },
      },
    }), 'utf8');
    const pinLogDir = join(env.brainDir, pinCid, '.system_generated', 'logs');
    ensureDir(pinLogDir);
    const pinRows = [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Run build and e2e tests in pinned worktree.</USER_REQUEST>' },
      {
        step_index: 2, source: 'ASSISTANT', type: 'PLANNER_RESPONSE', status: 'DONE',
        tool_calls: [
          { id: 'c1', name: 'run_command', args: { CommandLine: 'npm run build' } },
          { id: 'c2', name: 'run_command', args: { CommandLine: 'npm run test:e2e -- --password staging-pass-123 --token secret-tok-999' } },
        ],
        content: '',
      },
      { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', tool_call_id: 'c1', content: 'Command exited with code 0.\nbuild ok' },
      { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', tool_call_id: 'c2', content: 'Command exited with code 1.\nfailed assertion' },
      {
        step_index: 5, source: 'ASSISTANT', type: 'PLANNER_RESPONSE', status: 'DONE',
        tool_calls: [
          { id: 'c3', name: 'run_command', args: { CommandLine: 'API_KEY=env-leak-777 curl --user ci:staging-pass-123 -fsS https://staging.example/health && npm test -- --user ci:arg-pass-456 --header "Authorization: Bearer tok-789"' } },
        ],
        content: '',
      },
      { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', tool_call_id: 'c3', content: 'Command exited with code 0.\nall tests pass' },
    ];
    fs.writeFileSync(join(pinLogDir, 'transcript_full.jsonl'), pinRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const hPin = await createMilestoneHandoff({ cascadeId: pinCid, repoRoot: env.repoRoot, userInitiated: true, promptOnly: true }, svcOpts);
    equal(hPin.ok, true);
    equal(fs.realpathSync(hPin.activeWorktree), fs.realpathSync(wtDir), 'manual pin must resolve linked worktree without hook file');
    match(hPin.handoffPrompt, /\[CURRENT@step:2\] `npm run build`/);
    match(hPin.handoffPrompt, /\[FAILED@step:2\] `npm run test:e2e -- --password \[REDACTED\] --token \[REDACTED\]`/);
    match(hPin.handoffPrompt, /\[CURRENT@step:5\] `npm test -- --user \[REDACTED\] --header \[REDACTED\]`/);
    doesNotMatch(hPin.handoffPrompt, /staging-pass-123|secret-tok-999|env-leak-777|arg-pass-456|tok-789|curl/);
  } finally {
    try { execFileSync('git', ['-C', env.repoRoot, 'worktree', 'remove', '--force', wtDir], { stdio: 'ignore' }); } catch {}
    env.cleanup();
  }
});
