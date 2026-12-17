import { deepEqual, ok, equal, match, doesNotMatch, notEqual } from 'node:assert/strict';
import fs from 'node:fs';
import path, { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { FLEET_PLUGIN_FILES, handleFleetRpc, isFleetPluginInstalled, syncFleetPlugin } from '../../core/daemon/services/fleet-service.mjs';
import { buildBoostHandoffBrief, getOpusGateStatus } from '../../core/daemon/services/opus-gate-service.mjs';
import { loadReviewGateConfig } from '../../studio/plugin/maga-opus-gate/hooks/lib/git-landing.mjs';
import { extractCmdFamily, isBenignReadOnlyCommand, parseRunCommandOutcome, syncEscalationFromTranscript } from '../../studio/plugin/maga-opus-gate/hooks/lib/escalation.mjs';
import { buildPlanDelegationOverwrite, checkSubagentClusterGuard, checkSubagentRunCommandWaitGuard } from '../../studio/plugin/maga-opus-gate/hooks/lib/fleet-p0.mjs';
import { execFileSync } from 'node:child_process';
import { resolveAutonomyPillViewModel } from '../../desktop/modules/autonomy-pill.mjs';
import { appendBoostEscalateCardToFragment, computeBoostCardSig, dispatchNativeBoostSlash, hasNativeBoostSlashCommand } from '../../desktop/modules/boost-escalate-card.mjs';
import { estimateWaitCommandSeconds } from '../../studio/plugin/maga-opus-gate/hooks/lib/wait-estimator.mjs';
import { evaluate as evaluateSubagentWait } from '../../studio/plugin/maga-opus-gate/hooks/roles/subagent-wait.mjs';
import { setGitWorkflowPolicy } from '../../core/daemon/services/git-workflow-service.mjs';
import { createMilestoneHandoff } from '../../core/daemon/services/memory-rules-service.mjs';
import { AUTONOMY_PROFILE_PRESETS, buildAutonomyProfilePatch, resolveAutonomyProfileState } from '../../studio/shared/prefs-schema.mjs';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';
import { git as fixtureGit, makeTmpDir as makeTempDir, createTmpRepo } from '../helpers/git.mjs';
import { createIsolatedHome } from '../helpers/daemon.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const __filename = fileURLToPath(import.meta.url);
const REPO = fs.realpathSync.native(path.resolve(path.dirname(__filename), '..', '..'));
const HOST_ALLOWED_AGENT_TOOLS = new Set(['read_file', 'edit_file', 'write_file', 'run_command', 'send_message', 'search_web', 'list_resources', 'read_resource']);
const FORBIDDEN_DELEGATION_TOOLS = new Set(['invoke_subagent', 'define_subagent', 'manage_subagents', 'swarm', 'run_workflow']);
function parseSimpleYamlFrontmatter(mdText) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(mdText || '')); ok(m);
  const lines = m[1].split(/\r?\n/), data = {};
  let activeArrayKey = '';
  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const arrItem = /^\s+-\s+(.+)$/.exec(rawLine);
    if (arrItem && activeArrayKey) { data[activeArrayKey].push(arrItem[1].trim().replace(/^['"]|['"]$/g, '')); continue; }
    activeArrayKey = '';
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(rawLine); ok(kv, `Unexpected YAML frontmatter line: ${rawLine}`);
    const key = kv[1], rawVal = kv[2].trim();
    if (!rawVal) { data[key] = []; activeArrayKey = key; } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      data[key] = rawVal.slice(1, -1).split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    } else if (rawVal === 'true') { data[key] = true; } else if (rawVal === 'false') { data[key] = false; } else { data[key] = rawVal.replace(/^['"]|['"]$/g, '');
    }
  }
  return data;
}

function makeTempDirs(prefix = 'maga-fleet-') {
  const root = fixtureDir(prefix), stateDir = join(root, 'state'), pluginsDir = join(root, 'plugins');
  const proposalsDir = join(stateDir, 'opus-gate-proposals'), pluginDataDir = join(stateDir, 'opus-gate-data');
  const prefsFile = join(stateDir, 'studio-prefs.json'), quotaStateFile = join(stateDir, 'quota-state.json'); ensureDir(stateDir); ensureDir(pluginsDir);
  return { root, stateDir, pluginsDir, proposalsDir, pluginDataDir, prefsFile, quotaStateFile, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function makeHookOpts(dirs, extra = {}) {
  return { stateDir: dirs.stateDir, proposalsDir: dirs.proposalsDir, pluginDataDir: dirs.pluginDataDir, studioPrefsFile: dirs.prefsFile,
    quotaStateFile: dirs.quotaStateFile, ...extra };
}
const { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } = await import('../../core/daemon/prefs-bundle.mjs');
const { GATE_DEFAULT_PREFS, evaluateHookEvent, evaluatePreflight, evaluateSwarmModelDecl, clearGateState, isSelfOrHigherModel, detectLandingAction,
  computeAttributionHash, isComplexPlanText, resolveEffectiveGateMode } = await import('../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs');
function gateDirs(prefix = 'gate-') {
  let cleanup;
  const { root, stateDir, prefsFile: studioPrefsFile } = createIsolatedHome({ after: fn => { cleanup = fn; } }, prefix);
  fs.unlinkSync(studioPrefsFile);
  const paths = { pluginsDir: join(root, 'plugins'), pluginDataDir: join(root, 'plugin-data'), proposalsDir: join(stateDir, 'opus-gate-proposals') };
  for (const dir of Object.values(paths)) ensureDir(dir);
  return { root, stateDir, studioPrefsFile, ...paths, cleanup, quotaStateFile: join(stateDir, 'quota-state.json') };
}
const gateOptions = (dirs, now = 900_000) => (extra = {}) => ({ stateDir: dirs.stateDir, studioPrefsFile: dirs.studioPrefsFile,
  quotaStateFile: dirs.quotaStateFile, proposalsDir: dirs.proposalsDir, pluginDataDir: dirs.pluginDataDir, now, ...extra });
const writePrefs = (dirs, patch = {}) => writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, ...patch });
const writeQuota = (dirs, quota, updatedAt = 900_000) => writeJson(dirs.quotaStateFile, { schema: 1, updatedAt, ...quota });
function policyRepo(t) {
  const dir = createTmpRepo(t, { files: { 'README.md': '# Repo\n' } });
  return { dir, git: (...args) => fixtureGit(dir, args) };
}

test('maga-fleet agent frontmatter, tool allowlist, max_depth=1, rules <=1000B', () => {
  const agentsDir = join(REPO, 'studio', 'plugin', 'maga-fleet', 'agents');
  const agentFiles = fs.readdirSync(agentsDir).filter((f) => f.endsWith('.md')).sort();
  deepEqual(agentFiles, ['runner.md', 'scout.md', 'worker.md']);
  for (const file of agentFiles) {
    const raw = fs.readFileSync(join(agentsDir, file), 'utf8'), fm = parseSimpleYamlFrontmatter(raw); equal(typeof fm.name, 'string', `${file}: name required`);
    ok(fm.name.length > 0, `${file}: non-empty name required`); equal(typeof fm.description, 'string', `${file}: description required`);
    ok(fm.description.length > 10, `${file}: descriptive description required`); equal(fm.subagent, true, `${file}: subagent must be true`);
    equal(fm.mainAgent, false, `${file}: mainAgent must be false`);
    if (file === 'scout.md') {
      equal(fm.model, 'flash'); equal(fm.tools.includes('search_web'), true);
      for (const pattern of [/Bounded Command & Read Discipline/i, /Mechanical Evidence & Provenance Collection/i, /git diff --name-only/i,
        /NEVER issue `PASS`.*`APPROVE`/i, /NotificationTimeoutSeconds/i, /does not terminate a hung process/i, /6144/, /3500/,
        /Question-Bounded Stop/i, /compound script/i, /assigning parent/i]) match(raw, pattern);
      doesNotMatch(raw, /\b4096\b/); match(raw, /NEVER write scratch files/i); doesNotMatch(raw, /write (?:bulky|full) .*scratch/i);
    } else { equal(fm.model, 'inherit', `${file} must declare model: inherit`); }
    ok(Array.isArray(fm.tools) && fm.tools.length > 0, `${file}: non-empty tools allowlist required`);
    if (file === 'runner.md') {
      equal(fm.commandExecutionPolicy, 'auto');
      for (const pattern of [/Harness-Only Editable Scope/i, /Early Scope Triage/i, /Verify \/ Smoke Mode/i, /Iterative \/ Multi-Probe \/ Live E2E Mode/i,
        /Bounded Wait & Heartbeat Discipline/i, /notification timeout alone does not kill hung commands/i, /file size before full reads/i, /6144/, /3500/,
        /assigning parent/i]) match(raw, pattern);
      doesNotMatch(raw, /\b4096\b/);
    }
    if (file === 'worker.md') {
      for (const pattern of [/Shared-Worktree Slice Mode/i, /Dedicated-Worktree Lane Mode/i, /Single-Pass Implementation Hygiene/i, /Already Verified/i,
        /BRIEF_GAP/, /git diff --stat/, /6144/, /3500/, /assigning parent/i]) match(raw, pattern);
      doesNotMatch(raw, /\b4096\b/);
    }
    for (const tool of fm.tools) {
      equal(HOST_ALLOWED_AGENT_TOOLS.has(tool), true, `${file}: unknown/unmapped host tool '${tool}'`);
      equal(FORBIDDEN_DELEGATION_TOOLS.has(tool), false, `${file}: nested delegation tool '${tool}' forbidden`);
    }
  }
  const delegateSkill = fs.readFileSync(join(REPO, 'studio', 'plugin', 'maga-fleet', 'skills', 'maga-delegate', 'SKILL.md'), 'utf8');
  match(delegateSkill, /6144/); match(delegateSkill, /3500/); doesNotMatch(delegateSkill, /\b4096\b/);
  doesNotMatch(delegateSkill, /\bverifier\b/i); doesNotMatch(delegateSkill, /pass an explicit Gemini model/i);
  for (const pattern of [/Orchestrator Two-Phase Fleet Split/i, /Step-0 Selection/i, /Orchestrator Planner Review/i, /Two-Mode Worker Contract/i,
    /Anchor-Rich Worker Briefs/i, /Compact Context Pack/i, /Shared-Wave Receipt Reuse/i, /Already Verified \(Do Not Re-Read\)/i,
    /Hard Context Handoff Gate \(`420k`\)/i, /Fatal Child Cleanup Hygiene/i, /Final-Report Translation/i]) match(delegateSkill, pattern);
  const autoCompactRule = fs.readFileSync(join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'rules', 'AGENTS.md'), 'utf8');
  const autoCompactSkill = fs.readFileSync(join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'skills', 'auto-compact', 'SKILL.md'), 'utf8');
  match(autoCompactRule, /Do not write a separate summary before compaction/i);
  match(autoCompactRule, /gemini-4-neon-xhigh/);
  match(autoCompactRule, /NEVER `"model": "pro"`/);
  match(autoCompactRule, /claude-opus-\*/);
  doesNotMatch(autoCompactRule, /load the `auto-compact` skill/i);
  match(autoCompactSkill, /do not write a separate pre-compact summary/i);
  for (const pattern of [/Stop/, /NO_TOOL_CALL/, /80%/, /6 minutes/, /Clean reply/, /manual compaction/i, /\/compact/]) {
    match(autoCompactSkill, pattern);
  }
  doesNotMatch(autoCompactSkill, /--request/);
  const shippedPromptAndHookFiles = [
    join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'rules', 'AGENTS.md'),
    join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'skills', 'auto-compact', 'SKILL.md'),
    join(REPO, 'studio', 'plugin', 'maga-auto-compact', 'hooks', 'compact-check.mjs'),
    join(REPO, 'studio', 'plugin', 'maga-fleet', 'skills', 'maga-delegate', 'SKILL.md'),
    join(REPO, 'studio', 'plugin', 'maga-fleet', 'agents', 'runner.md'),
    join(REPO, 'studio', 'plugin', 'maga-fleet', 'agents', 'worker.md'),
    join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'lib', 'child-budget.mjs'),
  ];
  for (const filePath of shippedPromptAndHookFiles) {
    const body = fs.readFileSync(filePath, 'utf8');
    for (const banned of [/Subagent Receipt Index/i, /persist progress\/handoff summary/i, /Pre-Compact Handoff/i, /Subagent Context .*300k/i]) {
      doesNotMatch(body, banned, `${path.relative(REPO, filePath)} must not reintroduce ${banned}`);
    }
  }
  const rulesPath = join(REPO, 'studio', 'plugin', 'maga-fleet', 'rules', 'AGENTS.md'), rulesStat = fs.statSync(rulesPath);
  const rulesText = fs.readFileSync(rulesPath, 'utf8');
  ok(rulesStat.size > 0 && rulesStat.size <= 1000, `maga-fleet rules/AGENTS.md must be <=1000B, got ${rulesStat.size}`);
  doesNotMatch(rulesText, /\bverifier\b/i);
  for (const pattern of [/subagent or swarm worker.*do NOT spawn/i, /opus-gate[^\n]*skill/i, /user `\/swarm`/, /gemini-4-neon-high/, /gemini-4-carbon-high/,
    /runner.*worker.*inherit/i, /Orchestrator Split/i]) match(rulesText, pattern);
  match(rulesText, /workspace:"share"/);
  for (const text of [delegateSkill, rulesText]) {
    match(text, /Step-0.*Gemini 4 Neon \(High\).*clear fixes.*Orchestrator.*only for unconverged architecture/i);
    match(text, /topology.*one-way.*invoke_subagent.*>=3.*shared-board/i);
    match(text, /gemini-4-neon-low/);
    match(text, /review-carbon.*strictly for Codex-authored.*review.*never.*routine audits/i);
  }
  match(rulesText, /Parallel Fan-Out.*soft cap 8/i);
  doesNotMatch(rulesText, /Single-Agent First|max 5/i);
  const scoutDesc = fs.readFileSync(join(REPO, 'studio', 'plugin', 'maga-fleet', 'agents', 'scout.md'), 'utf8');
  const workerDesc = fs.readFileSync(join(REPO, 'studio', 'plugin', 'maga-fleet', 'agents', 'worker.md'), 'utf8');
  match(scoutDesc, /2–6 independent flash scouts/i);
  match(workerDesc, /2–6 small disjoint slices/i);
  match(delegateSkill, /Soft total concurrency cap.*8/i);
  doesNotMatch(delegateSkill, /at most `5` active subagents/i);
  const gateHooks = readJson(join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks.json'));
  const preMatcher = String(gateHooks?.['maga-opus-gate']?.PreToolUse?.[0]?.matcher || '');
  const preMatcherTools = new Set(preMatcher.split('|'));
  for (const tool of ['manage_task', 'invoke_subagent', 'send_message', 'manage_subagents', 'schedule']) { equal(preMatcherTools.has(tool), true,
    `hooks.json PreToolUse matcher must include ${tool}`); }
});

