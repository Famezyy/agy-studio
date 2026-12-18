import { withDomGlobals } from '../helpers/dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

function setupDom(t, { window }) {
  const { history, navigator, NodeFilter, MouseEvent, KeyboardEvent, MutationObserver } = window;
  withDomGlobals(t, {
    window, history, navigator, NodeFilter, MouseEvent, KeyboardEvent, MutationObserver, requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame
  });
  t.after(() => window.close());
}

test('desktop pure-dom: inline-undo, workspace-ui, customizations & settings-host render safely via Pure-DOM', async t => {
  const [{ createInlineUndoModule }, { createProjectWorkspaceUi }, { createCustomizationsModule }, { createSettingsHostModule }, { strokeSvg }] = await Promise.all([
    import('../../desktop/modules/inline-undo.mjs'), import('../../desktop/modules/projects/workspace-ui.mjs'),
    import('../../desktop/modules/customizations.mjs'), import('../../desktop/modules/studio-settings.mjs'), import('../../desktop/core/dom.mjs')
  ]);
  const dom = new JSDOM(`<!doctype html><html><body> <!-- inline-undo fixture -->
    <div id="iu-bubble"><img src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=" alt="att"/></div>
    <button id="iu-btn" type="button" data-testid="revert-button"></button> <div id="iu-editor"> <div data-ag-inline-meta></div>
    <div data-ag-inline-files></div> </div>
    <section id="ag-claude-projects-view"></section>  <!-- customizations fixture --> <div id="cust-scroll"> <div class="sticky"> <div>
    <input data-testid="customizations-search" value="" /> <a data-testid="plugins-tab-installed" aria-current="page">Installed</a>
    <a data-testid="plugins-tab-browse">Browse</a> </div> </div> <div id="cust-body"> <section> <div> <h3>Skills &amp; Rules</h3>
    <span data-testid="customization-section-count">4</span> <button data-testid="skills-rules-filter" type="button">Filter</button> </div> </section>
    <section> <div> <h3>Custom Agents</h3> <span data-testid="customization-section-count">2</span> </div> </section> </div> </div>
    <!-- settings-host fixture --> <div data-split-root="true"> <div class="sb-wrap"> <div data-testid="settings-sidebar">
    <div class="nav-row"><button type="button" data-testid="settings-nav-item-Appearance" class="nav-btn">Appearance</button></div>
    <div><h2>Projects</h2></div> <div><button type="button" data-testid="settings-nav-item-p1">Alpha</button></div> <div><h2>Not in Project</h2></div>
    <div><button type="button" data-testid="settings-nav-item-u1">Loose</button></div> </div> </div> <div id="settings-right">
    <div id="settings-right-inner"></div> </div> </div> </body></html>`, { url: 'http://127.0.0.1/c/conv-pure-dom-1' });
  setupDom(t, dom);
  const doc = dom.window.document; const L = (_zh, en) => en;
  const iuRtState = { disposed: false, activeInlineEdit: null };
  const inlineUndo = createInlineUndoModule({ FEAT: { inlineUndo: true }, L, state: iuRtState, frame: fn => fn(), later: fn => setTimeout(fn, 0), hooks: {}, platform: 'darwin' });
  const xssFile = '<img src=x onerror=alert(1)>.mjs';
  iuRtState.activeInlineEdit = {
    editorBox: doc.getElementById('iu-editor'), button: doc.getElementById('iu-btn'), bubble: doc.getElementById('iu-bubble'),
    target: { state: { conversationOnlyRevertEnabled: true, conversationOnly: false }, hasRichItems: true },
    preview: [{ fileUri: `file:///repo/${encodeURIComponent(xssFile)}` }, { fileUri: 'file:///repo/README.md' }], previewError: null
  };
  inlineUndo.renderInlineEditMeta(iuRtState.activeInlineEdit);
  const metaEl = doc.querySelector('[data-ag-inline-meta]');
  const filesEl = doc.querySelector('[data-ag-inline-files]');
  assert.ok(metaEl.querySelector('button[data-ag-revert-files-switch][aria-checked="true"]'));
  assert.match(metaEl.textContent, /Revert 2 files/);
  assert.match(metaEl.textContent, /Keep mentions/);
  assert.match(metaEl.textContent, /Keep attachments/);
  assert.equal(filesEl.querySelector('img'), null, 'filename XSS must stay text node, not HTML element');
  const chips = Array.from(filesEl.querySelectorAll('.ag-claude-inline-file-chip')).map(n => n.textContent);
  assert.deepEqual(chips, [xssFile, 'README.md']);
  inlineUndo.dispose();
  const root = doc.getElementById('ag-claude-projects-view');
  const mkIcon = d => strokeSvg(13, ['M3 3h10v10H3z'], {}, '0 0 16 16', d);
  const workspace = createProjectWorkspaceUi({
    L, pState: { projectsViewEl: root }, getActiveCascadeId: () => '',
    ICONS: { SVG_PROJ_FOLDER_OPEN: mkIcon, SVG_PROJ_CHEVRON: mkIcon },
  }, { formatProjectTimeAgo: () => '1m' });
  const xssLabel = '<script>window.__xss=1</script>';
  workspace.read({
    sidebarProjects: { projects: [{ id: 'p1', name: xssLabel }] },
    trajectorySummaries: { summaries: { c1: { projectId: 'p1', summary: xssFile } } },
  }, []);
  workspace.mount(root);
  workspace.refresh();
  assert.equal(root.dataset.agProjView, 'hub');
  assert.equal(root.querySelector('script, img'), null);
  root.querySelector('[data-view="queue"]').click();
  assert.equal(root.querySelector('.ag-proj-title').textContent, xssFile);
  root.querySelector('[data-view="machines"]').click();
  const project = root.querySelector('[data-ag-proj-id="p1"]');
  assert.equal(project.querySelector('.ag-proj-toggle').title, xssLabel);
  assert.ok(project.querySelector('.ag-proj-toggle svg'));
  assert.equal(root.querySelector('script, img'), null);
  workspace.reset();
  const cust = createCustomizationsModule({
    FEAT: { customizations: true, i18n: false }, L, FILE_MANAGER_ZH: '访达', FILE_MANAGER_EN: 'Finder',
    state: { disposed: false, projectsModalState: null, projectsModalEl: null }, hooks: {}
  });
  cust.syncCustomizationsEnhancement();
  const catBar = doc.getElementById('ag-cust-cat-bar');
  assert.ok(catBar, '#ag-cust-cat-bar mounted');
  const tabs = Array.from(catBar.querySelectorAll('[data-ag-cust-cat]')).map(b => b.getAttribute('data-ag-cust-cat'));
  assert.deepEqual(tabs, ['all', 'skills', 'agents']);
  assert.equal(catBar.querySelector('[data-ag-cust-cat="all"]').getAttribute('data-active'), 'true');
  assert.equal(doc.querySelector('[data-ag-cust-sec="skills"]').hasAttribute('data-ag-cust-hidden'), false);
  assert.equal(doc.querySelector('[data-ag-cust-sec="agents"]').hasAttribute('data-ag-cust-hidden'), false);
  assert.ok(doc.querySelector('#ag-cust-skill-actions #ag-cust-add-skill-btn svg'), 'skill action Pure-DOM SVG');
  assert.ok(doc.querySelector('#ag-cust-agent-actions #ag-cust-add-agent-btn svg'), 'agent action Pure-DOM SVG');
  catBar.querySelector('[data-ag-cust-cat="skills"]').click();
  assert.equal(doc.querySelector('[data-ag-cust-sec="skills"]').hasAttribute('data-ag-cust-hidden'), false);
  assert.equal(doc.querySelector('[data-ag-cust-sec="agents"]').getAttribute('data-ag-cust-hidden'), '1');
  catBar.querySelector('[data-ag-cust-cat="agents"]').click();
  assert.equal(doc.querySelector('[data-ag-cust-sec="skills"]').getAttribute('data-ag-cust-hidden'), '1');
  assert.equal(doc.querySelector('[data-ag-cust-sec="agents"]').hasAttribute('data-ag-cust-hidden'), false);
  cust.dispose();
  assert.equal(doc.getElementById('ag-cust-cat-bar'), null);
  const settingsHost = createSettingsHostModule({
    FEAT: { i18n: false }, L, state: { disposed: false, settingsPaneOpen: false }, syncAttrTargetSet: () => {},
    setLeafText: (el, s) => { if (el) el.textContent = String(s); }
  });
  settingsHost.reconcileSettingsPanel();
  const navBtn = doc.querySelector('#ag-claude-ux-settings-nav [data-testid="settings-nav-item-ClaudeUX"]');
  assert.ok(navBtn, 'settings nav button mounted via Pure-DOM');
  assert.equal(navBtn.textContent, 'AGY Studio');
  assert.equal(navBtn.getAttribute('aria-label'), 'AGY Studio Settings');
  const sb = doc.querySelector('[data-testid="settings-sidebar"]');
  assert.ok(sb.querySelector('#ag-settings-stats-toggle svg'), 'Stats toggle chevron rendered as Pure-DOM SVG');
  assert.ok(sb.querySelectorAll('.ag-settings-subhdr-chev svg').length >= 2, 'Stats subheader chevrons rendered as Pure-DOM SVGs');
  settingsHost.detachSettingsPanel();
  assert.equal(doc.getElementById('ag-claude-ux-settings-nav'), null);
});

