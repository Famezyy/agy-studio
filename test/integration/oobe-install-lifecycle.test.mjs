/**
 * OOBE & Install Hardening regression tests covering all 5 root causes:
 * 1. Fail-closed CSS guard across core/runtime.js, user/custom.js, and studio/entry.mjs
 * 2. Direct `node install.mjs install` + `sync-upgrade --overwrite-local` + `uninstall --purge`
 * 3. Canonical config truth, `studio/cli.mjs config`, post-purge no-resurrection, and localStorage teardown purge
 * 4. Honest `runVerifyOnce` and `studio/cli.mjs doctor` diagnostics
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALL = path.join(REPO, 'install.mjs');
const STUDIO_CLI = path.join(REPO, 'studio', 'cli.mjs');

let JSDOM = null;
try {
  JSDOM = createRequire(process.env.JSDOM_FROM || import.meta.url)('jsdom').JSDOM;
} catch {}
const skipDom = JSDOM ? false : 'jsdom not installed';

function parseTrailingJson(s) {
  const str = String(s || '');
  const starts = str.startsWith('{') ? [0] : [];
  for (let i = str.indexOf('\n{'); i !== -1; i = str.indexOf('\n{', i + 1)) starts.push(i + 1);
  for (let j = starts.length - 1; j >= 0; j--) {
    try {
      return JSON.parse(str.slice(starts[j]).trim());
    } catch {}
  }
  return null;
}

function makeSandboxHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-oobe-home-'));
  const agy = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(agy, { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'AGENTS.md'), '# user rules\n', 'utf8');
  return {
    home,
    stateDir: path.join(agy, 'anti-claude'),
    userDir: path.join(agy, 'anti-claude', 'user'),
    baseDir: path.join(agy, 'anti-claude', 'base'),
    pluginsDir: path.join(home, '.gemini', 'config', 'plugins'),
    cleanup: () => fs.rmSync(home, { recursive: true, force: true }),
  };
}

function makeIsolatedEnv(home, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    ANTI_CLAUDE_STATE_DIR: path.join(home, '.gemini', 'antigravity', 'anti-claude'),
    ANTI_CLAUDE_PLUGINS_DIR: path.join(home, '.gemini', 'config', 'plugins'),
    ANTI_CLAUDE_NO_NETWORK: '1',
    ANTI_CLAUDE_NO_LAUNCHD: '1',
    ANTI_CLAUDE_NO_CDP: '1',
    ANTI_CLAUDE_NO_FONTS: '1',
    ANTI_CLAUDE_NO_CLI: '1',
    FAKE_VERIFY_OK: '1',
    ...extra,
  };
}

function runNode(scriptPath, args, home, extraEnv = {}) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: REPO,
    encoding: 'utf8',
    env: makeIsolatedEnv(home, extraEnv),
    windowsHide: true,
  });
  return {
    status: res.status,
    out: parseTrailingJson(res.stdout || ''),
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

function createAntigravityDom() {
  const dom = new JSDOM(
    `<!doctype html><html><head></head><body>
      <aside class="bg-sidebar">
        <div id="native-projects-host">
          <div data-testid="project-header"><span>Projects</span></div>
          <div id="native-project-row" class="native-project-row">Alpha Case</div>
        </div>
        <button data-testid="automations-button">Automations</button>
        <span id="i18n-target">New Chat</span>
      </aside>
      <main>
        <div id="antigravity.agentSidePanelInputBox">
          <div class="agy-composer-footer">
            <div><span>Model</span></div>
            <div><button data-testid="send-button">Send</button></div>
          </div>
        </div>
      </main>
    </body></html>`,
    {
      runScripts: 'outside-only',
      url: 'http://127.0.0.1/c/11111111-2222-3333-4444-555555555555',
      pretendToBeVisual: true,
    }
  );
  const { window } = dom;
  const doc = window.document;
  window.__APP_CONFIG__ = { productName: 'antigravity' };
  const fakeStore = {
    getState: () => ({
      sidebarProjects: {
        projects: [{ id: 'proj-1', name: 'Alpha Case', folderUris: ['file:///tmp/alpha-case'] }],
      },
      trajectorySummaries: {
        summaries: {
          'chat-1': { id: 'chat-1', title: 'Alpha Chat', updatedAt: { seconds: 1700000000 } },
        },
        indexes: { byProject: { 'proj-1': ['chat-1'] } },
      },
    }),
    subscribe: () => () => {},
    dispatch: () => {},
  };
  const headerEl = doc.querySelector('[data-testid="project-header"]');
  headerEl.__reactFiber$oobe = {
    dependencies: { firstContext: { memoizedValue: { store: fakeStore }, next: null } },
    return: null,
  };
  return {
    dom,
    window,
    doc,
    disposeAndClose: () => {
      try {
        if (Array.isArray(window.__ag_cleanup_fns)) {
          for (const fn of window.__ag_cleanup_fns.splice(0)) {
            try {
              fn();
            } catch {}
          }
        }
        if (typeof window.__agyStudioDispose === 'function') window.__agyStudioDispose();
        if (typeof window.__agClaudeUxDispose === 'function') window.__agClaudeUxDispose();
      } catch {}
      window.close();
    },
  };
}

// ============================================================================
// Test 1: Fail-closed CSS guard in core/runtime.js + user/custom.js + studio/entry.mjs
// ============================================================================

test('fail-closed CSS guard blocks Studio UI mount on missing/disabled/corrupt CSS while keeping i18n working, and mounts on valid sentinel CSS', { skip: skipDom }, async () => {
  const { composeStudioUserFiles, stripCssComments } = await import(pathToFileURL(path.join(REPO, 'studio', 'build.mjs')).href);
  const runtimeSrc = fs.readFileSync(path.join(REPO, 'core', 'runtime.js'), 'utf8');
  const rawUserCss = fs.readFileSync(path.join(REPO, 'user', 'custom.css'), 'utf8');
  const composed = await composeStudioUserFiles({ repoRoot: REPO, allowPrebuilt: true });

  const runBootInDom = (env, bootOverrides = {}) => {
    const payload = {
      version: 'anti-claude-oobe-test',
      platform: 'darwin',
      enabled: true,
      config: { enabled: true, modules: { i18n: true, customCss: true, customJs: true } },
      modules: { i18n: true, metrics: false, zoomShortcuts: false, customCss: true, customJs: true },
      themeVars: {},
      darkThemeVars: {},
      cssText: '/* base */',
      customCss: composed.cssText,
      customJs: composed.jsText,
      dict: { 'New Chat': '新建对话', Automations: '自动化' },
      ...bootOverrides,
    };
    const script = runtimeSrc.replace('(__AG_BOOT_PAYLOAD__);', () => `(${JSON.stringify(payload)});`);
    return env.window.eval(script);
  };

  // (a) Missing AGY-STUDIO-CSS (only raw user/custom.css): fail-closed, sidebar untouched, i18n still translates
  {
    const env = createAntigravityDom();
    try {
      runBootInDom(env, { customCss: rawUserCss });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(env.window.__ag_studio_css_ready, false, 'missing Studio CSS sets __ag_studio_css_ready=false');
      assert.equal(env.window.__AG_PATCH_CTX__.studioCssReady, false, 'ctx.studioCssReady must be false');
      assert.equal(env.doc.getElementById('ag-claude-sidebar-projects'), null, '#ag-claude-sidebar-projects must not mount');
      assert.equal(typeof env.window.__agyStudioDispose, 'undefined', 'studio/entry.mjs must skip mounting without CSS');
      const nativeRow = env.doc.getElementById('native-project-row');
      assert.ok(nativeRow && nativeRow.style.display !== 'none', 'native sidebar row stays untouched');
      assert.equal(env.doc.getElementById('i18n-target').textContent, '新建对话', 'i18n still translates text when Studio CSS is missing');
    } finally {
      env.disposeAndClose();
    }
  }

  // (b) modules.customCss: false -> #antigravity-user-custom-style removed, studioCssReady=false, sidebar untouched
  {
    const env = createAntigravityDom();
    try {
      runBootInDom(env, {
        config: { enabled: true, modules: { i18n: false, customCss: false, customJs: true } },
        modules: { i18n: false, metrics: false, zoomShortcuts: false, customCss: false, customJs: true },
        customCss: composed.cssText,
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(env.doc.getElementById('antigravity-user-custom-style'), null, 'customCss=false must remove custom style tag');
      assert.equal(env.window.__ag_studio_css_ready, false);
      assert.equal(env.window.__AG_PATCH_CTX__.studioCssReady, false);
      assert.equal(env.doc.getElementById('ag-claude-sidebar-projects'), null);
      assert.equal(typeof env.window.__agyStudioDispose, 'undefined');
      assert.equal(env.doc.getElementById('native-project-row').style.display, '');
    } finally {
      env.disposeAndClose();
    }
  }

  // (c) Corrupted CSS (unclosed /* comment swallowing Studio CSS + --ag-studio-css-ready sentinel) -> fail-closed
  {
    const env = createAntigravityDom();
    try {
      const corruptedCss = `/* user forgot to close this comment before AGY-STUDIO-CSS\n${stripCssComments(composed.cssBlock)}`;
      assert.ok(corruptedCss.includes('--ag-studio-css-ready'), 'fixture still contains literal sentinel text inside unclosed comment');
      runBootInDom(env, { customCss: corruptedCss });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(env.window.__ag_studio_css_ready, false, 'unclosed CSS comment must fail closed');
      assert.equal(env.window.__AG_PATCH_CTX__.studioCssReady, false);
      assert.equal(env.doc.getElementById('ag-claude-sidebar-projects'), null);
      assert.equal(typeof env.window.__agyStudioDispose, 'undefined');
    } finally {
      env.disposeAndClose();
    }
  }

  // (d) Complete AGY-STUDIO-CSS with :root { --ag-studio-css-ready: 1; } -> studioCssReady === true
  {
    const env = createAntigravityDom();
    try {
      runBootInDom(env, { customCss: composed.cssText });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(env.window.__ag_studio_css_ready, true, 'valid Studio CSS sentinel activates __ag_studio_css_ready');
      assert.equal(env.window.__AG_PATCH_CTX__.studioCssReady, true);
      assert.equal(env.window.__ag_custom_js_mounted, true);
      assert.equal(typeof env.window.__agyStudioDispose, 'function', 'studio/entry.mjs mounts when CSS sentinel is ready');
    } finally {
      env.disposeAndClose();
    }
  }

  // (e) Chromium simulation: CSS.supports IS defined and getComputedStyle returns "" during early preload;
  // el.sheet.cssRules must succeed on valid sentinel and still fail closed on unclosed /* or unclosed {.
  const stubChromiumEarlyPreload = (env) => {
    env.window.CSS = { supports: () => true };
    const origGetComputedStyle = env.window.getComputedStyle.bind(env.window);
    env.window.getComputedStyle = (el, pseudo) => {
      const style = origGetComputedStyle(el, pseudo);
      return new Proxy(style, {
        get(target, prop, receiver) {
          if (prop === 'getPropertyValue') {
            return (name) => (name === '--ag-studio-css-ready' ? '' : target.getPropertyValue(name));
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
    };
  };

  {
    const env = createAntigravityDom();
    try {
      stubChromiumEarlyPreload(env);
      runBootInDom(env, { customCss: composed.cssText });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(
        env.window.__ag_studio_css_ready,
        true,
        'isStudioCssReady succeeds via el.sheet.cssRules when CSS.supports exists and getComputedStyle returns ""'
      );
      assert.equal(env.window.__AG_PATCH_CTX__.studioCssReady, true);
      assert.equal(typeof env.window.__agyStudioDispose, 'function');
    } finally {
      env.disposeAndClose();
    }
  }

  {
    const env = createAntigravityDom();
    try {
      stubChromiumEarlyPreload(env);
      const unclosedCommentCss = `/* unclosed comment\n${stripCssComments(composed.cssBlock)}`;
      runBootInDom(env, { customCss: unclosedCommentCss });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(env.window.__ag_studio_css_ready, false, 'unclosed /* fails closed even with CSS.supports defined');
      assert.equal(env.window.__AG_PATCH_CTX__.studioCssReady, false);
      assert.equal(typeof env.window.__agyStudioDispose, 'undefined');
    } finally {
      env.disposeAndClose();
    }
  }

  {
    const env = createAntigravityDom();
    try {
      stubChromiumEarlyPreload(env);
      const unclosedBraceCss = `.broken-user-rule { color: red;\n${composed.cssBlock}`;
      runBootInDom(env, { customCss: unclosedBraceCss });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(env.window.__ag_studio_css_ready, false, 'unclosed { brace fails closed even with CSS.supports defined');
      assert.equal(env.window.__AG_PATCH_CTX__.studioCssReady, false);
      assert.equal(typeof env.window.__agyStudioDispose, 'undefined');
    } finally {
      env.disposeAndClose();
    }
  }

  // (f) Early preload recovery: document.body arrives after initial eval -> onRuntimeBodyReady mounts customJs with studioCssReady: true
  {
    const env = createAntigravityDom();
    try {
      stubChromiumEarlyPreload(env);
      const detachedBody = env.doc.body;
      detachedBody.remove();
      assert.equal(env.doc.body, null, 'fixture starts before document.body exists');

      // Simulate stylesheet not yet parsed during initial NewDocument preload until document.body arrives
      const sheetDesc = Object.getOwnPropertyDescriptor(env.window.HTMLStyleElement.prototype, 'sheet');
      assert.ok(sheetDesc && typeof sheetDesc.get === 'function', 'HTMLStyleElement.prototype.sheet getter exists');
      Object.defineProperty(env.window.HTMLStyleElement.prototype, 'sheet', {
        configurable: true,
        get() {
          if (!env.doc.body) return null;
          return sheetDesc.get.call(this);
        },
      });

      runBootInDom(env, { customCss: composed.cssText });
      assert.equal(env.window.__ag_studio_css_ready, false, 'initial preload before body/sheet readiness stays fail-closed');
      assert.equal(typeof env.window.__agyStudioDispose, 'undefined', 'studio/entry.mjs does not mount prematurely during preload');

      // Now document.body arrives (MutationObserver / DOMContentLoaded triggers onRuntimeBodyReady)
      env.doc.documentElement.appendChild(detachedBody);
      env.window.dispatchEvent(new env.window.Event('DOMContentLoaded'));
      await new Promise((r) => setTimeout(r, 50));

      assert.equal(env.window.__ag_studio_css_ready, true, 'onRuntimeBodyReady flips __ag_studio_css_ready to true once body arrives');
      assert.equal(env.window.__AG_PATCH_CTX__.studioCssReady, true);
      assert.equal(env.window.__ag_custom_js_mounted, true);
      assert.equal(typeof env.window.__agyStudioDispose, 'function', 'onRuntimeBodyReady recovers and mounts Studio UI');
    } finally {
      env.disposeAndClose();
    }
  }
});

// ============================================================================
// Test 2: Direct `node install.mjs install` + `sync-upgrade --overwrite-local` + `uninstall --purge`
// ============================================================================

test('direct install.mjs deploys full Studio JS+CSS, sync-upgrade --overwrite-local preserves Studio CSS, and uninstall --purge removes state cleanly', async () => {
  const { CSS_BEGIN, CSS_END, JS_BEGIN, JS_END, STUDIO_CSS_SENTINEL } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'build.mjs')).href
  );
  const h = makeSandboxHome();
  try {
    const inst = runNode(INSTALL, ['install'], h.home);
    assert.equal(inst.status, 0, inst.stderr);
    assert.equal(inst.out?.status, 'ok', JSON.stringify(inst.out));

    const liveJs = fs.readFileSync(path.join(h.userDir, 'custom.js'), 'utf8');
    const liveCss = fs.readFileSync(path.join(h.userDir, 'custom.css'), 'utf8');
    assert.ok(liveJs.includes('__agClaudeUxDispose'), 'user/custom.js includes base runtime');
    assert.ok(liveJs.includes(JS_BEGIN) && liveJs.includes(JS_END), 'user/custom.js includes paired AGY-STUDIO markers');
    assert.ok(liveCss.includes(CSS_BEGIN) && liveCss.includes(CSS_END), 'user/custom.css includes paired AGY-STUDIO-CSS markers');
    assert.ok(liveCss.includes(STUDIO_CSS_SENTINEL), 'user/custom.css includes --ag-studio-css-ready sentinel');

    const doc = runNode(INSTALL, ['doctor'], h.home);
    assert.equal(doc.status, 0, doc.stderr);
    assert.deepEqual(doc.out?.studioBundle, { jsInjected: true, cssInjected: true, cssSentinel: true });

    // Local edit + sync-upgrade --overwrite-local must preserve AGY-STUDIO-CSS block
    fs.appendFileSync(path.join(h.userDir, 'custom.css'), '\n/* temp local override */\n', 'utf8');
    const sync = runNode(INSTALL, ['sync-upgrade', '--overwrite-local'], h.home);
    assert.equal(sync.status, 0, sync.stderr);
    const afterSyncCss = fs.readFileSync(path.join(h.userDir, 'custom.css'), 'utf8');
    assert.doesNotMatch(afterSyncCss, /temp local override/);
    assert.ok(afterSyncCss.includes(CSS_BEGIN) && afterSyncCss.includes(CSS_END), 'sync-upgrade --overwrite-local preserves AGY-STUDIO-CSS');
    assert.ok(afterSyncCss.includes(STUDIO_CSS_SENTINEL), 'sync-upgrade --overwrite-local preserves CSS sentinel');

    // Seed Studio prefs, daemon options, auxiliary state files & managed plugin dir
    for (const aux of [
      'studio-prefs.json',
      'daemon-options.json',
      'deploy-meta.json',
      'plugin-pulses.json',
      'maintenance-snapshot.json',
      'relaunch-intent.json',
      'pending-host-seed.json',
      'quota-state.json',
      'ui-prefs.json.migrated-v3',
      'ui-prefs.json.v2.bak',
    ]) {
      fs.writeFileSync(path.join(h.stateDir, aux), '{}\n', 'utf8');
    }
    const fakePluginDir = path.join(h.pluginsDir, 'maga-opus-gate');
    fs.mkdirSync(fakePluginDir, { recursive: true });
    fs.writeFileSync(path.join(fakePluginDir, 'plugin.json'), '{"name":"maga-opus-gate"}\n', 'utf8');

    const un = runNode(INSTALL, ['uninstall', '--purge'], h.home);
    assert.equal(un.status, 0, un.stderr);
    assert.equal(un.out?.purged, true);
    assert.equal(fs.existsSync(path.join(h.stateDir, 'studio-prefs.json')), false, 'studio-prefs.json removed by --purge');
    assert.equal(fs.existsSync(path.join(h.stateDir, 'daemon-options.json')), false, 'daemon-options.json removed by --purge');
    assert.equal(fs.existsSync(path.join(h.stateDir, 'deploy-meta.json')), false, 'deploy-meta.json removed');
    assert.equal(fs.existsSync(h.stateDir), false, '.gemini/antigravity/anti-claude completely removed on --purge');
    assert.equal(fs.existsSync(fakePluginDir), false, 'managed maga-* plugin cleaned up on uninstall');
    assert.equal(fs.readFileSync(path.join(h.home, '.gemini', 'AGENTS.md'), 'utf8'), '# user rules\n', 'AGENTS.md untouched');
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// Test 3: Config truth, `studio/cli.mjs config`, post-purge no-resurrection & teardown localStorage purge
// ============================================================================

test('config truth reacts immediately to user/config.json edits, studio/cli.mjs config works end-to-end, post-purge refuses localStorage resurrection, and runtime teardown wipes AGY keys', async () => {
  const { inspectEffectiveConfig, saveUiPrefs } = await import(
    pathToFileURL(path.join(REPO, 'core', 'daemon', 'prefs-bundle.mjs')).href
  );
  const { syncLiveConfigForStudio } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'build.mjs')).href
  );
  const { createCustomRuntime } = await import(
    pathToFileURL(path.join(REPO, 'user', 'src', 'core', 'runtime-ctx.mjs')).href
  );
  const { createStudioPrefsRuntime } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'modules', 'studio-prefs.mjs')).href
  );

  const h = makeSandboxHome();
  try {
    fs.mkdirSync(h.userDir, { recursive: true });
    const cfgPath = path.join(h.userDir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, modules: { i18n: false } }, null, 2) + '\n', 'utf8');

    // (3a) Save UI prefs then immediately edit user/config.json (zero mtime delay)
    const saved = saveUiPrefs({ modules: { i18n: false } }, { stateDir: h.stateDir });
    assert.equal(saved.ok, true);
    const before = inspectEffectiveConfig({ stateDir: h.stateDir });
    assert.equal(before.effectiveModules.i18n, false);

    fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, modules: { i18n: true } }, null, 2) + '\n', 'utf8');
    const after = inspectEffectiveConfig({ stateDir: h.stateDir });
    assert.equal(after.effectiveModules.i18n, true, 'editing user/config.json flips effective i18n immediately without 500ms delay');
    assert.equal(after.sources.i18n, 'user/config.json');

    // (3a-bis) Internal write via syncLiveConfigForStudio() does NOT reset studio-prefs (i18n: true),
    // and editing ONLY claudeUxCodeFold: false in user/config.json preserves untouched studio-prefs toggles (i18n: true).
    const hSync = makeSandboxHome();
    try {
      fs.mkdirSync(hSync.userDir, { recursive: true });
      const syncCfgPath = path.join(hSync.userDir, 'config.json');
      fs.writeFileSync(
        syncCfgPath,
        JSON.stringify({ enabled: true, modules: { i18n: false, claudeUxCodeFold: true } }, null, 2) + '\n',
        'utf8'
      );
      const savedI18nOn = saveUiPrefs({ modules: { i18n: true } }, { stateDir: hSync.stateDir });
      assert.equal(savedI18nOn.ok, true);
      assert.equal(inspectEffectiveConfig({ stateDir: hSync.stateDir }).effectiveModules.i18n, true);

      const syncPrefsPath = path.join(hSync.stateDir, 'studio-prefs.json');
      syncLiveConfigForStudio({ configPath: syncCfgPath, studioPrefsFile: syncPrefsPath });
      const afterInternalSync = inspectEffectiveConfig({ stateDir: hSync.stateDir });
      assert.equal(
        afterInternalSync.effectiveModules.i18n,
        true,
        'syncLiveConfigForStudio() mutating user/config.json must not reset i18n back to false'
      );
      assert.equal(afterInternalSync.cjkFontScale, '95');

      const partialCfg = JSON.parse(fs.readFileSync(syncCfgPath, 'utf8'));
      partialCfg.modules.claudeUxCodeFold = false;
      fs.writeFileSync(syncCfgPath, JSON.stringify(partialCfg, null, 2) + '\n', 'utf8');
      const afterPartialEdit = inspectEffectiveConfig({ stateDir: hSync.stateDir });
      assert.equal(
        afterPartialEdit.effectiveModules.claudeUxCodeFold,
        false,
        'manually toggling claudeUxCodeFold in user/config.json applies immediately'
      );
      assert.equal(
        afterPartialEdit.effectiveModules.i18n,
        true,
        'partial edit to claudeUxCodeFold in user/config.json preserves i18n: true from studio-prefs.json'
      );

      // Partial syncedConfigModules (missing i18n) must NOT clobber studio-prefs.json's i18n: true
      // when config.json has default i18n: false, while non-default external edits still apply.
      const hPartial = makeSandboxHome();
      try {
        fs.mkdirSync(hPartial.userDir, { recursive: true });
        const partialConfigPath = path.join(hPartial.userDir, 'config.json');
        const partialPrefsPath = path.join(hPartial.stateDir, 'studio-prefs.json');
        fs.writeFileSync(
          partialConfigPath,
          JSON.stringify({ enabled: true, modules: { i18n: false, customCss: true, claudeUxCodeFold: true } }, null, 2) + '\n',
          'utf8'
        );
        const savedPartial = saveUiPrefs({ modules: { i18n: true, claudeUxCodeFold: true } }, { stateDir: hPartial.stateDir });
        assert.equal(savedPartial.ok, true);
        const prefsDoc = JSON.parse(fs.readFileSync(partialPrefsPath, 'utf8'));
        prefsDoc.syncedConfigSha = 'stale-partial-sha';
        prefsDoc.syncedConfigModules = { claudeUxStepUnfold: true };
        fs.writeFileSync(partialPrefsPath, JSON.stringify(prefsDoc, null, 2) + '\n', 'utf8');

        const afterPartialSynced = inspectEffectiveConfig({ stateDir: hPartial.stateDir });
        assert.equal(
          afterPartialSynced.effectiveModules.i18n,
          true,
          'partial syncedConfigModules missing i18n must not clobber studio-prefs.json i18n: true on default config.json i18n: false'
        );
        assert.equal(afterPartialSynced.sources.i18n, 'studio-prefs.json');

        fs.writeFileSync(
          partialConfigPath,
          JSON.stringify({ enabled: true, modules: { i18n: false, customCss: false, claudeUxCodeFold: false } }, null, 2) + '\n',
          'utf8'
        );
        const afterNonDefaultEdit = inspectEffectiveConfig({ stateDir: hPartial.stateDir });
        assert.equal(afterNonDefaultEdit.effectiveModules.i18n, true, 'i18n: true still preserved when other keys change');
        assert.equal(afterNonDefaultEdit.effectiveModules.customCss, false, 'non-default customCss: false external edit applies');
        assert.equal(afterNonDefaultEdit.sources.customCss, 'user/config.json');
        assert.equal(afterNonDefaultEdit.effectiveModules.claudeUxCodeFold, false, 'non-default claudeUxCodeFold: false external edit applies');
        assert.equal(afterNonDefaultEdit.sources.claudeUxCodeFold, 'user/config.json');
      } finally {
        hPartial.cleanup();
      }

      // Hermeticity: calling syncStudioPrefsConfigSha({ userConfigFile }) or syncLiveConfigForStudio({ configPath })
      // without studioPrefsFile derives the sibling studio-prefs.json and NEVER touches global STUDIO_PREFS_FILE.
      const hGlobal = makeSandboxHome();
      const tmpIsolated = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hermetic-prefs-'));
      try {
        fs.mkdirSync(hGlobal.stateDir, { recursive: true });
        const globalPrefsPath = path.join(hGlobal.stateDir, 'studio-prefs.json');
        const globalSentinel = JSON.stringify(
          {
            schema: 3,
            schemaVersion: 3,
            uiModules: { i18n: true },
            uiPrefsUpdatedAt: 1700000000000,
            syncedConfigSha: 'global-sentinel',
            syncedConfigModules: { i18n: false },
          },
          null,
          2
        ) + '\n';
        fs.writeFileSync(globalPrefsPath, globalSentinel, 'utf8');

        const tmpUserDir = path.join(tmpIsolated, 'nested', 'user');
        fs.mkdirSync(tmpUserDir, { recursive: true });
        const tmpUserConfig = path.join(tmpUserDir, 'config.json');
        const tmpDerivedPrefs = path.join(tmpIsolated, 'nested', 'studio-prefs.json');
        fs.writeFileSync(tmpUserConfig, JSON.stringify({ enabled: true, modules: { i18n: false } }, null, 2) + '\n', 'utf8');
        fs.writeFileSync(
          tmpDerivedPrefs,
          JSON.stringify({ schema: 3, schemaVersion: 3, uiModules: { i18n: true }, syncedConfigSha: 'old-local' }, null, 2) + '\n',
          'utf8'
        );

        const flatDir = path.join(tmpIsolated, 'flat');
        fs.mkdirSync(flatDir, { recursive: true });
        const flatConfig = path.join(flatDir, 'config.json');
        const flatPrefs = path.join(flatDir, 'studio-prefs.json');
        fs.writeFileSync(flatConfig, JSON.stringify({ cjkFontScale: '80', modules: {} }, null, 2) + '\n', 'utf8');
        fs.writeFileSync(
          flatPrefs,
          JSON.stringify({ schema: 3, schemaVersion: 3, uiModules: { i18n: true }, syncedConfigSha: 'old-flat' }, null, 2) + '\n',
          'utf8'
        );

        const probeScript = `
          import assert from 'node:assert/strict';
          import fs from 'node:fs';
          import { STUDIO_PREFS_FILE } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'core', 'daemon', 'env.mjs')).href)};
          import { computeConfigModulesSha, syncStudioPrefsConfigSha } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'core', 'daemon', 'prefs-bundle.mjs')).href)};
          import { syncLiveConfigForStudio } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'studio', 'build.mjs')).href)};

          assert.equal(STUDIO_PREFS_FILE, ${JSON.stringify(globalPrefsPath)});
          const res = syncStudioPrefsConfigSha({ userConfigFile: ${JSON.stringify(tmpUserConfig)} });
          assert.equal(res.ok, true);
          assert.equal(res.updated, true);
          const localAfter = JSON.parse(fs.readFileSync(${JSON.stringify(tmpDerivedPrefs)}, 'utf8'));
          assert.equal(localAfter.syncedConfigSha, computeConfigModulesSha({ enabled: true, modules: { i18n: false } }));

          syncLiveConfigForStudio({ configPath: ${JSON.stringify(flatConfig)} });
          const flatCfgAfter = JSON.parse(fs.readFileSync(${JSON.stringify(flatConfig)}, 'utf8'));
          const flatPrefsAfter = JSON.parse(fs.readFileSync(${JSON.stringify(flatPrefs)}, 'utf8'));
          assert.equal(flatPrefsAfter.syncedConfigSha, computeConfigModulesSha(flatCfgAfter));
          console.log(JSON.stringify({ ok: true }));
        `;
        const probe = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
          cwd: REPO,
          encoding: 'utf8',
          env: makeIsolatedEnv(hGlobal.home),
          windowsHide: true,
        });
        assert.equal(probe.status, 0, probe.stderr || probe.stdout);
        assert.equal(
          fs.readFileSync(globalPrefsPath, 'utf8'),
          globalSentinel,
          'global STUDIO_PREFS_FILE must remain untouched when syncing temp userConfigFile without studioPrefsFile'
        );
      } finally {
        hGlobal.cleanup();
        fs.rmSync(tmpIsolated, { recursive: true, force: true });
      }
    } finally {
      hSync.cleanup();
    }

    // (3b) studio/cli.mjs config set/get & customCss=false warning
    const setI18n = runNode(STUDIO_CLI, ['config', 'set', 'i18n', 'true'], h.home);
    assert.equal(setI18n.status, 0, setI18n.stderr);
    assert.equal(setI18n.out?.ok, true);
    assert.equal(setI18n.out?.key, 'i18n');
    assert.equal(setI18n.out?.value, true);

    const getI18n = runNode(STUDIO_CLI, ['config', 'get', 'i18n'], h.home);
    assert.equal(getI18n.status, 0, getI18n.stderr);
    assert.equal(getI18n.out?.ok, true);
    assert.equal(getI18n.out?.value, true);

    const disableCss = runNode(STUDIO_CLI, ['config', 'set', 'customCss', 'false'], h.home);
    assert.equal(disableCss.status, 0, disableCss.stderr);
    assert.equal(disableCss.out?.ok, true);
    assert.equal(disableCss.out?.value, false);
    assert.ok(
      Array.isArray(disableCss.out?.warnings) && disableCss.out.warnings.some((w) => /customCss/i.test(w)),
      'disabling customCss emits clear warning'
    );

    const badKey = runNode(STUDIO_CLI, ['config', 'get', 'nonexistentKey'], h.home);
    assert.equal(badKey.status, 1, 'unknown config key exits 1');
  } finally {
    h.cleanup();
  }

  // (3c) Post-purge fresh boot refuses to resurrect pre-purge localStorage in runtime-ctx.mjs & studio-prefs.mjs
  const store = new Map();
  const prevLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const mockLs = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  Object.defineProperty(globalThis, 'localStorage', { value: mockLs, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', {
    value: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: {
      documentElement: {
        setAttribute() {},
        removeAttribute() {},
        getAttribute: () => '',
        hasAttribute: () => false,
      },
      getElementById: () => null,
      querySelectorAll: () => [],
    },
    configurable: true,
    writable: true,
  });

  let prefsRt = null;
  try {
    const futureTs = Date.now() + 60_000;
    store.set('ag_claude_ux_modules_v1', JSON.stringify({ i18n: true, _ts: futureTs, _epoch: 'ep_pre_purge' }));
    store.set('agy_studio_prefs_cache_v1', JSON.stringify({ motionLevel: 'off', updatedAt: futureTs, _epoch: 'ep_pre_purge' }));

    const rt = createCustomRuntime({
      config: { modules: { i18n: false }, uiPrefsUpdatedAt: 0, installEpoch: 'ep_post_purge' },
      modules: { i18n: false, customCss: true, customJs: true },
      studioPrefs: { installEpoch: 'ep_post_purge', freshDiskDefault: true },
      studioCssReady: true,
    });
    assert.equal(rt.FEAT.i18n, false, 'runtime-ctx must not resurrect pre-purge ag_claude_ux_modules_v1');
    assert.equal(store.has('ag_claude_ux_modules_v1'), false, 'stale ag_claude_ux_modules_v1 cleared on epoch mismatch / fresh disk default');

    prefsRt = createStudioPrefsRuntime({
      initialPrefs: { motionLevel: 'full', updatedAt: 0, installEpoch: 'ep_post_purge', freshDiskDefault: true },
    });
    assert.equal(prefsRt.get().motionLevel, 'full', 'studio-prefs must not resurrect pre-purge agy_studio_prefs_cache_v1');
  } finally {
    prefsRt?.dispose?.();
    if (prevLs) Object.defineProperty(globalThis, 'localStorage', prevLs);
    else delete globalThis.localStorage;
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
  }

  // (3d) core/runtime.js teardown with boot.config.purgeLocalStorage: true wipes AGY localStorage keys
  if (JSDOM) {
    const runtimeSrc = fs.readFileSync(path.join(REPO, 'core', 'runtime.js'), 'utf8');
    const env = createAntigravityDom();
    try {
      const agyKeys = [
        'ag_claude_ux_modules_v1',
        'ag_claude_ux_recent_collapsed',
        'ag_claude_ux_unified_recents_collapsed',
        'agy_studio_prefs_cache_v1',
        'agy-capsule.effort-bar.v1',
        'agy_host_seed_applied_v1',
      ];
      for (const k of agyKeys) env.window.localStorage.setItem(k, 'stale');
      env.window.localStorage.setItem('unrelated_host_key', 'keep-me');

      const teardownPayload = {
        version: 'anti-claude-oobe-test',
        platform: 'darwin',
        enabled: false,
        config: { enabled: false, purgeLocalStorage: true },
        modules: { i18n: false, customCss: true, customJs: true },
        themeVars: {},
        darkThemeVars: {},
        cssText: '',
        customCss: '',
        customJs: '',
        dict: {},
      };
      const script = runtimeSrc.replace('(__AG_BOOT_PAYLOAD__);', () => `(${JSON.stringify(teardownPayload)});`);
      env.window.eval(script);

      for (const k of agyKeys) {
        assert.equal(env.window.localStorage.getItem(k), null, `teardown with boot.config.purgeLocalStorage=true must wipe ${k}`);
      }
      assert.equal(env.window.localStorage.getItem('unrelated_host_key'), 'keep-me', 'unrelated localStorage key preserved');
    } finally {
      env.disposeAndClose();
    }
  }
});

