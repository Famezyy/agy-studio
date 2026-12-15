import { withDomGlobals } from '../helpers/dom.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createStudioPrefsRuntime } from '../../desktop/modules/studio-prefs.mjs';
import { createSettingsHostModule, createStudioSettingsRuntime } from '../../desktop/modules/studio-settings.mjs';
import { handleRemoteSettingsClick, handleRemoteSettingsInput, stopRemotePairingTimer } from '../../desktop/modules/settings/remote-events.mjs';
import { renderL2Remote } from '../../desktop/modules/settings/remote-view.mjs';
import { handleUpdateSettingsClick, loadStudioVersionInfoIfNeeded, startUpdateStatusPolling, stopUpdateStatusPolling } from '../../desktop/modules/settings/update-events.mjs';
import { renderL3AutoCompact, renderL3OpusGate } from '../../desktop/modules/settings/views-autonomy.mjs';
import { renderL2WorkingGuidelines } from '../../desktop/modules/settings/views-guidelines.mjs';
import { renderL2Workspace } from '../../desktop/modules/settings/views-workspace.mjs';
import { DEFAULT_STUDIO_PREFS } from '../../studio/shared/prefs-schema.mjs';
import { createProjectDetailView } from '../../desktop/modules/projects/detail-view.mjs';

function withDom(t, html, { url = 'http://127.0.0.1/c/conv-settings-1', rpc = async () => ({ ok: true }) } = {}) {
  const { window } = new JSDOM(html, { url }); const { navigator, MouseEvent, KeyboardEvent } = window;
  withDomGlobals(t, { window, navigator, MouseEvent, KeyboardEvent }); window.__agProjectCall = rpc; t.after(() => window.close());
  return { window, doc: window.document };
}
const panelHtml = '<!doctype html><html data-ag-ux-lang="en"><body><div id="ag-claude-ux-settings-panel"></div></body></html>';

function escapeFrom(el) { el.focus(); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); }

function openPanel(rt, doc, section, view) {
  rt.sync(); const panel = doc.getElementById('ag-claude-ux-settings-panel'); rt.pushView(section); rt.pushView(view);
  return { panel, find: selector => panel.querySelector(selector) };
}

function settingsRuntime() {
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  return { studioPrefs, rt: createStudioSettingsRuntime({ studioPrefs }) };
}
const flush = async (n = 6) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };

test('Dual-host isolation, single active root, dynamic breadcrumbs, inert drawer, credential wipe & export/brand hygiene', async t => {
  const env = withDom(t, `<!doctype html><html data-ag-ux-lang="en"><body> <div data-testid="overview-panel"><div><button type="button" data-testid="overview-panel-customize-trigger">C</button></div></div>
    <div id="ag-claude-ux-settings-nav"><button type="button"><span>Old</span></button></div> <div id="ag-claude-ux-settings-panel"></div> <button id="prev-focus-btn" type="button">Prev</button> </body></html>`, { rpc: async action => {
    if (action === 'project.suggestionsConfig.get') {
      return { ok: true, enabled: true, autoRefresh: true, model: 'gemini-3.8-flash', baseUrl: 'https://generativelanguage.googleapis.com', hasApiKey: false, apiKeySource: 'none' };
    }
    return { ok: true };
  } });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime(); const prevCreateObjUrl = URL.createObjectURL; const prevRevokeObjUrl = URL.revokeObjectURL;
  const downloaded = []; const origAnchorClick = env.window.HTMLAnchorElement.prototype.click;
  try {
    rt.sync(); const panel = doc.getElementById('ag-claude-ux-settings-panel'); const find = selector => panel.querySelector(selector);
    assert.equal(doc.querySelectorAll('#agy-maga-settings-root').length, 1); assert.ok(find('#agy-maga-settings-root'));
    assert.equal(doc.querySelector('#ag-claude-ux-settings-nav button span')?.textContent, 'AGY Studio'); find('[data-ms-nav="workspace"]').click(); await flush();
    assert.equal(find('.agy-ms-title')?.textContent, 'Workspace & Panels'); assert.equal(find('.agy-ms-crumb')?.textContent, 'AGY Studio Settings');
    const prevBtn = doc.getElementById('prev-focus-btn'); prevBtn.focus(); rt.openDrawer(); const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.equal(doc.querySelectorAll('#agy-maga-settings-root').length, 1, 'only one settings root may exist across drawer and page');
    assert.equal(find('#agy-maga-settings-root'), null, 'page root unmounted while drawer is open'); assert.equal(drawer.getAttribute('role'), 'dialog');
    assert.equal(drawer.getAttribute('aria-label'), 'AGY Studio Settings'); assert.equal(drawer.hasAttribute('aria-hidden'), false);
    assert.equal(drawer.hasAttribute('inert'), false); assert.equal(drawer.inert, false); const toast = drawer.querySelector('.agy-ms-toast');
    assert.equal(toast?.getAttribute('role'), 'status'); assert.equal(toast?.getAttribute('aria-live'), 'polite'); URL.createObjectURL = () => 'blob:test-export';
    URL.revokeObjectURL = () => {}; env.window.HTMLAnchorElement.prototype.click = function clickSpy() { downloaded.push(this.download); };
    drawer.querySelector('[data-ms-action="export"]').click(); await flush(); assert.equal(downloaded.length, 1);
    assert.match(downloaded[0], /^agy-studio-config-\d{4}-\d{2}-\d{2}\.json$/);
    const l1Navs = Array.from(drawer.querySelectorAll('.agy-ms-cat[data-ms-nav]')).map(el => el.getAttribute('data-ms-nav'));
    assert.equal(l1Navs[0], 'working-guidelines', 'working-guidelines must be the first L1 module row');
    drawer.querySelector('[data-ms-action="toggle-autonomy-advanced"]').click(); await flush();
    assert.equal(drawer.querySelector('[data-ms-adv-body="1"] [data-ms-key="fastIoRulesEnabled"]'), null, 'fastIoRulesEnabled consolidated under working-guidelines');
    drawer.querySelector('[data-ms-adv-body="1"] [data-ms-nav="models-opus-gate"]').click(); await flush();
    assert.equal(drawer.querySelector('.agy-ms-crumb')?.textContent, 'AGY Studio Settings'); drawer.querySelector('[data-ms-action="back"]').click(); await flush();
    drawer.querySelector('[data-ms-nav="models"]').click(); await flush(); drawer.querySelector('[data-ms-nav="models-opus-gate"]').click(); await flush();
    assert.equal(drawer.querySelector('.agy-ms-crumb')?.textContent, 'AGY Studio Settings / Models & Agents'); rt.pushView('workspace-ai-suggestions'); await flush();
    assert.match(drawer.textContent || '', /recent chat excerpts, project paths, and Git workspace information/i);
    const keyInp = drawer.querySelector('[data-ms-ai-input="apiKey"]'); keyInp.value = 'AIza-transient-secret-999';
    keyInp.dispatchEvent(new env.window.Event('input', { bubbles: true })); keyInp.focus(); rt.closeDrawer({ restore: true });
    assert.equal(drawer.getAttribute('aria-hidden'), 'true'); assert.equal(drawer.hasAttribute('inert'), true); assert.equal(drawer.inert, true);
    assert.equal(doc.activeElement, prevBtn, 'closing drawer restores focus out of inert drawer'); assert.equal(doc.querySelectorAll('#agy-maga-settings-root').length, 1);
    assert.ok(find('#agy-maga-settings-root')); assert.equal(find('.agy-ms-title')?.textContent, 'Workspace & Panels'); rt.openDrawer();
    rt.pushView('workspace-ai-suggestions'); await flush();
    assert.equal(drawer.querySelector('[data-ms-ai-input="apiKey"]')?.value, '', 'transient API key draft must be cleared on drawer close');
  } finally {
    URL.createObjectURL = prevCreateObjUrl; URL.revokeObjectURL = prevRevokeObjUrl; env.window.HTMLAnchorElement.prototype.click = origAnchorClick; rt.dispose();
    studioPrefs.dispose();
  }
});

