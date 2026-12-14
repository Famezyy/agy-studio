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
import { renderL2WorkingGuidelines } from '../../studio/modules/settings/views-guidelines.mjs';
import { renderL2Workspace } from '../../studio/modules/settings/views-workspace.mjs';
import { DEFAULT_STUDIO_PREFS } from '../../studio/shared/prefs-schema.mjs';
import { createSettingsHostModule } from '../../user/src/modules/settings-host.mjs';
import { createProjectDetailView } from '../../user/src/modules/projects/detail-view.mjs';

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

test('Dual-host isolation, single active root, dynamic breadcrumbs, inert drawer, credential wipe & export/brand hygiene', async () => {
  const env = withDom(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div data-testid="overview-panel"><div><button type="button" data-testid="overview-panel-customize-trigger">C</button></div></div>
      <div id="ag-claude-ux-settings-nav"><button type="button"><span>Old</span></button></div>
      <div id="ag-claude-ux-settings-panel"></div>
      <button id="prev-focus-btn" type="button">Prev</button>
    </body></html>`,
    {
      rpc: async (action) => {
        if (action === 'project.suggestionsConfig.get') {
          return { ok: true, enabled: true, autoRefresh: true, model: 'gemini-3.8-flash', baseUrl: 'https://generativelanguage.googleapis.com', hasApiKey: false, apiKeySource: 'none' };
        }
        return { ok: true };
      },
    }
  );
  const { doc } = env;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });
  const prevCreateObjUrl = URL.createObjectURL;
  const prevRevokeObjUrl = URL.revokeObjectURL;
  const downloaded = [];
  const origAnchorClick = env.dom.window.HTMLAnchorElement.prototype.click;
  try {
    // 1. Embedded page mounts single root, navigates to workspace
    rt.sync();
    const panel = doc.getElementById('ag-claude-ux-settings-panel');
    assert.equal(doc.querySelectorAll('#agy-maga-settings-root').length, 1);
    assert.ok(panel.querySelector('#agy-maga-settings-root'));
    assert.equal(doc.querySelector('#ag-claude-ux-settings-nav button span')?.textContent, 'AGY Studio');
    panel.querySelector('[data-ms-nav="workspace"]').click();
    await flush();
    assert.equal(panel.querySelector('.agy-ms-title')?.textContent, 'Workspace & Panels');
    assert.equal(panel.querySelector('.agy-ms-crumb')?.textContent, 'AGY Studio Settings');

    // 2. Opening drawer unmounts page root, keeps single #agy-maga-settings-root, isolates stack & sets dialog ARIA
    const prevBtn = doc.getElementById('prev-focus-btn');
    prevBtn.focus();
    rt.openDrawer();
    const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.equal(doc.querySelectorAll('#agy-maga-settings-root').length, 1, 'only one settings root may exist across drawer and page');
    assert.equal(panel.querySelector('#agy-maga-settings-root'), null, 'page root unmounted while drawer is open');
    assert.equal(drawer.getAttribute('role'), 'dialog');
    assert.equal(drawer.getAttribute('aria-label'), 'AGY Studio Settings');
    assert.equal(drawer.hasAttribute('aria-hidden'), false);
    assert.equal(drawer.hasAttribute('inert'), false);
    assert.equal(drawer.inert, false);
    const toast = drawer.querySelector('.agy-ms-toast');
    assert.equal(toast?.getAttribute('role'), 'status');
    assert.equal(toast?.getAttribute('aria-live'), 'polite');

    // 3. Export filename uses agy-studio-config-YYYY-MM-DD.json (no legacy maga-config-)
    URL.createObjectURL = () => 'blob:test-export';
    URL.revokeObjectURL = () => {};
    env.dom.window.HTMLAnchorElement.prototype.click = function clickSpy() {
      downloaded.push(this.download);
    };
    drawer.querySelector('[data-ms-action="export"]').click();
    await flush();
    assert.equal(downloaded.length, 1);
    assert.match(downloaded[0], /^agy-studio-config-\d{4}-\d{2}-\d{2}\.json$/);

    // 4. L1 first module row is working-guidelines; dynamic breadcrumbs reflect actual stack
    const l1Navs = Array.from(drawer.querySelectorAll('.agy-ms-cat[data-ms-nav]')).map((el) => el.getAttribute('data-ms-nav'));
    assert.equal(l1Navs[0], 'working-guidelines', 'working-guidelines must be the first L1 module row');
    drawer.querySelector('[data-ms-action="toggle-autonomy-advanced"]').click();
    await flush();
    assert.equal(drawer.querySelector('[data-ms-adv-body="1"] [data-ms-key="fastIoRulesEnabled"]'), null, 'fastIoRulesEnabled consolidated under working-guidelines');
    drawer.querySelector('[data-ms-adv-body="1"] [data-ms-nav="models-opus-gate"]').click();
    await flush();
    assert.equal(drawer.querySelector('.agy-ms-crumb')?.textContent, 'AGY Studio Settings');
    drawer.querySelector('[data-ms-action="back"]').click();
    await flush();
    drawer.querySelector('[data-ms-nav="models"]').click();
    await flush();
    drawer.querySelector('[data-ms-nav="models-opus-gate"]').click();
    await flush();
    assert.equal(drawer.querySelector('.agy-ms-crumb')?.textContent, 'AGY Studio Settings / Models & Agents');

    // 5. Type transient secret in workspace-ai-suggestions inside drawer, then close drawer -> inert + credential wipe + page stack preserved
    rt.pushView('workspace-ai-suggestions');
    await flush();
    assert.match(drawer.textContent || '', /recent chat excerpts, project paths, and Git workspace information/i);
    const keyInp = drawer.querySelector('[data-ms-ai-input="apiKey"]');
    keyInp.value = 'AIza-transient-secret-999';
    keyInp.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    keyInp.focus();

    rt.closeDrawer({ restore: true });
    assert.equal(drawer.getAttribute('aria-hidden'), 'true');
    assert.equal(drawer.hasAttribute('inert'), true);
    assert.equal(drawer.inert, true);
    assert.equal(doc.activeElement, prevBtn, 'closing drawer restores focus out of inert drawer');

    // Embedded page re-mounts with its preserved `workspace` stack (isolated from drawer stack)
    assert.equal(doc.querySelectorAll('#agy-maga-settings-root').length, 1);
    assert.ok(panel.querySelector('#agy-maga-settings-root'));
    assert.equal(panel.querySelector('.agy-ms-title')?.textContent, 'Workspace & Panels');

    // Re-opening drawer & visiting workspace-ai-suggestions confirms credential draft was wiped
    rt.openDrawer();
    rt.pushView('workspace-ai-suggestions');
    await flush();
    assert.equal(drawer.querySelector('[data-ms-ai-input="apiKey"]')?.value, '', 'transient API key draft must be cleared on drawer close');
  } finally {
    URL.createObjectURL = prevCreateObjUrl;
    URL.revokeObjectURL = prevRevokeObjUrl;
    env.dom.window.HTMLAnchorElement.prototype.click = origAnchorClick;
    rt.dispose();
    studioPrefs.dispose();
    env.cleanup();
  }
});

test('AI Suggestions preserves unsaved draft across Test Connection, toasts fail honestly, and keyboard radio/tab arrows restore focus', async () => {
  let testResolver = null;
  const testPayloads = [];
  let failSyncs = true;
  const env = withDom(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div id="ag-claude-ux-settings-panel"></div>
    </body></html>`,
    {
      rpc: async (action, payload) => {
        if (action === 'project.suggestionsConfig.get') {
          return { ok: true, enabled: true, autoRefresh: true, model: 'gemini-3.8-flash', baseUrl: 'https://generativelanguage.googleapis.com', hasApiKey: false, apiKeySource: 'none' };
        }
        if (action === 'project.suggestionsConfig.test') {
          testPayloads.push(payload);
          return new Promise((resolve) => {
            testResolver = resolve;
          });
        }
        if (action === 'studio.fastIo.sync' || action === 'opus.plugin.sync' || action === 'fleet.plugin.sync') {
          return failSyncs ? { ok: false, error: 'sync_failed' } : { ok: true, installed: true };
        }
        return { ok: true };
      },
    }
  );
  const { doc } = env;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autonomyProfile: 'solo', opusGateMode: 'off', motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });
  try {
    rt.sync();
    const panel = doc.getElementById('ag-claude-ux-settings-panel');

    // 1. AI Suggestions draft survives Test Connection busy + completion re-renders, then clears on Back
    rt.pushView('workspace');
    rt.pushView('workspace-ai-suggestions');
    await flush();
    const setInput = (k, v) => {
      const el = panel.querySelector(`[data-ms-ai-input="${k}"]`);
      el.value = v;
      el.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    };
    setInput('apiKey', 'AIza-unsaved-draft-key');
    setInput('model', 'gemini-2.5-flash');
    setInput('baseUrl', 'https://custom-proxy.example.com');

    panel.querySelector('[data-ms-action="ai-sugg-test"]').click();
    await flush();
    assert.equal(testPayloads.length, 1);
    assert.deepEqual(testPayloads[0], {
      apiKey: 'AIza-unsaved-draft-key',
      model: 'gemini-2.5-flash',
      baseUrl: 'https://custom-proxy.example.com',
    });
    assert.equal(panel.querySelector('[data-ms-action="ai-sugg-test"]')?.disabled, true, 'Test button disables while in flight');
    assert.equal(panel.querySelector('[data-ms-ai-input="apiKey"]')?.value, 'AIza-unsaved-draft-key', 'unsaved apiKey survives busy re-render');
    assert.equal(panel.querySelector('[data-ms-ai-input="model"]')?.value, 'gemini-2.5-flash', 'unsaved model survives busy re-render');
    assert.equal(panel.querySelector('[data-ms-ai-input="baseUrl"]')?.value, 'https://custom-proxy.example.com', 'unsaved baseUrl survives busy re-render');

    testResolver({ ok: false, error: 'invalid_key' });
    await flush();
    assert.equal(panel.querySelector('[data-ms-action="ai-sugg-test"]')?.disabled, false);
    assert.equal(panel.querySelector('[data-ms-ai-input="apiKey"]')?.value, 'AIza-unsaved-draft-key', 'unsaved apiKey survives failed test re-render');
    assert.equal(panel.querySelector('[data-ms-ai-input="model"]')?.value, 'gemini-2.5-flash');
    assert.equal(panel.querySelector('[data-ms-ai-input="baseUrl"]')?.value, 'https://custom-proxy.example.com');
    assert.equal(panel.querySelector('.agy-ms-toast')?.getAttribute('data-tone'), 'error');

    panel.querySelector('[data-ms-action="back"]').click();
    await flush();
    rt.pushView('workspace-ai-suggestions');
    await flush();
    assert.equal(panel.querySelector('[data-ms-ai-input="apiKey"]')?.value, '', 'navigating back wipes sensitive AI key draft');

    // 2. Honest plugin-sync failure toast (via working-guidelines Advanced fastIoRulesEnabled) & host-write failure toast
    rt.popView();
    rt.popView();
    rt.pushView('working-guidelines');
    await flush();
    panel.querySelector('[data-ms-action="toggle-guidelines-advanced"]').click();
    await flush();
    panel.querySelector('[data-ms-gl-adv-body="1"] [data-ms-kind="studio"][data-ms-key="fastIoRulesEnabled"]').click();
    await flush();
    assert.equal(panel.querySelector('.agy-ms-toast')?.getAttribute('data-tone'), 'error');
    assert.match(panel.querySelector('.agy-ms-toast')?.textContent || '', /Plugin sync failed/);
    rt.popView();

    rt.pushView('stream');
    panel.querySelector('[data-ms-seg-kind="step"][data-ms-seg-val="verbose"]').click();
    await flush();
    assert.equal(panel.querySelector('.agy-ms-toast')?.getAttribute('data-tone'), 'error');
    assert.match(panel.querySelector('.agy-ms-toast')?.textContent || '', /Some settings could not be applied/);
    rt.popView();

    // 3. Keyboard arrow navigation restores focus across DOM rebuild for radios & tabs
    failSyncs = false;
    const soloCard = panel.querySelector('[data-ms-profile="solo"]');
    soloCard.focus();
    soloCard.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    await flush();
    assert.equal(studioPrefs.get().autonomyProfile, 'guarded');
    assert.equal(doc.activeElement?.getAttribute('data-ms-profile'), 'guarded', 'ArrowRight must restore focus to newly rendered radio');

    // Segmented radio focus restoration on models-opus-gate
    rt.pushView('models-opus-gate');
    const offRadio = panel.querySelector('[data-ms-seg-key="opusGateMode"][data-ms-seg-val="semi"]');
    offRadio.focus();
    offRadio.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    await flush();
    assert.equal(studioPrefs.get().opusGateMode, 'auto');
    assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'auto', 'ArrowRight restores focus on segmented studio radio');

    // [role="tab"] arrow navigation on models-theme
    rt.popView();
    rt.pushView('models-theme');
    const capTab = panel.querySelector('[role="tab"][data-ms-studio-tab="capsule"]');
    capTab.focus();
    capTab.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    await flush();
    assert.equal(panel.querySelector('[role="tab"][data-ms-studio-tab="slider"]')?.getAttribute('aria-selected'), 'true');
    assert.equal(doc.activeElement?.getAttribute('data-ms-studio-tab'), 'slider', 'ArrowRight on tablist moves selection and focus');
  } finally {
    rt.dispose();
    studioPrefs.dispose();
    env.cleanup();
  }
});

