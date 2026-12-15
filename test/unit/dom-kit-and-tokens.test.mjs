import { withDomGlobals } from '../helpers/dom.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { buildStudioBundle, stripCssComments, STYLE_FILES } from '../../studio/build.mjs';
import { SVG_NS, clear, createDomKit, domSignature, fragment, h, setLeafText, svgEl, text } from '../../studio/shared/dom-kit.mjs';
import { buildChevronSvg, buildRefreshIconSvg, buildUsageBody, createSharedUsageTooltip } from '../../desktop/modules/usage-card-core.mjs';
import { createOverviewUsageRuntime } from '../../desktop/modules/overview-usage.mjs';
import { createProjectUsageRuntime } from '../../desktop/modules/project-usage.mjs';
import { buildSubagentMenu, renderMainSubagentPill, renderSubCtxPill, renderSubModelPill, renderSubSpeedPill, renderSubTaskPill, renderSubagentMenu } from '../../desktop/modules/subagent/pills.mjs';
import { createStudioSettingsRuntime } from '../../desktop/modules/studio-settings.mjs';
import { REVIEW_MODELS } from '../../desktop/modules/settings/ui-primitives.mjs';
import { getViewMeta, renderL3OpusGate } from '../../desktop/modules/settings/views.mjs';
import { DEFAULT_STUDIO_PREFS } from '../../studio/shared/prefs-schema.mjs';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const { cssBlock } = await buildStudioBundle({ allowPrebuilt: false });

test('00-tokens.css is first in STYLE_FILES and all studio/styles/*.css files are registered', async () => {
  assert.equal(STYLE_FILES[0], '00-tokens.css', '00-tokens.css must be first in STYLE_FILES');
  const diskFiles = fs.readdirSync(path.join(REPO, 'studio', 'styles')).filter(f => f.endsWith('.css')).sort();
  assert.deepEqual([...STYLE_FILES].sort(), diskFiles, 'STYLE_FILES must match all studio/styles/*.css');
  const firstHeaderIdx = cssBlock.indexOf('/* --- studio/styles/');
  assert.ok(firstHeaderIdx !== -1);
  assert.ok(cssBlock.slice(firstHeaderIdx, firstHeaderIdx + 80).includes('/* --- studio/styles/00-tokens.css --- */'), 'Compiled cssBlock must emit 00-tokens.css first');
});

