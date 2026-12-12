import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { makeTempDir } from '../helpers/tmp.mjs';
import { createCodexInbox } from '../../remote/gateway/codex-inbox.mjs';
import { createInboxHistory } from '../../remote/gateway/inbox-history.mjs';
import { createWsRpcRouter } from '../../remote/gateway/ws-router.mjs';
import { renderCodexInboxListView } from '../../remote/pwa/src/codex-inbox-card.mjs';
import { historyForInbox, invalidateHistory } from '../../remote/pwa/src/inbox-history.mjs';
import { computeRemoteInboxBadgeCount, renderDecisionInboxView } from '../../remote/pwa/src/inbox-view.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const INBOX_CID = '11111111-1111-4111-8111-111111111111';
const INBOX_WAITING_HASH = '0123456789abcdef';
const INBOX_QUESTION = {
  cid: INBOX_CID,
  kind: 'question',
  id: 'question:' + INBOX_CID + ':' + INBOX_WAITING_HASH,
  title: '选择颜色',
  meta: { projectId: 'a' },
  summary: '选哪个？',
};

function createInboxFixture(t) {
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inbox-test-'));
  let time = 1700000000000;
  const now = () => time;
  const open = () => createInboxHistory({ remoteDir, now });
  let history = open();
  t.after(() => { history.close(); fs.rmSync(remoteDir, { recursive: true, force: true }); });
  return { remoteDir, now, advance: (ms) => { time += ms; }, get db() { return history; }, restart() { history.close(); history = open(); } };
}

function withDomGlobals(dom, fn) {
  const keys = [
    'window',
    'document',
    'location',
    'navigator',
    'localStorage',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'CustomEvent',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
  ];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) {
    const v = dom.window[k];
    if (v !== undefined) {
      const val =
        typeof v === 'function' && (k === 'requestAnimationFrame' || k === 'cancelAnimationFrame')
          ? v.bind(dom.window)
          : v;
      Object.defineProperty(globalThis, k, {
        value: val,
        configurable: true,
        writable: true,
      });
    }
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const k of keys) {
        const desc = prev.get(k);
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete globalThis[k];
      }
      dom.window.close();
    });
}

function pbVarint(n) {
  const out = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}
const pbInt = (fn, n) => Buffer.concat([pbVarint((fn << 3) | 0), pbVarint(n)]);
const pbBytes = (fn, buf) => Buffer.concat([pbVarint((fn << 3) | 2), pbVarint(buf.length), buf]);
const pbStr = (fn, str) => pbBytes(fn, Buffer.from(str, 'utf8'));

function makeGenBlob({ uncached = 800, output = 120, cacheRead = 2000, model = 'Gemini 4 Neon', responseId = 'r1', epochSec = 1700000000 } = {}) {
  const usage = Buffer.concat([
    pbInt(2, uncached),
    pbInt(3, output),
    pbInt(5, cacheRead),
    pbInt(6, 1),
    pbStr(11, responseId),
  ]);
  const chatStart = Buffer.concat([pbBytes(4, pbInt(1, epochSec)), pbBytes(10, pbInt(4, 200000))]);
  const chat = Buffer.concat([
    pbBytes(4, usage),
    pbBytes(9, chatStart),
    pbBytes(11, pbInt(1, 1)),
    pbBytes(12, pbInt(1, 1)),
    pbStr(21, model),
  ]);
  return pbBytes(1, chat);
}

function makeToolMetaBlob(name, argsObj) {
  const tc = Buffer.concat([pbStr(1, 'tc-1'), pbStr(2, name), pbStr(3, JSON.stringify(argsObj))]);
  return pbBytes(4, tc);
}

function makePlannerToolPayloadBlob(name, argsObj) {
  const tc = Buffer.concat([pbStr(1, 'tc-p'), pbStr(2, name), pbStr(3, JSON.stringify(argsObj))]);
  const m20 = pbBytes(7, tc);
  return pbBytes(20, m20);
}

