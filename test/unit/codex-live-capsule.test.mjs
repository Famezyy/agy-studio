import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { OWN_FOOTER_PILL_IDS, OWN_HOST_IDS } from '../../studio/core/dom.mjs';
import {
  createCodexLiveCapsuleRuntime,
  formatCodexJobViewModel,
  selectRelevantCodexJob,
} from '../../studio/modules/codex-live-capsule.mjs';

function makeJob(overrides = {}) {
  return {
    instanceId: 'mcp-1',
    jobId: 'job-1',
    kind: 'exec',
    mode: 'workspace-write',
    status: 'running',
    engine: 'warm',
    cwd: '/work/wt-a',
    branch: 'feat/a',
    model: 'gpt-5.4',
    effort: 'high',
    threadId: 'thr-1',
    turnId: 'turn-1',
    ephemeral: false,
    startedAt: 100_000,
    updatedAt: 112_000,
    finishedAt: 0,
    ownedFiles: ['src/parser.mjs'],
    touchedFiles: [],
    scopeClean: true,
    liveViolationReason: '',
    lastCommand: 'node --test test/unit/parser.test.mjs',
    commandsCount: 2,
    steerCount: 0,
    lastSteerText: '',
    usage: null,
    canSteer: true,
    canInterrupt: true,
    canOpenTui: false,
    ...overrides,
  };
}

test('selectRelevantCodexJob prioritizes matching-cwd active jobs, then any active, then recent durable jobs', () => {
  const now = 200_000;
  assert.equal(selectRelevantCodexJob([], { now }), null);

  const actOther = makeJob({ jobId: 'act-other', cwd: '/work/wt-b', updatedAt: 195_000 });
  const actMatch = makeJob({ jobId: 'act-match', cwd: '/work/wt-a', updatedAt: 180_000 });
  assert.equal(selectRelevantCodexJob([actOther, actMatch], { activeCwd: '/work/wt-a', now })?.jobId, 'act-match');
  assert.equal(selectRelevantCodexJob([actOther], { activeCwd: '/work/wt-a', now })?.jobId, 'act-other');

  const finEphemeral = makeJob({ jobId: 'ephem', status: 'completed', finishedAt: 198_000, ephemeral: true });
  const finOld = makeJob({ jobId: 'old', status: 'completed', finishedAt: 50_000, ephemeral: false });
  const finDurable = makeJob({ jobId: 'durable', status: 'completed', finishedAt: 150_000, ephemeral: false });
  assert.equal(
    selectRelevantCodexJob([finEphemeral, finOld, finDurable], { activeCwd: '/work/wt-a', now, recentTtlMs: 90_000 })?.jobId,
    'durable'
  );
  assert.equal(
    selectRelevantCodexJob([finDurable], { activeCwd: '/work/wt-a', now, dismissed: new Set(['durable']) }),
    null
  );
});

test('formatCodexJobViewModel formats active, scope-violation, and completed durable states across zh/en', () => {
  const activeVm = formatCodexJobViewModel(makeJob(), { isZh: false, now: 112_000 });
  assert.equal(activeVm.active, true);
  assert.equal(activeVm.scopeClean, true);
  assert.equal(activeVm.pillText, 'Codex · Running 12s');
  assert.equal(activeVm.engine, 'Warm');
  assert.match(activeVm.note, /Post-audit authoritative/);
  assert.deepEqual(activeVm.files, [{ path: 'src/parser.mjs', scope: 'waiting' }]);
  assert.equal(activeVm.canOpenTui, false);
  assert.match(activeVm.tuiTip, /Lease locked/i);

  const violVm = formatCodexJobViewModel(
    makeJob({
      scopeClean: false,
      touchedFiles: [
        { path: 'src/parser.mjs', inScope: true, protectedViolation: false },
        { path: '.agents/locks.json', inScope: false, protectedViolation: true },
      ],
    }),
    { isZh: true, now: 125_000 }
  );
  assert.equal(violVm.scopeClean, false);
  assert.equal(violVm.pillText, 'Codex · 越界告警');
  assert.equal(violVm.engine, '热引擎');
  assert.deepEqual(violVm.files, [
    { path: 'src/parser.mjs', scope: 'ok' },
    { path: '.agents/locks.json', scope: 'violation' },
  ]);

  const doneVm = formatCodexJobViewModel(
    makeJob({ status: 'completed', engine: 'fallback', finishedAt: 130_000, canOpenTui: true, canSteer: false, canInterrupt: false }),
    { isZh: true, now: 140_000 }
  );
  assert.equal(doneVm.active, false);
  assert.equal(doneVm.pillText, 'Codex · 已完成');
  assert.equal(doneVm.engine, 'Fallback');
  assert.equal(doneVm.canOpenTui, true);
});