test('00-tokens.css defines canonical --agy-{category}-{name} tokens and strictly ordered frozen z-index layer scale', async () => {
  const tokensCss = cssBlock;
  for (const prefix of ['--agy-color-', '--agy-space-', '--agy-radius-', '--agy-font-', '--agy-shadow-', '--agy-motion-', '--agy-z-']) { assert.ok(tokensCss.includes(prefix), `Missing token category ${prefix} in 00-tokens.css`); }
  const zMap = new Map(Array.from(tokensCss.matchAll(/(--agy-z-[a-z0-9-]+)\s*:\s*(\d+)\s*;/g), ([, key, value]) => [key, Number(value)]));
  const layers = {
    'projects-pickers-tasks': [20, 65], 'projects-detail-composer': [30, 60], 'projects-grid-modal': [42, 2147483640],
    'studio-settings': [99992], 'codex-live-capsule': [9500], 'quota-popover': [9999], 'topbar-worktree': [99999, 2147482600],
    'sidebar-projects': [2147482900], 'sidebar-recents-settings': [2147483640], 'footer-capsules': [2147483646],
    'overview-usage': [2147483647], 'user/custom': [9500], 'core/base': [2147483647]
  };
  for (const [sheet, expected] of Object.entries(layers)) {
    const standalone = sheet.includes('/');
    const file = (standalone ? sheet : 'studio/styles/' + sheet) + '.css';
    const css = standalone ? fs.readFileSync(path.join(REPO, file), 'utf8')
      : tokensCss.split(`/* --- ${file} --- */`)[1].split('/* --- ')[0];
    const values = [];
    for (const match of css.matchAll(/z-index\s*:\s*var\(\s*(--agy-z-[\w-]+)(?:\s*,\s*(\d+))?\s*\)/g)) {
      const value = zMap.get(match[1]);
      if (standalone) assert.equal(Number(match[2]), value, file);
      values.push(value);
    }
    assert.deepEqual(values.sort((a, b) => a - b), expected, file);
  }
  const frozenExpected = {
    '--agy-z-raised': 20, '--agy-z-sticky': 30, '--agy-z-dock': 60, '--agy-z-dropdown': 950, '--agy-z-popover': 9500, '--agy-z-overlay': 99992,
    '--agy-z-host-dock': 2147482600, '--agy-z-host-popover': 2147482900, '--agy-z-host-backdrop': 2147482950, '--agy-z-host-modal': 2147483000,
    '--agy-z-host-toast': 2147483640, '--agy-z-host-tooltip': 2147483646, '--agy-z-max': 2147483647
  };
  for (const [k, v] of Object.entries(frozenExpected)) { assert.equal(zMap.get(k), v, `Frozen z-index token ${k} must remain ${v}`); }
  const orderedChain = [
    '--agy-z-raised', '--agy-z-sticky', '--agy-z-sticky-2', '--agy-z-dock', '--agy-z-dock-2', '--agy-z-dropdown', '--agy-z-popover',
    '--agy-z-popover-2', '--agy-z-overlay', '--agy-z-overlay-2', '--agy-z-host-dock', '--agy-z-host-popover', '--agy-z-host-backdrop',
    '--agy-z-host-modal', '--agy-z-host-toast', '--agy-z-host-tooltip', '--agy-z-max'
  ];
  for (let i = 1; i < orderedChain.length; i++) {
    const prevName = orderedChain[i - 1]; const curName = orderedChain[i];
    const prevVal = zMap.get(prevName); const curVal = zMap.get(curName);
    assert.ok(Number.isFinite(prevVal) && Number.isFinite(curVal), `Missing z-token ${prevName} or ${curName}`);
    assert.ok(prevVal < curVal, `Expected ${prevName} (${prevVal}) < ${curName} (${curVal})`);
  }
});

test('stripCssComments preserves /* inside double/single-quoted strings and data URLs while stripping real comments', () => {
  const input = [
    '/* leading comment with "quotes" and \'apostrophe\' */',
    '.a { content: "/* keep double */"; background: url("data:image/svg+xml,/*keep-svg*/"); } /* inline */',
    ".b { content: '/* keep single */'; font-family: \"a\\\"/* keep escaped */\"; }", '/* multi', '   line comment */', '.c { color: red; }'
  ].join('\n');
  const out = stripCssComments(input);
  assert.equal(out.includes('leading comment'), false);
  assert.equal(out.includes('inline'), false);
  assert.equal(out.includes('multi'), false);
  assert.ok(out.includes('content: "/* keep double */";'));
  assert.ok(out.includes('url("data:image/svg+xml,/*keep-svg*/")'));
  assert.ok(out.includes("content: '/* keep single */';"));
  assert.ok(out.includes('font-family: "a\\"/* keep escaped */";'));
  assert.ok(out.includes('.c { color: red; }'));
});