test('desktop pure-dom: openCustomizationsCategory("mcp") navigates from browse to installed MCP section', async t => {
  const { createCustomizationsModule } = await import('../../desktop/modules/customizations.mjs');
  const dom = new JSDOM(`<!doctype html><html><body><div id="cust-scroll"><div class="sticky"><div>
    <input data-testid="customizations-search" value="" /><a data-testid="plugins-tab-installed" aria-current="false">Installed</a>
    <a data-testid="plugins-tab-browse" aria-current="page">Browse</a></div></div><div id="cust-body">
    <section><div><h3>Skills &amp; Rules</h3><span data-testid="customization-section-count">4</span><button data-testid="skills-rules-filter" type="button">Filter</button></div></section>
    <section><div><h3>MCP Servers</h3><span data-testid="customization-section-count">2</span><button data-testid="add-mcp-button" type="button">+</button></div></section>
    </div></div></body></html>`, { url: 'http://127.0.0.1/customizations/browse' });
  setupDom(t, dom);
  const doc = dom.window.document;
  const inst = doc.querySelector('[data-testid="plugins-tab-installed"]');
  const browse = doc.querySelector('[data-testid="plugins-tab-browse"]');
  inst.addEventListener('click', () => { inst.setAttribute('aria-current', 'page'); browse.setAttribute('aria-current', 'false'); });
  const cust = createCustomizationsModule({
    FEAT: { customizations: true, i18n: false }, L: (_zh, en) => en, FILE_MANAGER_ZH: '访达', FILE_MANAGER_EN: 'Finder',
    state: { disposed: false, projectsModalState: null, projectsModalEl: null }, hooks: {},
  });
  cust.openCustomizationsCategory('mcp');
  await new Promise(r => setTimeout(r, 40));
  assert.equal(doc.querySelector('#ag-cust-cat-bar [data-ag-cust-cat="mcp"]')?.getAttribute('data-active'), 'true');
  assert.equal(doc.querySelector('[data-ag-cust-sec="mcp"]')?.hasAttribute('data-ag-cust-hidden'), false);
  assert.equal(doc.querySelector('[data-ag-cust-sec="skills"]')?.getAttribute('data-ag-cust-hidden'), '1');

  // Incremental mount: Skills arrives before MCP section mounts
  const mcpSec = doc.querySelector('section[data-ag-cust-sec="mcp"]');
  mcpSec.remove();
  cust.openCustomizationsCategory('mcp');
  await new Promise(r => setTimeout(r, 25));
  assert.equal(doc.querySelector('#ag-cust-cat-bar [data-ag-cust-cat="skills"]')?.getAttribute('data-active'), 'false');
  doc.getElementById('cust-body').appendChild(mcpSec);
  await new Promise(r => setTimeout(r, 120));
  assert.equal(doc.querySelector('#ag-cust-cat-bar [data-ag-cust-cat="mcp"]')?.getAttribute('data-active'), 'true');
  assert.equal(doc.querySelector('[data-ag-cust-sec="mcp"]')?.hasAttribute('data-ag-cust-hidden'), false);
  assert.equal(doc.querySelector('[data-ag-cust-sec="skills"]')?.getAttribute('data-ag-cust-hidden'), '1');
  cust.dispose();
});

