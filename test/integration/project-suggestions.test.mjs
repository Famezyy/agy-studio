import { deepEqual, equal, match, notEqual, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path, { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createProjectUsageRuntime } from '../../desktop/modules/project-usage.mjs';
import { createUsageHistory } from '../../vendor/agy-capsule/usage_history.mjs';
import { motionThemes } from '../../vendor/agy-capsule/motion_themes.mjs';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(TEST_DIR, '..', '..');
const HERMETIC_STATE = fixtureDir('maga-proj-sugg-state-');
process.env.ANTI_CLAUDE_STATE_DIR = HERMETIC_STATE;
process.on('exit', () => { try { fs.rmSync(HERMETIC_STATE, { recursive: true, force: true }); } catch {} });
const { DEFAULT_SUGGESTIONS_MODEL, DEFAULT_GEMINI_BASE_URL, SUGGESTIONS_PROMPT_VERSION, extractMergedBranchesFromCommits, loadProjectSuggestionsConfig,
  getPublicProjectSuggestionsConfig, saveProjectSuggestionsConfig, readTranscriptTailSummary, collectProjectBriefAsync, getProjectSuggestions,
  testProjectSuggestionsConfig } = await import('../../core/daemon/services/project-suggestions.mjs');
const { sanitizeStudioPrefs } = await import('../../core/daemon/prefs-bundle.mjs');
function makeSandbox() {
  const root = fs.realpathSync(fixtureDir('maga-sugg-unit-')), projDir = join(root, 'repo');
  const wtDir = join(root, 'repo-wt', 'feat-demo'), brainDir = join(root, 'brain'), cacheDir = join(root, 'cache');
  const convWtDir = join(root, 'conv-wt'), configFile = join(root, 'project-suggestions-config.json'); ensureDir(projDir); ensureDir(wtDir); ensureDir(brainDir);
  ensureDir(cacheDir); ensureDir(convWtDir);
  return { root, projDir, wtDir, brainDir, cacheDir, convWtDir, configFile, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('project-suggestions config: 0o600 permissions, key masking, partial save preservation, clear, env fallback & sanitization', () => {
  const sb = makeSandbox();
  try {
    const emptyCfg = getPublicProjectSuggestionsConfig({ configFile: sb.configFile, env: {} }); expectFields(emptyCfg, { hasApiKey: false, apiKeySource: 'none' });
    equal(emptyCfg.model, DEFAULT_SUGGESTIONS_MODEL); equal(emptyCfg.baseUrl, DEFAULT_GEMINI_BASE_URL);
    const saved = saveProjectSuggestionsConfig({ apiKey: 'AIzaTestSecretKey9876', model: '../bad-model', baseUrl: 'http://untrusted.example.com' }, {
      configFile: sb.configFile, env: {} });
    expectFields(saved, { hasApiKey: true, apiKeySource: 'config', apiKeyMask: 'AIza••••9876' }); equal(saved.model, DEFAULT_SUGGESTIONS_MODEL);
    equal(saved.baseUrl, DEFAULT_GEMINI_BASE_URL); equal('apiKey' in saved, false);
    if (process.platform !== 'win32') { const mode = fs.statSync(sb.configFile).mode & 0o777; equal(mode, 0o600); }
    const updated = saveProjectSuggestionsConfig({ enabled: false, model: 'gemini-2.5-flash', baseUrl: 'http://127.0.0.1:8787/' }, { configFile: sb.configFile,
      env: {} });
    expectFields(updated, { enabled: false, model: 'gemini-2.5-flash', baseUrl: 'http://127.0.0.1:8787', hasApiKey: true });
    equal(loadProjectSuggestionsConfig({ configFile: sb.configFile, env: {} }).apiKey, 'AIzaTestSecretKey9876');
    const cleared = saveProjectSuggestionsConfig({ clearApiKey: true }, { configFile: sb.configFile, env: {} });
    expectFields(cleared, { hasApiKey: false, apiKeySource: 'none' });
    const envFallback = getPublicProjectSuggestionsConfig({ configFile: sb.configFile, env: { GEMINI_API_KEY: 'AIzaEnvFallback1234' } });
    expectFields(envFallback, { hasApiKey: true, apiKeySource: 'env', apiKeyMask: 'AIza••••1234' });
    const sanitizedStudio = sanitizeStudioPrefs({ apiKey: 'AIzaLeaked', modelEffortPicker: true }); equal('apiKey' in sanitizedStudio, false);
  } finally { sb.cleanup(); }
});

test('readTranscriptTailSummary & collectProjectBriefAsync: 256KB tail read, USER_EXPLICIT, head+tail summary, merged-branch reconciliation & fingerprint invalidation',
  async () => {
  const sb = makeSandbox();
  try {
    const convId = '11111111-2222-4333-8444-555555555555', mergedConvId = '22222222-3333-4444-8555-666666666666';
    const logsDir = join(sb.brainDir, convId, '.system_generated', 'logs'); ensureDir(logsDir);
    const transcriptPath = join(logsDir, 'transcript.jsonl');
    const filler = JSON.stringify({ source: 'MODEL', type: 'GENERIC', content: 'x'.repeat(1800) });
    const oldLines = Array.from({ length: 50 }, () => filler).join('\n');
    const recentUser = JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-26T03:15:00+08:00',
      content: '<USER_REQUEST>\nFix worktree handoff bug in daemon\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time: 2026\n</ADDITIONAL_METADATA>' });
    const middleModelPadding = 'A'.repeat(260) + ' ' + 'M'.repeat(260);
    const recentModel = JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-26T03:18:45+08:00',
      content: `HeadStatus: Root cause located in worktrees.mjs. ${middleModelPadding} TailConclusion: All tests verified and deployed.` });
    fs.writeFileSync(transcriptPath, `${oldLines}\n${recentUser}\n${recentModel}\n`);
    const art1 = join(sb.brainDir, convId, 'implementation_plan.md'), art2 = join(sb.brainDir, convId, 'notes.md');
    fs.writeFileSync(art1, '# Plan\n'); fs.writeFileSync(art2, '# Notes\n');
    const tail = readTranscriptTailSummary(convId, sb.brainDir);
    expectFields(tail, { lastUserText: 'Fix worktree handoff bug in daemon', lastCreatedAt: '2026-11-26T03:18:45+08:00' });
    for (const pattern of [/HeadStatus: Root cause located in worktrees\.mjs/, /TailConclusion: All tests verified and deployed\./]) match(tail.lastModelText,
      pattern);
    equal(tail.artifacts.length, 2);
    const execGitMock = async (dir, args) => {
      if (dir === sb.projDir && args[0] === 'log') {
        return ["4abf39f\x1fMerge branch 'feat/already-merged'\x1f5 minutes ago\x1f1795634000",
          'c8fd986\x1ffix(projects): header polish\x1f10 minutes ago\x1f1795633700'].join('\n');
      }
      if (dir === sb.projDir && args[0] === 'rev-list') { return '2\t0\n'; }
      if (dir === sb.wtDir && args[0] === 'log') { return '3ee580a\x1ffeat(demo): work in progress\x1f1 hour ago\n'; }
      return null;
    };
    const opts = { brainDir: sb.brainDir, convWtDir: sb.convWtDir, execGitAsync: execGitMock, worktrees: [{ path: sb.projDir, realPath: sb.projDir, branch: 'main',
      isMain: true, ahead: 0, git: { changedFiles: 0 } }, { path: sb.wtDir, realPath: sb.wtDir, branch: 'feat/demo', isMain: false, ahead: 2, git: {
      changedFiles: 1 } }], wsStatus: { ok: true, git: { branch: 'main', changedFiles: 0 }, recentCommits: [{ hash: 'abc1234', subject: 'feat: init',
      relTime: '5m' }] }, convWorktreeMap: { entries: { [convId]: { cid: convId, branch: 'feat/demo', worktreePath: sb.wtDir }, [mergedConvId]: {
      cid: mergedConvId, branch: 'feat/already-merged', worktreePath: sb.projDir } } } };
    const brief1 = await collectProjectBriefAsync({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 1000 }, { id: mergedConvId,
      title: 'Already merged chat', updatedAt: 900 }], lang: 'en' }, opts);
    const brief2 = await collectProjectBriefAsync({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 1000 }, { id: mergedConvId,
      title: 'Already merged chat', updatedAt: 900 }], lang: 'en' }, opts);
    equal(SUGGESTIONS_PROMPT_VERSION, 2); equal(brief1.ok, true); equal(brief1.fingerprint, brief2.fingerprint);
    expectFields(brief1.git, { aheadOfUpstream: 2, mergedBranches: ['feat/already-merged'] });
    equal(extractMergedBranchesFromCommits(brief1.git.recentCommits).get('feat/already-merged')?.hash, '4abf39f');
    equal(brief1.activeWorktrees[1].latestCommit?.hash, '3ee580a'); equal(brief1.conversations[0].branch, 'feat/demo');
    equal(brief1.conversations[0].branchStatus, 'active_dirty'); equal(brief1.conversations[1].branchStatus, 'already_merged_into_main');
    equal(brief1.conversations[1].mergedCommit, '4abf39f'); equal(brief1.conversations[1].worktreePath, '');
    const briefDiff = await collectProjectBriefAsync({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 1000 }], lang: 'zh' }, opts);
    notEqual(brief1.fingerprint, briefDiff.fingerprint);
  } finally { sb.cleanup(); }
});