test('Remote settings isolates save payloads, renders failed diagnostics honestly, invalidates QR on role/TTL/expiry, and uses disclosure blocks', async () => {
  const savedConfigs = [];
  let diagMode = 'throw';
  let pairingResp = null;
  const env = withDom('<!doctype html><html><body><div id="rem-root"></div></body></html>', {
    rpc: async (action, payload) => {
      if (action === 'remote.config.save') {
        savedConfigs.push(JSON.parse(JSON.stringify(payload)));
        return {
          ok: true,
          config: { ...baseStatus.config, ...payload },
          gateway: baseStatus.gateway,
          hostCount: 1,
          activeDeviceCount: 0,
          devices: [],
        };
      }
      if (action === 'remote.diagnostics.run') {
        if (diagMode === 'throw') throw new Error('daemon_down');
        if (diagMode === 'fail-no-items') return { ok: false, error: 'bridge_timeout' };
        return { ok: true, items: [{ level: 'info', message: 'Gateway healthy' }] };
      }
      if (action === 'remote.pairing.create') return pairingResp;
      return { ok: true };
    },
  });

  const baseStatus = {
    ok: true,
    config: {
      enabled: false,
      port: 18791,
      transport: 'loopback',
      allowedHosts: ['127.0.0.1', 'localhost'],
      allowedOrigins: [],
      allowLocalPairingWithoutEdge: true,
      androidIncludeUaTag: false,
      androidUaTag: '',
    },
    gateway: { running: false, port: 18791, healthStatus: 'off' },
    hostCount: 1,
    activeDeviceCount: 0,
    devices: [],
  };

  const { doc } = env;
  const root = doc.getElementById('rem-root');
  const state = { remoteStatus: JSON.parse(JSON.stringify(baseStatus)), remotePairRole: 'observe', remotePairTtl: 120 };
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
    assert.ok(root.querySelector('details.agy-ms-disclosure'), 'Android APK options render in a details.agy-ms-disclosure block');

    // 1. Editing port (unsaved) + toggling gateway commits ONLY { enabled: true } and preserves unsaved port draft
    const portInp = root.querySelector('[data-ms-remote-input="port"]');
    portInp.value = '19999';
    handleRemoteSettingsInput(portInp, root, ctx);
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-toggle="enabled"]'), root, ctx);
    assert.deepEqual(savedConfigs.at(-1), { enabled: true }, 'gateway toggle must NOT commit unsaved port');
    assert.equal(root.querySelector('[data-ms-remote-input="port"]')?.value, '19999', 'unsaved port draft survives gateway toggle re-render');

    // 2. Failed diagnostics renders error item — NEVER false "All checks passed"
    diagMode = 'throw';
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="diagnose"]'), root, ctx);
    assert.equal(toasts.at(-1).tone, 'error');
    assert.ok(root.querySelector('.agy-ms-remote-diag-item[data-level="error"]'));
    assert.doesNotMatch(root.textContent || '', /All gateway config, permission, and build checks passed/);

    diagMode = 'fail-no-items';
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="diagnose"]'), root, ctx);
    assert.ok(root.querySelector('.agy-ms-remote-diag-item[data-level="error"]'));
    assert.doesNotMatch(root.textContent || '', /All gateway config, permission, and build checks passed/);

    diagMode = 'ok';
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="diagnose"]'), root, ctx);
    assert.ok(root.querySelector('details.agy-ms-disclosure summary')?.textContent?.includes('Diagnostics passed'));

    // 3. QR invalidation on role change, TTL change, and expiry
    pairingResp = { ok: true, code: 'PAIR-1111', pairingUrl: 'http://127.0.0.1:18791/#pair=AAA', role: 'observe', expiresAt: Date.now() + 120_000 };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx);
    assert.ok(root.querySelector('.agy-ms-remote-qr-box svg'), 'active pairing renders QR SVG');

    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="steer"]'), root, ctx);
    assert.equal(state.remotePairing, null, 'changing pair role invalidates existing QR');
    assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null);

    pairingResp = { ok: true, code: 'PAIR-2222', pairingUrl: 'http://127.0.0.1:18791/#pair=BBB', role: 'steer', expiresAt: Date.now() + 120_000 };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx);
    assert.ok(root.querySelector('.agy-ms-remote-qr-box svg'));

    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-ttl="300"]'), root, ctx);
    assert.equal(state.remotePairing, null, 'changing pair TTL invalidates existing QR');
    assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null);

    // Expired pairing renders expired warning and rejects copy actions
    state.remotePairing = { ok: true, code: 'PAIR-OLD', pairingUrl: 'http://127.0.0.1:18791/#pair=OLD', role: 'steer', expiresAt: Date.now() - 1000 };
    render();
    assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null, 'expired pairing must not render QR SVG');
    assert.match(root.textContent || '', /Pairing QR expired/);
    const copyUrlBtn = doc.createElement('button');
    copyUrlBtn.setAttribute('data-ms-remote-action', 'copy-pair-url');
    await handleRemoteSettingsClick(copyUrlBtn, root, ctx);
    assert.equal(toasts.at(-1).tone, 'error');
    assert.match(toasts.at(-1).text, /expired/i);
  } finally {
    stopRemotePairingTimer(state);
    env.cleanup();
  }
});