test('prefs-schema, studio-prefs & settings views expose collapseToolDetails and stepPlanDockEnabled', async () => {
  const { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'shared', 'prefs-schema.mjs')).href
  );
  const { createStudioPrefsRuntime } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'modules', 'studio-prefs.mjs')).href
  );
  const { renderL2Stream } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'modules', 'settings', 'views.mjs')).href
  );

  assert.equal(DEFAULT_STUDIO_PREFS.collapseToolDetails, true);
  assert.equal(DEFAULT_STUDIO_PREFS.stepPlanDockEnabled, true);

  const offPrefs = sanitizeStudioPrefs({ collapseToolDetails: false, stepPlanDockEnabled: false });
  assert.equal(offPrefs.collapseToolDetails, false);
  assert.equal(offPrefs.stepPlanDockEnabled, false);

  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  await withDomGlobals(dom, async () => {
    const rt = createStudioPrefsRuntime({
      initialPrefs: DEFAULT_STUDIO_PREFS,
      defaultPrefs: DEFAULT_STUDIO_PREFS,
    });
    assert.equal(dom.window.document.documentElement.hasAttribute('data-agy-collapse-tool-details'), false);

    rt.patch({ collapseToolDetails: false }, { skipDaemon: true });
    assert.equal(dom.window.document.documentElement.getAttribute('data-agy-collapse-tool-details'), '0');

    rt.patch({ collapseToolDetails: true }, { skipDaemon: true });
    assert.equal(dom.window.document.documentElement.hasAttribute('data-agy-collapse-tool-details'), false);

    const streamCard = renderL2Stream(rt.get(), { modules: {} }, { studioPrefs: rt, L: (zh) => zh });
    assert.ok(streamCard.querySelector('[data-ms-key="collapseToolDetails"]'));
    assert.ok(streamCard.querySelector('[data-ms-key="stepPlanDockEnabled"]'));
    rt.dispose();
  });
});

