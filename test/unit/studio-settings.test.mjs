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

    // 4. Dynamic breadcrumbs reflect actual stack: L1 -> Advanced -> models-opus-gate vs L1 -> models -> models-opus-gate
    drawer.querySelector('[data-ms-action="toggle-autonomy-advanced"]').click();
    await flush();
    assert.match(drawer.textContent || '', /Working guidelines/, 'fastIoRulesEnabled uses Working guidelines label');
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

    // 2. Honest plugin-sync failure toast & host-write failure toast
    rt.popView();
    rt.popView();
    panel.querySelector('[data-ms-action="toggle-autonomy-advanced"]').click();
    await flush();
    panel.querySelector('[data-ms-kind="studio"][data-ms-key="fastIoRulesEnabled"]').click();
    await flush();
    assert.equal(panel.querySelector('.agy-ms-toast')?.getAttribute('data-tone'), 'error');
    assert.match(panel.querySelector('.agy-ms-toast')?.textContent || '', /Plugin sync failed/);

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
  } finally {
    dom.window.close();
  }
});