test('desktop perf: i18n.mjs batches bursts into rAF/throttled flush, fast-skips prose/code & cleans up on dispose()', async t => {
  const { createI18nModule } = await import('../../desktop/modules/i18n.mjs');
  const dom = new JSDOM(`<!doctype html><html><body> <div id="ui-host"><button id="b0">Settings</button></div> <div class="prose"><span id="prose-s">Settings</span></div>
    <pre><code id="code-s">Settings</code></pre> <div data-ag-i18n-ignore="1"><span id="ign-s">Settings</span></div> </body></html>`, { url: 'http://127.0.0.1/c/i18n-batch-1' });
  setupDom(t, dom);
  const rafQueue = new Map(); let nextRafId = 1; const cancelledRafs = [];
  const origDateNow = Date.now; let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  globalThis.requestAnimationFrame = cb => { const id = nextRafId++; rafQueue.set(id, cb); return id; };
  globalThis.cancelAnimationFrame = id => { cancelledRafs.push(id); rafQueue.delete(id); };
  const pendingTimers = new Map(); let nextTimerId = 1; const cancelledTimers = [];
  try {
    const doc = dom.window.document;
    dom.window.__ag_i18n_dict = { Settings: '设置', Files: '文件', Terminal: '终端' };
    let legacyDisconnected = 0;
    dom.window.__ag_i18n_observer = { disconnect() { legacyDisconnected += 1; } };
    const rtState = { disposed: false };
    const i18n = createI18nModule({
      FEAT: { i18n: true }, state: rtState, docRoot: doc.documentElement, frame: cb => globalThis.requestAnimationFrame(cb),
      later: cb => { const id = nextTimerId++; pendingTimers.set(id, cb); return id; },
      cancelLater: id => { cancelledTimers.push(id); pendingTimers.delete(id); }
    });
    const { createMagaKernel } = await import('../../desktop/core/kernel.mjs');
    const kernel = createMagaKernel({ onMutations: i18n.handleMutations });
    kernel.start(); i18n.applyUiI18nState(true);
    assert.equal(legacyDisconnected, 1, 'legacy observer disconnected on enable');
    assert.equal(doc.getElementById('b0').textContent, '设置');
    assert.equal(doc.getElementById('prose-s').textContent, 'Settings', 'prose subtree fast-ignored');
    assert.equal(doc.getElementById('code-s').textContent, 'Settings', 'code subtree fast-ignored');
    assert.equal(doc.getElementById('ign-s').textContent, 'Settings', 'data-ag-i18n-ignore fast-ignored');
    const host = doc.getElementById('ui-host'); const added = [];
    for (let i = 0; i < 10; i += 1) {
      const btn = doc.createElement('button');
      btn.textContent = i % 2 === 0 ? 'Files' : 'Terminal'; host.appendChild(btn);
      added.push(btn);
    }
    const proseExtra = doc.createElement('span');
    proseExtra.textContent = 'Files'; doc.querySelector('.prose').appendChild(proseExtra);
    await Promise.resolve(); await Promise.resolve();
    assert.equal(rafQueue.size, 1, 'bulk burst mutations coalesce into a single rAF flush');
    assert.equal(added[0].textContent, 'Files', 'bulk burst does not translate synchronously inside MutationObserver callback');
    for (const [id, cb] of [...rafQueue.entries()]) { rafQueue.delete(id); cb(); }
    assert.deepEqual(added.map(b => b.textContent), Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? '文件' : '终端')), 'single batched rAF flush translates all dirty UI roots');
    assert.equal(proseExtra.textContent, 'Files', 'prose mutation stays untranslated');
    const quick1 = doc.createElement('button');
    quick1.textContent = 'Settings'; host.appendChild(quick1); await Promise.resolve();
    assert.equal(quick1.textContent, '设置', 'leading-edge small UI mount translates in microtask with zero flash');
    const quick2 = doc.createElement('button');
    quick2.textContent = 'Files'; host.appendChild(quick2); await Promise.resolve();
    assert.equal(quick2.textContent, '文件', 'second small UI update stays within zero-flash budget');
    const throttledBtn = doc.createElement('button');
    throttledBtn.textContent = 'Settings'; host.appendChild(throttledBtn);
    await Promise.resolve(); await Promise.resolve();
    assert.equal(rafQueue.size, 0, 'sustained burst within 60ms gap throttles via timer, not immediate rAF');
    assert.equal(pendingTimers.size, 1, 'throttled timer scheduled');
    rtState.disposed = true; kernel.dispose(); i18n.dispose();
    assert.equal(cancelledTimers.length, 1, 'dispose cancels pending flush timer');
    assert.equal(pendingTimers.size, 0);
    assert.equal(throttledBtn.textContent, 'Settings', 'cancelled flush does not mutate DOM after dispose');
    const postBtn = doc.createElement('button');
    postBtn.textContent = 'Files'; host.appendChild(postBtn); await Promise.resolve();
    assert.equal(rafQueue.size, 0); assert.equal(pendingTimers.size, 0);
    assert.equal(postBtn.textContent, 'Files');
  } finally { Date.now = origDateNow; }
});