test('Pure-DOM JSDOM lifecycle: zero idle footprint, scope ledger, turn/steer mismatch preservation, interrupt alert, and TUI lease unlock', async () => {
  assert.equal(OWN_FOOTER_PILL_IDS.has('agy-codex-live-pill'), true);
  assert.equal(OWN_HOST_IDS.has('agy-codex-live-pill'), true);
  assert.equal(OWN_HOST_IDS.has('agy-codex-live-drawer'), true);

  const dom = new JSDOM(
    '<!DOCTYPE html><html data-ag-ux-lang="zh-CN"><body><div id="antigravity.agentSidePanelInputBox"><div class="agy-composer-footer"><div><button type="button">+</button></div><div><button data-testid="input-cancel-button" style="display:none"></button></div></div></div></body></html>',
    { url: 'http://localhost/c/conv-1' }
  );
  const keys = ['window', 'document', 'location'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
  Object.defineProperty(dom.window.document, 'hidden', { value: false, configurable: true, writable: true });

  const calls = [];
  let listState = { ok: true, jobs: [], activeCount: 0, serverOnline: true };
  let steerReply = { ok: false, error: 'turn_id_mismatch' };
  const rpcClient = {
    codex: {
      mcpJobs: {
        list: async (p) => { calls.push(['list', p]); return listState; },
        steer: async (p) => { calls.push(['steer', p]); return steerReply; },
        interrupt: async (p) => { calls.push(['interrupt', p]); return { ok: true }; },
        openTui: async (p) => { calls.push(['openTui', p]); return { ok: true, launched: true }; },
      },
    },
  };

  const rt = createCodexLiveCapsuleRuntime({
    rpcClient,
    getActiveCwd: () => '/work/wt-a',
    now: () => 112_000,
  });

  try {
    await rt.poll();
    assert.equal(dom.window.document.getElementById('agy-codex-live-pill'), null, 'zero idle DOM footprint');
    assert.equal(rt.computePollDelayMs(), 12000, 'slow 12s idle poll');

    // Active job with scope violation
    listState = {
      ok: true,
      activeCount: 1,
      serverOnline: true,
      jobs: [
        makeJob({
          scopeClean: false,
          touchedFiles: [
            { path: 'src/parser.mjs', inScope: true, protectedViolation: false },
            { path: 'core/secret.mjs', inScope: false, protectedViolation: false },
          ],
        }),
      ],
    };
    await rt.poll();
    assert.equal(rt.computePollDelayMs(), 1200, 'fast 1.2s poll when active');

    const pill = dom.window.document.getElementById('agy-codex-live-pill');
    assert.ok(pill, 'pill mounted inside composer footer');
    assert.equal(pill.getAttribute('data-maga-own'), '1');
    assert.equal(pill.getAttribute('data-scope'), 'violation');
    assert.match(pill.textContent, /越界告警/);

    // Open drawer
    pill.click();
    const drawer = dom.window.document.getElementById('agy-codex-live-drawer');
    assert.ok(drawer && !drawer.hidden);
    assert.equal(drawer.getAttribute('data-maga-own'), '1');
    assert.ok(drawer.querySelector('[data-scope="ok"]'));
    assert.ok(drawer.querySelector('[data-scope="violation"]'));

    const buttons = Array.from(drawer.querySelectorAll('.cxl-a button'));
    const [stopBtn, tuiBtn] = buttons;
    assert.equal(stopBtn.getAttribute('data-alert'), '1', 'interrupt pulses red on scope violation');
    assert.equal(tuiBtn.disabled, true, 'TUI disabled while write lease is locked');
    assert.match(tuiBtn.getAttribute('title') || '', /写锁占用/);

    // Mid-turn steer: turn_id_mismatch preserves user input
    const inp = drawer.querySelector('form input');
    inp.value = '只改 src/parser.mjs，立刻回退 core/secret.mjs';
    drawer.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(inp.value, '只改 src/parser.mjs，立刻回退 core/secret.mjs', 'input preserved on turn_id_mismatch');
    assert.match(drawer.querySelector('.cxl-m')?.textContent || '', /步骤已切换/);

    // Successful steer clears input
    steerReply = { ok: true, turnId: 'turn-1' };
    drawer.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(inp.value, '');

    // Interrupt click
    stopBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(calls.some(([k, p]) => k === 'interrupt' && p.jobId === 'job-1' && p.reason === 'user_interrupt'));

    // Turn finishes -> TUI lease unlocks immediately
    listState = {
      ok: true,
      activeCount: 0,
      serverOnline: true,
      jobs: [makeJob({ status: 'completed', finishedAt: 112_000, canSteer: false, canInterrupt: false, canOpenTui: true })],
    };
    await rt.poll();
    const [, unlockedTuiBtn] = Array.from(drawer.querySelectorAll('.cxl-a button'));
    assert.equal(unlockedTuiBtn.disabled, false, 'TUI unlocks once turn ends');
    unlockedTuiBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(calls.some(([k, p]) => k === 'openTui' && p.threadId === 'thr-1'));

    // Dismiss finished durable job removes capsule cleanly
    drawer.querySelector('.cxl-x').click();
    assert.equal(dom.window.document.getElementById('agy-codex-live-pill'), null);
  } finally {
    rt.dispose();
    for (const [k, desc] of prev.entries()) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  }
});
