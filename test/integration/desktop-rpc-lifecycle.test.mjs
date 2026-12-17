import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import assert, { deepEqual, equal, match, notEqual } from 'node:assert/strict';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { shortenEffortBadge, shortenModelName } from '../../desktop/modules/capsule-picker.mjs';
import { createFooterUnifiedRuntime } from '../../desktop/modules/footer-unified.mjs';
import { clampOverlayScrollbar, createScrollbarClampRuntime } from '../../desktop/modules/scrollbar-clamp.mjs';
import { createSubagentFooterRuntime } from '../../desktop/modules/subagent-footer.mjs';
import { OWN_ATTR, setAttr, setLeafText } from '../../desktop/core/dom.mjs';
import { createDomFlagsFeature } from '../../desktop/core/dom-flags.mjs';
import { createMagaKernel } from '../../desktop/core/kernel.mjs';
import { parseSpeedFromPayload, renderSpeedSlots } from '../../desktop/core/metrics-bus.mjs';
import { getActiveCascadeId } from '../../desktop/core/composer-dom.mjs';
import { motionThemes } from '../../vendor/agy-capsule/motion_themes.mjs';
import { makeTempDir as fixtureDir } from '../helpers/tmp.mjs';

const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });
function expectFields(actual, expected) { for (const [key, value] of Object.entries(expected)) deepEqual(actual[key], value, key); }
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HERMETIC_DAEMON_STATE = fixtureDir('ac-daemon-rpc-state-');
process.env.ANTI_CLAUDE_STATE_DIR = HERMETIC_DAEMON_STATE;
const { prepareRuntimeTemplate } = await import('../../core/daemon/prefs-bundle.mjs');
process.on('exit', () => { try { fs.rmSync(HERMETIC_DAEMON_STATE, { recursive: true, force: true }); } catch {} });
function desktopScript(runtime, payload) {
  const desktop = readFileSync(join(REPO, 'user', 'custom.js'), 'utf8');
  return prepareRuntimeTemplate(runtime, desktop).replace('__AG_BOOT_PAYLOAD__', () => JSON.stringify(payload));
}

test('CDP host verification: loading retry, Electron-only probe, context-scoped RPC auth & navigation revocation', async () => {
  const daemon = await import('../../core/daemon.mjs');
  const realWS = globalThis.WebSocket;
  for (const [input, expected] of [['file:///Users/alice/Downloads/evil.html', false], [
    'file:///Applications/Antigravity.app/Contents/Resources/app/out/vs/code/electron-sandbox/workbench/workbench.html', true], [
    'vscode-file://vscode-app/workbench.html', true]]) equal(daemon.isAllowedOrigin(input), expected);
  if (JSDOM) {
    const spoofDom = new JSDOM('<!doctype html><body data-agy-theme="dark"></body>', { runScripts: 'outside-only', url: 'http://127.0.0.1:3000/',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36' });
    spoofDom.window.__APP_CONFIG__ = { productName: 'antigravity' }; equal(spoofDom.window.eval(daemon.HOST_IDENTITY_PROBE_EXPR), 'non_host');
    spoofDom.window.close();
  }
  daemon.rebuildBundleIfNeeded(); daemon.attachedTargets.clear(); daemon.skippedNonHostTargets.clear();
  let probeMode = 'loading';
  const rpcReplies = [];
  let lastSocket = null;
  class FakeCdpSocket extends EventTarget {
    static OPEN = 1;
    constructor() {
      super(); this.readyState = 1; lastSocket = this; queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    emitEvent(method, params) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) })); }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      const reply = (result = {}) => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
      queueMicrotask(() => {
        if (method === 'Page.getFrameTree') { reply({ frameTree: { frame: { id: 'main-frame' } } }); } else if (method === 'Runtime.enable') {
          this.emitEvent('Runtime.executionContextCreated', { context: { id: 101, origin: 'http://127.0.0.1:5199', auxData: { frameId: 'main-frame',
            isDefault: true, type: 'default' } } });
          this.emitEvent('Runtime.executionContextCreated', { context: { id: 202, origin: 'https://untrusted.example', auxData: { frameId: 'sub-frame',
            isDefault: true, type: 'default' } } });
          reply({});
        } else if (method === 'Runtime.evaluate') {
          if (String(params.expression).startsWith('window.__ag_project_rpc_resolve &&')) { rpcReplies.push(params.expression);
          reply({ result: { value: undefined } }); } else if (String(params.expression).includes("return 'swarm'")) { reply({ result: { value: probeMode } });
          } else { reply({ result: { value: 'dark' } }); }
        } else { reply({}); }
      });
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  const fakePage = { id: 'target-slow-1', type: 'page', url: 'http://127.0.0.1:5199/', webSocketDebuggerUrl: 'ws://127.0.0.1:5199/devtools/page/target-slow-1' };
  const fakeEndpoint = { channel: 'test', portFile: '', fallbackPort: 0, conversationsDir: os.tmpdir() };
  try {
    globalThis.WebSocket = FakeCdpSocket; await daemon.attachTarget(fakePage, fakeEndpoint); equal(daemon.attachedTargets.size, 0);
    equal(daemon.skippedNonHostTargets.has(fakePage.id), false); probeMode = 'host'; await daemon.attachTarget(fakePage, fakeEndpoint);
    equal(daemon.attachedTargets.size, 1);
    const entry = daemon.attachedTargets.get(fakePage.id); equal(entry.trustedContextId, 101); assert.ok(entry.rpcToken.length >= 32);
    const tmpProj = fixtureDir('ac-rpc-sec-');
    try {
      lastSocket.emitEvent('Runtime.bindingCalled', { name: '__agProjectRpc', executionContextId: 202, payload: JSON.stringify({ reqId: 'sub_1',
        action: 'project.context.read', payload: { dirPath: tmpProj }, token: entry.rpcToken }) });
      await new Promise((r) => setTimeout(r, 30)); equal(rpcReplies.length, 0);
      lastSocket.emitEvent('Runtime.bindingCalled', { name: '__agProjectRpc', executionContextId: 101, payload: JSON.stringify({ reqId: 'bad_tok',
        action: 'project.context.read', payload: { dirPath: tmpProj }, token: 'wrong' }) });
      await new Promise((r) => setTimeout(r, 30)); equal(rpcReplies.length, 1); match(rpcReplies[0], /unauthorized_context/);
      lastSocket.emitEvent('Runtime.bindingCalled', { name: '__agProjectRpc', executionContextId: 101, payload: JSON.stringify({ reqId: 'ok_1',
        action: 'project.context.read', payload: { dirPath: tmpProj }, token: entry.rpcToken }) });
      await new Promise((r) => setTimeout(r, 30)); equal(rpcReplies.length, 2); match(rpcReplies[1], /"ok_1"/); match(rpcReplies[1], /"ok":true/);
      const oldToken = entry.rpcToken; probeMode = 'non_host';
      lastSocket.emitEvent('Page.frameNavigated', { frame: { id: 'main-frame', url: 'https://evil.example/phish' } });
      expectFields(entry, { hostConfirmed: false, rpcToken: '' });
      lastSocket.emitEvent('Runtime.bindingCalled', { name: '__agProjectRpc', executionContextId: 101, payload: JSON.stringify({ reqId: 'after_nav',
        action: 'project.context.read', payload: { dirPath: tmpProj }, token: oldToken }) });
      await new Promise((r) => setTimeout(r, 90)); equal(rpcReplies.length, 2);
    } finally { fs.rmSync(tmpProj, { recursive: true, force: true }); }
  } finally {
    for (const [, e] of daemon.attachedTargets.entries()) { try { e.ws.close(); } catch {} }
    daemon.attachedTargets.clear(); daemon.skippedNonHostTargets.clear(); globalThis.WebSocket = realWS;
  }
});

