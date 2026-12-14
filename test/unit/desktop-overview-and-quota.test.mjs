/**
 * Pure JSDOM unit tests for Desktop Overview panel, quota refresh, i18n, sidebar safety, and Windows overlay.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { waitFor } from '../helpers/wait.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function readDesktopCssSources() {
  const studioStylesDir = path.join(REPO, 'studio', 'styles');
  const styleFiles = fs.readdirSync(studioStylesDir)
    .filter((name) => name.endsWith('.css'))
    .sort()
    .map((name) => path.join(studioStylesDir, name));
  return [path.join(REPO, 'user', 'custom.css'), ...styleFiles]
    .map((p) => fs.readFileSync(p, 'utf8'))
    .join('\n');
}

let JSDOM = null;
try {
  JSDOM = createRequire(process.env.JSDOM_FROM || import.meta.url)('jsdom').JSDOM;
} catch {}
const skipDom = JSDOM ? false : 'jsdom not installed';

test('[Audit #6 & #15 & R2-#4] early pre-body injection mounts full UI once body attaches; hot-disable stops route metrics callbacks', { skip: skipDom }, async () => {
  const runtimeSrc = fs.readFileSync(path.join(REPO, 'core', 'runtime.js'), 'utf8');
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');

  const runRuntime = (win, bootOverrides = {}) => {
    const payload = {
      version: 'anti-claude-test',
      platform: 'darwin',
      enabled: true,
      config: { selectors: { inputBoxId: 'custom.composerBox' } },
      modules: { i18n: false, metrics: true, customCss: true, customJs: true },
      themeVars: {},
      darkThemeVars: {},
      cssText: '/* base */',
      customCss: '/* === BEGIN AGY-STUDIO-CSS === */\n:root { --ag-studio-css-ready: 1; }\n/* === END AGY-STUDIO-CSS === */',
      customJs: customJsSrc,
      dict: {},
      ...bootOverrides
    };
    const script = runtimeSrc.replace('(__AG_BOOT_PAYLOAD__);', () => `(${JSON.stringify(payload)});`);
    return win.eval(script);
  };

  const dom = new JSDOM('<!doctype html><html><head></head></html>', {
    runScripts: 'outside-only',
    url: 'http://127.0.0.1/c/11111111-2222-3333-4444-555555555555',
    pretendToBeVisual: true
  });
  const { window } = dom;
  window.__APP_CONFIG__ = { productName: 'antigravity' };
  /* Remove default body created by HTML5 parser to simulate pre-body document_start execution */
  window.document.body.remove();
  assert.equal(window.document.body, null);

  const metricsRequests = [];
  window.__agRequestMetrics = (cid) => metricsRequests.push(cid);

  try {
    /* Inject BEFORE body exists */
    runRuntime(window);
    assert.ok(window.document.getElementById('ag-custom-fonts'), 'styles mounted in head before body exists');
    assert.equal(window.__ag_custom_js_mounted, false);

    /* Now attach body containing a live checklist + sidebar + custom composer selector */
    const body = window.document.createElement('body');
    body.innerHTML = `
      <aside class="bg-sidebar"><button data-testid="automations-button">Automations</button></aside>
      <section>
        <div data-testid="agent-response">
          <ul class="contains-task-list">
            <li class="task-list-item"><div class="bg-primary"></div>Step 1</li>
            <li class="task-list-item"><div></div>Step 2</li>
          </ul>
        </div>
        <div id="custom.composerBox">
          <div class="agy-composer-footer"><div><span>Model</span></div><div><button data-testid="send-button"></button></div></div>
        </div>
      </section>
    `;
    window.document.documentElement.appendChild(body);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(window.__ag_custom_js_mounted, true, 'custom.js mounted automatically once body appeared');
    assert.equal(window.document.querySelector('.ag-claude-todo-card'), null, 'TodoWrite card is retired and checklists remain native');
    assert.ok(window.document.getElementById('ag-claude-projects-nav-btn'), 'Projects nav entry mounted after pre-body injection');
    assert.ok(window.document.getElementById('ag-live-metrics-pill'), 'metrics pill honored boot.config.selectors.inputBoxId');
    const countBeforeDisable = metricsRequests.length;
    assert.ok(countBeforeDisable >= 1);

    /* Hot-disable runtime (`enabled: false`), then navigate to a new chat route */
    runRuntime(window, { enabled: false });
    assert.equal(window.document.getElementById('ag-live-metrics-pill'), null, 'metrics pill removed on disable');

    window.history.pushState({}, '', '/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    await new Promise((r) => setTimeout(r, 180));

    assert.equal(metricsRequests.length, countBeforeDisable, 'no metrics requests fired after hot-disable');
    assert.equal(window.document.getElementById('ag-live-metrics-pill'), null, 'no metrics DOM node re-inserted after hot-disable');
  } finally {
    window.close();
  }
});

test('[Code Fold & Sticky Header] collapses native code blocks over 40 lines, remembers expand across remount, and leaves short blocks untouched', { skip: skipDom }, async () => {
  const customCssSrc = readDesktopCssSources();
  assert.match(
    customCssSrc,
    /\[data-ag-code-wrap="true"\]\s*>\s*div\.min-h-7:first-child\s*\{[^}]*position:\s*sticky/,
    'custom.css pins native code block headers via sticky positioning'
  );

  const makeCodeBlockHtml = (lang, lines, prefix) => {
    const rows = Array.from({ length: lines }, (_, i) =>
      `<div class="code-line" data-line-number="${i + 1}"><span>${prefix} line ${i + 1}</span></div>`
    ).join('');
    return (
      `<div class="relative whitespace-pre-wrap word-break-all my-2 rounded-xl bg-muted border">` +
      `<div class="min-h-7 relative box-border flex flex-row items-center justify-between rounded-t border-b border-border px-2 py-0.5">` +
      `<div class="font-sans text-base text-muted-foreground">${lang}</div>` +
      `<div class="flex flex-row items-center gap-2 justify-end"><button type="button" aria-label="Copy code"></button></div>` +
      `</div>` +
      `<div class="p-3"><div class="code-block w-full text-sm cursor-text" dir="ltr"><div class="flex flex-col w-full">${rows}</div></div></div>` +
      `</div>`
    );
  };

  const longHtml = makeCodeBlockHtml('js', 60, 'const alpha =');
  const shortHtml = makeCodeBlockHtml('js', 5, 'const beta =');
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(
    `<!doctype html><html><body><div id="root"><div data-testid="planner-response-text" id="resp">${longHtml}${shortHtml}</div></div></body></html>`,
    { url: 'https://127.0.0.1:62683/c/c-code', pretendToBeVisual: true, runScripts: 'outside-only' }
  );
  const { window } = dom;
  const doc = window.document;
  window.ctx = { modules: { i18n: false, claudeUxCodeFold: true }, onCleanup: () => {} };
  window.eval(customJsSrc);

  try {
    await new Promise((r) => setTimeout(r, 30));
    const resp = doc.getElementById('resp');
    const longWrap = resp.children[0];
    const shortWrap = resp.children[1];

    /* 1. Long block (>=40 lines) is collapsed by default with toggle + expand bar */
    assert.equal(longWrap.getAttribute('data-ag-code-wrap'), 'true');
    assert.equal(longWrap.getAttribute('data-ag-code-long'), 'true');
    assert.equal(longWrap.getAttribute('data-ag-code-collapsed'), 'true');
    assert.ok(longWrap.querySelector('.ag-code-fold-toggle'), 'header fold toggle button mounted');
    const bar = longWrap.querySelector('.ag-code-fold-bar');
    assert.ok(bar && /60/.test(bar.textContent), 'bottom expand bar displays total line count (60)');

    /* 2. Short block (<40 lines) gets sticky wrapper attr only */
    assert.equal(shortWrap.getAttribute('data-ag-code-wrap'), 'true');
    assert.equal(shortWrap.hasAttribute('data-ag-code-long'), false);
    assert.equal(shortWrap.querySelector('.ag-code-fold-toggle'), null);
    assert.equal(shortWrap.querySelector('.ag-code-fold-bar'), null);

    /* 3. Expanding updates state & bar text */
    bar.click();
    assert.equal(longWrap.getAttribute('data-ag-code-collapsed'), 'false');
    assert.equal(bar.textContent, 'Collapse code');

    /* 4. Unmounting and remounting identical block remembers expanded state */
    longWrap.remove();
    resp.insertAdjacentHTML('afterbegin', longHtml);
    await new Promise((r) => setTimeout(r, 180));
    const remountedWrap = resp.children[0];
    assert.equal(remountedWrap.getAttribute('data-ag-code-collapsed'), 'false', 'remount preserves user expanded state');

    /* 5. Clicking header toggle collapses block back */
    remountedWrap.querySelector('.ag-code-fold-toggle').click();
    assert.equal(remountedWrap.getAttribute('data-ag-code-collapsed'), 'true');
  } finally {
    window.close();
  }
});

