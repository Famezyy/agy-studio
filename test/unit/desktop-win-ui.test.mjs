import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import { REPO } from '../helpers/repo.mjs';
import { createFooterUnifiedRuntime } from '../../desktop/modules/footer-unified.mjs';
import { attachFileDragTransfer, buildCiderFilePayload } from '../../desktop/modules/sidebar-dnd.mjs';
import { createVerifyLandSignalRuntime } from '../../desktop/modules/verify-land-signal.mjs';
import { buildExecutionPlan, parseCliArgs } from '../../scripts/ci/test-runner.mjs';

function withDomGlobals(html, url, fn) {
  const dom = new JSDOM(html, { url });
  const keys = [
    'window',
    'document',
    'Element',
    'HTMLElement',
    'Node',
    'CustomEvent',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    CustomEvent: dom.window.CustomEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  });
  const restore = () => {
    for (const [k, d] of prev) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
    dom.window.close();
  };
  try {
    const out = fn(dom);
    if (out && typeof out.then === 'function') {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function mockRect(el, { top = 0, left = 0, width = 0, height = 0 }) {
  el.getBoundingClientRect = () => ({
    top,
    left,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON() {
      return this;
    },
  });
}

test('footer-unified: Base UI focus guards & fixed aria-owns sentinels in leftGroup never collapse full tier to icon', () => {
  withDomGlobals(
    `<!doctype html><html><body>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="agy-composer-footer">
          <div id="left-group">
            <button type="button">+</button>
            <div id="agy-capsule-picker-host" data-agy-picker-host="1"></div>
            <div id="ag-claude-ctx-ring"></div>
            <div id="ag-live-metrics-pill"><span class="ag-live-metrics-text">24 tok/s</span></div>
          </div>
          <div id="right-group"><button type="button">Send</button></div>
        </div>
      </div>
    </body></html>`,
    'http://127.0.0.1/c/11111111-2222-3333-4444-555555555555',
    (dom) => {
      const { document } = dom.window;
      const footer = document.querySelector('.agy-composer-footer');
      const leftGroup = document.getElementById('left-group');
      const rightGroup = document.getElementById('right-group');
      const addBtn = leftGroup.querySelector('button');
      const pickerHost = document.getElementById('agy-capsule-picker-host');
      const ctxRing = document.getElementById('ag-claude-ctx-ring');
      const speedPill = document.getElementById('ag-live-metrics-pill');

      const shadow = pickerHost.attachShadow({ mode: 'open' });
      shadow.innerHTML = `<div id="deck-metrics-strip"><button class="dk-pill" data-el="modelPicker" data-label="Claude">Claude</button></div>`;
      const modelBtn = shadow.querySelector('button.dk-pill[data-el="modelPicker"]');

      mockRect(footer, { top: 600, left: 0, width: 640, height: 64 });
      mockRect(rightGroup, { top: 604, left: 560, width: 72, height: 26 });
      mockRect(addBtn, { top: 604, left: 8, width: 28, height: 26 });
      mockRect(modelBtn, { top: 636, left: 8, width: 120, height: 24 });
      mockRect(ctxRing, { top: 636, left: 136, width: 90, height: 24 });
      mockRect(speedPill, { top: 636, left: 234, width: 80, height: 24 });

      const focusGuard = document.createElement('span');
      focusGuard.setAttribute('data-base-ui-focus-guard', '');
      focusGuard.setAttribute('tabindex', '0');
      mockRect(focusGuard, { top: 0, left: 0, width: 15, height: 26 });

      const portalSentinel = document.createElement('span');
      portalSentinel.setAttribute('aria-owns', 'base-ui-popup-1');
      portalSentinel.setAttribute('style', 'position: fixed; top: 0px; left: 0px;');
      mockRect(portalSentinel, { top: 0, left: 0, width: 15, height: 26 });

      leftGroup.append(focusGuard, portalSentinel);

      const rt = createFooterUnifiedRuntime();
      try {
        rt.sync();
        assert.equal(footer.getAttribute('data-agy-dock-tier'), 'full');
        assert.equal(pickerHost.getAttribute('data-agy-dock-tier'), 'full');
      } finally {
        rt.dispose();
      }
    }
  );
});

test('sidebar-dnd: Windows backslash file paths normalize to file:///E:/... URI with zero %5C', () => {
  const winPath = 'E:\\Dev\\apps\\my file.md';
  const expectedUri = 'file:///E:/Dev/apps/my%20file.md';

  const payload = buildCiderFilePayload(winPath);
  assert.equal(payload.includes('%5C'), false);
  assert.equal(payload.includes('%5c'), false);
  assert.deepEqual(JSON.parse(payload), { file: { absoluteUri: expectedUri } });

  const store = new Map();
  const dt = {
    effectAllowed: '',
    setData(type, val) {
      store.set(type, val);
    },
  };
  assert.equal(attachFileDragTransfer(dt, winPath), true);
  assert.equal(store.get('application/vnd.code.uri-list'), expectedUri);
  assert.equal(store.get('text/uri-list'), expectedUri);
  assert.deepEqual(JSON.parse(store.get('application/context-scope-item-cider')), {
    file: { absoluteUri: expectedUri },
  });
  for (const val of store.values()) {
    assert.equal(/%5c/i.test(val), false);
  }
});

test('verify-land-signal: Windows mixed-slash primary checkout is not treated as a linked worktree', async () => {
  await withDomGlobals(
    '<!doctype html><html><body></body></html>',
    'http://127.0.0.1/c/primary-cid-1',
    async () => {
      const rpcCalls = [];
      const rt = createVerifyLandSignalRuntime({
        loadWorktreeBindings: async () => ({
          'primary-cid-1': {
            worktreePath: 'E:/Dev/repo',
            repoRoot: 'E:\\Dev\\repo',
            branch: 'feat/win-primary',
          },
          'linked-cid-2': {
            worktreePath: 'E:/Dev/repo-wt/feat-win',
            repoRoot: 'E:\\Dev\\repo',
            branch: 'feat/win-linked',
          },
        }),
        callProject: async (action, payload) => {
          rpcCalls.push({ action, payload });
          return {
            ok: true,
            isLinkedWorktree: true,
            canLand: true,
            ahead: 1,
            branch: 'feat/win-linked',
            baseBranch: 'main',
            repoRoot: payload.repoRoot,
            worktreePath: payload.worktreePath,
          };
        },
      });
      try {
        const primaryRes = await rt.refreshForCid('primary-cid-1', { force: true });
        assert.equal(primaryRes, null);
        assert.equal(rpcCalls.length, 0);

        const linkedRes = await rt.refreshForCid('linked-cid-2', { force: true });
        assert.equal(linkedRes?.ok, true);
        assert.equal(linkedRes?.isLinkedWorktree, true);
        assert.equal(rpcCalls.length, 1);
      } finally {
        rt.dispose();
      }
    }
  );
});

test('test-runner: --skip-invariants parses cleanly and excludes test/invariants/ from execution plans', () => {
  assert.equal(parseCliArgs(['--tier', 'all']).skipInvariants, false);
  const allOpts = parseCliArgs(['--dry-run', '--json', '--tier', 'all', '--skip-invariants']);
  assert.equal(allOpts.skipInvariants, true);

  const planAll = buildExecutionPlan(allOpts, REPO);
  assert.ok(planAll.testFiles.length > 0);
  assert.deepEqual(planAll.invariantFiles, []);
  assert.equal(planAll.testFiles.some((f) => f.startsWith('test/invariants/')), false);

  const changedOpts = parseCliArgs([
    '--dry-run',
    '--json',
    '--changed',
    '--files',
    'desktop/modules/sidebar-dnd.mjs',
    '--skip-invariants',
  ]);
  const planChanged = buildExecutionPlan(changedOpts, REPO);
  assert.deepEqual(planChanged.invariantFiles, []);
  assert.equal(planChanged.testFiles.some((f) => f.startsWith('test/invariants/')), false);
});
