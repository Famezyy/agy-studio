import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import { createStudioPrefsRuntime } from '../../studio/modules/studio-prefs.mjs';
import { createStudioSettingsRuntime } from '../../studio/modules/studio-settings.mjs';
import {
  handleRemoteSettingsClick,
  handleRemoteSettingsInput,
  stopRemotePairingTimer,
} from '../../studio/modules/settings/remote-events.mjs';
import { renderL2Remote } from '../../studio/modules/settings/remote-view.mjs';
import {
  handleUpdateSettingsClick,
  loadStudioVersionInfoIfNeeded,
  startUpdateStatusPolling,
  stopUpdateStatusPolling,
} from '../../studio/modules/settings/update-events.mjs';
import { renderL3AutoCompact, renderL3OpusGate } from '../../studio/modules/settings/views-autonomy.mjs';
import { renderL2Workspace } from '../../studio/modules/settings/views-workspace.mjs';
import { DEFAULT_STUDIO_PREFS } from '../../studio/shared/prefs-schema.mjs';
import { createSettingsHostModule } from '../../user/src/modules/settings-host.mjs';

const GLOBALS = ['window', 'document', 'location', 'localStorage', 'navigator', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'Element', 'HTMLElement'];

function withDom(html, { url = 'http://127.0.0.1/c/conv-settings-1', rpc = async () => ({ ok: true }) } = {}) {
  const dom = new JSDOM(html, { url });
  const prev = new Map(GLOBALS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of GLOBALS) {
    if (k in dom.window) {
      Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
    }
  }
  dom.window.__agProjectCall = rpc;
  return {
    dom,
    doc: dom.window.document,
    cleanup() {
      for (const [k, desc] of prev.entries()) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete globalThis[k];
      }
      dom.window.close();
    },
  };
}

const flush = async (n = 6) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};

test('Native settings host removal and recreation disposes stale root and wipes transient API credentials', async () => {
  const mountNativeSettingsHost = (doc) => {
    const splitRoot = doc.createElement('div');
    splitRoot.setAttribute('data-split-root', 'true');
    const sidebar = doc.createElement('div');
    sidebar.setAttribute('data-testid', 'settings-sidebar');
    const itemWrap = doc.createElement('div');
    const anchorBtn = doc.createElement('button');
    anchorBtn.type = 'button';
    anchorBtn.setAttribute('data-testid', 'settings-nav-item-Appearance');
    anchorBtn.textContent = 'Appearance';
    itemWrap.appendChild(anchorBtn);
    sidebar.appendChild(itemWrap);
    const rightOuter = doc.createElement('div');
    const rightContent = doc.createElement('div');
    rightOuter.appendChild(rightContent);
    splitRoot.append(sidebar, rightOuter);
    doc.body.appendChild(splitRoot);
  };

  const env = withDom('<!doctype html><html data-ag-ux-lang="en"><body></body></html>', {
    rpc: async (action) => {
      if (action === 'project.suggestionsConfig.get') {
        return {
          ok: true,
          enabled: true,
          autoRefresh: true,
          model: 'gemini-3.8-flash',
          baseUrl: 'https://generativelanguage.googleapis.com',
          hasApiKey: false,
          apiKeySource: 'none',
        };
      }
      return { ok: true };
    },
  });
  const { doc } = env;
  const prevRafDesc = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  globalThis.requestAnimationFrame = (cb) => {
    cb();
    return 0;
  };
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });
  const settingsHost = createSettingsHostModule({
    FEAT: { i18n: false },
    L: (_zh, en) => en,
    state: { disposed: false },
    syncAttrTargetSet: () => {},
    setLeafText: (el, s) => {
      if (el) el.textContent = String(s);
    },
    scheduleSync: () => rt.sync(),
  });

  try {
    // 1. Mount native Settings host, open AGY Studio pane, navigate to workspace-ai-suggestions & type unsaved apiKey
    mountNativeSettingsHost(doc);
    settingsHost.reconcileSettingsPanel();
    rt.sync();
    doc.querySelector('#ag-claude-ux-settings-nav [data-testid="settings-nav-item-ClaudeUX"]').click();
    rt.sync();
    await flush();

    const oldPanel = doc.getElementById('ag-claude-ux-settings-panel');
    const oldRoot = oldPanel?.querySelector('#agy-maga-settings-root');
    assert.ok(oldRoot, 'embedded native settings root must mount');
    assert.equal(typeof oldRoot.__agyMsDispose, 'function');

    let disposeCalls = 0;
    const origDispose = oldRoot.__agyMsDispose;
    oldRoot.__agyMsDispose = () => {
      disposeCalls += 1;
      origDispose();
    };

    rt.pushView('workspace');
    rt.pushView('workspace-ai-suggestions');
    await flush();
    const oldKeyInput = oldRoot.querySelector('[data-ms-ai-input="apiKey"]');
    assert.ok(oldKeyInput, 'workspace-ai-suggestions apiKey input must exist');
    oldKeyInput.value = 'AIza-unsaved-native-secret-123';
    oldKeyInput.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    assert.equal(oldKeyInput.value, 'AIza-unsaved-native-secret-123');

    // 2. Remove the native host, reconcile & sync -> stale root disposed + old detached input wiped
    doc.body.replaceChildren();
    settingsHost.reconcileSettingsPanel();
    rt.sync();
    await flush();

    assert.equal(disposeCalls, 1, 'old root __agyMsDispose must be called on native host removal');
    assert.equal(oldRoot.__agyMsDispose, null, 'old root __agyMsDispose must be cleared after disposal');
    assert.equal(oldKeyInput.value, '', 'old detached apiKey input value must be wiped');

    // 3. Recreate & reopen native host -> recreated workspace-ai-suggestions input must be empty
    mountNativeSettingsHost(doc);
    settingsHost.reconcileSettingsPanel();
    doc.querySelector('#ag-claude-ux-settings-nav [data-testid="settings-nav-item-ClaudeUX"]').click();
    rt.sync();
    await flush();

    const newPanel = doc.getElementById('ag-claude-ux-settings-panel');
    const newRoot = newPanel?.querySelector('#agy-maga-settings-root');
    assert.ok(newRoot && newRoot !== oldRoot, 'recreated native host must mount a fresh settings root');
    const newKeyInput = newRoot.querySelector('[data-ms-ai-input="apiKey"]');
    assert.ok(newKeyInput && newKeyInput !== oldKeyInput, 'recreated workspace-ai-suggestions apiKey input must mount');
    assert.equal(newKeyInput.value, '', 'no plaintext API key may leak across close/reopen');
  } finally {
    if (prevRafDesc) Object.defineProperty(globalThis, 'requestAnimationFrame', prevRafDesc);
    else delete globalThis.requestAnimationFrame;
    settingsHost.detachSettingsPanel();
    rt.dispose();
    studioPrefs.dispose();
    env.cleanup();
  }
});