test('AI Suggestions preserves unsaved draft across Test Connection, toasts fail honestly, and keyboard radio/tab arrows restore focus', async t => {
  let testResolver = null; const testPayloads = []; let failSyncs = true;
  const env = withDom(t, panelHtml, {
    rpc: async (action, payload) => {
      if (action === 'project.suggestionsConfig.get') {
        return { ok: true, enabled: true, autoRefresh: true, model: 'gemini-3.8-flash', baseUrl: 'https://generativelanguage.googleapis.com', hasApiKey: false, apiKeySource: 'none' };
      }
      if (action === 'project.suggestionsConfig.test') { testPayloads.push(payload); return new Promise(resolve => { testResolver = resolve; }); }
      if (action === 'studio.fastIo.sync' || action === 'opus.plugin.sync' || action === 'fleet.plugin.sync') { return failSyncs ? { ok: false, error: 'sync_failed' } : { ok: true, installed: true }; }
      return { ok: true };
    }
  });
  const { doc } = env;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autonomyProfile: 'solo', opusGateMode: 'off', motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });
  try {
    rt.sync(); const panel = doc.getElementById('ag-claude-ux-settings-panel'); const find = selector => panel.querySelector(selector); rt.pushView('workspace');
    rt.pushView('workspace-ai-suggestions'); await flush();
    const setInput = (k, v) => { const el = find(`[data-ms-ai-input="${k}"]`); el.value = v; el.dispatchEvent(new env.window.Event('input', { bubbles: true })); };
    setInput('apiKey', 'AIza-unsaved-draft-key'); setInput('model', 'gemini-2.5-flash'); setInput('baseUrl', 'https://custom-proxy.example.com');
    find('[data-ms-action="ai-sugg-test"]').click(); await flush(); assert.equal(testPayloads.length, 1);
    assert.deepEqual(testPayloads[0], { apiKey: 'AIza-unsaved-draft-key', model: 'gemini-2.5-flash', baseUrl: 'https://custom-proxy.example.com' });
    assert.equal(find('[data-ms-action="ai-sugg-test"]')?.disabled, true, 'Test button disables while in flight');
    assert.equal(find('[data-ms-ai-input="apiKey"]')?.value, 'AIza-unsaved-draft-key', 'unsaved apiKey survives busy re-render');
    assert.equal(find('[data-ms-ai-input="model"]')?.value, 'gemini-2.5-flash', 'unsaved model survives busy re-render');
    assert.equal(find('[data-ms-ai-input="baseUrl"]')?.value, 'https://custom-proxy.example.com', 'unsaved baseUrl survives busy re-render');
    testResolver({ ok: false, error: 'invalid_key' }); await flush(); assert.equal(find('[data-ms-action="ai-sugg-test"]')?.disabled, false);
    assert.equal(find('[data-ms-ai-input="apiKey"]')?.value, 'AIza-unsaved-draft-key', 'unsaved apiKey survives failed test re-render');
    assert.equal(find('[data-ms-ai-input="model"]')?.value, 'gemini-2.5-flash');
    assert.equal(find('[data-ms-ai-input="baseUrl"]')?.value, 'https://custom-proxy.example.com'); assert.equal(find('.agy-ms-toast')?.getAttribute('data-tone'), 'error');
    find('[data-ms-action="back"]').click(); await flush(); rt.pushView('workspace-ai-suggestions'); await flush();
    assert.equal(find('[data-ms-ai-input="apiKey"]')?.value, '', 'navigating back wipes sensitive AI key draft'); rt.popView(); rt.popView();
    rt.pushView('working-guidelines'); await flush(); find('[data-ms-kind="studio"][data-ms-key="fastIoRulesEnabled"]').click(); await flush();
    assert.equal(find('.agy-ms-toast')?.getAttribute('data-tone'), 'error'); assert.match(find('.agy-ms-toast')?.textContent || '', /Plugin sync failed/); rt.popView();
    rt.pushView('stream'); find('[data-ms-seg-kind="step"][data-ms-seg-val="verbose"]').click(); await flush();
    assert.equal(find('.agy-ms-toast')?.getAttribute('data-tone'), 'error'); assert.match(find('.agy-ms-toast')?.textContent || '', /Some settings could not be applied/);
    rt.popView(); failSyncs = false; const soloCard = find('[data-ms-profile="solo"]'); soloCard.focus();
    soloCard.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })); await flush();
    assert.equal(studioPrefs.get().autonomyProfile, 'guarded');
    assert.equal(doc.activeElement?.getAttribute('data-ms-profile'), 'guarded', 'ArrowRight must restore focus to newly rendered radio'); rt.pushView('models-opus-gate');
    const offRadio = find('[data-ms-seg-key="opusGateMode"][data-ms-seg-val="semi"]'); offRadio.focus();
    offRadio.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })); await flush();
    assert.equal(studioPrefs.get().opusGateMode, 'auto');
    assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'auto', 'ArrowRight restores focus on segmented studio radio'); rt.popView();
    rt.pushView('models-theme'); const capTab = find('[role="tab"][data-ms-studio-tab="capsule"]'); capTab.focus();
    capTab.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })); await flush();
    assert.equal(find('[role="tab"][data-ms-studio-tab="slider"]')?.getAttribute('aria-selected'), 'true');
    assert.equal(doc.activeElement?.getAttribute('data-ms-studio-tab'), 'slider', 'ArrowRight on tablist moves selection and focus');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Remote settings isolates save payloads, renders failed diagnostics honestly, invalidates QR on role/TTL/expiry, and uses disclosure blocks', async t => {
  const savedConfigs = []; let diagMode = 'throw'; let pairingResp = null;
  const env = withDom(t, '<!doctype html><html><body><div id="rem-root"></div></body></html>', {
    rpc: async (action, payload) => {
      if (action === 'remote.config.save') {
        savedConfigs.push(JSON.parse(JSON.stringify(payload)));
        return { ok: true, config: { ...baseStatus.config, ...payload }, gateway: baseStatus.gateway, hostCount: 1, activeDeviceCount: 0, devices: [] };
      }
      if (action === 'remote.diagnostics.run') {
        if (diagMode === 'throw') throw new Error('daemon_down');
        if (diagMode === 'fail-no-items') return { ok: false, error: 'bridge_timeout' };
        return { ok: true, items: [{ level: 'info', message: 'Gateway healthy' }] };
      }
      if (action === 'remote.pairing.create') return pairingResp;
      return { ok: true };
    }
  });
  const baseStatus = {
    ok: true,
    config: { enabled: false, port: 18791, transport: 'loopback', allowedHosts: ['127.0.0.1', 'localhost'], allowedOrigins: [], allowLocalPairingWithoutEdge: true, androidIncludeUaTag: false, androidUaTag: '' },
    gateway: { running: false, port: 18791, healthStatus: 'off' }, hostCount: 1, activeDeviceCount: 0, devices: []
  };
  const { doc } = env; const root = doc.getElementById('rem-root');
  const state = { remoteStatus: JSON.parse(JSON.stringify(baseStatus)), remotePairRole: 'observe', remotePairTtl: 120 }; const toasts = []; const L = (_zh, en) => en;
  const render = () => { root.replaceChildren(renderL2Remote(state, { L, doc })); };
  const ctx = { state, renderActiveHost: () => render(), flashToast: (_zh, en, tone = 'ok') => toasts.push({ text: en, tone }) };
  try {
    render(); assert.ok(root.querySelector('details.agy-ms-disclosure'), 'Android APK options render in a details.agy-ms-disclosure block');
    const portInp = root.querySelector('[data-ms-remote-input="port"]'); portInp.value = '19999'; handleRemoteSettingsInput(portInp, root, ctx);
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-toggle="enabled"]'), root, ctx);
    assert.deepEqual(savedConfigs.at(-1), { enabled: true }, 'gateway toggle must NOT commit unsaved port');
    assert.equal(root.querySelector('[data-ms-remote-input="port"]')?.value, '19999', 'unsaved port draft survives gateway toggle re-render'); diagMode = 'throw';
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="diagnose"]'), root, ctx); assert.equal(toasts.at(-1).tone, 'error');
    assert.ok(root.querySelector('.agy-ms-remote-diag-item[data-level="error"]'));
    assert.doesNotMatch(root.textContent || '', /All gateway config, permission, and build checks passed/); diagMode = 'fail-no-items';
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="diagnose"]'), root, ctx);
    assert.ok(root.querySelector('.agy-ms-remote-diag-item[data-level="error"]'));
    assert.doesNotMatch(root.textContent || '', /All gateway config, permission, and build checks passed/); diagMode = 'ok';
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="diagnose"]'), root, ctx);
    assert.ok(root.querySelector('details.agy-ms-disclosure summary')?.textContent?.includes('Diagnostics passed'));
    pairingResp = { ok: true, code: 'PAIR-1111', pairingUrl: 'http://127.0.0.1:18791/#pair=AAA', role: 'observe', expiresAt: Date.now() + 120_000 };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx);
    assert.ok(root.querySelector('.agy-ms-remote-qr-box svg'), 'active pairing renders QR SVG');
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="steer"]'), root, ctx);
    assert.equal(state.remotePairing, null, 'changing pair role invalidates existing QR'); assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null);
    pairingResp = { ok: true, code: 'PAIR-2222', pairingUrl: 'http://127.0.0.1:18791/#pair=BBB', role: 'steer', expiresAt: Date.now() + 120_000 };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx); assert.ok(root.querySelector('.agy-ms-remote-qr-box svg'));
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-ttl="300"]'), root, ctx);
    assert.equal(state.remotePairing, null, 'changing pair TTL invalidates existing QR'); assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null);
    state.remotePairing = { ok: true, code: 'PAIR-OLD', pairingUrl: 'http://127.0.0.1:18791/#pair=OLD', role: 'steer', expiresAt: Date.now() - 1000 }; render();
    assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null, 'expired pairing must not render QR SVG'); assert.match(root.textContent || '', /Pairing QR expired/);
    const copyUrlBtn = doc.createElement('button'); copyUrlBtn.setAttribute('data-ms-remote-action', 'copy-pair-url');
    await handleRemoteSettingsClick(copyUrlBtn, root, ctx); assert.equal(toasts.at(-1).tone, 'error'); assert.match(toasts.at(-1).text, /expired/i);
  } finally { stopRemotePairingTimer(state); }
});

test('Update polling tolerates bounded bridge drops, times out cleanly, guards duplicate starts, and enforces monotonic poll generations', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const toasts = []; let pollCalls = 0; const state1 = { updateJob: { inProgress: true, phase: 'restarting' }, updateDisconnectCount: 0 };
    startUpdateStatusPolling(state1, {
      pollIntervalMs: 50, maxDisconnectTicks: 3, flashToast: (_zh, en, tone = 'ok') => toasts.push({ text: en, tone }), renderActiveHost: () => {},
      callRpc: async () => {
        pollCalls += 1;
        if (pollCalls <= 2) return { ok: false, error: 'bridge_down' };
        return { ok: true, local: { version: '2.7.0' }, status: { inProgress: false, phase: 'succeeded', toVersion: '2.7.0' } };
      }
    });
    t.mock.timers.tick(55); await flush(); assert.equal(state1.updateDisconnectCount, 1); assert.equal(state1.updatePollActive, true); t.mock.timers.tick(55); await flush();
    assert.equal(state1.updateDisconnectCount, 2); t.mock.timers.tick(55); await flush(); assert.equal(state1.updateDisconnectCount, 0);
    assert.equal(state1.updatePollActive, false); assert.equal(state1.updateJob.phase, 'succeeded'); assert.match(toasts.at(-1).text, /updated/i); const toasts2 = [];
    const state2 = { updateJob: { inProgress: true, phase: 'restarting' }, updateDisconnectCount: 0 };
    startUpdateStatusPolling(state2, {
      pollIntervalMs: 50, maxDisconnectTicks: 2, flashToast: (_zh, en, tone = 'ok') => toasts2.push({ text: en, tone }), renderActiveHost: () => {}, callRpc: async () => ({ ok: false, error: 'bridge_down' })
    });
    for (let i = 0; i < 3; i += 1) { t.mock.timers.tick(55); await flush(); }
    assert.equal(state2.updatePollActive, false); assert.equal(state2.updateJob.phase, 'failed'); assert.equal(state2.updateJob.error, 'reconnect_timeout');
    assert.equal(toasts2.at(-1).tone, 'error'); let staleResolve = null; const state3 = { updateJob: { inProgress: true, phase: 'downloading' } };
    startUpdateStatusPolling(state3, { pollIntervalMs: 50, maxDisconnectTicks: 2, renderActiveHost: () => {}, callRpc: () => new Promise(resolve => { staleResolve = resolve; }) });
    t.mock.timers.tick(55); await flush(2); assert.ok(staleResolve, 'poll tick RPC started'); stopUpdateStatusPolling(state3);
    staleResolve({ ok: true, local: { version: '9.9.9' }, status: { inProgress: false, phase: 'succeeded' } }); await flush();
    assert.equal(state3.updateVersionInfo, undefined, 'stopped generation must ignore stale tick result'); assert.equal(state3.updatePollActive, false); let startCalls = 0;
    let startResolve = null; const state4 = { updateArmed: true }; const fakeBtn = { closest: () => ({ getAttribute: () => 'update-confirm' }) };
    const opts = {
      state: state4, renderActiveHost: () => {}, flashToast: () => {},
      callRpc: action => {
        if (action === 'studio.update.start') { startCalls += 1; return new Promise(resolve => { startResolve = resolve; }); }
        return Promise.resolve({ ok: true, local: { version: '2.6.0' }, status: { inProgress: true, phase: 'downloading' } });
      }
    };
    const p1 = handleUpdateSettingsClick(fakeBtn, opts); const p2 = handleUpdateSettingsClick(fakeBtn, opts); await p2;
    assert.equal(startCalls, 1, 'duplicate update-confirm while starting must be ignored');
    startResolve({ ok: true, started: true, status: { inProgress: true, phase: 'downloading' } }); await p1; const genAfterStart = state4.updatePollGen;
    loadStudioVersionInfoIfNeeded(state4, 'l1', () => {}, opts.callRpc); await flush();
    assert.equal(state4.updatePollGen, genAfterStart, 'version load must not restart active polling'); stopUpdateStatusPolling(state4);
  } finally { t.mock.timers.reset(); }
});

test('Wave 2 views show Custom badges for imported out-of-preset values, collapse Opus quotas for Codex, and warn on empty high-water limits', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>'); const doc = dom.window.document; const L = (_zh, en) => en;
  try {
    const gateHost = doc.createElement('div');
    gateHost.appendChild(renderL3OpusGate({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'opus', opusGateMinQuota5hPct: 27, opusGateMinQuotaWeeklyPct: 19, opusGateMaxAutoPerSession: 5 }, { L, doc }));
    assert.equal(gateHost.querySelector('[data-ms-seg-key="opusGateMinQuota5hPct"][data-ms-seg-val="27"]')?.textContent, 'Custom (27%)');
    assert.equal(gateHost.querySelector('[data-ms-seg-key="opusGateMinQuotaWeeklyPct"][data-ms-seg-val="19"]')?.textContent, 'Custom (19%)');
    assert.equal(gateHost.querySelector('[data-ms-seg-key="opusGateMaxAutoPerSession"][data-ms-seg-val="5"]')?.textContent, 'Custom (5)');
    const codexGateHost = doc.createElement('div'); codexGateHost.appendChild(renderL3OpusGate({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'codex' }, { L, doc }));
    assert.equal(codexGateHost.querySelector('[data-ms-seg-key="opusGateMinQuota5hPct"]'), null);
    assert.equal(codexGateHost.querySelector('[data-ms-seg-key="opusGateMinQuotaWeeklyPct"]'), null);
    assert.match(codexGateHost.textContent || '', /Codex uses its own rate limits/); const acCustomHost = doc.createElement('div');
    acCustomHost.appendChild(renderL3AutoCompact({
      ...DEFAULT_STUDIO_PREFS, autoCompactThresholdPct: 55, autoCompactMinWaitSec: 420, autoCompactHighWaterPct: 72, autoCompactHighWaterTokens: 275000,
      autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: true }
    }, { L, doc }));
    assert.equal(acCustomHost.querySelector('[data-ms-seg-key="autoCompactThresholdPct"][data-ms-seg-val="55"]')?.textContent, 'Custom (55%)');
    assert.equal(acCustomHost.querySelector('[data-ms-seg-key="autoCompactMinWaitSec"][data-ms-seg-val="420"]')?.textContent, 'Custom (7m)');
    assert.equal(acCustomHost.querySelector('[data-ms-seg-key="autoCompactHighWaterPct"][data-ms-seg-val="72"]')?.textContent, 'Custom (72%)');
    assert.equal(acCustomHost.querySelector('[data-ms-seg-key="autoCompactHighWaterTokens"][data-ms-seg-val="275000"]')?.textContent, 'Custom (275k)');
    assert.equal(acCustomHost.querySelector('[data-ms-ac-hw-warn="1"]'), null); const acWarnHost = doc.createElement('div');
    acWarnHost.appendChild(renderL3AutoCompact({ ...DEFAULT_STUDIO_PREFS, autoCompactHighWaterPct: 0, autoCompactHighWaterTokens: 0, autoCompactTriggers: { longTimer: false, modelRequest: false, highWater: true } }, { L, doc }));
    assert.ok(acWarnHost.querySelector('[data-ms-ac-hw-warn="1"]'), 'zero-limit highWater warning must render'); const wsHost = doc.createElement('div');
    wsHost.appendChild(renderL2Workspace({ ...DEFAULT_STUDIO_PREFS, sidebarProjectCapEnabled: true, sidebarProjectMaxPerProject: 7, sidebarProjectMaxTotal: 15 }, { modules: { claudeUxHideSidebarProjects: false } }, { state: {}, L, doc }));
    assert.equal(wsHost.querySelector('[data-ms-seg-key="sidebarProjectMaxPerProject"][data-ms-seg-val="7"]')?.textContent, 'Custom (7)');
    assert.equal(wsHost.querySelector('[data-ms-seg-key="sidebarProjectMaxTotal"][data-ms-seg-val="15"]')?.textContent, 'Custom (15)');
    assert.equal(wsHost.querySelector('[data-ms-nav="workspace-ai-suggestions"]'), null, 'workspace-ai-suggestions drill pruned from L2 Workspace');
    assert.equal(wsHost.querySelector('[data-ms-key="maintenanceDigestEnabled"]'), null, 'maintenanceDigestEnabled pruned from L2 Workspace');
  } finally { dom.window.close(); }
});