test('Update polling tolerates bounded bridge drops, times out cleanly, guards duplicate starts, and enforces monotonic poll generations', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    // 1. Bounded reconnect: 2 drops then recovery to succeeded
    const toasts = [];
    let pollCalls = 0;
    const state1 = { updateJob: { inProgress: true, phase: 'restarting' }, updateDisconnectCount: 0 };
    startUpdateStatusPolling(state1, {
      pollIntervalMs: 50,
      maxDisconnectTicks: 3,
      flashToast: (_zh, en, tone = 'ok') => toasts.push({ text: en, tone }),
      renderActiveHost: () => {},
      callRpc: async () => {
        pollCalls += 1;
        if (pollCalls <= 2) return { ok: false, error: 'bridge_down' };
        return { ok: true, local: { version: '2.7.0' }, status: { inProgress: false, phase: 'succeeded', toVersion: '2.7.0' } };
      },
    });
    t.mock.timers.tick(55);
    await flush();
    assert.equal(state1.updateDisconnectCount, 1);
    assert.equal(state1.updatePollActive, true);
    t.mock.timers.tick(55);
    await flush();
    assert.equal(state1.updateDisconnectCount, 2);
    t.mock.timers.tick(55);
    await flush();
    assert.equal(state1.updateDisconnectCount, 0);
    assert.equal(state1.updatePollActive, false);
    assert.equal(state1.updateJob.phase, 'succeeded');
    assert.match(toasts.at(-1).text, /updated/i);

    // 2. Exceeding maxDisconnectTicks stops polling and fails cleanly
    const toasts2 = [];
    const state2 = { updateJob: { inProgress: true, phase: 'restarting' }, updateDisconnectCount: 0 };
    startUpdateStatusPolling(state2, {
      pollIntervalMs: 50,
      maxDisconnectTicks: 2,
      flashToast: (_zh, en, tone = 'ok') => toasts2.push({ text: en, tone }),
      renderActiveHost: () => {},
      callRpc: async () => ({ ok: false, error: 'bridge_down' }),
    });
    for (let i = 0; i < 3; i += 1) {
      t.mock.timers.tick(55);
      await flush();
    }
    assert.equal(state2.updatePollActive, false);
    assert.equal(state2.updateJob.phase, 'failed');
    assert.equal(state2.updateJob.error, 'reconnect_timeout');
    assert.equal(toasts2.at(-1).tone, 'error');

    // 3. Monotonic poll generation ignores stale in-flight tick after stop
    let staleResolve = null;
    const state3 = { updateJob: { inProgress: true, phase: 'downloading' } };
    startUpdateStatusPolling(state3, {
      pollIntervalMs: 50,
      maxDisconnectTicks: 2,
      renderActiveHost: () => {},
      callRpc: () => new Promise((resolve) => { staleResolve = resolve; }),
    });
    t.mock.timers.tick(55);
    await flush(2);
    assert.ok(staleResolve, 'poll tick RPC started');
    stopUpdateStatusPolling(state3);
    staleResolve({ ok: true, local: { version: '9.9.9' }, status: { inProgress: false, phase: 'succeeded' } });
    await flush();
    assert.equal(state3.updateVersionInfo, undefined, 'stopped generation must ignore stale tick result');
    assert.equal(state3.updatePollActive, false);

    // 4. Duplicate-start guard blocks concurrent update-confirm clicks & loadStudioVersionInfoIfNeeded skips duplicate poll
    let startCalls = 0;
    let startResolve = null;
    const state4 = { updateArmed: true };
    const fakeBtn = { closest: () => ({ getAttribute: () => 'update-confirm' }) };
    const opts = {
      state: state4,
      renderActiveHost: () => {},
      flashToast: () => {},
      callRpc: (action) => {
        if (action === 'studio.update.start') {
          startCalls += 1;
          return new Promise((resolve) => { startResolve = resolve; });
        }
        return Promise.resolve({ ok: true, local: { version: '2.6.0' }, status: { inProgress: true, phase: 'downloading' } });
      },
    };
    const p1 = handleUpdateSettingsClick(fakeBtn, opts);
    const p2 = handleUpdateSettingsClick(fakeBtn, opts);
    await p2;
    assert.equal(startCalls, 1, 'duplicate update-confirm while starting must be ignored');
    startResolve({ ok: true, started: true, status: { inProgress: true, phase: 'downloading' } });
    await p1;
    const genAfterStart = state4.updatePollGen;
    loadStudioVersionInfoIfNeeded(state4, 'l1', () => {}, opts.callRpc);
    await flush();
    assert.equal(state4.updatePollGen, genAfterStart, 'version load must not restart active polling');
    stopUpdateStatusPolling(state4);
  } finally {
    t.mock.timers.reset();
  }
});