test('step-stream auto-collapses running tool-group-collapsible without ghost flash while honoring user clicks & WAITING approvals', async () => {
  const { createStepStreamModule } = await import(
    pathToFileURL(path.join(REPO, 'user', 'src', 'modules', 'step-stream.mjs')).href
  );

  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="antigravity.agentSidePanelInputBox"></div>
      <div data-testid="agent-response">
        <div class="relative" id="tg-wrap">
          <button type="button" id="tg-btn" data-testid="tool-group-collapsible" aria-expanded="true">正在运行检查</button>
          <div id="tg-panel"><div>tool step 1</div></div>
        </div>
      </div>
    </body></html>`,
    { url: 'http://127.0.0.1/' }
  );

  await withDomGlobals(dom, async () => {
    const doc = dom.window.document;
    dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({
      width: 320,
      height: 120,
      top: 0,
      left: 0,
      right: 320,
      bottom: 120,
    });
    const btn = doc.getElementById('tg-btn');
    const panel = doc.getElementById('tg-panel');
    let trustedToggle = false;
    let clicks = 0;

    btn.addEventListener('click', () => {
      clicks += 1;
      const cur = btn.getAttribute('aria-expanded') === 'true';
      btn.setAttribute('aria-expanded', cur ? 'false' : 'true');
      if (cur && panel.parentElement) panel.remove();
      else if (!cur && !panel.parentElement) btn.insertAdjacentElement('afterend', panel);
    });

    const rt = {
      FEAT: {
        i18n: true,
        stepUnfold: false,
        collapseAnim: true,
        runningTimer: false,
        codeFold: false,
      },
      L: (zh) => zh,
      frame: (fn) => setTimeout(fn, 0),
      state: { disposed: false },
      setLeafText: (el, txt) => {
        if (el) el.textContent = txt;
      },
      syncAttrTargetSet: () => {},
      isTrustedClick: () => trustedToggle,
    };

    const mod = createStepStreamModule(rt);

    // 1. Initial sync auto-collapses without spawning .ag-collapse-ghost
    mod.sync();
    assert.equal(btn.getAttribute('aria-expanded'), 'false');
    assert.equal(clicks, 1);
    assert.equal(doc.querySelectorAll('.ag-collapse-ghost').length, 0);

    // Simulate aria-expanded="false" mutation event after programmatic click
    mod.handleAriaExpandedMutation(btn);
    assert.equal(doc.querySelectorAll('.ag-collapse-ghost').length, 0);

    // 2. React re-opening via aria-expanded="true" (e.g. M2 isActive bounce) gets collapsed again
    btn.setAttribute('aria-expanded', 'true');
    btn.insertAdjacentElement('afterend', panel);
    mod.handleAriaExpandedMutation(btn);
    assert.equal(btn.getAttribute('aria-expanded'), 'false');
    assert.equal(doc.querySelectorAll('.ag-collapse-ghost').length, 0);

    // 3. Trusted user click expands and stays open across sync()
    trustedToggle = true;
    btn.click();
    trustedToggle = false;
    assert.equal(btn.getAttribute('aria-expanded'), 'true');
    mod.sync();
    assert.equal(btn.getAttribute('aria-expanded'), 'true');

    // 4. Trusted user click closes and emits normal collapse ghost when collapseAnim=true
    trustedToggle = true;
    btn.click();
    trustedToggle = false;
    assert.equal(btn.getAttribute('aria-expanded'), 'false');
    mod.handleAriaExpandedMutation(btn);
    assert.equal(doc.querySelectorAll('.ag-collapse-ghost').length, 1);
    doc.querySelectorAll('.ag-collapse-ghost').forEach((g) => g.remove());

    // 5. WAITING step in React Fiber (status === 9) stays open
    const waitWrap = doc.createElement('div');
    waitWrap.className = 'relative';
    const waitBtn = doc.createElement('button');
    waitBtn.type = 'button';
    waitBtn.setAttribute('data-testid', 'tool-group-collapsible');
    waitBtn.setAttribute('aria-expanded', 'true');
    waitBtn.__reactFiber$test = {
      return: {
        return: {
          memoizedProps: { steps: [{ status: 9 }] },
        },
      },
    };
    const waitPanel = doc.createElement('div');
    waitPanel.textContent = 'Run command?';
    waitWrap.append(waitBtn, waitPanel);
    doc.querySelector('[data-testid="agent-response"]').appendChild(waitWrap);

    mod.sync();
    assert.equal(waitBtn.getAttribute('aria-expanded'), 'true');

    // 5b. Active status=2 step stays open until finished, auto-collapses on DONE (status=3), and re-expands if a WAITING step arrives later
    const laterWrap = doc.createElement('div');
    laterWrap.className = 'relative';
    const laterBtn = doc.createElement('button');
    laterBtn.type = 'button';
    laterBtn.setAttribute('data-testid', 'tool-group-collapsible');
    laterBtn.setAttribute('aria-expanded', 'true');
    const laterSteps = [{ status: 2 }];
    laterBtn.__reactFiber$test = {
      return: {
        memoizedProps: { steps: laterSteps },
      },
    };
    const laterPanel = doc.createElement('div');
    laterPanel.textContent = 'Running...';
    laterBtn.addEventListener('click', () => {
      const cur = laterBtn.getAttribute('aria-expanded') === 'true';
      laterBtn.setAttribute('aria-expanded', cur ? 'false' : 'true');
    });
    laterWrap.append(laterBtn, laterPanel);
    doc.querySelector('[data-testid="agent-response"]').appendChild(laterWrap);

    mod.sync();
    assert.equal(laterBtn.getAttribute('aria-expanded'), 'true');
    laterSteps[0].status = 3;
    mod.sync();
    assert.equal(laterBtn.getAttribute('aria-expanded'), 'false');
    laterSteps.push({ status: 9 });
    mod.sync();
    assert.equal(laterBtn.getAttribute('aria-expanded'), 'true');

    // 6. DOM approval button fallback stays open even without React Fiber
    const domApproveBtn = doc.createElement('button');
    domApproveBtn.type = 'button';
    domApproveBtn.setAttribute('data-testid', 'tool-group-collapsible');
    domApproveBtn.setAttribute('aria-expanded', 'true');
    const domApprovePanel = doc.createElement('div');
    const acceptBtn = doc.createElement('button');
    acceptBtn.setAttribute('data-testid', 'accept-command');
    acceptBtn.textContent = 'Allow';
    domApprovePanel.appendChild(acceptBtn);
    const domWrap = doc.createElement('div');
    domWrap.className = 'relative';
    domWrap.append(domApproveBtn, domApprovePanel);
    doc.querySelector('[data-testid="agent-response"]').appendChild(domWrap);

    mod.sync();
    assert.equal(domApproveBtn.getAttribute('aria-expanded'), 'true');

    // 7. Disabling collapseToolDetails via DOM attribute skips auto-collapse
    doc.documentElement.setAttribute('data-agy-collapse-tool-details', '0');
    const disabledBtn = doc.createElement('button');
    disabledBtn.type = 'button';
    disabledBtn.setAttribute('data-testid', 'tool-group-collapsible');
    disabledBtn.setAttribute('aria-expanded', 'true');
    const disabledPanel = doc.createElement('div');
    disabledPanel.textContent = 'step';
    doc.body.append(disabledBtn, disabledPanel);
    mod.sync();
    assert.equal(disabledBtn.getAttribute('aria-expanded'), 'true');

    mod.dispose();
  });
});

test('parseConversationMetrics extracts latestStepPlan from SQLite (step_type 132 & 15) and tracks hasLaterUserTurn', async (t) => {
  const { parseConversationMetrics } = await import(
    pathToFileURL(path.join(REPO, 'core', 'daemon', 'metrics-db.mjs')).href
  );
  const { extractLatestStepPlanFromDisk } = await import(
    pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote', 'disk-fallback.mjs')).href
  );

  const rootDir = makeTempDir('agy-step-plan-db-', t);
  const convDir = path.join(rootDir, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });

  // Case A: step_type=132 metadata toolCall with active plan
  const cidA = 'aaaaaaaa-1111-4111-8111-111111111111';
  const dbA = new DatabaseSync(path.join(convDir, `${cidA}.db`));
  try {
    dbA.exec(
      'CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB);'
    );
    dbA.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(makeGenBlob());
    dbA.prepare('INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (0, 14, NULL, NULL)').run();
    dbA
      .prepare('INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (1, 132, ?, NULL)')
      .run(
        makeToolMetaBlob('update_steps', {
          steps: [
            { title: '检查脚本依赖', status: 'done' },
            { title: '实现核心补丁', status: 'in_progress' },
            { title: '运行测试', status: 'pending' },
          ],
        })
      );
  } finally {
    dbA.close();
  }

  const metricsA = parseConversationMetrics(cidA, convDir);
  assert.equal(metricsA.hasData, true);
  assert.ok(metricsA.latestStepPlan);
  assert.equal(metricsA.latestStepPlan.stepIdx, 1);
  assert.equal(metricsA.latestStepPlan.hasLaterUserTurn, false);
  assert.equal(metricsA.latestStepPlan.items.length, 3);
  assert.equal(metricsA.latestStepPlan.items[1].status, 'in_progress');

  const diskA = extractLatestStepPlanFromDisk(cidA, { antigravityDir: rootDir });
  assert.deepEqual(diskA, metricsA.latestStepPlan);

  // Case B: step_type=15 embedded toolCall + later step_type=14 user turn
  const cidB = 'bbbbbbbb-2222-4222-8222-222222222222';
  const dbB = new DatabaseSync(path.join(convDir, `${cidB}.db`));
  try {
    dbB.exec(
      'CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB);'
    );
    dbB.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(makeGenBlob());
    dbB
      .prepare('INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (1, 15, NULL, ?)')
      .run(makePlannerToolPayloadBlob('default_api:update_steps', { steps: [{ title: '旧计划任务', status: 'done' }] }));
    dbB.prepare('INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (2, 14, NULL, NULL)').run();
  } finally {
    dbB.close();
  }

  const metricsB = parseConversationMetrics(cidB, convDir);
  assert.ok(metricsB.latestStepPlan);
  assert.equal(metricsB.latestStepPlan.hasLaterUserTurn, true);
  assert.equal(metricsB.latestStepPlan.items[0].title, '旧计划任务');

  // Case C: DB with empty gen_metadata still surfaces latestStepPlan cleanly, and DB without update_steps omits it
  const cidC = 'cccccccc-3333-4333-8333-333333333333';
  const dbC = new DatabaseSync(path.join(convDir, `${cidC}.db`));
  try {
    dbC.exec(
      'CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB);'
    );
    dbC
      .prepare('INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (0, 132, ?, NULL)')
      .run(makeToolMetaBlob('update_steps', { steps: [{ title: '首批规划', status: 'in_progress' }] }));
  } finally {
    dbC.close();
  }

  const metricsC = parseConversationMetrics(cidC, convDir);
  assert.equal(metricsC.hasData, false);
  assert.ok(metricsC.latestStepPlan);
  assert.equal(metricsC.latestStepPlan.items[0].title, '首批规划');

  const cidD = 'dddddddd-4444-4444-8444-444444444444';
  const dbD = new DatabaseSync(path.join(convDir, `${cidD}.db`));
  try {
    dbD.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    dbD.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(makeGenBlob());
  } finally {
    dbD.close();
  }

  const metricsD = parseConversationMetrics(cidD, convDir);
  assert.equal(metricsD.latestStepPlan, undefined);
});

test('step-plan-bar deduplicates inline step-plan, docks as single-line monochrome top-eave drawer, toggles, dismisses, and isolates per conversation', async () => {
  const { STEP_PLAN_BAR_ID, buildStepPlanSummary, createStepPlanBarRuntime } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'modules', 'step-plan-bar.mjs')).href
  );

  // Superseded completed plan must hide automatically
  assert.equal(
    buildStepPlanSummary({
      stepIdx: 5,
      items: [{ title: 'Done step', status: 'done' }],
      hasLaterUserTurn: true,
    }),
    null
  );

  // Static CSS checks: deduplication rule, zero forbidden selectors/filters, and zero legacy Remote colors
  const cssSrc = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'step-plan-bar.css'), 'utf8');
  assert.match(cssSrc, /html\[data-agy-step-plan-docked="1"\][^\n]*\[data-testid="step-plan"\]/);
  assert.equal(cssSrc.includes(':has('), false);
  assert.equal(/backdrop-filter/i.test(cssSrc), false);
  for (const hex of ['#E07B53', '#C15F3C', '#2563EB', '#60A5FA']) {
    assert.equal(cssSrc.includes(hex), false, `step-plan-bar.css must not keep Remote accent ${hex}`);
  }

  const cid1 = '11111111-aaaa-4111-8111-111111111111';
  const cid2 = '22222222-bbbb-4222-8222-222222222222';
  const dom = new JSDOM(
    `<!doctype html><html data-ag-ux-lang="zh"><body>
      <div data-testid="conversation-view">
        <div data-testid="autoscroll-viewport">
          <div data-testid="step-plan"><li data-testid="step-plan-item">执行终审复核进行中</li></div>
        </div>
        <div id="input-wrap" data-testid="agent-input-box">
          <div id="agy-handoff-lineage-bar"></div>
          <div id="antigravity.agentSidePanelInputBox"></div>
        </div>
      </div>
    </body></html>`,
    { url: `http://127.0.0.1/c/${cid1}` }
  );

  await withDomGlobals(dom, async () => {
    const doc = dom.window.document;
    Object.defineProperty(doc, 'hidden', { value: false, configurable: true });
    let dockEnabled = true;
    const reqCids = [];
    dom.window.__agRequestMetrics = (cid) => reqCids.push(cid);

    const rt = createStepPlanBarRuntime({
      studioPrefs: { get: () => ({ stepPlanDockEnabled: dockEnabled }) },
    });

    const activePlan = {
      stepIdx: 10,
      hasLaterUserTurn: false,
      items: [
        { title: '修复P1与P2', status: 'done' },
        { title: '执行终审复核', status: 'in_progress' },
        { title: '合并部署推送', status: 'pending' },
        { title: '清理工作树', status: 'pending' },
      ],
    };

    dom.window.__ag_last_metrics = { cascadeId: cid1, hasData: true, latestStepPlan: activePlan };
    rt.sync();

    const bar = doc.getElementById(STEP_PLAN_BAR_ID);
    assert.ok(bar, 'step-plan-bar must mount');
    assert.equal(bar.hidden, false);
    assert.equal(bar.getAttribute('data-maga-own'), '1');
    assert.equal(bar.nextElementSibling?.id, 'agy-handoff-lineage-bar', 'must mount above handoff-lineage-bar');
    assert.equal(bar.getAttribute('data-agy-stacked'), '1', 'marks stacked when lineage bar is visible');
    assert.equal(doc.documentElement.getAttribute('data-agy-step-plan-docked'), '1');
    assert.equal(bar.getAttribute('data-expanded'), '0', 'active plan defaults to single-line collapsed');
    assert.equal(bar.querySelector('.agy-spb-body')?.hidden, true);
    assert.equal(bar.querySelector('.agy-spb-count')?.textContent, '1/4');
    assert.equal(bar.querySelector('.agy-spb-headline')?.textContent, '执行终审复核');
    assert.ok(bar.querySelector('.agy-spb-status svg'), 'status glyph uses SVG');
    assert.equal(bar.querySelector('.agy-spb-dismiss'), null);
    assert.deepEqual(reqCids, [cid1], 'initial [data-testid="step-plan"] DOM observation triggers metrics refresh even when not running');

    // Hiding lineage bar transitions top-eave drawer to non-stacked integrated state
    doc.getElementById('agy-handoff-lineage-bar').hidden = true;
    rt.sync();
    assert.equal(bar.getAttribute('data-agy-stacked'), '0');

    // Mutating [data-testid="step-plan"] DOM triggers throttled __agRequestMetrics without composer running
    doc.querySelector('[data-testid="step-plan"]').textContent = '执行终审复核完成 合并部署推送进行中';
    rt.write(null, rt.read({ cid: cid1, isZh: true, mainBox: doc.getElementById('antigravity.agentSidePanelInputBox'), metrics: dom.window.__ag_last_metrics, now: Date.now() + 500 }));
    assert.equal(reqCids.length, 2);

    // Toggle expand on header click -> non-redundant header copy + 4 SVG checklist rows
    bar.querySelector('.agy-spb-head')?.click();
    assert.equal(bar.getAttribute('data-expanded'), '1');
    assert.equal(bar.querySelector('.agy-spb-body')?.hidden, false);
    assert.equal(bar.querySelector('.agy-spb-headline')?.textContent, '步骤进度', 'expanded header omits duplicate active step title');
    assert.equal(bar.querySelectorAll('.agy-spb-item').length, 4);
    assert.equal(bar.querySelectorAll('.agy-spb-item .agy-spb-icon svg').length, 4);

    // Clicking again collapses back to active title
    bar.querySelector('.agy-spb-head')?.click();
    assert.equal(bar.querySelector('.agy-spb-body')?.hidden, true);
    assert.equal(bar.querySelector('.agy-spb-headline')?.textContent, '执行终审复核');

    // Switch to another chat with stale metrics from cid1 -> hides bar and clears deduplication attribute
    dom.window.history.pushState({}, '', `/c/${cid2}`);
    rt.sync();
    assert.equal(bar.hidden, true);
    assert.equal(doc.documentElement.hasAttribute('data-agy-step-plan-docked'), false);

    // Active plan expanded in cid2 auto-hides upon allDone while keeping inline step-plan deduplicated for that turn
    dom.window.__ag_last_metrics = { cascadeId: cid2, hasData: true, latestStepPlan: activePlan };
    rt.sync();
    bar.querySelector('.agy-spb-head')?.click();
    assert.equal(bar.querySelector('.agy-spb-body')?.hidden, false);

    dom.window.__ag_last_metrics = {
      cascadeId: cid2,
      hasData: true,
      latestStepPlan: {
        stepIdx: 20,
        hasLaterUserTurn: false,
        items: [
          { title: '阶段一', status: 'done' },
          { title: '阶段二', status: 'done' },
        ],
      },
    };
    rt.sync();
    assert.equal(bar.hidden, true, 'completed plan auto-hides bar immediately');
    assert.equal(doc.documentElement.getAttribute('data-agy-step-plan-docked'), '1', 'completed turn still deduplicates inline step-plan until next turn');

    // Later user turn clears superseded plan and releases deduplication attribute
    dom.window.__ag_last_metrics = {
      cascadeId: cid2,
      hasData: true,
      latestStepPlan: {
        stepIdx: 21,
        hasLaterUserTurn: true,
        items: [{ title: '阶段一', status: 'done' }],
      },
    };
    rt.sync();
    assert.equal(bar.hidden, true);
    assert.equal(doc.documentElement.hasAttribute('data-agy-step-plan-docked'), false);

    // New active plan starts fresh in collapsed single-line state; disabling pref restores native inline card cleanly
    dom.window.__ag_last_metrics = {
      cascadeId: cid2,
      hasData: true,
      latestStepPlan: {
        stepIdx: 25,
        hasLaterUserTurn: false,
        items: [{ title: '下一阶段任务', status: 'in_progress' }],
      },
    };
    rt.sync();
    assert.equal(bar.hidden, false);
    assert.equal(bar.getAttribute('data-expanded'), '0', 'new plan starts fresh in collapsed single-line state');
    assert.equal(bar.querySelector('.agy-spb-body')?.hidden, true);
    assert.equal(bar.querySelector('.agy-spb-count')?.textContent, '0/1');
    assert.equal(doc.documentElement.getAttribute('data-agy-step-plan-docked'), '1');

    dockEnabled = false;
    rt.sync();
    assert.equal(bar.hidden, true);
    assert.equal(doc.documentElement.hasAttribute('data-agy-step-plan-docked'), false);

    dockEnabled = true;
    rt.sync();
    assert.equal(bar.hidden, false);
    assert.equal(doc.documentElement.getAttribute('data-agy-step-plan-docked'), '1');

    // Switching A -> B -> A while __ag_last_metrics still points at B serves cached planByCid and preserves expansion
    dom.window.__ag_last_metrics = { cascadeId: cid1, hasData: true, latestStepPlan: activePlan };
    dom.window.history.replaceState({}, '', `/c/${cid1}`);
    rt.sync();
    assert.equal(bar.hidden, false);
    bar.querySelector('.agy-spb-head').click();
    assert.equal(bar.getAttribute('data-expanded'), '1');

    dom.window.history.replaceState({}, '', `/c/${cid2}`);
    dom.window.__ag_last_metrics = {
      cascadeId: cid2,
      hasData: true,
      latestStepPlan: { stepIdx: 30, hasLaterUserTurn: false, items: [{ title: 'Chat 2 step', status: 'in_progress' }] },
    };
    rt.sync();
    assert.equal(bar.getAttribute('data-expanded'), '0');

    // Return to cid1 before daemon updates __ag_last_metrics (still holding cid2)
    dom.window.history.replaceState({}, '', `/c/${cid1}`);
    rt.sync();
    assert.equal(bar.hidden, false, 'serves cached planByCid immediately on switch back');
    assert.equal(bar.getAttribute('data-expanded'), '1', 'preserves expanded state across lagging metrics frame');
    assert.equal(doc.documentElement.getAttribute('data-agy-step-plan-docked'), '1', 'does not un-dock native card while metrics lag');

    rt.dispose();
    assert.equal(doc.getElementById(STEP_PLAN_BAR_ID), null);
    assert.equal(doc.documentElement.hasAttribute('data-agy-step-plan-docked'), false);
  });
});