test('fleet-service syncs all maga-fleet files atomically, prunes stale files & removes cleanly', async () => {
  const dirs = makeTempDirs('fleet-sync-');
  try {
    equal(isFleetPluginInstalled({ pluginsDir: dirs.pluginsDir }), false);
    const stale = join(dirs.pluginsDir, 'maga-fleet', 'agents', 'stale-old.md'); ensureDir(path.dirname(stale)); fs.writeFileSync(stale, 'stale\n');
    const synced = await handleFleetRpc('fleet.plugin.sync', {}, { pluginsDir: dirs.pluginsDir }); expectFields(synced, { ok: true, installed: true });
    equal(fs.existsSync(stale), false);
    for (const rel of FLEET_PLUGIN_FILES) { equal(fs.existsSync(join(dirs.pluginsDir, 'maga-fleet', rel)), true, `missing synced ${rel}`); }
    equal(isFleetPluginInstalled({ pluginsDir: dirs.pluginsDir }), true);
    const badRpc = await handleFleetRpc('unknownAction', {}, { pluginsDir: dirs.pluginsDir }); equal(badRpc.ok, false);
    const removed = syncFleetPlugin({ remove: true }, { pluginsDir: dirs.pluginsDir }); expectFields(removed, { ok: true, installed: false });
    equal(isFleetPluginInstalled({ pluginsDir: dirs.pluginsDir }), false);
  } finally { dirs.cleanup(); }
});

test('fleet-service upgrade sync prunes retired agents/verifier.md and reports it in staleRemoved', () => {
  const dirs = makeTempDirs('fleet-upgrade-prune-');
  try {
    equal(FLEET_PLUGIN_FILES.includes('agents/verifier.md'), false);
    const staleVerifier = join(dirs.pluginsDir, 'maga-fleet', 'agents', 'verifier.md');
    ensureDir(path.dirname(staleVerifier));
    fs.writeFileSync(staleVerifier, '---\nname: verifier\n---\nlegacy verifier\n');
    const synced = syncFleetPlugin({}, { pluginsDir: dirs.pluginsDir });
    expectFields(synced, { ok: true, installed: true });
    equal(fs.existsSync(staleVerifier), false);
    ok(Array.isArray(synced.staleRemoved) && synced.staleRemoved.includes('agents/verifier.md'));
  } finally { dirs.cleanup(); }
});

test('Escalation Ladder: Rung 1 PreInvocation -> Rung 2 Boost proposal, benign read-only preservation, cmdFamily clear & child skip', () => {
  const dirs = makeTempDirs('fleet-esc-'), cid = 'conv_esc_123456', childCid = 'conv_sub_654321', opts = makeHookOpts(dirs);
  writeJson(dirs.prefsFile, { opusGateMode: 'semi', opusGateModel: 'opus' });
  try {
    for (let i = 0; i < 6; i += 1) {
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: childCid, parentConversationId: cid, isSubagent: true, toolCall: { name: 'run_command',
        args: { CommandLine: 'node --test test/a.test.mjs' } }, error: 'AssertionError: child fail' }, opts);
    }
    deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: childCid, parentConversationId: cid, isSubagent: true }, opts), {});
    equal(fs.existsSync(join(dirs.proposalsDir, `${childCid}.json`)), false);
    for (let i = 1; i <= 2; i += 1) {
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, toolCall: { name: 'run_command', args: {
        CommandLine: 'node --test test/foo.test.mjs' } }, error: `TypeError: bad \`offset\` at foo.mjs:${10 + i}` }, opts);
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, toolCall: { name: 'run_command', args: {
        CommandLine: i === 1 ? 'ls -la' : 'git status --short' } }, error: '' }, opts);
    }
    deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid }, opts), {});
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, toolCall: { name: 'run_command', args: {
      CommandLine: 'node --test test/foo.test.mjs' } }, error: 'TypeError: bad `offset` at foo.mjs:19' }, opts);
    equal(fs.existsSync(join(dirs.proposalsDir, `${cid}.json`)), false);
    deepEqual(evaluateHookEvent({ hookEventName: 'Stop', conversationId: cid, terminationReason: 'NO_TOOL_CALL' }, opts), {});
    const pre1 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid }, opts); equal(Array.isArray(pre1.injectSteps), true);
    match(pre1.injectSteps[0].systemMessage.systemMessage, /\[MAGA Escalation · Rung 1\].*invoke_subagent/);
    deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid }, opts), {});
    for (let j = 0; j < 2; j += 1) {
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, toolCall: { name: 'run_command', args: {
        CommandLine: 'node --test test/foo.test.mjs' } }, error: 'TypeError: bad `offset` at foo.mjs:25' }, opts);
    }
    const propPath = join(dirs.proposalsDir, `${cid}.json`), prop = readJson(propPath);
    expectFields(prop, { kind: 'debug', escalationRung: 2, recommendBoost: true, errorSigCount: 5 }); equal(prop.errorSig.includes('`'), false);
    writeJson(propPath, { ...prop, dismissed: true, dismissedDiffHash: prop.diffHash });
    for (let k = 0; k < 5; k += 1) {
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, toolCall: { name: 'run_command', args: { CommandLine: 'pytest tests/test_bar.py' } },
        error: 'AssertionError: mismatch in bar' }, opts);
    }
    const prop2 = readJson(propPath); equal(prop2.dismissed, false); notEqual(prop2.diffHash, prop.diffHash);
    match(prop2.errorSig, /AssertionError: mismatch in bar/);
    const status = getOpusGateStatus({ cascadeId: cid }, { ...opts, studioPrefs: { opusGateMode: 'semi', opusGateModel: 'opus' } });
    expectFields(status.proposal, { recommendBoost: true, escalationRung: 2 });
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, toolCall: { name: 'run_command', args: { CommandLine: 'pytest tests/test_bar.py' } },
      error: '' }, opts);
    const clearedProp = readJson(propPath); equal(clearedProp.dismissed, true);
  } finally { dirs.cleanup(); }
});

test('buildBoostHandoffBrief distills session veto guardrails & sanitized failure signature under budget', async () => {
  const dirs = makeTempDirs('fleet-brief-'), cid = 'conv_boost_brief_1';
  const anchorsDataDir = join(dirs.root, 'anchors-plugin-data');
  try {
    ensureDir(dirs.proposalsDir); ensureDir(join(anchorsDataDir, 'sessions'));
    fs.writeFileSync(join(anchorsDataDir, 'sessions', `${cid}.md`),
      '<!-- repo: none -->\n- [veto] Never mutate main checkout\n- [veto] Keep tests hermetic under mkdtemp\n');
    writeJson(join(dirs.proposalsDir, `${cid}.json`), { kind: 'debug', escalationRung: 2, recommendBoost: true, errorSig: 'ERR `pool` leaked timer handle',
      errorSigCount: 5, highRiskFiles: ['desktop/core/kernel.mjs'], ts: Date.now(), dismissed: false });
    const res = await buildBoostHandoffBrief({ cascadeId: cid, note: 'Focus on cleanup order' }, { stateDir: dirs.stateDir, proposalsDir: dirs.proposalsDir,
      pluginDataDir: anchorsDataDir, allowAnyDir: true });
    equal(res.ok, true); ok(res.brief.length > 40 && res.brief.length <= 1600); equal(res.brief.includes('`'), false);
    for (const pattern of [/5x/, /Never mutate main checkout/, /Keep tests hermetic under mkdtemp/, /Focus on cleanup order/]) match(res.brief, pattern);
  } finally { dirs.cleanup(); }
});

