import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { withDomGlobals } from '../helpers/dom.mjs';
import { OWN_HOST_IDS } from '../../desktop/core/dom.mjs';
import { STYLE_FILES } from '../../studio/build.mjs';
import {
  invokeAutomationRpc,
  normalizeAutomationStatus,
  resolveApprovalViewModel,
} from '../../studio/shared/automation-ui.mjs';
import {
  createAutomationPillRuntime,
  mountAutomationPill,
  isActiveAutomationTask,
  isTakeoverOrRedTask,
  selectPrimaryAutomationTask,
  formatApprovalContext,
  formatCountdown,
  getApprovalActions,
} from '../../desktop/modules/automation-pill.mjs';
import {
  createAutomationPreviewRuntime,
  isPreviewRedBlackout,
  buildFrameDataUrl,
  formatPreviewFreshness,
  computePreviewPollDelayMs,
} from '../../desktop/modules/automation-preview.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

function setupJSDOM(t, url = 'http://127.0.0.1/c/conv-1') {
  const dom = new JSDOM('<!doctype html><html data-ag-ux-lang="en"><body></body></html>', { url });
  withDomGlobals(t, {
    window: dom.window,
    history: dom.window.history,
    KeyboardEvent: dom.window.KeyboardEvent,
  });
  Object.defineProperty(dom.window.document, 'hidden', { value: false, configurable: true, writable: true });
  t.after(() => dom.window.close());
  return dom;
}

function createFakeTimers(t, getNow) {
  let nextId = 1;
  const timers = new Map();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms) => {
    const id = nextId++;
    timers.set(id, { fn, due: getNow() + ms, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });
  const flush = () => new Promise((r) => origSetTimeout(r, 0));
  return { timers, flush };
}

test('pure helpers: task selection, approval context, countdown, actions, and preview framing', () => {
  assert.equal(isActiveAutomationTask({ state: 'ACTIVE' }), true);
  assert.equal(isActiveAutomationTask({ state: 'AWAITING_APPROVAL' }), true);
  assert.equal(isActiveAutomationTask({ state: 'PAUSED_TAKEOVER' }), true);
  assert.equal(isActiveAutomationTask({ state: 'COMPLETED' }), false);
  assert.equal(isTakeoverOrRedTask({ state: 'PAUSED_TAKEOVER' }), true);
  assert.equal(isTakeoverOrRedTask({ state: 'ACTIVE', tier: 'RED' }), true);
  assert.equal(isTakeoverOrRedTask({ state: 'ACTIVE', tier: 'GREEN' }), false);

  const primary = selectPrimaryAutomationTask([
    { taskId: 't1', state: 'ACTIVE', updatedAt: 500 },
    { taskId: 't2', state: 'AWAITING_APPROVAL', updatedAt: 200 },
    { taskId: 't3', state: 'PAUSED_TAKEOVER', updatedAt: 100 },
  ]);
  assert.equal(primary?.taskId, 't3');

  assert.equal(
    formatApprovalContext({
      targetLabel: 'Work Chrome',
      actionLabel: 'Upload report.pdf to example.com',
      origin: 'example.com',
    }),
    'Work Chrome · Upload report.pdf to example.com',
  );
  assert.equal(
    formatApprovalContext({
      targetLabel: 'Work Chrome',
      actionLabel: 'Submit invoice',
      origin: 'billing.example.com',
    }),
    'Work Chrome · Submit invoice (billing.example.com)',
  );

  assert.equal(formatCountdown(10_000 + 25_200, 10_000), '26s');
  assert.equal(formatCountdown(10_000 + 75_000, 10_000), '1m15s');
  assert.equal(formatCountdown(5_000, 10_000), '0s');

  assert.deepEqual(
    getApprovalActions({ cls: 'AMBER_ROUTINE' }).map((a) => a.id),
    ['allow-once', 'allow-task', 'deny', 'stop'],
  );
  assert.deepEqual(
    getApprovalActions({ cls: 'AMBER_CONSEQUENTIAL' }).map((a) => a.id),
    ['allow-once', 'deny', 'stop'],
  );
  assert.deepEqual(
    getApprovalActions({ cls: 'PAUSED_TAKEOVER' }).map((a) => a.id),
    ['resume', 'stop'],
  );

  assert.equal(isPreviewRedBlackout({ state: 'PAUSED_TAKEOVER' }), true);
  assert.equal(isPreviewRedBlackout({ state: 'ACTIVE', tier: 'GREEN' }, { blackout: true }), true);
  assert.equal(buildFrameDataUrl({ mimeType: 'image/png', dataBase64: 'AAAA' }), 'data:image/png;base64,AAAA');
  assert.equal(buildFrameDataUrl({ mimeType: 'text/html', dataBase64: 'AAAA' }), 'data:image/png;base64,AAAA');
  assert.equal(formatPreviewFreshness(1000, 1240, false), '240ms ago');
  assert.equal(computePreviewPollDelayMs({ open: false, hidden: false, hasTask: true }), 0);
  assert.equal(computePreviewPollDelayMs({ open: true, hidden: true, hasTask: true }), 0);
  assert.equal(computePreviewPollDelayMs({ open: true, hidden: false, hasTask: true, hadFrame: true }), 250);
  assert.equal(computePreviewPollDelayMs({ open: true, hidden: false, hasTask: true, hadFrame: false }), 400);
});