test('Codex history survives the five-minute cache and a gateway restart without reactivating requests', (t) => {
  const f = createInboxFixture(t);
  const box = createCodexInbox({ now: f.now, onChanged: ({ items }) => f.db.codex(items) });
  const args = { threadId: INBOX_CID, itemId: 'ask', turnId: 't1', questions: [{ id: 'q', question: '什么颜色？' }] };
  box.registerRequest(1, 'item/tool/requestUserInput', args);
  assert.equal(f.db.page('codex').total, 0);
  box.markAnswered(1, { answers: { q: { answers: ['蓝色'] } } });
  box.registerRequest(2, 'item/commandExecution/requestApproval', { ...args, itemId: 'cmd', command: 'do-not-store-raw-command' });
  box.markAnswered(2, { decision: 'accept' });
  box.registerRequest(3, 'item/tool/requestUserInput', { ...args, itemId: 's', questions: [{ id: 'q', isSecret: true, question: 'private-question' }] });
  box.markAnswered(3, { answers: { q: { answers: ['never-stored'] } } });
  const cached = box.listItems().items;
  assert.equal(JSON.stringify(cached).includes('蓝色'), false);
  f.db.codex(cached);
  f.advance(300001);
  assert.equal(box.listItems().items.length, 0);
  f.restart();
  const page = f.db.page('codex');
  assert.equal(page.total, 3);
  assert.deepEqual(page.items.map((i) => i.outcome).sort(), ['蓝色', '已同意', '[已脱敏]'].sort());
  const bytes = fs.readFileSync(path.join(f.remoteDir, 'inbox-history.sqlite'));
  for (const raw of ['never-stored', 'private-question', 'do-not-store-raw-command']) assert.equal(bytes.includes(raw), false);
  f.db.clear('codex');
  f.db.codex(cached);
  assert.equal(f.db.page('codex').total, 0);
});