test('getProjectSuggestions & testProjectSuggestionsConfig: Gemini 3.8 Flash payload, hallucination guard, caching, cooldown, dedupe & error mapping',
  async () => {
  const sb = makeSandbox();
  try {
    const convId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'; ensureDir(join(sb.brainDir, convId));
    saveProjectSuggestionsConfig({ apiKey: 'AIzaMockKey123456', model: 'gemini-3.8-flash' }, { configFile: sb.configFile });
    let fetchCount = 0;
    let capturedReq = null;
    const mockFetch = async (url, init) => {
      fetchCount += 1; capturedReq = { url, init, body: JSON.parse(init.body) }; await new Promise((r) => setTimeout(r, 15));
      return { ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true,
        text: 'Internal chain-of-thought reasoning that is not valid JSON...' }, { text: JSON.stringify({ suggestions: [{ label: 'Finish feat/demo tests',
        reason: 'Follows Fix handoff on feat/demo', prompt: 'In worktree feat/demo, add regression tests and run npm test.', sourceConvId: convId,
        sourceTitle: 'Fix handoff', branch: 'feat/demo', worktreePath: sb.wtDir, anchorFiles: ['core/daemon/services/project-suggestions.mjs',
        '../outside/secret.txt'] }, { label: 'Hallucinated worktree check', reason: 'Should drop fake worktreePath & fake convId',
        prompt: 'Check docs and clean up.', sourceConvId: '99999999-9999-4999-8999-999999999999', branch: 'main', worktreePath: '/tmp/nonexistent-worktree-path',
        anchorFiles: ['/etc/passwd'] }, { label: 'Merged branch check', reason: 'Should strip already-merged branch and its worktreePath',
        prompt: 'Run post-merge check.', sourceConvId: convId, branch: 'feat/done-already', worktreePath: sb.projDir, anchorFiles: [] }] }) }] } }],
        usageMetadata: { totalTokenCount: 420 } }) };
    };
    let nowMs = 1_700_000_000_000;
    const baseOpts = { configFile: sb.configFile, cacheDir: sb.cacheDir, brainDir: sb.brainDir, convWtDir: sb.convWtDir, fetchImpl: mockFetch, nowFn: () => nowMs,
      cooldownMs: 60_000, skipGitExec: true, worktrees: [{ path: sb.projDir, realPath: sb.projDir, branch: 'main', isMain: true, ahead: 0, git: {
      changedFiles: 0 } }, { path: sb.wtDir, realPath: sb.wtDir, branch: 'feat/demo', isMain: false, ahead: 1, git: { changedFiles: 0 } }], wsStatus: { ok: true,
      git: { branch: 'main', changedFiles: 0 }, recentCommits: [{ hash: '1111111', subject: "Merge branch 'feat/done-already'", relTime: '1m' }] },
      convWorktreeMap: { entries: {} } };
    const cacheMiss = await getProjectSuggestions({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 100 }], cacheOnly: true },
      baseOpts);
    equal(cacheMiss.needsRefresh, true); equal(cacheMiss.suggestions.length, 0); equal(fetchCount, 0);
    const [r1, r2] = await Promise.all([getProjectSuggestions({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 100 }] }, baseOpts),
      getProjectSuggestions({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 100 }] }, baseOpts)]);
    equal(fetchCount, 1); equal(r1.ok, true); equal(r2.ok, true); match(capturedReq.url, /\/v1beta\/models\/gemini-3\.8-flash:generateContent$/);
    equal(capturedReq.init.headers['x-goog-api-key'], 'AIzaMockKey123456'); equal(capturedReq.body.generationConfig.responseMimeType, 'application/json');
    ok(capturedReq.body.generationConfig.maxOutputTokens >= 4096); deepEqual(capturedReq.body.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
    ok(capturedReq.body.generationConfig.responseSchema);
    const sysInst = capturedReq.body.systemInstruction?.parts?.[0]?.text || '';
    for (const pattern of [/already_merged_into_main/, /git\.mergedBranches/, /2-4 words, max 22 chars/]) match(sysInst, pattern);
    equal(r1.suggestions[0].worktreePath, sb.wtDir); equal(r1.suggestions[0].sourceConvId, convId);
    deepEqual(r1.suggestions[0].anchorFiles, ['core/daemon/services/project-suggestions.mjs']); equal(r1.suggestions[1].worktreePath, '');
    equal(r1.suggestions[1].sourceConvId, ''); deepEqual(r1.suggestions[1].anchorFiles, []); equal(r1.suggestions[2].branch, '');
    equal(r1.suggestions[2].worktreePath, '');
    const r3 = await getProjectSuggestions({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 100 }] }, baseOpts);
    equal(r3.fromCache, true); equal(fetchCount, 1); nowMs += 10_000;
    const rCooldown = await getProjectSuggestions({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 100 }], lang: 'zh' }, baseOpts);
    equal(rCooldown.cooldown, true); equal(fetchCount, 1);
    const errRes401 = await getProjectSuggestions({ dirPath: sb.projDir, chats: [{ id: convId, title: 'Fix handoff', updatedAt: 100 }], force: true }, {
      ...baseOpts, fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'Unauthorized' }) });
    expectFields(errRes401, { ok: false, error: 'invalid_api_key' }); equal(errRes401.suggestions.length, 3);
    const errRes429 = await testProjectSuggestionsConfig({}, { ...baseOpts, fetchImpl: async () => ({ ok: false, status: 429,
      text: async () => 'Quota exceeded' }) });
    expectFields(errRes429, { ok: false, error: 'quota_exceeded' });
    const errTimeout = await testProjectSuggestionsConfig({}, { ...baseOpts, fetchImpl: async () => { const e = new Error('aborted'); e.name = 'AbortError';
    throw e; } });
    expectFields(errTimeout, { ok: false, error: 'timeout' });
    const okTest = await testProjectSuggestionsConfig({}, baseOpts); expectFields(okTest, { ok: true, model: 'gemini-3.8-flash' });
  } finally { sb.cleanup(); }
});

test('Studio settings integration for AI suggestions config (save & test)', async () => {
  const { createStudioSettingsRuntime } = await import('../../desktop/modules/studio-settings.mjs');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/c/conv-sugg', runScripts: 'outside-only' });
  const win = dom.window, doc = win.document;
  const keys = ['window', 'document', 'location', 'CustomEvent', 'Event', 'requestAnimationFrame', 'cancelAnimationFrame'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: win.location });
  Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: win.CustomEvent });
  Object.defineProperty(globalThis, 'Event', { configurable: true, value: win.Event });
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: (cb) => setTimeout(cb, 0) });
  Object.defineProperty(globalThis, 'cancelAnimationFrame', { configurable: true, value: (id) => clearTimeout(id) });
  try {
    const rpcCalls = [];
    let cfgState = { ok: true, enabled: true, autoRefresh: true, model: 'gemini-3.8-flash', baseUrl: 'https://generativelanguage.googleapis.com', hasApiKey: false,
      apiKeySource: 'none', apiKeyMask: '' };
    win.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'project.suggestionsConfig.get') return cfgState;
      if (action === 'project.suggestionsConfig.save') {
        cfgState = { ...cfgState, enabled: typeof payload.enabled === 'boolean' ? payload.enabled : cfgState.enabled,
          autoRefresh: typeof payload.autoRefresh === 'boolean' ? payload.autoRefresh : cfgState.autoRefresh, model: payload.model || cfgState.model,
          hasApiKey: payload.clearApiKey ? false : Boolean(payload.apiKey || cfgState.hasApiKey),
          apiKeySource: payload.clearApiKey ? 'none' : payload.apiKey ? 'config' : cfgState.apiKeySource,
          apiKeyMask: payload.clearApiKey ? '' : payload.apiKey ? 'AIza••••9999' : cfgState.apiKeyMask };
        return cfgState;
      }
      if (action === 'project.suggestionsConfig.test') { return { ok: true, model: payload.model || cfgState.model, latencyMs: 120 }; }
      return { ok: true };
    };
    const studioPrefs = { get: () => ({ overviewUsageEnabled: true, overviewUsageDefaultPeriod: 'day', subagentFooterEnabled: true, motionLevel: 'off',
      defaultTierByFamily: {} }), getBaseState: () => ({ modules: { claudeUxProjects: true } }), getModelCatalog: () => ({ executors: [], planners: [],
      families: [] }), getHostPref: () => 0, getStepStreamMode: () => 'compact', subscribe: () => () => {} };
    const settingsRt = createStudioSettingsRuntime({ studioPrefs }); settingsRt.openDrawer(); settingsRt.pushView('workspace');
    await new Promise((r) => setTimeout(r, 20));
    const drawer = doc.getElementById('agy-maga-settings-drawer'); equal(drawer.querySelector('[data-ms-nav="workspace-ai-suggestions"]'), null);
    settingsRt.pushView('workspace-ai-suggestions'); await new Promise((r) => setTimeout(r, 20));
    const keyInput = drawer.querySelector('[data-ms-ai-input="apiKey"]'); ok(keyInput); keyInput.value = 'AIzaLiveKey9999';
    drawer.querySelector('[data-ms-action="ai-sugg-save"]').click(); await new Promise((r) => setTimeout(r, 20)); equal(cfgState.hasApiKey, true);
    ok(rpcCalls.some((c) => c.action === 'project.suggestionsConfig.save')); drawer.querySelector('[data-ms-action="ai-sugg-test"]').click();
    await new Promise((r) => setTimeout(r, 20)); match(drawer.querySelector('.agy-ms-status-line')?.textContent || '', /Connected/); settingsRt.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    win.close();
  }
});