test('global automation HUD survives conversation switches, Esc triggers stopAll, and polling is non-starving', async (t) => {
  const dom = setupJSDOM(t, 'http://127.0.0.1/c/conv-1');
  let nowMs = 10_000;
  const { timers, flush } = createFakeTimers(t, () => nowMs);

  let tasks = [
    {
      taskId: 'task-1',
      taskGen: 1,
      state: 'ACTIVE',
      tier: 'GREEN',
      targetLabel: 'Work Chrome',
      currentAction: 'Reading dashboard metrics',
      updatedAt: nowMs,
    },
  ];
  const calls = [];
  const rpcClient = {
    async call(action, payload) {
      calls.push({ action, payload });
      if (action === 'automation.status.get') {
        return { ok: true, brokerEpoch: 1, tasks, pendingApprovals: [] };
      }
      if (action === 'automation.task.stopAll') {
        tasks = [];
        return { ok: true };
      }
      return { ok: true };
    },
  };

  const rt = createAutomationPillRuntime({ rpcClient, now: () => nowMs });
  t.after(() => rt.destroy());

  rt.write();
  await flush();

  const hud = dom.window.document.getElementById('ag-automation-hud');
  assert.ok(hud, 'HUD must mount on active automation task');
  assert.equal(hud.getAttribute('data-maga-own'), '1');
  assert.equal(hud.querySelector('.ag-auto-count').textContent, '1');
  assert.equal(hud.querySelector('.ag-auto-summary').textContent, 'Work Chrome · Reading dashboard metrics');

  // Non-starving timer: frequent writes must not push back the earliest poll
  assert.equal(timers.size, 1);
  const firstDue = [...timers.values()][0].due;
  for (let i = 0; i < 4; i += 1) {
    nowMs += 150;
    rt.write();
  }
  assert.equal([...timers.values()][0].due, firstDue, 'write() bursts must not starve scheduled poll');

  // Switch conversation /c/conv-1 -> /c/conv-2 -> / : HUD MUST stay mounted & visible
  dom.window.history.pushState({}, '', '/c/conv-2');
  rt.write();
  assert.ok(dom.window.document.getElementById('ag-automation-hud'), 'HUD must survive switch to /c/conv-2');
  dom.window.history.pushState({}, '', '/');
  rt.write();
  assert.ok(dom.window.document.getElementById('ag-automation-hud'), 'HUD must survive switch to home /');

  // Focused Esc emergency stop invokes automation.task.stopAll({ reason: 'desktop_esc' })
  dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await flush();

  const stopAllCalls = calls.filter((c) => c.action === 'automation.task.stopAll');
  assert.equal(stopAllCalls.length, 1);
  assert.deepEqual(stopAllCalls[0].payload, { reason: 'desktop_esc' });
  assert.equal(dom.window.document.getElementById('ag-automation-hud'), null, 'HUD hides once tasks stop');

  // Esc with zero active tasks must not invoke stopAll again
  dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await flush();
  assert.equal(calls.filter((c) => c.action === 'automation.task.stopAll').length, 1);
});