test('[Scheduled Task Dynamic Models] populates account models & all effort tiers from Redux, preserves legacy IDs on edit, and syncs model on Run Now', { skip: skipDom }, async () => {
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
  const dispatched = [];
  const storeState = {
    sidebarProjects: { projects: [{ id: 'p-1', name: 'DemoProj', folderUris: ['file:///tmp/p-1'] }] },
    trajectorySummaries: { summaries: {}, externalSummaries: {}, indexes: { sidebar: [], pinned: [], byProject: {} } },
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon-xhigh', value: 1535, disabled: false },
          { label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', value: 1532, disabled: false },
          { label: 'Gemini 4 Neon (Medium)', modelId: 'gemini-4-neon-medium', value: 1533, disabled: false },
          { label: 'Gemini 4 Neon (Low)', modelId: 'gemini-4-neon-low', value: 1534, disabled: false },
          { label: 'Claude Opus 5.5 (Low)', modelId: 'claude-opus-5-5-low', value: 1400, disabled: false },
          { label: 'Claude Opus 5.5 (Medium)', modelId: 'claude-opus-5-5-medium', value: 1401, disabled: false },
          { label: 'Claude Opus 5.5 (High)', modelId: 'claude-opus-5-5-high', value: 1402, disabled: false },
          { label: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon', value: 1537, disabled: false },
          { label: 'Legacy Disabled Model', modelId: 'legacy-disabled-id', value: 9999, disabled: true }
        ]
      }
    },
    modelSelection: { default: { model: 1532 } }
  };
  doc.querySelector('[data-testid="conversation-list-sidebar"]').firstElementChild.__reactFiber$sm = {
    memoizedProps: {
      sidebarStore: { getState: () => storeState, subscribe: () => () => {}, dispatch: (a) => dispatched.push(a) },
      sidebarRouter: { state: { location: { pathname: '/c/c-active' } }, navigate: () => {} }
    },
    return: null
  };

  const projCtx = {
    ok: true,
    instructions: '',
    files: [],
    scheduledTasks: [
      {
        id: 'sched-legacy',
        name: 'legacy-job',
        description: 'Legacy job',
        instructions: 'Run legacy flow',
        folderPath: '/tmp/p-1',
        model: 'legacy-custom-id',
        frequency: 'manual'
      }
    ]
  };
  let savedScheduledPayload = null;
  window.__agProjectCall = async (action, payload) => {
    if (action === 'project.context.list' || action === 'listContexts') return { ok: true, contexts: { '/tmp/p-1': projCtx }, projectMtimes: {} };
    if (action === 'project.context.read' || action === 'readContext') return projCtx;
    if (action === 'project.task.save' || action === 'saveScheduledTask') {
      savedScheduledPayload = payload;
      const saved = Object.assign({}, payload.task, { id: 'sched-new' });
      projCtx.scheduledTasks = projCtx.scheduledTasks.concat([saved]);
      return projCtx;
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

    /* 1. Editing existing task with unknown legacy-custom-id preserves & selects it */
    doc.querySelector('[data-ag-pd-open-tasks]').click();
    doc.querySelector('[data-ag-pd-edit-sched="sched-legacy"]').click();
    await new Promise((r) => setTimeout(r, 10));
    const editSel = doc.getElementById('ag-sched-model');
    assert.equal(editSel.value, 'legacy-custom-id', 'preserves legacy unknown modelId when editing existing task');
    doc.querySelector('[data-ag-pm-close]').click();

    /* 2. Creating new task dynamically lists all enabled models & effort tiers in grouped <optgroup>s */
    doc.querySelector('[data-ag-pd-open-tasks]').click();
    doc.querySelector('[data-ag-pd-add-sched]').click();
    await new Promise((r) => setTimeout(r, 10));
    const modelSel = doc.getElementById('ag-sched-model');
    assert.equal(modelSel.querySelectorAll('optgroup').length, 3, 'renders Primary / Orchestrators / Other optgroups');
    const optMap = new Map(Array.from(modelSel.querySelectorAll('option')).map((o) => [o.value, o.textContent]));
    for (const reqId of [
      'gemini-4-neon-low',
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
      'claude-opus-5-5-low',
      'claude-opus-5-5-medium',
      'claude-opus-5-5-high',
      'gemini-pro-orchestrator-neon'
    ]) {
      assert.equal(optMap.has(reqId), true, `contains dynamic model ${reqId}`);
    }
    assert.equal(optMap.get('gemini-4-neon-xhigh'), 'Gemini 4 Neon · Extra', 'formats XHigh as Extra');
    assert.equal(optMap.has('legacy-disabled-id'), false, 'filters out disabled models');

    /* 3. Selecting Neon Extra + saving passes gemini-4-neon-xhigh to saveScheduledTask */
    const setVal = (sel, val, ev = 'input') => {
      const el = doc.querySelector(sel);
      el.value = val;
      el.dispatchEvent(new window.Event(ev, { bubbles: true }));
    };
    setVal('#ag-sched-name', 'neon-extra-job');
    setVal('#ag-sched-desc', 'Deep nightly check');
    setVal('#ag-sched-instructions', 'Inspect codebase deeply');
    setVal('#ag-sched-model', 'gemini-4-neon-xhigh', 'change');
    doc.querySelector('[data-ag-sched-save]').click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(savedScheduledPayload.task.model, 'gemini-4-neon-xhigh');

    /* 4. Clicking Run Now dispatches modelSelection/modelPicked for task.model (1535) */
    dispatched.length = 0;
    doc.querySelector('[data-ag-pd-open-tasks]').click();
    doc.querySelector('[data-ag-pd-run-sched="sched-new"]').click();
    assert.ok(
      dispatched.some((a) => a && a.type === 'modelSelection/modelPicked' && a.payload && a.payload.model === 1535),
      'Run Now syncs selected task model before starting conversation'
    );
  } finally {
    window.close();
  }
});