test('readProjectWorkspaceStatusAsync & handleProjectRpcRequest return Git commits/branch/version/dirty/remote safely and reject unsafe dirs', async () => {
  const { readProjectWorkspaceStatusAsync, readGitCommitDetailAsync, handleProjectRpcRequest } = await import('../../core/daemon/overview-skills.mjs');
  const { normalizeGitRemoteUrl, openExternalUrl } = await import('../../core/daemon/projects.mjs');
  const direct = await readProjectWorkspaceStatusAsync(REPO, { force: true }); equal(direct.ok, true); equal(direct.dirPath, REPO);
  const expectedPkgVersion = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version; equal(direct.pkgVersion, expectedPkgVersion);
  ok(Array.isArray(direct.scripts) && direct.scripts.includes('test')); ok(direct.git && direct.git.branch);
  ok(Array.isArray(direct.recentCommits) && direct.recentCommits.length >= 1);
  ok(direct.recentCommits[0].hash && direct.recentCommits[0].fullHash && direct.recentCommits[0].subject); ok(Array.isArray(direct.dirtyFiles));
  equal(typeof direct.remoteUrl, 'string'); ok(direct.latestTag === null || (typeof direct.latestTag === 'string' && direct.latestTag.startsWith('v')));
  const tmpGitRepo = realpathSync(fixtureDir('maga-ws-status-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpGitRepo, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init'], { cwd: tmpGitRepo,
      stdio: 'pipe' });
    execFileSync('git', ['tag', 'v0.9.9'], { cwd: tmpGitRepo, stdio: 'pipe' });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:LiWithDream/agy-studio.git'], { cwd: tmpGitRepo, stdio: 'pipe' });
    const tmpStatus = await readProjectWorkspaceStatusAsync(tmpGitRepo, { force: true });
    expectFields(tmpStatus, { ok: true, remoteUrl: 'https://github.com/LiWithDream/agy-studio', latestTag: 'v0.9.9' });
  } finally { rmSync(tmpGitRepo, { recursive: true, force: true }); }
  const detailOk = await readGitCommitDetailAsync(REPO, direct.recentCommits[0].hash); equal(detailOk.ok, true);
  equal(detailOk.fullHash, direct.recentCommits[0].fullHash); ok(Array.isArray(detailOk.files));
  const detailBad = await readGitCommitDetailAsync(REPO, 'bad;rm'); expectFields(detailBad, { ok: false, error: 'invalid_commit_hash' });
  deepEqual(normalizeGitRemoteUrl('git@github.com:LiWithDream/MAGA.git'), { url: 'https://github.com/LiWithDream/MAGA', label: 'LiWithDream/MAGA' });
  equal(openExternalUrl('file:///etc/passwd').ok, false);
  const rpcOk = await handleProjectRpcRequest(JSON.stringify({ reqId: 'ws-1', action: 'project.workspace.read', payload: { dirPath: REPO } }));
  equal(rpcOk?.reqId, 'ws-1'); equal(rpcOk?.result?.ok, true); equal(rpcOk?.result?.pkgVersion, expectedPkgVersion);
  const unsafeEtc = await readProjectWorkspaceStatusAsync('/etc'); expectFields(unsafeEtc, { ok: false, error: 'invalid_project_dir' });
  const unsafeRoot = await readProjectWorkspaceStatusAsync('/'); equal(unsafeRoot.ok, false);
});