test('approval pill distinguishes AMBER_ROUTINE vs AMBER_CONSEQUENTIAL and renders PAUSED_TAKEOVER banner', async (t) => {
  const dom = setupJSDOM(t);
  let nowMs = 20_000;
  const { flush } = createFakeTimers(t, () => nowMs);

  let statusPayload = {
    ok: true,
    brokerEpoch: 1,
    tasks: [
      {
        taskId: 'task-2',
        taskGen: 1,
        state: 'AWAITING_APPROVAL',
        tier: 'AMBER',
        targetLabel: 'Work Chrome',
        currentAction: 'Upload report.pdf to example.com',
        updatedAt: nowMs,
      },
    ],
    pendingApprovals: [
      {
        approvalId: 'appr-routine',
        taskId: 'task-2',
        taskGen: 1,
        cls: 'AMBER_ROUTINE',
        targetLabel: 'Work Chrome',
        actionLabel: 'Upload report.pdf to example.com',
        origin: 'example.com',
        digest: 'abc123',
        expiresAt: nowMs + 30_000,
      },
    ],
  };
  const calls = [];
  const rpcClient = {
    automation: {
      status: {
        async get() { return statusPayload; },
      },
      approval: {
        async decide(payload) { calls.push({ action: 'automation.approval.decide', payload }); return { ok: true }; },
      },
      takeover: {
        async resume(payload) { calls.push({ action: 'automation.takeover.resume', payload }); return { ok: true }; },
      },
      task: {
        async stop(payload) { calls.push({ action: 'automation.task.stop', payload }); return { ok: true }; },
        async stopAll(payload) { calls.push({ action: 'automation.task.stopAll', payload }); return { ok: true }; },
      },
      preview: {
        async get() { return { ok: true, blackout: false, frame: null }; },
      },
    },
  };

  const rt = mountAutomationPill({ rpcClient, now: () => nowMs, autoPoll: true });
  t.after(() => rt.destroy());
  await flush();

  const appr = dom.window.document.getElementById('ag-automation-approval');
  assert.ok(appr, 'Approval pill must mount for AMBER_ROUTINE');
  assert.equal(appr.getAttribute('data-maga-own'), '1');
  assert.equal(appr.querySelector('.ag-auto-appr-ctx').textContent, 'Work Chrome · Upload report.pdf to example.com');
  assert.equal(appr.querySelector('.ag-auto-appr-ttl').textContent, '30s');
  assert.deepEqual(
    Array.from(appr.querySelectorAll('button')).map((b) => b.textContent),
    ['Allow once', 'Allow for this task', 'Deny', 'Stop'],
  );

  // Clicking "Allow for this task" passes allowForTask: true
  appr.querySelector('[data-action="allow-task"]').click();
  await flush();
  assert.deepEqual(calls.at(-1), {
    action: 'automation.approval.decide',
    payload: { approvalId: 'appr-routine', decision: 'allow', allowForTask: true },
  });

  // Switch to AMBER_CONSEQUENTIAL: MUST omit "Allow for this task"
  statusPayload = {
    ...statusPayload,
    pendingApprovals: [
      {
        approvalId: 'appr-conseq',
        taskId: 'task-2',
        taskGen: 1,
        cls: 'AMBER_CONSEQUENTIAL',
        targetLabel: 'Work Chrome',
        actionLabel: 'Send payment to example.com',
        origin: 'example.com',
        digest: 'def456',
        expiresAt: nowMs + 15_000,
      },
    ],
  };
  await rt.poll(true);
  await flush();

  const conseqBtns = Array.from(dom.window.document.querySelectorAll('#ag-automation-approval button'));
  assert.deepEqual(conseqBtns.map((b) => b.textContent), ['Allow once', 'Deny', 'Stop']);
  assert.equal(dom.window.document.querySelector('#ag-automation-approval [data-action="allow-task"]'), null);

  conseqBtns.find((b) => b.getAttribute('data-action') === 'allow-once').click();
  await flush();
  assert.deepEqual(calls.at(-1), {
    action: 'automation.approval.decide',
    payload: { approvalId: 'appr-conseq', decision: 'allow', allowForTask: false },
  });

  // Switch to PAUSED_TAKEOVER / RED: renders takeover banner with Resume & Stop
  statusPayload = {
    ok: true,
    brokerEpoch: 1,
    tasks: [
      {
        taskId: 'task-2',
        taskGen: 2,
        state: 'PAUSED_TAKEOVER',
        tier: 'RED',
        targetLabel: 'Work Chrome',
        currentAction: 'Password prompt',
        updatedAt: nowMs,
      },
    ],
    pendingApprovals: [],
  };
  await rt.poll(true);
  await flush();

  const takeoverEl = dom.window.document.getElementById('ag-automation-approval');
  assert.equal(takeoverEl.getAttribute('data-kind'), 'takeover');
  assert.match(takeoverEl.textContent, /Manual takeover required — preview hidden/);
  assert.deepEqual(
    Array.from(takeoverEl.querySelectorAll('button')).map((b) => b.textContent),
    ['Resume', 'Stop'],
  );

  takeoverEl.querySelector('[data-action="resume"]').click();
  await flush();
  assert.deepEqual(calls.at(-1), {
    action: 'automation.takeover.resume',
    payload: { taskId: 'task-2' },
  });

  takeoverEl.querySelector('[data-action="stop"]').click();
  await flush();
  assert.deepEqual(calls.at(-1), {
    action: 'automation.task.stop',
    payload: { taskId: 'task-2', reason: 'desktop_takeover_stop' },
  });
});