test('Boost ViewModel gating, Pure-DOM persistent textarea & native SlashCommandScopeItem /boost dispatch', () => {
  const boostVm = resolveAutonomyPillViewModel({ cid: 'c1', isZh: true, review: { boostAvailable: true, proposal: { key: 'k1', kind: 'debug', recommendBoost: true,
    errorSigCount: 5 } } });
  expectFields(boostVm, { state: 'boost', tone: 'warn', label: '建议 /boost' });
  const freeTierVm = resolveAutonomyPillViewModel({ cid: 'c1', isZh: false, review: { boostAvailable: false, proposal: { key: 'k1', kind: 'debug',
    recommendBoost: true, model: 'opus' } } });
  equal(freeTierVm.state, 'review');
  const submitted = [], boostInfo = { name: 'boost', description: 'Deep reasoning' };
  const makeFakeBox = (slashCommandItems) => ({ __reactFiber$test: { memoizedProps: { slashCommandItems, handleSubmit: (items, atts, cb) => { submitted.push({
    items, atts, cb }); return Promise.resolve(); } }, return: null } });
  const boxWithoutBoost = makeFakeBox([{ title: 'compact', info: { name: 'compact' } }]); equal(hasNativeBoostSlashCommand(boxWithoutBoost), false);
  equal(dispatchNativeBoostSlash(boxWithoutBoost, 'fix bug'), false);
  const boxWithBoost = makeFakeBox([{ title: 'boost', info: boostInfo }]); equal(hasNativeBoostSlashCommand(boxWithBoost), true);
  equal(dispatchNativeBoostSlash(boxWithBoost, 'fix race condition'), true); equal(submitted.length, 1);
  equal(submitted[0].items[0].chunk.value.scopeItem.case, 'slashCommand'); deepEqual(submitted[0].items[0].chunk.value.scopeItem.value.info, boostInfo);
  equal(submitted[0].items[1].chunk.value, ' fix race condition');
  const makeNode = (tag) => {
    const node = { tagName: String(tag).toUpperCase(), className: '', textContent: '', value: '', disabled: false, rows: 0, maxLength: 0, placeholder: '',
      attrs: {}, children: [], listeners: {}, ownerDocument: null, setAttribute(k, v) { this.attrs[k] = String(v);
    }, getAttribute(k) { return this.attrs[k] ?? null; }, addEventListener(ev, fn) { this.listeners[ev] = fn; }, append(...els) { this.children.push(...els);
    }, appendChild(el) { this.children.push(el); return el; } };
    return node;
  };
  const fakeDoc = { activeElement: null, createElement: (t) => { const n = makeNode(t); n.ownerDocument = fakeDoc; return n; } };
  const prevDoc = globalThis.document; globalThis.document = fakeDoc;
  try {
    const frag = { ownerDocument: fakeDoc, children: [], appendChild(el) { this.children.push(el); return el; } };
    const boostState = { editing: true, brief: 'Initial brief', draft: 'User edited brief', textareaEl: null };
    let latestDraft = '';
    const card = appendBoostEscalateCardToFragment(frag, { cid: 'c1', prop: { key: 'k1', errorSig: 'ERR fail', errorSigCount: 5 }, boostState, isZh: false,
      onDraftChange: (v) => { latestDraft = v; } });
    ok(card); ok(boostState.textareaEl); equal(boostState.textareaEl.value, 'User edited brief'); boostState.textareaEl.value = 'User typed more';
    boostState.textareaEl.listeners.input(); equal(latestDraft, 'User typed more');
    ok(computeBoostCardSig({ key: 'k1', errorSigCount: 5 }, boostState).includes('boost:k1'));
  } finally { globalThis.document = prevDoc; }
});

test('transcript escalation sync handles empty PostToolUse payload.error on exit!=0, preserves counts across ls/cat, and triggers Rung 1 -> Rung 2', () => {
  const dirs = makeTempDirs('fleet-transcript-'), cid = 'conv_transcript_esc_1';
  const transcriptPath = join(dirs.root, 'transcript.jsonl'), opts = makeHookOpts(dirs, { transcriptPath });
  const appendJsonl = (obj) => fs.appendFileSync(transcriptPath, `${JSON.stringify(obj)}\n`, 'utf8');
  const checkCmd = JSON.stringify('cd /tmp/eval && node check.mjs');
  try {
    writeJson(dirs.prefsFile, { opusGateMode: 'semi', opusGateCheckpoints: { debug: true } });
    deepEqual(parseRunCommandOutcome('Created At: 2026-12-05\nCommand exited with code 1.\n\nCommand output:\nERR_FRAME_CHECKSUM: frame 101 mismatch\r\n'), {
      exitCode: 1, errText: 'ERR_FRAME_CHECKSUM: frame 101 mismatch' });
    deepEqual(parseRunCommandOutcome('Command exited with code 0.\n\nCommand output:\nPASS'), { exitCode: 0, errText: '' });
    equal(parseRunCommandOutcome('Showing lines 1-10 of 10'), null); appendJsonl({ step_index: 0, type: 'USER_INPUT', status: 'DONE' });
    appendJsonl({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: checkCmd } }] });
    appendJsonl({ step_index: 2, type: 'GENERIC', status: 'DONE',
      content: 'Command exited with code 1.\n\nCommand output:\nERR_FRAME_CHECKSUM: frame 101 mismatch\n' });
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, transcriptPath, toolCall: { name: 'run_command', args: {
      CommandLine: 'cd /tmp/eval && node check.mjs' } }, error: '' }, opts);
    appendJsonl({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify(
      'ls -la /tmp/eval') } }, { name: 'run_command', args: { CommandLine: JSON.stringify('cat /tmp/eval/check.mjs') } }] });
    appendJsonl({ step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n\nCommand output:\ntotal 8' });
    appendJsonl({ step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n\nCommand output:\nprocess.exit(1);' });
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, transcriptPath, toolCall: { name: 'run_command', args: {
      CommandLine: 'ls -la /tmp/eval' } }, error: '' }, opts);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, transcriptPath, toolCall: { name: 'run_command', args: {
      CommandLine: 'cat /tmp/eval/check.mjs' } }, error: '' }, opts);
    appendJsonl({ step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: checkCmd } }] });
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, transcriptPath, toolCall: { name: 'run_command', args: {
      CommandLine: 'cd /tmp/eval && node check.mjs' } }, error: '' }, opts);
    appendJsonl({ step_index: 7, type: 'GENERIC', status: 'DONE',
      content: 'Command exited with code 1.\n\nCommand output:\nERR_FRAME_CHECKSUM: frame 101 mismatch\n' });
    deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, transcriptPath }, opts), {});
    appendJsonl({ step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: checkCmd } }] });
    appendJsonl({ step_index: 9, type: 'GENERIC', status: 'DONE',
      content: 'Command exited with code 1.\n\nCommand output:\nERR_FRAME_CHECKSUM: frame 101 mismatch\n' });
    const preRung1 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, transcriptPath }, opts);
    equal(Array.isArray(preRung1.injectSteps), true);
    match(preRung1.injectSteps[0].systemMessage.systemMessage, /\[MAGA Escalation · Rung 1\].*ERR_FRAME_CHECKSUM: frame 101 mismatch/);
    appendJsonl({ step_index: 10, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: checkCmd } }] });
    appendJsonl({ step_index: 11, type: 'GENERIC', status: 'DONE',
      content: 'Command exited with code 1.\n\nCommand output:\nERR_FRAME_CHECKSUM: frame 101 mismatch\n' });
    deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, transcriptPath }, opts), {});
    appendJsonl({ step_index: 12, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: checkCmd } }] });
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, transcriptPath, toolCall: { name: 'run_command', args: {
      CommandLine: 'cd /tmp/eval && node check.mjs' } }, error: '' }, opts);
    appendJsonl({ step_index: 13, type: 'GENERIC', status: 'DONE',
      content: 'Command exited with code 1.\n\nCommand output:\nERR_FRAME_CHECKSUM: frame 101 mismatch\n' });
    evaluateHookEvent({ hookEventName: 'Stop', conversationId: cid, transcriptPath, terminationReason: 'NO_TOOL_CALL' }, opts);
    const prop = readJson(join(dirs.proposalsDir, `${cid}.json`));
    expectFields(prop, { kind: 'debug', escalationRung: 2, recommendBoost: true, errorSigCount: 5 });
    match(prop.errorSig, /ERR_FRAME_CHECKSUM: frame 101 mismatch/);
    const convSaved = readJson(join(dirs.pluginDataDir, `${cid}.json`)); equal(convSaved.escalation.lastTranscriptStepIdx, 13);
    equal(syncEscalationFromTranscript(convSaved, transcriptPath).processed, 0);
  } finally { dirs.cleanup(); }
});