test('Project Detail renders single-column Hero/Composer/Recents, on-demand Files/Tasks/Guidelines triggers, Switcher & 3-state Grid sort', async () => {
  const { createProjectsModule } = await import('../../desktop/modules/projects/index.mjs');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/', pretendToBeVisual: true });
  const w = dom.window, d = w.document, keys = ['window', 'document', 'location', 'requestAnimationFrame', 'cancelAnimationFrame'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = w; globalThis.document = d;
  globalThis.location = w.location; globalThis.requestAnimationFrame = w.requestAnimationFrame.bind(w);
  globalThis.cancelAnimationFrame = w.cancelAnimationFrame.bind(w);
  try {
    const mockState = { sidebarProjects: { projects: [{ id: 'proj-maga', name: 'MAGA', folderUris: ['file:///tmp/maga-repo'] }, { id: 'proj-remote',
      name: 'RemoteRepo', folderUris: [], remoteUrl: 'https://github.com/LiWithDream/MAGA' }] }, trajectorySummaries: { summaries: {}, indexes: { byProject: {
      'proj-maga': [], 'proj-remote': [] } } } };
    const rpcCalls = [];
    const sampleCtx = { ok: true, dirPath: '/tmp/maga-repo', gitBranch: 'main', remoteUrl: 'https://github.com/LiWithDream/MAGA', remoteLabel: 'LiWithDream/MAGA',
      instructions: '# MAGA — Project Rules\n\n> Core note\n\n**Single** root `MagaKernel` observer only.', files: [{ name: 'CHANGELOG.md',
      relPath: 'CHANGELOG.md', absPath: '/tmp/maga-repo/CHANGELOG.md', inlined: true, sizeText: '1.2 KB' }], extraFolders: [], scheduledTasks: [{ id: 'task-1',
      name: 'nightly-audit', description: 'Run checks', frequency: 'daily', time: '09:00' }], lastModifiedMs: Date.now() };
    w.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'project.context.list') {
        const contexts = {};
        for (const p of payload.paths || []) contexts[p] = { ...sampleCtx, dirPath: p };
        return { ok: true, contexts, projectMtimes: {} };
      }
      if (action === 'project.context.read') { return { ...sampleCtx, dirPath: payload.dirPath }; }
      if (action === 'project.workspace.read') {
        return { ok: true, dirPath: payload.dirPath, git: { branch: 'main', changedFiles: 2, added: 14, deleted: 3 },
          remoteUrl: 'https://github.com/LiWithDream/MAGA', remoteLabel: 'LiWithDream/MAGA', dirtyFiles: [{ path: 'desktop/entry.mjs', status: 'M', added: 5,
          deleted: 1 }], recentCommits: [{ hash: 'abc1234', fullHash: 'abc1234567890abcdef1234567890', subject: 'feat: Projects Cockpit UI',
          relTime: '2 hours ago' }], latestTag: 'v1.0.0', pkgVersion: '1.1.0', scripts: ['test', 'deploy', 'doctor'], fetchedAt: Date.now() };
      }
      if (action === 'host.url.open') return { ok: true, url: payload.url };
      if (action === 'host.file.reveal') return { ok: true };
      return { ok: false };
    };
    const escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const rt = { FEAT: { projects: true, i18n: false }, L: (_zh, en) => en, state: { disposed: false }, frame: (cb) => setTimeout(cb, 0),
      later: (cb, ms) => setTimeout(cb, ms), escapeHtml, setLeafText: (el, txt) => { if (el) el.textContent = txt; }, syncAttrTargetSet: () => {}, inlineUndo: {
      activeReactFiber: () => null }, sidebarRecents: { findSidebarBindings: () => ({ store: { getState: () => mockState }, router: null }),
      isSidebarVisibleSummary: () => true, isSummaryPinned: () => false, protoSeconds: (v) => Number(v?.seconds || 0) } };
    const modelApi = { displayEffortLabel: (e) => e, buildReduxModelSelectorApi: () => null, discoverModelSelectorApi: () => null, buildModelCatalog: () => ({
      primaryFamilies: [], moreFamilies: [] }), pickVariantForFamily: () => null, formatProjectComposerModelParts: () => ({ name: 'Orchestrator',
      effort: 'Neon High' }), syncProjectDetailModelTrigger: () => {}, applyModelSelectionOption: () => {} };
    const projMod = createProjectsModule(rt, modelApi); projMod.openProjectsView('proj-maga'); await new Promise((r) => setTimeout(r, 35));
    const view = d.getElementById('ag-claude-projects-view'); ok(view.querySelector('.ag-pd-single .ag-pd-hero'));
    equal(view.querySelector('.ag-pd-right, .ag-pd-sidecard, .ag-pd-ready-card, .ag-pd-quick-strip'), null);
    ok(view.querySelector('.ag-pd-topbar [data-ag-pd-proj-menu]')); ok(view.querySelector('[data-ag-pd-open-finder]'));
    equal(view.querySelector('[data-ag-pd-open-files] .ag-pd-hdr-cnt')?.textContent, '1');
    equal(view.querySelector('[data-ag-pd-open-tasks] .ag-pd-hdr-cnt')?.textContent, '1'); view.querySelector('[data-ag-pd-open-files]').click();
    const filesModal = d.getElementById('ag-claude-project-modal'); ok(filesModal && /CHANGELOG\.md/.test(filesModal.textContent));
    ok(filesModal.querySelector('[data-ag-pd-add-files]')); filesModal.querySelector('[data-ag-pm-close]').click();
    equal(d.getElementById('ag-claude-project-modal'), null); view.querySelector('[data-ag-pd-open-tasks]').click();
    const tasksModal = d.getElementById('ag-claude-project-modal'); ok(tasksModal && /nightly-audit/.test(tasksModal.textContent));
    ok(tasksModal.querySelector('[data-ag-pd-add-sched]')); tasksModal.querySelector('[data-ag-pm-close]').click();
    const openedTabs = []; w.__agyStudio = { settings: { openDrawer: (tab) => { openedTabs.push(tab); return true; } } };
    view.querySelector('[data-ag-pd-open-guidelines]').click(); deepEqual(openedTabs, ['working-guidelines']); delete w.__agyStudio;
    const compInput = d.getElementById('ag-pd-composer-input'); equal(view.querySelector('[data-ag-pd-send]').disabled, true);
    compInput.value = 'Draft release checklist'; compInput.dispatchEvent(new w.Event('input', { bubbles: true }));
    equal(view.querySelector('[data-ag-pd-send]').disabled, false); mockState.trajectorySummaries.indexes.byProject['proj-maga'] = ['c1', 'c2', 'c3', 'c4'];
    mockState.trajectorySummaries.summaries = { c1: { summary: 'Fix picker regression', lastModifiedTime: { seconds: 400 } }, c2: {
      summary: 'Refactor MagaKernel loops', lastModifiedTime: { seconds: 300 } }, c3: { summary: 'Release v1.1.0 changelog', lastModifiedTime: { seconds: 200 } },
      c4: { summary: 'Update README images', lastModifiedTime: { seconds: 100 } } };
    projMod.openProjectsView('proj-maga'); ok(view.querySelector('[data-ag-pd-chat-usage="c1"]'));
    const searchEl = d.getElementById('ag-pd-chat-search'); ok(searchEl); equal(view.querySelectorAll('.ag-pd-chat-row').length, 4); searchEl.value = 'kernel';
    searchEl.dispatchEvent(new w.Event('input', { bubbles: true })); equal(view.querySelectorAll('.ag-pd-chat-row').length, 1);
    view.querySelector('[data-ag-pd-crumb-toggle]').click(); ok(view.querySelector('.ag-pd-crumb-menu'));
    view.querySelector('[data-ag-pd-crumb-select="proj-remote"]').click(); await new Promise((r) => setTimeout(r, 20));
    const remoteBtn = view.querySelector('.ag-pd-meta-remote[data-ag-pd-open-remote]'); ok(remoteBtn); remoteBtn.click();
    ok(rpcCalls.some((c) => c.action === 'host.url.open' && c.payload?.url === 'https://github.com/LiWithDream/MAGA'));
    view.querySelector('[data-ag-pd-back]').click();
    w.dispatchEvent(new w.CustomEvent('agy:projects-usage-updated', { detail: { byProject: { 'proj-maga': { totalTokens: 5000, requests: 2 }, 'proj-remote': {
      totalTokens: 90000, requests: 10 } } } }));
    const sortBtn = view.querySelector('[data-ag-proj-sort]'); match(sortBtn.textContent, /Recent/); sortBtn.click();
    match(view.querySelector('[data-ag-proj-sort]').textContent, /Usage/);
    const cardsInUsageOrder = [...view.querySelectorAll('.ag-proj-card')].map((c) => c.getAttribute('data-ag-proj-id'));
    deepEqual(cardsInUsageOrder, ['proj-remote', 'proj-maga']); projMod.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});