test('AGY history reconciles by conversation, waiting step and project, protects open steps and expires records', (t) => {
  const f = createInboxFixture(t);
  const review = { id: 'review:2', cid: INBOX_CID, kind: 'review', title: '检查', meta: { projectId: 'b' } };
  f.db.agySnapshot({ ok: true, items: [INBOX_QUESTION, review] });
  f.db.agySnapshot({ ok: false, items: [] });
  f.db.agySnapshot({ ok: true, items: [] }, 'b');
  assert.equal(f.db.page('agy', { projectId: 'a' }).total, 0);
  assert.equal(f.db.page('agy', { projectId: 'b' }).items[0].state, 'closed');
  f.db.clear('agy', 'b');
  f.restart();
  f.db.agyConversations([{ id: INBOX_CID, waitingSteps: [] }]);
  assert.equal(f.db.page('agy').items[0].state, 'closed');
  f.db.agyAnswer({ cascadeId: INBOX_CID, waitingStepHash: INBOX_WAITING_HASH, decision: 'answer_question', answers: [{ writeInResponse: '大红色' }] });
  f.db.agySnapshot({ ok: true, items: [] });
  assert.equal(f.db.page('agy').total, 1);
  assert.equal(f.db.page('agy', { projectId: 'a' }).items[0].outcome, '大红色');
  f.advance(30 * 86400_000 + 1);
  assert.equal(f.db.page('agy').total, 0);
});