test('transcript escalation handles CANCELED/INVALID/tail RUNNING steps, batch failure+fix suppression, errText sync order & misaligned exit codes', () => {
  const dirs = makeTempDirs('fleet-opus-fixes-'), transcriptPath = join(dirs.root, 'transcript.jsonl');
  const opts = makeHookOpts(dirs, { transcriptPath });
  const appendJsonl = (obj) => fs.appendFileSync(transcriptPath, `${JSON.stringify(obj)}\n`, 'utf8');
  try {
    writeJson(dirs.prefsFile, { opusGateMode: 'semi', opusGateCheckpoints: { debug: true } });
    const conv1 = { consecutiveErrors: 0, lastErrorSig: '' };
    appendJsonl({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node a.mjs' } }] });
    appendJsonl({ step_index: 1, type: 'GENERIC', status: 'CANCELED', content: 'Canceled by user' });
    appendJsonl({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node b.mjs' } }] });
    appendJsonl({ step_index: 3, type: 'GENERIC', status: 'INVALID', content: '' });
    appendJsonl({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node bg.mjs' } }] });
    appendJsonl({ step_index: 5, type: 'GENERIC', status: 'RUNNING', content: 'Background job started' });
    appendJsonl({ step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node test.mjs' } }] });
    appendJsonl({ step_index: 7, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\n\nCommand output:\nERR_AFTER_CANCELED: boom' });
    appendJsonl({ step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: '/tmp/x.mjs' } }] });
    appendJsonl({ step_index: 9, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 1.\n\nCommand output:\nERR_AFTER_CANCELED: boom' });
    appendJsonl({ step_index: 10, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node test.mjs' } }] });
    appendJsonl({ step_index: 11, type: 'GENERIC', status: 'RUNNING', content: 'Still running...' });
    const r1 = syncEscalationFromTranscript(conv1, transcriptPath); equal(r1.processed, 2); equal(conv1.escalation.lastTranscriptStepIdx, 9);
    equal(conv1.consecutiveErrors, 2); equal(Object.values(conv1.escalation.errorCounts).reduce((sum, e) => sum + e.count, 0), 2);
    const tp2 = join(dirs.root, 't-batch.jsonl'), conv2 = { consecutiveErrors: 0, lastErrorSig: '' }, lines2 = [];
    let s = 0;
    for (let i = 0; i < 5; i += 1) {
      lines2.push(JSON.stringify({ step_index: s++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: {
        CommandLine: 'node --test foo.test.mjs' } }] }));
      lines2.push(JSON.stringify({ step_index: s++, type: 'GENERIC', status: 'DONE',
        content: 'Command exited with code 1.\n\nCommand output:\nERR_BATCH_LOOP: fail' }));
    }
    lines2.push(JSON.stringify({ step_index: s++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: {
      CommandLine: 'node --test foo.test.mjs' } }] }));
    lines2.push(JSON.stringify({ step_index: s++, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\n\nCommand output:\nPASS' }));
    fs.writeFileSync(tp2, `${lines2.join('\n')}\n`);
    const r2 = syncEscalationFromTranscript(conv2, tp2); equal(r2.rung2Events.length, 0); equal(r2.shouldDismissDebug, true);
    const tp3 = join(dirs.root, 't-errtext.jsonl');
    fs.writeFileSync(tp3, [JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: {
      CommandLine: 'node t1.mjs' } }, { name: 'run_command', args: { CommandLine: 'node t2.mjs' } }] }), JSON.stringify({ step_index: 4, type: 'GENERIC',
      status: 'DONE', content: 'Command exited with code 1.\n\nCommand output:\nERR_PARALLEL: first failed' })].join('\n') + '\n');
    const cid3 = 'conv_errtext_sync_order';
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid3, stepIdx: 5, transcriptPath: tp3, toolCall: { name: 'run_command', args: {
      CommandLine: 'node t2.mjs' } }, error: 'ERR_PARALLEL: second failed' }, { ...opts, transcriptPath: tp3 });
    const saved3 = readJson(join(dirs.pluginDataDir, `${cid3}.json`)); equal(saved3.escalation.lastTranscriptStepIdx, 5);
    equal(Object.keys(saved3.escalation.errorCounts).length, 2);
  } finally { dirs.cleanup(); }
});

test('exit_plan_mode Execution License overwrite works across modes and research-cluster silence while skipping trivial & explicit-delegation plans', () => {
  const dirs = makeTempDirs('fleet-plan-lic-'), researchRepo = fixtureDir('fleet-research-repo-'), opts = makeHookOpts(dirs);
  try {
    execFileSync('git', ['-C', researchRepo, 'init', '-b', 'main'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const repoKey = fs.realpathSync.native(join(researchRepo, '.git')).replace(/\\/g, '/').toLowerCase();
    writeJson(join(dirs.stateDir, 'git-workflow-policy.json'), { schema: 1, defaultMode: 'observe', projects: { [repoKey]: { mode: 'observe',
      profile: 'research-cluster', displayRoot: researchRepo } } });
    writeJson(dirs.prefsFile, { opusGateMode: 'semi', opusGateModel: 'opus' }); equal(buildPlanDelegationOverwrite('Run npm test and report.'), null);
    const delegatedRes = buildPlanDelegationOverwrite('# Plan\n1. Delegate smoke loop to `runner` via `invoke_subagent`.');
    match(delegatedRes?.plan || '', /Execution license:/); doesNotMatch(delegatedRes?.plan || '', /Offload hint:|counts as execution/);
    const multi = 'Update a.js, b.js and c.js';
    const header = 'Execution owner: High\nParallel: none | invoke_subagent (2-6 parallel slices, soft cap 8) | swarm (>=3 shared-board)\nVerify: exact host/test command or live observation';
    const full = buildPlanDelegationOverwrite(multi).plan;
    ok(full.includes(header));
    doesNotMatch(full, /Lane:/);
    const enabled = buildPlanDelegationOverwrite(multi, 0, null, { prefs: { codexPluginEnabled: true, codexExecEnabled: true } });
    match(enabled.plan, /^Execution owner: High \| Codex$/m);
    const partial = buildPlanDelegationOverwrite(multi + '\n- **execution OWNER:** High\n**Verify**: npm test').plan;
    equal(partial.match(/execution owner:|verify\**:|parallel:/gi).length, 3);
    match(partial, /^Parallel: none/m);
    equal(buildPlanDelegationOverwrite(partial), null);
    const local = buildPlanDelegationOverwrite(multi + '. Do not delegate.').plan;
    match(local, /Execution license:/);
    doesNotMatch(local, /Execution owner:|Parallel:|Verify:/);
    const researchBarePlan = '# RL Reward & Eval Plan\n' + '1. Update train/dataloader.py DataLoader worker batch size.\n' + '2. Adjust eval/verifier.py reward verifier threshold.\n' + '3. Run scripts/eval_runner.py eval runner on baseline checkpoint.\n' + '4. Compare scores in docs/report.md.';
    const bareRes = buildPlanDelegationOverwrite(researchBarePlan); match(bareRes?.plan || '', /Execution license:/);
    const smokePlan = '1. Modify smoke_w2.py\n2. ssh ascend64-0 docker exec levi-npu python smoke_w2.py\n3. Report green command.';
    const resResearch = evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_res_plan_1', cwd: researchRepo, toolCall: { name: 'exit_plan_mode',
      args: { plan: smokePlan } } }, opts);
    equal(resResearch.decision, 'allow'); match(resResearch.overwrite?.plan || '', /Execution license:/);
    match(resResearch.overwrite?.plan || '', /Offload hint:/); equal(fs.existsSync(join(dirs.proposalsDir, 'conv_res_plan_1.json')), false);
    writeJson(dirs.prefsFile, { opusGateMode: 'off', opusGateModel: 'opus' });
    const offWithFleet = evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_off_plan_2', cwd: researchRepo, toolCall: { name: 'exit_plan_mode',
      args: { plan: smokePlan } } }, opts);
    equal(offWithFleet.decision, 'allow'); match(offWithFleet.overwrite?.plan || '', /Execution license:/);
    equal(fs.existsSync(join(dirs.proposalsDir, 'conv_off_plan_2.json')), false);
    const offNoFleet = evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_off_plan_no_fleet_3', cwd: researchRepo, toolCall: { name: 'exit_plan_mode',
      args: { plan: smokePlan } } }, { ...opts, pluginsDir: dirs.pluginsDir });
    equal(offNoFleet.decision, 'allow'); match(offNoFleet.overwrite?.plan || '', /Execution license:/);
    doesNotMatch(offNoFleet.overwrite?.plan || '', /Offload hint:|invoke_subagent/);

    writeJson(dirs.prefsFile, { ...DEFAULT_STUDIO_PREFS, opusGateMode: 'auto', opusGateModel: 'opus' });
    writeQuota(dirs, { claude: { fiveHourRemainingPct: 90, weeklyRemainingPct: 90 } });
    const plan = '# Plan\n1. Update a.js\n2. Update b.js\n3. Cover c.js\n4. Run npm test';
    const exit = () => evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_auto_retry',
      cwd: dirs.root, toolCall: { name: 'exit_plan_mode', args: { plan } } }, { ...opts, now: 900_000, fleetEnabled: true });
    equal(exit().decision, 'deny');
    const retry = exit();
    equal(retry.decision, 'allow');
    match(retry.overwrite.plan, /Execution license:/);
    ok(retry.overwrite.plan.includes(header));
  } finally { fs.rmSync(researchRepo, { recursive: true, force: true }); dirs.cleanup(); }
});

test('PreToolUse(run_command) Subagent Cluster Guard asks on destructive/job-control remote SSH in strict mode and allows under default catastrophic/off', () => {
  const dirs = makeTempDirs('fleet-cluster-guard-'), opts = makeHookOpts(dirs); writeJson(dirs.prefsFile, { opusGateMode: 'semi', opusGateModel: 'opus', commandGuardMode: 'strict' });
  try {
    equal(checkSubagentClusterGuard('read_file', { Path: '/tmp/a' }), null);
    for (const cmd of ["ssh ascend64-0 'pkill -f native_caption_alignment'", "ssh -o ConnectTimeout=10 host 'rm -rf /mnt/shared/exp1'",
      "ssh host 'rm -r -f /mnt/shared/x'", "ssh host 'rm --recursive --force /mnt/shared/x'", "ssh host 'rm -rf /tmp/../mnt/shared/x'",
      "ssh host 'find /mnt/shared -delete'", "ssh host 'docker compose down'", "ssh host 'docker container rm c1'", "ssh host 'kubectl delete pod p1'",
      "ssh host 'kubectl delete pod p1 --dry-run=\"${DRY_RUN:-none}\"'", "ssh host 'kubectl delete pod p1 --dry-run=server --dry-run=none'",
      "ssh host 'docker restart levi-npu'", "ssh host 'shutdown now'", "timeout 120 ssh h 'pkill -f train'",
      "timeout -s KILL -k 5 60s ssh h 'rm -rf /mnt/shared/x'", "setsid -f stdbuf -oL nice -n 10 ssh h 'killall worker'", "ssh h 'pgrep python | xargs kill -9'",
      "ssh h \"pgrep python | xargs -I {} sh -c 'kill -9 {}'\"", "ssh ascend64-0 <<'EOF'\nexport X=1\npkill -f train\nEOF", 'ssh h <<< "pkill -f train"']) {
      const guarded = evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_child_guard_1', isSubagent: true, toolCall: { name: 'run_command',
        args: { CommandLine: cmd } } }, opts);
      equal(guarded.decision, 'ask', `expected ask for subagent cmd: ${cmd}`); match(guarded.reason, /Cluster Guard/);
    }
    writeJson(dirs.prefsFile, { opusGateMode: 'off', opusGateModel: 'opus', commandGuardMode: 'strict' });
    equal(evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_child_off_guard', isSubagent: true, toolCall: { name: 'run_command', args: {
      CommandLine: "ssh host 'pkill -f train'" } } }, opts).decision, 'ask');
    writeJson(dirs.prefsFile, { opusGateMode: 'semi', opusGateModel: 'opus', commandGuardMode: 'strict' });
    for (const safeCmd of ["ssh -o ConnectTimeout=15 ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; ls -la /tmp'",
      "ssh -o ConnectTimeout=15 ascend64-0 'docker exec -i levi-npu python scripts/train/smoke.py --cpu'", 'ssh h "grep -n kill log"',
      'task-launch -- python worker.py', "ssh h 'rm -rf /tmp/verify_anyres_8bvit'", "ssh h 'kill -0 12345'", "timeout 120 ssh h 'docker exec c python smoke.py'",
      "ssh h 'kubectl delete pod p1 --dry-run=server'", "ssh h 'kubectl delete pod p1 --dry-run=client'",
      "ssh h <<'EOF'\npython smoke.py\nEOF", "cat <<'EOF'\nssh h pkill -f train\nEOF", "ssh h \"grep '<<< kill' log\""]) {
      deepEqual(evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_child_safe_2', parentConversationId: 'conv_parent_0', toolCall: {
        name: 'run_command', args: { CommandLine: safeCmd } } }, opts), { decision: 'allow' }, `unexpected guard prompt for safe subagent cmd: ${safeCmd}`);
    }
    deepEqual(evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_parent_0', toolCall: { name: 'run_command', args: {
      CommandLine: "ssh ascend64-0 'pkill -f train'" } } }, opts), { decision: 'allow' });
    // Default (catastrophic) and off modes never prompt on subagent SSH cluster commands
    for (const modePrefs of [{ opusGateMode: 'semi', opusGateModel: 'opus' }, { opusGateMode: 'semi', opusGateModel: 'opus', commandGuardMode: 'catastrophic' },
      { opusGateMode: 'semi', opusGateModel: 'opus', commandGuardMode: 'off' }]) {
      writeJson(dirs.prefsFile, modePrefs);
      for (const cmd of ["ssh host 'kubectl delete pod p1'", "ssh host 'pkill -f train'", "ssh host 'rm -rf /mnt/shared/x'"]) {
        deepEqual(evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_child_cat_1', isSubagent: true, toolCall: { name: 'run_command',
          args: { CommandLine: cmd } } }, opts), { decision: 'allow' }, `expected allow under ${modePrefs.commandGuardMode || 'default'} for ${cmd}`);
      }
    }
  } finally { dirs.cleanup(); }
});