test('dom-kit.mjs: isomorphic createDomKit, CSSOM styles, ARIA booleans, event listeners, SVG NS, and XSS-safe text nodes', t => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const doc = dom.window.document;
  try {
    const kit = createDomKit(doc); let clicks = 0;
    const xss = '<img src=x onerror=alert(1)>';
    const btn = kit.h('button', {
      type: 'button', className: ['pill', 'is-on'], dataset: { testKey: 'alpha', skipFalse: false }, style: { color: 'red', '--accent': '#123456' },
      'aria-checked': false, 'aria-expanded': true, spellcheck: false, onClick: () => { clicks += 1; }, onclick: 'alert(1)'
    }, [null, undefined, false, true, ['nested', ' ', xss]]);
    assert.equal(btn.className, 'pill is-on');
    assert.equal(btn.dataset.testKey, 'alpha');
    assert.equal('skipFalse' in btn.dataset, false);
    assert.equal(btn.style.color, 'red');
    assert.equal(btn.style.getPropertyValue('--accent'), '#123456');
    assert.equal(btn.getAttribute('aria-checked'), 'false');
    assert.equal(btn.getAttribute('aria-expanded'), 'true');
    assert.equal(btn.getAttribute('spellcheck'), 'false');
    assert.equal(btn.hasAttribute('onclick'), false);
    assert.equal(btn.querySelector('img'), null);
    assert.equal(btn.textContent, `nested ${xss}`);
    btn.click();
    assert.equal(clicks, 1);
    const sel = kit.h('select', { value: '2', disabled: true }, kit.h('option', { value: '1' }, 'One'), kit.h('option', { value: '2', selected: true }, 'Two'));
    assert.equal(sel.value, '2'); assert.equal(sel.disabled, true);
    assert.equal(sel.hasAttribute('disabled'), true);
    const icon = kit.svgEl('svg', { className: 'ico', viewBox: '0 0 16 16', width: '16', height: '16' }, kit.svgEl('circle', { cx: '8', cy: '8', r: '4' }));
    assert.equal(icon.namespaceURI, SVG_NS);
    assert.equal(icon.getAttribute('class'), 'ico');
    assert.equal(icon.firstChild.namespaceURI, SVG_NS);
    const leaf = kit.h('span', null, 'hello'); const txtRef = leaf.firstChild;
    assert.equal(setLeafText(leaf, 'hello'), false);
    assert.equal(setLeafText(leaf, 'world'), true);
    assert.equal(leaf.firstChild, txtRef, 'setLeafText mutates existing TextNode in place');
    assert.equal(leaf.textContent, 'world');
    const frag = kit.fragment(kit.text('a'), btn, icon);
    assert.equal(frag.nodeType, 11);
    const sig1 = domSignature(frag);
    assert.ok(sig1.includes('<BUTTON'));
    clear(btn);
    assert.equal(btn.childNodes.length, 0); assert.notEqual(domSignature(frag), sig1);
    withDomGlobals(t, { window: dom.window });
    const gEl = h('div', { class: 'global-box' }, text('ok'), fragment(h('b', null, 'hi')));
    const gSvg = svgEl('svg', { width: '10' });
    assert.equal(gEl.className, 'global-box'); assert.equal(gEl.textContent, 'okhi');
    assert.equal(gSvg.namespaceURI, SVG_NS);
  } finally { dom.window.close(); }
});