test('History pagination handles identical timestamps, engine isolation, redaction and replay', (t) => {
  const f = createInboxFixture(t);
  for (let i = 0; i < 65; i++) f.db.agyAnswer({ cascadeId: INBOX_CID, waitingStepHash: String(i), decision: 'answer_question', answers: [{ writeInResponse: 'TOKEN=must-hide' }] });
  const ids = new Set();
  let before;
  do {
    const page = f.db.page('agy', { before });
    assert.ok(page.items.length <= 30);
    for (const item of page.items) {
      assert.equal(item.outcome, '[已脱敏]');
      ids.add(item.id);
    }
    before = page.next;
  } while (before);
  assert.equal(ids.size, 65);
  f.db.clear('codex');
  assert.equal(f.db.page('agy').total, 65);
});

test('Gateway history RPC refuses observers, watchers and unconfirmed clears; archives only successful writes', async (t) => {
  const f = createInboxFixture(t);
  let role = 'steer', reject = true, reply;
  const client = { device: { deviceId: 'dev' }, sendJson: (r) => { reply = r; } };
  const router = createWsRpcRouter({
    remoteDir: f.remoteDir, inboxHistory: f.db, now: f.now,
    verifyClientDeviceLive: () => ({ role, deviceId: 'dev' }), maxWritesPerMinute: 20, maxConcurrentWrites: 4, idempotencyTtlMs: 5000,
    udsClient: {
      request: async (method) => {
        if (method === 'studio.inbox') return { ok: true, items: [INBOX_QUESTION] };
        if (reject) throw new Error('rejected');
        return { ok: true };
      },
    },
  });
  t.after(() => router.close());
  const call = async (method, params) => {
    reply = null;
    await router(client, { type: 'req', reqId: 'req', method, params });
    return reply;
  };
  await call('studio.inbox', {});
  const approval = { cascadeId: INBOX_CID, decision: 'allow_once', waitingStepHash: INBOX_WAITING_HASH, stepIndex: 1, idempotencyKey: 'history-approve-001' };
  assert.equal((await call('convo.approve', approval)).ok, false);
  assert.equal(f.db.page('agy').total, 0);
  reject = false;
  assert.equal((await call('convo.approve', { ...approval, idempotencyKey: 'history-approve-002' })).ok, true);
  const query = { engine: 'agy' };
  assert.equal((await call('inbox.history.list', query)).result.items[0].outcome, '已允许一次');
  const clear = () => call('inbox.history.clear', { ...query, confirm: true });
  role = 'observe';
  assert.equal((await clear()).ok, false);
  assert.equal((await call('inbox.history.list', query)).result.items[0].outcome, '');
  role = 'steer';
  client.watcherOnly = true;
  assert.equal((await clear()).ok, false);
  client.watcherOnly = false;
  assert.equal((await call('inbox.history.clear', query)).ok, false);
  assert.equal((await call('inbox.history.list', { engine: 'other' })).ok, false);
  assert.equal(f.db.page('agy').total, 1);
  assert.equal((await clear()).result.total, 0);
});