test('createUsageHistory summarizeForIds and summarizeGroups aggregate per-project usage in memory', async () => {
  const dir = fixtureDir('maga-usage-hist-');
  try {
    for (const cid of ['c1', 'c2', 'c3']) { writeFileSync(join(dir, `${cid}.db`), `${cid}-sqlite-stub`); }
    let readCalls = 0;
    const tToday = new Date(); tToday.setHours(10, 0, 0, 0);
    const todayMs = tToday.getTime();
    const byCid = { c1: [{ id: 'r1', at: todayMs, model: 'Claude Opus 4.6 (High)', uncached: 100, cacheRead: 900, cacheWrite: 200, output: 300 }, { id: 'dup',
      at: todayMs, model: 'Claude Opus 4.6 (High)', uncached: 50, cacheRead: 0, cacheWrite: 0, output: 50 }], c2: [{ id: 'dup', at: todayMs,
      model: 'Claude Opus 4.6 (High)', uncached: 200, cacheRead: 1000, cacheWrite: 100, output: 200 }], c3: [{ id: 'r3', at: todayMs,
      model: 'Gemini 3.1 Pro (Medium)', uncached: 400, cacheRead: 600, cacheWrite: 0, output: 500 }] };
    const history = createUsageHistory({ directories: [dir], recentMs: 0, readRequests: (dbPath) => { readCalls += 1; const cid = path.basename(dbPath, '.db');
    return byCid[cid] || []; } });
    const base = await history.read(); equal(readCalls, 3); equal(base.days.length, 1);
    const sub = history.summarizeForIds(['c1', 'c2']); equal(readCalls, 3); equal(sub.globalTotalTokens, 4500); equal(sub.days[0].requests, 2);
    equal(sub.byChat.c1.totalTokens, 1600); equal(sub.byChat.c2.totalTokens, 1500);
    equal(sub.days[0].uncached + sub.days[0].cacheRead + sub.days[0].cacheWrite + sub.days[0].output, 3000);
    const empty = history.summarizeForIds([]); equal(empty.days.length, 0); expectFields(empty, { globalTotalTokens: 4500, byChat: {} });
    const grouped = history.summarizeGroups({ pA: ['c1', 'c2'], pB: ['c3'], pEmpty: [] }); equal(readCalls, 3);
    deepEqual(grouped.byProject, { pA: { totalTokens: 3000, requests: 2 }, pB: { totalTokens: 1500, requests: 1 }, pEmpty: { totalTokens: 0, requests: 0 } });
    const cChild = 'child-opus-1', cGrand = 'grand-opus-2'; writeFileSync(join(dir, `${cChild}.db`), 'child-stub');
    writeFileSync(join(dir, `${cGrand}.db`), 'grand-stub');
    const historyTree = createUsageHistory({ directories: [dir], recentMs: 0, readRequests: (dbPath) => {
      const cid = path.basename(dbPath, '.db');
      if (cid === 'c1') return { parentId: '', rootId: '', requests: byCid.c1 };
      if (cid === 'c2') return { parentId: '', rootId: '', requests: byCid.c2 };
      if (cid === 'c3') return { parentId: '', rootId: '', requests: byCid.c3 };
      if (cid === cChild) {
        return { parentId: 'c1', rootId: 'c1', requests: [{ id: 'opus-1', at: todayMs, model: 'Claude Opus 5.5 (High)', uncached: 500, cacheRead: 1500,
          cacheWrite: 0, output: 200 }] };
      }
      if (cid === cGrand) {
        return { parentId: cChild, rootId: 'c1', requests: [{ id: 'opus-2', at: todayMs, model: 'Claude Opus 5.5 (High)', uncached: 300, cacheRead: 400,
          cacheWrite: 0, output: 100 }, { id: 'opus-1', at: todayMs, model: 'Claude Opus 5.5 (High)', uncached: 500, cacheRead: 1500, cacheWrite: 0,
          output: 200 }] };
      }
      return [];
    } });
    await historyTree.read();
    const treeForTopOnly = historyTree.summarizeForIds(['c1']); equal(treeForTopOnly.byChat.c1.totalTokens, 1600 + 2200 + 800);
    equal(treeForTopOnly.byChat.c1.requests, 4);
    const opusDayModel = treeForTopOnly.days[0].models.find((m) => m.name === 'Claude Opus 5.5 (High)');
    equal(opusDayModel ? opusDayModel.uncached + opusDayModel.cacheRead + opusDayModel.cacheWrite + opusDayModel.output : 0, 3000);
    const treeBothPassed = historyTree.summarizeForIds(['c1', cChild]);
    const opusBoth = treeBothPassed.days[0].models.find((m) => m.name === 'Claude Opus 5.5 (High)');
    equal(opusBoth.uncached + opusBoth.cacheRead + opusBoth.cacheWrite + opusBoth.output, 3000);
    const groupedTree = historyTree.summarizeGroups({ pA: ['c1', 'c2'], pB: ['c3'] }); equal(groupedTree.byProject.pA.totalTokens, 1600 + 1500 - 100 + 3000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('createProjectUsageRuntime renders detail usage card, hero badge, and grid badges', async () => {
  const dNow = new Date();
  const todayStr = `${dNow.getFullYear()}-${String(dNow.getMonth() + 1).padStart(2, '0')}-${String(dNow.getDate()).padStart(2, '0')}`;
  const dom = new JSDOM(`<!doctype html><html><body lang="en">
      <section id="ag-claude-projects-view" data-open="true">
        <div class="ag-pd-hero"><span id="agy-pd-hero-usage" class="ag-pd-meta-chip ag-pd-meta-usage" hidden></span></div>
        <button class="ag-pd-chat-row" data-ag-pd-chat="c1"><span class="ag-pd-chat-usage" data-ag-pd-chat-usage="c1" hidden></span></button>
        <aside class="ag-pd-right">
          <div id="agy-pd-usage-slot" data-maga-own="1" data-ag-pd-proj-id="p-empty" data-ag-pd-chat-ids=""></div>
        </aside>
      </section>
    </body></html>`, {
    url: 'http://127.0.0.1/' });
  const w = dom.window, d = w.document, keys = ['window', 'document', 'location', 'localStorage', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = w; globalThis.document = d;
  globalThis.location = w.location; globalThis.localStorage = w.localStorage; globalThis.CustomEvent = w.CustomEvent;
  try {
    const rpcCalls = [];
    w.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'studio.usage.get' && payload?.projectGroups) {
        return { ok: true, generatedAt: Date.now(), globalTotalTokens: 30000, byProject: { p1: { totalTokens: 15000, requests: 8 }, p2: { totalTokens: 0,
          requests: 0 } } };
      }
      if (action === 'studio.usage.get' && Array.isArray(payload?.conversationIds)) {
        return { ok: true, generatedAt: Date.now(), globalTotalTokens: 30000, unread: 0, conversationCount: payload.conversationIds.length, byChat: { c1: {
          totalTokens: 12300, requests: 5 } }, undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, days: [{ date: todayStr, requests: 8,
          uncached: 2000, cacheRead: 10000, cacheWrite: 1000, output: 2000, models: [{ name: 'Claude Opus 4.6 (High)', requests: 8, uncached: 2000,
          cacheRead: 10000, cacheWrite: 1000, output: 2000 }] }] };
      }
      return { ok: false };
    };
    const studioPrefs = { get: () => ({ overviewUsageDefaultPeriod: 'day' }), subscribe: () => () => {} };
    const projUsage = createProjectUsageRuntime({ motionThemes: () => motionThemes, studioPrefs }); projUsage.sync(); equal(rpcCalls.length, 0);
    const cardA = d.getElementById('agy-pd-usage-card'); ok(cardA); equal(cardA.getAttribute('data-empty'), 'true');
    equal(d.getElementById('agy-pd-hero-usage').hidden, true);
    const slot = d.getElementById('agy-pd-usage-slot'); slot.setAttribute('data-ag-pd-proj-id', 'p-maga'); slot.setAttribute('data-ag-pd-chat-ids', 'c1,c2');
    w.dispatchEvent(new w.CustomEvent('agy:projects-rendered')); await new Promise((r) => setTimeout(r, 20)); equal(rpcCalls.length, 1);
    deepEqual(rpcCalls[0].payload.conversationIds, ['c1', 'c2']);
    const cardB = d.getElementById('agy-pd-usage-card'); equal(cardB.getAttribute('data-empty'), 'false');
    equal(cardB.querySelectorAll('.agy-usage-kpi').length, 3); equal(cardB.querySelectorAll('.agy-usage-model-row').length, 1);
    match(cardB.querySelector('.agy-usage-share-tag')?.textContent || '', /50%/);
    const heroBadge = d.getElementById('agy-pd-hero-usage'); equal(heroBadge.hidden, false); match(heroBadge.textContent, /15\.0k/);
    const chatUsageBadge = d.querySelector('[data-ag-pd-chat-usage="c1"]'); expectFields(chatUsageBadge, { hidden: false, textContent: '12.3k' });
    const weekBtn = cardB.querySelector('[data-agy-usage-period="week"]'); weekBtn.click();
    equal(cardB.querySelector('.agy-usage-chart')?.getAttribute('data-period'), 'week');
    let gridEventDetail = null; w.addEventListener('agy:projects-usage-updated', (ev) => { gridEventDetail = ev.detail; });
    const view = d.getElementById('ag-claude-projects-view');
    view.innerHTML = `<div class="ag-proj-grid">
      <article class="ag-proj-card" data-ag-proj-id="p1" data-ag-proj-chat-ids="c1,c2">
        <span class="ag-proj-card-usage" data-ag-proj-usage-badge="p1" hidden></span>
      </article>
      <article class="ag-proj-card" data-ag-proj-id="p2" data-ag-proj-chat-ids="">
        <span class="ag-proj-card-usage" data-ag-proj-usage-badge="p2" hidden></span>
      </article>
    </div>`;
    w.dispatchEvent(new w.CustomEvent('agy:projects-rendered')); await new Promise((r) => setTimeout(r, 20)); equal(rpcCalls.length, 2);
    deepEqual(rpcCalls[1].payload.projectGroups, { p1: ['c1', 'c2'], p2: [] });
    const badge1 = view.querySelector('[data-ag-proj-usage-badge="p1"]');
    const badge2 = view.querySelector('[data-ag-proj-usage-badge="p2"]'); expectFields(badge1, { hidden: false, textContent: '15.0k' });
    equal(badge2.hidden, true); equal(gridEventDetail?.byProject?.p1?.totalTokens, 15000); projUsage.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});

test('project-usage.mjs re-renders detail card & hero badge on zh <-> en UI language switch', async () => {
  const dNow = new Date();
  const todayStr = `${dNow.getFullYear()}-${String(dNow.getMonth() + 1).padStart(2, '0')}-${String(dNow.getDate()).padStart(2, '0')}`;
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="zh-CN"><body>
      <section id="ag-claude-projects-view" data-open="true">
        <div class="ag-pd-hero"><span id="agy-pd-hero-usage" data-maga-own="1" class="ag-pd-meta-chip ag-pd-meta-usage" hidden></span></div>
        <aside class="ag-pd-right">
          <div id="agy-pd-usage-slot" data-maga-own="1" data-ag-pd-proj-id="p-lang" data-ag-pd-chat-ids="c1"></div>
        </aside>
      </section>
    </body></html>`, {
    url: 'http://127.0.0.1/' });
  const w = dom.window, d = w.document, keys = ['window', 'document', 'location', 'localStorage', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = w; globalThis.document = d;
  globalThis.location = w.location; globalThis.localStorage = w.localStorage; globalThis.CustomEvent = w.CustomEvent;
  try {
    w.__agProjectCall = async (action) => {
      if (action === 'studio.usage.get') {
        return { ok: true, generatedAt: Date.now(), globalTotalTokens: 10000, unread: 0, conversationCount: 1, byChat: { c1: { totalTokens: 5000, requests: 2 } },
          undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, days: [{ date: todayStr, requests: 2, uncached: 1000, cacheRead: 3000,
          cacheWrite: 0, output: 1000, models: [{ name: 'Gemini 4 Neon (High)', requests: 2, uncached: 1000, cacheRead: 3000, cacheWrite: 0, output: 1000 }] }] };
      }
      return { ok: false };
    };
    const studioPrefs = { get: () => ({ overviewUsageDefaultPeriod: 'day' }), subscribe: () => () => {} };
    const projUsage = createProjectUsageRuntime({ motionThemes: () => motionThemes, studioPrefs }); projUsage.sync(); await new Promise((r) => setTimeout(r, 20));
    const card = d.getElementById('agy-pd-usage-card'), hero = d.getElementById('agy-pd-hero-usage');
    match(card.querySelector('.ag-ov-hdr-toggle')?.textContent || '', /项目用量/); match(hero.textContent || '', /用量/);
    d.documentElement.setAttribute('data-ag-ux-lang', 'en'); projUsage.sync(); match(card.querySelector('.ag-ov-hdr-toggle')?.textContent || '', /Project Usage/);
    match(hero.textContent || '', /Usage/); d.documentElement.setAttribute('data-ag-ux-lang', 'zh-CN'); projUsage.sync();
    match(card.querySelector('.ag-ov-hdr-toggle')?.textContent || '', /项目用量/); match(hero.textContent || '', /用量/); projUsage.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});

test('usage-card-core scopes model breakdown to active Day/Week/Month bucket and supports bar/KPI linkage', async () => {
  const { computeModelView, buildUsageBody, resolveUsageInteraction } = await import('../../desktop/modules/usage-card-core.mjs');
  const { createOverviewUsageRuntime } = await import('../../desktop/modules/overview-usage.mjs');
  const colorForModel = (_name, idx) => `#color${idx}`, today = '2026-11-28';
  const sampleData = { ok: true, days: [{ date: '2026-10-15', requests: 8, models: [{ name: 'Model Delta (High)', requests: 8, uncached: 4000, cacheRead: 3000,
    cacheWrite: 500, output: 500 }] }, { date: '2026-11-18', requests: 4, models: [{ name: 'Model Gamma (Medium)', requests: 4, uncached: 2000, cacheRead: 1500,
    cacheWrite: 0, output: 500 }] }, { date: '2026-11-25', requests: 2, models: [{ name: 'Model Beta (High)', requests: 2, uncached: 1000, cacheRead: 800,
    cacheWrite: 0, output: 200 }] }, { date: '2026-11-28', requests: 1, models: [{ name: 'Model Alpha (High)', requests: 1, uncached: 500, cacheRead: 400,
    cacheWrite: 0, output: 100 }] }] };
  const dayView = computeModelView(sampleData, today, 'day', 0, colorForModel);
  expectFields(dayView, { isCurrentBucket: true, activeIndex: 13, tokens: 1000, requests: 1, windowTokens: 7000 });
  deepEqual(dayView.models.map((m) => [m.name, m.tokens]), [['Model Alpha', 1000]]);
  const weekView = computeModelView(sampleData, today, 'week', 0, colorForModel);
  expectFields(weekView, { isCurrentBucket: true, activeIndex: 11, tokens: 3000, requests: 3 });
  deepEqual(weekView.models.map((m) => [m.name, m.tokens]), [['Model Beta', 2000], ['Model Alpha', 1000]]);
  const monthView = computeModelView(sampleData, today, 'month', 0, colorForModel);
  expectFields(monthView, { isCurrentBucket: true, activeIndex: 11, tokens: 7000, requests: 7 });
  deepEqual(monthView.models.map((m) => [m.name, m.tokens]), [['Model Gamma', 4000], ['Model Beta', 2000], ['Model Alpha', 1000]]);
  const octView = computeModelView(sampleData, today, 'month', 0, colorForModel, 10);
  expectFields(octView, { isCurrentBucket: false, activeIndex: 10, tokens: 8000, requests: 8 });
  deepEqual(octView.models.map((m) => [m.name, m.tokens]), [['Model Delta', 8000]]);
  const prevPageDay = computeModelView(sampleData, today, 'day', -1, colorForModel); equal(prevPageDay.isCurrentBucket, false);
  equal(prevPageDay.activeBar.from, '2026-11-14'); equal(prevPageDay.tokens, 0);
  const prevPageWeek = computeModelView(sampleData, today, 'week', -1, colorForModel); equal(prevPageWeek.isCurrentBucket, false);
  equal(prevPageWeek.activeBar.from, '2026-08-31');
  const olderWeekWithData = computeModelView({ ok: true, days: [{ date: '2026-08-10', requests: 3, models: [{ name: 'Model Alpha', requests: 3, uncached: 500,
    cacheRead: 0, cacheWrite: 0, output: 0 }] }, { date: '2026-11-28', requests: 1, models: [{ name: 'Model Alpha', requests: 1, uncached: 100, cacheRead: 0,
    cacheWrite: 0, output: 0 }] }] }, today, 'week', -1, colorForModel);
  equal(olderWeekWithData.activeBar.from, '2026-08-10'); equal(olderWeekWithData.tokens, 500);
  const dNow = new Date(), pad2 = (n) => String(n).padStart(2, '0');
  const fmtD = (dt) => `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`, todayStr = fmtD(dNow);
  const prevMonthDate = new Date(dNow.getFullYear(), dNow.getMonth() - 1, 15), prevMonthStr = fmtD(prevMonthDate);
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="zh-CN"><body>
      <div data-testid="overview-panel"><div id="ag-claude-ov-sections"></div></div>
    </body></html>`, {
    url: 'http://127.0.0.1/' });
  const w = dom.window, d = w.document, keys = ['window', 'document', 'location', 'localStorage', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = w; globalThis.document = d;
  globalThis.location = w.location; globalThis.localStorage = w.localStorage; globalThis.CustomEvent = w.CustomEvent;
  try {
    w.__agProjectCall = async (action) => {
      if (action === 'studio.usage.get') {
        return { ok: true, generatedAt: Date.now(), days: [{ date: prevMonthStr, requests: 6, uncached: 4000, cacheRead: 0, cacheWrite: 0, output: 0, models: [{
          name: 'Prev Month Model', requests: 6, uncached: 4000, cacheRead: 0, cacheWrite: 0, output: 0 }] }, { date: todayStr, requests: 2, uncached: 1500,
          cacheRead: 0, cacheWrite: 0, output: 0, models: [{ name: 'Today Model', requests: 2, uncached: 1500, cacheRead: 0, cacheWrite: 0, output: 0 }] }] };
      }
      return { ok: false };
    };
    const studioPrefs = { get: () => ({ overviewUsageEnabled: true, overviewUsageDefaultPeriod: 'day' }), subscribe: () => () => {} };
    const ovUsage = createOverviewUsageRuntime({ motionThemes: () => motionThemes, studioPrefs }); ovUsage.sync(); await new Promise((r) => setTimeout(r, 20));
    const card = d.getElementById('agy-ov-usage-card'); ok(card);
    const seg = card.querySelector('.agy-usage-seg'); equal(seg.getAttribute('data-lang'), 'zh');
    deepEqual([...seg.querySelectorAll('button')].map((b) => b.textContent), ['按日', '按周', '按月']);
    equal(card.querySelector('.agy-usage-breakdown-title')?.textContent, '今日明细');
    deepEqual([...card.querySelectorAll('.agy-usage-model-name')].map((n) => n.textContent), ['Today Model']);
    equal(card.querySelector('[data-agy-usage-kpi="today"]').getAttribute('aria-pressed'), 'true');
    equal(card.querySelector('[data-agy-usage-bar="13"]').getAttribute('data-agy-active'), '1');
    equal(card.querySelector('.agy-usage-foot > span')?.textContent, '今日 1.5k · 2 次请求'); card.querySelector('[data-agy-usage-period="week"]').click();
    equal(card.querySelector('.agy-usage-chart')?.getAttribute('data-period'), 'week');
    equal(card.querySelector('.agy-usage-breakdown-title')?.textContent, '本周明细');
    equal(card.querySelector('[data-agy-usage-kpi="week"]').getAttribute('aria-pressed'), 'true');
    equal(card.querySelector('[data-agy-usage-bar="11"]').getAttribute('data-agy-active'), '1'); card.querySelector('[data-agy-usage-kpi="month"]').click();
    equal(card.querySelector('.agy-usage-chart')?.getAttribute('data-period'), 'month');
    equal(card.querySelector('.agy-usage-breakdown-title')?.textContent, '本月明细');
    equal(card.querySelector('[data-agy-usage-kpi="month"]').getAttribute('aria-pressed'), 'true');
    deepEqual([...card.querySelectorAll('.agy-usage-model-name')].map((n) => n.textContent), ['Today Model']);
    const bar10 = card.querySelector('[data-agy-usage-bar="10"]'); deepEqual(resolveUsageInteraction(bar10, card), { type: 'bar', index: 10 }); bar10.click();
    equal(card.querySelector('[data-agy-usage-bar="10"]').getAttribute('data-agy-active'), '1');
    equal(card.querySelector('[data-agy-usage-kpi="month"]').getAttribute('aria-pressed'), 'false');
    deepEqual([...card.querySelectorAll('.agy-usage-model-name')].map((n) => n.textContent), ['Prev Month Model']);
    equal(card.querySelector('.agy-usage-foot > span')?.textContent, '已选 4.0k · 6 次请求');
    const resetBtn = card.querySelector('[data-agy-usage-action="reset-current"]'); ok(resetBtn); equal(resetBtn.textContent, '回到本月'); resetBtn.click();
    equal(card.querySelector('[data-agy-usage-action="reset-current"]'), null); equal(card.querySelector('.agy-usage-breakdown-title')?.textContent, '本月明细');
    equal(card.querySelector('[data-agy-usage-bar="11"]').getAttribute('data-agy-active'), '1');
    card.querySelector('[data-agy-usage-bar="10"]').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    deepEqual([...card.querySelectorAll('.agy-usage-model-name')].map((n) => n.textContent), ['Prev Month Model']);
    d.documentElement.setAttribute('data-ag-ux-lang', 'en'); ovUsage.sync();
    const segEn = card.querySelector('.agy-usage-seg'); equal(segEn.getAttribute('data-lang'), 'en');
    deepEqual([...segEn.querySelectorAll('button')].map((b) => b.textContent), ['D', 'W', 'M']);
    const enBody = buildUsageBody({ data: sampleData, today, period: 'month', shift: 0, selectedBarIdx: 10, colorForModel, doc: d }).bodyEl;
    match(enBody.querySelector('.agy-usage-breakdown-title')?.textContent || '', /2026-10/);
    equal(enBody.querySelector('[data-agy-usage-action="reset-current"]')?.textContent, 'This month');
    equal(enBody.querySelector('.agy-usage-foot > span')?.textContent, 'Selected 8.0k · 8 req'); ovUsage.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});

test('extracted projects detail-view and sidebar submodule factories load hermetically and clean up listeners/observers on dispose', async () => {
  const { createProjectDetailView } = await import('../../desktop/modules/projects/detail-view.mjs');
  const { createSidebarRecentRowMenu } = await import('../../desktop/modules/sidebar/recent-row-menu.mjs');
  const { createSidebarHideNativeProjects } = await import('../../desktop/modules/sidebar/hide-native-projects.mjs');
  const { createSidebarRecentsModule } = await import('../../desktop/modules/sidebar-recents.mjs');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/c/chat-test', runScripts: 'outside-only',
    pretendToBeVisual: true });
  const w = dom.window, d = w.document;
  const keys = ['window', 'document', 'navigator', 'MutationObserver', 'Event', 'MouseEvent', 'KeyboardEvent', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) { Object.defineProperty(globalThis, k, { value: w[k], configurable: true, writable: true }); }
  try {
    const pState = { activeProjectId: 'p1', projectsContextMap: { '/tmp/proj': { instructions: 'Read docs first', files: [], extraFolders: [],
      scheduledTasks: [] } }, pdActiveWorktreeByProj: {}, projectsWorkspaceStatusMap: {}, projectsWorkspaceBusyDirs: new Set(), projectSelectedFolderPath: '',
      projectChatSearchQuery: '', projectComposerDrafts: new Map(), projectComposerMedia: new Map(), projectSuggestionsMap: {},
      projectSuggestionsBusyDirs: new Set(), projectFolderDropdownOpen: false, projectFolderSearch: '', pdMentionState: { open: false, projectId: '', items: [],
      activeIndex: 0 }, pdDirtyExpanded: false, pdExpandedCommitHash: '', pdBreadcrumbMenuOpen: false };
    let renderCalls = 0;
    const startedChats = [];
    const detailView = createProjectDetailView({ FEAT: { i18n: false }, L: (_zh, en) => en, later: (fn, ms) => setTimeout(fn, ms), escapeHtml: (s) => String(
      s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'), pState, ICONS: { SVG_CLAUDE_PROJECTS_ICON: '<svg/>',
      SVG_PROJ_CHEVRON: '<svg/>', SVG_PROJ_SEND_ARROW: '<svg/>', SVG_PROJ_PLUS: '+', SVG_PROJ_EDIT: 'e' }, modelApi: { buildReduxModelSelectorApi: () => ({}),
      discoverModelSelectorApi: () => null, formatProjectComposerModelParts: () => ({ name: 'Claude', effort: 'High' }) }, hasDroppedContextPayload: () => false,
      extractDroppedContextMentions: () => [], attachConversationDragTransfer: () => {}, attachFileDragTransfer: () => {} }, { formatShortHomePath: (p) => p,
      formatProjectTimeAgo: () => '1m', closeProjectActionMenu: () => {}, openProjectActionMenu: () => {}, pickAndAddFolderToProject: () => {},
      removeExtraFolderFromProject: () => {}, pickAndAddFilesToProject: () => {}, addDroppedFilesToProject: () => {}, removeFileFromProject: () => {},
      getProjectMentionMap: () => new Map(), closePdMentionMenu: () => {}, renderPdMentionPopover: () => {}, syncPdMentionPills: () => {},
      getProjectMediaList: () => [], extractComposerImageFiles: () => [], stagePdComposerImageFiles: () => {}, syncPdMediaStrip: () => {},
      movePdMentionSelection: () => {}, applyPdMentionSelection: () => {}, appendDroppedMentionsToPdComposer: () => {}, openUrlAtTextareaCaret: () => false,
      updatePdMentionMenuForInput: () => {}, openProjectInstructionsModal: () => {}, runProjectScheduledTask: () => {},
      deleteProjectScheduledTaskFromUi: async () => ({ ok: true }), openProjectScheduledModal: () => {}, fetchProjectWorkspaceStatus: () => {},
      bindProjectWorkspaceEvents: () => {}, formatInstructionsPreview: (text) => {
      const el = d.createElement('div'); el.textContent = text;
      return { node: el, lineCount: 1 };
    }, buildTopbar: () => {
      const bar = d.createElement('div'); bar.className = 'ag-pd-topbar';
      const btn = d.createElement('button'); btn.type = 'button'; btn.setAttribute('data-ag-pd-back', 'true'); btn.textContent = 'Back'; bar.appendChild(btn);
      return bar;
    }, buildProjectHero: () => {
      const el = d.createElement('div'); el.className = 'ag-pd-title-row'; el.textContent = 'Demo';
      return el;
    }, buildWorkspacePulseSection: () => null, buildQuickActionsStrip: () => null, buildRecentsHeader: () => { const el = d.createElement('div');
    el.textContent = 'Chats'; return el;
    }, buildDetailChats: () => null, buildDetailFiles: () => null, buildDetailScheduled: () => null, buildFolderMenu: () => null, suggestionsUi: {
      applySuggestion: () => {}, loadProjectSuggestions: () => {} }, renderProjectsView: () => { renderCalls += 1;
    }, enterProjectWorkspace: () => {}, startNewChatInProject: (proj, prompt) => { startedChats.push({ projId: proj.id, prompt });
    }, togglePdModelMenu: () => {}, openConversationFromProject: () => {}, showProjectsFloatingNotice: () => {}, closeProjectsView: () => {} });
    equal(typeof detailView.renderProjectDetailView, 'function'); equal(typeof detailView.dispose, 'function');
    const hostEl = d.createElement('section'); d.body.appendChild(hostEl);
    detailView.renderProjectDetailView(hostEl, { id: 'p1', name: 'Demo', dirPath: '/tmp/proj', chats: [] }, []);
    equal(hostEl.getAttribute('data-ag-pd-proj-id'), 'p1');
    const compInput = hostEl.querySelector('#ag-pd-composer-input'), sendBtn = hostEl.querySelector('[data-ag-pd-send]');
    ok(compInput && sendBtn); equal(sendBtn.disabled, true); compInput.value = 'Run regression check';
    compInput.dispatchEvent(new w.Event('input', { bubbles: true })); equal(sendBtn.disabled, false); sendBtn.click();
    deepEqual(startedChats, [{ projId: 'p1', prompt: 'Run regression check' }]); hostEl.querySelector('[data-ag-pd-back]').click();
    equal(pState.activeProjectId, null); equal(renderCalls, 1); detailView.dispose();
    const docAdded = [], docRemoved = [], winAdded = [], winRemoved = [], origDocAdd = d.addEventListener.bind(d);
    const origDocRemove = d.removeEventListener.bind(d), origWinAdd = w.addEventListener.bind(w);
    const origWinRemove = w.removeEventListener.bind(w);
    d.addEventListener = (type, fn, cap) => { docAdded.push({ type, fn, cap }); return origDocAdd(type, fn, cap); };
    d.removeEventListener = (type, fn, cap) => { docRemoved.push({ type, fn, cap }); return origDocRemove(type, fn, cap); };
    w.addEventListener = (type, fn, cap) => { winAdded.push({ type, fn, cap }); return origWinAdd(type, fn, cap); };
    w.removeEventListener = (type, fn, cap) => { winRemoved.push({ type, fn, cap }); return origWinRemove(type, fn, cap); };
    const rtMenu = { FEAT: { projects: true, i18n: false }, L: (_zh, en) => en, state: { recentLastSig: 'sig' }, frame: (fn) => fn(), escapeHtml: (s) => String(
      s ?? ''), hooks: {} };
    let menuSyncCount = 0;
    const recentRowMenu = createSidebarRecentRowMenu(rtMenu, { icons: { RECENT_PIN_SVG: 'p', RECENT_FOLDER_SVG: 'f', RECENT_RENAME_SVG: 'r',
      RECENT_ARCHIVE_SVG: 'a', RECENT_TRASH_SVG: 't', RECENT_COPY_SVG: 'c' }, findSidebarBindings: () => ({}), getSidebarActionsCtx: () => ({
      updateConversationAnnotations: async () => true, deleteCascadeTrajectory: async () => true }), openProjectsView: () => {},
      mutateRecentConversationAnnotation: async () => true, deleteRecentConversation: async () => true, syncSidebarEnhancements: () => { menuSyncCount += 1; } });
    equal(typeof recentRowMenu.getRecentRenamingId, 'function'); equal(typeof recentRowMenu.clearRecentRenamingId, 'function');
    equal(typeof recentRowMenu.openRecentRowMenu, 'function'); equal(typeof recentRowMenu.closeRecentRowMenu, 'function');
    equal(typeof recentRowMenu.startRecentInlineRename, 'function'); equal(typeof recentRowMenu.commitRecentInlineRename, 'function');
    equal(typeof recentRowMenu.dispose, 'function');
    recentRowMenu.openRecentRowMenu({ id: 'conv-1', title: 'Test Chat', projectId: 'p1', project: 'Demo' }, 20, 40);
    ok(d.getElementById('ag-recent-row-menu')); deepEqual(docAdded.map((x) => x.type), ['mousedown', 'keydown']);
    deepEqual(winAdded.map((x) => x.type), ['resize']); recentRowMenu.startRecentInlineRename('conv-1'); equal(d.getElementById('ag-recent-row-menu'), null);
    equal(recentRowMenu.getRecentRenamingId(), 'conv-1'); ok(menuSyncCount >= 1);
    recentRowMenu.openRecentRowMenu({ id: 'conv-1', title: 'Test Chat', projectId: 'p1', project: 'Demo' }, 20, 40);
    ok(d.getElementById('ag-recent-row-menu')); recentRowMenu.dispose(); equal(d.getElementById('ag-recent-row-menu'), null);
    equal(recentRowMenu.getRecentRenamingId(), ''); equal(docRemoved.some((x) => x.type === 'mousedown' && x.fn === docAdded[0].fn), true);
    equal(docRemoved.some((x) => x.type === 'keydown' && x.fn === docAdded[1].fn), true);
    equal(winRemoved.some((x) => x.type === 'resize' && x.fn === winAdded[0].fn), true); d.addEventListener = origDocAdd; d.removeEventListener = origDocRemove;
    w.addEventListener = origWinAdd; w.removeEventListener = origWinRemove;
    const sbWrap = d.createElement('div'), scrollBox = d.createElement('div'); scrollBox.setAttribute('data-testid', 'conversation-list-sidebar');
    const vList = d.createElement('div'), row0 = d.createElement('div'); row0.setAttribute('data-index', '0');
    row0.innerHTML = '<div data-testid="section-header" data-title="Pinned">Pinned</div>';
    const row1 = d.createElement('div'); row1.setAttribute('data-index', '1'); row1.setAttribute('style', 'transform: translateY(0px)');
    row1.innerHTML = '<button data-testid="sidebar-add-project-button"></button>'; vList.appendChild(row0); vList.appendChild(row1); scrollBox.appendChild(vList);
    sbWrap.appendChild(scrollBox);
    const customRecentSec = d.createElement('section'); customRecentSec.id = 'ag-claude-recent-section'; sbWrap.appendChild(customRecentSec);
    d.body.appendChild(sbWrap);
    let scheduledTimerId = 0;
    const cancelledTimers = [];
    let nextTimerId = 100;
    let watchedList = null;
    const kernel = { observeTarget(node, options) {
      watchedList = node; deepEqual(options.attributeFilter, ['style', 'data-subtext', 'data-index']);
      return () => { watchedList = null; };
    } };
    const scrollAdded = [], scrollRemoved = [], origSbAdd = scrollBox.addEventListener.bind(scrollBox);
    const origSbRemove = scrollBox.removeEventListener.bind(scrollBox);
    scrollBox.addEventListener = (t, fn, opts) => { if (t === 'scroll') scrollAdded.push(fn); return origSbAdd(t, fn, opts); };
    scrollBox.removeEventListener = (t, fn, opts) => { if (t === 'scroll') scrollRemoved.push(fn); return origSbRemove(t, fn, opts); };
    const hideNativeProjects = createSidebarHideNativeProjects({ kernel, FEAT: { hideSidebarProjects: true }, L: (_zh, en) => en, state: { disposed: false },
      frame: (fn) => fn(), later: (_fn, _ms) => { scheduledTimerId = ++nextTimerId; return scheduledTimerId; }, cancelLater: (id) => { cancelledTimers.push(id);
    }, syncAttrTargetSet: () => {}, hooks: {} }, { findSidebarBindings: () => ({ store: { getState: () => ({ trajectorySummaries: { summaries: { cPin: {
      annotations: { pinned: true } } }, indexes: { pinned: ['cPin'] } } }) } }), getSidebarListHost: (sb) => ({ host: sb?.parentElement || null,
      container: d.body }), getActiveCascadeId: () => '', syncRecentSection: () => {} });
    equal(typeof hideNativeProjects.isNativeProjectsHidden, 'function'); equal(typeof hideNativeProjects.scheduleSidebarHideSync, 'function');
    equal(typeof hideNativeProjects.syncSidebarHideNativeProjects, 'function'); equal(typeof hideNativeProjects.clearSidebarHideNativeProjects, 'function');
    equal(typeof hideNativeProjects.syncPinnedSidebarRowTooltips, 'function'); equal(typeof hideNativeProjects.clearPinnedSidebarRowTooltips, 'function');
    equal(typeof hideNativeProjects.clearPinnedMeasureRetry, 'function'); equal(typeof hideNativeProjects.dispose, 'function');
    hideNativeProjects.syncSidebarHideNativeProjects(); equal(sbWrap.getAttribute('data-ag-sb-unified'), 'pinned');
    equal(row1.getAttribute('data-ag-sb-hide-proj'), '1'); ok(scheduledTimerId > 0); equal(watchedList, scrollBox.firstElementChild); equal(scrollAdded.length, 1);
    hideNativeProjects.dispose(); ok(cancelledTimers.includes(scheduledTimerId)); equal(watchedList, null); equal(scrollRemoved.length, 1);
    equal(scrollRemoved[0], scrollAdded[0]); equal(sbWrap.getAttribute('data-ag-sb-unified'), null); equal(row1.getAttribute('data-ag-sb-hide-proj'), null);
    const parentRecents = createSidebarRecentsModule({ FEAT: { i18n: false, projects: false, folderStatus: false, recentSection: false,
      hideSidebarProjects: false }, L: (_zh, en) => en, CFG_UI_STATE: { recentCollapsed: false, unifiedRecentCollapsed: false }, docRoot: d.documentElement,
      state: { disposed: false }, frame: (fn) => fn(), later: (fn, ms) => setTimeout(fn, ms), cancelLater: (id) => clearTimeout(id), escapeHtml: (s) => String(
      s ?? ''), persistUiPrefsToDaemon: () => {}, syncAttrTargetSet: () => {}, hooks: {} });
    equal(typeof parentRecents.syncSidebarEnhancements, 'function'); equal(typeof parentRecents.openRecentRowMenu, 'function');
    equal(typeof parentRecents.closeRecentRowMenu, 'function'); equal(typeof parentRecents.syncSidebarHideNativeProjects, 'function');
    equal(typeof parentRecents.dispose, 'function'); parentRecents.openRecentRowMenu({ id: 'conv-parent', title: 'Parent Chat' }, 10, 10, 'sbp');
    ok(d.getElementById('ag-recent-row-menu')); parentRecents.dispose(); equal(d.getElementById('ag-recent-row-menu'), null);
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});