test('Working guidelines view renders EN/ZH 3-layer rule & memory tree, pending rule proposals, switches & read-only locks', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>'); const doc = dom.window.document;
  const sampleData = {
    ok: true, repoRoot: '/tmp/demo-repo', projectName: 'demo-repo', rootAgents: { layer: 1, kind: 'root_agents', label: 'AGENTS.md', path: '/tmp/demo-repo/AGENTS.md', exists: true, lineCount: 42 },
    onDemandRules: [{
      layer: 2, kind: 'on_demand_rule', relPath: '.agents/rules/reporting.md', path: '/tmp/demo-repo/.agents/rules/reporting.md', exists: true, trigger: 'model_decision',
      description: 'Outcome-first completion reporting'
    }],
    memory: {
      layer: 3, kind: 'memory', indexPath: '/tmp/demo-repo/.agents/memory/MEMORY.md', exists: true, topicCount: 1,
      recentNotes: [{ noteId: 'note-1', cid: 'conv-1', topic: 'quirks', relPath: '.agents/memory/quirks.md', path: '/tmp/demo-repo/.agents/memory/quirks.md', text: 'Trigger glob requires edit event' }]
    },
    recentNotes: [{ noteId: 'note-1', cid: 'conv-1', topic: 'quirks', relPath: '.agents/memory/quirks.md', path: '/tmp/demo-repo/.agents/memory/quirks.md', text: 'Trigger glob requires edit event' }],
    pendingProposals: [{ proposalId: 'prop-1', cid: 'conv-1', target: '.agents/rules/testing.md', why: 'Keep unit tier pure in-memory', diff: '+ - Avoid child processes in test/unit/.' }],
    gitProtection: { repoRoot: '/tmp/demo-repo', effectiveMode: 'protect-main', overrideMode: 'protect-main', remoteKill: 'guarded', localGuardrailActive: false },
    deterministicLocks: {
      present: true, locksFile: '/tmp/demo-repo/.agents/locks.json', lockedFilesCount: 2, paramLocksCount: 1, bannedPatternsCount: 3,
      items: [{ kind: 'file', label: 'config/prod.json', quote: 'Do not edit directly' }, { kind: 'param', label: 'lr=1e-4' }, { kind: 'banned', label: 'rm -rf /' }]
    }
  };
  try {
    const enHost = doc.createElement('div');
    enHost.appendChild(renderL2WorkingGuidelines({ ...DEFAULT_STUDIO_PREFS, conversationMemoryEnabled: true, fastIoRulesEnabled: true }, { state: { guidelinesData: sampleData }, L: (_zh, en) => en, doc }));
    assert.ok(enHost.querySelector('[data-ms-gl-view="1"]')); assert.equal(enHost.querySelector('[data-ms-gl-project-chip="1"]')?.textContent, 'demo-repo');
    assert.ok(enHost.querySelector('[data-ms-gl-proposal="prop-1"]'), 'pending rule proposal card renders');
    assert.match(enHost.querySelector('.agy-ms-gl-sugg-text')?.textContent || '', /Avoid child processes/);
    assert.ok(enHost.querySelector('[data-ms-action="gl-apply-proposal"]')); assert.ok(enHost.querySelector('[data-ms-action="gl-dismiss-proposal"]'));
    assert.equal(enHost.querySelector('[data-ms-key="conversationMemoryEnabled"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(enHost.querySelector('[data-ms-key="fastIoRulesEnabled"]')?.getAttribute('aria-checked'), 'true');
    assert.match(enHost.textContent || '', /Layer 1 · Root AGENTS\.md/); assert.match(enHost.textContent || '', /Layer 2 · On-demand rules/);
    assert.match(enHost.textContent || '', /Layer 3 · Project memory/); assert.ok(enHost.querySelector('[data-ms-action="gl-undo-note"][data-ms-gl-note-id="note-1"]'));
    const zhHost = doc.createElement('div');
    zhHost.appendChild(renderL2WorkingGuidelines({ ...DEFAULT_STUDIO_PREFS, conversationMemoryEnabled: false, fastIoRulesEnabled: false }, { state: { guidelinesData: sampleData }, L: zh => zh, doc }));
    assert.match(zhHost.textContent || '', /工作规范/); assert.match(zhHost.textContent || '', /对话记忆/); assert.match(zhHost.textContent || '', /通用行为准则/);
    assert.match(zhHost.textContent || '', /三层规则与备忘/); assert.equal(zhHost.querySelector('[data-ms-key="fastIoRulesEnabled"]')?.getAttribute('aria-checked'), 'false');
    assert.ok(zhHost.querySelector('[data-ms-gl-reveal="/tmp/demo-repo/AGENTS.md"]')); assert.ok(zhHost.querySelector('[data-ms-gl-git-block="1"]'));
    assert.equal(zhHost.querySelector('[data-ms-wf-proj-mode="protect-main"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(zhHost.querySelector('[data-ms-wf-proj-remote-kill="guarded"]')?.getAttribute('aria-checked'), 'true');
    assert.ok(zhHost.querySelector('[data-ms-nav="workspace-git-workflow"]')); const locksBox = zhHost.querySelector('[data-ms-gl-locks="present"]');
    assert.ok(locksBox, 'Deterministic locks renders read-only box when present');
    assert.equal(locksBox.querySelectorAll('input, textarea, select').length, 0, 'Deterministic locks must stay strictly read-only');
    assert.match(locksBox.textContent || '', /只读展示/); assert.ok(locksBox.querySelector('[data-ms-gl-reveal="/tmp/demo-repo/.agents/locks.json"]'));
    const quietHost = doc.createElement('div');
    quietHost.appendChild(renderL2WorkingGuidelines(DEFAULT_STUDIO_PREFS, { state: { guidelinesData: { ...sampleData, pendingProposals: [], deterministicLocks: { present: false } } }, L: (_zh, en) => en, doc }));
    assert.equal(quietHost.querySelector('[data-ms-gl-proposal]'), null); assert.equal(quietHost.querySelector('[data-ms-gl-locks="present"]'), null);
    assert.match(quietHost.textContent || '', /No \.agents\/locks\.json configured/);
  } finally { dom.window.close(); }
});

test('Working guidelines runtime: openDrawer(working-guidelines), apply/dismiss proposal, undo memory note, primary switches & file reveal', async t => {
  const rpcCalls = [];
  let pendingProposals = [
    { proposalId: 'prop-p1', cid: 'conv-settings-1', repoRoot: '/tmp/demo-repo', target: '.agents/rules/testing.md', why: 'Run targeted tests before full suite', diff: '+ - Run targeted tests first.' },
    { proposalId: 'prop-p2', cid: 'conv-settings-1', repoRoot: '/tmp/demo-repo', target: 'AGENTS.md', why: 'Prefer concise plain-language summaries', diff: '+ - Keep summaries concise.' }
  ];
  let recentNotes = [{ noteId: 'note-1', cid: 'conv-settings-1', topic: 'build', relPath: '.agents/memory/build.md', path: '/tmp/demo-repo/.agents/memory/build.md', text: 'Rebuild hooks after core/shared changes.' }];
  const env = withDom(t, panelHtml, {
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'studio.guidelines.get') {
        return {
          ok: true, repoRoot: '/tmp/demo-repo', projectName: 'demo-repo', rootAgents: { layer: 1, kind: 'root_agents', label: 'AGENTS.md', path: '/tmp/demo-repo/AGENTS.md', exists: true, lineCount: 18 },
          onDemandRules: [], memory: { layer: 3, kind: 'memory', indexPath: '/tmp/demo-repo/.agents/memory/MEMORY.md', exists: true, topicCount: recentNotes.length, recentNotes: [...recentNotes] },
          recentNotes: [...recentNotes], pendingProposals: [...pendingProposals], gitProtection: { repoRoot: '/tmp/demo-repo', effectiveMode: 'observe', overrideMode: 'observe', remoteKill: 'guarded' },
          deterministicLocks: { present: true, locksFile: '/tmp/demo-repo/.agents/locks.json', lockedFilesCount: 1, paramLocksCount: 0, bannedPatternsCount: 0, items: [{ kind: 'file', label: 'README.md' }] }
        };
      }
      if (action === 'studio.guidelines.save') {
        pendingProposals = pendingProposals.filter(p => p.proposalId !== payload?.proposalId);
        return { ok: true, proposalId: payload?.proposalId, status: 'applied' };
      }
      if (action === 'studio.guidelines.dismiss') {
        pendingProposals = pendingProposals.filter(p => p.proposalId !== payload?.proposalId);
        return { ok: true, proposalId: payload?.proposalId, status: 'dismissed' };
      }
      if (action === 'studio.guidelines.undo') { recentNotes = recentNotes.filter(n => n.noteId !== payload?.noteId); return { ok: true, kind: 'memory_note', noteId: payload?.noteId, undone: true }; }
      if (action === 'studio.fastIo.sync') { return { ok: true, installed: payload?.enabled !== false && payload?.remove !== true }; }
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    rt.openDrawer('working-guidelines'); await flush(10); const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'Working guidelines');
    assert.equal(drawer.querySelector('.agy-ms-crumb')?.textContent, 'AGY Studio Settings'); assert.ok(drawer.querySelector('[data-ms-gl-proposal="prop-p1"]'));
    drawer.querySelector('[data-ms-action="gl-apply-proposal"][data-ms-gl-proposal-id="prop-p1"]').click(); await flush(10);
    assert.ok(rpcCalls.some(c => c.action === 'studio.guidelines.save' && c.payload?.proposalId === 'prop-p1'));
    assert.equal(drawer.querySelector('[data-ms-gl-proposal="prop-p1"]'), null);
    drawer.querySelector('[data-ms-action="gl-dismiss-proposal"][data-ms-gl-proposal-id="prop-p2"]').click(); await flush(10);
    assert.ok(rpcCalls.some(c => c.action === 'studio.guidelines.dismiss' && c.payload?.proposalId === 'prop-p2'));
    assert.equal(drawer.querySelector('[data-ms-gl-proposal="prop-p2"]'), null);
    drawer.querySelector('[data-ms-action="gl-undo-note"][data-ms-gl-note-id="note-1"]').click(); await flush(10);
    assert.ok(rpcCalls.some(c => c.action === 'studio.guidelines.undo' && c.payload?.noteId === 'note-1'));
    assert.equal(drawer.querySelector('[data-ms-gl-note-id="note-1"]'), null);
    drawer.querySelector('[data-ms-kind="studio"][data-ms-key="conversationMemoryEnabled"]').click(); await flush();
    assert.equal(studioPrefs.get().conversationMemoryEnabled, false); drawer.querySelector('[data-ms-kind="studio"][data-ms-key="conversationMemoryEnabled"]').click();
    await flush(); assert.equal(studioPrefs.get().conversationMemoryEnabled, true); assert.ok(rpcCalls.some(c => c.action === 'anchors.plugin.sync'));
    drawer.querySelector('[data-ms-gl-reveal="/tmp/demo-repo/.agents/locks.json"]').click(); await flush();
    assert.ok(rpcCalls.some(c => c.action === 'host.file.reveal' && c.payload?.targetPath === '/tmp/demo-repo/.agents/locks.json')); rt.pushView('models'); await flush();
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'Models & Agents'); rt.openDrawer('working-guidelines'); await flush(10);
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'Working guidelines');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Working guidelines repoRoot override targets /proj/B over active /proj/A, clears on closeDrawer, and wires from detail-view', async t => {
  const rpcCalls = [];
  const proposalsByRepo = {
    '/proj/A': [{ proposalId: 'prop-a', cid: 'conv-settings-1', repoRoot: '/proj/A', target: 'AGENTS.md', why: 'Use npm test in proj A', diff: '+ - Run npm test.' }],
    '/proj/B': [{ proposalId: 'prop-b', cid: 'conv-settings-1', repoRoot: '/proj/B', target: '.agents/rules/python.md', why: 'Use pytest in proj B', diff: '+ - Run pytest.' }]
  };
  const env = withDom(t, `<!doctype html><html data-ag-ux-lang="en"><body> <div id="ag-claude-ux-settings-panel"></div> <section id="detail-host"></section> </body></html>`, {
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'studio.guidelines.get') {
        const repoRoot = payload?.repoRoot || ''; const projectName = repoRoot ? repoRoot.split('/').pop() : '';
        return {
          ok: true, repoRoot, projectName, rootAgents: { layer: 1, kind: 'root_agents', label: 'AGENTS.md', path: `${repoRoot}/AGENTS.md`, exists: false, lineCount: 0 }, onDemandRules: [],
          memory: { layer: 3, kind: 'memory', indexPath: `${repoRoot}/.agents/memory/MEMORY.md`, exists: false, topicCount: 0, recentNotes: [] }, recentNotes: [],
          pendingProposals: [...(proposalsByRepo[repoRoot] || [])], gitProtection: repoRoot ? { repoRoot, effectiveMode: 'observe', overrideMode: 'observe', remoteKill: 'guarded' } : null,
          deterministicLocks: { present: false }
        };
      }
      if (action === 'studio.guidelines.save') { proposalsByRepo[payload.repoRoot] = []; return { ok: true, proposalId: payload.proposalId, status: 'applied' }; }
      return { ok: true };
    }
  });
  const { doc, window } = env; window.__agyStudio = { resolveActiveConversationContext: () => ({ repoRoot: '/proj/A' }) }; const { studioPrefs, rt } = settingsRuntime();
  const detailOpenCalls = [];
  const pState = {
    activeProjectId: 'proj-b', projectsContextMap: { '/proj/B': { instructions: '', files: [], extraFolders: [], scheduledTasks: [] } }, pdActiveWorktreeByProj: {}, projectsWorkspaceStatusMap: {},
    projectsWorkspaceBusyDirs: new Set(), projectSelectedFolderPath: '', projectChatSearchQuery: '', projectComposerDrafts: new Map(), projectComposerMedia: new Map(), projectSuggestionsMap: {},
    projectSuggestionsBusyDirs: new Set(), projectFolderDropdownOpen: false, projectFolderSearch: '', pdMentionState: { open: false, projectId: '', items: [], activeIndex: 0 }, pdDirtyExpanded: false,
    pdExpandedCommitHash: '', pdBreadcrumbMenuOpen: false
  };
  const detailView = createProjectDetailView({
    FEAT: { i18n: false }, L: (_zh, en) => en, later: (fn, ms) => setTimeout(fn, ms), escapeHtml: s => String(s ?? ''), pState,
    ICONS: { SVG_CLAUDE_PROJECTS_ICON: '<svg/>', SVG_PROJ_CHEVRON: '<svg/>', SVG_PROJ_SEND_ARROW: '<svg/>', SVG_PROJ_PLUS: '+', SVG_PROJ_EDIT: 'e' },
    modelApi: { buildReduxModelSelectorApi: () => ({}), discoverModelSelectorApi: () => null, formatProjectComposerModelParts: () => ({ name: 'Gemini', effort: 'High' }) },
    hasDroppedContextPayload: () => false, extractDroppedContextMentions: () => [], attachConversationDragTransfer: () => {}, attachFileDragTransfer: () => {}
  }, {
    formatShortHomePath: p => p, formatProjectTimeAgo: () => '1m', closeProjectActionMenu: () => {}, openProjectActionMenu: () => {}, pickAndAddFolderToProject: () => {}, removeExtraFolderFromProject: () => {},
    pickAndAddFilesToProject: () => {}, addDroppedFilesToProject: () => {}, removeFileFromProject: () => {}, getProjectMentionMap: () => new Map(), closePdMentionMenu: () => {},
    renderPdMentionPopover: () => {}, syncPdMentionPills: () => {}, getProjectMediaList: () => [], extractComposerImageFiles: () => [], stagePdComposerImageFiles: () => {}, syncPdMediaStrip: () => {},
    movePdMentionSelection: () => {}, applyPdMentionSelection: () => {}, appendDroppedMentionsToPdComposer: () => {}, openUrlAtTextareaCaret: () => false, updatePdMentionMenuForInput: () => {},
    openProjectInstructionsModal: () => {}, runProjectScheduledTask: () => {}, deleteProjectScheduledTaskFromUi: async () => ({ ok: true }), openProjectScheduledModal: () => {},
    fetchProjectWorkspaceStatus: () => {}, bindProjectWorkspaceEvents: () => {},
    formatInstructionsPreview: text => { const el = doc.createElement('div'); el.textContent = text; return { node: el, lineCount: 1 }; },
    buildTopbar: () => {
      const bar = doc.createElement('div'); const btn = doc.createElement('button'); btn.type = 'button'; btn.setAttribute('data-ag-pd-open-guidelines', 'true');
      btn.textContent = 'Working guidelines'; bar.appendChild(btn);
      return bar;
    },
    buildProjectHero: () => doc.createElement('div'), buildWorkspacePulseSection: () => null, buildQuickActionsStrip: () => null, buildRecentsHeader: () => doc.createElement('div'),
    buildDetailChats: () => null, buildDetailFiles: () => null, buildDetailScheduled: () => null, buildFolderMenu: () => null, suggestionsUi: { applySuggestion: () => {}, loadProjectSuggestions: () => {} },
    renderProjectsView: () => {}, enterProjectWorkspace: () => {}, startNewChatInProject: () => {}, togglePdModelMenu: () => {}, openConversationFromProject: () => {}, showProjectsFloatingNotice: () => {},
    closeProjectsView: () => {}
  });
  try {
    window.__agyStudio.settings = { openDrawer(view, opts) { detailOpenCalls.push({ view, opts }); return rt.openDrawer(view, opts); } };
    const hostEl = doc.getElementById('detail-host'); const projB = { id: 'proj-b', name: 'B', dirPath: '/proj/B', chats: [] };
    detailView.renderProjectDetailView(hostEl, projB, [projB]); hostEl.querySelector('[data-ag-pd-open-guidelines]').click(); await flush(10);
    assert.deepEqual(detailOpenCalls, [{ view: 'working-guidelines', opts: { repoRoot: '/proj/B' } }]); const drawer = doc.getElementById('agy-maga-settings-drawer');
    const firstGet = rpcCalls.find(c => c.action === 'studio.guidelines.get'); assert.equal(firstGet?.payload?.repoRoot, '/proj/B');
    assert.equal(drawer.querySelector('[data-ms-gl-project-chip="1"]')?.textContent, 'B'); drawer.querySelector('[data-ms-action="gl-apply-proposal"]').click();
    await flush(10); const saveCall = rpcCalls.find(c => c.action === 'studio.guidelines.save'); assert.equal(saveCall?.payload?.repoRoot, '/proj/B');
    assert.equal(saveCall?.payload?.proposalId, 'prop-b'); rpcCalls.length = 0; rt.closeDrawer(); rt.openDrawer('working-guidelines'); await flush(10);
    const reopenGet = rpcCalls.find(c => c.action === 'studio.guidelines.get'); assert.equal(reopenGet?.payload?.repoRoot, '/proj/A');
    assert.equal(drawer.querySelector('[data-ms-gl-project-chip="1"]')?.textContent, 'A');
  } finally { detailView.dispose(); rt.dispose(); studioPrefs.dispose(); }
});