test('Delayed remote pairing RPC after role/TTL switch is discarded and revokes superseded daemon pairing code', async () => {
  const pairingCalls = [];
  let resolveDelayedPair = null;
  const env = withDom('<!doctype html><html><body><div id="rem-root"></div></body></html>', {
    rpc: async (action, payload) => {
      if (action === 'remote.pairing.create') {
        pairingCalls.push(JSON.parse(JSON.stringify(payload || {})));
        if (payload?.clear === true) return { ok: true, cleared: true };
        return new Promise((resolve) => {
          resolveDelayedPair = resolve;
        });
      }
      return { ok: true };
    },
  });

  const { doc } = env;
  const root = doc.getElementById('rem-root');
  const state = {
    remoteStatus: {
      ok: true,
      config: {
        enabled: true,
        port: 18791,
        transport: 'loopback',
        allowedHosts: ['127.0.0.1', 'localhost'],
        allowedOrigins: [],
        allowLocalPairingWithoutEdge: true,
        androidIncludeUaTag: false,
        androidUaTag: '',
      },
      gateway: { running: true, port: 18791, healthStatus: 'ok' },
      hostCount: 1,
      activeDeviceCount: 0,
      devices: [],
    },
    remotePairRole: 'steer',
    remotePairTtl: 120,
    remotePairing: null,
  };
  const toasts = [];
  const L = (_zh, en) => en;
  const render = () => {
    root.replaceChildren(renderL2Remote(state, { L, doc }));
  };
  const ctx = {
    state,
    renderActiveHost: () => render(),
    flashToast: (_zh, en, tone = 'ok') => toasts.push({ text: en, tone }),
  };

  try {
    render();

    // 1. Start pairing RPC with role='steer', switch to 'observe' before it resolves
    const pairPromise = handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx);
    assert.equal(state.remotePairPending, true);
    assert.equal(pairingCalls.length, 1);
    assert.deepEqual(pairingCalls[0], { role: 'steer', ttlSec: 120 });
    assert.equal(typeof resolveDelayedPair, 'function');

    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="observe"]'), root, ctx);
    assert.equal(state.remotePairRole, 'observe');
    assert.equal(state.remotePairPending, false);
    assert.equal(state.remotePairing, null);
    assert.deepEqual(pairingCalls.at(-1), { clear: true }, 'switching role while pairing is pending revokes daemon code');
    const callsBeforeResolve = pairingCalls.length;

    // 2. Resolve delayed steer RPC with ok: true -> state stays null, no QR SVG, and daemon revocation runs again
    resolveDelayedPair({
      ok: true,
      role: 'steer',
      code: 'DUMMY',
      pairingUrl: 'http://127.0.0.1:18791/#pair=DUMMY',
      expiresAt: Date.now() + 120_000,
    });
    await pairPromise;
    await flush();

    assert.equal(state.remotePairing, null, 'superseded delayed pairing response must keep state.remotePairing null');
    assert.equal(root.querySelector('.agy-ms-remote-qr-box svg'), null, 'superseded delayed pairing must render no QR SVG');
    assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null);
    assert.equal(pairingCalls.length, callsBeforeResolve + 1, 'late ok pairing response must immediately send scoped { clear: true, code }');
    assert.deepEqual(pairingCalls.at(-1), { clear: true, code: 'DUMMY' });
    assert.equal(toasts.length, 0, 'superseded pairing must not flash a ready toast');

    // 3. Delayed pairing after TTL change is also discarded and revoked
    resolveDelayedPair = null;
    const ttlPairPromise = handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx);
    assert.deepEqual(pairingCalls.at(-1), { role: 'observe', ttlSec: 120 });
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-ttl="300"]'), root, ctx);
    assert.equal(state.remotePairTtl, 300);
    assert.deepEqual(pairingCalls.at(-1), { clear: true });
    const callsBeforeTtlResolve = pairingCalls.length;

    resolveDelayedPair({
      ok: true,
      role: 'observe',
      code: 'DUMMY-TTL',
      pairingUrl: 'http://127.0.0.1:18791/#pair=DUMMY-TTL',
      expiresAt: Date.now() + 120_000,
    });
    await ttlPairPromise;
    await flush();

    assert.equal(state.remotePairing, null, 'TTL-superseded delayed pairing must stay null');
    assert.equal(root.querySelector('.agy-ms-remote-qr-box svg'), null);
    assert.equal(pairingCalls.length, callsBeforeTtlResolve + 1);
    assert.deepEqual(pairingCalls.at(-1), { clear: true, code: 'DUMMY-TTL' });
  } finally {
    stopRemotePairingTimer(state);
    env.cleanup();
  }
});

