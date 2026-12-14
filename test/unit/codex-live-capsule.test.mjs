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
    model: 'gpt-6.3-astra',
    effort: 'high',
    threadId: 'thr-1',
    turnId: 'turn-1',
    ephemeral: false,
    startedAt: 100_000,
    updatedAt: 112_000,
    finishedAt: 0,
    scopeClean: true,
    canInterrupt: true,
    ...overrides,
  };
}

test('selectRelevantCodexJob returns only active jobs and prioritizes matching cwd then scope violations', () => {
  assert.equal(selectRelevantCodexJob([]), null);

  const actOther = makeJob({ jobId: 'act-other', cwd: '/work/wt-b', updatedAt: 195_000 });
  const actMatch = makeJob({ jobId: 'act-match', cwd: '/work/wt-a', updatedAt: 180_000 });
  const actViolation = makeJob({ jobId: 'act-viol', cwd: '/work/wt-a', scopeClean: false, updatedAt: 170_000 });
  assert.equal(selectRelevantCodexJob([actOther, actMatch], { activeCwd: '/work/wt-a' })?.jobId, 'act-match');
  assert.equal(selectRelevantCodexJob([actMatch, actViolation], { activeCwd: '/work/wt-a' })?.jobId, 'act-viol');
  assert.equal(selectRelevantCodexJob([actOther], { activeCwd: '/work/wt-a' })?.jobId, 'act-other');

  const finDone = makeJob({ jobId: 'done', status: 'completed', finishedAt: 198_000 });
  const finFailed = makeJob({ jobId: 'failed', status: 'failed', finishedAt: 199_000 });
  assert.equal(selectRelevantCodexJob([finDone, finFailed], { activeCwd: '/work/wt-a' }), null);
});

test('formatCodexJobViewModel formats running, scope-violation, and stopping states across zh/en', () => {
  const enVm = formatCodexJobViewModel(makeJob(), { isZh: false, now: 112_000 });
  assert.equal(enVm.active, true);
  assert.equal(enVm.scopeClean, true);
  assert.equal(enVm.pillText, 'Codex 12s');
  assert.equal(enVm.tooltip, 'gpt-6.3-astra · high · Warm');
  assert.equal(enVm.stopLabel, 'Interrupt Codex');

  const zhMinVm = formatCodexJobViewModel(makeJob(), { isZh: true, now: 165_000 });
  assert.equal(zhMinVm.pillText, 'Codex 1m05s');
  assert.equal(zhMinVm.tooltip, 'gpt-6.3-astra · high · 热引擎');

  const violVm = formatCodexJobViewModel(makeJob({ scopeClean: false }), { isZh: true, now: 125_000 });
  assert.equal(violVm.scopeClean, false);
  assert.equal(violVm.pillText, 'Codex 越界');

  const stopVm = formatCodexJobViewModel(makeJob(), { isZh: true, now: 125_000, stopping: true });
  assert.equal(stopVm.pillText, 'Codex 急停中…');
});

test('Pure-DOM JSDOM lifecycle: minimal running pill with inline stop button, zero drawer, silent removal on completion', async () => {
  assert.equal(OWN_FOOTER_PILL_IDS.has('agy-codex-live-pill'), true);
  assert.equal(OWN_HOST_IDS.has('agy-codex-live-pill'), true);
  assert.equal(OWN_HOST_IDS.has('agy-codex-live-drawer'), false);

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
  let resolveInterrupt = null;
  const rpcClient = {
    codex: {
      mcpJobs: {
        list: async (p) => { calls.push(['list', p]); return listState; },
        interrupt: async (p) => {
          calls.push(['interrupt', p]);
          return await new Promise((resolve) => { resolveInterrupt = resolve; });
        },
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
    assert.equal(calls[0][1].includeRecent, false);

    // Active job renders compact pill with inline stop button and no drawer
    listState = {
      ok: true,
      activeCount: 1,
      serverOnline: true,
      jobs: [makeJob({ scopeClean: false })],
    };
    await rt.poll();
    const pill = dom.window.document.getElementById('agy-codex-live-pill');
    assert.ok(pill, 'pill mounted inside footer');
    assert.equal(pill.dataset.scope, 'violation');
    assert.equal(pill.querySelector('.cxl-lb')?.textContent, 'Codex 越界');
    assert.equal(dom.window.document.getElementById('agy-codex-live-drawer'), null, 'no drawer exists');
    assert.equal(rt.computePollDelayMs(), 1200, 'fast 1.2s active poll');

    // Click inline stop button -> shows stopping state, disables button, sends interrupt RPC
    const stopBtn = pill.querySelector('.cxl-stop');
    assert.ok(stopBtn, 'inline stop button present');
    stopBtn.click();
    assert.equal(stopBtn.disabled, true);
    assert.equal(pill.querySelector('.cxl-lb')?.textContent, 'Codex 急停中…');
    assert.deepEqual(calls.find((c) => c[0] === 'interrupt')?.[1], {
      instanceId: 'mcp-1',
      jobId: 'job-1',
      reason: 'user_interrupt',
    });

    // Resolve interrupt & job finishes -> pill disappears silently
    listState = {
      ok: true,
      activeCount: 0,
      serverOnline: true,
      jobs: [makeJob({ status: 'interrupted', finishedAt: 113_000 })],
    };
    resolveInterrupt({ ok: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(dom.window.document.getElementById('agy-codex-live-pill'), null, 'pill disappears immediately once finished');
    assert.equal(rt.computePollDelayMs(), 12000, 'returns to slow 12s idle poll');
  } finally {
    rt.dispose();
    for (const [k, desc] of prev.entries()) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  }
});
