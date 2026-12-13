/**
 * Pure-DOM, DOM-Kit & Desktop CSS Token/Z-Index Layer Scale Test Suite:
 * - Isomorphic safety & primitive behavior of studio/shared/dom-kit.mjs
 * - Structural parity, XSS-inert text nodes & full drawer navigation across migrated modules
 * - Canonical 00-tokens.css layer scale, !important discipline, :where() dark base rules & stripCssComments
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { buildStudioBundle, stripCssComments, STYLE_FILES } from '../../studio/build.mjs';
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

function getDesktopCssFiles() {
  const studioCss = fs
    .readdirSync(path.join(REPO, 'studio', 'styles'))
    .filter((f) => f.endsWith('.css'))
    .sort()
    .map((f) => `studio/styles/${f}`);
  return [...studioCss, 'user/custom.css', 'core/base.css'];
}

function parseZTokens(tokensCss) {
  const map = new Map();
  const re = /(--agy-z-[a-z0-9-]+)\s*:\s*(\d+)\s*;/g;
  let m;
  while ((m = re.exec(tokensCss)) !== null) {
    map.set(m[1], Number(m[2]));
  }
  return map;
}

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

test('00-tokens.css is first in STYLE_FILES and all studio/styles/*.css files are registered', async () => {
  assert.equal(STYLE_FILES[0], '00-tokens.css', '00-tokens.css must be first in STYLE_FILES');
  const diskFiles = fs
    .readdirSync(path.join(REPO, 'studio', 'styles'))
    .filter((f) => f.endsWith('.css'))
    .sort();
  assert.deepEqual([...STYLE_FILES].sort(), diskFiles, 'STYLE_FILES must match all studio/styles/*.css');

  const { cssBlock } = await buildStudioBundle({ allowPrebuilt: false });
  const firstHeaderIdx = cssBlock.indexOf('/* --- studio/styles/');
  assert.ok(firstHeaderIdx !== -1);
  assert.ok(
    cssBlock.slice(firstHeaderIdx, firstHeaderIdx + 80).includes('/* --- studio/styles/00-tokens.css --- */'),
    'Compiled cssBlock must emit 00-tokens.css first'
  );
});

test('00-tokens.css defines canonical --agy-{category}-{name} tokens and strictly ordered frozen z-index layer scale', () => {
  const tokensCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', '00-tokens.css'), 'utf8');

  for (const prefix of ['--agy-color-', '--agy-space-', '--agy-radius-', '--agy-font-', '--agy-shadow-', '--agy-motion-', '--agy-z-']) {
    assert.ok(tokensCss.includes(prefix), `Missing token category ${prefix} in 00-tokens.css`);
  }

  const zMap = parseZTokens(tokensCss);
  const frozenExpected = {
    '--agy-z-raised': 20,
    '--agy-z-sticky': 30,
    '--agy-z-dock': 60,
    '--agy-z-dropdown': 950,
    '--agy-z-popover': 9500,
    '--agy-z-overlay': 99992,
    '--agy-z-host-dock': 2147482600,
    '--agy-z-host-popover': 2147482900,
    '--agy-z-host-backdrop': 2147482950,
    '--agy-z-host-modal': 2147483000,
    '--agy-z-host-toast': 2147483640,
    '--agy-z-host-tooltip': 2147483646,
    '--agy-z-max': 2147483647,
  };
  for (const [k, v] of Object.entries(frozenExpected)) {
    assert.equal(zMap.get(k), v, `Frozen z-index token ${k} must remain ${v}`);
  }

  const orderedChain = [
    '--agy-z-raised',
    '--agy-z-sticky',
    '--agy-z-sticky-2',
    '--agy-z-dock',
    '--agy-z-dock-2',
    '--agy-z-dropdown',
    '--agy-z-popover',
    '--agy-z-popover-2',
    '--agy-z-overlay',
    '--agy-z-overlay-2',
    '--agy-z-host-dock',
    '--agy-z-host-popover',
    '--agy-z-host-backdrop',
    '--agy-z-host-modal',
    '--agy-z-host-toast',
    '--agy-z-host-tooltip',
    '--agy-z-max',
  ];
  for (let i = 1; i < orderedChain.length; i++) {
    const prevName = orderedChain[i - 1];
    const curName = orderedChain[i];
    const prevVal = zMap.get(prevName);
    const curVal = zMap.get(curName);
    assert.ok(Number.isFinite(prevVal) && Number.isFinite(curVal), `Missing z-token ${prevName} or ${curName}`);
    assert.ok(prevVal < curVal, `Expected ${prevName} (${prevVal}) < ${curName} (${curVal})`);
  }
});