test('Remote save-config & gateway toggle revoke active pairing, and delayed steer response preserves replacement observe QR', async () => {
  const pairingCalls = [];
  const savedConfigs = [];
  const pendingPairResolvers = [];
  let nextImmediatePair = null;
  let remoteCfg = {
    enabled: true,
    port: 18791,
    transport: 'loopback',
    allowedHosts: ['127.0.0.1', 'localhost'],
    allowedOrigins: [],
    allowLocalPairingWithoutEdge: true,
    androidIncludeUaTag: false,
    androidUaTag: '',
  };
  const env = withDom('<!doctype html><html><body><div id="rem-root"></div></body></html>', {
    rpc: async (action, payload) => {
      if (action === 'remote.config.save') {
        savedConfigs.push(JSON.parse(JSON.stringify(payload || {})));
        remoteCfg = { ...remoteCfg, ...(payload || {}) };
        return {
          ok: true,
          config: { ...remoteCfg },
          gateway: { running: remoteCfg.enabled, port: remoteCfg.port, healthStatus: remoteCfg.enabled ? 'ok' : 'off' },
          hostCount: 1,
          activeDeviceCount: 0,
          devices: [],
        };
      }
      if (action === 'remote.pairing.create') {
        pairingCalls.push(JSON.parse(JSON.stringify(payload || {})));
        if (payload?.clear === true) return { ok: true, cleared: true };
        if (nextImmediatePair) {
          const resp = nextImmediatePair;
          nextImmediatePair = null;
          return resp;
        }
        return new Promise((resolve) => {
          pendingPairResolvers.push(resolve);
        });
      }
      return { ok: true };
    },
  });

  const { doc } = env;
  const root = doc.getElementById('rem-root');
  const state = {
    remoteStatus: {
      ok: true,
      config: { ...remoteCfg },
      gateway: { running: true, port: 18791, healthStatus: 'ok' },
      hostCount: 1,
      activeDeviceCount: 0,
      devices: [],
    },
    remotePairRole: 'steer',
    remotePairTtl: 120,
    remotePairing: null,
  };
  const toasts = [];
  const L = (_zh, en) => en;
  const render = () => {
    root.replaceChildren(renderL2Remote(state, { L, doc }));
  };
  const ctx = {
    state,
    renderActiveHost: () => render(),
    flashToast: (_zh, en, tone = 'ok') => toasts.push({ text: en, tone }),
  };

  try {
    render();

    // 1. Active steer QR -> save-config revokes daemon pairing -> downgrade to observe keeps QR cleared
    nextImmediatePair = {
      ok: true,
      role: 'steer',
      code: 'STEER-SAVE',
      pairingUrl: 'http://127.0.0.1:18791/#pair=STEER-SAVE',
      expiresAt: Date.now() + 120_000,
    };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx);
    assert.equal(state.remotePairing?.code, 'STEER-SAVE');
    assert.ok(root.querySelector('.agy-ms-remote-qr-box svg'));

    const pairCallsBeforeSave = pairingCalls.length;
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="save-config"]'), root, ctx);
    await flush();
    assert.equal(savedConfigs.length, 1);
    assert.equal(state.remotePairing, null, 'save-config must clear active pairing');
    assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null);
    assert.equal(pairingCalls.length, pairCallsBeforeSave + 1, 'save-config must revoke active daemon pairing');
    assert.deepEqual(pairingCalls.at(-1), { clear: true });

    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="observe"]'), root, ctx);
    assert.equal(state.remotePairRole, 'observe');
    assert.equal(state.remotePairing, null);

    // 2. Gateway toggle off and on both revoke active pairing
    nextImmediatePair = {
      ok: true,
      role: 'observe',
      code: 'OBS-TOGGLE-OFF',
      pairingUrl: 'http://127.0.0.1:18791/#pair=OBS-TOGGLE-OFF',
      expiresAt: Date.now() + 120_000,
    };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx);
    assert.equal(state.remotePairing?.code, 'OBS-TOGGLE-OFF');
    const pairCallsBeforeOff = pairingCalls.length;
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-toggle="enabled"]'), root, ctx);
    await flush();
    assert.equal(state.remoteStatus.config.enabled, false);
    assert.equal(state.remotePairing, null, 'toggling gateway off must clear active pairing');
    assert.equal(pairingCalls.length, pairCallsBeforeOff + 1);
    assert.deepEqual(pairingCalls.at(-1), { clear: true });

    nextImmediatePair = {
      ok: true,
      role: 'observe',
      code: 'OBS-TOGGLE-ON',
      pairingUrl: 'http://127.0.0.1:18791/#pair=OBS-TOGGLE-ON',
      expiresAt: Date.now() + 120_000,
    };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx);
    assert.equal(state.remotePairing?.code, 'OBS-TOGGLE-ON');
    const pairCallsBeforeOn = pairingCalls.length;
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-toggle="enabled"]'), root, ctx);
    await flush();
    assert.equal(state.remoteStatus.config.enabled, true);
    assert.equal(state.remotePairing, null, 'toggling gateway on must clear active pairing');
    assert.equal(pairingCalls.length, pairCallsBeforeOn + 1);
    assert.deepEqual(pairingCalls.at(-1), { clear: true });

    // 3. Delayed steer pair -> switch to observe -> generate replacement OBS_NEW -> resolve delayed STEER_OLD
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="steer"]'), root, ctx);
    const delayedSteerPromise = handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx);
    assert.equal(state.remotePairPending, true);
    assert.equal(pendingPairResolvers.length, 1);
    const resolveSteerOld = pendingPairResolvers.shift();

    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="observe"]'), root, ctx);
    assert.equal(state.remotePairRole, 'observe');
    assert.deepEqual(pairingCalls.at(-1), { clear: true });

    nextImmediatePair = {
      ok: true,
      role: 'observe',
      code: 'OBS_NEW',
      pairingUrl: 'http://127.0.0.1:18791/#pair=OBS_NEW',
      expiresAt: Date.now() + 120_000,
    };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx);
    assert.equal(state.remotePairing?.code, 'OBS_NEW');
    assert.equal(root.querySelector('.agy-ms-remote-qr-code')?.textContent, 'OBS_NEW');
    assert.ok(root.querySelector('.agy-ms-remote-qr-box svg'));

    const callsBeforeSteerResolves = pairingCalls.length;
    resolveSteerOld({
      ok: true,
      role: 'steer',
      code: 'STEER_OLD',
      pairingUrl: 'http://127.0.0.1:18791/#pair=STEER_OLD',
      expiresAt: Date.now() + 120_000,
    });
    await delayedSteerPromise;
    await flush();

    assert.equal(state.remotePairing?.code, 'OBS_NEW', 'replacement observe QR must remain active in state');
    assert.equal(state.remotePairing?.role, 'observe');
    assert.ok(root.querySelector('.agy-ms-remote-qr-box svg'), 'replacement observe QR SVG must remain rendered');
    assert.equal(root.querySelector('.agy-ms-remote-qr-code')?.textContent, 'OBS_NEW');
    assert.equal(pairingCalls.length, callsBeforeSteerResolves + 1);
    assert.deepEqual(pairingCalls.at(-1), { clear: true, code: 'STEER_OLD' }, 'late stale revocation must be scoped to STEER_OLD');
  } finally {
    stopRemotePairingTimer(state);
    env.cleanup();
  }
});