test('AGY records option labels and redacts marked questions before saving', (t) => {
  const f = createInboxFixture(t);
  const show = (key, isSecret) => {
    f.db.agyConversations([{
      id: INBOX_CID,
      title: '选项',
      waitingSteps: [{
        waitingStepHash: key,
        questions: [{ question: '颜色', isSecret, options: [{ id: '1', text: '黄色' }] }],
      }],
    }]);
    f.db.agyAnswer({ cascadeId: INBOX_CID, waitingStepHash: key, decision: 'answer_question', answers: [{ selectedOptionIds: ['1'] }] });
  };
  show('a', false);
  show('b', true);
  assert.deepEqual(f.db.page('agy').items.map((v) => v.outcome).sort(), ['[已脱敏]', '黄色']);
});

test('Both inboxes separate active items from immutable history, avoid duplicates and confirm clearing', (t) => {
  const dom = new JSDOM('<main></main>');
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  t.after(() => {
    if (previous) globalThis.document = previous; else delete globalThis.document;
    dom.window.close();
  });
  const root = document.querySelector('main');
  const stored = { id: 'archive-1', cid: INBOX_CID, kind: 'question', title: '选颜色', handledAt: Date.now(), state: 'answered', summary: '颜色', outcome: '黄色' };
  let clears = 0;
  const history = { ready: true, items: [stored], total: 1, clear: () => { clears++; } };
  const inboxData = { ok: true, items: [INBOX_QUESTION] };
  assert.equal(computeRemoteInboxBadgeCount(inboxData), 1);
  const codex = {
    items: [
      { id: 'new', kind: 'approval', method: 'item/commandExecution/requestApproval', state: 'pending', threadId: INBOX_CID, title: '审批中' },
      { id: 'recent', state: 'answered', kind: 'question', threadId: INBOX_CID, title: '缓存回答' },
    ],
  };
  for (const render of [
    (activeFilter) => renderDecisionInboxView({ containerEl: root, inboxData, activeFilter, history }),
    (activeFilter) => renderCodexInboxListView(root, { inbox: codex, activeFilter, history, canWrite: true }),
  ]) {
    render('all');
    assert.equal(root.querySelectorAll('.rc-inbox-card').length, 2);
    assert.equal(root.querySelectorAll('.rc-history-card').length, 1);
    assert.match(root.textContent, /全部 \(2\)/);
    assert.match(root.textContent, /待处理 \(1\)/);
    assert.doesNotMatch(root.textContent, /缓存回答/);
    render('pending');
    assert.equal(root.querySelectorAll('.rc-history-card').length, 0);
    assert.equal(root.querySelectorAll('.rc-inbox-card').length, 1);
    render('handled');
    assert.equal(root.querySelectorAll('.rc-inbox-card').length, 1);
    assert.match(root.textContent, /黄色/);
    assert.equal(root.querySelectorAll('.rc-history-card button').length, 0);
    const before = clears;
    root.querySelector('.rc-history-clear').click();
    assert.equal(clears, before);
    root.querySelector('.rc-history-confirm').click();
    assert.equal(clears, before + 1);
  }
});

test('History pages ignore stale requests across project switches, reconnects and role changes', async () => {
  const state = { identity: { role: 'steer', deviceId: 'd' }, wsStatus: 'connected', activeEngine: 'agy', selectedProjectId: 'a' };
  const jobs = [];
  let renders = 0;
  const ws = { fetchInboxHistory: () => new Promise((resolve) => jobs.push(resolve)) };
  const view = () => historyForInbox(state, ws, 'agy', () => renders++);
  view();
  state.selectedProjectId = 'b';
  const page = view();
  jobs[0]({ items: [{ id: 'wrong' }], total: 1 });
  jobs[1]({ items: [{ id: 'right' }], total: 1, next: null });
  await Promise.resolve();
  assert.equal(renders, 1);
  assert.equal(page.items[0].id, 'right');
  assert.equal(typeof page.clear, 'function');
  state.identity.role = 'observe';
  assert.equal(view().clear, null);
  invalidateHistory(state);
  jobs[2]({ items: [], total: 0 });
  await Promise.resolve();
  assert.equal(renders, 1);
});