test('desktop perf: desktop/core/dom.mjs disposes and cleanly rebinds window resize listener for isRowFlexParent', async t => {
  const { isRowFlexParent, disposeRowFlexCache } = await import('../../desktop/core/dom.mjs');
  const dom = new JSDOM('<!doctype html><html><body><div id="row"></div></body></html>', { url: 'http://127.0.0.1/' });
  setupDom(t, dom);
  try {
    disposeRowFlexCache();
    const added = []; const removed = [];
    const origAdd = dom.window.addEventListener.bind(dom.window);
    const origRemove = dom.window.removeEventListener.bind(dom.window);
    dom.window.addEventListener = (type, fn, opts) => { if (type === 'resize') added.push(fn); return origAdd(type, fn, opts); };
    dom.window.removeEventListener = (type, fn, opts) => { if (type === 'resize') removed.push(fn); return origRemove(type, fn, opts); };
    let styleCalls = 0; let curDir = 'row';
    dom.window.getComputedStyle = () => { styleCalls += 1; return { display: 'flex', flexDirection: curDir }; };
    const el = dom.window.document.getElementById('row');
    assert.equal(isRowFlexParent(el), true);
    assert.equal(isRowFlexParent(el), true, 'memoized hit avoids repeat getComputedStyle');
    assert.equal(styleCalls, 1); assert.equal(added.length, 1, 'single resize listener bound');
    assert.equal(typeof dom.window.__agyRowFlexResizeCleanup, 'function');
    curDir = 'column'; dom.window.dispatchEvent(new dom.window.Event('resize'));
    assert.equal(isRowFlexParent(el), false); assert.equal(styleCalls, 2);
    disposeRowFlexCache();
    assert.equal(removed.length, 1);
    assert.equal(removed[0], added[0], 'removed exact bound resize handler');
    assert.equal(dom.window.__agyRowFlexResizeCleanup, undefined);
    curDir = 'row';
    assert.equal(isRowFlexParent(el), true); assert.equal(added.length, 2);
    disposeRowFlexCache();
    assert.equal(removed.length, 2); assert.equal(removed[1], added[1]);
  } finally { disposeRowFlexCache(); }
});

