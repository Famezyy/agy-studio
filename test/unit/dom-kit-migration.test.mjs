/**
 * Pure-DOM & DOM-Kit Migration Test Suite:
 * - Isomorphic safety & primitive behavior of studio/shared/dom-kit.mjs
 * - Zero unsafe HTML sinks across all migrated studio/modules/ & settings/ files
 * - Structural parity, XSS-inert text nodes & full drawer navigation across all 5 migrated modules
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import {
  SVG_NS,
  clear,
  createDomKit,
  domSignature,
  fragment,
  h,
  setLeafText,
  svgEl,
  text,
} from '../../studio/shared/dom-kit.mjs';
import {
  buildChevronSvg,
  buildRefreshIconSvg,
  buildUsageBody,
  createSharedUsageTooltip,
} from '../../studio/modules/usage-card-core.mjs';
import { createOverviewUsageRuntime } from '../../studio/modules/overview-usage.mjs';
import { createProjectUsageRuntime } from '../../studio/modules/project-usage.mjs';
import {
  buildSubagentMenu,
  renderMainSubagentPill,
  renderSubCtxPill,
  renderSubModelPill,
  renderSubSpeedPill,
  renderSubTaskPill,
  renderSubagentMenu,
} from '../../studio/modules/subagent/pills.mjs';
import { createStudioSettingsRuntime } from '../../studio/modules/studio-settings.mjs';
import { REVIEW_MODELS } from '../../studio/modules/settings/ui-primitives.mjs';
import { getViewMeta, renderL3OpusGate } from '../../studio/modules/settings/views.mjs';
import { DEFAULT_STUDIO_PREFS } from '../../studio/shared/prefs-schema.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function withDomGlobals(dom, fn) {
  const keys = ['window', 'document', 'location', 'localStorage', 'CustomEvent', 'Event', 'HTMLElement', 'Node'];
  const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) {
    if (dom.window[k] !== undefined) {
      Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
    }
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete globalThis[k];
      }
      dom.window.close();
    });
}

test('dom-kit.mjs: isomorphic createDomKit, CSSOM styles, ARIA booleans, event listeners, SVG NS, and XSS-safe text nodes', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const doc = dom.window.document;
  try {
    // Works via createDomKit(doc) WITHOUT setting globalThis.document
    const kit = createDomKit(doc);
    let clicks = 0;
    const xss = '<img src=x onerror=alert(1)>';

    const btn = kit.h(
      'button',
      {
        type: 'button',
        className: ['pill', 'is-on'],
        dataset: { testKey: 'alpha', skipFalse: false },
        style: { color: 'red', '--accent': '#123456' },
        'aria-checked': false,
        'aria-expanded': true,
        spellcheck: false,
        onClick: () => { clicks += 1; },
        onclick: 'alert(1)', // non-function on* string must be ignored
      },
      [null, undefined, false, true, ['nested', ' ', xss]]
    );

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

    // Select value & boolean disabled/hidden
    const sel = kit.h(
      'select',
      { value: '2', disabled: true },
      kit.h('option', { value: '1' }, 'One'),
      kit.h('option', { value: '2', selected: true }, 'Two')
    );
    assert.equal(sel.value, '2');
    assert.equal(sel.disabled, true);
    assert.equal(sel.hasAttribute('disabled'), true);

    // SVG element creation via createElementNS
    const icon = kit.svgEl(
      'svg',
      { className: 'ico', viewBox: '0 0 16 16', width: '16', height: '16' },
      kit.svgEl('circle', { cx: '8', cy: '8', r: '4' })
    );
    assert.equal(icon.namespaceURI, SVG_NS);
    assert.equal(icon.getAttribute('class'), 'ico');
    assert.equal(icon.firstChild.namespaceURI, SVG_NS);

    // text(), setLeafText(), clear(), fragment(), domSignature()
    const leaf = kit.h('span', null, 'hello');
    const txtRef = leaf.firstChild;
    assert.equal(setLeafText(leaf, 'hello'), false);
    assert.equal(setLeafText(leaf, 'world'), true);
    assert.equal(leaf.firstChild, txtRef, 'setLeafText mutates existing TextNode in place');
    assert.equal(leaf.textContent, 'world');

    const frag = kit.fragment(kit.text('a'), btn, icon);
    assert.equal(frag.nodeType, 11);
    const sig1 = domSignature(frag);
    assert.ok(sig1.includes('<BUTTON'));
    clear(btn);
    assert.equal(btn.childNodes.length, 0);
    assert.notEqual(domSignature(frag), sig1);

    // Global-document fallback helpers also work when global document is present
    const prevDoc = globalThis.document;
    globalThis.document = doc;
    try {
      const gEl = h('div', { class: 'global-box' }, text('ok'), fragment(h('b', null, 'hi')));
      const gSvg = svgEl('svg', { width: '10' });
      assert.equal(gEl.className, 'global-box');
      assert.equal(gEl.textContent, 'okhi');
      assert.equal(gSvg.namespaceURI, SVG_NS);
    } finally {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  } finally {
    dom.window.close();
  }
});

test('dom-kit.mjs source has zero node:* imports and zero unsafe HTML sinks across all migrated modules', () => {
  const domKitSrc = fs.readFileSync(path.join(REPO, 'studio/shared/dom-kit.mjs'), 'utf8');
  assert.equal(/['"]node:/.test(domKitSrc), false);

  const files = [
    'studio/shared/dom-kit.mjs',
    'studio/modules/usage-card-core.mjs',
    'studio/modules/overview-usage.mjs',
    'studio/modules/project-usage.mjs',
    'studio/modules/subagent/pills.mjs',
    'studio/modules/studio-settings.mjs',
    ...fs.readdirSync(path.join(REPO, 'studio/modules/settings'))
      .filter((f) => f.endsWith('.mjs'))
      .map((f) => `studio/modules/settings/${f}`),
  ];

  const unsafeRe = /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
  for (const rel of files) {
    const raw = fs.readFileSync(path.join(REPO, rel), 'utf8');
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.equal(unsafeRe.test(code), false, `${rel} must contain zero unsafe HTML sinks`);
  }
});

test('Pure-DOM Usage Core, Overview Usage & Project Usage cards + shared tooltip parity and XSS safety', async () => {
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div data-testid="overview-panel"><div id="ag-claude-ov-sections"><section data-ov-card="quota"></section></div></div>
      <section id="ag-claude-projects-view" data-open="true">
        <div class="ag-pd-hero"><span id="agy-pd-hero-usage" hidden></span></div>
        <aside class="ag-pd-right"><div id="agy-pd-usage-slot" data-ag-pd-proj-id="p1" data-ag-pd-chat-ids="c1"></div></aside>
        <div class="ag-pd-chat-row"><span data-ag-pd-chat-usage="c1" hidden></span></div>
      </section>
    </body></html>`,
    { url: 'http://127.0.0.1/' }
  );

  const today = (() => {
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  })();

  await withDomGlobals(dom, async () => {
    const doc = dom.window.document;
    const chev = buildChevronSvg(true, doc);
    const spin = buildRefreshIconSvg(true, doc);
    assert.equal(chev.namespaceURI, SVG_NS);
    assert.equal(chev.getAttribute('data-open'), 'true');
    assert.equal(spin.getAttribute('class'), 'ag-ov-spinning');

    const xssModel = '<script>alert(1)</script>Model (High)';
    const usagePayload = {
      ok: true,
      generatedAt: 100,
      globalTotalTokens: 10000,
      byChat: { c1: { totalTokens: 5000, requests: 2 } },
      days: [
        {
          date: today,
          requests: 2,
          uncached: 2000,
          cacheRead: 2000,
          cacheWrite: 0,
          output: 1000,
          models: [{ name: xssModel, requests: 2, uncached: 2000, cacheRead: 2000, cacheWrite: 0, output: 1000 }],
        },
      ],
    };

    const res = buildUsageBody({
      data: usagePayload,
      today,
      period: 'day',
      shift: 0,
      colorForModel: () => '#388bfd',
      doc,
    });
    assert.equal(res.bodyEl.querySelector('script'), null);
    assert.ok(res.bodyEl.querySelector('.agy-usage-model-name').textContent.includes('<script>alert(1)</script>'));

    const tooltip = createSharedUsageTooltip();
    const modelRow = res.bodyEl.querySelector('[data-agy-tip-model="0"]');
    doc.body.appendChild(res.bodyEl);
    tooltip.showFor(modelRow, res.renderCtx);
    const ttEl = doc.getElementById('agy-usage-tooltip');
    assert.ok(ttEl);
    assert.equal(ttEl.getAttribute('data-visible'), '1');
    assert.equal(ttEl.querySelector('script'), null);
    assert.ok(ttEl.querySelector('.agy-utt-title').textContent.includes('<script>alert(1)</script>'));
    tooltip.dispose();
    res.bodyEl.remove();

    dom.window.__agProjectCall = async () => usagePayload;
    const studioPrefs = { get: () => ({ overviewUsageEnabled: true, overviewUsageDefaultPeriod: 'day' }), subscribe: () => () => {} };
    const ovRt = createOverviewUsageRuntime({ motionThemes: () => ({ dotColorFor: () => '#388bfd' }), studioPrefs });
    const pdRt = createProjectUsageRuntime({ motionThemes: () => ({ dotColorFor: () => '#388bfd' }), studioPrefs });
    ovRt.sync();
    pdRt.sync();
    await new Promise((r) => setTimeout(r, 25));

    const ovCard = doc.getElementById('agy-ov-usage-card');
    const pdCard = doc.getElementById('agy-pd-usage-card');
    assert.ok(ovCard?.querySelector('.agy-usage-chart'));
    assert.ok(pdCard?.querySelector('.agy-usage-chart'));
    assert.equal(ovCard.querySelector('script'), null);
    assert.equal(pdCard.querySelector('script'), null);

    ovRt.dispose();
    pdRt.dispose();
  });
});

test('Pure-DOM Subagent Pills & Menu render SVG icons, counters & XSS-safe names', async () => {
  const dom = new JSDOM('<!doctype html><html data-ag-ux-lang="en"><body></body></html>', { url: 'http://127.0.0.1/' });
  await withDomGlobals(dom, async () => {
    const doc = dom.window.document;
    const mainPill = doc.createElement('button');
    renderMainSubagentPill(mainPill, {
      relevant: [{ id: 's1', title: '<img src=x>Worker', running: true }],
      active: [{ id: 's1', title: '<img src=x>Worker', running: true }],
      historyCount: 1,
    });
    assert.equal(mainPill.querySelector('img'), null);
    assert.equal(mainPill.querySelector('svg.agy-sub-ico')?.namespaceURI, SVG_NS);
    assert.equal(mainPill.querySelector('.agy-sub-name')?.textContent, 'Subagents');
    assert.equal(mainPill.querySelector('.agy-sub-count')?.textContent, '1');
    assert.ok(mainPill.title.includes('<img src=x>Worker'));

    const menuEl = doc.createElement('div');
    const frag = buildSubagentMenu({
      active: [{ id: 's1', title: '<b>Active</b>', running: true }],
      history: [
        { id: 's2', title: 'Done Child', running: false },
        { id: 's3', title: 'Old Child', running: false },
      ],
      showHistory: true,
      doc,
    });
    assert.equal(frag.nodeType, 11);
    renderSubagentMenu(menuEl, {
      active: [{ id: 's1', title: '<b>Active</b>', running: true }],
      history: [
        { id: 's2', title: 'Done Child', running: false },
        { id: 's3', title: 'Old Child', running: false },
      ],
      showHistory: true,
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
});

test('Pure-DOM Studio Settings Runtime navigates all L1/L2/L3 views cleanly with Shadow preview & zero innerHTML', async () => {
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="en"><body>
      <div data-testid="overview-panel"><div><button type="button" data-testid="overview-panel-customize-trigger">C</button></div></div>
    </body></html>`,
    { url: 'http://127.0.0.1/c/conv-settings' }
  );

  await withDomGlobals(dom, async () => {
    const doc = dom.window.document;
    let prefs = { ...DEFAULT_STUDIO_PREFS, motionLevel: 'off', showEffortBar: true };
    const subs = new Set();
    const studioPrefs = {
      get: () => prefs,
      patch: (p) => { prefs = { ...prefs, ...p }; subs.forEach((fn) => fn(prefs)); },
      getBaseState: () => ({ modules: { i18n: false, claudeUxProjects: true, claudeUxCodeFold: true }, cjkFontScale: '95' }),
      getModelCatalog: () => ({
        executors: [{ value: 101, label: 'Gemini 4 Hydrogen (High)' }],
        families: [
          { name: 'Gemini 4 Neon', displayName: 'Gemini 4 Neon', isMultiTier: true, items: [{ tier: 'medium' }, { tier: 'high' }] },
        ],
      }),
      discoverHostPrefStore: () => true,
      getHostPref: () => 101,
      getStepStreamMode: () => 'inline',
      subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); },
    };

    const rt = createStudioSettingsRuntime({
      studioPrefs,
      motionThemes: () => ({ dotColorFor: () => '#7c5ce6' }),
      mountEffortBar: () => ({ element: doc.createElement('div'), refresh() {}, setOpen() {} }),
      mountOrchestratorSwitch: () => ({ element: doc.createElement('div'), setState() {}, setOpen() {}, dispose() {} }),
    });

    rt.sync();
    const trigger = doc.getElementById('agy-maga-settings-trigger');
    assert.ok(trigger);
    assert.equal(trigger.querySelector('svg')?.namespaceURI, SVG_NS);

    rt.openDrawer();
    const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.ok(drawer.querySelector('.agy-ms-profile-grid'));
    assert.match(drawer.querySelector('[data-ms-nav="models"]')?.textContent || '', /Models & Agents/);

    const viewRoutes = [
      ['models', '[data-ms-nav="models-codex"]'],
      ['models-codex', '[data-ms-codex-channel="1"]'],
      ['models-tiers', '[data-ms-action="reset-tiers"]'],
      ['models-hidden', '[data-ms-action="show-all-models"]'],
      ['models-opus-gate', '[data-ms-seg-key="opusGateMode"]'],
      ['models-theme', '.agy-ms-preview-stage'],
      ['stream', '[data-ms-nav="stream-auto-compact"]'],
      ['stream-auto-compact', '[data-ms-seg-key="autoCompactMode"]'],
      ['workspace', '[data-ms-key="overviewUsageEnabled"]'],
      ['workspace-ai-suggestions', '[data-ms-ai-input="apiKey"]'],
      ['workspace-git-workflow', '[data-ms-seg-key="defaultMode"]'],
      ['remote', '[data-ms-remote-toggle="enabled"]'],
      ['appearance', '[data-ms-key="i18n"]'],
    ];

    for (const [viewName, expectedSel] of viewRoutes) {
      rt.pushView(viewName);
      assert.ok(drawer.querySelector(expectedSel), `view ${viewName} should render ${expectedSel}`);
      if (viewName === 'models') {
        assert.equal(drawer.querySelector('.agy-ms-preview-stage'), null, 'models L2 should not mount FX preview stage');
        assert.ok(drawer.querySelector('[data-ms-nav="models-opus-gate"]'));
        assert.ok(drawer.querySelector('[data-ms-nav="models-theme"]'));
      }
      if (viewName === 'models-theme') {
        assert.ok(drawer.querySelector('[data-agy-fx-preview="1"]'), 'models-theme L3 mounts live FX preview');
      }
      if (viewName === 'stream') {
        assert.ok(drawer.querySelector('.agy-ms-stream-preview'));
      }
      assert.ok(rt.popView(), `view ${viewName} should pop cleanly`);
    }

    assert.equal(REVIEW_MODELS.length, 3);
    assert.deepEqual(REVIEW_MODELS, [
      ['opus', 'Opus High'],
      ['codex', 'Codex'],
      ['split', '智能分流', 'Split (Opus + Codex)'],
    ]);
    assert.deepEqual(getViewMeta('models', (zh) => zh), { title: '模型与协同', parent: 'AGY Studio 设置' });
    assert.deepEqual(getViewMeta('models-codex', (_z, en) => en), { title: 'GPT / Codex Channel & Auth', parent: 'Models & Agents' });
    assert.deepEqual(getViewMeta('models-theme', (_z, en) => en), { title: 'Capsule & Effort Bar UI', parent: 'Models & Agents' });
    assert.deepEqual(getViewMeta('models-opus-gate', (_z, en) => en), { title: 'Review Checkpoints & Floors', parent: 'Models & Agents' });
    assert.deepEqual(getViewMeta('stream-auto-compact', (_z, en) => en), { title: 'Auto-Compact', parent: 'Conversation & Stream' });

    const gateHost = doc.createElement('div');
    gateHost.appendChild(renderL3OpusGate({ opusGateModel: 'opus', opusGateCarbonFallback: true }, { L: (_z, e) => e, doc }));
    assert.equal(gateHost.querySelector('[data-ms-key="opusGateCarbonFallback"]'), null);
    assert.equal(gateHost.querySelector('[data-ms-seg-val="carbon"]'), null);

    rt.dispose();
  });
});
