import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { REPO } from '../helpers/repo.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import { buildRemotePwa, stripBlock, syncLiveConfigForStudio } from '../../studio/build.mjs';

const {
  execGitAsync,
  hasInProgressGitOp,
  hasIndexLock,
  normalizeNumstatPath,
  parseNumstatZ,
  parsePorcelainDirtyFiles,
} = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'git-exec.mjs')).href);

const { collectUsageStatsAsync } = await import(
  pathToFileURL(path.join(REPO, 'studio', 'daemon', 'usage-service.mjs')).href
);

const { createCompactController } = await import(
  pathToFileURL(path.join(REPO, 'user', 'src', 'modules', 'compact-controller.mjs')).href
);

test('compact-controller detects trajectorySlice & DOM compact states, enforces draft guard, and cleans up on dispose', async () => {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div data-testid="autoscroll-viewport"></div>
      <div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true"></div></div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/11111111-2222-3333-4444-555555555555' }
  );
  const keys = ['window', 'document'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  try {
    let submittedArgs = null;
    let isRunning = false;
    const viewport = dom.window.document.querySelector('[data-testid="autoscroll-viewport"]');
    const inputBox = dom.window.document.getElementById('antigravity.agentSidePanelInputBox');
    const editor = inputBox.querySelector('[data-lexical-editor="true"]');

    let steps = [
      { type: 14, step: { case: 'userInput', value: { userResponse: 'hello' } } },
      {
        type: 23,
        status: 3,
        step: { case: 'checkpoint', value: {} },
        metadata: { modelUsage: { inputTokens: 80000, cacheReadTokens: 20000, responseOutputTokens: 4500 } },
      },
    ];

    viewport.__reactFiber$vp = {
      memoizedProps: {
        trajectorySlice: {
          conversationId: '11111111-2222-3333-4444-555555555555',
          get stepsInSlice() {
            return steps;
          },
        },
      },
      return: null,
    };
    inputBox.__reactFiber$box = {
      memoizedProps: {
        cascadeId: '11111111-2222-3333-4444-555555555555',
        get isRunning() {
          return isRunning;
        },
        slashCommandItems: [{ title: 'compact', info: { name: 'compact' } }],
        handleSubmit: async (items) => {
          submittedArgs = items;
        },
      },
      return: null,
    };

    let ringCalls = 0;
    const ctrl = createCompactController(
      {
        FEAT: { contextRing: true, overviewPanel: false },
        state: {
          disposed: false,
          latestCtxState: { hasData: true, ratioText: '100k/200k', outText: '4.5k', pct: 50 },
          manualCompactPending: { cascadeId: '', startedAt: 0 },
          quotaPopoverOpen: false,
        },
        hooks: { composerHasExistingDraft: () => false },
      },
      { fmtCompactTokens: (n) => `${(n / 1000).toFixed(1)}k`, onRingVisuals: () => { ringCalls += 1; } }
    );

    assert.equal(ctrl.detectCompactStatus(), 'compacted');
    const labels = ctrl.extractCompactLabels({ ratioText: '100k/200k' });
    assert.equal(labels.preUsed, '100.0k');
    assert.equal(labels.summaryLabel, '4.5k');
    assert.equal(labels.summaryPct, 2);

    // Move past compacted state by adding a new planner turn, then test live draft protection + clean submit
    steps = [
      ...steps,
      { type: 14, step: { case: 'userInput', value: { userResponse: 'next turn' } } },
      { type: 15, step: { case: 'plannerResponse', value: {} } },
    ];
    assert.equal(ctrl.detectCompactStatus(), 'idle');

    editor.textContent = 'unsent user draft';
    assert.equal(await ctrl.triggerConversationCompact({ requireEmptyDraft: true }), false);

    editor.textContent = '';
    assert.equal(await ctrl.triggerConversationCompact({ requireEmptyDraft: true }), true);
    assert.ok(Array.isArray(submittedArgs) && submittedArgs[0].chunk.value.scopeItem.case === 'slashCommand');
    assert.ok(ringCalls >= 1);

    ctrl.dispose();
  } finally {
    for (const [k, d] of prev) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('usage-service handles empty inputs and custom conversationsDir aggregations cleanly', async (t) => {
  const emptyIds = await collectUsageStatsAsync({ conversationIds: [] });
  assert.equal(emptyIds.ok, true);
  assert.equal(emptyIds.conversationCount, 0);
  assert.equal(emptyIds.globalTotalTokens, 0);

  const emptyGroups = await collectUsageStatsAsync({ projectGroups: { p1: [] } });
  assert.equal(emptyGroups.ok, true);
  assert.deepEqual(emptyGroups.byProject, { p1: { totalTokens: 0, requests: 0 } });

  const convDir = makeTempDir('agy-usage-dir-', t);
  const res = await collectUsageStatsAsync({
    conversationsDir: convDir,
    conversationIds: ['cid-missing-1'],
  });
  assert.equal(res.ok, true);
  assert.equal(res.conversationCount, 1);
  assert.equal(res.globalTotalTokens, 0);
});

test('git-exec handles non-ASCII/space cwd, marker detection, and porcelain/numstat parsing', async (t) => {
  const root = makeTempDir('agy-git-exec-测试 (1)-', t);
  const gitDir = path.join(root, '.git');
  execFileSync('git', ['init', '-b', 'main', root], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello\n', 'utf8');
  execFileSync('git', ['-C', root, 'add', 'a.txt'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'commit', '-m', 'init'], { stdio: 'ignore' });

  assert.equal((await execGitAsync(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(), 'main');
  assert.equal(await execGitAsync(path.join(root, 'does-not-exist'), ['status']), null);

  assert.equal(hasIndexLock(gitDir), false);
  fs.writeFileSync(path.join(gitDir, 'index.lock'), '', 'utf8');
  assert.equal(hasIndexLock(gitDir), true);

  assert.equal(hasInProgressGitOp(gitDir), '');
  fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), '0'.repeat(40), 'utf8');
  assert.equal(hasInProgressGitOp(gitDir), 'MERGE_HEAD');

  assert.equal(normalizeNumstatPath('src/{old => new}/file.mjs'), 'src/new/file.mjs');
  assert.equal(normalizeNumstatPath('a.mjs => b.mjs'), 'b.mjs');
  const numstat = parseNumstatZ('3\t1\tsrc/a.mjs\x005\t0\t\x00old.mjs\x00new.mjs\x00');
  assert.deepEqual(numstat, [
    { path: 'src/a.mjs', added: 3, deleted: 1 },
    { path: 'new.mjs', added: 5, deleted: 0 },
  ]);
  const dirty = parsePorcelainDirtyFiles(' M src/a.mjs\0?? untracked.txt\0', new Map([['src/a.mjs', { added: 3, deleted: 1 }]]));
  assert.deepEqual(dirty, [
    { path: 'src/a.mjs', status: 'M', added: 3, deleted: 1 },
    { path: 'untracked.txt', status: '?', added: 0, deleted: 0 },
  ]);
});

test('core/install/state recovers from corrupt install-state.json via base/backup dirs in isolated HOME', (t) => {
  const fakeHome = makeTempDir('agy-state-home-', t);
  const stateDir = path.join(fakeHome, '.gemini', 'antigravity', 'anti-claude');
  const baseDir = path.join(stateDir, 'base');
  const backupDir = path.join(stateDir, 'backup');
  fs.mkdirSync(baseDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(path.join(baseDir, 'custom.css'), '/* base */\n', 'utf8');
  fs.writeFileSync(path.join(backupDir, 'custom.css'), '/* user backup */\n', 'utf8');
  fs.writeFileSync(path.join(stateDir, 'install-state.json'), '{corrupt json', 'utf8');

  const script = `
    import assert from 'node:assert/strict';
    import { loadState } from './core/install/state.mjs';
    const recovered = loadState();
    assert.ok(recovered && recovered.files['custom.css'].existedBefore === true);
    assert.ok(recovered.files['custom.css'].deployedSha.length === 64);
    console.log('RECOVERED_OK');
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO,
    env: {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
      ANTI_CLAUDE_NO_LAUNCHD: '1',
    },
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.match(out, /RECOVERED_OK/);
  const corruptCopies = fs.readdirSync(stateDir).filter((f) => f.startsWith('install-state.corrupt-'));
  assert.equal(corruptCopies.length, 1, 'corrupt state file preserved before recovery');
});

test('studio/build helpers: stripBlock edge cases, idempotent syncLiveConfigForStudio, and prebuilt PWA fast-path', async (t) => {
  // 1. stripBlock branches: missing markers, inverted markers, middle block, EOF block
  assert.equal(stripBlock('plain content\n', '/*B*/', '/*E*/'), 'plain content\n');
  assert.equal(stripBlock('/*E*/ middle /*B*/', '/*B*/', '/*E*/'), '/*E*/ middle /*B*/');
  assert.equal(
    stripBlock('before\n\n/*B*/\nold\n/*E*/\n\nafter', '/*B*/', '/*E*/'),
    'before\n\nafter\n'
  );
  assert.equal(stripBlock('before\n\n/*B*/\nold\n/*E*/\n', '/*B*/', '/*E*/'), 'before\n');

  // 2. syncLiveConfigForStudio repairs the font scale and preserves an explicit module choice
  const tmpRoot = makeTempDir('agy-build-unit-', t);
  const configPath = path.join(tmpRoot, 'config.json');
  const uiPrefsPath = path.join(tmpRoot, 'ui-prefs.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({ cjkFontScale: '88', modules: { claudeUxStepUnfold: false } }, null, 2),
    'utf8'
  );
  fs.writeFileSync(uiPrefsPath, '{not-valid-json', 'utf8');

  syncLiveConfigForStudio({ configPath });
  const cfgAfter1 = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(cfgAfter1.cjkFontScale, '95');
  assert.equal(cfgAfter1.modules.claudeUxStepUnfold, false);
  assert.equal(fs.readFileSync(uiPrefsPath, 'utf8'), '{not-valid-json');

  const rawCfg1 = fs.readFileSync(configPath, 'utf8');
  const rawPrefs1 = fs.readFileSync(uiPrefsPath, 'utf8');
  syncLiveConfigForStudio({ configPath });
  assert.equal(fs.readFileSync(configPath, 'utf8'), rawCfg1);
  assert.equal(fs.readFileSync(uiPrefsPath, 'utf8'), rawPrefs1);

  // 3. buildRemotePwa prebuilt fast-path in isolated dist dir
  const prebuiltDir = path.join(tmpRoot, 'prebuilt-dist');
  fs.mkdirSync(prebuiltDir, { recursive: true });
  const fixtureFiles = {
    'index.html': '<!doctype html><html><body>ok</body></html>\n',
    'app.js': 'globalThis.__prebuiltPwa = true;\n',
    'styles.css': 'body { margin: 0; }\n',
    'manifest.webmanifest': '{"name":"AGY"}\n',
    'sw.js': "const CACHE_NAME = 'maga-remote-shell-test';\n",
  };
  for (const [name, content] of Object.entries(fixtureFiles)) {
    fs.writeFileSync(path.join(prebuiltDir, name), content, 'utf8');
  }

  const prevPrebuiltEnv = process.env.MAGA_USE_PREBUILT;
  process.env.MAGA_USE_PREBUILT = '1';
  try {
    const res = await buildRemotePwa({ outDir: prebuiltDir, allowPrebuilt: true });
    assert.equal(res.ok, true);
    assert.equal(res.prebuilt, true);
    assert.equal(res.outDir, prebuiltDir);
    for (const [name, content] of Object.entries(fixtureFiles)) {
      assert.equal(res.files[name], Buffer.byteLength(content, 'utf8'));
    }
  } finally {
    if (prevPrebuiltEnv === undefined) delete process.env.MAGA_USE_PREBUILT;
    else process.env.MAGA_USE_PREBUILT = prevPrebuiltEnv;
  }
});