test('Pure-DOM Usage Core, Overview Usage & Project Usage cards + shared tooltip parity and XSS safety', async t => {
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="en"><body>
    <div data-testid="overview-panel"><div id="ag-claude-ov-sections"><section data-ov-card="quota"></section></div></div>
    <section id="ag-claude-projects-view" data-open="true"> <div class="ag-pd-hero"><span id="agy-pd-hero-usage" hidden></span></div>
    <aside class="ag-pd-right"><div id="agy-pd-usage-slot" data-ag-pd-proj-id="p1" data-ag-pd-chat-ids="c1"></div></aside>
    <div class="ag-pd-chat-row"><span data-ag-pd-chat-usage="c1" hidden></span></div> </section> </body></html>`, { url: 'http://127.0.0.1/' });
  const today = (() => {
    const d = new Date(); const p2 = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  })();
  withDomGlobals(t, { window: dom.window }); t.after(() => dom.window.close());
  const doc = dom.window.document; const chev = buildChevronSvg(true, doc);
  const spin = buildRefreshIconSvg(true, doc);
  assert.equal(chev.namespaceURI, SVG_NS);
  assert.equal(chev.getAttribute('data-open'), 'true');
  assert.equal(spin.getAttribute('class'), 'ag-ov-spinning');
  const xssModel = '<script>alert(1)</script>Model (High)';
  const usagePayload = {
    ok: true, generatedAt: 100, globalTotalTokens: 10000, byChat: { c1: { totalTokens: 5000, requests: 2 } },
    days: [{
      date: today, requests: 2, uncached: 2000, cacheRead: 2000, cacheWrite: 0, output: 1000,
      models: [{ name: xssModel, requests: 2, uncached: 2000, cacheRead: 2000, cacheWrite: 0, output: 1000 }]
    }]
  };
  const res = buildUsageBody({ data: usagePayload, today, period: 'day', shift: 0, colorForModel: () => '#388bfd', doc });
  assert.equal(res.bodyEl.querySelector('script'), null);
  assert.ok(res.bodyEl.querySelector('.agy-usage-model-name').textContent.includes('<script>alert(1)</script>'));
  const tooltip = createSharedUsageTooltip();
  const modelRow = res.bodyEl.querySelector('[data-agy-tip-model="0"]');
  doc.body.appendChild(res.bodyEl); tooltip.showFor(modelRow, res.renderCtx);
  const ttEl = doc.getElementById('agy-usage-tooltip');
  assert.ok(ttEl); assert.equal(ttEl.getAttribute('data-visible'), '1');
  assert.equal(ttEl.querySelector('script'), null);
  assert.ok(ttEl.querySelector('.agy-utt-title').textContent.includes('<script>alert(1)</script>'));
  tooltip.dispose(); res.bodyEl.remove();
  dom.window.__agProjectCall = async () => usagePayload;
  const studioPrefs = { get: () => ({ overviewUsageEnabled: true, overviewUsageDefaultPeriod: 'day' }), subscribe: () => () => {} };
  const ovRt = createOverviewUsageRuntime({ motionThemes: () => ({ dotColorFor: () => '#388bfd' }), studioPrefs });
  const pdRt = createProjectUsageRuntime({ motionThemes: () => ({ dotColorFor: () => '#388bfd' }), studioPrefs });
  ovRt.sync(); pdRt.sync(); await new Promise(r => setTimeout(r, 25));
  const ovCard = doc.getElementById('agy-ov-usage-card');
  const pdCard = doc.getElementById('agy-pd-usage-card');
  assert.ok(ovCard?.querySelector('.agy-usage-chart'));
  assert.ok(pdCard?.querySelector('.agy-usage-chart'));
  assert.equal(ovCard.querySelector('script'), null);
  assert.equal(pdCard.querySelector('script'), null);
  ovRt.dispose(); pdRt.dispose();
});

test('Pure-DOM Subagent Pills & Menu render SVG icons, counters & XSS-safe names', async t => {
  const dom = new JSDOM('<!doctype html><html data-ag-ux-lang="en"><body></body></html>', { url: 'http://127.0.0.1/' });
  withDomGlobals(t, { window: dom.window }); t.after(() => dom.window.close());
  const doc = dom.window.document; const mainPill = doc.createElement('button');
  renderMainSubagentPill(mainPill, {
    relevant: [{ id: 's1', title: '<img src=x>Worker', running: true }], active: [{ id: 's1', title: '<img src=x>Worker', running: true }],
    historyCount: 1
  });
  assert.equal(mainPill.querySelector('img'), null);
  assert.equal(mainPill.querySelector('svg.agy-sub-ico')?.namespaceURI, SVG_NS);
  assert.equal(mainPill.querySelector('.agy-sub-name')?.textContent, 'Subagents');
  assert.equal(mainPill.querySelector('.agy-sub-count')?.textContent, '1');
  assert.ok(mainPill.title.includes('<img src=x>Worker'));
  const menuEl = doc.createElement('div');
  const frag = buildSubagentMenu({
    active: [{ id: 's1', title: '<b>Active</b>', running: true }],
    history: [{ id: 's2', title: 'Done Child', running: false }, { id: 's3', title: 'Old Child', running: false }], showHistory: true, doc
  });
  assert.equal(frag.nodeType, 11);
  renderSubagentMenu(menuEl, {
    active: [{ id: 's1', title: '<b>Active</b>', running: true }],
    history: [{ id: 's2', title: 'Done Child', running: false }, { id: 's3', title: 'Old Child', running: false }], showHistory: true
  });
  assert.equal(menuEl.querySelector('b'), null);
  assert.equal(menuEl.querySelectorAll('.agy-sub-menu-item').length, 3);
  const modelEl = doc.createElement('span');
  renderSubModelPill(modelEl, { modelName: 'Gemini 4 Neon', effort: 'high' }, { motionThemes: () => ({ dotColorFor: () => '#4285f4' }) });
  assert.equal(modelEl.style.getPropertyValue('--agy-model-accent'), '#4285f4');
  const ctxEl = doc.createElement('span');
  renderSubCtxPill(ctxEl, { contextTokens: 50000, maxContextTokens: 200000, pct: 25 });
  assert.equal(ctxEl.querySelector('svg')?.namespaceURI, SVG_NS);
  assert.equal(ctxEl.querySelector('.agy-sub-ctx-pct')?.textContent, '25%');
  const spdEl = doc.createElement('span');
  renderSubSpeedPill(spdEl, { tps: 30, ttft: 1.2, llmRunning: true });
  assert.equal(spdEl.getAttribute('data-agy-speed-tier'), 'fast');
  const taskEl = doc.createElement('span');
  renderSubTaskPill(taskEl, { activeBgCount: 1, state: 'bg-running', bgTasks: [{ detail: 'build', elapsedMs: 5000, silentMs: 1000 }] });
  assert.equal(taskEl.querySelector('.agy-sub-task-time')?.textContent, '0:05');
});

test('Pure-DOM Studio Settings Runtime navigates all L1/L2/L3 views cleanly with Shadow preview & zero innerHTML', async t => {
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="en"><body>
    <aside class="bg-sidebar"><div data-testid="sidebar-navigation-items"><button type="button" data-testid="automations-button" class="agy-button">Automations</button><div class="group"><a data-testid="plugins-button" href="/customizations">Plugins</a></div></div></aside>
    <div data-testid="overview-panel"><div><button type="button" data-testid="overview-panel-customize-trigger">C</button></div></div> </body></html>`, { url: 'http://127.0.0.1/c/conv-settings' });
  withDomGlobals(t, { window: dom.window }); t.after(() => dom.window.close());
  const doc = dom.window.document;
  let prefs = { ...DEFAULT_STUDIO_PREFS, motionLevel: 'off', showEffortBar: true };
  const subs = new Set();
  const studioPrefs = {
    get: () => prefs, patch: p => { prefs = { ...prefs, ...p }; subs.forEach(fn => fn(prefs)); },
    getBaseState: () => ({ modules: { i18n: false, claudeUxProjects: true, claudeUxCodeFold: true }, cjkFontScale: '95' }),
    getModelCatalog: () => ({
      executors: [{ value: 101, label: 'Gemini 4 Hydrogen (High)' }],
      families: [{ name: 'Gemini 4 Neon', displayName: 'Gemini 4 Neon', isMultiTier: true, items: [{ tier: 'medium' }, { tier: 'high' }] }]
    }),
    discoverHostPrefStore: () => true, getHostPref: () => 101, getStepStreamMode: () => 'inline',
    subscribe: fn => { subs.add(fn); return () => subs.delete(fn); }
  };
  const rt = createStudioSettingsRuntime({
    studioPrefs, motionThemes: () => ({ dotColorFor: () => '#7c5ce6' }),
    mountEffortBar: () => ({ element: doc.createElement('div'), refresh() {}, setOpen() {} }),
    mountOrchestratorSwitch: () => ({ element: doc.createElement('div'), setState() {}, setOpen() {}, dispose() {} })
  });
  rt.sync();
  assert.equal(doc.getElementById('agy-maga-settings-trigger'), null, 'retired overview gear trigger must not mount');
  const trigger = doc.getElementById('agy-studio-sidebar-entry');
  assert.ok(trigger);
  assert.equal(trigger.querySelector('svg')?.namespaceURI, SVG_NS);
  rt.openDrawer();
  const drawer = doc.getElementById('agy-maga-settings-drawer');
  assert.ok(drawer.querySelector('.agy-ms-profile-grid'));
  assert.match(drawer.querySelector('[data-ms-nav="models"]')?.textContent || '', /Models & Agents/);
  const viewRoutes = [
    ['models', '[data-ms-nav="models-codex"]'], ['models-codex', '[data-ms-codex-channel="1"]'], ['models-tiers', '[data-ms-action="reset-tiers"]'],
    ['models-hidden', '[data-ms-action="show-all-models"]'], ['models-opus-gate', '[data-ms-seg-key="opusGateMode"]'],
    ['models-theme', '.agy-ms-preview-stage'], ['stream', '[data-ms-nav="stream-auto-compact"]'],
    ['stream-auto-compact', '[data-ms-seg-key="autoCompactMode"]'], ['workspace', '[data-ms-key="overviewUsageEnabled"]'],
    ['workspace-ai-suggestions', '[data-ms-ai-input="apiKey"]'], ['workspace-git-workflow', '[data-ms-seg-key="defaultMode"]'],
    ['remote', '[data-ms-remote-toggle="enabled"]'], ['appearance', '[data-ms-key="i18n"]']
  ];
  for (const [viewName, expectedSel] of viewRoutes) {
    rt.pushView(viewName);
    assert.ok(drawer.querySelector(expectedSel), `view ${viewName} should render ${expectedSel}`);
    if (viewName === 'models') {
      assert.equal(drawer.querySelector('.agy-ms-preview-stage'), null, 'models L2 should not mount FX preview stage');
      assert.ok(drawer.querySelector('[data-ms-nav="models-opus-gate"]'));
      assert.ok(drawer.querySelector('[data-ms-nav="models-theme"]'));
    }
    if (viewName === 'models-theme') { assert.ok(drawer.querySelector('[data-agy-fx-preview="1"]'), 'models-theme L3 mounts live FX preview'); }
    if (viewName === 'stream') { assert.ok(drawer.querySelector('.agy-ms-stream-preview')); }
    assert.ok(rt.popView(), `view ${viewName} should pop cleanly`);
  }
  assert.equal(REVIEW_MODELS.length, 3);
  assert.deepEqual(REVIEW_MODELS, [['opus', 'Opus High'], ['codex', 'Codex'], ['split', '智能分流', 'Split (Opus + Codex)']]);
  assert.deepEqual(getViewMeta('models', zh => zh), { title: '模型与协同', parent: 'AGY Studio 设置' });
  assert.deepEqual(getViewMeta('models-codex', (_z, en) => en), { title: 'GPT / Codex Connection & Sign-in', parent: 'Models & Agents' });
  assert.deepEqual(getViewMeta('models-theme', (_z, en) => en), { title: 'Capsule & Effort Bar UI', parent: 'Models & Agents' });
  assert.deepEqual(getViewMeta('models-opus-gate', (_z, en) => en), { title: 'Review Settings', parent: 'Models & Agents' });
  assert.deepEqual(getViewMeta('stream-auto-compact', (_z, en) => en), { title: 'Context Compaction', parent: 'Conversation and steps' });
  const gateHost = doc.createElement('div');
  gateHost.appendChild(renderL3OpusGate({ opusGateModel: 'opus', opusGateCarbonFallback: true }, { L: (_z, e) => e, doc }));
  assert.equal(gateHost.querySelector('[data-ms-key="opusGateCarbonFallback"]'), null);
  assert.equal(gateHost.querySelector('[data-ms-seg-val="carbon"]'), null);
  rt.dispose();
});