test('Removing native panel before openDrawer, Escape popView, and stale ai-sugg-test across panel replacement wipe secrets & stay isolated', async () => {
  let resolveOldTest = null;
  const env = withDom(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div id="ag-claude-ux-settings-panel"></div>
    </body></html>`,
    {
      rpc: async (action) => {
        if (action === 'project.suggestionsConfig.get') {
          return {
            ok: true,
            enabled: true,
            autoRefresh: true,
            model: 'gemini-3.8-flash',
            baseUrl: 'https://generativelanguage.googleapis.com',
            hasApiKey: false,
            apiKeySource: 'none',
          };
        }
        if (action === 'project.suggestionsConfig.test') {
          return new Promise((resolve) => {
            resolveOldTest = resolve;
          });
        }
        return { ok: true };
      },
    }
  );
  const { doc } = env;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });

  try {
    // 1. P1 #3: Native panel removed -> immediately openDrawer() WITHOUT rt.sync()
    rt.sync();
    const oldPanel = doc.getElementById('ag-claude-ux-settings-panel');
    const oldRoot = oldPanel.querySelector('#agy-maga-settings-root');
    assert.ok(oldRoot);
    let disposeCalls = 0;
    const origDispose = oldRoot.__agyMsDispose;
    oldRoot.__agyMsDispose = () => {
      disposeCalls += 1;
      origDispose();
    };

    rt.pushView('workspace');
    rt.pushView('workspace-ai-suggestions');
    await flush();
    const oldKeyInput = oldRoot.querySelector('[data-ms-ai-input="apiKey"]');
    oldKeyInput.value = 'AIza-removed-before-drawer';
    oldKeyInput.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));

    oldPanel.remove();
    rt.openDrawer();
    await flush();

    assert.equal(disposeCalls, 1, 'openDrawer must dispose stale mountedPageRoot even without rt.sync()');
    assert.equal(oldRoot.__agyMsDispose, null);
    assert.equal(oldKeyInput.value, '', 'detached apiKey input must be wiped by openDrawer()');
    const drawer = doc.getElementById('agy-maga-settings-drawer');
    rt.pushView('workspace-ai-suggestions');
    await flush();
    const drawerKeyInput = drawer.querySelector('[data-ms-ai-input="apiKey"]');
    assert.equal(drawerKeyInput?.value, '', 'drawer workspace-ai-suggestions apiKey input must start empty');

    // 2. P1 #3: Escape from workspace-ai-suggestions wipes draft on re-entry
    drawerKeyInput.value = 'AIza-escape-draft';
    drawerKeyInput.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    drawerKeyInput.focus();
    drawerKeyInput.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flush();
    assert.equal(rt.isDrawerOpen(), true, 'Escape on nested drawer view pops view instead of closing drawer');
    rt.pushView('workspace-ai-suggestions');
    await flush();
    assert.equal(drawer.querySelector('[data-ms-ai-input="apiKey"]')?.value, '', 'Escape from workspace-ai-suggestions must wipe draft');
    rt.closeDrawer({ restore: false });
    await flush();

    // 3. P1 #4: Pending ai-sugg-test across panel replacement does not disable new button, overwrite new draft, or leak stale status/toast
    const panelA = doc.createElement('div');
    panelA.id = 'ag-claude-ux-settings-panel';
    doc.body.appendChild(panelA);
    rt.sync();
    await flush();

    const keyInputA = panelA.querySelector('[data-ms-ai-input="apiKey"]');
    assert.ok(keyInputA, 'page stack resumes on workspace-ai-suggestions');
    keyInputA.value = 'AIza-inflight-old';
    keyInputA.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    panelA.querySelector('[data-ms-action="ai-sugg-test"]').click();
    await flush();
    assert.equal(typeof resolveOldTest, 'function');
    assert.equal(panelA.querySelector('[data-ms-action="ai-sugg-test"]')?.disabled, true);
    const activeKeyInputA = panelA.querySelector('[data-ms-ai-input="apiKey"]');
    assert.equal(activeKeyInputA?.value, 'AIza-inflight-old');

    panelA.remove();
    const panelB = doc.createElement('div');
    panelB.id = 'ag-claude-ux-settings-panel';
    doc.body.appendChild(panelB);
    rt.sync();
    await flush();

    assert.equal(activeKeyInputA.value, '', 'old detached apiKey input must be wiped on panel replacement');
    const testBtnB = panelB.querySelector('[data-ms-action="ai-sugg-test"]');
    assert.ok(testBtnB);
    assert.equal(testBtnB.disabled, false, 'replacement panel Test Connection button must be enabled');

    const keyInputB = panelB.querySelector('[data-ms-ai-input="apiKey"]');
    keyInputB.value = 'new-draft';
    keyInputB.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));

    resolveOldTest({ ok: true, model: 'gemini-3.8-flash', latencyMs: 42 });
    await flush();

    assert.equal(activeKeyInputA.value, '', 'old detached input must stay empty after stale test resolves');
    assert.equal(panelB.querySelector('[data-ms-ai-input="apiKey"]')?.value, 'new-draft', 'replacement panel draft must stay intact');
    assert.equal(panelB.querySelector('[data-ms-action="ai-sugg-test"]')?.disabled, false);
    assert.doesNotMatch(panelB.querySelector('.agy-ms-status-line')?.textContent || '', /Connected|42ms/, 'stale test result must not leak into replacement status line');
    const toastB = panelB.querySelector('.agy-ms-toast');
    assert.notEqual(toastB?.getAttribute('data-visible'), '1', 'stale test toast must not leak');
    assert.equal(toastB?.textContent || '', '');
  } finally {
    rt.dispose();
    studioPrefs.dispose();
    env.cleanup();
  }
});

test('In-flight ai-sugg-save reconciles after Escape, blocks stale-URL Test Connection while pending, and updates reopened form on completion', async () => {
  const savePayloads = [];
  const testPayloads = [];
  let resolveSave = null;
  const env = withDom(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div id="ag-claude-ux-settings-panel"></div>
    </body></html>`,
    {
      rpc: async (action, payload) => {
        if (action === 'project.suggestionsConfig.get') {
          return {
            ok: true,
            enabled: true,
            autoRefresh: true,
            model: 'gemini-3.8-flash',
            baseUrl: 'https://old.example.com',
            hasApiKey: false,
            apiKeySource: 'none',
          };
        }
        if (action === 'project.suggestionsConfig.save') {
          savePayloads.push(JSON.parse(JSON.stringify(payload || {})));
          return new Promise((resolve) => {
            resolveSave = resolve;
          });
        }
        if (action === 'project.suggestionsConfig.test') {
          testPayloads.push(JSON.parse(JSON.stringify(payload || {})));
          return { ok: true, model: payload?.model || 'gemini-3.8-flash', latencyMs: 18 };
        }
        return { ok: true };
      },
    }
  );
  const { doc } = env;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });

  try {
    rt.sync();
    const panel = doc.getElementById('ag-claude-ux-settings-panel');
    rt.pushView('workspace');
    rt.pushView('workspace-ai-suggestions');
    await flush();

    const baseInp = panel.querySelector('[data-ms-ai-input="baseUrl"]');
    const keyInp = panel.querySelector('[data-ms-ai-input="apiKey"]');
    assert.equal(baseInp?.value, 'https://old.example.com');

    baseInp.value = 'https://new.example.com';
    baseInp.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    keyInp.value = 'AIza-new';
    keyInp.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));

    panel.querySelector('[data-ms-action="ai-sugg-save"]').click();
    await flush();
    assert.equal(savePayloads.length, 1);
    assert.equal(savePayloads[0].baseUrl, 'https://new.example.com');
    assert.equal(savePayloads[0].apiKey, 'AIza-new');
    assert.equal(typeof resolveSave, 'function');

    // Press Escape before save resolves -> pops back to workspace and wipes transient draft
    baseInp.focus();
    baseInp.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flush();
    assert.equal(panel.querySelector('[data-ms-ai-input="baseUrl"]'), null, 'Escape must pop workspace-ai-suggestions');

    // Reopen workspace-ai-suggestions while save is still pending -> Test Connection must be blocked
    rt.pushView('workspace-ai-suggestions');
    await flush();
    assert.equal(panel.querySelector('[data-ms-ai-input="apiKey"]')?.value, '', 'reopened apiKey input must stay empty');
    panel.querySelector('[data-ms-action="ai-sugg-test"]').click();
    await flush();
    assert.equal(testPayloads.length, 0, 'project.suggestionsConfig.test must not fire while save is pending');

    // Resolve deferred save -> reopened baseUrl updates and Test Connection now uses new URL
    resolveSave({
      ok: true,
      enabled: true,
      autoRefresh: true,
      baseUrl: 'https://new.example.com',
      model: 'gemini-3.8-flash',
      hasApiKey: true,
      apiKeySource: 'config',
    });
    await flush();

    assert.equal(
      panel.querySelector('[data-ms-ai-input="baseUrl"]')?.value,
      'https://new.example.com',
      'reopened baseUrl input must update to reconciled saved URL'
    );
    panel.querySelector('[data-ms-action="ai-sugg-test"]').click();
    await flush();
    assert.equal(testPayloads.length, 1);
    assert.equal(testPayloads[0].baseUrl, 'https://new.example.com', 'Test Connection must send updated baseUrl, not stale cached URL');
  } finally {
    rt.dispose();
    studioPrefs.dispose();
    env.cleanup();
  }
});