test('[Language Persistence Across Ephemeral Port Restarts] persists Chinese/English UI mode & CJK scale to daemon v3 studio-prefs.json without recreating ui-prefs.json across random 127.0.0.1:<port> restarts and discards stale reused-port localStorage',
  async () => {
  const daemon = await import('../../core/daemon.mjs');
  const customJsSrc = fs.readFileSync(join(REPO, 'user', 'custom.js'), 'utf8');
  const uiPrefsPath = join(HERMETIC_DAEMON_STATE, 'ui-prefs.json');
  const studioPrefsPath = join(HERMETIC_DAEMON_STATE, 'studio-prefs.json'), userDir = join(HERMETIC_DAEMON_STATE, 'user');
  ensureDir(userDir); fs.rmSync(uiPrefsPath, { force: true }); fs.rmSync(studioPrefsPath, { force: true });
  const openSimulatedWindow = (port, preseedLocalStorage = null) => {
    daemon.rebuildBundleIfNeeded();
    const boot = daemon.getCachedBootPayload();
    const dom = new JSDOM(`<!doctype html><html><body>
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
      </body></html>`, {
      url: `https://127.0.0.1:${port}/`, pretendToBeVisual: true, runScripts: 'outside-only' });
    const { window } = dom;
    if (preseedLocalStorage) { window.localStorage.setItem('ag_claude_ux_modules_v1', JSON.stringify(preseedLocalStorage)); }
    window.__agProjectCall = async (action, payload) => {
      if (action === 'studio.uiPrefs.save') { const res = daemon.saveUiPrefs(payload); daemon.rebuildBundleIfNeeded(); return res; }
      return { ok: false, error: 'unsupported' };
    };
    window.ctx = { config: boot.config, modules: boot.modules, dict: boot.dict, onCleanup: () => {} };
    window.eval(customJsSrc);
    return dom;
  };
  let dom1 = null;
  let dom2 = null;
  let dom3 = null;
  let dom4 = null;
  try {
    dom1 = openSimulatedWindow(51016, { i18n: true, cjkFontScale: '94.5' }); await new Promise((r) => setTimeout(r, 30));
    equal(dom1.window.document.documentElement.getAttribute('data-ag-ux-lang'), 'en'); equal(fs.existsSync(studioPrefsPath), false);
    dom1.window.__agyStudio.setModule('i18n', true); dom1.window.__agyStudio.setCjkScale('94.5'); await new Promise((r) => setTimeout(r, 30));
    equal(dom1.window.document.documentElement.getAttribute('data-ag-ux-lang'), 'zh');
    equal(dom1.window.document.documentElement.getAttribute('data-ag-cjk-scale'), '94.5'); equal(fs.existsSync(uiPrefsPath), false);
    equal(fs.existsSync(studioPrefsPath), true);
    const saved1 = JSON.parse(fs.readFileSync(studioPrefsPath, 'utf8')); equal(saved1.schemaVersion, 3); equal(saved1.uiModules.i18n, true);
    equal(saved1.cjkFontScale, '94.5'); assert.ok(Number(saved1.uiPrefsUpdatedAt) > 0); dom2 = openSimulatedWindow(58432);
    equal(dom2.window.document.documentElement.getAttribute('data-ag-ux-lang'), 'zh');
    equal(dom2.window.document.documentElement.getAttribute('data-ag-cjk-scale'), '94.5');
    const navBtn = dom2.window.document.querySelector('button[data-testid="settings-nav-item-ClaudeUX"]'); assert.ok(navBtn); navBtn.click();
    const panel = dom2.window.document.getElementById('ag-claude-ux-settings-panel'); assert.ok(panel && !panel.hidden);
    equal(dom2.window.__agyStudio.getState().modules.i18n, true); dom2.window.__agyStudio.setModule('i18n', false); await new Promise((r) => setTimeout(r, 30));
    equal(dom2.window.document.documentElement.getAttribute('data-ag-ux-lang'), 'en'); equal(fs.existsSync(uiPrefsPath), false);
    const saved2 = JSON.parse(fs.readFileSync(studioPrefsPath, 'utf8')); equal(saved2.uiModules.i18n, false); equal(saved2.cjkFontScale, '94.5');
    dom3 = openSimulatedWindow(61200); equal(dom3.window.document.documentElement.getAttribute('data-ag-ux-lang'), 'en');
    dom4 = openSimulatedWindow(51016, { i18n: true, _ts: saved2.uiPrefsUpdatedAt + 10000, _epoch: saved1.installEpoch });
    equal(dom4.window.document.documentElement.getAttribute('data-ag-ux-lang'), 'en');
  } finally {
    if (dom1) dom1.window.close();
    if (dom2) dom2.window.close();
    if (dom3) dom3.window.close();
    if (dom4) dom4.window.close();
    fs.rmSync(uiPrefsPath, { force: true }); fs.rmSync(studioPrefsPath, { force: true });
  }
});