test('scoped preview polls adaptively, pauses when hidden/collapsed, and Red blackout clears img.src immediately', async (t) => {
  const dom = setupJSDOM(t);
  let nowMs = 50_000;
  const { timers, flush } = createFakeTimers(t, () => nowMs);

  let previewResp = {
    ok: true,
    blackout: false,
    blackoutReason: '',
    frame: {
      mimeType: 'image/png',
      dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
      width: 640,
      height: 400,
      capturedAt: nowMs - 120,
      targetLabel: 'Work Chrome',
    },
  };
  let previewCalls = 0;
  const stopCalls = [];
  const rpcClient = {
    async call(action, payload) {
      if (action === 'automation.preview.get') {
        previewCalls += 1;
        return previewResp;
      }
      if (action === 'automation.task.stop') {
        stopCalls.push(payload);
        return { ok: true };
      }
      return { ok: true };
    },
  };

  const prev = createAutomationPreviewRuntime({ rpcClient, now: () => nowMs });
  t.after(() => prev.destroy());

  const activeTask = { taskId: 'task-prev', state: 'ACTIVE', tier: 'GREEN', targetLabel: 'Work Chrome' };
  prev.open(activeTask);
  await flush();

  const panel = dom.window.document.getElementById('ag-automation-preview');
  assert.ok(panel, 'Preview panel must mount when opened');
  assert.equal(panel.getAttribute('data-maga-own'), '1');
  const img = panel.querySelector('.ag-auto-prev-img');
  assert.equal(img.src, 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB');
  assert.equal(img.hidden, false);
  assert.equal(panel.querySelector('.ag-auto-prev-target').textContent, 'Work Chrome');
  assert.equal(panel.querySelector('.ag-auto-prev-fresh').textContent, '120ms ago');
  assert.equal(prev.computePollDelayMs(), 250, 'active preview polls at 4fps (within 2-5 fps)');

  // Blackout from preview RPC immediately clears img.src & renders privacy notice
  previewResp = { ok: true, blackout: true, blackoutReason: '', frame: null };
  await prev.poll(true);
  await flush();
  assert.equal(img.src, '', 'blackout RPC must clear img.src immediately');
  assert.equal(img.getAttribute('src'), null);
  assert.equal(img.hidden, true);
  assert.equal(panel.getAttribute('data-blackout'), '1');
  assert.equal(panel.querySelector('.ag-auto-prev-notice').textContent, 'Preview paused for sensitive input');

  // Restore frame, then transition task to PAUSED_TAKEOVER/RED -> synchronous immediate blackout
  previewResp = {
    ok: true,
    blackout: false,
    frame: {
      mimeType: 'image/png',
      dataBase64: 'QUFBQQ==',
      width: 640,
      height: 400,
      capturedAt: nowMs,
      targetLabel: 'Work Chrome',
    },
  };
  await prev.poll(true);
  await flush();
  assert.equal(img.src, 'data:image/png;base64,QUFBQQ==');

  prev.setTask({ ...activeTask, state: 'PAUSED_TAKEOVER', tier: 'RED' });
  assert.equal(img.src, '', 'PAUSED_TAKEOVER/RED must clear img.src synchronously');
  assert.equal(img.hidden, true);
  assert.equal(panel.querySelector('.ag-auto-prev-notice').textContent, 'Preview paused for sensitive input');
  assert.equal(timers.size, 0, 'polling pauses during task PAUSED_TAKEOVER blackout');

  // Stop button inside preview calls automation.task.stop
  panel.querySelector('[data-action="preview-stop"]').click();
  await flush();
  assert.equal(stopCalls.length, 1);
  assert.equal(stopCalls[0].taskId, 'task-prev');

  // Resume active task, test visibility pause & collapse pause
  prev.setTask(activeTask);
  await flush();
  assert.ok(timers.size > 0);
  const callsBeforeHide = previewCalls;
  dom.window.document.hidden = true;
  dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
  assert.equal(prev.computePollDelayMs(), 0, 'document.hidden pauses preview polling');
  assert.equal(timers.size, 0);
  assert.equal(previewCalls, callsBeforeHide);

  dom.window.document.hidden = false;
  prev.close();
  assert.equal(dom.window.document.getElementById('ag-automation-preview'), null);
  assert.equal(prev.computePollDelayMs(), 0, 'collapsed preview stops polling');
});

test('L0 automation-ui: 3-segment RPC dispatch, status normalization, and approval view model', async () => {
  const seen = [];
  await invokeAutomationRpc({
    automation: { task: { stop: (p) => { seen.push(['nested', p]); return { ok: true }; } } },
  }, 'automation.task.stop', { taskId: 't-1' });
  await invokeAutomationRpc({
    call: (action, p) => { seen.push(['call', action, p]); return { ok: true }; },
  }, 'automation.task.stopAll', { reason: 'esc' });
  assert.deepEqual(seen, [
    ['nested', { taskId: 't-1' }],
    ['call', 'automation.task.stopAll', { reason: 'esc' }],
  ]);

  assert.deepEqual(normalizeAutomationStatus({ ok: true }), {
    ok: true,
    brokerEpoch: 0,
    tasks: [],
    pendingApprovals: [],
  });

  const vm = resolveApprovalViewModel(
    [{ taskId: 't-2', state: 'AWAITING_APPROVAL', targetLabel: 'Chrome' }],
    [{ approvalId: 'a-1', taskId: 't-2', cls: 'AMBER_CONSEQUENTIAL', targetLabel: 'Chrome', actionLabel: 'Pay', origin: 'shop.test' }],
    false,
  );
  assert.equal(vm?.badgeLabel, 'Consequential Action');
  assert.equal(vm?.contextText, 'Chrome · Pay (shop.test)');
  assert.deepEqual(vm?.actions.map((a) => a.id), ['allow-once', 'deny', 'stop']);
});

test('static Law 5 & Law 7 compliance: Pure-DOM, zero MutationObserver, CSS tokens, OWN_HOST_IDS, and STYLE_FILES order', () => {
  const sharedSrc = fs.readFileSync(path.join(REPO_ROOT, 'studio/shared/automation-ui.mjs'), 'utf8');
  const pillSrc = fs.readFileSync(path.join(REPO_ROOT, 'desktop/modules/automation-pill.mjs'), 'utf8');
  const prevSrc = fs.readFileSync(path.join(REPO_ROOT, 'desktop/modules/automation-preview.mjs'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(REPO_ROOT, 'studio/styles/automation.css'), 'utf8');

  assert.equal(/from\s+['"]node:|document\.|window\./.test(sharedSrc), false, 'automation-ui.mjs must stay L0 isomorphic');

  const forbiddenJs = /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write|MutationObserver|__agProjectCall)\b|new\s+Function\b|!important/;
  for (const [name, src] of [['automation-pill.mjs', pillSrc], ['automation-preview.mjs', prevSrc]]) {
    assert.equal(forbiddenJs.test(src), false, `${name} violates Law 5 Pure-DOM / single-observer constraints`);
    assert.ok(src.split('\n').length < 500, `${name} must stay under 500 lines`);
  }

  assert.equal(cssSrc.includes('!important'), false, 'automation.css must contain zero !important');
  assert.equal(cssSrc.includes(':has('), false, 'automation.css must contain zero :has()');
  assert.equal(cssSrc.includes('100dvh'), false, 'automation.css must contain zero 100dvh');
  assert.ok(Buffer.byteLength(cssSrc, 'utf8') <= 2500, 'automation.css must stay <= 2500 bytes');
  for (const match of cssSrc.matchAll(/z-index\s*:\s*([^;]+);/gi)) {
    assert.match(match[1].trim(), /^(?:[0-5]|var\(--agy-z-[a-z0-9-]+\))$/, `disallowed z-index: ${match[1]}`);
  }

  assert.equal(OWN_HOST_IDS.has('ag-automation-hud'), true);
  assert.equal(OWN_HOST_IDS.has('ag-automation-approval'), true);
  assert.equal(OWN_HOST_IDS.has('ag-automation-preview'), true);

  const autoIdx = STYLE_FILES.indexOf('automation.css');
  const hostIdx = STYLE_FILES.indexOf('host-overrides.css');
  assert.ok(autoIdx >= 0, 'STYLE_FILES must include automation.css');
  assert.equal(STYLE_FILES.at(-1), 'host-overrides.css', 'host-overrides.css must stay last in STYLE_FILES');
  assert.ok(autoIdx < hostIdx, 'automation.css must precede host-overrides.css');
});