test('[Native Pass-through · sidebar] Coordinators section above Pinned is never used as the hide cut-off', { skip: skipDom }, () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div class="bg-sidebar">
        <div data-testid="conversation-list-sidebar">
          <div class="w-full relative" style="height: 400px;">
            <div data-index="0" style="position: sticky; top: 0px;"><div data-testid="section-header" data-title="Coordinators"><div data-testid="coordinator-section-header">协调者</div></div></div>
            <div data-index="1" style="position: absolute; transform: translateY(24px);"><div data-testid="conversation-row-sidebar"><a href="/c/c-coord-1"></a></div></div>
            <div data-index="2" style="position: absolute; transform: translateY(69px);"><div data-testid="section-header" data-title="Pinned"><div data-testid="pinned-section-header">置顶对话</div></div></div>
            <div data-index="3" style="position: absolute; transform: translateY(93px);"><div data-testid="conversation-row-sidebar" data-pinned="true"><a href="/c/c-pin-1"></a></div></div>
            <div data-index="4" style="position: absolute; transform: translateY(138px);"><div data-testid="section-header" data-title="Conversations">对话</div></div>
            <div data-index="5" style="position: absolute; transform: translateY(162px);"><div data-testid="conversation-row-sidebar"><a href="/c/c-plain-1"></a></div></div>
          </div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/', pretendToBeVisual: true, runScripts: 'outside-only' }
  );
  const { window } = dom;
  const doc = window.document;
  window.ctx = { modules: { i18n: true, claudeUxHideSidebarProjects: true }, onCleanup: () => {} };
  window.eval(customJsSrc);
  try {
    const hidden = (i) => doc.querySelector(`[data-index="${i}"]`).getAttribute('data-ag-sb-hide-proj') === '1';
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5].map(hidden),
      [false, false, false, false, true, true],
      'Coordinators + Pinned stay visible; only the native Conversations section is folded into Recents'
    );
  } finally {
    window.close();
  }
});

test('[Audit-2026-11-21 · Pill & Checklists] pill restore preserves streamed suffix without truncation, ordinary checklists stay native', { skip: skipDom }, async () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');

  /* Bug #11 & Bug #10: Pill restore preserves streamed text suffix; unrelated all-[x] list after interrupted todo stays visible */
  {
    const dom = new JSDOM(
      `<!doctype html><html><body><div id="root">
        <div data-testid="conversation-view">
          <div data-testid="agent-response" id="turn-1">
            <ul class="contains-task-list">
              <li><input type="checkbox" checked /> Step A</li>
              <li>[/] Step B</li>
              <li><input type="checkbox" /> Step C</li>
            </ul>
          </div>
          <div data-testid="agent-response" id="turn-2">
            <div data-markdown-root><p><code>foo</code> ，开头</p></div>
            <ul class="contains-task-list" id="ordinary-checked">
              <li><input type="checkbox" checked /> Buy milk</li>
              <li><input type="checkbox" checked /> Walk dog</li>
            </ul>
          </div>
          <div id="antigravity.agentSidePanelInputBox"></div>
        </div>
      </div></body></html>`,
      { url: 'https://127.0.0.1:62683/c/c-pill', pretendToBeVisual: true, runScripts: 'outside-only' }
    );
    const { window } = dom;
    const doc = window.document;
    window.ctx = { modules: { i18n: false }, onCleanup: () => {} };
    window.eval(customJsSrc);
    try {
      /* Ordinary checklists remain native and untouched */
      const ordinaryUl = doc.getElementById('ordinary-checked');
      assert.equal(ordinaryUl.hasAttribute('data-ag-todo-merged'), false, 'ordinary checklist stays native and visible');

      /* Bug #11: simulate streaming appending more text to the text node after <code> */
      const codeEl = doc.querySelector('code');
      const fol = codeEl.nextSibling;
      assert.equal(fol.nodeValue, '\u2060，开头');
      fol.nodeValue = '\u2060，开头之后流式追加了很长一段重要内容';
      window.__agClaudeUxDispose();
      assert.equal(
        fol.nodeValue,
        ' ，开头之后流式追加了很长一段重要内容',
        'dispose restores boundary whitespace/WJ without truncating streamed suffix'
      );
    } finally {
      window.close();
    }
  }
});

test('[Audit-2026-11-21 · Sidebar & Settings Safety] refuses to hide sidebar or lock scroll when Recents fails to mount; settings CSS guard leaves drifted headers visible', { skip: skipDom }, () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const customCssSrc = readDesktopCssSources();

  /* Bug #17: CSS FOUC shield must be gated on data-ag-stats-ready="1" */
  assert.match(
    customCssSrc,
    /\[data-testid="settings-sidebar"\]\[data-ag-stats-ready="1"\]/,
    'settings sidebar CSS hide rules are gated by JS data-ag-stats-ready flag'
  );
  assert.doesNotMatch(
    customJsSrc,
    /ag-claude-model-popover|ag-cux-settings-wrap/,
    'legacy model popover and legacy toggle form markup are retired from custom.js'
  );

  /* Bug #12 & #18: On a React host (#root present) where sidebar store cannot be found, native rows stay visible and scrollTop is not forced to 0 */
  const dom = new JSDOM(
    `<!doctype html><html><body><div id="root">
      <div class="bg-sidebar">
        <div data-testid="conversation-list-sidebar">
          <div class="w-full relative" style="height: 400px;">
            <div data-index="0"><div data-testid="section-header" data-title="Conversations">Conversations</div></div>
            <div data-index="1"><div data-testid="conversation-row-sidebar"><a href="/c/c-1">Chat 1</a></div></div>
          </div>
        </div>
      </div>
      <div data-testid="settings-sidebar">
        <div class="px-4 mt-2"><h2>Renamed Unknown Section</h2></div>
        <div class="flex flex-col gap-0.5"><button>Item 1</button></div>
      </div>
    </div></body></html>`,
    { url: 'https://127.0.0.1:62683/c/c-1', pretendToBeVisual: true, runScripts: 'outside-only' }
  );
  const { window } = dom;
  const doc = window.document;
  const scrollBox = doc.querySelector('[data-testid="conversation-list-sidebar"]');
  scrollBox.scrollTop = 120;

  window.ctx = { modules: { i18n: false, claudeUxHideSidebarProjects: true }, onCleanup: () => {} };
  window.eval(customJsSrc);
  try {
    assert.equal(doc.querySelector('[data-index="1"]').hasAttribute('data-ag-sb-hide-proj'), false, 'native rows stay visible when Recents cannot mount');
    assert.equal(scrollBox.scrollTop, 120, 'scrollTop is not locked to 0 when unified Recents is not active');
    assert.equal(
      doc.querySelector('[data-testid="settings-sidebar"]').hasAttribute('data-ag-stats-ready'),
      false,
      'drifted settings sidebar does not activate CSS hide shield'
    );
  } finally {
    window.close();
  }
});