test('Wave 2 views show Custom badges for imported out-of-preset values, collapse Opus quotas for Codex, and warn on empty high-water limits', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const doc = dom.window.document;
  const L = (_zh, en) => en;
  try {
    // 1. Custom imported values render as selected Custom (...) radio buttons
    const gateHost = doc.createElement('div');
    gateHost.appendChild(
      renderL3OpusGate(
        { ...DEFAULT_STUDIO_PREFS, opusGateModel: 'opus', opusGateMinQuota5hPct: 27, opusGateMinQuotaWeeklyPct: 19, opusGateMaxAutoPerSession: 5 },
        { L, doc }
      )
    );
    assert.equal(gateHost.querySelector('[data-ms-seg-key="opusGateMinQuota5hPct"][data-ms-seg-val="27"]')?.textContent, 'Custom (27%)');
    assert.equal(gateHost.querySelector('[data-ms-seg-key="opusGateMinQuotaWeeklyPct"][data-ms-seg-val="19"]')?.textContent, 'Custom (19%)');
    assert.equal(gateHost.querySelector('[data-ms-seg-key="opusGateMaxAutoPerSession"][data-ms-seg-val="5"]')?.textContent, 'Custom (5)');

    // 2. Codex collapses Opus quota floor controls cleanly
    const codexGateHost = doc.createElement('div');
    codexGateHost.appendChild(renderL3OpusGate({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex' }, { L, doc }));
    assert.equal(codexGateHost.querySelector('[data-ms-seg-key="opusGateMinQuota5hPct"]'), null);
    assert.equal(codexGateHost.querySelector('[data-ms-seg-key="opusGateMinQuotaWeeklyPct"]'), null);
    assert.match(codexGateHost.textContent || '', /Codex uses its own rate limits/);

    // 3. Auto-compact custom values & zero-limit warning when highWater is enabled with both limits 0
    const acCustomHost = doc.createElement('div');
    acCustomHost.appendChild(
      renderL3AutoCompact(
        {
          ...DEFAULT_STUDIO_PREFS,
          autoCompactThresholdPct: 55,
          autoCompactMinWaitSec: 420,
          autoCompactHighWaterPct: 72,
          autoCompactHighWaterTokens: 275000,
          autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: true },
        },
        { L, doc }
      )
    );
    assert.equal(acCustomHost.querySelector('[data-ms-seg-key="autoCompactThresholdPct"][data-ms-seg-val="55"]')?.textContent, 'Custom (55%)');
    assert.equal(acCustomHost.querySelector('[data-ms-seg-key="autoCompactMinWaitSec"][data-ms-seg-val="420"]')?.textContent, 'Custom (7m)');
    assert.equal(acCustomHost.querySelector('[data-ms-seg-key="autoCompactHighWaterPct"][data-ms-seg-val="72"]')?.textContent, 'Custom (72%)');
    assert.equal(acCustomHost.querySelector('[data-ms-seg-key="autoCompactHighWaterTokens"][data-ms-seg-val="275000"]')?.textContent, 'Custom (275k)');
    assert.equal(acCustomHost.querySelector('[data-ms-ac-hw-warn="1"]'), null);

    const acWarnHost = doc.createElement('div');
    acWarnHost.appendChild(
      renderL3AutoCompact(
        {
          ...DEFAULT_STUDIO_PREFS,
          autoCompactHighWaterPct: 0,
          autoCompactHighWaterTokens: 0,
          autoCompactTriggers: { longTimer: false, modelRequest: false, highWater: true },
        },
        { L, doc }
      )
    );
    assert.ok(acWarnHost.querySelector('[data-ms-ac-hw-warn="1"]'), 'zero-limit highWater warning must render');

    // 4. Workspace custom sidebar cap badges
    const wsHost = doc.createElement('div');
    wsHost.appendChild(
      renderL2Workspace(
        { ...DEFAULT_STUDIO_PREFS, sidebarProjectCapEnabled: true, sidebarProjectMaxPerProject: 7, sidebarProjectMaxTotal: 15 },
        { modules: { claudeUxHideSidebarProjects: false } },
        { state: {}, L, doc }
      )
    );
    assert.equal(wsHost.querySelector('[data-ms-seg-key="sidebarProjectMaxPerProject"][data-ms-seg-val="7"]')?.textContent, 'Custom (7)');
    assert.equal(wsHost.querySelector('[data-ms-seg-key="sidebarProjectMaxTotal"][data-ms-seg-val="15"]')?.textContent, 'Custom (15)');
    assert.equal(wsHost.querySelector('[data-ms-nav="workspace-ai-suggestions"]'), null, 'workspace-ai-suggestions drill pruned from L2 Workspace');
    assert.equal(wsHost.querySelector('[data-ms-key="maintenanceDigestEnabled"]'), null, 'maintenanceDigestEnabled pruned from L2 Workspace');
  } finally {
    dom.window.close();
  }
});

test('Working guidelines view renders EN/ZH scope switch, inline suggestions, primary switches & collapsible Advanced sections', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const doc = dom.window.document;
  const sampleData = {
    ok: true,
    scope: 'project',
    repoRoot: '/tmp/demo-repo',
    projectName: 'demo-repo',
    alwaysFollow: [
      { id: 'pref-1', text: 'Always run npm test before pushing', sourceKind: 'personal_pref', removable: true },
      { id: 'repo-1', text: 'Never commit secrets', sourceKind: 'repo_rule', removable: false },
    ],
    pendingSuggestion: {
      id: 'sugg-1',
      sig: 'sig-1',
      scope: 'project',
      trigger: 'recurring',
      chatCount: 3,
      proposedText: 'Use pnpm instead of npm in this repo',
      evidencePreview: 'Quoted from 3 recent chats',
      requiresRepoApproval: false,
    },
    sources: [
      { kind: 'agents_md', label: 'AGENTS.md', path: '/tmp/demo-repo/AGENTS.md', exists: true, count: 4 },
      { kind: 'global_rules', label: 'Global rules', path: '/tmp/.gemini/rules.md', exists: false, count: 0 },
    ],
    ruleHealth: [
      { fingerprint: 'rot-1', ruleFile: '/tmp/demo-repo/AGENTS.md', ruleRelPath: 'AGENTS.md', line: 12, missingPath: 'scripts/old.sh', repoRoot: '/tmp/demo-repo' },
    ],
    gitProtection: {
      repoRoot: '/tmp/demo-repo',
      effectiveMode: 'protect-main',
      overrideMode: 'protect-main',
      remoteKill: 'guarded',
      localGuardrailActive: false,
    },
    deterministicLocks: {
      present: true,
      locksFile: '/tmp/demo-repo/.agents/locks.json',
      lockedFilesCount: 2,
      paramLocksCount: 1,
      bannedPatternsCount: 3,
      items: [
        { kind: 'file', label: 'config/prod.json', quote: 'Do not edit directly' },
        { kind: 'param', label: 'lr=1e-4' },
        { kind: 'banned', label: 'rm -rf /' },
      ],
    },
  };

  try {
    // 1. EN view with Advanced collapsed by default
    const enHost = doc.createElement('div');
    enHost.appendChild(
      renderL2WorkingGuidelines(
        { ...DEFAULT_STUDIO_PREFS, conversationMemoryEnabled: true, learnFromCorrectionsEnabled: true, fastIoRulesEnabled: true },
        { state: { guidelinesScope: 'project', guidelinesData: sampleData, guidelinesAdvancedOpen: false }, L: (_zh, en) => en, doc }
      )
    );
    assert.equal(enHost.querySelector('[data-ms-gl-view="1"]')?.getAttribute('data-ms-gl-active-scope'), 'project');
    assert.equal(enHost.querySelector('[data-ms-gl-project-chip="1"]')?.textContent, 'demo-repo');
    assert.equal(enHost.querySelector('[data-ms-gl-scope="project"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(enHost.querySelector('[data-ms-gl-scope="global"]')?.getAttribute('aria-checked'), 'false');
    assert.ok(enHost.querySelector('[data-ms-gl-suggestion="1"]'), 'pending suggestion renders when learnFromCorrectionsEnabled is ON');
    assert.match(enHost.querySelector('.agy-ms-gl-sugg-text')?.textContent || '', /Use pnpm instead of npm/);
    assert.match(enHost.querySelector('.agy-ms-gl-sugg-evidence')?.textContent || '', /Quoted from 3 recent chats/);
    assert.ok(enHost.querySelector('[data-ms-action="gl-save-suggestion"]'));
    assert.ok(enHost.querySelector('[data-ms-action="gl-dismiss-suggestion"]'));
    assert.equal(enHost.querySelectorAll('[data-ms-gl-always-list="1"] .agy-ms-gl-item').length, 2);
    assert.ok(enHost.querySelector('[data-ms-gl-remove="pref-1"]'), 'removable personal pref shows remove button');
    assert.equal(enHost.querySelector('[data-ms-gl-remove="repo-1"]'), null, 'non-removable repo rule has no remove button');
    assert.equal(enHost.querySelector('[data-ms-key="conversationMemoryEnabled"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(enHost.querySelector('[data-ms-key="learnFromCorrectionsEnabled"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(enHost.querySelector('[data-ms-gl-adv-body="1"]'), null, 'Advanced section is collapsed by default');

    // 2. ZH view with Advanced expanded + requiresRepoApproval copy-only suggestion
    const zhHost = doc.createElement('div');
    const approvalData = {
      ...sampleData,
      pendingSuggestion: { ...sampleData.pendingSuggestion, trigger: 'explicit_rule', requiresRepoApproval: true },
    };
    zhHost.appendChild(
      renderL2WorkingGuidelines(
        { ...DEFAULT_STUDIO_PREFS, conversationMemoryEnabled: false, learnFromCorrectionsEnabled: true, fastIoRulesEnabled: false },
        { state: { guidelinesScope: 'project', guidelinesData: approvalData, guidelinesAdvancedOpen: true }, L: (zh) => zh, doc }
      )
    );
    assert.match(zhHost.textContent || '', /工作规范/);
    assert.match(zhHost.textContent || '', /当前项目/);
    assert.match(zhHost.textContent || '', /全局/);
    assert.match(zhHost.textContent || '', /始终遵守/);
    assert.match(zhHost.textContent || '', /对话记忆/);
    assert.match(zhHost.textContent || '', /从纠正中学习/);
    assert.equal(zhHost.querySelector('[data-ms-action="gl-save-suggestion"]'), null, 'requiresRepoApproval must not render direct Save button');
    assert.ok(zhHost.querySelector('[data-ms-action="gl-copy-suggestion"]'), 'requiresRepoApproval renders Copy button');

    const advBody = zhHost.querySelector('[data-ms-gl-adv-body="1"]');
    assert.ok(advBody, 'Advanced body renders when guidelinesAdvancedOpen is true');
    assert.equal(advBody.querySelector('[data-ms-key="fastIoRulesEnabled"]')?.getAttribute('aria-checked'), 'false');
    assert.match(advBody.textContent || '', /通用行为准则/);
    assert.match(advBody.textContent || '', /规则来源/);
    assert.ok(advBody.querySelector('[data-ms-gl-reveal="/tmp/demo-repo/AGENTS.md"]'));
    assert.ok(advBody.querySelector('[data-ms-gl-rot="rot-1"]'));
    assert.ok(advBody.querySelector('[data-ms-gl-dismiss-rot="rot-1"]'));
    assert.ok(advBody.querySelector('[data-ms-gl-git-block="1"]'));
    assert.equal(advBody.querySelector('[data-ms-wf-proj-mode="protect-main"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(advBody.querySelector('[data-ms-wf-proj-remote-kill="guarded"]')?.getAttribute('aria-checked'), 'true');
    assert.ok(advBody.querySelector('[data-ms-nav="workspace-git-workflow"]'));
    const locksBox = advBody.querySelector('[data-ms-gl-locks="present"]');
    assert.ok(locksBox, 'Deterministic locks renders read-only box when present');
    assert.equal(locksBox.querySelectorAll('input, textarea, select').length, 0, 'Deterministic locks must stay strictly read-only');
    assert.match(locksBox.textContent || '', /只读展示/);
    assert.ok(locksBox.querySelector('[data-ms-gl-reveal="/tmp/demo-repo/.agents/locks.json"]'));

    // 3. Disabling learnFromCorrectionsEnabled suppresses pending suggestion card & absent locks shows empty state
    const quietHost = doc.createElement('div');
    quietHost.appendChild(
      renderL2WorkingGuidelines(
        { ...DEFAULT_STUDIO_PREFS, learnFromCorrectionsEnabled: false },
        { state: { guidelinesScope: 'global', guidelinesData: { ...sampleData, scope: 'global', deterministicLocks: { present: false } }, guidelinesAdvancedOpen: true }, L: (_zh, en) => en, doc }
      )
    );
    assert.equal(quietHost.querySelector('[data-ms-gl-suggestion="1"]'), null, 'pending suggestion hidden when learnFromCorrectionsEnabled is false');
    assert.equal(quietHost.querySelector('[data-ms-gl-locks="present"]'), null);
    assert.match(quietHost.textContent || '', /No \.agents\/locks\.json configured/);
  } finally {
    dom.window.close();
  }
});

test('Working guidelines runtime: openDrawer(working-guidelines), scope switch, save/undo/dismiss, primary switches & Advanced RPCs', async () => {
  const rpcCalls = [];
  let projectSaved = [];
  let projectSuggestion = {
    id: 'sugg-p1',
    sig: 'sig-p1',
    scope: 'project',
    repoRoot: '/tmp/demo-repo',
    trigger: 'recurring',
    chatCount: 2,
    proposedText: 'Always run targeted tests before full suite',
    targetKind: 'personal_pref',
  };
  let globalSuggestion = {
    id: 'sugg-g1',
    sig: 'sig-g1',
    scope: 'global',
    trigger: 'explicit_rule',
    proposedText: 'Prefer concise plain-language summaries',
    targetKind: 'personal_pref',
  };
  let ruleHealth = [
    { fingerprint: 'fp-rot-1', ruleFile: '/tmp/demo-repo/AGENTS.md', ruleRelPath: 'AGENTS.md', line: 8, missingPath: 'docs/gone.md', repoRoot: '/tmp/demo-repo' },
  ];

  const env = withDom(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div id="ag-claude-ux-settings-panel"></div>
    </body></html>`,
    {
      rpc: async (action, payload) => {
        rpcCalls.push({ action, payload });
        if (action === 'studio.guidelines.get') {
          const scope = payload?.scope === 'global' ? 'global' : 'project';
          return {
            ok: true,
            scope,
            repoRoot: scope === 'project' ? '/tmp/demo-repo' : '',
            projectName: scope === 'project' ? 'demo-repo' : '',
            alwaysFollow: scope === 'project' ? [...projectSaved] : [],
            pendingSuggestion: scope === 'project' ? projectSuggestion : globalSuggestion,
            sources: [{ kind: 'agents_md', label: 'AGENTS.md', path: '/tmp/demo-repo/AGENTS.md', exists: true, count: 1 }],
            ruleHealth: [...ruleHealth],
            gitProtection: scope === 'project' ? { repoRoot: '/tmp/demo-repo', effectiveMode: 'observe', overrideMode: 'observe', remoteKill: 'guarded' } : null,
            deterministicLocks: { present: true, locksFile: '/tmp/demo-repo/.agents/locks.json', lockedFilesCount: 1, paramLocksCount: 0, bannedPatternsCount: 0, items: [{ kind: 'file', label: 'README.md' }] },
          };
        }
        if (action === 'studio.guidelines.save') {
          const savedItem = { id: 'saved-1', text: payload.text, sourceKind: 'personal_pref', removable: true };
          projectSaved = [savedItem, ...projectSaved];
          projectSuggestion = null;
          return { ok: true, undoId: 'saved-1', savedItem };
        }
        if (action === 'studio.guidelines.undo') {
          projectSaved = projectSaved.filter((it) => it.id !== payload.id);
          return { ok: true };
        }
        if (action === 'studio.guidelines.dismiss') {
          if (payload.sig === 'sig-g1') globalSuggestion = null;
          return { ok: true };
        }
        if (action === 'maintenance.item.dismiss') {
          ruleHealth = ruleHealth.filter((it) => it.fingerprint !== payload.fingerprint);
          return { ok: true };
        }
        if (action === 'studio.fastIo.sync') {
          return { ok: true, installed: payload?.enabled !== false && payload?.remove !== true };
        }
        return { ok: true };
      },
    }
  );
  const { doc } = env;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });
  try {
    // 1. openDrawer('working-guidelines') lands directly on Working guidelines with Back -> L1
    rt.openDrawer('working-guidelines');
    await flush(10);
    const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'Working guidelines');
    assert.equal(drawer.querySelector('.agy-ms-crumb')?.textContent, 'AGY Studio Settings');
    assert.ok(drawer.querySelector('[data-ms-gl-suggestion="1"]'));

    // 2. Save inline suggestion -> prepends to Always follow & shows Undo bar -> Undo removes it cleanly
    drawer.querySelector('[data-ms-action="gl-save-suggestion"]').click();
    await flush(10);
    assert.ok(rpcCalls.some((c) => c.action === 'studio.guidelines.save'));
    assert.equal(drawer.querySelector('[data-ms-gl-suggestion="1"]'), null);
    assert.equal(drawer.querySelectorAll('[data-ms-gl-always-list="1"] .agy-ms-gl-item').length, 1);
    assert.ok(drawer.querySelector('[data-ms-gl-undo-bar="1"]'), 'Undo bar renders after save');

    drawer.querySelector('[data-ms-action="gl-undo"]').click();
    await flush(10);
    assert.ok(rpcCalls.some((c) => c.action === 'studio.guidelines.undo' && c.payload?.id === 'saved-1'));
    assert.equal(drawer.querySelector('[data-ms-gl-undo-bar="1"]'), null);
    assert.equal(drawer.querySelectorAll('[data-ms-gl-always-list="1"] .agy-ms-gl-item').length, 0);

    // 3. Switch scope to Global -> renders global suggestion -> Ignore calls studio.guidelines.dismiss
    drawer.querySelector('[data-ms-gl-scope="global"]').click();
    await flush(10);
    assert.equal(drawer.querySelector('[data-ms-gl-view="1"]')?.getAttribute('data-ms-gl-active-scope'), 'global');
    assert.match(drawer.querySelector('.agy-ms-gl-sugg-text')?.textContent || '', /Prefer concise plain-language summaries/);
    drawer.querySelector('[data-ms-action="gl-dismiss-suggestion"]').click();
    await flush(10);
    assert.ok(rpcCalls.some((c) => c.action === 'studio.guidelines.dismiss' && c.payload?.sig === 'sig-g1'));
    assert.equal(drawer.querySelector('[data-ms-gl-suggestion="1"]'), null);

    // 4. Primary switches: toggle conversationMemoryEnabled OFF -> ON (triggers anchors.plugin.sync) & learnFromCorrectionsEnabled OFF
    drawer.querySelector('[data-ms-kind="studio"][data-ms-key="conversationMemoryEnabled"]').click();
    await flush();
    assert.equal(studioPrefs.get().conversationMemoryEnabled, false);
    drawer.querySelector('[data-ms-kind="studio"][data-ms-key="conversationMemoryEnabled"]').click();
    await flush();
    assert.equal(studioPrefs.get().conversationMemoryEnabled, true);
    assert.ok(rpcCalls.some((c) => c.action === 'anchors.plugin.sync'));

    drawer.querySelector('[data-ms-kind="studio"][data-ms-key="learnFromCorrectionsEnabled"]').click();
    await flush();
    assert.equal(studioPrefs.get().learnFromCorrectionsEnabled, false);

    // 5. Collapsible Advanced section: toggle fastIoRulesEnabled, reveal file, and dismiss ruleHealth finding
    drawer.querySelector('[data-ms-gl-scope="project"]').click();
    await flush(10);
    drawer.querySelector('[data-ms-action="toggle-guidelines-advanced"]').click();
    await flush();
    assert.ok(drawer.querySelector('[data-ms-gl-adv-body="1"]'));
    drawer.querySelector('[data-ms-gl-reveal="/tmp/demo-repo/.agents/locks.json"]').click();
    await flush();
    assert.ok(rpcCalls.some((c) => c.action === 'host.file.reveal' && c.payload?.targetPath === '/tmp/demo-repo/.agents/locks.json'));
    drawer.querySelector('[data-ms-gl-dismiss-rot="fp-rot-1"]').click();
    await flush(10);
    assert.ok(rpcCalls.some((c) => c.action === 'maintenance.item.dismiss' && c.payload?.fingerprint === 'fp-rot-1'));
    assert.equal(drawer.querySelector('[data-ms-gl-rot="fp-rot-1"]'), null);

    // 6. Calling openDrawer('working-guidelines') while drawer is already open on another view jumps straight back to working-guidelines
    rt.pushView('models');
    await flush();
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'Models & Agents');
    rt.openDrawer('working-guidelines');
    await flush(10);
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'Working guidelines');
  } finally {
    rt.dispose();
    studioPrefs.dispose();
    env.cleanup();
  }
});

test('Working guidelines repoRoot override targets /proj/B over active /proj/A, clears on closeDrawer, and wires from detail-view', async () => {
  const rpcCalls = [];
  const suggestionsByRepo = {
    '/proj/A': {
      id: 'sugg-a',
      sig: 'sig-a',
      scope: 'project',
      trigger: 'recurring',
      chatCount: 2,
      proposedText: 'Use npm test in proj A',
      targetKind: 'personal_pref',
    },
    '/proj/B': {
      id: 'sugg-b',
      sig: 'sig-b',
      scope: 'project',
      trigger: 'recurring',
      chatCount: 2,
      proposedText: 'Use pytest in proj B',
      targetKind: 'personal_pref',
    },
  };

  const env = withDom(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div id="ag-claude-ux-settings-panel"></div>
      <section id="detail-host"></section>
    </body></html>`,
    {
      rpc: async (action, payload) => {
        rpcCalls.push({ action, payload });
        if (action === 'studio.guidelines.get') {
          const repoRoot = payload?.repoRoot || '';
          const projectName = repoRoot ? repoRoot.split('/').pop() : '';
          return {
            ok: true,
            scope: payload?.scope === 'global' ? 'global' : 'project',
            repoRoot,
            projectName,
            alwaysFollow: [],
            pendingSuggestion: suggestionsByRepo[repoRoot] || null,
            sources: [],
            ruleHealth: [],
            gitProtection: repoRoot ? { repoRoot, effectiveMode: 'observe', overrideMode: 'observe', remoteKill: 'guarded' } : null,
            deterministicLocks: { present: false },
          };
        }
        if (action === 'studio.guidelines.save') {
          const savedItem = { id: `saved-${payload.repoRoot}`, text: payload.text, sourceKind: 'personal_pref', removable: true };
          suggestionsByRepo[payload.repoRoot] = null;
          return { ok: true, undoId: savedItem.id, savedItem };
        }
        return { ok: true };
      },
    }
  );
  const { doc, dom } = env;
  // Active workspace in the desktop window is /proj/A
  dom.window.__agClaudeUxBridge = {
    resolveActiveConversationContext: () => ({ repoRoot: '/proj/A' }),
  };

  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });
  const detailOpenCalls = [];
  const pState = {
    activeProjectId: 'proj-b',
    projectsContextMap: { '/proj/B': { instructions: '', files: [], extraFolders: [], scheduledTasks: [] } },
    pdActiveWorktreeByProj: {},
    projectsWorkspaceStatusMap: {},
    projectsWorkspaceBusyDirs: new Set(),
    projectSelectedFolderPath: '',
    projectChatSearchQuery: '',
    projectComposerDrafts: new Map(),
    projectComposerMedia: new Map(),
    projectSuggestionsMap: {},
    projectSuggestionsBusyDirs: new Set(),
    projectFolderDropdownOpen: false,
    projectFolderSearch: '',
    pdMentionState: { open: false, projectId: '', items: [], activeIndex: 0 },
    pdDirtyExpanded: false,
    pdExpandedCommitHash: '',
    pdBreadcrumbMenuOpen: false,
  };
  const detailView = createProjectDetailView(
    {
      FEAT: { i18n: false },
      L: (_zh, en) => en,
      later: (fn, ms) => setTimeout(fn, ms),
      escapeHtml: (s) => String(s ?? ''),
      pState,
      ICONS: { SVG_CLAUDE_PROJECTS_ICON: '<svg/>', SVG_PROJ_CHEVRON: '<svg/>', SVG_PROJ_SEND_ARROW: '<svg/>', SVG_PROJ_PLUS: '+', SVG_PROJ_EDIT: 'e' },
      modelApi: {
        buildReduxModelSelectorApi: () => ({}),
        discoverModelSelectorApi: () => null,
        formatProjectComposerModelParts: () => ({ name: 'Gemini', effort: 'High' }),
      },
      hasDroppedContextPayload: () => false,
      extractDroppedContextMentions: () => [],
      attachConversationDragTransfer: () => {},
      attachFileDragTransfer: () => {},
    },
    {
      formatShortHomePath: (p) => p,
      formatProjectTimeAgo: () => '1m',
      closeProjectActionMenu: () => {},
      openProjectActionMenu: () => {},
      pickAndAddFolderToProject: () => {},
      removeExtraFolderFromProject: () => {},
      pickAndAddFilesToProject: () => {},
      addDroppedFilesToProject: () => {},
      removeFileFromProject: () => {},
      getProjectMentionMap: () => new Map(),
      closePdMentionMenu: () => {},
      renderPdMentionPopover: () => {},
      syncPdMentionPills: () => {},
      getProjectMediaList: () => [],
      extractComposerImageFiles: () => [],
      stagePdComposerImageFiles: () => {},
      syncPdMediaStrip: () => {},
      movePdMentionSelection: () => {},
      applyPdMentionSelection: () => {},
      appendDroppedMentionsToPdComposer: () => {},
      openUrlAtTextareaCaret: () => false,
      updatePdMentionMenuForInput: () => {},
      openProjectInstructionsModal: () => {},
      runProjectScheduledTask: () => {},
      deleteProjectScheduledTaskFromUi: async () => ({ ok: true }),
      openProjectScheduledModal: () => {},
      fetchProjectWorkspaceStatus: () => {},
      bindProjectWorkspaceEvents: () => {},
      formatInstructionsPreview: (text) => {
        const el = doc.createElement('div');
        el.textContent = text;
        return { node: el, lineCount: 1 };
      },
      buildTopbar: () => {
        const bar = doc.createElement('div');
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.setAttribute('data-ag-pd-open-guidelines', 'true');
        btn.textContent = 'Working guidelines';
        bar.appendChild(btn);
        return bar;
      },
      buildProjectHero: () => doc.createElement('div'),
      buildWorkspacePulseSection: () => null,
      buildQuickActionsStrip: () => null,
      buildRecentsHeader: () => doc.createElement('div'),
      buildDetailChats: () => null,
      buildDetailFiles: () => null,
      buildDetailScheduled: () => null,
      buildFolderMenu: () => null,
      suggestionsUi: { applySuggestion: () => {}, loadProjectSuggestions: () => {} },
      renderProjectsView: () => {},
      enterProjectWorkspace: () => {},
      startNewChatInProject: () => {},
      togglePdModelMenu: () => {},
      openConversationFromProject: () => {},
      showProjectsFloatingNotice: () => {},
      closeProjectsView: () => {},
    }
  );

  try {
    // 1. Clicking Working guidelines in detail-view for /proj/B calls openDrawer('working-guidelines', { repoRoot: '/proj/B' })
    dom.window.__agyStudioSettings = {
      openDrawer(view, opts) {
        detailOpenCalls.push({ view, opts });
        return rt.openDrawer(view, opts);
      },
    };
    const hostEl = doc.getElementById('detail-host');
    const projB = { id: 'proj-b', name: 'B', dirPath: '/proj/B', chats: [] };
    detailView.renderProjectDetailView(hostEl, projB, [projB]);
    hostEl.querySelector('[data-ag-pd-open-guidelines]').click();
    await flush(10);

    assert.deepEqual(detailOpenCalls, [{ view: 'working-guidelines', opts: { repoRoot: '/proj/B' } }]);
    const drawer = doc.getElementById('agy-maga-settings-drawer');
    const firstGet = rpcCalls.find((c) => c.action === 'studio.guidelines.get');
    assert.deepEqual(firstGet?.payload, { scope: 'project', repoRoot: '/proj/B' });
    assert.equal(drawer.querySelector('[data-ms-gl-project-chip="1"]')?.textContent, 'B');

    // 2. Saving a suggestion saves against /proj/B (NOT active workspace /proj/A)
    drawer.querySelector('[data-ms-action="gl-save-suggestion"]').click();
    await flush(10);
    const saveCall = rpcCalls.find((c) => c.action === 'studio.guidelines.save');
    assert.equal(saveCall?.payload?.repoRoot, '/proj/B');
    assert.equal(saveCall?.payload?.text, 'Use pytest in proj B');

    // 3. Closing drawer clears guidelinesRepoOverride -> plain openDrawer('working-guidelines') loads active /proj/A
    rpcCalls.length = 0;
    rt.closeDrawer();
    rt.openDrawer('working-guidelines');
    await flush(10);
    const reopenGet = rpcCalls.find((c) => c.action === 'studio.guidelines.get');
    assert.deepEqual(reopenGet?.payload, { scope: 'project', repoRoot: '/proj/A' });
    assert.equal(drawer.querySelector('[data-ms-gl-project-chip="1"]')?.textContent, 'A');
  } finally {
    detailView.dispose();
    rt.dispose();
    studioPrefs.dispose();
    env.cleanup();
  }
});