test('Native settings host removal and recreation disposes stale root and wipes transient API credentials', async t => {
  const mountNativeSettingsHost = doc => {
    const splitRoot = doc.createElement('div'); splitRoot.setAttribute('data-split-root', 'true'); const sidebar = doc.createElement('div');
    sidebar.setAttribute('data-testid', 'settings-sidebar'); const itemWrap = doc.createElement('div'); const anchorBtn = doc.createElement('button');
    anchorBtn.type = 'button'; anchorBtn.setAttribute('data-testid', 'settings-nav-item-Appearance'); anchorBtn.textContent = 'Appearance'; itemWrap.appendChild(anchorBtn);
    sidebar.appendChild(itemWrap); const rightOuter = doc.createElement('div'); const rightContent = doc.createElement('div'); rightOuter.appendChild(rightContent);
    splitRoot.append(sidebar, rightOuter); doc.body.appendChild(splitRoot);
  };
  const env = withDom(t, '<!doctype html><html data-ag-ux-lang="en"><body></body></html>', { rpc: async action => {
    if (action === 'project.suggestionsConfig.get') {
      return { ok: true, enabled: true, autoRefresh: true, model: 'gemini-3.8-flash', baseUrl: 'https://generativelanguage.googleapis.com', hasApiKey: false, apiKeySource: 'none' };
    }
    return { ok: true };
  } });
  const { doc } = env; const prevRafDesc = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  globalThis.requestAnimationFrame = cb => { cb(); return 0; }; const { studioPrefs, rt } = settingsRuntime();
  const settingsHost = createSettingsHostModule({ FEAT: { i18n: false }, L: (_zh, en) => en, state: { disposed: false }, syncAttrTargetSet: () => {}, setLeafText: (el, s) => { if (el) el.textContent = String(s); }, scheduleSync: () => rt.sync() });
  try {
    mountNativeSettingsHost(doc); settingsHost.reconcileSettingsPanel(); rt.sync();
    doc.querySelector('#ag-claude-ux-settings-nav [data-testid="settings-nav-item-ClaudeUX"]').click(); rt.sync(); await flush();
    const oldPanel = doc.getElementById('ag-claude-ux-settings-panel'); const oldRoot = oldPanel?.querySelector('#agy-maga-settings-root');
    assert.ok(oldRoot, 'embedded native settings root must mount'); assert.equal(typeof oldRoot.__agyMsDispose, 'function'); let disposeCalls = 0;
    const origDispose = oldRoot.__agyMsDispose; oldRoot.__agyMsDispose = () => { disposeCalls += 1; origDispose(); }; rt.pushView('workspace');
    rt.pushView('workspace-ai-suggestions'); await flush(); const oldKeyInput = oldRoot.querySelector('[data-ms-ai-input="apiKey"]');
    assert.ok(oldKeyInput, 'workspace-ai-suggestions apiKey input must exist'); oldKeyInput.value = 'AIza-unsaved-native-secret-123';
    oldKeyInput.dispatchEvent(new env.window.Event('input', { bubbles: true })); assert.equal(oldKeyInput.value, 'AIza-unsaved-native-secret-123');
    doc.body.replaceChildren(); settingsHost.reconcileSettingsPanel(); rt.sync(); await flush();
    assert.equal(disposeCalls, 1, 'old root __agyMsDispose must be called on native host removal');
    assert.equal(oldRoot.__agyMsDispose, null, 'old root __agyMsDispose must be cleared after disposal');
    assert.equal(oldKeyInput.value, '', 'old detached apiKey input value must be wiped'); mountNativeSettingsHost(doc); settingsHost.reconcileSettingsPanel();
    doc.querySelector('#ag-claude-ux-settings-nav [data-testid="settings-nav-item-ClaudeUX"]').click(); rt.sync(); await flush();
    const newPanel = doc.getElementById('ag-claude-ux-settings-panel'); const newRoot = newPanel?.querySelector('#agy-maga-settings-root');
    assert.ok(newRoot && newRoot !== oldRoot, 'recreated native host must mount a fresh settings root');
    const newKeyInput = newRoot.querySelector('[data-ms-ai-input="apiKey"]');
    assert.ok(newKeyInput && newKeyInput !== oldKeyInput, 'recreated workspace-ai-suggestions apiKey input must mount');
    assert.equal(newKeyInput.value, '', 'no plaintext API key may leak across close/reopen');
  } finally {
    if (prevRafDesc) Object.defineProperty(globalThis, 'requestAnimationFrame', prevRafDesc); else delete globalThis.requestAnimationFrame;
    settingsHost.detachSettingsPanel(); rt.dispose(); studioPrefs.dispose();
  }
});