test('[claudeUxOverviewPanel] enhances right Overview panel with Google Blue Used-% quotas, model-switch pool reactivity, promoted Artifact & clean teardown', { skip: skipDom }, async () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const customCssSrc = readDesktopCssSources();

  assert.match(customCssSrc, /--ag-ov-blue:\s*var\(--primary,\s*#2F75C3\)/);
  assert.match(customCssSrc, /--ag-ov-blue:\s*var\(--primary,\s*#2F71E3\)/);
  assert.match(customCssSrc, /#ag-claude-ov-sections\s+\.ag-ov-seg-bar\s*\{[^}]*repeat\(20,\s*minmax\(0,\s*1fr\)\)/s);
  assert.match(customCssSrc, /\[data-ag-ov-native-artifact="1"\]\s*\{[^}]*order:\s*1(?:\s*!important)?;/s);

  const cid = 'aaaaaaaa-1111-4222-8333-444444444444';
  const childCid = 'bbbbbbbb-1111-4222-8333-444444444444';
  const projDir = '/tmp/ov-demo-proj';
  const dom = new JSDOM(
    `<!doctype html><html><body><div id="root">
      <div class="bg-sidebar"></div>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="flex min-w-0 flex-1 items-center">
          <div><button type="button" data-testid="model-selector-trigger">Gemini 4 Neon High</button></div>
        </div>
      </div>
      <div data-testid="overview-panel" class="flex flex-auto w-full min-h-0 flex-col">
        <div class="flex shrink-0 flex-col px-1 pt-1 pb-px"><span>Overview</span></div>
        <div class="flex flex-col overflow-y-auto outline-none scrollbar-none w-full flex-grow min-h-0 divide-y divide-border empty:hidden">
          <div class="flex flex-col gap-px px-1 pb-1 empty:hidden">
            <button type="button" data-testid="overview-panel-row-review"><span>Review</span><span data-testid="overview-panel-row-review-detail"></span></button>
            <button type="button" data-testid="overview-panel-row-files"><span>Files</span></button>
            <button type="button" data-testid="overview-panel-row-terminal"><span>Terminal</span></button>
            <button type="button" data-testid="overview-panel-row-plugins"><span>Plugins</span><div class="ml-auto"></div></button>
          </div>
          <div class="p-1"><button type="button">Background tasks</button></div>
          <div class="p-1"><span class="agy-hover-label">Artifact</span><button type="button" data-testid="artifact-row">Prototype</button></div>
        </div>
      </div>
    </div></body></html>`,
    { url: `https://127.0.0.1:62683/c/${cid}`, pretendToBeVisual: true, runScripts: 'outside-only' }
  );

  const { window } = dom;
  const doc = window.document;
  const future5h = String(Math.floor(Date.now() / 1000) + 3 * 3600);
  const futureWk = String(Math.floor(Date.now() / 1000) + 5 * 86400);

  doc.getElementById('antigravity.agentSidePanelInputBox').__reactFiber$q = {
    memoizedProps: {
      quotaSvc: {
        userTier: { id: 'pro', name: 'Google AI Pro' },
        retrieveUserQuotaSummary: () =>
          Promise.resolve({
            groups: [
              {
                displayName: 'Gemini Models',
                buckets: [
                  { window: '5h', remainingFraction: 0.65, resetTime: { seconds: future5h } },
                  { window: 'weekly', remainingFraction: 0.59, resetTime: { seconds: futureWk } }
                ]
              },
              {
                displayName: 'Claude & GPT',
                buckets: [{ window: '5h', remainingFraction: 0.8, resetTime: { seconds: future5h } }]
              }
            ]
          })
      }
    },
    return: null
  };

  const mockStore = {
    getState: () => ({
      sidebarProjects: {
        projects: [{ id: 'proj-ov', name: 'DemoProj', folderUris: [pathToFileURL(projDir).href], archived: false }]
      },
      trajectorySummaries: {
        summaries: {
          [cid]: { projectId: 'proj-ov', workspaces: [{ workspaceFolderAbsoluteUri: pathToFileURL(projDir).href }] },
          [childCid]: { parentConversationId: cid, title: 'Subagent task', notFullyIdle: true, status: 2 }
        }
      }
    }),
    subscribe: () => () => {},
    dispatch: () => {}
  };
  doc.querySelector('.bg-sidebar').__reactFiber$s = { memoizedProps: { sidebarStore: mockStore }, return: null };

  window.__agProjectCall = async (action) => {
    if (action === 'studio.overview.get' || action === 'getOverviewSnapshot') {
      return {
        ok: true,
        workspace: { dirPath: projDir, name: 'DemoProj', git: { branch: 'main', added: 12, deleted: 3, changedFiles: 2 } },
        rules: [
          { label: '~/.gemini/AGENTS.md', path: '/tmp/.gemini/AGENTS.md', scope: 'global', bytes: 128 },
          { label: 'AGENTS.md', path: `${projDir}/AGENTS.md`, scope: 'project', bytes: 64 },
          { label: 'fast-io/AGENTS.md', path: '/tmp/plugins/fast-io/rules/AGENTS.md', scope: 'plugin', bytes: 32 }
        ],
        skills: { total: 5, userCount: 2, items: [{ name: 'code-review', path: '/tmp/code-review/SKILL.md', source: 'user' }] },
        agents: { total: 1, items: [{ name: 'helper', path: '/tmp/agents/helper.md', source: 'user' }] },
        connectors: [
          { id: 'atlassian', name: 'Atlassian', kind: 'mcp', configPath: '/tmp/mcp_config.json' },
          { id: 'gcalendar', name: 'Google Calendar', kind: 'plugin', configPath: '/tmp/plugin.json' }
        ]
      };
    }
    return { ok: true };
  };

  window.__ag_render_metrics = (payload) => {
    window.__ag_last_metrics = payload;
  };
  window.ctx = {
    modules: { i18n: false, claudeUxContextRing: true, claudeUxOverviewPanel: true },
    onCleanup: () => {}
  };
  window.eval(customJsSrc);

  try {
    window.__ag_render_metrics({
      cascadeId: cid,
      hasData: true,
      inlineHtml: '<span>120 tok/s</span>',
      tooltipHtml: '<div></div>',
      stats: {
        ctx: 443200,
        cached: 440000,
        uncached: 3200,
        limit: 1000000,
        limitStr: '1M',
        remain: 556800,
        pct: 44,
        lastCacheRate: 99,
        sessionCacheRate: 91.5,
        turns: 30,
        calls: 161,
        totalThink: 215000,
        totalResp: 284000,
        totalOut: 499000,
        childCount: 1,
        childCalls: 4,
        children: [{ id: childCid, title: 'Subagent task', agentName: 'research', running: true, killed: false, calls: 4, outTok: 1200 }]
      }
    });
    await new Promise((r) => setTimeout(r, 40));

    const panel = doc.querySelector('[data-testid="overview-panel"]');
    const sec = doc.getElementById('ag-claude-ov-sections');
    assert.equal(panel.getAttribute('data-ag-ov-enhanced'), '1');
    assert.ok(doc.querySelector('[data-ag-ov-shortcuts="1"]'), 'native shortcuts marked as compact grid');
    assert.ok(doc.querySelector('[data-ag-ov-native-artifact="1"]'), 'native Artifact block promoted to order:1');
    assert.ok(doc.querySelector('[data-ag-ov-native-tail="1"]'), 'native background tasks marked as tail');
    assert.ok(sec && sec.parentElement.lastElementChild === sec, 'custom sections appended safely as last DOM child');

    const txt = sec.textContent || '';
    assert.match(txt, /DemoProj/);
    assert.match(txt, /Global \+ Project \+ Plugin · 3/);
    assert.match(txt, /440k/);
    assert.match(txt, /3\.2k/);
    assert.match(txt, /99%/);
    assert.match(txt, /30 turns · 161 calls/);
    assert.match(txt, /Google AI Pro/);
    assert.match(txt, /35% used/);
    assert.match(txt, /41% used/);
    assert.equal(sec.querySelector('[data-ov-card="sidechats"]'), null, 'duplicate custom sidechats card removed in favor of native Overview Subagents');
    assert.equal(txt.includes('Atlassian'), false, 'Connectors card starts collapsed by default');

    const quotaBoxes = sec.querySelectorAll('.ag-ov-quota-box');
    assert.equal(quotaBoxes.length, 3, 'promotes both Gemini (5h/weekly) and Claude (5h) into first-class quota boxes');
    const firstQuotaSegs = quotaBoxes[0].querySelectorAll('.ag-ov-seg');
    assert.equal(firstQuotaSegs.length, 20, '20-segment quota bar rendered');
    assert.match(firstQuotaSegs[0].style.background, /var\(--ag-ov-blue/, 'lit quota segments use Google Blue token');
    assert.match(firstQuotaSegs[7].style.background, /var\(--ag-ov-track\)/, 'unused segments beyond 35% (7/20) use track');
    assert.match(quotaBoxes[2].querySelector('.ag-ov-qtitle')?.textContent || '', /^Claude · 5h$/, 'Claude promoted alongside Gemini');
    assert.match(quotaBoxes[2].querySelectorAll('.ag-ov-seg')[0].style.background, /var\(--ag-ov-claude/, 'Claude segments use Claude terracotta accent token');
    assert.ok(sec.querySelector('.ag-ov-time-cursor'), 'elapsed time cursor rendered');

    /* Expand Connectors card on click */
    sec.querySelector('[data-ag-ov-collapse="connectors"]').click();
    assert.match(sec.textContent || '', /Atlassian/, 'clicking Connectors header expands list');

    /* Switching active model to Claude dynamically switches primary quota pool to Claude */
    const modelBtn = doc.querySelector('button[data-testid="model-selector-trigger"]');
    modelBtn.textContent = 'Claude Sonnet 4.5';
    await new Promise((r) => setTimeout(r, 120));
    const boxesAfterSwitch = sec.querySelectorAll('.ag-ov-quota-box');
    const primaryTitleAfterSwitch = boxesAfterSwitch[0]?.querySelector('.ag-ov-qtitle')?.textContent || '';
    assert.match(primaryTitleAfterSwitch, /^Claude · 5h$/, 'primary quota card follows model switch to Claude');
    assert.match(boxesAfterSwitch[0]?.querySelector('.ag-ov-qpct')?.textContent || '', /20% used/);
    assert.match(boxesAfterSwitch[1]?.querySelector('.ag-ov-qtitle')?.textContent || '', /Gemini/, 'Gemini remains promoted as full quota box when Claude is active');

    window.__agClaudeUxDispose();
    assert.equal(doc.getElementById('ag-claude-ov-sections'), null, 'teardown removes overview sections cleanly');
    assert.equal(panel.hasAttribute('data-ag-ov-enhanced'), false, 'teardown removes enhanced marker');
    assert.equal(doc.querySelector('[data-ag-ov-native-artifact]'), null, 'teardown removes artifact marker');
  } finally {
    window.close();
  }
});

test('[v3.1.4 · v2.34 Models i18n & Clean Titlebar] omits titlebar theme pill, localizes Models/Quota strings, and exposes whitelisted executor roles via bridge', { skip: !JSDOM }, async () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const customCssSrc = readDesktopCssSources();
  const i18nDict = JSON.parse(fs.readFileSync(path.join(REPO, 'core', 'i18n.json'), 'utf8'));

  assert.doesNotMatch(
    customCssSrc,
    /#ag-claude-topbar-theme\b/,
    'removed topbar theme pill CSS should not linger in custom.css'
  );
  assert.match(
    customCssSrc,
    /#ag-claude-ov-sections\s+\.ag-ov-row-title\s*\{[\s\S]*?overflow:\s*hidden;[\s\S]*?text-overflow:\s*ellipsis;/,
    'Overview row title clips long CJK workspace names cleanly instead of overlapping path text'
  );
  assert.match(
    customCssSrc,
    /#ag-claude-ov-sections\s+\.ag-ov-folder-btn\s*\{[\s\S]*?flex-direction:\s*column;/,
    'Overview workspace folder row stacks title above path so long names never collide with path'
  );

  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="root">
        <header>
          <div class="flex items-center gap-1" id="topbar-actions">
            <button type="button" data-testid="titlebar-more-actions">⋮</button>
            <button type="button" data-testid="toggle-overview-panel">Overview</button>
          </div>
        </header>
        <div id="settings-models-mock">
          <h2>Orchestrator Settings</h2>
          <p id="orch-sub">Choose the models Orchestrator uses. A larger, smarter orchestrator model with a faster, cheaper executor gives high quality for fewer tokens.</p>
          <div id="orch-lbl">Orchestrator Model</div>
          <div id="exec-lbl">Executor Model</div>
          <div id="exec-desc">Carries out the plan: searches, edits, builds, and tests. Pick a faster, cheaper model.</div>
          <div id="quota-desc">You have used some of your weekly limit, it will fully refresh in 6 days, 6 hours.</div>
          <div id="quota-zero">You haven't used any of your 5-hour limit.</div>
          <div id="plan-lbl">Your Plan: Google AI Ultra</div>
          <button type="button" id="bd-btn">Show 57 breakdowns</button>
        </div>
        <div id="antigravity.agentSidePanelInputBox">
          <button type="button" data-testid="model-selector-trigger">Gemini 4 Carbon High</button>
        </div>
      </div>
    </body></html>`,
    { runScripts: 'outside-only', url: 'https://127.0.0.1:61999/' }
  );
  const { window } = dom;
  const doc = window.document;

  /* 1. Attach native model-selector-trigger React fiber API */
  const modelOptions = [
    { label: 'Gemini 4 Carbon (High)', modelId: 'gemini-4-carbon-high', value: 1427, disabled: false },
    { label: 'Gemini 4 Carbon (Low)', modelId: 'gemini-4-carbon-low', value: 1438, disabled: false },
    { label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', value: 1532, disabled: false },
    { label: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon-xhigh', value: 1535, disabled: false },
    { label: 'Gemini 4 Hydrogen (Low)', modelId: 'gemini-4-hydrogen-low', value: 1527, disabled: false },
    { label: 'Gemini 4 Hydrogen (High)', modelId: 'gemini-4-hydrogen-high', value: 1525, disabled: false },
    { label: 'Gemini 4 Hydrogen (XHigh)', modelId: 'gemini-4-hydrogen-xhigh', value: 1528, disabled: false },
    { label: 'Gemini 3.8 Flash (Low)', modelId: 'gemini-3.8-flash-low', value: 1320, disabled: false },
    { label: 'Gemini 3.8 Flash (High)', modelId: 'gemini-3.8-flash-high', value: 1318, disabled: false },
    { label: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon', value: 1537, disabled: false }
  ];
  let selectedOpt = modelOptions[0];
  const triggerBtn = doc.querySelector('button[data-testid="model-selector-trigger"]');
  triggerBtn.__reactFiber$test = {
    memoizedProps: {
      value: {
        modelOptions,
        selectedModel: selectedOpt,
        setSelectedModel: (opt) => {
          selectedOpt = opt;
        },
        open: false,
        setIsOpen: () => {},
        orchestratorPick: { model: 0, select: () => {} },
        orchestratorPlanners: [modelOptions[2], modelOptions[3]]
      }
    },
    return: null
  };

  window.ctx = {
    dict: i18nDict,
    modules: {
      i18n: true
    },
    onCleanup: () => {}
  };
  window.eval(customJsSrc);

  try {
    await new Promise((r) => setTimeout(r, 30));

    /* Verify 1: Topbar stays clean with no injected theme toggle pill */
    assert.equal(doc.getElementById('ag-claude-topbar-theme'), null, 'topbar theme toggle is not mounted');

    /* Verify 2: Complete Chinese localization for v2.34.0 Models & Quota strings */
    assert.equal(doc.querySelector('#settings-models-mock h2').textContent, '编排器设置');
    assert.equal(doc.getElementById('orch-lbl').textContent, '编排主模型');
    assert.equal(doc.getElementById('exec-lbl').textContent, '执行模型');
    assert.match(doc.getElementById('exec-desc').textContent, /负责按计划落地执行/);
    assert.equal(
      doc.getElementById('quota-desc').textContent,
      '您已使用部分每周额度，将在 6 天 6 小时后完全恢复。'
    );
    assert.equal(doc.getElementById('quota-zero').textContent, '您尚未消耗 5 小时额度。');
    assert.equal(doc.getElementById('plan-lbl').textContent, '当前方案：Google AI Ultra');
    assert.equal(doc.getElementById('bd-btn').textContent, '展开 57 项明细');

    window.__agClaudeUxDispose();
  } finally {
    window.close();
  }
});

test('[Mendel Whitelist · Orchestrator Executor BaseIds] exposes orchestrator-model-roles executors from root lsClient cleanly and disposes', { skip: !JSDOM }, async () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(
    `<!doctype html><html><body><div id="root"></div></body></html>`,
    { runScripts: 'outside-only', url: 'https://127.0.0.1:61999/' }
  );
  const { window } = dom;
  const doc = window.document;

  let mendelCalls = 0;
  const lsClient = {
    getMendelFlags: async () => {
      mendelCalls++;
      return {
        experimentConfig: {
          experiments: [
            {
              keyString: 'orchestrator-model-roles',
              payload: {
                case: 'string',
                value: JSON.stringify({
                  orchestrators: ['gemini-4-neon', 'gemini-4-carbon'],
                  executors: ['gemini-4-hydrogen', 'claude-sonnet-5-5']
                })
              }
            }
          ]
        }
      };
    }
  };
  doc.getElementById('root').__reactContainer$test = {
    memoizedProps: { value: lsClient },
    child: null,
    sibling: null
  };

  window.ctx = { dict: {}, modules: { i18n: false }, onCleanup: () => {} };
  window.eval(customJsSrc);

  try {
    assert.ok(window.__agClaudeUxBridge, '__agClaudeUxBridge available');
    assert.equal(window.__agClaudeUxBridge.getExecutorBaseIds(), null);
    assert.equal(mendelCalls, 1, 'fetches official orchestrator-model-roles directly from root fiber lsClient');
    await new Promise((r) => setTimeout(r, 30));
    assert.deepStrictEqual(
      Array.from(window.__agClaudeUxBridge.getExecutorBaseIds() || []),
      ['gemini-4-hydrogen', 'claude-sonnet-5-5']
    );

    window.__agClaudeUxDispose();
    assert.equal(window.__agClaudeUxBridge, null, 'clears __agClaudeUxBridge on dispose');
  } finally {
    window.close();
  }
});

test('[Native Context Menu i18n & Clean Project Cards] localizes macOS native showContextMenu on pinned conversations (with Option pass-through) and omits instruction/file badges on project cards', { skip: !JSDOM }, async () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const i18nDict = JSON.parse(fs.readFileSync(path.join(REPO, 'core', 'i18n.json'), 'utf8'));

  assert.doesNotMatch(customJsSrc, /ag-proj-card-badges|ag-proj-badge/, 'project cards omit bottom-right instruction/file pill badges');

  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="root">
        <div data-testid="conversation-row-sidebar" data-pinned="true" data-cascade-id="cid-pinned-1">
          <a href="/c/cid-pinned-1"><span class="truncate">Pinned Conversation</span></a>
        </div>
      </div>
    </body></html>`,
    { runScripts: 'outside-only', url: 'https://127.0.0.1:61999/' }
  );
  const { window } = dom;
  const doc = window.document;

  let clickedAction = null;
  let openStateHistory = [];
  let capturedPayloads = [];
  let nextMenuChoice = 'copy-1';
  window.electronNative = Object.freeze({
    showContextMenu: async (items) => {
      capturedPayloads.push(items);
      return nextMenuChoice;
    }
  });

  const pinnedRow = doc.querySelector('[data-testid="conversation-row-sidebar"]');
  const contextWrapperFiber = {
    memoizedProps: {
      disabled: false,
      onOpenChange: (open) => openStateHistory.push(open),
      items: () => [
        { id: 'rename', label: 'Rename', onClick: () => { clickedAction = 'rename'; } },
        { id: 'pin', label: 'Unpin', accelerator: '⌥⌘P', onClick: () => { clickedAction = 'unpin'; } },
        { id: 'mark-read', label: 'Mark Unread', onClick: () => { clickedAction = 'unread'; } },
        { type: 'separator' },
        {
          id: 'copy',
          type: 'submenu',
          label: 'Copy',
          items: [
            { id: 'copy-0', label: 'Conversation Name', onClick: () => { clickedAction = 'copy-name'; } },
            { id: 'copy-1', label: 'Conversation ID', onClick: () => { clickedAction = 'copy-id'; } },
            { id: 'copy-2', label: 'Workspace Name', onClick: () => { clickedAction = 'copy-ws'; } },
            { id: 'copy-3', label: 'Project Name', onClick: () => { clickedAction = 'copy-proj'; } }
          ]
        },
        {
          id: 'split',
          type: 'submenu',
          label: 'Split',
          items: [
            { id: 'split-0', label: 'Split Right', onClick: () => { clickedAction = 'split-right'; } },
            { id: 'split-1', label: 'Split Down', onClick: () => { clickedAction = 'split-down'; } }
          ]
        },
        { type: 'separator' },
        { id: 'archive', label: 'Archive', accelerator: '⌥⌘A', onClick: () => { clickedAction = 'archive'; } },
        { id: 'delete', label: 'Delete', onClick: () => { clickedAction = 'delete'; } }
      ]
    },
    child: { memoizedProps: { onContextMenu: () => {} } },
    return: null
  };
  const midFiber = { memoizedProps: { onContextMenu: () => {} }, child: null, return: contextWrapperFiber };
  contextWrapperFiber.child = midFiber;
  pinnedRow.__reactFiber$test = { memoizedProps: {}, return: midFiber };

  window.ctx = {
    dict: i18nDict,
    modules: { i18n: true },
    onCleanup: () => {}
  };
  window.eval(customJsSrc);

  try {
    /* 1. Normal right-click intercepts & passes fully localized Chinese items + normalized accelerators */
    const ev = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    pinnedRow.querySelector('span').dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, true, 'intercepts native English menu when i18n is enabled');
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(capturedPayloads.length, 1);
    const sent = capturedPayloads[0];
    assert.equal(sent.find((x) => x.id === 'rename').label, '重命名');
    assert.equal(sent.find((x) => x.id === 'pin').label, '取消置顶');
    assert.equal(sent.find((x) => x.id === 'pin').accelerator, 'Alt+CmdOrCtrl+P');
    assert.equal(sent.find((x) => x.id === 'mark-read').label, '标为未读');
    const copySub = sent.find((x) => x.id === 'copy');
    assert.equal(copySub.label, '复制');
    assert.deepEqual(
      Array.from(copySub.submenu, (x) => x.label),
      ['对话名称', '对话 ID', '工作区名称', '项目名称']
    );
    const splitSub = sent.find((x) => x.id === 'split');
    assert.equal(splitSub.label, '分屏');
    assert.deepEqual(
      Array.from(splitSub.submenu, (x) => x.label),
      ['向右分屏', '向下分屏']
    );
    assert.equal(sent.find((x) => x.id === 'archive').label, '归档');
    assert.equal(sent.find((x) => x.id === 'archive').accelerator, 'Alt+CmdOrCtrl+A');
    assert.equal(sent.find((x) => x.id === 'delete').label, '删除');
    assert.equal(clickedAction, 'copy-id', 'dispatches original submenu callback for chosen item');
    assert.deepEqual(openStateHistory, [true, false], 'syncs React onOpenChange lifecycle');

    /* 2. Option + Right-click passes through untouched to official English native menu */
    const altEv = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, altKey: true });
    pinnedRow.dispatchEvent(altEv);
    assert.equal(altEv.defaultPrevented, false, 'Option + Right-click bypasses custom interception');
    assert.equal(capturedPayloads.length, 1);

    /* 3. After dispose, listener is cleanly removed */
    window.__agClaudeUxDispose();
    const afterEv = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    pinnedRow.dispatchEvent(afterEv);
    assert.equal(afterEv.defaultPrevented, false, 'dispose detaches contextmenu capture listener');
    assert.equal(capturedPayloads.length, 1);
  } finally {
    window.close();
  }
});

test('[Live Auto Quota Refresh] bypasses stale forceRefresh:false server cache and auto-updates 0.1% quota right after model API calls without manual click', { skip: !JSDOM }, async () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const cid = '11111111-2222-3333-4444-555555555555';
  const future5h = String(Math.floor(Date.now() / 1000) + 2 * 3600);
  const futureWk = String(Math.floor(Date.now() / 1000) + 4 * 86400);

  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="root">
        <div id="antigravity.agentSidePanelInputBox">
          <button type="button" data-testid="model-selector-trigger">Gemini 4 Carbon High</button>
        </div>
        <aside data-testid="overview-panel">
          <div>Overview</div>
          <div class="overflow-y-auto">
            <div><button data-testid="overview-panel-row-files">Files</button></div>
          </div>
        </aside>
      </div>
    </body></html>`,
    { runScripts: 'outside-only', url: `https://127.0.0.1:61999/c/${cid}` }
  );
  const { window } = dom;
  const doc = window.document;

  /* Simulate Antigravity LanguageServer: forceRefresh:false returns frozen stale 20%, forceRefresh:true returns live evolving quota */
  let liveRem5h = 0.727; // 27.3% used
  let liveRemWk = 0.888; // 11.2% used
  const callsLog = [];
  doc.getElementById('root').__reactFiber$root = {
    memoizedProps: {
      agentService: {
        userTier: { id: 'ultra', name: 'Google AI Ultra' },
        getUserStatus: () => Promise.resolve({}),
        retrieveUserQuotaSummary: (arg) => {
          const isForce = Boolean(arg && arg.forceRefresh);
          callsLog.push(isForce);
          return Promise.resolve({
            response: {
              groups: [
                {
                  displayName: 'Gemini Models',
                  buckets: [
                    { window: '5h', remaining: { case: 'remainingFraction', value: isForce ? liveRem5h : 0.8 }, resetTime: { seconds: future5h } },
                    { window: 'weekly', remaining: { case: 'remainingFraction', value: isForce ? liveRemWk : 0.9 }, resetTime: { seconds: futureWk } }
                  ]
                }
              ]
            }
          });
        }
      }
    },
    return: null
  };

  window.__ag_render_metrics = (payload) => {
    window.__ag_last_metrics = payload;
  };
  window.__agProjectCall = async () => ({ ok: true, workspace: null, rules: [], skills: { total: 0, items: [] }, agents: { total: 0, items: [] }, connectors: [] });
  window.ctx = {
    modules: { i18n: false, claudeUxContextRing: true, claudeUxOverviewPanel: true },
    onCleanup: () => {}
  };
  window.eval(customJsSrc);

  try {
    await new Promise((r) => setTimeout(r, 60));
    const sec = doc.getElementById('ag-claude-ov-sections');
    assert.ok(callsLog.length >= 1 && callsLog[0] === true, 'initial Overview mount fetches with forceRefresh:true instead of stale false');
    assert.match(sec.textContent || '', /27\.3% used/, 'displays live 27.3% (0.1% precision) instead of frozen 20%');
    assert.match(sec.textContent || '', /11\.2% used/);

    /* Simulate first telemetry snapshot on this conversation */
    const mkStats = (calls) => ({
      ctx: 180000, cached: 175000, uncached: 5000, limit: 512000, limitStr: '512k', remain: 332000, pct: 35,
      lastCacheRate: 97, sessionCacheRate: 92, turns: 10, calls, totalThink: 50000, totalResp: 80000, totalOut: 130000,
      childCount: 0, childCalls: 0, children: []
    });
    window.__ag_render_metrics({ cascadeId: cid, hasData: true, inlineHtml: '<span>90 tok/s</span>', tooltipHtml: '<div></div>', stats: mkStats(10) });

    /* Advance clock cooldown via manual reset simulation: a new model API call finishes and consumes quota */
    liveRem5h = 0.716; // 28.4% used
    liveRemWk = 0.88;  // 12% used
    const beforeCalls = callsLog.length;
    /* Wait briefly then emit incremented stats.calls (10 -> 11) */
    window.__ag_render_metrics({ cascadeId: cid, hasData: true, inlineHtml: '<span>95 tok/s</span>', tooltipHtml: '<div></div>', stats: mkStats(11) });

    /* Wait past the 4.5s anti-burst floor? Wait: in unit test let's verify timer fires within ~4.6s OR let's check minGapMs! */
    await waitFor(() => callsLog.length > beforeCalls, { timeout: 6500, label: 'auto quota refresh' });
    assert.ok(callsLog.length > beforeCalls, 'incrementing stats.calls automatically triggers background forceRefresh:true');
    assert.equal(callsLog[callsLog.length - 1], true);
    assert.match(sec.textContent || '', /28\.4% used/, 'Overview quota automatically updates to 28.4% without clicking refresh');
    assert.match(sec.textContent || '', /12% used/, 'exact .0 percentage renders cleanly as 12%');

    window.__agClaudeUxDispose();
  } finally {
    window.close();
  }
});