test('In-flight codex-save-config reconciles into state.codexStatus after Escape so reopening models-codex shows saved model', async () => {
  const savePayloads = [];
  let resolveSave = null;
  let statusCalls = 0;
  const env = withDom(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div id="ag-claude-ux-settings-panel"></div>
    </body></html>`,
    {
      rpc: async (action, payload) => {
        if (action === 'codex.status') {
          statusCalls += 1;
          return {
            ok: true,
            installed: true,
            authenticated: true,
            channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
          };
        }
        if (action === 'codex.config.save') {
          savePayloads.push(JSON.parse(JSON.stringify(payload || {})));
          return new Promise((resolve) => {
            resolveSave = resolve;
          });
        }
        return { ok: true };
      },
    }
  );
  const { doc } = env;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });

  try {
    rt.sync();
    const panel = doc.getElementById('ag-claude-ux-settings-panel');
    rt.pushView('models');
    rt.pushView('models-codex');
    await flush();

    assert.equal(panel.querySelector('[data-ms-codex-model="gpt-6.2-sol"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(panel.querySelector('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'false');

    panel.querySelector('[data-ms-codex-model="gpt-6.2-astra"]').click();
    await flush();
    assert.equal(panel.querySelector('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'true');

    panel.querySelector('[data-ms-action="codex-save-config"]').click();
    await flush();
    assert.equal(savePayloads.length, 1);
    assert.equal(savePayloads[0].model, 'gpt-6.2-astra');
    assert.equal(typeof resolveSave, 'function');

    // Press Escape before save resolves -> pops models-codex and disposes active form
    const astraBtn = panel.querySelector('[data-ms-codex-model="gpt-6.2-astra"]');
    astraBtn.focus();
    astraBtn.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flush();
    assert.equal(panel.querySelector('[data-ms-codex-model="gpt-6.2-astra"]'), null, 'Escape must pop models-codex');

    // Resolve save with updated status -> state.codexStatus reconciles independently of disposed form
    resolveSave({
      ok: true,
      status: {
        ok: true,
        installed: true,
        authenticated: true,
        channel: { authMode: 'oauth', model: 'gpt-6.2-astra', reasoningEffort: 'high' },
      },
    });
    await flush();

    // Reopen models-codex -> saved model must be active (not stale pre-save gpt-6.2-sol)
    rt.pushView('models-codex');
    await flush();
    assert.equal(panel.querySelector('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(panel.querySelector('[data-ms-codex-model="gpt-6.2-sol"]')?.getAttribute('aria-checked'), 'false');
    assert.equal(statusCalls, 1, 'reopening models-codex should use reconciled status without refetching stale status');
  } finally {
    rt.dispose();
    studioPrefs.dispose();
    env.cleanup();
  }
});

test('Reopened workspace-ai-suggestions serializes overlapping toggles and reconciles untouched baseUrl from pending save while preserving clicked model preset', async () => {
  const savePayloads = [];
  const testPayloads = [];
  let resolveSave = null;
  const env = withDom(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div id="ag-claude-ux-settings-panel"></div>
    </body></html>`,
    {
      rpc: async (action, payload) => {
        if (action === 'project.suggestionsConfig.get') {
          return {
            ok: true,
            enabled: true,
            autoRefresh: true,
            model: 'gemini-3.8-flash',
            baseUrl: 'https://old.example.com',
            hasApiKey: false,
            apiKeySource: 'none',
          };
        }
        if (action === 'project.suggestionsConfig.save') {
          savePayloads.push(JSON.parse(JSON.stringify(payload || {})));
          return new Promise((resolve) => {
            resolveSave = resolve;
          });
        }
        if (action === 'project.suggestionsConfig.test') {
          testPayloads.push(JSON.parse(JSON.stringify(payload || {})));
          return { ok: true, model: payload?.model || 'gemini-2.5-flash', latencyMs: 12 };
        }
        return { ok: true };
      },
    }
  );
  const { doc } = env;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });

  try {
    rt.sync();
    const panel = doc.getElementById('ag-claude-ux-settings-panel');
    rt.pushView('workspace');
    rt.pushView('workspace-ai-suggestions');
    await flush();

    const baseInp = panel.querySelector('[data-ms-ai-input="baseUrl"]');
    const keyInp = panel.querySelector('[data-ms-ai-input="apiKey"]');
    assert.equal(baseInp?.value, 'https://old.example.com');

    baseInp.value = 'https://new.example.com';
    baseInp.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    keyInp.value = 'AIza-new-endpoint-key';
    keyInp.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));

    panel.querySelector('[data-ms-action="ai-sugg-save"]').click();
    await flush();
    assert.equal(savePayloads.length, 1);
    assert.equal(savePayloads[0].baseUrl, 'https://new.example.com');
    assert.equal(savePayloads[0].apiKey, 'AIza-new-endpoint-key');
    assert.equal(typeof resolveSave, 'function');

    // Escape before save resolves, then reopen workspace-ai-suggestions while save is still in flight
    baseInp.focus();
    baseInp.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flush();
    assert.equal(panel.querySelector('[data-ms-ai-input="baseUrl"]'), null);

    rt.pushView('workspace-ai-suggestions');
    await flush();
    assert.equal(panel.querySelector('[data-ms-ai-input="baseUrl"]')?.value, 'https://old.example.com');

    // Click model preset (only marks `model` dirty, leaving `baseUrl` clean)
    panel.querySelector('[data-ms-ai-model-preset="gemini-2.5-flash"]').click();
    await flush();
    assert.equal(panel.querySelector('[data-ms-ai-input="model"]')?.value, 'gemini-2.5-flash');
    assert.equal(panel.querySelector('[data-ms-ai-model-preset="gemini-2.5-flash"]')?.getAttribute('aria-checked'), 'true');

    // Click autoRefresh toggle BEFORE pending save resolves -> serialized, no overlapping save RPC
    panel.querySelector('[data-ms-kind="ai-sugg"][data-ms-key="autoRefresh"]').click();
    await flush();
    assert.equal(savePayloads.length, 1, 'overlapping project.suggestionsConfig.save must be blocked while save is pending');
    assert.equal(panel.querySelector('.agy-ms-toast')?.getAttribute('data-tone'), 'warn');

    // Resolve deferred save -> untouched baseUrl updates to new URL while chosen model preset stays intact
    resolveSave({
      ok: true,
      enabled: true,
      autoRefresh: true,
      baseUrl: 'https://new.example.com',
      model: 'gemini-3.8-flash',
      hasApiKey: true,
      apiKeySource: 'config',
    });
    await flush();

    assert.equal(panel.querySelector('[data-ms-ai-input="baseUrl"]')?.value, 'https://new.example.com');
    assert.equal(panel.querySelector('[data-ms-ai-input="model"]')?.value, 'gemini-2.5-flash');
    assert.equal(panel.querySelector('[data-ms-ai-model-preset="gemini-2.5-flash"]')?.getAttribute('aria-checked'), 'true');

    panel.querySelector('[data-ms-action="ai-sugg-test"]').click();
    await flush();
    assert.equal(testPayloads.length, 1);
    assert.equal(testPayloads[0].baseUrl, 'https://new.example.com', 'Test Connection must use reconciled saved baseUrl, not stale old URL');
    assert.equal(testPayloads[0].model, 'gemini-2.5-flash', 'Test Connection must preserve chosen model preset');
  } finally {
    rt.dispose();
    studioPrefs.dispose();
    env.cleanup();
  }
});