test('Delayed remote pairing RPC after role/TTL switch is discarded and revokes superseded daemon pairing code', async t => {
  const pairingCalls = []; let resolveDelayedPair = null;
  const env = withDom(t, '<!doctype html><html><body><div id="rem-root"></div></body></html>', { rpc: async (action, payload) => {
    if (action === 'remote.pairing.create') {
      pairingCalls.push(JSON.parse(JSON.stringify(payload || {})));
      if (payload?.clear === true) return { ok: true, cleared: true };
      return new Promise(resolve => { resolveDelayedPair = resolve; });
    }
    return { ok: true };
  } });
  const { doc } = env; const root = doc.getElementById('rem-root');
  const state = {
    remoteStatus: {
      ok: true,
      config: { enabled: true, port: 18791, transport: 'loopback', allowedHosts: ['127.0.0.1', 'localhost'], allowedOrigins: [], allowLocalPairingWithoutEdge: true, androidIncludeUaTag: false, androidUaTag: '' },
      gateway: { running: true, port: 18791, healthStatus: 'ok' }, hostCount: 1, activeDeviceCount: 0, devices: []
    },
    remotePairRole: 'steer', remotePairTtl: 120, remotePairing: null
  };
  const toasts = []; const L = (_zh, en) => en; const render = () => { root.replaceChildren(renderL2Remote(state, { L, doc })); };
  const ctx = { state, renderActiveHost: () => render(), flashToast: (_zh, en, tone = 'ok') => toasts.push({ text: en, tone }) };
  try {
    render(); const pairPromise = handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx); assert.equal(state.remotePairPending, true);
    assert.equal(pairingCalls.length, 1); assert.deepEqual(pairingCalls[0], { role: 'steer', ttlSec: 120 }); assert.equal(typeof resolveDelayedPair, 'function');
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="observe"]'), root, ctx);
    assert.equal(state.remotePairRole, 'observe');
    assert.equal(state.remotePairPending, false);
    assert.equal(state.remotePairing, null);
    assert.deepEqual(pairingCalls.at(-1), { clear: true }, 'switching role while pairing is pending revokes daemon code'); const callsBeforeResolve = pairingCalls.length;
    resolveDelayedPair({ ok: true, role: 'steer', code: 'DUMMY', pairingUrl: 'http://127.0.0.1:18791/#pair=DUMMY', expiresAt: Date.now() + 120_000 }); await pairPromise;
    await flush(); assert.equal(state.remotePairing, null, 'superseded delayed pairing response must keep state.remotePairing null');
    assert.equal(root.querySelector('.agy-ms-remote-qr-box svg'), null, 'superseded delayed pairing must render no QR SVG');
    assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null);
    assert.equal(pairingCalls.length, callsBeforeResolve + 1, 'late ok pairing response must immediately send scoped { clear: true, code }');
    assert.deepEqual(pairingCalls.at(-1), { clear: true, code: 'DUMMY' }); assert.equal(toasts.length, 0, 'superseded pairing must not flash a ready toast');
    resolveDelayedPair = null; const ttlPairPromise = handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx);
    assert.deepEqual(pairingCalls.at(-1), { role: 'observe', ttlSec: 120 });
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-ttl="300"]'), root, ctx); assert.equal(state.remotePairTtl, 300);
    assert.deepEqual(pairingCalls.at(-1), { clear: true }); const callsBeforeTtlResolve = pairingCalls.length;
    resolveDelayedPair({ ok: true, role: 'observe', code: 'DUMMY-TTL', pairingUrl: 'http://127.0.0.1:18791/#pair=DUMMY-TTL', expiresAt: Date.now() + 120_000 });
    await ttlPairPromise; await flush(); assert.equal(state.remotePairing, null, 'TTL-superseded delayed pairing must stay null');
    assert.equal(root.querySelector('.agy-ms-remote-qr-box svg'), null); assert.equal(pairingCalls.length, callsBeforeTtlResolve + 1);
    assert.deepEqual(pairingCalls.at(-1), { clear: true, code: 'DUMMY-TTL' });
  } finally { stopRemotePairingTimer(state); }
});

test('Remote save-config & gateway toggle revoke active pairing, and delayed steer response preserves replacement observe QR', async t => {
  const pairingCalls = []; const savedConfigs = []; const pendingPairResolvers = []; let nextImmediatePair = null;
  let remoteCfg = { enabled: true, port: 18791, transport: 'loopback', allowedHosts: ['127.0.0.1', 'localhost'], allowedOrigins: [], allowLocalPairingWithoutEdge: true, androidIncludeUaTag: false, androidUaTag: '' };
  const env = withDom(t, '<!doctype html><html><body><div id="rem-root"></div></body></html>', {
    rpc: async (action, payload) => {
      if (action === 'remote.config.save') {
        savedConfigs.push(JSON.parse(JSON.stringify(payload || {}))); remoteCfg = { ...remoteCfg, ...(payload || {}) };
        return { ok: true, config: { ...remoteCfg }, gateway: { running: remoteCfg.enabled, port: remoteCfg.port, healthStatus: remoteCfg.enabled ? 'ok' : 'off' }, hostCount: 1, activeDeviceCount: 0, devices: [] };
      }
      if (action === 'remote.pairing.create') {
        pairingCalls.push(JSON.parse(JSON.stringify(payload || {})));
        if (payload?.clear === true) return { ok: true, cleared: true };
        if (nextImmediatePair) { const resp = nextImmediatePair; nextImmediatePair = null; return resp; }
        return new Promise(resolve => { pendingPairResolvers.push(resolve); });
      }
      return { ok: true };
    }
  });
  const { doc } = env; const root = doc.getElementById('rem-root');
  const state = {
    remoteStatus: { ok: true, config: { ...remoteCfg }, gateway: { running: true, port: 18791, healthStatus: 'ok' }, hostCount: 1, activeDeviceCount: 0, devices: [] }, remotePairRole: 'steer',
    remotePairTtl: 120, remotePairing: null
  };
  const toasts = []; const L = (_zh, en) => en; const render = () => { root.replaceChildren(renderL2Remote(state, { L, doc })); };
  const ctx = { state, renderActiveHost: () => render(), flashToast: (_zh, en, tone = 'ok') => toasts.push({ text: en, tone }) };
  try {
    render();
    nextImmediatePair = { ok: true, role: 'steer', code: 'STEER-SAVE', pairingUrl: 'http://127.0.0.1:18791/#pair=STEER-SAVE', expiresAt: Date.now() + 120_000 };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx); assert.equal(state.remotePairing?.code, 'STEER-SAVE');
    assert.ok(root.querySelector('.agy-ms-remote-qr-box svg')); const pairCallsBeforeSave = pairingCalls.length;
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="save-config"]'), root, ctx); await flush(); assert.equal(savedConfigs.length, 1);
    assert.equal(state.remotePairing, null, 'save-config must clear active pairing'); assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null);
    assert.equal(pairingCalls.length, pairCallsBeforeSave + 1, 'save-config must revoke active daemon pairing'); assert.deepEqual(pairingCalls.at(-1), { clear: true });
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="observe"]'), root, ctx); assert.equal(state.remotePairRole, 'observe');
    assert.equal(state.remotePairing, null);
    nextImmediatePair = { ok: true, role: 'observe', code: 'OBS-TOGGLE-OFF', pairingUrl: 'http://127.0.0.1:18791/#pair=OBS-TOGGLE-OFF', expiresAt: Date.now() + 120_000 };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx); assert.equal(state.remotePairing?.code, 'OBS-TOGGLE-OFF');
    const pairCallsBeforeOff = pairingCalls.length; await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-toggle="enabled"]'), root, ctx); await flush();
    assert.equal(state.remoteStatus.config.enabled, false); assert.equal(state.remotePairing, null, 'toggling gateway off must clear active pairing');
    assert.equal(pairingCalls.length, pairCallsBeforeOff + 1); assert.deepEqual(pairingCalls.at(-1), { clear: true });
    nextImmediatePair = { ok: true, role: 'observe', code: 'OBS-TOGGLE-ON', pairingUrl: 'http://127.0.0.1:18791/#pair=OBS-TOGGLE-ON', expiresAt: Date.now() + 120_000 };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx); assert.equal(state.remotePairing?.code, 'OBS-TOGGLE-ON');
    const pairCallsBeforeOn = pairingCalls.length; await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-toggle="enabled"]'), root, ctx); await flush();
    assert.equal(state.remoteStatus.config.enabled, true); assert.equal(state.remotePairing, null, 'toggling gateway on must clear active pairing');
    assert.equal(pairingCalls.length, pairCallsBeforeOn + 1); assert.deepEqual(pairingCalls.at(-1), { clear: true });
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="steer"]'), root, ctx);
    const delayedSteerPromise = handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx); assert.equal(state.remotePairPending, true);
    assert.equal(pendingPairResolvers.length, 1); const resolveSteerOld = pendingPairResolvers.shift();
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="observe"]'), root, ctx); assert.equal(state.remotePairRole, 'observe');
    assert.deepEqual(pairingCalls.at(-1), { clear: true });
    nextImmediatePair = { ok: true, role: 'observe', code: 'OBS_NEW', pairingUrl: 'http://127.0.0.1:18791/#pair=OBS_NEW', expiresAt: Date.now() + 120_000 };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx); assert.equal(state.remotePairing?.code, 'OBS_NEW');
    assert.equal(root.querySelector('.agy-ms-remote-qr-code')?.textContent, 'OBS_NEW'); assert.ok(root.querySelector('.agy-ms-remote-qr-box svg'));
    const callsBeforeSteerResolves = pairingCalls.length;
    resolveSteerOld({ ok: true, role: 'steer', code: 'STEER_OLD', pairingUrl: 'http://127.0.0.1:18791/#pair=STEER_OLD', expiresAt: Date.now() + 120_000 });
    await delayedSteerPromise; await flush(); assert.equal(state.remotePairing?.code, 'OBS_NEW', 'replacement observe QR must remain active in state');
    assert.equal(state.remotePairing?.role, 'observe'); assert.ok(root.querySelector('.agy-ms-remote-qr-box svg'), 'replacement observe QR SVG must remain rendered');
    assert.equal(root.querySelector('.agy-ms-remote-qr-code')?.textContent, 'OBS_NEW'); assert.equal(pairingCalls.length, callsBeforeSteerResolves + 1);
    assert.deepEqual(pairingCalls.at(-1), { clear: true, code: 'STEER_OLD' }, 'late stale revocation must be scoped to STEER_OLD');
  } finally { stopRemotePairingTimer(state); }
});

