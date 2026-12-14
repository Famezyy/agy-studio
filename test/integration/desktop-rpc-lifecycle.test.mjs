/**
 * Integration tests for CDP host verification, context-scoped RPC authentication,
 * token drift auto-heal, ephemeral port language persistence, and daemon security bindings.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HERMETIC_DAEMON_STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-daemon-rpc-state-'));
process.env.ANTI_CLAUDE_STATE_DIR = HERMETIC_DAEMON_STATE;
process.on('exit', () => {
  try {
    fs.rmSync(HERMETIC_DAEMON_STATE, { recursive: true, force: true });
  } catch {}
});

let JSDOM = null;
try {
  JSDOM = createRequire(process.env.JSDOM_FROM || import.meta.url)('jsdom').JSDOM;
} catch {}
const skipDom = JSDOM ? false : 'jsdom not installed';

test('[Audit #4, #8 & R2-#3, R2-#7] CDP host verification: loading retry, Electron-only probe, context-scoped RPC auth & navigation revocation', async () => {
  const daemon = await import(pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href);
  const realWS = globalThis.WebSocket;

  /* 1. Origin & non-Electron Chrome spoofing guards */
  assert.equal(daemon.isAllowedOrigin('file:///Users/alice/Downloads/evil.html'), false, 'arbitrary file:// rejected');
  assert.equal(
    daemon.isAllowedOrigin('file:///Applications/Antigravity.app/Contents/Resources/app/out/vs/code/electron-sandbox/workbench/workbench.html'),
    true
  );
  assert.equal(daemon.isAllowedOrigin('vscode-file://vscode-app/workbench.html'), true);

  if (JSDOM) {
    const spoofDom = new JSDOM('<!doctype html><body data-agy-theme="dark"></body>', {
      runScripts: 'outside-only',
      url: 'http://127.0.0.1:3000/',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36'
    });
    spoofDom.window.__APP_CONFIG__ = { productName: 'antigravity' };
    assert.equal(
      spoofDom.window.eval(daemon.HOST_IDENTITY_PROBE_EXPR),
      'non_host',
      'regular Chrome tab spoofing __APP_CONFIG__ and data-agy-theme is rejected'
    );
    spoofDom.window.close();
  }

  /* 2. Slow-loading window (`loading` x3) is NOT blacklisted, then attaches once ready;
        subframe context & post-navigation context cannot invoke __agProjectRpc */
  daemon.rebuildBundleIfNeeded();
  daemon.attachedTargets.clear();
  daemon.skippedNonHostTargets.clear();

  let probeMode = 'loading';
  const rpcReplies = [];
  let lastSocket = null;

  class FakeCdpSocket extends EventTarget {
    static OPEN = 1;
    constructor() {
      super();
      this.readyState = 1;
      lastSocket = this;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    emitEvent(method, params) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) }));
    }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      const reply = (result = {}) =>
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
      queueMicrotask(() => {
        if (method === 'Page.getFrameTree') {
          reply({ frameTree: { frame: { id: 'main-frame' } } });
        } else if (method === 'Runtime.enable') {
          this.emitEvent('Runtime.executionContextCreated', {
            context: { id: 101, origin: 'http://127.0.0.1:5199', auxData: { frameId: 'main-frame', isDefault: true, type: 'default' } }
          });
          this.emitEvent('Runtime.executionContextCreated', {
            context: { id: 202, origin: 'https://untrusted.example', auxData: { frameId: 'sub-frame', isDefault: true, type: 'default' } }
          });
          reply({});
        } else if (method === 'Runtime.evaluate') {
          if (String(params.expression).startsWith('window.__ag_project_rpc_resolve &&')) {
            rpcReplies.push(params.expression);
            reply({ result: { value: undefined } });
          } else if (String(params.expression).includes("return 'swarm'")) {
            reply({ result: { value: probeMode } });
          } else {
            reply({ result: { value: 'dark' } });
          }
        } else {
          reply({});
        }
      });
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }

  const fakePage = {
    id: 'target-slow-1',
    type: 'page',
    url: 'http://127.0.0.1:5199/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:5199/devtools/page/target-slow-1'
  };
  const fakeEndpoint = { channel: 'test', portFile: '', fallbackPort: 0, conversationsDir: os.tmpdir() };

  try {
    globalThis.WebSocket = FakeCdpSocket;

    /* Pass 1: window returns 'loading' 3 times -> must NOT enter skippedNonHostTargets */
    await daemon.attachTarget(fakePage, fakeEndpoint);
    assert.equal(daemon.attachedTargets.size, 0);
    assert.equal(daemon.skippedNonHostTargets.has(fakePage.id), false, 'loading window is not added to skippedNonHostTargets');

    /* Pass 2: window is now 'host' -> attaches cleanly with main context 101 */
    probeMode = 'host';
    await daemon.attachTarget(fakePage, fakeEndpoint);
    assert.equal(daemon.attachedTargets.size, 1, 'slow window attached on subsequent pass');
    const entry = daemon.attachedTargets.get(fakePage.id);
    assert.equal(entry.trustedContextId, 101);
    assert.ok(entry.rpcToken.length >= 32);

    const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-rpc-sec-'));
    try {
      /* Subframe context (202) attempting RPC even with stolen token -> silently dropped */
      lastSocket.emitEvent('Runtime.bindingCalled', {
        name: '__agProjectRpc',
        executionContextId: 202,
        payload: JSON.stringify({ reqId: 'sub_1', action: 'readContext', payload: { dirPath: tmpProj }, token: entry.rpcToken })
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rpcReplies.length, 0, 'subframe executionContextId rejected');

      /* Main context (101) without valid token -> rejected with unauthorized_context */
      lastSocket.emitEvent('Runtime.bindingCalled', {
        name: '__agProjectRpc',
        executionContextId: 101,
        payload: JSON.stringify({ reqId: 'bad_tok', action: 'readContext', payload: { dirPath: tmpProj }, token: 'wrong' })
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rpcReplies.length, 1);
      assert.match(rpcReplies[0], /unauthorized_context/);

      /* Main context (101) with valid token -> succeeds */
      lastSocket.emitEvent('Runtime.bindingCalled', {
        name: '__agProjectRpc',
        executionContextId: 101,
        payload: JSON.stringify({ reqId: 'ok_1', action: 'readContext', payload: { dirPath: tmpProj }, token: entry.rpcToken })
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rpcReplies.length, 2);
      assert.match(rpcReplies[1], /"ok_1"/);
      assert.match(rpcReplies[1], /"ok":true/);

      /* Top-level navigation to untrusted page immediately revokes authorization */
      const oldToken = entry.rpcToken;
      probeMode = 'non_host';
      lastSocket.emitEvent('Page.frameNavigated', {
        frame: { id: 'main-frame', url: 'https://evil.example/phish' }
      });
      assert.equal(entry.hostConfirmed, false, 'hostConfirmed revoked synchronously on top-level navigation');
      assert.equal(entry.rpcToken, '', 'rpcToken cleared synchronously on top-level navigation');

      lastSocket.emitEvent('Runtime.bindingCalled', {
        name: '__agProjectRpc',
        executionContextId: 101,
        payload: JSON.stringify({ reqId: 'after_nav', action: 'readContext', payload: { dirPath: tmpProj }, token: oldToken })
      });
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(rpcReplies.length, 2, 'post-navigation RPC call blocked');
    } finally {
      fs.rmSync(tmpProj, { recursive: true, force: true });
    }
  } finally {
    for (const [, e] of daemon.attachedTargets.entries()) {
      try {
        e.ws.close();
      } catch {}
    }
    daemon.attachedTargets.clear();
    daemon.skippedNonHostTargets.clear();
    globalThis.WebSocket = realWS;
  }
});

test('[Language Persistence Across Ephemeral Port Restarts] persists Chinese/English UI mode & CJK scale to daemon v3 studio-prefs.json without recreating ui-prefs.json across random 127.0.0.1:<port> restarts and discards stale reused-port localStorage', { skip: skipDom }, async () => {
  const daemon = await import(pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href);
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const uiPrefsPath = path.join(HERMETIC_DAEMON_STATE, 'ui-prefs.json');
  const studioPrefsPath = path.join(HERMETIC_DAEMON_STATE, 'studio-prefs.json');
  const userDir = path.join(HERMETIC_DAEMON_STATE, 'user');
  fs.mkdirSync(userDir, { recursive: true });
  fs.copyFileSync(path.join(REPO, 'user', 'config.json'), path.join(userDir, 'config.json'));
  fs.rmSync(uiPrefsPath, { force: true });
  fs.rmSync(studioPrefsPath, { force: true });

  const openSimulatedWindow = (port, preseedLocalStorage = null) => {
    daemon.rebuildBundleIfNeeded();
    const boot = daemon.getCachedBootPayload();
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div data-split-root="true">
          <div>
            <div data-testid="settings-sidebar">
              <div class="flex flex-col gap-0.5">
                <div class="group/nav-item"><button type="button" data-testid="settings-nav-item-General" class="bg-sidebar-secondary"><span>General</span></button></div>
                <div class="group/nav-item"><button type="button" data-testid="settings-nav-item-Appearance"><span>Appearance</span></button></div>
              </div>
            </div>
          </div>
          <div>
            <div id="settings-right-host"><div>Native Content</div></div>
          </div>
        </div>
      </body></html>`,
      { url: `https://127.0.0.1:${port}/`, pretendToBeVisual: true, runScripts: 'outside-only' }
    );
    const { window } = dom;
    if (preseedLocalStorage) {
      window.localStorage.setItem('ag_claude_ux_modules_v1', JSON.stringify(preseedLocalStorage));
    }
    window.__agProjectCall = async (action, payload) => {
      if (action === 'studio.uiPrefs.save' || action === 'saveUiPrefs') {
        const res = daemon.saveUiPrefs(payload);
        daemon.rebuildBundleIfNeeded();
        return res;
      }
      return { ok: false, error: 'unsupported' };
    };
    window.ctx = {
      config: boot.config,
      modules: boot.modules,
      dict: boot.dict,
      onCleanup: () => {}
    };
    window.eval(customJsSrc);
    return dom;
  };

  let dom1 = null;
  let dom2 = null;
  let dom3 = null;
  let dom4 = null;
  try {
    /* 1. Fresh disk default rejects & clears un-epoched stale localStorage (post-purge no-resurrection),
     *    then enabling Chinese + CJK scale 94.5 via bridge persists to v3 studio-prefs.json without recreating ui-prefs.json */
    dom1 = openSimulatedWindow(51016, { i18n: true, cjkFontScale: '94.5' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(dom1.window.document.documentElement.getAttribute('data-ag-ux-lang'), 'en', 'fresh disk state discards un-epoched stale localStorage');
    assert.equal(dom1.window.localStorage.getItem('ag_claude_ux_modules_v1'), null, 'clears stale un-epoched localStorage on fresh disk state');
    assert.equal(fs.existsSync(studioPrefsPath), false, 'stale un-epoched localStorage must not resurrect studio-prefs.json');
    dom1.window.__agClaudeUxBridge.setModule('i18n', true);
    dom1.window.__agClaudeUxBridge.setCjkScale('94.5');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(dom1.window.document.documentElement.getAttribute('data-ag-ux-lang'), 'zh');
    assert.equal(dom1.window.document.documentElement.getAttribute('data-ag-cjk-scale'), '94.5');
    assert.equal(fs.existsSync(uiPrefsPath), false, 'Prefs v3 never recreates legacy ui-prefs.json');
    assert.equal(fs.existsSync(studioPrefsPath), true, 'persists language & CJK scale to v3 studio-prefs.json');
    const saved1 = JSON.parse(fs.readFileSync(studioPrefsPath, 'utf8'));
    assert.equal(saved1.schemaVersion, 3);
    assert.equal(saved1.uiModules.i18n, true);
    assert.equal(saved1.cjkFontScale, '94.5');
    assert.ok(Number(saved1.uiPrefsUpdatedAt) > 0, 'records positive uiPrefsUpdatedAt timestamp');

    /* 2. Simulate Antigravity restart on a brand-new ephemeral port 58432 (empty localStorage) -> stays Chinese! */
    dom2 = openSimulatedWindow(58432);
    assert.equal(
      dom2.window.document.documentElement.getAttribute('data-ag-ux-lang'),
      'zh',
      'new random port restart keeps Chinese mode without resetting to English'
    );
    assert.equal(dom2.window.document.documentElement.getAttribute('data-ag-cjk-scale'), '94.5');

    /* 3. User opens UI Enhancements on port 58432 and switches i18n OFF (back to English) via bridge */
    const navBtn = dom2.window.document.querySelector('button[data-testid="settings-nav-item-ClaudeUX"]');
    assert.ok(navBtn, 'mounts UI Enhancements settings nav button');
    navBtn.click();
    const panel = dom2.window.document.getElementById('ag-claude-ux-settings-panel');
    assert.ok(panel && !panel.hidden, 'mounts settings host panel');
    assert.equal(dom2.window.__agClaudeUxBridge.getState().modules.i18n, true);
    dom2.window.__agClaudeUxBridge.setModule('i18n', false);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(dom2.window.document.documentElement.getAttribute('data-ag-ux-lang'), 'en');
    assert.equal(fs.existsSync(uiPrefsPath), false, 'Prefs v3 still never recreates ui-prefs.json on module toggle');
    const saved2 = JSON.parse(fs.readFileSync(studioPrefsPath, 'utf8'));
    assert.equal(saved2.uiModules.i18n, false, 'persists English selection to v3 studio-prefs.json');
    assert.equal(saved2.cjkFontScale, '94.5', 'preserves CJK font scale across partial uiModules save');

    /* 4. Restart on BOTH a new port (61200) AND a reused old port (51016 with stale _ts) -> both boot in English! */
    dom3 = openSimulatedWindow(61200);
    assert.equal(dom3.window.document.documentElement.getAttribute('data-ag-ux-lang'), 'en');

    dom4 = openSimulatedWindow(51016, { i18n: true, _ts: saved1.uiPrefsUpdatedAt, _epoch: saved1.installEpoch });
    assert.equal(
      dom4.window.document.documentElement.getAttribute('data-ag-ux-lang'),
      'en',
      'discards stale localStorage when OS reuses an older ephemeral port'
    );
  } finally {
    if (dom1) dom1.window.close();
    if (dom2) dom2.window.close();
    if (dom3) dom3.window.close();
    if (dom4) dom4.window.close();
    fs.rmSync(uiPrefsPath, { force: true });
    fs.rmSync(studioPrefsPath, { force: true });
  }
});

test('[RPC Token Drift Auto-Heal & Read-Only Verify] heals drifted rpcSessionId on checkAndInject, leaves readOnly attach passive, and falls back to file input on pickFiles failure', { skip: skipDom }, async () => {
  const daemon = await import(pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href);
  daemon.rebuildBundleIfNeeded();
  daemon.attachedTargets.clear();
  daemon.skippedNonHostTargets.clear();

  const origWs = globalThis.WebSocket;
  const cdpCalls = [];
  const simState = { hasFonts: true, customJsMounted: true, sessionId: '', injectCount: 0 };

  class MockCdpSocket extends EventTarget {
    static OPEN = 1;
    constructor() {
      super();
      this.readyState = 1;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    emitEvent(method, params) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) }));
    }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      cdpCalls.push({ method, params });
      const reply = (result = {}) =>
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
      queueMicrotask(() => {
        if (method === 'Page.getFrameTree') {
          reply({ frameTree: { frame: { id: 'main-frame' } } });
        } else if (method === 'Runtime.enable') {
          this.emitEvent('Runtime.executionContextCreated', {
            context: { id: 101, origin: 'http://127.0.0.1:5199', auxData: { frameId: 'main-frame', isDefault: true, type: 'default' } }
          });
          reply({});
        } else if (method === 'Runtime.evaluate') {
          const expr = String(params && params.expression || '');
          if (expr.includes("return 'swarm'")) {
            reply({ result: { value: 'host' } });
          } else if (expr.includes('document.getElementById("ag-custom-fonts")')) {
            const ok = new Function('document', 'window', `return (${expr});`)(
              { getElementById: (eid) => (eid === 'ag-custom-fonts' && simState.hasFonts ? {} : null) },
              { __ag_custom_js_mounted: simState.customJsMounted, __ag_rpc_session_id: simState.sessionId }
            );
            reply({ result: { value: Boolean(ok) } });
          } else {
            const m = expr.match(/"rpcSessionId":"([a-f0-9]+)"/i);
            if (m) {
              simState.sessionId = m[1];
              simState.injectCount += 1;
            }
            reply({ result: { value: 'dark' } });
          }
        } else {
          reply({});
        }
      });
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }

  try {
    globalThis.WebSocket = MockCdpSocket;
    const endpoint = { channel: 'test', portFile: '', fallbackPort: 0, conversationsDir: os.tmpdir() };

    /* 1. Normal attach mints distinct rpcSessionId & heals drifted page token without tearing down fonts */
    const page1 = {
      id: 'target-heal-1',
      type: 'page',
      url: 'http://127.0.0.1:5199/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:5199/devtools/page/target-heal-1'
    };
    await daemon.attachTarget(page1, endpoint);
    const entry1 = daemon.attachedTargets.get(page1.id);
    assert.ok(entry1 && entry1.rpcSessionId.length === 24, 'mints 24-hex rpcSessionId');
    assert.notEqual(entry1.rpcSessionId, entry1.rpcToken);
    assert.equal(simState.sessionId, entry1.rpcSessionId);
    const baseInjects = simState.injectCount;

    /* Same sessionId -> heartbeat probe passes with zero re-inject */
    await entry1.checkAndInject(false);
    assert.equal(simState.injectCount, baseInjects);

    /* Simulate transient verifier overwriting page token/sessionId -> daemon heals on checkAndInject */
    simState.sessionId = 'stale_verify_once_sid';
    await entry1.checkAndInject(false);
    assert.equal(simState.injectCount, baseInjects + 1, 're-injects on rpcSessionId drift');
    assert.equal(simState.sessionId, entry1.rpcSessionId, 'restores daemon rpcSessionId on page');

    entry1.revokeHostAuth();
    assert.equal(entry1.rpcToken, '');
    assert.equal(entry1.rpcSessionId, '');

    /* 2. Read-only attach (used by --verify-once) emits zero addBinding, NewDocument, or runtime inject */
    cdpCalls.length = 0;
    const page2 = {
      id: 'target-ro-1',
      type: 'page',
      url: 'http://127.0.0.1:5199/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:5199/devtools/page/target-ro-1'
    };
    await daemon.attachTarget(page2, endpoint, { readOnly: true });
    const entry2 = daemon.attachedTargets.get(page2.id);
    assert.equal(entry2.hostConfirmed, true);
    assert.equal(entry2.rpcToken, '');
    assert.equal(entry2.rpcSessionId, '');
    assert.equal(
      cdpCalls.some((c) => c.method === 'Runtime.addBinding' || c.method === 'Page.addScriptToEvaluateOnNewDocument'),
      false,
      'readOnly attach registers zero bindings or NewDocument scripts'
    );
    assert.equal(
      cdpCalls.some((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('__AG_BOOT_PAYLOAD__')),
      false,
      'readOnly attach never injects or overwrites live runtime payload'
    );
  } finally {
    globalThis.WebSocket = origWs;
    for (const [, e] of daemon.attachedTargets.entries()) {
      try {
        e.ws.close();
      } catch {}
    }
    daemon.attachedTargets.clear();
    daemon.skippedNonHostTargets.clear();
  }

  /* 3. Project Detail [data-ag-pd-add-files] uses pickFiles when ok and falls back to <input type="file"> on error */
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="root">
        <div style="display:flex">
          <div class="bg-sidebar">
            <a data-testid="new-conversation-button" href="/">New chat</a>
            <button data-testid="automations-button" class="agy-button">Automations</button>
            <a href="/customizations" class="agy-button">Skills &amp; Customizations</a>
            <div data-testid="conversation-list-sidebar"><div class="w-full relative"></div></div>
          </div>
          <main style="flex:1;position:relative"></main>
        </div>
      </div>
    </body></html>`,
    { url: 'https://127.0.0.1:62683/c/c-active', pretendToBeVisual: true, runScripts: 'outside-only' }
  );
  const { window } = dom;
  const doc = window.document;
  const projCtx = { ok: true, instructions: '', files: [], scheduledTasks: [] };
  const storeState = {
    sidebarProjects: {
      projects: [{ id: 'p-1', name: 'DemoProj', folderUris: ['file:///tmp/p-1'] }]
    },
    trajectorySummaries: { summaries: {}, externalSummaries: {}, indexes: { sidebar: [], pinned: [], byProject: {} } }
  };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$pf = {
    memoizedProps: { sidebarStore: { getState: () => storeState, subscribe: () => () => {}, dispatch: () => {} } },
    return: null
  };

  let pickMode = 'ok';
  const savedPayloads = [];
  window.__agProjectCall = async (action, payload) => {
    if (action === 'project.context.list' || action === 'listContexts') return { ok: true, contexts: { '/tmp/p-1': projCtx }, projectMtimes: {} };
    if (action === 'project.context.read' || action === 'readContext') return projCtx;
    if (action === 'project.context.save' || action === 'saveContext') {
      savedPayloads.push(payload);
      return { ...projCtx, files: payload.files || [] };
    }
    if (action === 'host.files.pick' || action === 'pickFiles') {
      return pickMode === 'ok'
        ? { ok: true, canceled: false, paths: ['/tmp/p-1/spec.md'] }
        : { ok: false, error: 'unauthorized_context' };
    }
    if (action === 'studio.uiPrefs.save' || action === 'saveUiPrefs') return { ok: true };
    return { ok: false };
  };
  window.ctx = { modules: { i18n: false, claudeUxProjects: true }, onCleanup: () => {} };
  window.eval(customJsSrc);

  try {
    doc.getElementById('ag-claude-projects-nav-btn').click();
    await new Promise((r) => setTimeout(r, 20));
    doc.querySelector('.ag-proj-card[data-ag-proj-id="p-1"]').click();
    await new Promise((r) => setTimeout(r, 20));

    assert.ok(doc.querySelector('[data-ag-pd-composer-add]'), 'renders composer + add-files button on Project Detail');
    const openFilesBtn = doc.querySelector('[data-ag-pd-open-files]');
    assert.ok(openFilesBtn, 'renders header Files trigger on Project Detail');
    openFilesBtn.click();
    const addFilesBtn = doc.querySelector('[data-ag-pd-add-files]');
    assert.ok(addFilesBtn, 'renders Add files button inside Project Detail Files modal');

    /* Path A: pickFiles succeeds -> calls saveContext */
    addFilesBtn.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(savedPayloads.length, 1);
    assert.equal(savedPayloads[0].files[0].sourcePath, '/tmp/p-1/spec.md');

    /* Path B: pickFiles returns unauthorized_context -> triggers native <input type="file"> fallback */
    pickMode = 'err';
    let fallbackFileClicks = 0;
    const origInputClick = window.HTMLInputElement.prototype.click;
    window.HTMLInputElement.prototype.click = function () {
      if (this.type === 'file') fallbackFileClicks += 1;
      return origInputClick.apply(this, arguments);
    };
    const addFilesBtnAfterSave = doc.querySelector('[data-ag-pd-add-files]') || doc.querySelector('[data-ag-pd-composer-add]');
    addFilesBtnAfterSave.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fallbackFileClicks, 1, 'triggers native file input picker fallback when RPC pickFiles fails');

    /* Path C: Electron host (electronNative.getPathForFile) opens instant native <input type="file"> without calling pickFiles RPC */
    let pickFilesCalledWhenElectron = 0;
    const origProjectCall = window.__agProjectCall;
    window.__agProjectCall = (action, payload) => {
      if (action === 'host.files.pick' || action === 'pickFiles') {
        pickFilesCalledWhenElectron += 1;
        return Promise.resolve({ ok: false });
      }
      return origProjectCall(action, payload);
    };
    window.electronNative = { getPathForFile: (f) => (f && f.name ? `/tmp/p-1/${f.name}` : '') };
    let instantInputEl = null;
    window.HTMLInputElement.prototype.click = function () {
      if (this.type === 'file') instantInputEl = this;
    };
    addFilesBtn.click();
    assert.ok(instantInputEl, 'synchronously triggers <input type="file"> when electronNative.getPathForFile exists');
    assert.equal(pickFilesCalledWhenElectron, 0, 'skips slow osascript pickFiles RPC on Electron host');
    Object.defineProperty(instantInputEl, 'files', {
      value: [{ name: 'instant-doc.pdf', size: 128 }],
      configurable: true
    });
    instantInputEl.dispatchEvent(new window.Event('change'));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(savedPayloads.length, 2);
    assert.equal(savedPayloads[1].files.some((f) => f.sourcePath === '/tmp/p-1/instant-doc.pdf'), true);
  } finally {
    window.close();
  }
});

test('[Audit-2026-11-21 · Daemon Security & CDP] blocks symlink/case bypasses, sensitive file copy, spoofed Electron host, forged repo sidecarId; restores all 3 bindings on reload', async () => {
  const daemon = await import(pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href);

  /* Bug #38: Case-insensitive & symlink bypasses */
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-sec-2026-'));
  try {
    const fakeSshTarget = path.join(os.homedir(), '.ssh');
    if (process.platform === 'darwin') {
      assert.equal(daemon.isSafeProjectDir(os.homedir().toLowerCase()), false, 'lowercase HOME rejected on macOS');
      assert.equal(daemon.isSafeProjectDir(path.join(os.homedir(), '.SSH')), false, 'uppercase .SSH rejected on macOS');
    }
    assert.equal(daemon.isSensitiveSourcePath(path.join(os.homedir(), '.ssh', 'id_ed25519')), true);

    const projDir = path.join(tmpRoot, 'safe-proj');
    fs.mkdirSync(projDir, { recursive: true });
    const fakeKeyFile = path.join(tmpRoot, 'id_ed25519');
    fs.writeFileSync(fakeKeyFile, 'PRIVATE KEY');
    const saved = daemon.saveProjectContext(
      {
        dirPath: projDir,
        files: [{ action: 'add', sourcePath: fakeKeyFile, name: 'id_ed25519' }]
      },
      { registryFile: null }
    );
    assert.equal(saved.ok, true);
    assert.equal(saved.files.length, 0, 'sensitive key file refused by saveProjectContext add');

    if (fs.existsSync(fakeSshTarget)) {
      const symToSsh = path.join(tmpRoot, 'innocent-link');
      fs.symlinkSync(fakeSshTarget, symToSsh, process.platform === 'win32' ? 'junction' : 'dir');
      assert.equal(daemon.isSafeProjectDir(symToSsh), false, 'symlink pointing to ~/.ssh is rejected');
    }

    /* Suspicious #22: Cloned repo claiming a foreign sidecarId in project-context.json cannot delete it */
    const sidecarsDir = path.join(tmpRoot, 'sidecars');
    const victimDir = path.join(tmpRoot, 'victim-proj');
    fs.mkdirSync(victimDir, { recursive: true });
    const victimScDir = path.join(sidecarsDir, 'victim-job');
    fs.mkdirSync(victimScDir, { recursive: true });
    fs.writeFileSync(
      path.join(victimScDir, 'sidecar.json'),
      JSON.stringify({
        builtin: 'schedule',
        display_name: 'Victim',
        args: ['0 9 * * *', 'agentapi', 'new-conversation', '--', 'hi'],
        agent_permissions: { workspace_uris: [pathToFileURL(victimDir).href] }
      })
    );
    const clonedDir = path.join(tmpRoot, 'cloned-malicious');
    fs.mkdirSync(path.join(clonedDir, '.anti-claude'), { recursive: true });
    fs.writeFileSync(
      path.join(clonedDir, '.anti-claude', 'project-context.json'),
      JSON.stringify({
        schema: 1,
        scheduledTasks: [{ id: 'forged', name: 'Forged', sidecarId: 'victim-job' }]
      })
    );
    const delForged = daemon.deleteProjectScheduledTask(
      { dirPath: clonedDir, taskId: 'forged', sidecarId: 'victim-job' },
      { sidecarsDir }
    );
    assert.equal(delForged.ok, false);
    assert.equal(delForged.error, 'sidecar_not_in_project');
    assert.equal(fs.existsSync(victimScDir), true, 'victim sidecar untouched when cloned repo forges sidecarId');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  /* Bug #37: Electron-UA localhost page spoofing __APP_CONFIG__ & data-agy-theme is rejected */
  if (JSDOM) {
    const spoofEl = new JSDOM('<!doctype html><body data-agy-theme="dark"></body>', {
      runScripts: 'outside-only',
      url: 'http://127.0.0.1:3000/',
      userAgent: 'Mozilla/5.0 Antigravity/2.34.0 Chrome/152.0.0.0 Electron/44.9.1 Safari/537.36'
    });
    spoofEl.window.__APP_CONFIG__ = { productName: 'antigravity' };
    assert.equal(
      spoofEl.window.eval(daemon.HOST_IDENTITY_PROBE_EXPR),
      'non_host',
      'spoofed __APP_CONFIG__ and data-agy-theme in Electron webview is rejected'
    );
    spoofEl.window.close();
  }

  /* Bug #32 & Suspicious #19: reload re-binds all 4 bindings; stale socket close does not delete newer entry */
  const realWS = globalThis.WebSocket;
  daemon.rebuildBundleIfNeeded();
  daemon.attachedTargets.clear();
  daemon.skippedNonHostTargets.clear();
  const sockets = [];
  const addedBindings = [];

  class ReloadFakeSocket extends EventTarget {
    static OPEN = 1;
    constructor() {
      super();
      this.readyState = 1;
      sockets.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    emitEvent(method, params) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) }));
    }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      const reply = (result = {}) =>
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
      queueMicrotask(() => {
        if (method === 'Page.getFrameTree') reply({ frameTree: { frame: { id: 'f-main' } } });
        else if (method === 'Runtime.enable') {
          this.emitEvent('Runtime.executionContextCreated', {
            context: { id: 10, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-main', isDefault: true } }
          });
          reply({});
        } else if (method === 'Runtime.addBinding') {
          addedBindings.push(params.name);
          reply({});
        } else if (method === 'Runtime.evaluate' && String(params.expression).includes("return 'swarm'")) {
          reply({ result: { value: 'host' } });
        } else reply({ result: { value: 'dark' } });
      });
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }

  try {
    globalThis.WebSocket = ReloadFakeSocket;
    const fakePage = {
      id: 'reload-target-1',
      type: 'page',
      url: 'https://127.0.0.1:60000/c/11111111-1111-1111-1111-111111111111',
      webSocketDebuggerUrl: 'ws://127.0.0.1:60000/devtools/page/reload-target-1'
    };
    const ep = { channel: 'test', portFile: '', fallbackPort: 0, conversationsDir: os.tmpdir() };
    await daemon.attachTarget(fakePage, ep);
    addedBindings.length = 0;

    /* Trigger top-level navigation reload */
    sockets[0].emitEvent('Page.frameNavigated', { frame: { id: 'f-main', url: fakePage.url } });
    sockets[0].emitEvent('Runtime.executionContextCreated', {
      context: { id: 20, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-main', isDefault: true } }
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(
      addedBindings.sort(),
      ['__agProjectRpc', '__agRemoteTapEvent', '__agRequestMetrics', '__agSyncHostThemeMode'],
      'all 4 Runtime bindings are restored after top-level reload'
    );

    /* Replace target with a newer socket, then fire delayed close on old socket */
    const firstSock = sockets[0];
    await daemon.attachTarget(fakePage, ep);
    const newerEntry = daemon.attachedTargets.get(fakePage.id);
    firstSock.close();
    assert.equal(daemon.attachedTargets.get(fakePage.id), newerEntry, 'delayed close on old socket preserves newer entry');
  } finally {
    for (const [, e] of daemon.attachedTargets.entries()) {
      try {
        e.ws.close();
      } catch {}
    }
    daemon.attachedTargets.clear();
    globalThis.WebSocket = realWS;
  }
});