test('desktop perf: step-stream.mjs dirty-turn fast-path caches settled turns while preserving active turn protection', async t => {
  const { createStepStreamModule } = await import('../../desktop/modules/step-stream.mjs');
  const dom = new JSDOM(`<!doctype html><html><body> <div id="pane"> <div id="turns"></div> <div id="antigravity.agentSidePanelInputBox">
    <button type="button" data-testid="input-cancel-button">Stop</button> </div> </div> </body></html>`, { url: 'http://127.0.0.1/c/step-stream-fastpath-1' });
  setupDom(t, dom);
  const doc = dom.window.document; const turnsHost = doc.getElementById('turns');
  const makeTurn = (idx, { pureTools = true, withActionCard = true, expanded = false } = {}) => {
    const turn = doc.createElement('div');
    turn.setAttribute('data-testid', 'agent-response'); turn.id = `turn-${idx}`;
    const workedWrap = doc.createElement('div'); const workedBtn = doc.createElement('button');
    workedBtn.type = 'button'; workedBtn.setAttribute('data-testid', 'worked-for-collapsible');
    workedBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    workedBtn.textContent = `Thought for ${idx + 1}s`;
    let clicks = 0;
    workedBtn.addEventListener('click', () => {
      clicks += 1;
      const cur = workedBtn.getAttribute('aria-expanded') === 'true';
      workedBtn.setAttribute('aria-expanded', cur ? 'false' : 'true');
    });
    workedBtn._getClicks = () => clicks;
    const panel = doc.createElement('div'); const stepRows = doc.createElement('div');
    stepRows.setAttribute('data-step-rows', 'true');
    if (pureTools) {
      const tg = doc.createElement('button');
      tg.type = 'button'; tg.setAttribute('data-testid', 'tool-group-collapsible');
      tg.setAttribute('aria-expanded', 'false'); tg.textContent = 'Analyzed 2 files';
      stepRows.appendChild(tg);
    } else {
      const md = doc.createElement('div');
      md.setAttribute('data-markdown-root', 'true');
      md.textContent = 'Detailed prose explanation for turn ' + idx; stepRows.appendChild(md);
    }
    panel.appendChild(stepRows); workedWrap.appendChild(workedBtn);
    workedWrap.appendChild(panel); turn.appendChild(workedWrap);
    if (withActionCard) {
      const cardWrap = doc.createElement('div');
      cardWrap.className = 'rounded-md border';
      const cardBtn = doc.createElement('button');
      cardBtn.type = 'button'; cardBtn.className = 'rounded-md border';
      cardBtn.textContent = 'Ran npm test · Exited with code 0'; cardWrap.appendChild(cardBtn);
      turn.appendChild(cardWrap);
    }
    turnsHost.appendChild(turn);
    return { turn, workedBtn, panel, stepRows };
  };
  const turns = [
    makeTurn(0, { pureTools: true, expanded: true }), makeTurn(1, { pureTools: true, expanded: true }), makeTurn(2, { pureTools: true, expanded: true }),
    makeTurn(3, { pureTools: true, expanded: true }), makeTurn(4, { pureTools: true, expanded: true }), makeTurn(5, { pureTools: true, expanded: true })
  ];
  const trackedSets = new Map();
  const syncAttrTargetSet = (attr, nextSet) => {
    const prev = trackedSets.get(attr) || new Set();
    for (const el of prev) if (!nextSet.has(el)) el.removeAttribute(attr);
    for (const el of nextSet) el.setAttribute(attr, '1');
    trackedSets.set(attr, new Set(nextSet));
  };
  const rtState = { disposed: false };
  const stepStream = createStepStreamModule({
    FEAT: { stepUnfold: true, codeFold: false, i18n: false }, L: (_zh, en) => en, state: rtState, frame: fn => fn(), later: fn => setTimeout(fn, 0),
    setLeafText: (el, s) => { if (el) el.textContent = String(s ?? ''); }, syncAttrTargetSet
  });
  stepStream.sync();
  assert.equal(turns[0].stepRows.getAttribute('data-maga-has-tools'), '1');
  assert.equal(turns[0].workedBtn.getAttribute('aria-expanded'), 'false', 'settled pure-tool turn compresses');
  assert.equal(turns[5].workedBtn.getAttribute('aria-expanded'), 'true', 'active generating last turn stays expanded & protected');
  assert.ok(turns[0].turn.querySelector('[data-maga-action-card="1"]'), 'action card tagged on settled turn');
  let settledStepRowQueries = 0;
  const origRowQs = turns[0].stepRows.querySelector.bind(turns[0].stepRows);
  turns[0].stepRows.querySelector = (...args) => { settledStepRowQueries += 1; return origRowQs(...args); };
  let settledTurnQsAll = 0;
  const origTurnQsAll = turns[0].turn.querySelectorAll.bind(turns[0].turn);
  turns[0].turn.querySelectorAll = (...args) => { settledTurnQsAll += 1; return origTurnQsAll(...args); };
  stepStream.sync();
  assert.equal(settledStepRowQueries, 0, 'settled non-tail step-rows hits hasToolsRowCache');
  assert.equal(settledTurnQsAll, 0, 'settled non-tail turn hits settledTurnActionCache');
  assert.equal(turns[0].stepRows.getAttribute('data-maga-has-tools'), '1', 'cached attribute preserved');
  assert.ok(turns[0].turn.querySelector('[data-maga-action-card="1"]'), 'cached action card preserved');
  assert.equal(turns[5].workedBtn.getAttribute('aria-expanded'), 'true', 'active turn remains protected across scans');
  doc.querySelector('button[data-testid="input-cancel-button"]').remove(); stepStream.sync();
  assert.equal(turns[5].workedBtn.getAttribute('aria-expanded'), 'false', 'completed turn compresses once generation ends');
  rtState.disposed = true; stepStream.dispose();
});