test('Zero literal z-index > 5, valid token refs, fallback safety in standalone sheets, and exact relative stacking order vs baseline', () => {
  const tokensCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', '00-tokens.css'), 'utf8');
  const zMap = parseZTokens(tokensCss);
  const files = getDesktopCssFiles();

  const resolvedByFileSelector = [];
  for (const rel of files) {
    const txt = fs.readFileSync(path.join(REPO, rel), 'utf8');
    assert.equal(txt.includes(':has('), false, `${rel} must contain zero :has()`);
    assert.equal(/@layer\b/.test(txt), false, `${rel} must not use @layer (unlayered host Tailwind beats @layer)`);

    const lines = txt.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/\bz-index\s*:\s*([^;]+);/);
      if (!m) continue;
      const expr = m[1].replace(/\s*!important\b/, '').trim();
      const varMatch = expr.match(/^var\(\s*(--agy-z-[a-z0-9-]+)\s*(?:,\s*(\d+)\s*)?\)$/);
      if (varMatch) {
        const [, tok, fb] = varMatch;
        assert.ok(zMap.has(tok), `${rel}:${i + 1} references unknown z-index token ${tok}`);
        if (rel === 'user/custom.css' || rel === 'core/base.css') {
          assert.ok(fb !== undefined, `${rel}:${i + 1} must provide numeric fallback inside var(${tok}, <N>)`);
          assert.equal(Number(fb), zMap.get(tok), `${rel}:${i + 1} fallback ${fb} must match ${tok} (${zMap.get(tok)})`);
        }
        resolvedByFileSelector.push({ rel, line: i + 1, value: zMap.get(tok), tok });
      } else if (/^-?\d+$/.test(expr)) {
        const num = Number(expr);
        assert.ok(num <= 5, `${rel}:${i + 1} has forbidden literal z-index > 5: ${num}`);
      } else {
        assert.ok(expr === 'auto' || expr === 'inherit', `${rel}:${i + 1} unexpected z-index value: ${expr}`);
      }
    }
  }

  // Verify exact relative stacking order across all 17 z-index > 5 layers matches baseline:
  // folder-menu (20) < crumb-menu (30) < projects-view (42) < model-menu (60) < mention-popover (65)
  // < settings-drawer == drag-ghost (9500) < quota-popover (9999) < autonomy-menu (99992) < wt-menu (99999)
  // < conv-project-menu (2147482600) < sbp-sort-menu (2147482900)
  // < project-modal == row/action-menu (2147483640) < subagent-menu (2147483646) < usage-tooltip == live-metrics-tooltip (2147483647)
  assert.equal(resolvedByFileSelector.length, 17, `Expected 17 tokenized z-index > 5 rules, got ${resolvedByFileSelector.length}`);
  const findVal = (relSubstr, expectedVal) => {
    const hit = resolvedByFileSelector.find((r) => r.rel.endsWith(relSubstr) && r.value === expectedVal);
    assert.ok(hit, `Missing expected resolved z-index=${expectedVal} in ${relSubstr}`);
    return hit.value;
  };
  const vFolder = findVal('projects-pickers-tasks.css', 20);
  const vCrumb = findVal('projects-detail-composer.css', 30);
  const vProjView = findVal('projects-grid-modal.css', 42);
  const vModelMenu = findVal('projects-detail-composer.css', 60);
  const vMention = findVal('projects-pickers-tasks.css', 65);
  const vDrawer = findVal('studio-settings.css', 9500);
  const vGhost = findVal('user/custom.css', 9500);
  const vQuota = findVal('composer-bar-undo.css', 9999);
  const vAutoMenu = findVal('autonomy-pill.css', 99992);
  const vWtMenu = findVal('topbar-worktree.css', 99999);
  const vConvMenu = findVal('topbar-worktree.css', 2147482600);
  const vSortMenu = findVal('sidebar-projects.css', 2147482900);
  const vProjModal = findVal('projects-grid-modal.css', 2147483640);
  const vRowMenu = findVal('sidebar-recents-settings.css', 2147483640);
  const vSubMenu = findVal('footer-capsules.css', 2147483646);
  const vUsageTip = findVal('overview-usage.css', 2147483647);
  const vMetricsTip = findVal('core/base.css', 2147483647);

  assert.ok(
    vFolder < vCrumb &&
      vCrumb < vProjView &&
      vProjView < vModelMenu &&
      vModelMenu < vMention &&
      vMention < vDrawer &&
      vDrawer === vGhost &&
      vGhost < vQuota &&
      vQuota < vAutoMenu &&
      vAutoMenu < vWtMenu &&
      vWtMenu < vConvMenu &&
      vConvMenu < vSortMenu &&
      vSortMenu < vProjModal &&
      vProjModal === vRowMenu &&
      vRowMenu < vSubMenu &&
      vSubMenu < vUsageTip &&
      vUsageTip === vMetricsTip,
    'Relative z-index stacking order must match baseline exactly'
  );
});