// ============================================================================
// Test 4: Honest `runVerifyOnce` & `studio/cli.mjs doctor`
// ============================================================================

test('runVerifyOnce and studio/cli.mjs doctor honestly surface paused, safe_mode, customCss=false, missing CSS, and needs_restart', async () => {
  const { runVerifyOnce } = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'sync-loop.mjs')).href);
  const { attachedTargets } = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'env.mjs')).href);
  const { runDoctor } = await import(pathToFileURL(STUDIO_CLI).href);
  const { CSS_BEGIN, CSS_END, JS_BEGIN, JS_END, STUDIO_CSS_SENTINEL } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'build.mjs')).href
  );

  // (4a) runVerifyOnce fails on paused, safeModeActive, customCss=false, studioCssReady=false; passes only when healthy
  const invokeVerify = async ({ activeConfig, evalValue }) => {
    const targetId = 'oobe-mock-page';
    let exitCode = null;
    attachedTargets.set(targetId, {
      hostConfirmed: true,
      type: 'page',
      ws: { close() {} },
      injectNow: async () => {},
      send: async () => ({ result: { result: { value: evalValue } } }),
    });
    try {
      const report = await runVerifyOnce({
        _deps: {
          sync: async () => {},
          getActiveConfig: () => activeConfig,
          getCachedVersion: () => 'anti-claude-test',
          sleepFn: async () => {},
          retryDelayMs: 0,
          logFn: () => {},
          exitFn: (code) => {
            exitCode = code;
          },
        },
      });
      return { report, exitCode };
    } finally {
      attachedTargets.delete(targetId);
    }
  };

  const healthyEval = {
    themeStyle: { present: true, length: 500 },
    customStyle: { present: true, length: 2000 },
    studioCssReady: true,
    customJsMounted: true,
  };

  const pausedRes = await invokeVerify({
    activeConfig: { enabled: false, paused: true, safeModeActive: false, modules: { customCss: true, customJs: true } },
    evalValue: healthyEval,
  });
  assert.equal(pausedRes.report.ok, false, 'runVerifyOnce must fail when paused=true');
  assert.equal(pausedRes.exitCode, 1);

  const safeModeRes = await invokeVerify({
    activeConfig: { enabled: false, paused: false, safeModeActive: true, modules: { customCss: true, customJs: true } },
    evalValue: healthyEval,
  });
  assert.equal(safeModeRes.report.ok, false, 'runVerifyOnce must fail when safeModeActive=true');
  assert.equal(safeModeRes.exitCode, 1);

  const noCssModRes = await invokeVerify({
    activeConfig: { enabled: true, paused: false, safeModeActive: false, modules: { customCss: false, customJs: true } },
    evalValue: { ...healthyEval, customStyle: { present: false, length: 0 }, studioCssReady: false },
  });
  assert.equal(noCssModRes.report.ok, false, 'runVerifyOnce must fail when modules.customCss=false');
  assert.equal(noCssModRes.exitCode, 1);

  const cssNotReadyRes = await invokeVerify({
    activeConfig: { enabled: true, paused: false, safeModeActive: false, modules: { customCss: true, customJs: true } },
    evalValue: { ...healthyEval, studioCssReady: false },
  });
  assert.equal(cssNotReadyRes.report.ok, false, 'runVerifyOnce must fail when studioCssReady=false');
  assert.equal(cssNotReadyRes.exitCode, 1);

  const healthyRes = await invokeVerify({
    activeConfig: { enabled: true, paused: false, safeModeActive: false, modules: { customCss: true, customJs: true } },
    evalValue: healthyEval,
  });
  assert.equal(healthyRes.report.ok, true, 'runVerifyOnce passes when active and studioCssReady=true');
  assert.equal(healthyRes.exitCode, 0);

  // (4b) runDoctor honest status matrix + CLI verification
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-doctor-matrix-'));
  try {
    const completeJs = path.join(tmpDir, 'complete.js');
    const completeCss = path.join(tmpDir, 'complete.css');
    const strippedCss = path.join(tmpDir, 'stripped.css');
    fs.writeFileSync(completeJs, `/* base */\n${JS_BEGIN}\n/* studio */\n${JS_END}\n`, 'utf8');
    fs.writeFileSync(completeCss, `/* base */\n${CSS_BEGIN}\n:root { ${STUDIO_CSS_SENTINEL}: 1; }\n${CSS_END}\n`, 'utf8');
    fs.writeFileSync(strippedCss, '/* raw user css without studio block */\n', 'utf8');

    const baseHealthyOpts = {
      baseDoctor: { ok: true, status: 'ok', antigravityAppVersion: '1.0.0', coreEngine: { daemon: { running: true } } },
      pointsToStudio: true,
      daemonRunning: true,
      customJsPath: completeJs,
      customCssPath: completeCss,
      effectiveConfig: {
        enabled: true,
        paused: false,
        safeModeActive: false,
        configEnabled: true,
        effectiveModules: { customCss: true, customJs: true, i18n: false },
      },
      controlState: { paused: false, safeMode: { active: false }, lastVerifiedHostCheck: null },
      usage: { ok: true, days: [], unread: 0 },
      remoteControl: { ok: true },
      pluginPulses: { ok: true },
      daemonAlignedWithDeploy: true,
      hubDiagnostics: { liveHubs: [], staleHubs: [], dualHubConflict: false, warning: null },
    };

    const needsRestart = await runDoctor({ ...baseHealthyOpts, devToolsPortPresent: false });
    assert.equal(needsRestart.status, 'needs_restart', 'missing DevToolsActivePort must report needs_restart');
    assert.equal(needsRestart.ok, false, 'needs_restart must not claim ok: true');
    assert.equal(needsRestart.installOk, true);
    assert.equal(needsRestart.liveAttached, false);
    assert.ok(needsRestart.issues.some((i) => /DevToolsActivePort/i.test(i)));

    const fullyOk = await runDoctor({ ...baseHealthyOpts, devToolsPortPresent: true });
    assert.equal(fullyOk.status, 'ok');
    assert.equal(fullyOk.ok, true);
    assert.equal(fullyOk.installOk, true);
    assert.equal(fullyOk.liveAttached, true);
    assert.deepEqual(fullyOk.issues, []);

    const pausedDoc = await runDoctor({
      ...baseHealthyOpts,
      devToolsPortPresent: true,
      controlState: { paused: true, safeMode: { active: false }, lastVerifiedHostCheck: null },
      effectiveConfig: { ...baseHealthyOpts.effectiveConfig, enabled: false, paused: true },
    });
    assert.equal(pausedDoc.status, 'paused');
    assert.equal(pausedDoc.ok, false);
    assert.equal(pausedDoc.liveAttached, false);
    assert.ok(pausedDoc.issues.some((i) => /paused/i.test(i)));

    const strippedDoc = await runDoctor({
      ...baseHealthyOpts,
      devToolsPortPresent: true,
      customCssPath: strippedCss,
    });
    assert.equal(strippedDoc.status, 'failed');
    assert.equal(strippedDoc.ok, false);
    assert.equal(strippedDoc.installOk, false);
    assert.equal(strippedDoc.studioBundle.cssInjected, false);
    assert.equal(strippedDoc.studioBundle.cssSentinel, false);
    assert.ok(strippedDoc.issues.some((i) => /AGY-STUDIO-CSS|--ag-studio-css-ready/i.test(i)));

    const disabledCssDoc = await runDoctor({
      ...baseHealthyOpts,
      devToolsPortPresent: true,
      effectiveConfig: {
        ...baseHealthyOpts.effectiveConfig,
        effectiveModules: { customCss: false, customJs: true, i18n: false },
      },
    });
    assert.equal(disabledCssDoc.status, 'failed');
    assert.equal(disabledCssDoc.ok, false);
    assert.equal(disabledCssDoc.installOk, false);
    assert.ok(disabledCssDoc.issues.some((i) => /customCss/i.test(i)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Real CLI doctor against isolated HOME: paused -> status 'paused', stripped CSS -> status 'failed'
  const h = makeSandboxHome();
  try {
    fs.mkdirSync(h.userDir, { recursive: true });
    fs.writeFileSync(path.join(h.userDir, 'config.json'), JSON.stringify({ enabled: true, modules: { customCss: true } }), 'utf8');
    fs.writeFileSync(path.join(h.userDir, 'custom.js'), `/* base */\n${JS_BEGIN}\n${JS_END}\n`, 'utf8');
    fs.writeFileSync(path.join(h.userDir, 'custom.css'), '/* stripped css */\n', 'utf8');
    fs.writeFileSync(path.join(h.stateDir, 'daemon-options.json'), JSON.stringify({ paused: true }), 'utf8');

    const cliPaused = runNode(STUDIO_CLI, ['doctor'], h.home);
    assert.equal(cliPaused.status, 1);
    assert.equal(cliPaused.out?.status, 'paused');
    assert.equal(cliPaused.out?.ok, false);

    fs.writeFileSync(path.join(h.stateDir, 'daemon-options.json'), JSON.stringify({ paused: false }), 'utf8');
    const cliStripped = runNode(STUDIO_CLI, ['doctor'], h.home);
    assert.equal(cliStripped.status, 1);
    assert.equal(cliStripped.out?.status, 'failed');
    assert.equal(cliStripped.out?.studioBundle?.cssInjected, false);
    assert.ok(Array.isArray(cliStripped.out?.issues) && cliStripped.out.issues.some((i) => /AGY-STUDIO-CSS/i.test(i)));
  } finally {
    h.cleanup();
  }
});

// ============================================================================
// Test 5: `studio/cli.mjs` `runAntiClaudeInstall` never strips Studio CSS with `--base-only`
// ============================================================================

test('studio/cli.mjs runAntiClaudeInstall runs full install.mjs without --base-only', () => {
  const cliSrc = fs.readFileSync(STUDIO_CLI, 'utf8');
  const fnStart = cliSrc.indexOf('async function runAntiClaudeInstall(');
  assert.ok(fnStart !== -1, 'runAntiClaudeInstall must exist in studio/cli.mjs');
  const fnEnd = cliSrc.indexOf('\nfunction ', fnStart);
  assert.ok(fnEnd > fnStart, 'runAntiClaudeInstall end boundary must be detectable');
  const fnBody = cliSrc.slice(fnStart, fnEnd);
  assert.match(fnBody, /const args = \[installScript,\s*'install'/, 'runAntiClaudeInstall invokes install.mjs install');
  assert.equal(fnBody.includes('--base-only'), false, 'runAntiClaudeInstall must not pass --base-only to install.mjs');
});