test('[RPC Token Drift Auto-Heal & Read-Only Verify] heals drifted rpcSessionId on checkAndInject, leaves readOnly attach passive, and falls back to file input on pickFiles failure',
  async () => {
  const daemon = await import('../../core/daemon.mjs'); daemon.rebuildBundleIfNeeded(); daemon.attachedTargets.clear(); daemon.skippedNonHostTargets.clear();
  const origWs = globalThis.WebSocket, cdpCalls = [];
  const simState = { hasFonts: true, customJsMounted: true, sessionId: '', injectCount: 0 };
  class MockCdpSocket extends EventTarget {
    static OPEN = 1;
    constructor() { super(); this.readyState = 1; queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    emitEvent(method, params) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) })); }
    send(raw) {
      const { id, method, params } = JSON.parse(raw); cdpCalls.push({ method, params });
      const reply = (result = {}) => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
      queueMicrotask(() => {
        if (method === 'Page.getFrameTree') { reply({ frameTree: { frame: { id: 'main-frame' } } }); } else if (method === 'Runtime.enable') {
          this.emitEvent('Runtime.executionContextCreated', { context: { id: 101, origin: 'http://127.0.0.1:5199', auxData: { frameId: 'main-frame',
            isDefault: true, type: 'default' } } });
          reply({});
        } else if (method === 'Runtime.evaluate') {
          const expr = String(params && params.expression || '');
          if (expr.includes("return 'swarm'")) { reply({ result: { value: 'host' } }); } else if (expr.includes('document.getElementById("ag-custom-fonts")')) {
            const ok = runInNewContext(expr, { document: { body: {}, getElementById: (eid) => (eid === 'ag-custom-fonts' && simState.hasFonts ? {} : null) },
              window: { __agyStudio: { isUsingKernel: () => true }, __ag_custom_js_mounted: simState.customJsMounted, __ag_rpc_session_id: simState.sessionId } });
            reply({ result: { value: Boolean(ok) } });
          } else {
            const m = expr.match(/"rpcSessionId":"([a-f0-9]+)"/i);
            if (m) { simState.sessionId = m[1]; simState.injectCount += 1; }
            reply({ result: { value: 'dark' } });
          }
        } else { reply({}); }
      });
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  try {
    globalThis.WebSocket = MockCdpSocket;
    const endpoint = { channel: 'test', portFile: '', fallbackPort: 0, conversationsDir: os.tmpdir() };
    const page1 = { id: 'target-heal-1', type: 'page', url: 'http://127.0.0.1:5199/', webSocketDebuggerUrl: 'ws://127.0.0.1:5199/devtools/page/target-heal-1' };
    await daemon.attachTarget(page1, endpoint);
    const entry1 = daemon.attachedTargets.get(page1.id); assert.ok(entry1 && entry1.rpcSessionId.length === 24); notEqual(entry1.rpcSessionId, entry1.rpcToken);
    equal(simState.sessionId, entry1.rpcSessionId);
    const baseInjects = simState.injectCount; await entry1.checkAndInject(false); equal(simState.injectCount, baseInjects);
    simState.sessionId = 'stale_verify_once_sid'; await entry1.checkAndInject(false); equal(simState.injectCount, baseInjects + 1);
    equal(simState.sessionId, entry1.rpcSessionId); entry1.revokeHostAuth(); expectFields(entry1, { rpcToken: '', rpcSessionId: '' }); cdpCalls.length = 0;
    const page2 = { id: 'target-ro-1', type: 'page', url: 'http://127.0.0.1:5199/', webSocketDebuggerUrl: 'ws://127.0.0.1:5199/devtools/page/target-ro-1' };
    await daemon.attachTarget(page2, endpoint, { readOnly: true });
    const entry2 = daemon.attachedTargets.get(page2.id); expectFields(entry2, { hostConfirmed: true, rpcToken: '', rpcSessionId: '' });
    equal(cdpCalls.some((c) => c.method === 'Runtime.addBinding' || c.method === 'Page.addScriptToEvaluateOnNewDocument'), false);
    equal(cdpCalls.some((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('function runBoot(')), false);
  } finally {
    globalThis.WebSocket = origWs;
    for (const [, e] of daemon.attachedTargets.entries()) { try { e.ws.close(); } catch {} }
    daemon.attachedTargets.clear(); daemon.skippedNonHostTargets.clear();
  }
  const customJsSrc = fs.readFileSync(join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(`<!doctype html><html><body>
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
    </body></html>`, {
    url: 'https://127.0.0.1:62683/c/c-active', pretendToBeVisual: true, runScripts: 'outside-only' });
  const { window } = dom;
  const doc = window.document, projCtx = { ok: true, instructions: '', files: [], scheduledTasks: [] };
  const storeState = { sidebarProjects: { projects: [{ id: 'p-1', name: 'DemoProj', folderUris: ['file:///tmp/p-1'] }] }, trajectorySummaries: { summaries: {},
    externalSummaries: {}, indexes: { sidebar: [], pinned: [], byProject: {} } } };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$pf = { memoizedProps: { sidebarStore: { getState: () => storeState,
    subscribe: () => () => {}, dispatch: () => {} } }, return: null };
  let pickMode = 'ok';
  const savedPayloads = [];
  window.__agProjectCall = async (action, payload) => {
    if (action === 'project.context.list') return { ok: true, contexts: { '/tmp/p-1': projCtx }, projectMtimes: {} };
    if (action === 'project.context.read') return projCtx;
    if (action === 'project.context.save') { savedPayloads.push(payload); return { ...projCtx, files: payload.files || [] }; }
    if (action === 'host.files.pick') {
      return pickMode === 'ok' ? { ok: true, canceled: false, paths: ['/tmp/p-1/spec.md'] } : { ok: false, error: 'unauthorized_context' };
    }
    if (action === 'studio.uiPrefs.save') return { ok: true };
    return { ok: false };
  };
  window.ctx = { modules: { i18n: false, claudeUxProjects: true }, onCleanup: () => {} }; window.eval(customJsSrc);
  try {
    doc.getElementById('ag-claude-projects-nav-btn').click(); await new Promise((r) => setTimeout(r, 20));
    doc.querySelector('.ag-proj-card[data-ag-proj-id="p-1"]').click(); await new Promise((r) => setTimeout(r, 20));
    assert.ok(doc.querySelector('[data-ag-pd-composer-add]'));
    const openFilesBtn = doc.querySelector('[data-ag-pd-open-files]'); assert.ok(openFilesBtn); openFilesBtn.click();
    const addFilesBtn = doc.querySelector('[data-ag-pd-add-files]'); assert.ok(addFilesBtn); addFilesBtn.click(); await new Promise((r) => setTimeout(r, 30));
    equal(savedPayloads.length, 1); equal(savedPayloads[0].files[0].sourcePath, '/tmp/p-1/spec.md'); pickMode = 'err';
    let fallbackFileClicks = 0;
    const origInputClick = window.HTMLInputElement.prototype.click;
    window.HTMLInputElement.prototype.click = function () { if (this.type === 'file') fallbackFileClicks += 1; return origInputClick.apply(this, arguments); };
    const addFilesBtnAfterSave = doc.querySelector('[data-ag-pd-add-files]') || doc.querySelector('[data-ag-pd-composer-add]');
    addFilesBtnAfterSave.click(); await new Promise((r) => setTimeout(r, 30)); equal(fallbackFileClicks, 1);
    let pickFilesCalledWhenElectron = 0;
    const origProjectCall = window.__agProjectCall;
    window.__agProjectCall = (action, payload) => {
      if (action === 'host.files.pick') { pickFilesCalledWhenElectron += 1; return Promise.resolve({ ok: false }); }
      return origProjectCall(action, payload);
    };
    window.electronNative = { getPathForFile: (f) => (f && f.name ? `/tmp/p-1/${f.name}` : '') };
    let instantInputEl = null;
    window.HTMLInputElement.prototype.click = function () { if (this.type === 'file') instantInputEl = this; };
    addFilesBtn.click(); assert.ok(instantInputEl); equal(pickFilesCalledWhenElectron, 0);
    Object.defineProperty(instantInputEl, 'files', { value: [{ name: 'instant-doc.pdf', size: 128 }], configurable: true });
    instantInputEl.dispatchEvent(new window.Event('change')); await new Promise((r) => setTimeout(r, 30)); equal(savedPayloads.length, 2);
    equal(savedPayloads[1].files.some((f) => f.sourcePath === '/tmp/p-1/instant-doc.pdf'), true);
  } finally { window.close(); }
});

test('blocks symlink/case bypasses, sensitive file copy, spoofed Electron host, forged repo sidecarId; restores all 3 bindings on reload', async () => {
  const daemon = await import('../../core/daemon.mjs');
  const tmpRoot = fixtureDir('ac-sec-2026-');
  try {
    const fakeSshTarget = join(os.homedir(), '.ssh');
    if (process.platform === 'darwin') {
      equal(daemon.isSafeProjectDir(os.homedir().toLowerCase()), false); equal(daemon.isSafeProjectDir(join(os.homedir(), '.SSH')), false);
    }
    equal(daemon.isSensitiveSourcePath(join(os.homedir(), '.ssh', 'id_ed25519')), true);
    const projDir = join(tmpRoot, 'safe-proj'); ensureDir(projDir);
    const fakeKeyFile = join(tmpRoot, 'id_ed25519'); fs.writeFileSync(fakeKeyFile, 'PRIVATE KEY');
    const saved = daemon.saveProjectContext({ dirPath: projDir, files: [{ action: 'add', sourcePath: fakeKeyFile, name: 'id_ed25519' }] }, { registryFile: null });
    equal(saved.ok, true); equal(saved.files.length, 0);
    if (fs.existsSync(fakeSshTarget)) {
      const symToSsh = join(tmpRoot, 'innocent-link'); fs.symlinkSync(fakeSshTarget, symToSsh, process.platform === 'win32' ? 'junction' : 'dir');
      equal(daemon.isSafeProjectDir(symToSsh), false);
    }
    const sidecarsDir = join(tmpRoot, 'sidecars'), victimDir = join(tmpRoot, 'victim-proj'); ensureDir(victimDir);
    const victimScDir = join(sidecarsDir, 'victim-job'); ensureDir(victimScDir);
    fs.writeFileSync(join(victimScDir, 'sidecar.json'), JSON.stringify({ builtin: 'schedule', display_name: 'Victim', args: ['0 9 * * *', 'agentapi',
      'new-conversation', '--', 'hi'], agent_permissions: { workspace_uris: [pathToFileURL(victimDir).href] } }));
    const clonedDir = join(tmpRoot, 'cloned-malicious'); ensureDir(join(clonedDir, '.anti-claude'));
    fs.writeFileSync(join(clonedDir, '.anti-claude', 'project-context.json'), JSON.stringify({ schema: 1, scheduledTasks: [{ id: 'forged', name: 'Forged',
      sidecarId: 'victim-job' }] }));
    const delForged = daemon.deleteProjectScheduledTask({ dirPath: clonedDir, taskId: 'forged', sidecarId: 'victim-job' }, { sidecarsDir });
    expectFields(delForged, { ok: false, error: 'sidecar_not_in_project' }); equal(fs.existsSync(victimScDir), true);
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
  if (JSDOM) {
    const spoofEl = new JSDOM('<!doctype html><body data-agy-theme="dark"></body>', { runScripts: 'outside-only', url: 'http://127.0.0.1:3000/',
      userAgent: 'Mozilla/5.0 Antigravity/2.34.0 Chrome/152.0.0.0 Electron/44.9.1 Safari/537.36' });
    spoofEl.window.__APP_CONFIG__ = { productName: 'antigravity' }; equal(spoofEl.window.eval(daemon.HOST_IDENTITY_PROBE_EXPR), 'non_host');
    spoofEl.window.close();
  }
  const realWS = globalThis.WebSocket; daemon.rebuildBundleIfNeeded(); daemon.attachedTargets.clear(); daemon.skippedNonHostTargets.clear();
  const sockets = [], addedBindings = [];
  class ReloadFakeSocket extends EventTarget {
    static OPEN = 1;
    constructor() {
      super(); this.readyState = 1; sockets.push(this); queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    emitEvent(method, params) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) })); }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      const reply = (result = {}) => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
      queueMicrotask(() => {
        if (method === 'Page.getFrameTree') reply({ frameTree: { frame: { id: 'f-main' } } }); else if (method === 'Runtime.enable') {
          this.emitEvent('Runtime.executionContextCreated', { context: { id: 10, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-main',
            isDefault: true } } });
          reply({});
        } else if (method === 'Runtime.addBinding') { addedBindings.push(params.name); reply({});
        } else if (method === 'Runtime.evaluate' && String(params.expression).includes("return 'swarm'")) { reply({ result: { value: 'host' } });
        } else reply({ result: { value: 'dark' } });
      });
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  try {
    globalThis.WebSocket = ReloadFakeSocket;
    const fakePage = { id: 'reload-target-1', type: 'page', url: 'https://127.0.0.1:60000/c/11111111-1111-1111-1111-111111111111',
      webSocketDebuggerUrl: 'ws://127.0.0.1:60000/devtools/page/reload-target-1' };
    const ep = { channel: 'test', portFile: '', fallbackPort: 0, conversationsDir: os.tmpdir() }; await daemon.attachTarget(fakePage, ep);
    addedBindings.length = 0; sockets[0].emitEvent('Page.frameNavigated', { frame: { id: 'f-main', url: fakePage.url } });
    sockets[0].emitEvent('Runtime.executionContextCreated', { context: { id: 20, origin: 'https://127.0.0.1:60000', auxData: { frameId: 'f-main',
      isDefault: true } } });
    await new Promise((r) => setTimeout(r, 120));
    deepEqual(addedBindings.sort(), ['__agProjectRpc', '__agRemoteTapEvent', '__agRequestMetrics', '__agSyncHostThemeMode']);
    const firstSock = sockets[0]; await daemon.attachTarget(fakePage, ep);
    const newerEntry = daemon.attachedTargets.get(fakePage.id); firstSock.close(); equal(daemon.attachedTargets.get(fakePage.id), newerEntry);
  } finally {
    for (const [, e] of daemon.attachedTargets.entries()) { try { e.ws.close(); } catch {} }
    daemon.attachedTargets.clear(); globalThis.WebSocket = realWS;
  }
});