test('domSignature redacts password, data-ms-sensitive, API key, proxyToken and sensitive textarea values', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const doc = dom.window.document;
  try {
    const pw = h('input', { doc, type: 'password', value: 'sk-secret-pw-1' });
    const aiKey = h('input', { doc, type: 'text', 'data-ms-ai-input': 'apiKey', value: 'AIza-secret-ai-2' });
    const codexKey = h('input', { doc, type: 'text', 'data-ms-codex-input': 'apiKey', value: 'sk-secret-codex-3' });
    const proxyTok = h('input', { doc, type: 'text', 'data-ms-remote-input': 'proxyToken', value: 'tok-secret-proxy-4' });
    const sensTa = h('textarea', { doc, 'data-ms-sensitive': '1' }, 'secret-textarea-body-5');
    sensTa.value = 'secret-textarea-body-5';
    const plain = h('input', { doc, type: 'text', value: 'visible-plain-val' });
    const container = h('div', { doc }, pw, aiKey, codexKey, proxyTok, sensTa, plain);
    const sig = domSignature(container);
    for (const secret of ['sk-secret-pw-1', 'AIza-secret-ai-2', 'sk-secret-codex-3', 'tok-secret-proxy-4', 'secret-textarea-body-5']) { assert.equal(sig.includes(secret), false, `domSignature must redact ${secret}`); }
    assert.match(sig, /\[redacted\]/);
    assert.ok(sig.includes('visible-plain-val'), 'non-sensitive inputs still participate in domSignature');
    plain.value = 'updated-plain-val';
    assert.notEqual(domSignature(container), sig, 'changing non-sensitive input changes domSignature');
  } finally { dom.window.close(); }
});