test('desktop perf: step-stream.mjs split-pane tail, nested step-index tools, ephemeral-tool-status panel & streaming wrapper-div code block caches', async t => {
  const { createStepStreamModule } = await import('../../desktop/modules/step-stream.mjs');
  const dom = new JSDOM(`<!doctype html><html><body> <div id="split-root"> <div id="pane-left" data-testid="conversation-view">
    <div data-testid="autoscroll-viewport" id="vp-left"></div> <div id="antigravity.agentSidePanelInputBox">
    <button type="button" data-testid="input-cancel-button">Stop Left</button> </div> </div> <div id="pane-right" data-testid="conversation-view">
    <div data-testid="autoscroll-viewport" id="vp-right"></div> <div id="antigravity.agentSidePanelInputBox"></div> </div> </div> <div id="code-wrap">
    <div class="min-h-7 border-b"><span>js</span><div class="actions"><button type="button">Copy</button></div></div>
    <div class="p-3"><div class="code-block"><div id="code-inner-wrap"></div></div></div> </div> </body></html>`, { url: 'http://127.0.0.1/c/split-cache-regression-1' });
  setupDom(t, dom);
  const doc = dom.window.document; const vpLeft = doc.getElementById('vp-left');
  const vpRight = doc.getElementById('vp-right');
  const appendTurn = (vp, id, { withTool = false, workedExpanded = false, withNestedCard = false } = {}) => {
    const turn = doc.createElement('div');
    turn.setAttribute('data-testid', 'agent-response'); turn.id = id;
    const wrap = doc.createElement('div'); const workedBtn = doc.createElement('button');
    workedBtn.type = 'button'; workedBtn.setAttribute('data-testid', 'worked-for-collapsible');
    workedBtn.setAttribute('aria-expanded', workedExpanded ? 'true' : 'false');
    workedBtn.textContent = 'Thought for 2s';
    workedBtn.addEventListener('click', () => { workedBtn.setAttribute('aria-expanded', workedBtn.getAttribute('aria-expanded') === 'true' ? 'false' : 'true'); });
    const panel = doc.createElement('div'); const innerPanel = doc.createElement('div');
    const stepRows = doc.createElement('div');
    stepRows.setAttribute('data-step-rows', 'true');
    const stepIdx = doc.createElement('div');
    stepIdx.setAttribute('data-step-index', '0');
    const stepBox = doc.createElement('div'); const stepInner = doc.createElement('div');
    if (withTool) {
      const tg = doc.createElement('button');
      tg.type = 'button'; tg.setAttribute('data-testid', 'tool-group-collapsible');
      tg.setAttribute('aria-expanded', 'false'); tg.textContent = 'Analyzed 1 file';
      stepInner.appendChild(tg);
    }
    stepBox.appendChild(stepInner); stepIdx.appendChild(stepBox); stepRows.appendChild(stepIdx);
    innerPanel.appendChild(stepRows); panel.appendChild(innerPanel);
    wrap.appendChild(workedBtn); wrap.appendChild(panel); turn.appendChild(wrap);
    const cardHost = doc.createElement('div');
    cardHost.className = 'card-host';
    if (withNestedCard) {
      const c = doc.createElement('div');
      c.setAttribute('role', 'button'); c.className = 'rounded-md border';
      c.textContent = 'Ran npm test · Exited with code 0'; cardHost.appendChild(c);
    }
    turn.appendChild(cardHost); vp.appendChild(turn);
    return { turn, workedBtn, panel, innerPanel, stepRows, stepInner, cardHost };
  };
  const L0 = appendTurn(vpLeft, 'L0', { withTool: false, workedExpanded: true });
  const L1 = appendTurn(vpLeft, 'L1', { withTool: true, workedExpanded: true });
  const L2 = appendTurn(vpLeft, 'L2', { withTool: true, workedExpanded: true });
  const L3 = appendTurn(vpLeft, 'L3', { withTool: true, workedExpanded: true });
  appendTurn(vpRight, 'R0', { withTool: true, workedExpanded: true });
  appendTurn(vpRight, 'R1', { withTool: true, workedExpanded: true });
  appendTurn(vpRight, 'R2', { withTool: true, workedExpanded: true });
  appendTurn(vpRight, 'R3', { withTool: true, workedExpanded: true });
  const codeInner = doc.getElementById('code-inner-wrap');
  const appendCodeLines = (start, count) => {
    for (let i = start; i < start + count; i += 1) {
      const ln = doc.createElement('div');
      ln.className = 'code-line'; ln.textContent = `const line_${i} = ${i};`;
      codeInner.appendChild(ln);
    }
  };
  appendCodeLines(0, 5);
  const trackedSets = new Map();
  const syncAttrTargetSet = (attr, nextSet) => {
    const prev = trackedSets.get(attr) || new Set();
    for (const el of prev) if (!nextSet.has(el)) el.removeAttribute(attr);
    for (const el of nextSet) el.setAttribute(attr, '1');
    trackedSets.set(attr, new Set(nextSet));
  };
  const rtState = { disposed: false };
  const stepStream = createStepStreamModule({
    FEAT: { stepUnfold: true, codeFold: true, runningTimer: true, i18n: false }, L: (_zh, en) => en, state: rtState, frame: fn => fn(),
    later: fn => setTimeout(fn, 0), setLeafText: (el, s) => { if (el) el.textContent = String(s ?? ''); }, syncAttrTargetSet
  });
  stepStream.sync();
  assert.equal(L0.stepRows.hasAttribute('data-maga-has-tools'), false, 'L0 starts without tools');
  assert.equal(L1.workedBtn.getAttribute('aria-expanded'), 'false', 'settled L1 pure-tool block compresses');
  assert.equal(L3.workedBtn.getAttribute('aria-expanded'), 'true', 'left-pane active turn L3 protected despite right pane');
  assert.equal(doc.getElementById('code-wrap').hasAttribute('data-ag-code-long'), false, '5-line wrapper-div code block stays unfolded');
  const streamedCard = doc.createElement('div');
  streamedCard.setAttribute('role', 'button'); streamedCard.className = 'rounded-md border';
  streamedCard.textContent = 'Running vitest · left pane';
  L3.cardHost.appendChild(streamedCard);
  const nestedTool = doc.createElement('div');
  nestedTool.setAttribute('role', 'button');
  nestedTool.setAttribute('aria-expanded', 'false');
  nestedTool.textContent = 'Ran git status'; L0.stepInner.appendChild(nestedTool);
  const eph = doc.createElement('div');
  eph.setAttribute('data-testid', 'ephemeral-tool-status');
  eph.textContent = 'Running background check…'; L1.innerPanel.appendChild(eph);
  appendCodeLines(5, 40); stepStream.sync();
  assert.equal(streamedCard.getAttribute('data-maga-action-card'), '1', 'left split-pane active turn picks up newly streamed div[role="button"] card');
  assert.equal(L0.stepRows.getAttribute('data-maga-has-tools'), '1', 'nested tool mount inside existing [data-step-index] flips data-maga-has-tools to 1');
  assert.equal(L1.workedBtn.getAttribute('aria-expanded'), 'true', 'ephemeral-tool-status inside single-child panel re-opens L1 instead of freezing in settledWorkedCache');
  assert.equal(doc.getElementById('code-wrap').getAttribute('data-ag-code-long'), 'true', 'streaming wrapper-div code block crossing 40 lines updates getCodeBlockMetrics and folds');
  assert.equal(doc.getElementById('code-wrap').getAttribute('data-ag-code-collapsed'), 'true');
  rtState.disposed = true; stepStream.dispose();
});