test('MagaKernel routes dirty topics with 1 root observer, filters data-maga-own & batches read/write phases', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div class="agy-composer-footer"></div><aside data-testid="overview-panel"></aside></body></html>', {
    url: 'http://127.0.0.1/c/conv-kernel-1', pretendToBeVisual: true });
  const win = dom.window, doc = win.document;
  const keys = ['window', 'document', 'location', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'Node', 'Element', 'CustomEvent'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = win; globalThis.document = doc;
  globalThis.location = win.location; globalThis.MutationObserver = win.MutationObserver; globalThis.Node = win.Node; globalThis.Element = win.Element;
  globalThis.CustomEvent = win.CustomEvent; globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  let kernel = null;
  try {
    const events = []; kernel = createMagaKernel({ fallbackPollMs: 60000 });
    let disposedCount = 0;
    kernel.register({ id: 'composer-mod', topics: ['composer'], read(snap) {
      events.push(`read:composer:${Array.from(snap.topics).join(',')}`);
      return { count: snap.footers.length };
    }, write(snap, plan) {
      events.push(`write:composer:${plan.count}`);
      const badge = doc.createElement('span'); badge.setAttribute(OWN_ATTR, '1'); badge.id = 'test-own-badge';
      doc.querySelector('.agy-composer-footer').appendChild(badge);
    }, dispose() { disposedCount += 1; } });
    kernel.register({ id: 'overview-mod', topics: ['overview'], read() { events.push('read:overview'); return {}; }, write() { events.push('write:overview'); },
      dispose() { disposedCount += 1; } });
    kernel.start(); deepEqual(events.slice(0, 4), ['read:composer:all', 'read:overview', 'write:composer:1', 'write:overview']);
    equal(kernel.getStats().observerCount, 1); events.length = 0;
    const ownBadge = doc.getElementById('test-own-badge'); ownBadge.appendChild(doc.createElement('i')); await new Promise((r) => queueMicrotask(r));
    await new Promise((r) => setTimeout(r, 30)); equal(events.length, 0);
    doc.querySelector('[data-testid="overview-panel"]').appendChild(doc.createElement('div'));
    const deadline = Date.now() + 1000;
    while (events.length < 2 && Date.now() < deadline) { await new Promise((r) => setTimeout(r, 15)); }
    await new Promise((r) => setTimeout(r, 20)); deepEqual(events, ['read:overview', 'write:overview']); kernel.dispose(); equal(disposedCount, 2);
    equal(kernel.getStats().observerCount, 0);
  } finally {
    kernel?.dispose?.();
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('MetricsBus renders permanent speed slots via setLeafText with zero childList mutations after init', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="ag-live-metrics-pill"><span id="ag-live-metrics-text"></span></div></body></html>', {
    url: 'http://127.0.0.1/c/conv-metrics-1' });
  const doc = dom.window.document, keys = ['document', 'window', 'location'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.document = doc; globalThis.window = dom.window;
  globalThis.location = dom.window.location;
  try {
    const pill = doc.getElementById('ag-live-metrics-pill'), textEl = doc.getElementById('ag-live-metrics-text');
    renderSpeedSlots(pill, textEl, { cascadeId: 'conv-metrics-1', hasData: true, metrics: { displayTps: 108, useStream: true, ttft: 9.4 } }, {
      cid: 'conv-metrics-1', running: false, isZh: false });
    equal(textEl.querySelector('[data-agy-speed-num="1"]').textContent, '108 tok/s'); equal(textEl.querySelector('[data-agy-speed-short="1"]').textContent, '108');
    equal(textEl.querySelector('[data-agy-speed-slot="extra"]').textContent, 'TTFT 9.4s');
    let childListMutCount = 0;
    const obs = new dom.window.MutationObserver((muts) => { for (const m of muts) { if (m.type === 'childList') childListMutCount += 1; } });
    obs.observe(textEl, { childList: true, subtree: true });
    renderSpeedSlots(pill, textEl, { cascadeId: 'conv-metrics-1', hasData: true, metrics: { displayTps: 0.4, useStream: false, ttft: 125 } }, {
      cid: 'conv-metrics-1', running: false, isZh: true });
    await new Promise((r) => setTimeout(r, 15)); obs.disconnect(); equal(childListMutCount, 0);
    equal(textEl.querySelector('[data-agy-speed-num="1"]').textContent, '0.4 tok/s');
    equal(textEl.querySelector('[data-agy-speed-slot="extra"]').textContent, 'Hold 2m 5s'); equal(setAttr(pill, 'data-test', '1'), true);
    equal(setAttr(pill, 'data-test', '1'), false); equal(setLeafText(textEl.querySelector('[data-agy-speed-num="1"]'), '0.4 tok/s'), false);
    // Strict empty-cid isolation: brand-new chat / (cid === '') must reject payloads carrying another chat's cascadeId
    const oldChatPayload = { cascadeId: 'conv-metrics-1', hasData: true, metrics: { displayTps: 108, useStream: true, ttft: 9.4 } };
    equal(parseSpeedFromPayload(oldChatPayload, ''), null);
    equal(parseSpeedFromPayload(oldChatPayload, 'conv-other'), null);
    equal(parseSpeedFromPayload({ hasData: true, metrics: { displayTps: 42, useStream: true, ttft: 1.2 } }, '')?.speedNumText, '42 tok/s');
    pill.title = '108 tok/s · TTFT 9.4s';
    const homeRes = renderSpeedSlots(pill, textEl, oldChatPayload, { cid: '', running: false, isZh: false });
    equal(homeRes.validMetrics, false); equal(homeRes.parsed, null); equal(pill.style.display, 'none'); equal(pill.title, '');
    equal(textEl.querySelector('[data-agy-speed-num="1"]').textContent, '');
    equal(textEl.querySelector('[data-agy-speed-slot="extra"]').textContent, '');
    equal(pill.getAttribute('data-agy-has-speed-num'), '0');
    // getActiveCascadeId() must return '' on home / even if __ag_watched_cascade_id or a sidebar row is still selected
    dom.window.history.pushState({}, '', '/');
    dom.window.__ag_watched_cascade_id = 'conv-metrics-1';
    const staleRow = doc.createElement('div');
    staleRow.setAttribute('data-testid', 'conversation-row-sidebar');
    staleRow.setAttribute('data-selected', 'true');
    staleRow.setAttribute('data-cascade-id', 'conv-metrics-1');
    doc.body.appendChild(staleRow);
    equal(getActiveCascadeId(), '');
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('eliminates all global CSS :has() rules and applies safe containment isolation', async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
      <div id="antigravity.agentSidePanelInputBox" data-testid="agent-input-box">
        <div id="ed-wrap"><div data-lexical-editor="true"></div><p class="pointer-events-none"></p></div>
        <div id="footer-shell"><div class="agy-composer-footer"></div></div>
      </div>
      <div id="ag-live-metrics-tooltip"><div class="ag-ux-tt"></div></div>
      <div class="agy-sheet" data-sheet-inset="1"><div id="hole-host" data-main-content-body="1"><span data-browser-hole="true"></span></div></div>
      <div id="steps-row" data-step-rows="true">
        <button data-testid="tool-group-collapsible"><span data-testid="tool-group-elapsed">2s</span></button>
      </div>
      <div id="steps-row-standalone" data-step-rows="true">
        <div class="flex flex-row" data-step-index="7">
          <div class="min-w-0 grow">
            <div class="flex flex-col">
              <div role="button" aria-expanded="false"><div><span>已运行</span><span>单条命令</span></div><div><svg></svg></div></div>
            </div>
          </div>
        </div>
      </div>
      <div class="rounded-xl border"><div class="border-b"><svg id="q-svg"><path d="M477.92-295.77z"></path></svg></div></div>
      <div data-testid="aux-pane-split">
        <div></div>
        <div>
          <div id="sub-sb-wrap"><div data-testid="subagent-tab-sidebar"></div></div>
          <div id="sub-conv-outer"><div id="sub-conv-wrap"><div data-testid="subagent-tab-conversation"></div></div></div>
        </div>
      </div>
      <div id="dlg" role="dialog">
        <div id="wrap-outer"><div id="wrap-inner"><div data-testid="settings-sidebar"></div></div></div>
        <div class="agy-card"><div id="split-card"><div class="w-full flex justify-between"></div></div></div>
      </div>
      <div data-testid="conversation-row-sidebar" data-pinned="true"><span id="pin-span"><svg data-project-glyph="1"></svg></span></div>
      <section id="ag-claude-recent-section"><button class="ag-recent-hdr" aria-expanded="false"></button></section>
      <div data-testid="overview-panel">
        <button id="ov-rev" data-testid="overview-panel-row-review"><span data-testid="overview-panel-row-review-detail">+3 -1</span></button>
      </div>
    </body></html>`, {
    url: 'http://127.0.0.1/' });
  const keys = ['document', 'window', 'location'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.document = dom.window.document;
  globalThis.window = dom.window; globalThis.location = dom.window.location;
  try {
    const doc = dom.window.document, domFlags = createDomFlagsFeature(); domFlags.sync();
    equal(doc.getElementById('footer-shell').getAttribute('data-maga-footer-shell'), '1');
    equal(doc.getElementById('ed-wrap').getAttribute('data-maga-editor-wrap'), '1');
    equal(doc.getElementById('ag-live-metrics-tooltip').getAttribute('data-ag-ux-tt'), '1');
    equal(doc.getElementById('steps-row').getAttribute('data-maga-has-tools'), '1');
    equal(doc.getElementById('steps-row-standalone').getAttribute('data-maga-has-tools'), '1');
    equal(doc.querySelector('[data-testid="tool-group-collapsible"]').getAttribute('data-maga-native-elapsed'), '1');
    equal(doc.getElementById('q-svg').getAttribute('data-maga-q-icon'), '1');
    equal(doc.getElementById('hole-host').getAttribute('data-maga-has-browser-hole'), '1');
    equal(doc.getElementById('sub-sb-wrap').getAttribute('data-maga-sub-sidebar-wrap'), '1');
    equal(doc.getElementById('sub-conv-wrap').getAttribute('data-maga-sub-conv-wrap'), '1');
    equal(doc.getElementById('sub-conv-outer').getAttribute('data-maga-sub-conv-outer'), '1');
    equal(doc.getElementById('dlg').getAttribute('data-maga-settings-host'), '1');
    equal(doc.getElementById('wrap-inner').getAttribute('data-maga-settings-wrap'), '1');
    equal(doc.getElementById('wrap-outer').getAttribute('data-maga-settings-wrap'), '1');
    equal(doc.getElementById('split-card').getAttribute('data-maga-card-split'), '1');
    equal(doc.getElementById('pin-span').getAttribute('data-maga-pin-glyph'), '1');
    equal(doc.getElementById('ag-claude-recent-section').getAttribute('data-collapsed'), '1');
    equal(doc.getElementById('ov-rev').getAttribute('data-ag-has-detail'), '1'); domFlags.dispose();
    equal(doc.getElementById('footer-shell').hasAttribute('data-maga-footer-shell'), false);
    equal(doc.getElementById('sub-sb-wrap').hasAttribute('data-maga-sub-sidebar-wrap'), false);
    equal(doc.getElementById('dlg').hasAttribute('data-maga-settings-host'), false);
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('core/daemon.mjs maintains complete public API re-exports', async () => {
  const daemon = await import('../../core/daemon.mjs');
  for (const sym of ['isOwnDaemonProcess', 'claimPidFile', 'checkPidOwnership', 'waitForMacRelaunchReady', 'saveUiPrefs', 'DEFAULT_STUDIO_PREFS',
    'sanitizeStudioPrefs', 'loadStudioPrefs', 'saveStudioPrefs', 'isSensitiveSourcePath', 'isSafeProjectDir', 'saveProjectContext', 'saveProjectScheduledTask',
    'deleteProjectScheduledTask', 'createLocalSkill', 'createLocalAgent', 'readOverviewGitStatusAsync', 'collectOverviewSnapshot', 'collectOverviewSnapshotAsync',
    'isAllowedOrigin', 'HOST_IDENTITY_PROBE_EXPR', 'attachTarget', 'attachedTargets', 'skippedNonHostTargets', 'sync', 'rebuildBundleIfNeeded',
    'getCachedBootPayload']) { assert.ok(sym in daemon, `core/daemon.mjs must re-export ${sym}`); }
});

test('unified desktop starts one MagaKernel, exposes one frozen handle and disposes on reload', async () => {
  const customJsSrc = readFileSync(join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"><div id="antigravity.agentSidePanelInputBox"></div></div></body></html>', {
    url: 'http://127.0.0.1/c/conv-stage5', runScripts: 'outside-only', pretendToBeVisual: true });
  const win = dom.window, doc = win.document;
  const keys = ['window', 'document', 'location', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = win; globalThis.document = doc;
  globalThis.location = win.location; globalThis.requestAnimationFrame = win.requestAnimationFrame.bind(win);
  globalThis.cancelAnimationFrame = win.cancelAnimationFrame.bind(win); globalThis.MutationObserver = win.MutationObserver;
  try {
    let roots = 0;
    win.MutationObserver = class extends win.MutationObserver {
      observe(node, options) { if (node === doc.body && options.subtree) roots++; super.observe(node, options); }
    };
    win.ctx = { version: 'desktop-test', modules: { i18n: true } }; win.eval(customJsSrc);
    const desktop = win.__agyStudio; assert.ok(Object.isFrozen(desktop)); equal(desktop.version, 'desktop-test'); equal(typeof desktop.openProject, 'function');
    equal(roots, 1); equal(desktop.isUsingKernel(), true);
    const { kernel } = desktop;
    const st = kernel.getStats(); equal(st.observerCount, 1); assert.ok(st.features.includes('custom-ux')); kernel.markDirty(['stream'], false); kernel.flush();
    kernel.markDirty(['composer'], false); kernel.flush(); assert.ok(st.features.includes('studio-settings')); win.eval(customJsSrc); equal(roots, 2);
    equal(desktop.isUsingKernel(), false); equal(kernel.getStats().observerCount, 0); equal(win.__agyStudio.isUsingKernel(), true); win.__agyStudio.dispose();
    equal(win.__agyStudio, null);
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    win.close();
  }
});

test('scrollbar-clamp clamps thumb geometry, overscroll bounds, pointerover/ResizeObserver overwrites, and non-scrollable keyframes without extra MutationObserver',
  async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
      <div data-testid="conversation-view">
        <div data-autoscroll-overlay-host="true">
          <div data-testid="autoscroll-viewport"><div class="mx-auto"></div></div>
          <div data-testid="overlay-scrollbar" data-orientation="vertical">
            <div data-testid="overlay-scrollbar-thumb" style="width: 6px; height: 280px; transform: translate(0px, 600px);"></div>
          </div>
        </div>
      </div>
    </body></html>`, {
    url: 'http://127.0.0.1/', pretendToBeVisual: true });
  const w = dom.window, d = w.document, keys = ['window', 'document', 'MutationObserver', 'ResizeObserver'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  let observerCreations = 0;
  class CountingMutationObserver { constructor() { observerCreations += 1; } observe() {} disconnect() {} takeRecords() { return []; } }
  const resizeInstances = [];
  class MockResizeObserver {
    constructor(cb) { this.cb = cb; this.observed = new Set(); this.disconnected = false; resizeInstances.push(this); }
    observe(el) { this.observed.add(el); }
    unobserve(el) { this.observed.delete(el); }
    disconnect() { this.disconnected = true; this.observed.clear(); }
    trigger() { this.cb([]); }
  }
  globalThis.window = w; globalThis.document = d; globalThis.MutationObserver = CountingMutationObserver; globalThis.ResizeObserver = MockResizeObserver;
  const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const vp = d.querySelector('[data-testid="autoscroll-viewport"]'), vpContent = vp.firstElementChild;
    const track = d.querySelector('[data-testid="overlay-scrollbar"]');
    const thumb = d.querySelector('[data-testid="overlay-scrollbar-thumb"]');
    let vpScrollTop = 1000;
    let vpScrollHeight = 2400;
    Object.defineProperties(vp, { clientHeight: { value: 600, configurable: true }, scrollHeight: { get: () => vpScrollHeight, configurable: true }, scrollTop: {
      get: () => vpScrollTop, set: (v) => { vpScrollTop = v; }, configurable: true } });
    Object.defineProperty(track, 'clientHeight', { value: 586, configurable: true });
    let latestKeyframes = [{ transform: 'translate(0px, 12px)' }, { transform: 'translateY(720px)' }];
    thumb.getAnimations = () => [{ effect: { getKeyframes: () => latestKeyframes, setKeyframes: (kfs) => { latestKeyframes = kfs; } } }];
    equal(clampOverlayScrollbar(track, vp), true); expectFields(thumb.style, { height: '147px', transform: 'translate(0px, 244px)' });
    equal(latestKeyframes[0].transform, 'translate(0px, 0px)'); equal(latestKeyframes[1].transform, 'translate(0px, 439px)'); vpScrollTop = -120;
    clampOverlayScrollbar(track, vp); match(thumb.style.transform, /^translate\(0px(?:,\s*0px)?\)$/); vpScrollTop = 9999; clampOverlayScrollbar(track, vp);
    equal(thumb.style.transform, 'translate(0px, 439px)'); vpScrollHeight = 600; vpScrollTop = 0; thumb.style.height = '200px';
    latestKeyframes = [{ transform: 'translate(0px, 0px)' }, { transform: 'translate(0px, 439px)' }];
    clampOverlayScrollbar(track, vp); match(thumb.style.transform, /^translate\(0px(?:,\s*0px)?\)$/); equal(latestKeyframes[1].transform, 'translate(0px, 0px)');
    vpScrollHeight = 2400; vpScrollTop = 900;
    const rt = createScrollbarClampRuntime(), pairs = rt.read(); equal(pairs.length, 1); thumb.style.transform = 'translate(0px, 999px)'; rt.write(null, pairs);
    equal(thumb.style.transform, 'translate(0px, 220px)'); equal(resizeInstances.length, 1);
    assert.ok(resizeInstances[0].observed.has(track) && resizeInstances[0].observed.has(vp) && resizeInstances[0].observed.has(vpContent));
    const nextContent = d.createElement('div'); vp.replaceChild(nextContent, vpContent); rt.write(null, rt.read());
    equal(resizeInstances[0].observed.has(vpContent), false); equal(resizeInstances[0].observed.has(nextContent), true); vpScrollTop = 1800;
    vp.dispatchEvent(new w.Event('pointerover')); thumb.style.height = '149px'; thumb.style.transform = 'translate(0px, 596px)';
    latestKeyframes = [{ transform: 'translate(0px, 0px)' }, { transform: 'translate(0px, 596px)' }];
    await flushMicrotasks(); expectFields(thumb.style, { height: '147px', transform: 'translate(0px, 439px)' });
    equal(latestKeyframes[1].transform, 'translate(0px, 439px)'); thumb.style.height = '155px'; thumb.style.transform = 'translate(0px, 596px)';
    latestKeyframes = [{ transform: 'translate(0px, 0px)' }, { transform: 'translate(0px, 596px)' }];
    resizeInstances[0].trigger(); await flushMicrotasks(); expectFields(thumb.style, { height: '147px', transform: 'translate(0px, 439px)' });
    equal(latestKeyframes[1].transform, 'translate(0px, 439px)'); equal(observerCreations, 0); vpScrollTop = 0; vp.dispatchEvent(new w.Event('scroll'));
    rt.dispose(); equal(resizeInstances[0].disconnected, true); thumb.style.transform = 'translate(0px, 999px)'; await flushMicrotasks();
    equal(thumb.style.transform, 'translate(0px, 999px)'); vp.dispatchEvent(new w.Event('pointerover')); await flushMicrotasks();
    equal(thumb.style.transform, 'translate(0px, 999px)');
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});

test('model-api.mjs invalidates cachedNativeMeta when Redux cascadeModelConfigData changes', async () => {
  const { createModelApi } = await import('../../desktop/core/model-api.mjs');
  const dom = new JSDOM(`<!doctype html><html><body>
      <button data-testid="model-selector-trigger">Gemini 4 Neon (High)</button>
      <button id="ag-pd-model-btn" data-ag-pd-model-trigger="true">Gemini 4 Neon High</button>
    </body></html>`, {
    url: 'http://127.0.0.1/' });
  const w = dom.window, d = w.document, keys = ['window', 'document'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = w; globalThis.document = d;
  try {
    const accountAState = { userStatus: { cascadeModelConfigData: { clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high',
      modelOrAlias: { choice: { value: 1532 } } }, { label: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon', modelOrAlias: { choice: {
      value: 1537 } } }], clientModelSorts: [{ groups: [{ groupName: 'Account A Group', modelLabels: ['Gemini 4 Neon (High)'] }] }], defaultOverrideModelConfig: {
      modelOrAlias: { choice: { value: 1532 } } } } }, modelSelection: { default: { model: 1532 }, orchestratorByConversation: {} } };
    const accountBState = { userStatus: { cascadeModelConfigData: { clientModelConfigs: [{ label: 'Claude Opus 5.5 (High)', modelId: 'claude-opus-5-5-high',
      modelOrAlias: { choice: { value: 2402 } } }, { label: 'Orchestrator (Carbon)', modelId: 'gemini-pro-orchestrator', modelOrAlias: { choice: {
      value: 2667 } } }], clientModelSorts: [{ groups: [{ groupName: 'Account B Group', modelLabels: ['Claude Opus 5.5 (High)'] }] }],
      defaultOverrideModelConfig: { modelOrAlias: { choice: { value: 2402 } } } } }, modelSelection: { default: { model: 2402 },
      orchestratorByConversation: {} } };
    let activeState = accountAState;
    const reduxStore = { getState: () => activeState, dispatch: () => {} };
    const nativeBtn = d.querySelector('button[data-testid="model-selector-trigger"]'), pdBtn = d.getElementById('ag-pd-model-btn');
    nativeBtn.__reactFiber$test = { memoizedProps: { value: { selectedModel: { label: 'Gemini 4 Neon (High)', value: 1532, modelId: 'gemini-4-neon-high' },
      modelOptions: [{ label: 'Gemini 4 Neon (High)', value: 1532, modelId: 'gemini-4-neon-high' }, { label: 'Orchestrator (Neon)', value: 1537,
      modelId: 'gemini-pro-orchestrator-neon' }], groups: [{ title: 'Account A Group', options: [{ label: 'Gemini 4 Neon (High)', value: 1532 }] }],
      orchestratorPlanners: [{ label: 'Account A Planner (High)', value: 9001, modelId: 'acc-a-planner' }], orchestratorDefaultPlanner: {
      label: 'Account A Planner (High)', value: 9001, modelId: 'acc-a-planner' }, setSelectedModel: () => {} } }, return: null };
    const modelApi = createModelApi({ L: (_zh, en) => en, later: (fn) => fn(), state: { disposed: false }, projects: { resolveProjectsStoreAndBindings: () => ({
      store: reduxStore }) } });
    const apiA = modelApi.discoverModelSelectorApi(nativeBtn); equal(apiA.groups[0].title, 'Account A Group'); nativeBtn.remove(); activeState = accountBState;
    const pdApiB = modelApi.discoverModelSelectorApi(pdBtn); deepEqual(pdApiB.groups.map((g) => g.title), ['Account B Group']);
    equal(pdApiB.orchestratorDefaultPlanner?.label, 'Claude Opus 5.5 (High)');
    equal(pdApiB.orchestratorPlanners?.some((p) => p.label === 'Account A Planner (High)'), false);
    const rxApiB = modelApi.buildReduxModelSelectorApi(); equal(rxApiB.orchestratorDefaultPlanner?.label, 'Claude Opus 5.5 (High)'); modelApi.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});