test('Composer Row-2 layout & host theme specificity guards prevent button centering and 9999px radius regressions', () => {
  const baseCss = fs.readFileSync(path.join(REPO, 'core', 'base.css'), 'utf8');
  const userCss = fs.readFileSync(path.join(REPO, 'user', 'custom.css'), 'utf8');
  assert.match(baseCss, /div\[data-ag-row-mode\]:not\(\[data-agy-has-row2="true"\]\)\s*>\s*div:last-child/);
  assert.match(cssBlock, /div\[data-ag-row-mode\]:not\(\[data-agy-has-row2="true"\]\)\s*>\s*div:last-child\s*\{[^}]*margin-left:\s*auto\s*!important/);
  assert.match(cssBlock, /body\[data-agy-theme\]\s+\.agy-composer-footer\s*>\s*div:first-child\s*>\s*button:first-of-type/);
  assert.match(cssBlock, /body\[data-agy-theme\]\s+\.agy-composer-footer\s*>\s*div:last-child\s+button\[data-testid="permissions-selector-trigger"\]/);
  assert.match(cssBlock, /#agy-codex-live-pill\s+\.cxl-stop\s*\{[^}]*border-radius:\s*4px/);
  assert.match(cssBlock, /#agy-autonomy-pill\s+\.agy-auto-main\s*\{[^}]*border-radius:\s*7px/);
  assert.match(cssBlock, /html\[data-agy-wallpaper="on"\]\s+#ag-claude-quota-popover\s*\{[^}]*--agy-popup:\s*var\(--agy-wp-floating\)/);
  assert.match(userCss, /body\[data-agy-theme\]\s+\.agy-user-bubble:not\(\.agy-user-bubble-tinted\)/);
  assert.match(userCss, /body\[data-agy-theme\]\s+\.agy-card/);
});