test('Saving Codex model during delayed initial codex.status does not leave Refresh disabled or overwrite saved model', async () => {
  const savePayloads = [];
  let resolveInitialStatus = null;
  let resolveSave = null;
  let statusCalls = 0;
  const env = withDom(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div id="ag-claude-ux-settings-panel"></div>
    </body></html>`,
    {
      rpc: async (action, payload) => {
        if (action === 'codex.status') {
          statusCalls += 1;
          return new Promise((resolve) => {
            resolveInitialStatus = resolve;
          });
        }
        if (action === 'codex.config.save') {
          savePayloads.push(JSON.parse(JSON.stringify(payload || {})));
          return new Promise((resolve) => {
            resolveSave = resolve;
          });
        }
        return { ok: true };
      },
    }
  );
  const { doc } = env;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });

  try {
    rt.sync();
    const panel = doc.getElementById('ag-claude-ux-settings-panel');
    rt.pushView('models');
    rt.pushView('models-codex');
    await flush();

    assert.equal(statusCalls, 1);
    assert.equal(typeof resolveInitialStatus, 'function');
    assert.equal(panel.querySelector('[data-ms-codex-refresh]')?.disabled, true, 'Refresh starts disabled while initial codex.status is pending');

    panel.querySelector('[data-ms-codex-model="gpt-6.2-astra"]').click();
    await flush();
    panel.querySelector('[data-ms-action="codex-save-config"]').click();
    await flush();
    assert.equal(savePayloads.length, 1);
    assert.equal(savePayloads[0].model, 'gpt-6.2-astra');
    assert.equal(typeof resolveSave, 'function');

    // Escape pops models-codex while both initial codex.status and save are pending
    const astraBtn = panel.querySelector('[data-ms-codex-model="gpt-6.2-astra"]');
    astraBtn.focus();
    astraBtn.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flush();
    assert.equal(panel.querySelector('[data-ms-codex-model="gpt-6.2-astra"]'), null);

    // Resolve save with new model, then release stale initial codex.status
    resolveSave({
      ok: true,
      status: {
        ok: true,
        codexAvailable: true,
        installed: true,
        authenticated: true,
        channel: { authMode: 'oauth', model: 'gpt-6.2-astra', reasoningEffort: 'high' },
      },
    });
    await flush();
    assert.equal(panel.querySelector('[data-ms-codex-refresh]')?.disabled, false, 'save reconciliation must clear codexLoading even before old status settles');

    resolveInitialStatus({
      ok: true,
      codexAvailable: true,
      installed: true,
      authenticated: true,
      channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
    });
    await flush();

    // Reopen models-codex -> Refresh must be enabled and saved model must stay active
    rt.pushView('models-codex');
    await flush();
    assert.equal(panel.querySelector('[data-ms-codex-refresh]')?.disabled, false, 'Refresh must not remain permanently disabled');
    assert.equal(panel.querySelector('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(panel.querySelector('[data-ms-codex-model="gpt-6.2-sol"]')?.getAttribute('aria-checked'), 'false');
  } finally {
    rt.dispose();
    studioPrefs.dispose();
    env.cleanup();
  }
});

test('Failed codex-save-config during delayed initial codex.status re-enables Refresh once stale status settles', async () => {
  const savePayloads = [];
  let resolveInitialStatus = null;
  let resolveSave = null;
  let statusCalls = 0;
  const env = withDom(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div id="ag-claude-ux-settings-panel"></div>
    </body></html>`,
    {
      rpc: async (action, payload) => {
        if (action === 'codex.status') {
          statusCalls += 1;
          return new Promise((resolve) => {
            resolveInitialStatus = resolve;
          });
        }
        if (action === 'codex.config.save') {
          savePayloads.push(JSON.parse(JSON.stringify(payload || {})));
          return new Promise((resolve) => {
            resolveSave = resolve;
          });
        }
        return { ok: true };
      },
    }
  );
  const { doc } = env;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });

  try {
    rt.sync();
    const panel = doc.getElementById('ag-claude-ux-settings-panel');
    rt.pushView('models');
    rt.pushView('models-codex');
    await flush();

    assert.equal(statusCalls, 1);
    assert.equal(typeof resolveInitialStatus, 'function');
    assert.equal(panel.querySelector('[data-ms-codex-refresh]')?.disabled, true, 'Refresh starts disabled while initial codex.status is pending');

    panel.querySelector('[data-ms-codex-model="gpt-6.2-astra"]').click();
    await flush();
    panel.querySelector('[data-ms-action="codex-save-config"]').click();
    await flush();
    assert.equal(savePayloads.length, 1);
    assert.equal(savePayloads[0].model, 'gpt-6.2-astra');
    assert.equal(typeof resolveSave, 'function');

    // Failed save leaves delayed initial codex.status with an obsolete epoch
    resolveSave({ ok: false, error: 'rpc_call_failed' });
    await flush();
    assert.equal(panel.querySelector('.agy-ms-toast')?.getAttribute('data-tone'), 'error');

    // Release delayed initial codex.status -> Refresh must re-enable immediately without applying stale status
    resolveInitialStatus({
      ok: true,
      codexAvailable: true,
      installed: true,
      authenticated: true,
      channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
    });
    await flush();

    assert.equal(panel.querySelector('[data-ms-codex-refresh]')?.disabled, false, 'Refresh must re-enable immediately once obsolete status settles');
    assert.equal(panel.querySelector('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'true', 'stale initial codex.status must not overwrite dirty model selection');
  } finally {
    rt.dispose();
    studioPrefs.dispose();
    env.cleanup();
  }
});