test('Disciplined !important reduction on isolated Studio containers without mass-removing host overrides', () => {
  const files = getDesktopCssFiles();
  let totalImportant = 0;
  for (const rel of files) {
    const txt = fs.readFileSync(path.join(REPO, rel), 'utf8');
    totalImportant += (txt.match(/!important/g) || []).length;
  }
  // Baseline prior to refactor was 7080; isolated Studio container cleanup cuts > 4000 declarations.
  assert.ok(totalImportant <= 3500, `Expected disciplined !important reduction <= 3500 (got ${totalImportant})`);
  assert.ok(totalImportant >= 2000, `Expected host/Tailwind !important guards to remain intact (got ${totalImportant})`);

  const quotaPopoverCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'quota-popover.css'), 'utf8');
  assert.equal((quotaPopoverCss.match(/!important/g) || []).length, 0, 'quota-popover.css should have zero !important');

  const wtMenuCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'topbar-worktree.css'), 'utf8');
  const convMenuStart = wtMenuCss.indexOf('#agy-conv-project-menu {');
  const convMenuEnd = wtMenuCss.indexOf('#ag-claude-ov-sections .ag-ov-hdr-actions');
  assert.ok(convMenuStart !== -1 && convMenuEnd > convMenuStart);
  assert.equal(
    wtMenuCss.slice(convMenuStart, convMenuEnd).includes('!important'),
    false,
    '#agy-conv-project-menu rules must not require !important'
  );
});

test('Dark base rules in topbar-worktree.css use zero-specificity :where() so attribute modifiers win in dark mode', () => {
  const css = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'topbar-worktree.css'), 'utf8');

  const pairs = [
    {
      darkBase: ':where(html[data-ag-theme-mode="dark"] body, body.dark) #agy-conv-project-bar .ag-cpb-git {',
      darkHover: ':where(html[data-ag-theme-mode="dark"] body, body.dark) #agy-conv-project-bar .ag-cpb-git:hover {',
      forbiddenIs: ':is(html[data-ag-theme-mode="dark"] body, body.dark) #agy-conv-project-bar .ag-cpb-git {',
      modifier: '#agy-conv-project-bar .ag-cpb-git[data-worktree="true"] {',
    },
    {
      darkBase: ':where(html[data-ag-theme-mode="dark"] body, body.dark) #agy-conv-project-bar .ag-cpb-gov {',
      forbiddenIs: ':is(html[data-ag-theme-mode="dark"] body, body.dark) #agy-conv-project-bar .ag-cpb-gov {',
      modifier: '#agy-conv-project-bar .ag-cpb-gov[data-kind="down"] {',
    },
    {
      darkBase: ':where(html[data-ag-theme-mode="dark"] body, body.dark) #ag-claude-projects-view .ag-pd-gov-pill {',
      forbiddenIs: ':is(html[data-ag-theme-mode="dark"] body, body.dark) #ag-claude-projects-view .ag-pd-gov-pill {',
      modifier: '#ag-claude-projects-view .ag-pd-gov-pill[data-kind="down"] {',
    },
  ];

  for (const { darkBase, darkHover, forbiddenIs, modifier } of pairs) {
    assert.equal(css.includes(forbiddenIs), false, `Must not use high-specificity :is() dark base: ${forbiddenIs}`);
    const baseIdx = css.indexOf(darkBase);
    const modIdx = css.indexOf(modifier);
    assert.ok(baseIdx !== -1, `Expected zero-specificity dark base rule: ${darkBase}`);
    assert.ok(modIdx > baseIdx, `Expected modifier rule (${modifier}) to appear after dark base rule`);
    if (darkHover) {
      const hoverIdx = css.indexOf(darkHover);
      assert.ok(hoverIdx > baseIdx && hoverIdx < modIdx, `Expected dark hover rule (${darkHover}) between base and modifier`);
    }
  }
});

test('stripCssComments preserves /* inside double/single-quoted strings and data URLs while stripping real comments', () => {
  const input = [
    '/* leading comment with "quotes" and \'apostrophe\' */',
    '.a { content: "/* keep double */"; background: url("data:image/svg+xml,/*keep-svg*/"); } /* inline */',
    ".b { content: '/* keep single */'; font-family: \"a\\\"/* keep escaped */\"; }",
    '/* multi',
    '   line comment */',
    '.c { color: red; }',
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
    for (const secret of ['sk-secret-pw-1', 'AIza-secret-ai-2', 'sk-secret-codex-3', 'tok-secret-proxy-4', 'secret-textarea-body-5']) {
      assert.equal(sig.includes(secret), false, `domSignature must redact ${secret}`);
    }
    assert.match(sig, /\[redacted\]/);
    assert.ok(sig.includes('visible-plain-val'), 'non-sensitive inputs still participate in domSignature');
    plain.value = 'updated-plain-val';
    assert.notEqual(domSignature(container), sig, 'changing non-sensitive input changes domSignature');
  } finally {
    dom.window.close();
  }
});