test('Removing native panel before openDrawer, Escape popView, and stale ai-sugg-test across panel replacement wipe secrets & stay isolated', async t => {
  let resolveOldTest = null;
  const env = withDom(t, panelHtml, {
    rpc: async action => {
      if (action === 'project.suggestionsConfig.get') {
        return { ok: true, enabled: true, autoRefresh: true, model: 'gemini-3.8-flash', baseUrl: 'https://generativelanguage.googleapis.com', hasApiKey: false, apiKeySource: 'none' };
      }
      if (action === 'project.suggestionsConfig.test') { return new Promise(resolve => { resolveOldTest = resolve; }); }
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    rt.sync(); const oldPanel = doc.getElementById('ag-claude-ux-settings-panel'); const oldRoot = oldPanel.querySelector('#agy-maga-settings-root'); assert.ok(oldRoot);
    let disposeCalls = 0; const origDispose = oldRoot.__agyMsDispose; oldRoot.__agyMsDispose = () => { disposeCalls += 1; origDispose(); }; rt.pushView('workspace');
    rt.pushView('workspace-ai-suggestions'); await flush(); const oldKeyInput = oldRoot.querySelector('[data-ms-ai-input="apiKey"]');
    oldKeyInput.value = 'AIza-removed-before-drawer'; oldKeyInput.dispatchEvent(new env.window.Event('input', { bubbles: true })); oldPanel.remove(); rt.openDrawer();
    await flush(); assert.equal(disposeCalls, 1, 'openDrawer must dispose stale mountedPageRoot even without rt.sync()'); assert.equal(oldRoot.__agyMsDispose, null);
    assert.equal(oldKeyInput.value, '', 'detached apiKey input must be wiped by openDrawer()'); const drawer = doc.getElementById('agy-maga-settings-drawer');
    rt.pushView('workspace-ai-suggestions'); await flush(); const drawerKeyInput = drawer.querySelector('[data-ms-ai-input="apiKey"]');
    assert.equal(drawerKeyInput?.value, '', 'drawer workspace-ai-suggestions apiKey input must start empty'); drawerKeyInput.value = 'AIza-escape-draft';
    drawerKeyInput.dispatchEvent(new env.window.Event('input', { bubbles: true })); escapeFrom(drawerKeyInput); await flush();
    assert.equal(rt.isDrawerOpen(), true, 'Escape on nested drawer view pops view instead of closing drawer'); rt.pushView('workspace-ai-suggestions'); await flush();
    assert.equal(drawer.querySelector('[data-ms-ai-input="apiKey"]')?.value, '', 'Escape from workspace-ai-suggestions must wipe draft'); rt.closeDrawer({ restore: false });
    await flush(); const panelA = doc.createElement('div'); panelA.id = 'ag-claude-ux-settings-panel'; doc.body.appendChild(panelA); rt.sync(); await flush();
    const keyInputA = panelA.querySelector('[data-ms-ai-input="apiKey"]'); assert.ok(keyInputA, 'page stack resumes on workspace-ai-suggestions');
    keyInputA.value = 'AIza-inflight-old'; keyInputA.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    panelA.querySelector('[data-ms-action="ai-sugg-test"]').click(); await flush(); assert.equal(typeof resolveOldTest, 'function');
    assert.equal(panelA.querySelector('[data-ms-action="ai-sugg-test"]')?.disabled, true); const activeKeyInputA = panelA.querySelector('[data-ms-ai-input="apiKey"]');
    assert.equal(activeKeyInputA?.value, 'AIza-inflight-old'); panelA.remove(); const panelB = doc.createElement('div'); panelB.id = 'ag-claude-ux-settings-panel';
    doc.body.appendChild(panelB); rt.sync(); await flush(); assert.equal(activeKeyInputA.value, '', 'old detached apiKey input must be wiped on panel replacement');
    const testBtnB = panelB.querySelector('[data-ms-action="ai-sugg-test"]'); assert.ok(testBtnB);
    assert.equal(testBtnB.disabled, false, 'replacement panel Test Connection button must be enabled');
    const keyInputB = panelB.querySelector('[data-ms-ai-input="apiKey"]'); keyInputB.value = 'new-draft';
    keyInputB.dispatchEvent(new env.window.Event('input', { bubbles: true })); resolveOldTest({ ok: true, model: 'gemini-3.8-flash', latencyMs: 42 }); await flush();
    assert.equal(activeKeyInputA.value, '', 'old detached input must stay empty after stale test resolves');
    assert.equal(panelB.querySelector('[data-ms-ai-input="apiKey"]')?.value, 'new-draft', 'replacement panel draft must stay intact');
    assert.equal(panelB.querySelector('[data-ms-action="ai-sugg-test"]')?.disabled, false);
    assert.doesNotMatch(panelB.querySelector('.agy-ms-status-line')?.textContent || '', /Connected|42ms/, 'stale test result must not leak into replacement status line');
    const toastB = panelB.querySelector('.agy-ms-toast'); assert.notEqual(toastB?.getAttribute('data-visible'), '1', 'stale test toast must not leak');
    assert.equal(toastB?.textContent || '', '');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('In-flight ai-sugg-save reconciles after Escape, blocks stale-URL Test Connection while pending, and updates reopened form on completion', async t => {
  const savePayloads = []; const testPayloads = []; let resolveSave = null;
  const env = withDom(t, panelHtml, {
    rpc: async (action, payload) => {
      if (action === 'project.suggestionsConfig.get') {
        return { ok: true, enabled: true, autoRefresh: true, model: 'gemini-3.8-flash', baseUrl: 'https://old.example.com', hasApiKey: false, apiKeySource: 'none' };
      }
      if (action === 'project.suggestionsConfig.save') { savePayloads.push(JSON.parse(JSON.stringify(payload || {}))); return new Promise(resolve => { resolveSave = resolve; }); }
      if (action === 'project.suggestionsConfig.test') { testPayloads.push(JSON.parse(JSON.stringify(payload || {}))); return { ok: true, model: payload?.model || 'gemini-3.8-flash', latencyMs: 18 }; }
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    const { panel, find } = openPanel(rt, doc, 'workspace', 'workspace-ai-suggestions'); await flush(); const baseInp = find('[data-ms-ai-input="baseUrl"]');
    const keyInp = find('[data-ms-ai-input="apiKey"]'); assert.equal(baseInp?.value, 'https://old.example.com'); baseInp.value = 'https://new.example.com';
    baseInp.dispatchEvent(new env.window.Event('input', { bubbles: true })); keyInp.value = 'AIza-new';
    keyInp.dispatchEvent(new env.window.Event('input', { bubbles: true })); find('[data-ms-action="ai-sugg-save"]').click(); await flush();
    assert.equal(savePayloads.length, 1); assert.equal(savePayloads[0].baseUrl, 'https://new.example.com'); assert.equal(savePayloads[0].apiKey, 'AIza-new');
    assert.equal(typeof resolveSave, 'function'); escapeFrom(baseInp); await flush();
    assert.equal(find('[data-ms-ai-input="baseUrl"]'), null, 'Escape must pop workspace-ai-suggestions'); rt.pushView('workspace-ai-suggestions'); await flush();
    assert.equal(find('[data-ms-ai-input="apiKey"]')?.value, '', 'reopened apiKey input must stay empty'); find('[data-ms-action="ai-sugg-test"]').click(); await flush();
    assert.equal(testPayloads.length, 0, 'project.suggestionsConfig.test must not fire while save is pending');
    resolveSave({ ok: true, enabled: true, autoRefresh: true, baseUrl: 'https://new.example.com', model: 'gemini-3.8-flash', hasApiKey: true, apiKeySource: 'config' });
    await flush();
    assert.equal(find('[data-ms-ai-input="baseUrl"]')?.value, 'https://new.example.com', 'reopened baseUrl input must update to reconciled saved URL');
    find('[data-ms-action="ai-sugg-test"]').click(); await flush(); assert.equal(testPayloads.length, 1);
    assert.equal(testPayloads[0].baseUrl, 'https://new.example.com', 'Test Connection must send updated baseUrl, not stale cached URL');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('In-flight codex-save-config reconciles into state.codexStatus after Escape so reopening models-codex shows saved model', async t => {
  const savePayloads = []; let resolveSave = null; let statusCalls = 0;
  const env = withDom(t, panelHtml, {
    rpc: async (action, payload) => {
      if (action === 'codex.status') {
        statusCalls += 1;
        return { ok: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' } };
      }
      if (action === 'codex.config.save') { savePayloads.push(JSON.parse(JSON.stringify(payload || {}))); return new Promise(resolve => { resolveSave = resolve; }); }
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    const { panel, find } = openPanel(rt, doc, 'models', 'models-codex'); await flush();
    assert.equal(find('[data-ms-codex-model="gpt-6.2-sol"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(find('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'false'); find('[data-ms-codex-model="gpt-6.2-astra"]').click(); await flush();
    assert.equal(find('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'true'); find('[data-ms-action="codex-save-config"]').click(); await flush();
    assert.equal(savePayloads.length, 1); assert.equal(savePayloads[0].model, 'gpt-6.2-astra'); assert.equal(typeof resolveSave, 'function');
    const astraBtn = find('[data-ms-codex-model="gpt-6.2-astra"]'); escapeFrom(astraBtn); await flush();
    assert.equal(find('[data-ms-codex-model="gpt-6.2-astra"]'), null, 'Escape must pop models-codex');
    resolveSave({ ok: true, status: { ok: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-astra', reasoningEffort: 'high' } } });
    await flush(); rt.pushView('models-codex'); await flush(); assert.equal(find('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(find('[data-ms-codex-model="gpt-6.2-sol"]')?.getAttribute('aria-checked'), 'false');
    assert.equal(statusCalls, 1, 'reopening models-codex should use reconciled status without refetching stale status');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Reopened workspace-ai-suggestions serializes overlapping toggles and reconciles untouched baseUrl from pending save while preserving clicked model preset', async t => {
  const savePayloads = []; const testPayloads = []; let resolveSave = null;
  const env = withDom(t, panelHtml, {
    rpc: async (action, payload) => {
      if (action === 'project.suggestionsConfig.get') {
        return { ok: true, enabled: true, autoRefresh: true, model: 'gemini-3.8-flash', baseUrl: 'https://old.example.com', hasApiKey: false, apiKeySource: 'none' };
      }
      if (action === 'project.suggestionsConfig.save') { savePayloads.push(JSON.parse(JSON.stringify(payload || {}))); return new Promise(resolve => { resolveSave = resolve; }); }
      if (action === 'project.suggestionsConfig.test') { testPayloads.push(JSON.parse(JSON.stringify(payload || {}))); return { ok: true, model: payload?.model || 'gemini-2.5-flash', latencyMs: 12 }; }
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    const { panel, find } = openPanel(rt, doc, 'workspace', 'workspace-ai-suggestions'); await flush(); const baseInp = find('[data-ms-ai-input="baseUrl"]');
    const keyInp = find('[data-ms-ai-input="apiKey"]'); assert.equal(baseInp?.value, 'https://old.example.com'); baseInp.value = 'https://new.example.com';
    baseInp.dispatchEvent(new env.window.Event('input', { bubbles: true })); keyInp.value = 'AIza-new-endpoint-key';
    keyInp.dispatchEvent(new env.window.Event('input', { bubbles: true })); find('[data-ms-action="ai-sugg-save"]').click(); await flush();
    assert.equal(savePayloads.length, 1); assert.equal(savePayloads[0].baseUrl, 'https://new.example.com'); assert.equal(savePayloads[0].apiKey, 'AIza-new-endpoint-key');
    assert.equal(typeof resolveSave, 'function'); escapeFrom(baseInp); await flush(); assert.equal(find('[data-ms-ai-input="baseUrl"]'), null);
    rt.pushView('workspace-ai-suggestions'); await flush(); assert.equal(find('[data-ms-ai-input="baseUrl"]')?.value, 'https://old.example.com');
    find('[data-ms-ai-model-preset="gemini-2.5-flash"]').click(); await flush(); assert.equal(find('[data-ms-ai-input="model"]')?.value, 'gemini-2.5-flash');
    assert.equal(find('[data-ms-ai-model-preset="gemini-2.5-flash"]')?.getAttribute('aria-checked'), 'true');
    find('[data-ms-kind="ai-sugg"][data-ms-key="autoRefresh"]').click(); await flush();
    assert.equal(savePayloads.length, 1, 'overlapping project.suggestionsConfig.save must be blocked while save is pending');
    assert.equal(find('.agy-ms-toast')?.getAttribute('data-tone'), 'warn');
    resolveSave({ ok: true, enabled: true, autoRefresh: true, baseUrl: 'https://new.example.com', model: 'gemini-3.8-flash', hasApiKey: true, apiKeySource: 'config' });
    await flush(); assert.equal(find('[data-ms-ai-input="baseUrl"]')?.value, 'https://new.example.com');
    assert.equal(find('[data-ms-ai-input="model"]')?.value, 'gemini-2.5-flash');
    assert.equal(find('[data-ms-ai-model-preset="gemini-2.5-flash"]')?.getAttribute('aria-checked'), 'true'); find('[data-ms-action="ai-sugg-test"]').click(); await flush();
    assert.equal(testPayloads.length, 1);
    assert.equal(testPayloads[0].baseUrl, 'https://new.example.com', 'Test Connection must use reconciled saved baseUrl, not stale old URL');
    assert.equal(testPayloads[0].model, 'gemini-2.5-flash', 'Test Connection must preserve chosen model preset');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Saving Codex model during delayed initial codex.status does not leave Refresh disabled or overwrite saved model', async t => {
  const savePayloads = []; let resolveInitialStatus = null; let resolveSave = null; let statusCalls = 0;
  const env = withDom(t, panelHtml, {
    rpc: async (action, payload) => {
      if (action === 'codex.status') { statusCalls += 1; return new Promise(resolve => { resolveInitialStatus = resolve; }); }
      if (action === 'codex.config.save') { savePayloads.push(JSON.parse(JSON.stringify(payload || {}))); return new Promise(resolve => { resolveSave = resolve; }); }
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    const { panel, find } = openPanel(rt, doc, 'models', 'models-codex'); await flush(); assert.equal(statusCalls, 1); assert.equal(typeof resolveInitialStatus, 'function');
    assert.equal(find('[data-ms-codex-refresh]')?.disabled, true, 'Refresh starts disabled while initial codex.status is pending');
    find('[data-ms-codex-model="gpt-6.2-astra"]').click(); await flush(); find('[data-ms-action="codex-save-config"]').click(); await flush();
    assert.equal(savePayloads.length, 1); assert.equal(savePayloads[0].model, 'gpt-6.2-astra'); assert.equal(typeof resolveSave, 'function');
    const astraBtn = find('[data-ms-codex-model="gpt-6.2-astra"]'); escapeFrom(astraBtn); await flush(); assert.equal(find('[data-ms-codex-model="gpt-6.2-astra"]'), null);
    resolveSave({ ok: true, status: { ok: true, codexAvailable: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-astra', reasoningEffort: 'high' } } });
    await flush();
    assert.equal(find('[data-ms-codex-refresh]')?.disabled, false, 'save reconciliation must clear codexLoading even before old status settles');
    resolveInitialStatus({ ok: true, codexAvailable: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' } });
    await flush(); rt.pushView('models-codex'); await flush();
    assert.equal(find('[data-ms-codex-refresh]')?.disabled, false, 'Refresh must not remain permanently disabled');
    assert.equal(find('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(find('[data-ms-codex-model="gpt-6.2-sol"]')?.getAttribute('aria-checked'), 'false');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Failed codex-save-config during delayed initial codex.status re-enables Refresh once stale status settles', async t => {
  const savePayloads = []; let resolveInitialStatus = null; let resolveSave = null; let statusCalls = 0;
  const env = withDom(t, panelHtml, {
    rpc: async (action, payload) => {
      if (action === 'codex.status') { statusCalls += 1; return new Promise(resolve => { resolveInitialStatus = resolve; }); }
      if (action === 'codex.config.save') { savePayloads.push(JSON.parse(JSON.stringify(payload || {}))); return new Promise(resolve => { resolveSave = resolve; }); }
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    const { panel, find } = openPanel(rt, doc, 'models', 'models-codex'); await flush(); assert.equal(statusCalls, 1); assert.equal(typeof resolveInitialStatus, 'function');
    assert.equal(find('[data-ms-codex-refresh]')?.disabled, true, 'Refresh starts disabled while initial codex.status is pending');
    find('[data-ms-codex-model="gpt-6.2-astra"]').click(); await flush(); find('[data-ms-action="codex-save-config"]').click(); await flush();
    assert.equal(savePayloads.length, 1); assert.equal(savePayloads[0].model, 'gpt-6.2-astra'); assert.equal(typeof resolveSave, 'function');
    resolveSave({ ok: false, error: 'rpc_call_failed' }); await flush(); assert.equal(find('.agy-ms-toast')?.getAttribute('data-tone'), 'error');
    resolveInitialStatus({ ok: true, codexAvailable: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' } });
    await flush();
    assert.equal(find('[data-ms-codex-refresh]')?.disabled, false, 'Refresh must re-enable immediately once obsolete status settles');
    assert.equal(find('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'true', 'stale initial codex.status must not overwrite dirty model selection');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Completed codex-oauth-login after Escape fences delayed pre-login codex.status and clears obsolete login message', async t => {
  let resolveFirstStatus = null; let resolveLogin = null; let statusCalls = 0;
  const env = withDom(t, panelHtml, {
    rpc: async action => {
      if (action === 'codex.status') {
        statusCalls += 1;
        if (statusCalls === 1) { return new Promise(resolve => { resolveFirstStatus = resolve; }); }
        return { ok: true, codexAvailable: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high', hasOauthCredential: true } };
      }
      if (action === 'codex.login.start') { return new Promise(resolve => { resolveLogin = resolve; }); }
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    const { panel, find } = openPanel(rt, doc, 'models', 'models-codex'); await flush(); assert.equal(statusCalls, 1); assert.equal(typeof resolveFirstStatus, 'function');
    assert.equal(find('[data-ms-codex-oauth-status]')?.getAttribute('data-ms-codex-oauth-status'), 'pending'); find('[data-ms-action="codex-oauth-login"]').click();
    await flush(); assert.equal(typeof resolveLogin, 'function'); assert.match(find('[data-ms-codex-msg]')?.textContent || '', /Starting OAuth sign-in/);
    const loginBtn = find('[data-ms-action="codex-oauth-login"]'); escapeFrom(loginBtn); await flush(); assert.equal(find('[data-ms-action="codex-oauth-login"]'), null);
    resolveLogin({ ok: true, completed: true }); await flush(); assert.equal(statusCalls, 2, 'completed OAuth login must trigger a fresh codex.status fetch');
    resolveFirstStatus({ ok: true, codexAvailable: true, installed: true, authenticated: false, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high', hasOauthCredential: false } });
    await flush(); rt.pushView('models-codex'); await flush(); assert.equal(find('[data-ms-codex-oauth-status]')?.getAttribute('data-ms-codex-oauth-status'), 'ready');
    assert.match(find('[data-ms-codex-oauth-status]')?.textContent || '', /Ready/); assert.equal(find('[data-ms-codex-refresh]')?.disabled, false);
    assert.equal(find('[data-ms-action="codex-oauth-login"]')?.disabled, false);
    assert.equal(find('[data-ms-codex-msg]'), null, 'obsolete OAuth login progress message must be cleared');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('In-place model preset edit during pending ai-sugg-save survives completion while untouched baseUrl reconciles', async t => {
  const savePayloads = []; let resolveSave = null;
  const env = withDom(t, panelHtml, {
    rpc: async (action, payload) => {
      if (action === 'project.suggestionsConfig.get') {
        return { ok: true, enabled: true, autoRefresh: true, model: 'gemini-3.8-flash', baseUrl: 'https://old.example.com', hasApiKey: false, apiKeySource: 'none' };
      }
      if (action === 'project.suggestionsConfig.save') { savePayloads.push(JSON.parse(JSON.stringify(payload || {}))); return new Promise(resolve => { resolveSave = resolve; }); }
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    const { panel, find } = openPanel(rt, doc, 'workspace', 'workspace-ai-suggestions'); await flush(); const baseInp = find('[data-ms-ai-input="baseUrl"]');
    baseInp.value = 'https://new.example.com'; baseInp.dispatchEvent(new env.window.Event('input', { bubbles: true })); find('[data-ms-action="ai-sugg-save"]').click();
    await flush(); assert.equal(savePayloads.length, 1); assert.equal(savePayloads[0].baseUrl, 'https://new.example.com'); assert.equal(typeof resolveSave, 'function');
    find('[data-ms-ai-model-preset="gemini-2.5-flash"]').click(); await flush(); assert.equal(find('[data-ms-ai-input="model"]')?.value, 'gemini-2.5-flash');
    resolveSave({ ok: true, baseUrl: 'https://new.example.com', model: 'gemini-3.8-flash', hasApiKey: true }); await flush();
    assert.equal(find('[data-ms-ai-input="model"]')?.value, 'gemini-2.5-flash', 'post-submit model preset edit must be preserved after save resolves');
    assert.equal(find('[data-ms-ai-model-preset="gemini-2.5-flash"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(find('[data-ms-ai-input="baseUrl"]')?.value, 'https://new.example.com', 'reconciled baseUrl must be preserved');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Delayed codex.status started on embedded page re-renders active drawer and re-enables Refresh when it settles', async t => {
  let resolveStatus = null; let statusCalls = 0;
  const env = withDom(t, panelHtml, { rpc: async action => { if (action === 'codex.status') { statusCalls += 1; return new Promise(resolve => { resolveStatus = resolve; }); } return { ok: true }; } });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    rt.sync(); rt.pushView('models'); rt.pushView('models-codex'); await flush(); assert.equal(statusCalls, 1); assert.equal(typeof resolveStatus, 'function');
    rt.openDrawer(); rt.pushView('models'); rt.pushView('models-codex'); await flush(); const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.equal(statusCalls, 1, 'drawer should reuse the in-flight codex.status request');
    assert.equal(drawer.querySelector('[data-ms-codex-refresh]')?.disabled, true, 'drawer Refresh must start disabled while status is pending');
    resolveStatus({ ok: true, codexAvailable: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' } });
    await flush();
    assert.equal(drawer.querySelector('[data-ms-codex-refresh]')?.disabled, false, 'drawer Refresh must re-enable automatically when page-started codex.status resolves');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Sidebar Studio entry mounts once after Extensions group, omits Overview gear, toggles drawer & restores focus', async t => {
  const emptyEnv = withDom(t, '<!doctype html><html data-ag-ux-lang="en"><body><div data-testid="overview-panel"><div><button type="button" data-testid="overview-panel-customize-trigger">C</button></div></div></body></html>');
  const { studioPrefs: emptyPrefs, rt: emptyRt } = settingsRuntime();
  try {
    emptyRt.sync();
    assert.equal(emptyEnv.doc.getElementById('agy-studio-sidebar-entry'), null, 'does not mount when sidebar nav anchor is absent');
    assert.equal(emptyEnv.doc.getElementById('agy-maga-settings-trigger'), null, 'retired overview gear never mounts');
  } finally { emptyRt.dispose(); emptyPrefs.dispose(); }

  const env = withDom(t, `<!doctype html><html data-ag-ux-lang="en"><body>
    <aside class="bg-sidebar"><div data-testid="sidebar-navigation-items" class="flex flex-col gap-1">
      <a data-testid="new-conversation-button" href="/">New</a>
      <button type="button" data-testid="automations-button" class="agy-button bg-sidebar-secondary hover:bg-sidebar-muted">Automations</button>
      <div class="group"><a data-testid="plugins-button" href="/customizations">Plugins</a></div>
      <div data-testid="plugin-global-item">Native UI Plugin</div>
    </div></aside>
    <div data-testid="overview-panel"><div><button type="button" data-testid="overview-panel-customize-trigger">C</button></div></div>
  </body></html>`);
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    rt.sync(); rt.sync();
    const entries = doc.querySelectorAll('#agy-studio-sidebar-entry');
    assert.equal(entries.length, 1, 'double reconcile must remain strictly idempotent');
    const btn = entries[0];
    const navList = doc.querySelector('[data-testid="sidebar-navigation-items"]');
    assert.equal(navList.lastElementChild, btn, 'mounts after entire Extensions group including expanded plugin items');
    assert.equal(btn.getAttribute('data-maga-own'), '1');
    assert.equal(btn.getAttribute('data-ag-i18n-ignore'), '1');
    assert.equal(btn.classList.contains('bg-sidebar-secondary'), false, 'strips transient active class copied from automations button');
    assert.equal(btn.querySelector('.agy-studio-nav-label')?.textContent, 'AGY Studio');
    assert.equal(doc.getElementById('agy-maga-settings-trigger'), null, 'overview gear stays removed');

    btn.focus(); btn.click();
    assert.equal(rt.isDrawerOpen(), true);
    assert.equal(btn.getAttribute('data-active'), 'true');
    assert.equal(btn.getAttribute('aria-expanded'), 'true');
    // Host dynamically inserts another native plugin item while button is focused -> repositioning preserves focus
    const extraPlugin = doc.createElement('div'); extraPlugin.setAttribute('data-testid', 'plugin-global-item-2');
    navList.appendChild(extraPlugin);
    rt.sync();
    assert.equal(navList.lastElementChild, btn, 're-anchors after dynamically added native plugin item');
    assert.equal(doc.activeElement, btn, 'repositioning preserves focus on the sidebar button');
    // Second document capture Escape listener (like Projects overlay) must see e.defaultPrevented = true
    let downstreamEscapePrevented = false;
    const onLaterEscape = (ev) => { if (ev.key === 'Escape') downstreamEscapePrevented = ev.defaultPrevented; };
    doc.addEventListener('keydown', onLaterEscape, true);
    const drawerClose = doc.querySelector('#agy-maga-settings-drawer [data-ms-action="close-drawer"]');
    assert.ok(drawerClose); drawerClose.focus();
    escapeFrom(drawerClose);
    doc.removeEventListener('keydown', onLaterEscape, true);
    assert.equal(downstreamEscapePrevented, true, 'Escape consumed by drawer marks defaultPrevented for underlying views');
    assert.equal(rt.isDrawerOpen(), false);
    assert.equal(btn.getAttribute('data-active'), 'false');
    assert.equal(btn.getAttribute('aria-expanded'), 'false');
    assert.equal(doc.activeElement, btn, 'Escape closes drawer and returns focus to sidebar entry');

    // Fallback when [data-testid="sidebar-navigation-items"] is absent: insert directly after wrapped plugins link
    const legacy = doc.createElement('div');
    const legacyAuto = doc.createElement('button'); legacyAuto.setAttribute('data-testid', 'automations-button'); legacyAuto.className = 'agy-button';
    const legacyWrap = doc.createElement('div'); const legacyLink = doc.createElement('a'); legacyLink.setAttribute('href', '/customizations'); legacyWrap.appendChild(legacyLink);
    const legacyList = doc.createElement('div'); legacyList.setAttribute('data-testid', 'conversation-list-sidebar');
    legacy.append(legacyAuto, legacyWrap, legacyList);
    navList.parentElement.replaceWith(legacy);
    rt.sync();
    const moved = doc.getElementById('agy-studio-sidebar-entry');
    assert.equal(moved?.previousElementSibling, legacyWrap, 'fallback anchors right after plugins wrapper and above conversation list');
    assert.equal(moved?.nextElementSibling, legacyList);
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Settings drawer docks main content card on wide viewports, falls back to overlay when narrow, and un-docks immediately on close', async t => {
  const hostCss = fs.readFileSync(path.join(process.cwd(), 'studio', 'styles', 'host-overrides.css'), 'utf8');
  const settingsCss = fs.readFileSync(path.join(process.cwd(), 'studio', 'styles', 'studio-settings.css'), 'utf8');
  const nativeSheetCss = '.agy-sheet[data-sheet-inset] [data-main-content-body] { margin: 0 8px 8px 0; }';
  const roCallbacks = [];
  let roDisconnected = 0;
  const prevRo = globalThis.ResizeObserver;
  class FakeResizeObserver {
    constructor(cb) { this.cb = cb; roCallbacks.push(cb); }
    observe() {}
    disconnect() { roDisconnected += 1; }
  }
  globalThis.ResizeObserver = FakeResizeObserver;
  t.after(() => { if (prevRo === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = prevRo; });
  const env = withDom(t, `<!doctype html><html data-ag-ux-lang="en"><head><style>${nativeSheetCss}\n${settingsCss}\n${hostCss}</style></head><body>
    <div class="agy-sheet" data-sheet-inset="true"><div data-testid="aux-pane-split"><div data-main-content-body="true"><div data-testid="overview-panel-host" data-agy-panel-handoff="aux-to-ov-closing" style="--agy-hold-ov-gutter:336px"><div class="flex-1"><main data-testid="conversation-view" data-overview-gutter-reserve="true" style="padding-right:336px"></main></div></div></div></div></div>
  </body></html>`);
  const { doc, window } = env;
  const split = doc.querySelector('[data-testid="aux-pane-split"]');
  const mainBody = doc.querySelector('[data-main-content-body]');
  const host = doc.querySelector('[data-testid="overview-panel-host"]');
  const conv = doc.querySelector('[data-testid="conversation-view"]');
  let splitWidth = 1150;
  split.getBoundingClientRect = () => ({ left: 290, top: 0, right: 290 + splitWidth, bottom: 900, width: splitWidth, height: 900 });
  mainBody.getBoundingClientRect = () => ({ left: 290, top: 40, right: 290 + splitWidth, bottom: 892, width: splitWidth, height: 852 });
  host.getBoundingClientRect = () => ({ left: 290, top: 40, right: 290 + splitWidth, bottom: 892, width: splitWidth, height: 852 });
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'full', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });
  try {
    rt.openDrawer();
    const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.equal(doc.body.getAttribute('data-agy-maga-settings-dock'), '1', 'docks beside main pane when available width >= 920px');
    assert.equal(drawer.style.getPropertyValue('--agy-drawer-dock-top'), '40px', 'aligns docked drawer top flush with main content card');
    assert.equal(drawer.style.getPropertyValue('--agy-drawer-top'), '48px', 'preserves standard overlay drawer top inset');
    assert.equal(window.getComputedStyle(mainBody).marginRight, '460px', 'dock margin-right outranks native .agy-sheet[data-sheet-inset] margin shorthand');
    assert.equal(window.getComputedStyle(conv).paddingRight, '0px', 'dock padding reset outranks Overview gutter & Aux-to-Overview handoff selectors');
    assert.equal(roCallbacks.length, 1, 'attaches ResizeObserver while drawer is open');

    // Sidebar-only width change (without window resize) triggers ResizeObserver and falls back to overlay
    splitWidth = 860;
    roCallbacks[0]();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(doc.body.getAttribute('data-agy-maga-settings-dock'), null, 'ResizeObserver drops dock when sidebar expands and workspace shrinks below 920px');

    // Collapsing sidebar (without window resize) re-engages dock
    splitWidth = 1020;
    roCallbacks[0]();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(doc.body.getAttribute('data-agy-maga-settings-dock'), '1', 'ResizeObserver re-docks when sidebar collapses and workspace widens');

    // Closing drawer with motion=full drops body dock immediately while preserving drawer[data-dock] during slide-out
    rt.closeDrawer({ restore: true });
    assert.equal(doc.body.getAttribute('data-agy-maga-settings-dock'), null, 'un-docks body push immediately when close begins');
    assert.equal(drawer.getAttribute('data-dock'), '1', 'preserves drawer docked geometry during 500ms slide-out so top/shadow never jump');
    assert.equal(doc.body.getAttribute('data-agy-maga-settings-open'), '1', 'keeps transition scope alive until slide-out finishes');
    assert.ok(roDisconnected >= 1, 'disconnects ResizeObserver on close');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Unified sidebar motion aligns Settings drawer, Overview panel, and Aux sidebars on 500ms expo-out without double-bounce', async t => {
  const tokensCss = fs.readFileSync(path.join(process.cwd(), 'studio', 'styles', '00-tokens.css'), 'utf8');
  const overviewCss = fs.readFileSync(path.join(process.cwd(), 'studio', 'styles', 'overview-usage.css'), 'utf8');
  const footerCss = fs.readFileSync(path.join(process.cwd(), 'studio', 'styles', 'footer-capsules.css'), 'utf8');
  const hostCss = fs.readFileSync(path.join(process.cwd(), 'studio', 'styles', 'host-overrides.css'), 'utf8');
  const settingsCss = fs.readFileSync(path.join(process.cwd(), 'studio', 'styles', 'studio-settings.css'), 'utf8');
  assert.match(tokensCss, /--agy-motion-panel-duration:\s*500ms;/, 'defines 500ms native-matched sidebar duration token');
  assert.doesNotMatch(footerCss, /@keyframes\s+agyAuxReveal/, 'removes mismatched 280ms aux reveal override');
  assert.doesNotMatch(hostCss, /opacity:\s*0\.45\s*!important/, 'removes mismatched 200ms aux closing dim');
  assert.doesNotMatch(hostCss, /transition-duration:\s*220ms\s*!important/, 'leaves docked conversation-view on native 500ms duration');

  const nativeOvCss = '.animate-overview-panel { transition: opacity 400ms cubic-bezier(0.16, 1, 0.3, 1), transform 400ms cubic-bezier(0.16, 1, 0.3, 1); } .animate-overview-panel[data-starting-style] { opacity: 0; transform: translateY(-8px) scale(0.95); }';
  const env = withDom(t, `<!doctype html><html data-ag-ux-lang="en"><head><style>${nativeOvCss}\n${tokensCss}\n${overviewCss}\n${settingsCss}\n${hostCss}</style></head><body>
    <button data-testid="toggle-overview-panel" aria-pressed="true"></button>
    <div class="agy-sheet" data-sheet-inset="true"><div data-testid="aux-pane-split"><div data-main-content-body="true"><div data-testid="overview-panel-host"><div class="flex-1"><main data-testid="conversation-view"></main></div><div class="animate-overview-panel" data-starting-style=""></div></div></div></div></div>
  </body></html>`, { url: 'http://127.0.0.1/c/conv-motion' });
  const { doc, window } = env;
  const ovBtn = doc.querySelector('[data-testid="toggle-overview-panel"]');
  let ovClicks = 0;
  ovBtn.addEventListener('click', () => {
    ovClicks += 1;
    ovBtn.setAttribute('aria-pressed', ovBtn.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
  });
  const ovPanel = doc.querySelector('.animate-overview-panel');
  const ovStyle = window.getComputedStyle(ovPanel);
  assert.match(ovStyle.transform, /^translate3d\(calc\(100% \+ 24px\),\s*0(?:px)?,\s*0(?:px)?\)$/, 'Overview enters horizontally from right edge instead of top-right scale drop');
  assert.equal(ovStyle.opacity, '1', 'Inset Overview stays opaque while sliding cleanly from clipped card edge');

  const split = doc.querySelector('[data-testid="aux-pane-split"]');
  const mainBody = doc.querySelector('[data-main-content-body]');
  split.getBoundingClientRect = () => ({ left: 290, top: 0, right: 1440, bottom: 900, width: 1150, height: 900 });
  mainBody.getBoundingClientRect = () => ({ left: 290, top: 40, right: 1432, bottom: 892, width: 1142, height: 852 });
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'reduced', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });
  try {
    rt.openDrawer();
    const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.equal(drawer.getAttribute('data-open'), '1', 'opens synchronously on same frame as dock push');
    assert.equal(drawer.getAttribute('data-dock'), '1', 'marks drawer docked');
    assert.equal(ovClicks, 1, 'closes Overview on drawer open');

    // Closing restores Overview at t=0 in lockstep (no double-bounce delay) and keeps root mounted during 160ms reduced slide
    rt.closeDrawer({ restore: true });
    assert.equal(ovClicks, 2, 'restores Overview synchronously at t=0 so main card and chat reserve move monotonically');
    assert.ok(drawer.querySelector('#agy-maga-settings-root'), 'keeps drawer content mounted while sliding out');
    assert.equal(drawer.getAttribute('data-dock'), '1', 'keeps drawer docked geometry during close slide');
    await new Promise(r => setTimeout(r, 210));
    assert.equal(drawer.querySelector('#agy-maga-settings-root'), null, 'unmounts drawer root after reduced 160ms close transition');
    assert.equal(drawer.getAttribute('data-dock'), null, 'clears drawer dock attr after close completes');
    assert.equal(doc.body.getAttribute('data-agy-maga-settings-open'), null, 'clears open attr after close completes');

    // Immediate close (e.g., route switch) disables transition before unmounting so no empty box slides over destination
    rt.openDrawer();
    assert.equal(drawer.getAttribute('data-instant'), null, 'clears instant flag on reopen so normal transition runs');
    rt.closeDrawer({ restore: false, immediate: true });
    assert.equal(drawer.getAttribute('data-instant'), '1', 'marks drawer instant on immediate close to prevent empty-shell slide');
    assert.equal(window.getComputedStyle(drawer).transition, 'none', 'immediate close disables drawer transition');
    assert.equal(drawer.querySelector('#agy-maga-settings-root'), null, 'unmounts drawer root synchronously on immediate close');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});