test('Completed codex-oauth-login after Escape fences delayed pre-login codex.status and clears obsolete login message', async () => {
  let resolveFirstStatus = null;
  let resolveLogin = null;
  let statusCalls = 0;
  const env = withDom(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div id="ag-claude-ux-settings-panel"></div>
    </body></html>`,
    {
      rpc: async (action) => {
        if (action === 'codex.status') {
          statusCalls += 1;
          if (statusCalls === 1) {
            return new Promise((resolve) => {
              resolveFirstStatus = resolve;
            });
          }
          return {
            ok: true,
            codexAvailable: true,
            installed: true,
            authenticated: true,
            channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high', hasOauthCredential: true },
          };
        }
        if (action === 'codex.login.start') {
          return new Promise((resolve) => {
            resolveLogin = resolve;
          });
        }
        return { ok: true };
      },
    }
  );
  const { doc } = env;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });

  try {
    rt.sync();
    const panel = doc.getElementById('ag-claude-ux-settings-panel');
    rt.pushView('models');
    rt.pushView('models-codex');
    await flush();

    assert.equal(statusCalls, 1);
    assert.equal(typeof resolveFirstStatus, 'function');
    assert.equal(panel.querySelector('[data-ms-codex-oauth-status]')?.getAttribute('data-ms-codex-oauth-status'), 'pending');

    // Start OAuth login -> shows in-progress message
    panel.querySelector('[data-ms-action="codex-oauth-login"]').click();
    await flush();
    assert.equal(typeof resolveLogin, 'function');
    assert.match(panel.querySelector('[data-ms-codex-msg]')?.textContent || '', /Starting OAuth sign-in/);

    // Escape pops models-codex and clears transient codexConfigMsg
    const loginBtn = panel.querySelector('[data-ms-action="codex-oauth-login"]');
    loginBtn.focus();
    loginBtn.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flush();
    assert.equal(panel.querySelector('[data-ms-action="codex-oauth-login"]'), null);

    // Resolve OAuth login as completed -> triggers fresh 2nd codex.status returning hasOauthCredential: true
    resolveLogin({ ok: true, completed: true });
    await flush();
    assert.equal(statusCalls, 2, 'completed OAuth login must trigger a fresh codex.status fetch');

    // Release delayed pre-login 1st codex.status returning hasOauthCredential: false
    resolveFirstStatus({
      ok: true,
      codexAvailable: true,
      installed: true,
      authenticated: false,
      channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high', hasOauthCredential: false },
    });
    await flush();

    // Reopen models-codex -> signed-in OAuth state is preserved and obsolete login progress message is gone
    rt.pushView('models-codex');
    await flush();
    assert.equal(panel.querySelector('[data-ms-codex-oauth-status]')?.getAttribute('data-ms-codex-oauth-status'), 'ready');
    assert.match(panel.querySelector('[data-ms-codex-oauth-status]')?.textContent || '', /Ready/);
    assert.equal(panel.querySelector('[data-ms-codex-refresh]')?.disabled, false);
    assert.equal(panel.querySelector('[data-ms-action="codex-oauth-login"]')?.disabled, false);
    assert.equal(panel.querySelector('[data-ms-codex-msg]'), null, 'obsolete OAuth login progress message must be cleared');
  } finally {
    rt.dispose();
    studioPrefs.dispose();
    env.cleanup();
  }
});

test('In-place model preset edit during pending ai-sugg-save survives completion while untouched baseUrl reconciles', async () => {
  const savePayloads = [];
  let resolveSave = null;
  const env = withDom(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div id="ag-claude-ux-settings-panel"></div>
    </body></html>`,
    {
      rpc: async (action, payload) => {
        if (action === 'project.suggestionsConfig.get') {
          return {
            ok: true,
            enabled: true,
            autoRefresh: true,
            model: 'gemini-3.8-flash',
            baseUrl: 'https://old.example.com',
            hasApiKey: false,
            apiKeySource: 'none',
          };
        }
        if (action === 'project.suggestionsConfig.save') {
          savePayloads.push(JSON.parse(JSON.stringify(payload || {})));
          return new Promise((resolve) => {
            resolveSave = resolve;
          });
        }
        return { ok: true };
      },
    }
  );
  const { doc } = env;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });

  try {
    rt.sync();
    const panel = doc.getElementById('ag-claude-ux-settings-panel');
    rt.pushView('workspace');
    rt.pushView('workspace-ai-suggestions');
    await flush();

    const baseInp = panel.querySelector('[data-ms-ai-input="baseUrl"]');
    baseInp.value = 'https://new.example.com';
    baseInp.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));

    panel.querySelector('[data-ms-action="ai-sugg-save"]').click();
    await flush();
    assert.equal(savePayloads.length, 1);
    assert.equal(savePayloads[0].baseUrl, 'https://new.example.com');
    assert.equal(typeof resolveSave, 'function');

    // Without leaving the form, select a different model preset while save is pending
    panel.querySelector('[data-ms-ai-model-preset="gemini-2.5-flash"]').click();
    await flush();
    assert.equal(panel.querySelector('[data-ms-ai-input="model"]')?.value, 'gemini-2.5-flash');

    resolveSave({
      ok: true,
      baseUrl: 'https://new.example.com',
      model: 'gemini-3.8-flash',
      hasApiKey: true,
    });
    await flush();

    assert.equal(panel.querySelector('[data-ms-ai-input="model"]')?.value, 'gemini-2.5-flash', 'post-submit model preset edit must be preserved after save resolves');
    assert.equal(panel.querySelector('[data-ms-ai-model-preset="gemini-2.5-flash"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(panel.querySelector('[data-ms-ai-input="baseUrl"]')?.value, 'https://new.example.com', 'reconciled baseUrl must be preserved');
  } finally {
    rt.dispose();
    studioPrefs.dispose();
    env.cleanup();
  }
});