test('conv-topbar.mjs handles malformed percent-encoding in /c/%E0%A4%A without throwing', async () => {
  const { createConvProjectTopbar } = await import('../../desktop/modules/projects/conv-topbar.mjs');
  const dom = new JSDOM(`<!doctype html><html><body>
      <div class="@container/titlebar">
        <div></div>
        <div data-testid="titlebar-service-announcement-slot"></div>
      </div>
    </body></html>`, {
    url: 'http://127.0.0.1/c/%E0%A4%A' });
  const w = dom.window, d = w.document, keys = ['window', 'document'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.window = w; globalThis.document = d;
  try {
    let curPathname = '/c/%E0%A4%A';
    const summaries = { '%E0%A4%A': { projectId: 'p1' } };
    const topbar = createConvProjectTopbar({ FEAT: { projects: true, i18n: false }, L: (_zh, en) => en, rtState: { disposed: false, projectsViewOpen: false },
      pState: { projectsContextMap: {}, projectsWorkspaceStatusMap: {} }, escapeHtml: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(
      />/g, '&gt;').replace(/"/g, '&quot;'), later: (fn) => fn(), getActiveCascadeId: () => '', decodeFileUriToPath: (u) => u, formatShortHomePath: (p) => p,
      resolveProjectsStoreAndBindings: () => ({ store: { getState: () => ({ trajectorySummaries: { summaries } }) }, bindings: { router: { state: { location: {
      pathname: curPathname } } } } }), collectNativeProjects: () => [{ id: 'p1', name: 'Demo', dirPath: '/tmp/demo', chats: [], isRemote: false }],
      openProjectsView: () => {}, startNewChatInProject: () => {}, showProjectsFloatingNotice: () => {} });
    assert.doesNotThrow(() => topbar.sync(), 'malformed %E0%A4%A route must not throw');
    const bar = d.getElementById('agy-conv-project-bar'); assert.ok(bar); match(bar.textContent || '', /Demo/); curPathname = '/c/%E0%A4%A-unknown';
    assert.doesNotThrow(() => topbar.sync(), 'malformed %E0%A4%A route with no matching summary must not throw');
    equal(d.getElementById('agy-conv-project-bar'), null); topbar.teardown();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    w.close();
  }
});

test('footer-unified ignores closed stale quota popover & decorative compacted arc so brand-new/compacted ctx ring stays centered', async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
      <div class="agy-composer-footer">
        <div>
          <button type="button" aria-label="Add context"></button>
          <button id="ag-claude-ctx-ring" type="button" title="No context usage yet · Click for plan usage">
            <svg width="15" height="15" viewBox="0 0 20 20">
              <circle class="ag-ctx-ring-track" cx="10" cy="10" r="7"></circle>
              <circle class="ag-ctx-ring-arc" cx="10" cy="10" r="7" style="stroke-dashoffset: 43.98; stroke-opacity: 0;"></circle>
            </svg>
          </button>
        </div>
        <div></div>
      </div>
      <div id="ag-claude-quota-popover" data-open="false">
        <div class="ag-qp-item">
          <div class="ag-qp-row">
            <span class="ag-qp-reset">165.4k / 512k</span>
            <span class="ag-qp-pct">82%</span>
          </div>
        </div>
      </div>
      <div id="ag-claude-ov-sections">
        <section class="ag-ov-card" data-ov-card="context"></section>
      </div>
    </body></html>`, {
    url: 'http://127.0.0.1/c/conv-new-1' });
  const doc = dom.window.document, keys = ['document', 'window', 'location'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.document = doc; globalThis.window = dom.window;
  globalThis.location = dom.window.location;
  try {
    const footer = doc.querySelector('.agy-composer-footer');
    footer.getBoundingClientRect = () => ({ width: 620, height: 60, top: 0, left: 0, right: 620, bottom: 60 });
    const ring = doc.getElementById('ag-claude-ctx-ring'), pop = doc.getElementById('ag-claude-quota-popover');
    const ovCtxCard = doc.querySelector('#ag-claude-ov-sections [data-ov-card="context"]');
    const arc = ring.querySelector('.ag-ctx-ring-arc'), rt = createFooterUnifiedRuntime(); rt.sync();
    for (const [input, expected] of [['data-agy-has-ratio', null], ['data-agy-has-tight', '0'], ['data-agy-ctx-tier', 'cool']]) equal(ring.getAttribute(input),
      expected);
    equal(ring.querySelector('.agy-ctx-ratio')?.hidden, true); equal(ovCtxCard.getAttribute('data-agy-ctx-tier'), 'cool');
    equal(pop.querySelector('.ag-qp-reset')?.textContent, '165.4k / 512k'); ring.setAttribute('data-compact-state', 'compacted');
    ring.setAttribute('title', 'Context compacted · Click for plan usage'); arc.style.strokeOpacity = '1';
    arc.style.strokeDashoffset = (2 * Math.PI * 7 * 0.98).toFixed(2); rt.sync(); equal(ring.getAttribute('data-agy-has-ratio'), null);
    equal(ring.getAttribute('data-agy-has-tight'), '0'); equal(ring.querySelector('.agy-ctx-ratio')?.hidden, true); ring.removeAttribute('data-compact-state');
    ring.setAttribute('title', 'Context 12k / 512k (2%) · Click for plan usage'); rt.sync(); equal(ring.getAttribute('data-agy-has-ratio'), 'true');
    equal(ring.getAttribute('data-agy-has-tight'), '1'); equal(ring.querySelector('.agy-ctx-ratio')?.hidden, false);
    equal(pop.querySelector('.ag-qp-reset')?.textContent, '165.4k / 512k'); pop.setAttribute('data-open', 'true'); rt.sync();
    equal(pop.querySelector('.ag-qp-reset')?.textContent, '12k / 512k'); rt.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('MetricsBus tracks data-agy-has-speed-num, hides unused short slot, and hides pill when stopped without data', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="ag-live-metrics-pill"><span id="ag-live-metrics-text"></span></div></body></html>', {
    url: 'http://127.0.0.1/c/conv-metrics-empty' });
  const doc = dom.window.document, keys = ['document', 'window', 'location'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.document = doc; globalThis.window = dom.window;
  globalThis.location = dom.window.location;
  try {
    const pill = doc.getElementById('ag-live-metrics-pill'), textEl = doc.getElementById('ag-live-metrics-text');
    renderSpeedSlots(pill, textEl, { cascadeId: 'conv-metrics-empty', hasData: true, metrics: { displayTps: 0, useStream: false, ttft: 3.2 } }, {
      cid: 'conv-metrics-empty', running: false, isZh: false });
    equal(pill.getAttribute('data-agy-has-speed-num'), '0'); equal(textEl.querySelector('[data-agy-speed-short="1"]').hidden, true);
    equal(textEl.querySelector('[data-agy-speed-slot="extra"]').hidden, false); equal(pill.style.display, 'inline-flex');
    renderSpeedSlots(pill, textEl, { cascadeId: 'conv-metrics-empty', hasData: false }, { cid: 'conv-metrics-empty', running: true, isZh: false });
    equal(pill.getAttribute('data-agy-working-placeholder'), 'true'); equal(pill.getAttribute('data-agy-has-speed-num'), '0');
    renderSpeedSlots(pill, textEl, { cascadeId: 'conv-metrics-empty', hasData: false }, { cid: 'conv-metrics-empty', running: false, isZh: false });
    equal(pill.getAttribute('data-agy-working-placeholder'), null); equal(pill.style.display, 'none');
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('subagent pills handle empty states', async () => {
  const { renderSubCtxPill, renderSubSpeedPill } = await import('../../desktop/modules/subagent/pills.mjs');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/c/conv-sub-1' });
  const doc = dom.window.document, keys = ['document', 'window', 'location'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.document = doc; globalThis.window = dom.window;
  globalThis.location = dom.window.location;
  try {
    const ctxEl = doc.createElement('span'); renderSubCtxPill(ctxEl, { contextTokens: 0, maxContextTokens: 0, pct: 0 });
    equal(ctxEl.getAttribute('data-agy-has-ratio'), null); equal(ctxEl.getAttribute('data-agy-ctx-tier'), 'cool');
    equal(ctxEl.querySelector('.agy-sub-ctx-full'), null); renderSubCtxPill(ctxEl, { contextTokens: 24000, maxContextTokens: 200000, pct: 12 });
    equal(ctxEl.getAttribute('data-agy-has-ratio'), 'true'); equal(ctxEl.querySelector('.agy-sub-ctx-full')?.textContent, '24.0k / 200.0k');
    const spdEl = doc.createElement('span'); renderSubSpeedPill(spdEl, { tps: null, ttft: 2.4, isHold: false, running: false }); equal(spdEl.hidden, false);
    equal(spdEl.getAttribute('data-has-spd-num'), '0'); renderSubSpeedPill(spdEl, { tps: null, ttft: null, running: false }); equal(spdEl.hidden, true);
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('core/runtime.js never detaches #ag-live-metrics-pill or resurrects __ag_metrics_ro under Studio footer', async () => {
  const runtimeSrc = readFileSync(join(REPO, 'core', 'runtime.js'), 'utf8'), cid1 = '11111111-2222-3333-4444-555555555555';
  const cid2 = '22222222-3333-4444-5555-666666666666';
  const dom = new JSDOM(`<!doctype html><html><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="surface-composer-card">
          <div class="agy-composer-footer" data-agy-has-row2="true">
            <div class="left-group">
              <button type="button">+</button>
              <div id="opus-chip">Opus Review</div>
              <button id="ag-claude-ctx-ring" type="button">410.2k / 512k</button>
              <div id="agy-autonomy-pill">Auto</div>
            </div>
            <div class="right-group">
              <button data-testid="send-button" type="button">Send</button>
            </div>
          </div>
        </div>
      </div>
    </body></html>`, {
    url: `https://127.0.0.1/c/${cid1}`, runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const doc = window.document;
  let roCount = 0;
  let roDisconnects = 0;
  window.ResizeObserver = class MockResizeObserver {
    constructor() { roCount += 1; }
    observe() {}
    unobserve() {}
    disconnect() { roDisconnects += 1; }
  };
  const footer = doc.querySelector('.agy-composer-footer'), leftGroup = footer.children[0], rightGroup = footer.children[1];
  const cardParent = footer.parentElement; Object.defineProperty(footer, 'clientWidth', { value: 740, configurable: true });
  Object.defineProperty(rightGroup, 'offsetWidth', { value: 140, configurable: true });
  for (const ch of leftGroup.children) {
    Object.defineProperty(ch, 'offsetWidth', { value: 150, configurable: true }); Object.defineProperty(ch, 'scrollWidth', { value: 150, configurable: true });
  }
  try {
    const payload = { version: 'anti-claude-test', platform: 'darwin', enabled: true, modules: { i18n: false, metrics: true, zoomShortcuts: false,
      customCss: false, customJs: true }, themeVars: {}, darkThemeVars: {}, cssText: '', customCss: '', dict: {} };
    window.eval(desktopScript(runtimeSrc, payload)); equal(roCount, 0);
    const origEnsure = window.__agyStudio.ensureMetricsPill, originalPill = origEnsure();
    window.__agyStudio.renderMetrics({ cascadeId: cid1, hasData: true, metrics: { displayTps: 228, useStream: true, ttft: 4.9 }, tooltipHtml: '' });
    window.history.pushState({}, '', `/c/${cid2}`); window.__agyStudio.checkRoute();
    window.__agyStudio.renderMetrics({ cascadeId: cid2, hasData: true, metrics: { displayTps: 228, useStream: true, ttft: 4.9 }, tooltipHtml: '' });
    const pill = doc.getElementById('ag-live-metrics-pill'); assert.ok(pill); equal(pill, originalPill); match(pill.textContent, /228 tok\/s/);
    equal(pill.parentElement, leftGroup); equal(pill.getAttribute('data-ag-row-mode'), 'middle'); equal(footer.getAttribute('data-ag-row-mode'), 'middle');
    equal(roCount, 0); footer.removeAttribute('data-agy-has-row2'); origEnsure(true, true); equal(pill.getAttribute('data-ag-row-mode'), 'bottom');
    equal(footer.getAttribute('data-ag-row-mode'), 'bottom'); equal(pill.parentElement, cardParent); equal(footer.nextElementSibling, pill); equal(roCount, 1);
    footer.setAttribute('data-agy-has-row2', 'true'); origEnsure(false, false); equal(roDisconnects, 1); equal(pill.parentElement, leftGroup);
    equal(pill.getAttribute('data-ag-row-mode'), 'middle'); equal(footer.getAttribute('data-ag-row-mode'), 'middle');
  } finally {
    if (Array.isArray(window.__ag_cleanup_fns)) { for (const fn of window.__ag_cleanup_fns.splice(0)) { try { fn(); } catch {} } }
    dom.window.close();
  }
});

test('footer-unified re-adopts #ag-live-metrics-pill from any direct sibling under footer.parentElement', async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="surface-composer-card">
          <div class="agy-composer-footer">
            <div><button type="button">+</button></div>
            <div><button data-testid="send-button" type="button">Send</button></div>
          </div>
          <div id="stray-spacer"></div>
          <div id="ag-live-metrics-pill" data-ag-row-mode="bottom"><span id="ag-live-metrics-text"></span></div>
        </div>
      </div>
    </body></html>`, {
    url: 'http://127.0.0.1/c/conv-readopt' });
  const doc = dom.window.document, keys = ['document', 'window', 'location'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); globalThis.document = doc; globalThis.window = dom.window;
  globalThis.location = dom.window.location;
  try {
    const footer = doc.querySelector('.agy-composer-footer'), leftGroup = footer.children[0];
    const pill = doc.getElementById('ag-live-metrics-pill');
    footer.getBoundingClientRect = () => ({ width: 640, height: 64, top: 0, left: 0, right: 640, bottom: 64 }); notEqual(footer.nextElementSibling, pill);
    const rt = createFooterUnifiedRuntime(); rt.sync(); equal(pill.parentElement, leftGroup); equal(pill.getAttribute('data-ag-row-mode'), 'middle');
    equal(footer.getAttribute('data-ag-row-mode'), 'middle'); equal(footer.getAttribute('data-agy-dock-tier'), 'full'); rt.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('UI: renderSubTaskPill, speed pill llmRunning isolation, parent subagent-node highlight/restore', async () => {
  const { fmtElapsed, renderSubSpeedPill, renderSubTaskPill } = await import('../../desktop/modules/subagent/pills.mjs');
  equal(fmtElapsed(45_000), '0:45'); equal(fmtElapsed(3665_000), '1:01:05');
  const dom = new JSDOM(`<!doctype html><html><body>
      <div data-testid="subagent-tab-composer">
        <div class="agy-composer-footer">
          <div id="sub-left"><button type="button">+</button><button id="native-chip" type="button">Sub</button></div>
        </div>
      </div>
      <button id="node-bg" data-testid="subagent-node" title="Original BG Title" type="button"></button>
      <button id="node-stale" data-testid="subagent-node" type="button"></button>
    </body></html>`, {
    url: 'http://127.0.0.1/c/parent-1?tab=subagent_convo__sub-bg', pretendToBeVisual: true });
  const keys = ['window', 'document', 'location', 'CustomEvent', 'Event', 'Node', 'Element', 'HTMLElement', 'requestAnimationFrame', 'cancelAnimationFrame'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) {
    const v = dom.window[k];
    if (v !== undefined) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  const origNow = Date.now;
  let fakeNow = 1_760_000_000_000; Date.now = () => fakeNow;
  try {
    const doc = dom.window.document, taskEl = doc.createElement('span'); renderSubTaskPill(taskEl, { activeBgCount: 0, state: 'done', bgTasks: [] });
    equal(taskEl.hidden, true);
    renderSubTaskPill(taskEl, { activeBgCount: 1, state: 'bg-running', silentMs: 12_000, bgTasks: [{ detail: 'npm test', elapsedMs: 45_000, silentMs: 12_000,
      isStale: false }] });
    equal(taskEl.hidden, false); equal(taskEl.getAttribute('data-agy-task-state'), 'running'); equal(taskEl.querySelector('.agy-sub-task-cnt'), null);
    equal(taskEl.querySelector('.agy-sub-task-time')?.textContent, '0:45'); match(taskEl.title, /npm test.*Elapsed 0:45.*Silent 0:12/);
    renderSubTaskPill(taskEl, { activeBgCount: 2, state: 'stale', silentMs: 240_000, bgTasks: [{ detail: 'pytest -q', elapsedMs: 310_000, silentMs: 240_000,
      isStale: true }] });
    equal(taskEl.getAttribute('data-agy-task-state'), 'stale'); equal(taskEl.querySelector('.agy-sub-task-cnt')?.textContent, '2');
    equal(taskEl.querySelector('.agy-sub-task-time')?.textContent, '5:10'); equal(taskEl.querySelector('.agy-sub-task-ico')?.textContent, '⚠');
    const spdEl = doc.createElement('span'); renderSubSpeedPill(spdEl, { tps: 45, ttft: 1.1, running: true, llmRunning: false });
    equal(spdEl.getAttribute('data-agy-motion'), 'idle');
    const subLeft = doc.getElementById('sub-left'), nativeChip = doc.getElementById('native-chip');
    const parentNodeBg = doc.getElementById('node-bg'), parentNodeStale = doc.getElementById('node-stale');
    parentNodeBg.__reactFiber$test = { memoizedProps: { conversationId: 'sub-bg' } };
    parentNodeStale.__reactFiber$test = { memoizedProps: { cascadeId: 'sub-stale' } };
    let subBgState = 'bg-running';
    dom.window.__agProjectCall = async (_act, payload) => {
      if (payload.cascadeId === 'sub-bg') {
        return { ok: true, hasData: true, modelName: 'Gemini 4 Flash', running: subBgState === 'bg-running', llmRunning: false, state: subBgState,
          activeBgCount: subBgState === 'bg-running' ? 1 : 0, silentMs: subBgState === 'bg-running' ? 8000 : 0, bgTasks: subBgState === 'bg-running' ? [{
          detail: 'cargo test', elapsedMs: 65_000, silentMs: 8000, isStale: false }] : [] };
      }
      if (payload.cascadeId === 'sub-stale') {
        return { ok: true, hasData: true, modelName: 'Gemini 4 Flash', running: false, llmRunning: false, state: 'stale', activeBgCount: 1, silentMs: 240_000,
          bgTasks: [{ detail: 'pytest -q', elapsedMs: 300_000, silentMs: 240_000, isStale: true }] };
      }
      return { ok: false };
    };
    const rt = createSubagentFooterRuntime({ motionThemes, shortenModelName, shortenEffortBadge }); rt.sync(); await new Promise((r) => setTimeout(r, 20));
    equal(nativeChip.getAttribute('data-agy-sub-state'), 'bg-running');
    const mountedTaskPill = subLeft.querySelector('[data-agy-sub-pill="task"]'); assert.ok(mountedTaskPill && mountedTaskPill.hidden === false);
    equal(mountedTaskPill.getAttribute('data-maga-own'), '1'); equal(parentNodeBg.getAttribute('data-agy-sub-node-state'), 'bg-running');
    equal(parentNodeBg.getAttribute('data-agy-orig-title'), 'Original BG Title'); match(parentNodeBg.getAttribute('title'), /running \(1:05\) · cargo test/);
    equal(parentNodeStale.getAttribute('data-agy-sub-node-state'), 'stale'); equal(parentNodeStale.getAttribute('data-agy-orig-title'), '');
    match(parentNodeStale.getAttribute('title'), /silent 4m · pytest -q/); subBgState = 'done'; fakeNow += 2500; rt.sync();
    await new Promise((r) => setTimeout(r, 20)); equal(parentNodeBg.hasAttribute('data-agy-sub-node-state'), false);
    equal(parentNodeBg.getAttribute('title'), 'Original BG Title'); equal(parentNodeBg.hasAttribute('data-agy-orig-title'), false);
    equal(mountedTaskPill.hidden, true); rt.dispose();
    for (const [input, expected] of [['data-agy-sub-node-state', false], ['title', false], ['data-agy-orig-title', false]]) equal(parentNodeStale.hasAttribute(
      input), expected);
  } finally {
    Date.now = origNow;
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('step-stream: running tool group exemption, data-maga-user-collapsed lock & subagent-tab-composer running orbit', async () => {
  const { createStepStreamModule } = await import('../../desktop/modules/step-stream.mjs');
  const dom = new JSDOM(`<!doctype html><html><body>
      <div id="main-pane">
        <div id="antigravity.agentSidePanelInputBox"></div>
        <div data-testid="agent-response">
          <div>
            <button id="tg-run" type="button" data-testid="tool-group-collapsible" aria-expanded="true">Running tool</button>
            <div id="tg-run-panel"><div>stdout</div></div>
          </div>
          <div>
            <button id="tg-run-user" type="button" data-testid="tool-group-collapsible" aria-expanded="true">Running user tool</button>
            <div id="tg-run-user-panel"><div>stdout</div></div>
          </div>
          <div>
            <button id="tg-wait" type="button" data-testid="tool-group-collapsible" aria-expanded="true">Waiting approval</button>
            <div id="tg-wait-panel"><button data-testid="accept-btn" type="button">Allow</button></div>
          </div>
        </div>
      </div>
      <div id="sub-pane" data-testid="subagent-tab-conversation">
        <div data-testid="agent-response">
          <div data-step-rows="true">
            <div data-step-index="1">
              <button id="sub-running-step" type="button" data-testid="tool-group-collapsible" aria-expanded="false">
                <span>Running pytest</span><svg></svg>
              </button>
            </div>
          </div>
        </div>
        <div id="sub-composer-shell">
          <div data-testid="subagent-tab-composer"></div>
          <button id="sub-cancel-btn" data-testid="input-cancel-button" type="button">Stop</button>
        </div>
      </div>
    </body></html>`, {
    url: 'http://127.0.0.1/c/main-1', pretendToBeVisual: true });
  const keys = ['window', 'document', 'location', 'CustomEvent', 'Event', 'Node', 'Element'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) { Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true }); }
  let mod = null;
  try {
    const doc = dom.window.document, tgRun = doc.getElementById('tg-run'), tgRunUser = doc.getElementById('tg-run-user');
    const tgWait = doc.getElementById('tg-wait'), subStep = doc.getElementById('sub-running-step');
    const toggleExpand = (btn) => {
      const next = btn.getAttribute('aria-expanded') === 'true' ? 'false' : 'true'; btn.setAttribute('aria-expanded', next);
    };
    tgRun.addEventListener('click', () => toggleExpand(tgRun)); tgRunUser.addEventListener('click', () => toggleExpand(tgRunUser));
    tgWait.addEventListener('click', () => toggleExpand(tgWait));
    const stepsHolder = { steps: [{ status: 2 }] }; tgRun.__reactFiber$test = { memoizedProps: stepsHolder };
    tgRunUser.__reactFiber$test = { memoizedProps: { steps: [{ status: 2 }] } };
    mod = createStepStreamModule({ FEAT: { stepUnfold: true, collapseAnim: false, runningTimer: true, codeFold: false }, L: (_zh, en) => en,
      frame: (fn) => setTimeout(fn, 0), isTrustedClick: (e) => Boolean(e && e.__testTrusted), state: { disposed: false },
      setLeafText: (el, txt) => { if (el.textContent !== txt) el.textContent = txt; }, syncAttrTargetSet: (attr, nextSet) => {
      doc.querySelectorAll(`[${attr}]`).forEach((el) => { if (!nextSet.has(el)) el.removeAttribute(attr); });
      for (const el of nextSet) el.setAttribute(attr, '1');
    } });
    mod.sync(); equal(tgRun.getAttribute('aria-expanded'), 'true'); equal(tgRunUser.getAttribute('aria-expanded'), 'true');
    const userCollapseRunning = new dom.window.Event('click', { bubbles: true }); userCollapseRunning.__testTrusted = true;
    tgRunUser.dispatchEvent(userCollapseRunning); equal(tgRunUser.getAttribute('aria-expanded'), 'false');
    equal(tgRunUser.getAttribute('data-maga-user-collapsed'), '1'); mod.sync(); mod.reconcileToolGroupButtons(doc);
    equal(tgRunUser.getAttribute('aria-expanded'), 'false'); equal(subStep.getAttribute('data-maga-running'), '1');
    assert.ok(subStep.querySelector('.ag-orbit-dots')); assert.ok(subStep.querySelector('.ag-elapsed-timer')); stepsHolder.steps = [{ status: 3 }]; mod.sync();
    equal(tgRun.getAttribute('aria-expanded'), 'false');
    const trustedClick = new dom.window.Event('click', { bubbles: true }); trustedClick.__testTrusted = true; tgWait.dispatchEvent(trustedClick);
    equal(tgWait.getAttribute('data-maga-user-collapsed'), '1'); equal(tgWait.getAttribute('aria-expanded'), 'false'); mod.reconcileToolGroupButtons(doc);
    equal(tgWait.getAttribute('aria-expanded'), 'false');
    const expandClick = new dom.window.Event('click', { bubbles: true }); expandClick.__testTrusted = true; tgWait.dispatchEvent(expandClick);
    equal(tgWait.hasAttribute('data-maga-user-collapsed'), false); mod.dispose(); mod = null; equal(doc.querySelector('[data-maga-user-collapsed]'), null);
  } finally {
    try { mod?.dispose(); } catch {}
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc); else delete globalThis[k];
    }
    dom.window.close();
  }
});