test('[Windows Projects Overlay] skips full-width top menu bar .bg-sidebar, tracks width-animating shell & uses Alt tooltip', { skip: skipDom }, async () => {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const customCssSrc = readDesktopCssSources();
  const inlineUndoSrc = fs.readFileSync(path.join(REPO, 'user', 'src', 'modules', 'inline-undo.mjs'), 'utf8');
  assert.match(customCssSrc, /#ag-claude-projects-view\s*\{[\s\S]*?top:\s*var\(--ag-proj-top,\s*0px\)\s*!important;/);
  assert.match(customCssSrc, /#ag-claude-project-modal\s*\{[\s\S]*?top:\s*var\(--ag-win-top-bar,\s*0px\)\s*!important;/);
  assert.match(inlineUndoSrc, /isMac \? '⌥' : 'Alt'/);
  assert.match(inlineUndoSrc, /isMac \? 'Option' : 'Alt'/);

  const dom = new JSDOM(
    `<!doctype html><body>
      <div id="root">
        <div class="app-shell">
          <div id="win-top-bar" class="shrink-0 flex bg-sidebar"></div>
          <div id="win-sb-track" style="overflow: hidden;">
            <div id="win-left-sb" class="h-full w-full flex flex-col pb-2 bg-sidebar">
              <div data-testid="project-header"></div>
              <button data-testid="automations-button">Automations</button>
            </div>
          </div>
          <main><div id="antigravity.agentSidePanelInputBox"></div></main>
        </div>
      </div>
    </body>`,
    { runScripts: 'outside-only', url: 'http://127.0.0.1/', pretendToBeVisual: true }
  );
  const { window } = dom;
  const doc = window.document;
  const observedTargets = [];
  let roCb = null;
  window.ResizeObserver = class {
    constructor(cb) { roCb = cb; }
    observe(el) { observedTargets.push(el); }
    disconnect() { observedTargets.length = 0; }
  };
  Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true });
  doc.getElementById('win-top-bar').getBoundingClientRect = () => ({
    left: 0, top: 0, width: 1920, height: 30, right: 1920, bottom: 30,
  });
  const sbTrack = doc.getElementById('win-sb-track');
  let trackRect = { left: 0, top: 30, width: 256, height: 1002, right: 256, bottom: 1032 };
  sbTrack.getBoundingClientRect = () => trackRect;
  const leftSb = doc.getElementById('win-left-sb');
  leftSb.getBoundingClientRect = () => ({
    left: trackRect.right - 256, top: 30, width: 256, height: 1002, right: trackRect.right, bottom: 1032,
  });

  const state = {
    sidebarProjects: { projects: [{ id: 'proj-win', name: 'agy-studio', folderUris: ['file:///C:/agy-studio'] }] },
    trajectorySummaries: { summaries: {}, indexes: { byProject: {} } },
  };
  const fakeStore = { getState: () => state, subscribe: () => () => {}, dispatch: () => {} };
  const mockRouter = { state: { location: { pathname: '/', search: {} } }, navigate: () => {} };
  leftSb.__reactFiber$test = {
    memoizedProps: { sidebarStore: fakeStore, sidebarRouter: mockRouter },
    dependencies: { firstContext: { memoizedValue: { store: fakeStore }, next: null } },
    return: null,
  };
  doc.querySelector('[data-testid="project-header"]').__reactFiber$test = leftSb.__reactFiber$test;

  window.__agProjectCall = async () => ({ ok: true, contexts: {}, instructions: '', files: [], extraFolders: [], scheduledTasks: [] });
  window.ctx = { modules: { i18n: true }, boot: { platform: 'win32' }, onCleanup: () => {} };
  window.eval(customJsSrc);

  try {
    doc.getElementById('ag-claude-projects-nav-btn').click();
    const view = doc.getElementById('ag-claude-projects-view');
    assert.ok(view, 'projects overlay mounted');
    assert.equal(view.style.left, '256px');
    assert.equal(view.style.getPropertyValue('--ag-proj-top'), '30px');
    assert.equal(doc.documentElement.style.getPropertyValue('--ag-win-top-bar'), '30px');
    assert.equal(view.getAttribute('data-sidebar-collapsed'), 'false');
    assert.ok(observedTargets.includes(sbTrack), 'ResizeObserver must track width-animating shell');

    trackRect = { left: 0, top: 30, width: 3, height: 1002, right: 3, bottom: 1032 };
    roCb?.();
    assert.equal(view.style.left, '0px', 'sliver <= 8px snaps cleanly to 0px');
    assert.equal(view.getAttribute('data-sidebar-collapsed'), 'true');
    window.__agClaudeUxDispose?.();
  } finally {
    window.close();
  }
});