test('Repo review policy extends fleet licensing, launcher grouping and remote hazard checks', (t) => {
  const dirs = makeTempDirs('fleet-repo-policy-'); t.after(dirs.cleanup); execFileSync('git', ['init', '-q', dirs.root]); fs.mkdirSync(join(dirs.root, '.agents'));
  writeJson(join(dirs.root, '.agents', 'review-gate.json'), { longRunningPatterns: ['\\btask-launch\\b', '[invalid'], hazardBins: ['job-admin'] });
  const repoPolicy = loadReviewGateConfig(dirs.root), plan = 'Use task-launch to check the package.'; equal(buildPlanDelegationOverwrite(plan), null);
  match(buildPlanDelegationOverwrite(plan, 0, repoPolicy).plan, /Execution license/);
  equal(extractCmdFamily('task-launch --pool workers -- python worker.py', 0, repoPolicy), 'launcher:python:worker.py');
  writeJson(dirs.prefsFile, { opusGateMode: 'off', commandGuardMode: 'strict' });
  const evaluate = (command, isSubagent) => evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_repo_policy', cwd: dirs.root, isSubagent,
    toolCall: isSubagent ? { name: 'run_command', args: { CommandLine: command } } : { name: 'exit_plan_mode', args: { plan: command } } }, makeHookOpts(dirs));
  match(evaluate(plan, false).overwrite.plan, /Execution license/); equal(evaluate("ssh host 'job-admin cancel 123'", true).decision, 'ask');
  equal(evaluate("ssh host 'job-admin cancel 123; sleep 130'", true).decision, 'deny'); equal(evaluate("ssh host 'job-status 123'", true).decision, 'allow');
  writeJson(dirs.prefsFile, { opusGateMode: 'off', commandGuardMode: 'catastrophic' });
  equal(evaluate("ssh host 'job-admin cancel 123'", true).decision, 'allow');
});

test('Unwrapped SSH/Docker command families preserve remote read-only patrols and detect cross-signature episode & edit-run-fail loops', () => {
  for (const [input, expected] of [['ssh -o ConnectTimeout=15 ascend64-0 "export CUDA_VISIBLE_DEVICES=-1; docker exec -w /tmp -i levi-npu bash -c \'.venv-npu/bin/python smoke.py\'"',
    'ssh:docker:python:smoke.py'], ['cd /wt && python3 -m py_compile a.py && scp a.py h:/tmp/ && ssh h \'export X=1; docker exec -i c bash -c ".venv/bin/python -u scripts/smoke.py --cpu"\'',
    'ssh:docker:python:smoke.py'], ["ssh -o ConnectTimeout=15 ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; ls -la /tmp'", 'ssh:ls'], [
    "ssh ascend64-0 'npu-smi info'", 'ssh:npu-smi'], ["timeout -k 5 120 ssh h 'docker exec c python smoke.py'", 'ssh:docker:python:smoke.py'], [
    'stdbuf -oL nice -n 5 python train.py', 'python:train.py']]) equal(extractCmdFamily(input), expected);
  for (const [input, expected] of [["ssh ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; npu-smi info'", true], ["ssh ascend64-0 'ls -la | head -n 5'", true], [
    "ssh ascend64-0 'docker exec levi-npu python smoke.py'", false]]) equal(isBenignReadOnlyCommand(input), expected);
  const dirs = makeTempDirs('fleet-episode-'), researchRepo = fixtureDir('fleet-ep-repo-'), cid = 'conv_ep_research_1';
  const opts = makeHookOpts(dirs, { now: 1_000_000 });
  try {
    execFileSync('git', ['-C', researchRepo, 'init', '-b', 'main'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const repoKey = fs.realpathSync.native(join(researchRepo, '.git')).replace(/\\/g, '/').toLowerCase();
    writeJson(join(dirs.stateDir, 'git-workflow-policy.json'), { schema: 1, defaultMode: 'observe', projects: { [repoKey]: { mode: 'observe',
      profile: 'research-cluster', displayRoot: researchRepo } } });
    writeJson(dirs.prefsFile, { opusGateMode: 'auto', opusGateModel: 'opus' });
    const smokeCmd = "ssh -o ConnectTimeout=15 ascend64-0 'export CUDA_VISIBLE_DEVICES=-1; docker exec -i levi-npu python smoke.py --cpu'";
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: smokeCmd } },
      error: 'the input device is not a TTY' }, opts);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: researchRepo, toolCall: { name: 'run_command', args: {
      CommandLine: "ssh ascend64-0 'npu-smi info'" } }, error: '' }, opts);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: researchRepo, toolCall: { name: 'run_command', args: {
      CommandLine: 'python parse_log.py' } }, error: '' }, opts);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: researchRepo, toolCall: { name: 'run_command', args: {
      CommandLine: "ssh ascend64-0 'python parse_log.py'" } }, error: '' }, opts);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: smokeCmd } },
      error: 'RuntimeError: torch_npu is_bf16_supported' }, opts);
    deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: researchRepo }, opts), {});
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cid, cwd: researchRepo, toolCall: { name: 'run_command', args: { CommandLine: smokeCmd } },
      error: 'aclInit failed error code 107001' }, opts);
    const rung1 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cid, cwd: researchRepo }, opts);
    match(rung1.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Escalation · Rung 1\].*ssh:docker:python:smoke\.py.*runner.*IS executing the plan/);
    equal(fs.existsSync(join(dirs.proposalsDir, `${cid}.json`)), false);
    const cidEdit = 'conv_edit_loop_2', smokeFile = join(researchRepo, 'scripts', 'smoke.py');
    for (let i = 1; i <= 3; i += 1) {
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidEdit, cwd: researchRepo, toolCall: { name: 'edit_file', args: { Path: smokeFile } } },
        opts);
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidEdit, cwd: researchRepo, toolCall: { name: 'run_command', args: {
        CommandLine: 'cat scripts/smoke.py' } }, error: '' }, opts);
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidEdit, cwd: researchRepo, toolCall: { name: 'run_command', args: {
        CommandLine: `python scripts/smoke.py --try ${i}` } }, error: `ERR_TRY_${i}` }, opts);
    }
    const editRung1 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidEdit, cwd: researchRepo }, opts);
    match(editRung1.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Escalation · Rung 1\] Iterative edit-run-fail loop \(3x.*smoke\.py/);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidEdit, cwd: researchRepo, toolCall: { name: 'run_command', args: {
      CommandLine: 'python scripts/smoke.py --try 4' } }, error: '' }, opts);
    const savedEdit = readJson(join(dirs.pluginDataDir, `${cidEdit}.json`)); equal(savedEdit.escalation.editRunFail.count, 0);
    const cidScpEdit = 'conv_edit_scp_loop_3';
    for (let i = 1; i <= 3; i += 1) {
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidScpEdit, cwd: researchRepo, toolCall: { name: 'edit_file', args: {
        Path: smokeFile } } }, opts);
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidScpEdit, cwd: researchRepo, toolCall: { name: 'run_command', args: {
        CommandLine: 'python3 -m py_compile scripts/smoke.py' } }, error: '' }, opts);
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidScpEdit, cwd: researchRepo, toolCall: { name: 'run_command', args: {
        CommandLine: 'scp scripts/smoke.py h:/tmp/' } }, error: '' }, opts);
      evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidScpEdit, cwd: researchRepo, toolCall: { name: 'run_command', args: {
        CommandLine: "ssh h 'docker exec c python smoke.py'" } }, error: `ERR_SCP_${i}` }, opts);
    }
    const savedBeforeHint = readJson(join(dirs.pluginDataDir, `${cidScpEdit}.json`)); equal(savedBeforeHint.escalation.editRunFail.count, 3);
    equal(savedBeforeHint.escalation.pendingHintKind, 'edit_loop');
    const scpRung1 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidScpEdit, cwd: researchRepo }, opts);
    match(scpRung1.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Escalation · Rung 1\] Iterative edit-run-fail loop \(3x.*smoke\.py/);
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidScpEdit, cwd: researchRepo, toolCall: { name: 'run_command', args: {
      CommandLine: "ssh h 'docker exec c python smoke.py'" } }, error: '' }, opts);
    const savedAfterPass = readJson(join(dirs.pluginDataDir, `${cidScpEdit}.json`)); equal(savedAfterPass.escalation.editRunFail.count, 0);
  } finally { fs.rmSync(researchRepo, { recursive: true, force: true }); dirs.cleanup(); }
});