test('Delayed codex.status started on embedded page re-renders active drawer and re-enables Refresh when it settles', async () => {
  let resolveStatus = null;
  let statusCalls = 0;
  const env = withDom(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div id="ag-claude-ux-settings-panel"></div>
    </body></html>`,
    {
      rpc: async (action) => {
        if (action === 'codex.status') {
          statusCalls += 1;
          return new Promise((resolve) => {
            resolveStatus = resolve;
          });
        }
        return { ok: true };
      },
    }
  );
  const { doc } = env;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });

  try {
    rt.sync();
    rt.pushView('models');
    rt.pushView('models-codex');
    await flush();
    assert.equal(statusCalls, 1);
    assert.equal(typeof resolveStatus, 'function');

    // Switch from embedded page to drawer while codex.status is still pending
    rt.openDrawer();
    rt.pushView('models');
    rt.pushView('models-codex');
    await flush();

    const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.equal(statusCalls, 1, 'drawer should reuse the in-flight codex.status request');
    assert.equal(drawer.querySelector('[data-ms-codex-refresh]')?.disabled, true, 'drawer Refresh must start disabled while status is pending');

    // Resolve delayed status without calling rt.sync() -> active drawer must re-render and re-enable Refresh
    resolveStatus({
      ok: true,
      codexAvailable: true,
      installed: true,
      authenticated: true,
      channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
    });
    await flush();

    assert.equal(drawer.querySelector('[data-ms-codex-refresh]')?.disabled, false, 'drawer Refresh must re-enable automatically when page-started codex.status resolves');
  } finally {
    rt.dispose();
    studioPrefs.dispose();
    env.cleanup();
  }
});