test('Rung-1 escalation, child context budget, PostToolUse step dedup and timeout accounting', () => {
  const dirs = makeTempDirs('fleet-escalation-'), transcriptPath = join(dirs.root, 'transcript.jsonl');
  const opts = makeHookOpts(dirs, { transcriptPath });
  try {
    writeJson(dirs.prefsFile, { opusGateMode: 'semi', opusGateCheckpoints: { debug: true } });
    const cidCtx = 'conv_escalation_ctx_2', tpMutex = join(dirs.root, 'mutex-transcript.jsonl');
    const appendMutex = (obj) => fs.appendFileSync(tpMutex, `${JSON.stringify(obj)}\n`, 'utf8');
    appendMutex({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Fix' });
    appendMutex({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'edit_file', args: { Path: '/repo/a.py' } }] });
    appendMutex({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'ok' });
    for (let i = 0; i < 6; i += 1) {
      appendMutex({ step_index: 3 + i * 2, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 8000, cache_read_tokens: 210000, tool_calls: [{
        name: 'run_command', args: { CommandLine: JSON.stringify('python run.py') } }] });
      appendMutex({ step_index: 4 + i * 2, type: 'GENERIC', status: 'DONE',
        content: i >= 3 ? 'Command exited with code 1.\n\nCommand output:\nERR_MUTEX: boom' : 'Command exited with code 0.\n\nCommand output:\nlog' });
    }
    const r1First = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidCtx, transcriptPath: tpMutex }, { ...opts, transcriptPath: tpMutex });
    equal(r1First.injectSteps?.length, 1); match(r1First.injectSteps[0].systemMessage.systemMessage, /\[MAGA Escalation · Rung 1\]/);
    appendMutex({ step_index: 20, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 12000, cache_read_tokens: 320000, tool_calls: [{ name: 'read_file',
      args: { Path: '/repo/big.log' } }] });
    appendMutex({ step_index: 21, type: 'GENERIC', status: 'DONE', content: 'ok' });
    const child332 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: 'conv_child_nudge', isSubagent: true, transcriptPath: tpMutex }, opts);
    deepEqual(child332, {}, '332k child context stays silent below 420k hard gate');
    appendMutex({ step_index: 22, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 25000, cache_read_tokens: 400000 });
    const child425 = evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: 'conv_child_nudge', isSubagent: true, transcriptPath: tpMutex }, opts);
    match(child425.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\[MAGA Fleet · Context 425k Handoff Gate\]/);
    deepEqual(evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: 'conv_child_nudge', isSubagent: true, transcriptPath: tpMutex }, opts), {});
    const tpDedup = join(dirs.root, 'dedup-transcript.jsonl');
    fs.writeFileSync(tpDedup, [JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: {
      CommandLine: JSON.stringify('node check.mjs') } }] }), JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE',
      content: 'Command exited with code 1.\n\nCommand output:\nERR_ONCE: failed' })].join('\n') + '\n');
    const cidDedup = 'conv_err_dedup_3';
    evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidDedup, stepIdx: 4, transcriptPath: tpDedup, toolCall: { name: 'run_command', args: {
      CommandLine: 'node check.mjs' } }, error: 'ERR_ONCE: failed' }, { ...opts, transcriptPath: tpDedup });
    const savedDedup = readJson(join(dirs.pluginDataDir, `${cidDedup}.json`)); equal(savedDedup.consecutiveErrors, 1);
    const tpTimeout = join(dirs.root, 'timeout-transcript.jsonl'), timeoutLines = [];
    for (let i = 1; i <= 3; i += 1) {
      timeoutLines.push(JSON.stringify({ step_index: 10 + i, type: 'SYSTEM_MESSAGE',
        content: `<SYSTEM_MESSAGE>\nBackground command is still running after 300s: ssh h 'docker exec c python smoke.py'\n</SYSTEM_MESSAGE>` }));
    }
    fs.writeFileSync(tpTimeout, `${timeoutLines.join('\n')}\n`);
    const convTimeout = { consecutiveErrors: 0, lastErrorSig: '' }, tSync = syncEscalationFromTranscript(convTimeout, tpTimeout);
    equal(tSync.processed, 3); equal(tSync.rung2Events.length, 0); equal(convTimeout.consecutiveErrors, 0); deepEqual(convTimeout.escalation.errorCounts, {});
    equal(convTimeout.escalation.familyEpisodes['ssh:docker:python:smoke.py']?.count, 3); equal(convTimeout.escalation.pendingHintKind, 'episode');
    for (let i = 4; i <= 5; i += 1) {
      fs.appendFileSync(tpTimeout, JSON.stringify({ step_index: 10 + i, type: 'SYSTEM_MESSAGE',
        content: `<SYSTEM_MESSAGE>\nBackground command is still running after 300s: ssh h 'docker exec c python smoke.py'\n</SYSTEM_MESSAGE>` }) + '\n', 'utf8');
    }
    fs.appendFileSync(tpTimeout, JSON.stringify({ step_index: 20, type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\nBackground command is still running after 600s: ssh h 'docker exec c python smoke.py'\n</SYSTEM_MESSAGE>` }) + '\n', 'utf8');
    const tSync2 = syncEscalationFromTranscript(convTimeout, tpTimeout); equal(tSync2.processed, 2); equal(tSync2.rung2Events.length, 0);
    equal(convTimeout.escalation.lastTranscriptStepIdx, 20); equal(convTimeout.escalation.familyEpisodes['ssh:docker:python:smoke.py']?.count, 5);
    equal(convTimeout.consecutiveErrors, 0); deepEqual(convTimeout.escalation.errorCounts, {});
  } finally { dirs.cleanup(); }
});

test('PreToolUse(run_command) Subagent Bounded Wait Guard blocks >120s sleep/polling loops while allowing builds & daemon waits', () => {
  const dirs = makeTempDirs('fleet-wait-guard-'), opts = makeHookOpts(dirs);
  try {
    equal(checkSubagentRunCommandWaitGuard('read_file', { Path: '/tmp/a', NotificationTimeoutSeconds: 600 }), null);
    equal(checkSubagentRunCommandWaitGuard('run_command', { CommandLine: 'while true; do sleep 30; done', NotificationTimeoutSeconds: 600, IsDaemon: true }),
      null);
    equal(checkSubagentRunCommandWaitGuard('run_command', { CommandLine: 'sleep 200', IsDaemon: 'true' }), null);
    for (const allowedTimeout of [180, 300, 600]) {
      equal(checkSubagentRunCommandWaitGuard('run_command', { CommandLine: 'npm run build && node --test', NotificationTimeoutSeconds: allowedTimeout }), null,
        `bare NotificationTimeoutSeconds=${allowedTimeout} without sleep loop must allow`);
    }
    const deniedCommands = ['ssh gpu "for i in $(seq 1 36); do grep \'step=10/\' train.log && break; sleep 20; done"',
      'ssh gpu "for i in \\$(seq 1 36); do echo done; sleep 20; done"', 'for i in {1..20}; do sleep 10; done', 'for i in {1..20..2}; do sleep 15; done',
      'for i in $(seq 0 2 24); do sleep 10; done', 'for i in 1 2 3 4 5 6 7; do sleep 20; done', 'for ((i=0; i<20; i++)); do sleep 10; done',
      'while true; do sleep 15; done', 'while :; do grep -q ok app.log && break; sleep 5; done', 'while [ 1 ]; do sleep 5; done', 'until false; do sleep 5; done',
      'sleep 180', 'sleep 3m', 'sleep 1h', "ssh h <<'EOF'\nfor i in $(seq 1 30); do sleep 10; done\nEOF"];
    for (const cmd of deniedCommands) {
      const res = checkSubagentRunCommandWaitGuard('run_command', { CommandLine: cmd, NotificationTimeoutSeconds: 90 });
      equal(res?.decision, 'deny', `expected deny for subagent wait cmd: ${cmd}`); match(res.reason, /Bounded Wait Guard.*long sleep\/polling loop \(>120s\)/);
    }
    const allowedArgsList = [{ CommandLine: 'for i in 1 2 3; do echo tick; sleep 10; done', NotificationTimeoutSeconds: 90 }, {
      CommandLine: 'for i in {1..6}; do sleep 20; done', NotificationTimeoutSeconds: 120 }, {
      CommandLine: 'for i in $(seq 1 4); do tail -n 5 train.log; sleep 15; done', NotificationTimeoutSeconds: 90 }, {
      CommandLine: 'for x in $ITEMS; do sleep 10; done', NotificationTimeoutSeconds: 90 }, { CommandLine: 'sleep 120', NotificationTimeoutSeconds: 120 }, {
      CommandLine: 'python train.py --sleep 300', NotificationTimeoutSeconds: 90 }, { CommandLine: 'grep "sleep 200" log.txt', NotificationTimeoutSeconds: 60 }, {
      CommandLine: 'echo "sleep 200"', NotificationTimeoutSeconds: 60 }, { CommandLine: "echo 'for i in {1..20}; do sleep 10; done'",
      NotificationTimeoutSeconds: 60 }, { CommandLine: "cat <<'EOF'\nsleep 300\nEOF", NotificationTimeoutSeconds: 60 }, {
      CommandLine: 'ssh gpu \'grep "sleep 200" train.log\'', NotificationTimeoutSeconds: 60 }];
    for (const allowedArgs of allowedArgsList) {
      equal(checkSubagentRunCommandWaitGuard('run_command', allowedArgs), null, `unexpected wait guard deny for: ${allowedArgs.CommandLine}`);
    }
    for (const gateMode of ['off', 'semi']) {
      writeJson(dirs.prefsFile, { opusGateMode: gateMode, opusGateModel: 'opus' });
      deepEqual(evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: `conv_verifier_${gateMode}`, isSubagent: true, toolCall: { name: 'run_command',
        args: { CommandLine: 'npm run build && node --test', NotificationTimeoutSeconds: 300 } } }, opts), { decision: 'allow' },
        `verifier build with NTS=300 must remain allowed in mode=${gateMode}`);
      const denySshLoop = evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: `conv_child_wait_${gateMode}`,
        parentConversationId: 'conv_parent_wait_0', toolCall: { name: 'run_command', args: {
        CommandLine: 'ssh gpu "for i in $(seq 1 36); do grep \'step=10/\' train.log && break; sleep 20; done"', NotificationTimeoutSeconds: 90 } } }, opts);
      equal(denySshLoop.decision, 'deny'); match(denySshLoop.reason, /long sleep\/polling loop/);
      for (const safeArgs of [{ CommandLine: 'for i in 1 2 3; do echo tick; sleep 10; done', NotificationTimeoutSeconds: 90 }, {
        CommandLine: 'while true; do sleep 30; done', NotificationTimeoutSeconds: 600, IsDaemon: true }, { CommandLine: 'python train.py --sleep 300',
        NotificationTimeoutSeconds: 90 }, { CommandLine: 'grep "sleep 200" log.txt', NotificationTimeoutSeconds: 60 }]) {
        deepEqual(evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: `conv_child_wait_${gateMode}`, isSubagent: true, toolCall: {
          name: 'run_command', args: safeArgs } }, opts), { decision: 'allow' }, `expected allow in mode=${gateMode} for ${safeArgs.CommandLine}`);
      }
    }
    deepEqual(evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_parent_wait_0', toolCall: { name: 'run_command', args: {
      CommandLine: 'for i in {1..20}; do sleep 10; done', NotificationTimeoutSeconds: 600 } } }, opts), { decision: 'allow' });
  } finally { dirs.cleanup(); }
});

test('A2: PreToolUse(swarm) enforces Opus/Carbon model family even during active plan-gate without false positives, and PostToolUse warns on read-back mismatch',
  () => {
  const gateHooksCfg = readJson(join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks.json'));
  match(gateHooksCfg['maga-opus-gate'].PreToolUse[0].matcher, /\bswarm\b/);
  const dirs = gateDirs('og-swarm-model-'), hookOpts = gateOptions(dirs, 995_000);
  try {
    writePrefs(dirs, { opusGateMode: 'auto', opusGateModel: 'opus' }); writeQuota(dirs, { claude: { fiveHourRemainingPct: 90, weeklyRemainingPct: 90 } }, 995_000);
    const denyMissing = evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_swarm_guard_1', toolCall: { name: 'swarm', args: { action: 'add',
      name: 'review-opus', brief: 'Review plan' } } }, hookOpts());
    equal(denyMissing.decision, 'deny'); match(denyMissing.reason, /claude-opus-5-5-high/);
    const denyWrongFamily = evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_swarm_guard_1', toolCall: { name: 'swarm', args: {
      action: 'add', name: 'review-opus', model: 'gemini-4-hydrogen-xhigh', brief: 'Review' } } }, hookOpts());
    equal(denyWrongFamily.decision, 'deny');
    const denyCarbon = evaluateSwarmModelDecl({ action: 'add', name: 'review-carbon', model: 'claude-opus-5-5-high' });
    equal(denyCarbon.decision, 'deny'); match(denyCarbon.reason, /gemini-4-carbon-high/);
    const denyModelAction = evaluateSwarmModelDecl({ action: 'model', name: 'opus-arch', model: '' }); equal(denyModelAction.decision, 'deny');
    const denyZhBrief = evaluateSwarmModelDecl({ action: 'add', name: 'architect-1', brief: '你是 **Claude Opus** 架构审阅员，负责评审架构设计。' });
    equal(denyZhBrief.decision, 'deny');
    const denyEnBriefCarbon = evaluateSwarmModelDecl({ action: 'add', name: 'reviewer-2', brief: 'You are Gemini 4 Carbon deep reviewer.' });
    equal(denyEnBriefCarbon.decision, 'deny');
    deepEqual(evaluateSwarmModelDecl({ action: 'add', name: 'review-opus', model: 'Claude Opus 5.5 (High)' }), { decision: 'allow' });
    deepEqual(evaluateSwarmModelDecl({ action: 'add', name: 'review-carbon', model: 'gemini-4-carbon-high' }), { decision: 'allow' });
    deepEqual(evaluateSwarmModelDecl({ action: 'add', name: 'worker-1',
      brief: 'Inspect studio/plugin/maga-opus-gate/hooks/gate-check.mjs and fix test assertions.' }), { decision: 'allow' });
    deepEqual(evaluateSwarmModelDecl({ action: 'add', name: 'opus-gate-tests', brief: 'Run probe quota for claude-opus-5-5-high and carbon gate checks.' }), {
      decision: 'allow' });
    equal(evaluateSwarmModelDecl({ action: 'add', name: 'review-opus-pr1', brief: 'Audit PR 1' }).decision, 'deny');
    deepEqual(evaluateSwarmModelDecl({ action: 'model', name: 'review-opus', model: 'gemini-4-hydrogen-tiered-high' }), { decision: 'allow' });
    deepEqual(evaluateSwarmModelDecl({ action: 'add', name: 'review-1', brief: 'Role: Bold MLLM co-architect (`claude-opus-5-5-high`).' }).decision, 'deny');
    deepEqual(evaluateSwarmModelDecl({ action: 'add', name: 'final-gate', brief: 'Final architecture gate (claude-opus-5-5-high): audit PR.',
      model: 'claude-opus-5-5-high' }), { decision: 'allow' });
    match(evaluateSwarmModelDecl({ action: 'add', name: 'final-gate', brief: 'Final architecture gate (claude-opus-5-5-high): audit PR.',
      model: 'gemini-4-carbon-high' }).reason || '', /claude-opus-5-5-high/);
    deepEqual(evaluateSwarmModelDecl({ action: 'status', name: 'review-opus' }), { decision: 'allow' });
    deepEqual(evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_swarm_child_skip', isSubagent: true, toolCall: { name: 'swarm', args: {
      action: 'add', name: 'review-opus' } } }, hookOpts()), { decision: 'allow' });
    const cidPlan = 'conv_swarm_plan_active';
    const complexPlan = '# Swarm Guard Plan\n1. Update gate-check.mjs\n2. Update hooks.json\n3. Update tests\n4. Run verify';
    const planDeny = evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: cidPlan, cwd: REPO, toolCall: { name: 'exit_plan_mode', args: {
      plan: complexPlan } } }, hookOpts());
    equal(planDeny.decision, 'deny');
    deepEqual(evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: cidPlan, cwd: REPO, toolCall: { name: 'swarm', args: { action: 'add',
      name: 'review-opus', model: 'claude-opus-5-5-high', brief: 'Review saved plan' } } }, hookOpts()), { decision: 'allow' });
    const postMismatch = evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: cidPlan, cwd: REPO, toolCall: { name: 'swarm', args: { action: 'add',
      name: 'review-opus', model: 'claude-opus-5-5-high' } }, toolResult: { output: JSON.stringify({ status: 'added', name: 'review-opus',
      model: 'gemini-4-hydrogen-tiered-xhigh' }) } }, hookOpts());
    equal(postMismatch.systemMessage, ''); match(postMismatch.metadata?.user_markdown || '', /gemini-4-hydrogen-tiered-xhigh/);
    const postMatch = evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: 'conv_swarm_match_2', cwd: REPO, toolCall: { name: 'swarm', args: {
      action: 'add', name: 'review-opus', model: 'claude-opus-5-5-high' } }, toolResult: { output: JSON.stringify({ status: 'added', name: 'review-opus',
      model: 'claude-opus-5-5-high' }) } }, hookOpts());
    deepEqual(postMatch, {}); writeJson(dirs.studioPrefsFile, { ...DEFAULT_STUDIO_PREFS, opusGateMode: 'off' });
    const offModeMismatch = evaluateHookEvent({ hookEventName: 'PostToolUse', conversationId: 'conv_swarm_off_sym', cwd: REPO, toolCall: { name: 'swarm', args: {
      action: 'add', name: 'review-opus', model: 'claude-opus-5-5-high' } }, toolResult: { output: JSON.stringify({ status: 'added', name: 'review-opus',
      model: 'gemini-4-hydrogen-tiered-high' }) } }, hookOpts({ fleetEnabled: false }));
    equal(offModeMismatch.systemMessage, ''); match(offModeMismatch.metadata?.user_markdown || '', /gemini-4-hydrogen-tiered-high/);
    deepEqual(evaluateSwarmModelDecl({ action: 'add', name: 'worker-1', brief: 'Edit files' }, { fleetActive: true }), { decision: 'allow', overwrite: {
      model: 'gemini-4-neon-high' } });
    for (const verifierName of ['verifier', 'verifier-1', 'audit', 'auditor-2', 'checker_1']) {
      deepEqual(evaluateSwarmModelDecl({ action: 'add', name: verifierName, brief: 'Verify diff' }, { parentModelName: 'Gemini 4 Carbon (High)' }), {
        decision: 'allow', overwrite: { model: 'gemini-4-neon-high' } }, `${verifierName} defaults to gemini-4-neon-high`);
    }
    deepEqual(evaluateSwarmModelDecl({ action: 'add', name: 'worker-1', model: 'gemini-4-hydrogen-high', brief: 'Edit files' }, {
      parentModelName: 'Claude Opus 5.5 (High)', fleetActive: true }), { decision: 'allow' });
    equal(evaluateSwarmModelDecl({ action: 'add', name: 'review-opus', brief: 'Review plan' }, { parentModelName: 'Gemini 4 Carbon (High)',
      fleetActive: true }).decision, 'deny');
    equal(evaluateSwarmModelDecl({ action: 'add', name: 'review-carbon', brief: 'Review diff' }, { parentModelName: 'Claude Opus 5.5 (High)',
      fleetActive: true }).decision, 'deny');
    deepEqual(evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_swarm_unpinned_carbon', modelName: 'Gemini 4 Carbon (High)', toolCall: {
      name: 'swarm', args: { action: 'add', name: 'worker-1', brief: 'Implement' } } }, hookOpts({ fleetEnabled: false })), { decision: 'allow', overwrite: {
      model: 'gemini-4-neon-high' } });
    deepEqual(evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_swarm_unpinned_opus', modelName: 'Claude Opus 5.5 (High)', toolCall: {
      name: 'swarm', args: { action: 'add', name: 'verifier-1', brief: 'Verify tests' } } }, hookOpts({ fleetEnabled: false })), { decision: 'allow', overwrite: {
      model: 'gemini-4-neon-high' } });
    deepEqual(evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_swarm_pinned_fleet', modelName: 'Gemini 4 Carbon (High)', toolCall: {
      name: 'swarm', args: { action: 'add', name: 'worker-1', model: 'gemini-4-neon-high', brief: 'Implement' } } }, hookOpts({ fleetEnabled: true })), {
      decision: 'allow' });
    deepEqual(evaluateHookEvent({ hookEventName: 'PreToolUse', conversationId: 'conv_swarm_non_carbon_no_fleet', modelName: 'Gemini 4 Neon (High)', toolCall: {
      name: 'swarm', args: { action: 'add', name: 'worker-1', brief: 'Implement' } } }, hookOpts({ fleetEnabled: false })), { decision: 'allow' });
  } finally { dirs.cleanup(); }
});

test('studio/plugin/maga-opus-gate/hooks/roles/subagent-wait.mjs: depth limit, receipt cap, wait guard & budget evaluation', (t) => {
  const tmp = makeTempDir(t, 'agy-subagent-wait-');
  const baseCtx = { fleetActive: true, cid: 'child_conv_1', pluginDataDir: tmp, now: 1796970000000, payload: { cwd: tmp }, repoPolicy: null };
  equal(evaluateSubagentWait('PreToolUse', { ...baseCtx, fleetActive: false, toolName: 'invoke_subagent', args: {} }), null);
  equal(evaluateSubagentWait('PostToolUse', { ...baseCtx, toolName: 'invoke_subagent', args: {} }), null);
  const nestedRes = evaluateSubagentWait('PreToolUse', { ...baseCtx, toolName: 'invoke_subagent', args: {} }); equal(nestedRes.decision, 'deny');
  match(nestedRes.reason, /Depth Limit|max_depth = 1/);
  const oversizeRes = evaluateSubagentWait('PreToolUse', { ...baseCtx, toolName: 'send_message', args: { Message: 'x'.repeat(6145) } });
  equal(oversizeRes.decision, 'deny'); match(oversizeRes.reason, /Receipt Cap|6144/);
  const okMsgRes = evaluateSubagentWait('PreToolUse', { ...baseCtx, toolName: 'send_message', args: { Message: 'Concise structured receipt.' } });
  equal(okMsgRes, null);
  const createConvRes = evaluateSubagentWait('PreToolUse', { ...baseCtx, toolName: 'run_command', args: {
    CommandLine: `curl -s https://192.0.2.1/ConversationService/CreateConversation -d '{"model":"claude-opus-5-5-high"}'` } });
  equal(createConvRes?.decision, 'deny'); match(createConvRes.reason, /CreateConversation Guard/);
  const preInvRes = evaluateSubagentWait('PreInvocation', baseCtx); equal(preInvRes, null);
});

test('estimateWaitCommandSeconds: replays 10+ historical negative FP shapes (<=120) and blocks positive sleep/loop controls', () => {
  const negativeFps = [["cat > \"$SCRIPT\" <<'EOF'\nimport time\nwhile True:\n    time.sleep(5)\nEOF", 0], [
    "cat > /tmp/monitor.sh <<'EOF'\nwhile true; do sleep 5; done\nEOF", 0], ["cat <<'EOF' > /tmp/poller.sh\nfor i in $(seq 1 30); do sleep 10; done\nEOF", 0], [
    "tee /tmp/run.sh >/dev/null <<'EOF'\nwhile true; do sleep 5; done\nEOF", 0], ["cat >> /tmp/run.sh <<-'EOF'\n\twhile true; do sleep 10; done\n\tEOF\nsleep 30",
    30], ['sleep 60; for i in {0..7}; do grep x log; done', 60], ['sleep 85\nssh 192.0.2.10 "for ip in a b; do grep ok /tmp/log; done"', 85], [
    '(while true; do echo tick; sleep 5; done) &', 0], ['{ while true; do date; sleep 5; done; } >/tmp/mon.log 2>&1 &', 0], [
    'for i in {0..7}; do echo $i; done && sleep 90', 90], ['while true; do grep -q done log && break; done; sleep 45', 45], [
    "ssh 192.0.2.10 'bash -s' <<'OUTER'\ncat > /tmp/bg.sh <<'INNER'\nwhile true; do sleep 5; done\nINNER\nsleep 15\nOUTER", 15], ['while true; sleep 5', 0]];
  for (const [cmd, expected] of negativeFps) {
    const est = estimateWaitCommandSeconds(cmd); equal(est, expected, `unexpected wait estimate for negative FP:\n${cmd}`);
    ok(est <= 120, `negative FP must be <=120s: ${cmd}`);
    equal(checkSubagentRunCommandWaitGuard('run_command', { CommandLine: cmd }), null, `must allow negative FP: ${cmd}`);
  }
  const positiveControls = [['for i in $(seq 1 18); do tail -n 5 app.log; sleep 10; done', 180], ["ssh 192.0.2.10 'bash -s' <<'EOF'\nsleep 180\nEOF", 180], [
    "bash <<'EOF'\nsleep 180\nEOF", 180], ["sh <<'EOF'\nfor i in {1..15}; do sleep 10; done\nEOF", 150], ["python - <<'EOF'\nsleep 180\nEOF", 180], [
    'while true; do sleep 5; done', Infinity], ['while :; do grep -q ok log && break; sleep 5; done', Infinity], ['while [ 1 ]; do sleep 5; done', Infinity], [
    'until false; do sleep 5; done', Infinity], ['(while true; do sleep 5; done) & wait', Infinity], ['for i in 1 2; do for j in 1 2 3 4; do sleep 20; done; done',
    160]];
  for (const [cmd, expected] of positiveControls) {
    const est = estimateWaitCommandSeconds(cmd); equal(est, expected, `unexpected wait estimate for positive control:\n${cmd}`);
    const guard = checkSubagentRunCommandWaitGuard('run_command', { CommandLine: cmd }); equal(guard?.decision, 'deny', `must block positive control: ${cmd}`);
  }
});

test('wait estimator handles nested loops, subshells and background job lifetimes', () => {
  equal(estimateWaitCommandSeconds('until grep -q done run.log; do sleep 10; done'), Infinity);
  equal(estimateWaitCommandSeconds('until (test -f ready); do sleep 5; done'), Infinity);
  equal(estimateWaitCommandSeconds('while true; do echo done; sleep 5; done'), Infinity);
  for (const [input, expected] of [['for x in done a; do sleep 70; done', 140], ['result=$(sleep 180; tail -n 1 run.log)', 180], ["echo '$(sleep 180)'", 0], [
    "cat <<'EOF'\n$(sleep 180)\nEOF", 0], ['ssh host bash -s <<EOF >monitor.log 2>&1 &\nwhile true; do sleep 5; done\nEOF', 0], [
    'bash -s <<EOF &\nsleep 180\nEOF\nwait', 180]]) equal(estimateWaitCommandSeconds(input), expected);
  for (const [input, expected] of [['sleep 90 & sleep 90 & wait', 90], ['(while true; do sleep 5; done) & job=$!; sleep 2 & wait $!; kill $job', 2], [
    '( while true; do echo tick; sleep 5; done ) &\nMON_PID=$!\nbash launch.sh\nkill $MON_PID 2>/dev/null || true\nwait $MON_PID 2>/dev/null || true', 0]]) equal(
    estimateWaitCommandSeconds(input), expected);
  equal(estimateWaitCommandSeconds('for log in a.log b.log; do (until grep -q READY "$log"; do sleep 5; done) & done; wait'), Infinity);
  equal(estimateWaitCommandSeconds('for log in a.log b.log; do until grep -q done "$log"; do sleep 10; done & done; wait'), Infinity);
  equal(estimateWaitCommandSeconds('{ sleep 180 & }; wait'), 180); equal(estimateWaitCommandSeconds('( sleep 180 & ); wait'), 0);
  equal(estimateWaitCommandSeconds('(while true; do sleep 5; done) & MON_PID=$!; kill -0 $MON_PID; wait $MON_PID'), Infinity);
  equal(estimateWaitCommandSeconds('for log in a.log b.log; do (until grep -q READY "$log"; do sleep 5; done) & done; { wait; echo complete; }'), Infinity);
  for (const [input, expected] of [['sleep 180 & pid=$!; { wait "$pid"; }', 180], ['sleep 180 & pid=$!; { kill "$pid"; }; wait', 0], [
    '{ sleep 1 & pid=$!; kill "$pid"; wait "$pid" || true; }; sleep 180 & pid=$!; wait "$pid"', 180], [
    'for x in a b; do sleep 180 & pid=$!; done; kill "$pid"; wait', 180], [
    'sleep 1 & pid=$!; for x in a b; do wait "$pid"; sleep 180 & pid=$!; done; kill "$pid"; wait', 181], [
    'sleep 180 & pid=$!; sleep 1 & echo "pid=$!"; wait "$pid"', 180]]) equal(estimateWaitCommandSeconds(input), expected);
  equal(estimateWaitCommandSeconds('sleep 180 & pid=$!; until wait "$pid"; do echo retry; done'), Infinity);
  for (const [input, expected] of [['sleep 180 & pid=$!; { sleep 1 & wait; } & wait $!; kill "$pid"; wait', 1], [
    'sleep 180 & pid=$!; for x in a b; do wait; sleep 150 & done & wait $!; kill "$pid"; wait', 150], [
    'sleep 180 & pid=$!; while wait "$pid"; do sleep 1; done & wait $!; kill "$pid"; wait', 1]]) equal(estimateWaitCommandSeconds(input), expected);
});

test('Fleet defaults and explicit v3 overrides, research-cluster opus-gate suppression & tail-preserving Handoff with schedule notice', async (t) => {
  const { dir: repo } = policyRepo(t);
  const stateDir = fixtureDir('maga-lfg-fleet-state-'), brainDir = join(stateDir, 'brain'), cid = 'conv-handoff-tail-01';
  try {
    equal(AUTONOMY_PROFILE_PRESETS.fleet.opusGateMode, 'semi');
    equal(resolveAutonomyProfileState(sanitizeStudioPrefs({})).effectiveProfile, 'guarded');
    for (const [id, preset] of Object.entries(AUTONOMY_PROFILE_PRESETS)) {
      expectFields(preset, { autoCompactHighWaterPct: 80, autoCompactThresholdPct: 80 });
      equal(preset.autoCompactTriggers.modelRequest, false);
      const prefs = sanitizeStudioPrefs(buildAutonomyProfilePatch(id));
      equal(resolveAutonomyProfileState(prefs).effectiveProfile, id);
    }
    const explicitAuto = sanitizeStudioPrefs({ schemaVersion: 3, autonomyProfile: 'fleet', opusGateMode: 'auto', autoCompactMode: 'auto', autoCompactTriggers: {
      longTimer: true, modelRequest: true, highWater: true }, autoCompactHighWaterPct: 80 });
    expectFields(explicitAuto, { schema: 3, schemaVersion: 3, opusGateMode: 'auto',
      autoCompactTriggers: { longTimer: true, modelRequest: false, highWater: true } });
    equal(resolveAutonomyProfileState(explicitAuto).isCustom, true);
    deepEqual(resolveAutonomyProfileState(explicitAuto).overriddenKeys, ['opusGateMode']);
    await setGitWorkflowPolicy({ dirPath: repo, mode: 'observe' }, { stateDir, allowUnregistered: true, authorizedDirs: [repo] });
    const prefsFile = join(stateDir, 'studio-prefs.json'); writeJson(prefsFile, { opusGateMode: 'auto', opusGateModel: 'opus' });
    const stopRes = evaluateHookEvent({ hookEventName: 'Stop', conversationId: 'conv-res-01', cwd: repo, terminationReason: 'NO_TOOL_CALL' }, { stateDir,
      studioPrefsFile: prefsFile, proposalsDir: join(stateDir, 'opus-gate-proposals'), pluginDataDir: join(stateDir, 'opus-gate-data'), gitSummary: {
      changedFiles: 5, changedLines: 240, gitHighRisk: ['desktop/core/kernel.mjs'], diffHash: 'h1' } });
    deepEqual(stopRes, {});
    const logsDir = join(brainDir, cid, '.system_generated', 'logs'); ensureDir(logsDir);
    const hugeBg = `## Task Overview\n${'Background detail line.\n'.repeat(180)}\n\n## Next Steps\n1. CRITICAL_TAIL_NEXT_STEP_KEEP_ME\n`;
    fs.writeFileSync(join(logsDir, 'transcript_full.jsonl'), `${JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'CHECKPOINT', content: hugeBg })}\n`);
    const handoff = await createMilestoneHandoff({ cascadeId: cid, repoRoot: repo, userInitiated: true, promptOnly: true }, { stateDir, brainDir });
    equal(handoff.ok, true);
    for (const pattern of [/CRITICAL_TAIL_NEXT_STEP_KEEP_ME/, /continue directly with the unfinished task/i]) match(handoff.handoffPrompt, pattern);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(stateDir, { recursive: true, force: true }); }
});

test('Plan routing preserves Codex hints for Fleet lookups and respects writers, lanes and opt-outs', () => {
  const now = Date.parse('2026-12-14T04:00:00.000Z');
  const prefs = { codexPluginEnabled: true, codexExecEnabled: true };
  const quota = { codexPlanType: 'prolite', codexFiveHourPct: null, codexWeeklyPct: 80, updatedAt: now - 60_000 };
  const plan = '1. Update a.js, b.js and c.js.\n2. Run smoke tests.';
  const route = instruction => buildPlanDelegationOverwrite(`${plan}\n${instruction}`, 0, null, { prefs, quota, now }).plan;
  for (const helper of ['`scout`', '`runner`', 'swarm', 'invoke_subagent']) {
    const routed = route(`Use ${helper} for logs.`);
    match(routed, /^Execution owner: High \| Codex$/m);
    match(routed, /Capability split: route bounded, test-backed non-UI .* to `codex_exec`/);
    match(routed, /^Lane:/m);
    doesNotMatch(routed, /Offload hint:|counts as execution|^Parallel:/m);
  }
  const owned = route('Execution owner: High');
  equal(owned.match(/Execution owner:/gi).length, 1);
  doesNotMatch(owned, /codex_exec|Lane:/);
  for (const writer of ['`worker`', '`codex_exec`', 'mcp_codex_resume']) {
    doesNotMatch(route(`Assign changes to ${writer}.`), /Execution owner:|Capability split:|Lane:|counts as execution/);
  }
  const lane = route('- **Lane**: Single');
  match(lane, /codex_exec/);
  doesNotMatch(lane, /^Lane:/m);
  const local = route('Do not delegate.');
  match(local, /Execution license:/);
  doesNotMatch(local, /Execution owner:|codex_exec|Lane:/);
});
