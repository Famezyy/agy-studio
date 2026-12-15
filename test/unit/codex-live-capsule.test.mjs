import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { withDomGlobals } from '../helpers/dom.mjs';
import {
  createCodexLiveCapsuleRuntime,
  formatCodexJobViewModel,
  selectRelevantCodexJob,
} from '../../desktop/modules/codex-live-capsule.mjs';

test('selectRelevantCodexJob ranks exact > subtree > scope violation > recency and ignores completed jobs', () => {
  const jobs = [
    { jobId: 'done', status: 'completed', cwd: '/repo', updatedAt: 999 },
    { jobId: 'other', status: 'running', cwd: '/other', updatedAt: 500 },
    { jobId: 'sub', status: 'running', cwd: '/repo/sub', updatedAt: 100 },
    { jobId: 'exact', status: 'running', cwd: '/repo', updatedAt: 50 },
  ];
  assert.equal(selectRelevantCodexJob(jobs, { activeCwd: '/repo' })?.jobId, 'exact');
  assert.equal(selectRelevantCodexJob(jobs.filter((j) => j.jobId !== 'exact'), { activeCwd: '/repo' })?.jobId, 'sub');
  assert.equal(selectRelevantCodexJob([jobs[0]], { activeCwd: '/repo' }), null);

  const vm = formatCodexJobViewModel(
    { jobId: 'j1', status: 'running', model: 'gpt-6.3-astra', effort: 'high', engine: 'warm_app_server', startedAt: 10_000, scopeClean: true },
    { isZh: true, now: 17_000 },
  );
  assert.equal(vm.pillText, 'Codex 7s');
  assert.match(vm.tooltip, /gpt-6\.3-astra.*high.*热引擎/);
  const viol = formatCodexJobViewModel(
    { jobId: 'j2', status: 'running', startedAt: 10_000, scopeClean: false },
    { isZh: true, now: 12_000 },
  );
  assert.equal(viol.pillText, 'Codex 越界');
});

test('codex-live-capsule: rapid write() flushes do not starve scheduled poll and live job renders in composer footer with stop action', async (t) => {
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="zh"><body>
    <div id="antigravity.agentSidePanelInputBox">
      <div class="agy-composer-footer" data-agy-has-row2="true">
        <div><button type="button" data-testid="add-context-button">+</button></div>
        <div><button type="button" data-testid="input-cancel-button" style="width:28px;height:28px"></button></div>
      </div>
    </div>
  </body></html>`, { url: 'http://127.0.0.1/c/conv-1' });
  withDomGlobals(t, { window: dom.window });
  Object.defineProperty(dom.window.document, 'hidden', { value: false, configurable: true });
  t.after(() => dom.window.close());

  let nowMs = 1_000;
  let nextTimerId = 1;
  const timers = new Map();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { fn, due: nowMs + ms });
    return id;
  };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });

  let activeJobs = [];
  let listCalls = 0;
  const interrupted = [];
  const rpcClient = {
    codex: {
      mcpJobs: {
        async list(payload) {
          listCalls += 1;
          return { ok: true, jobs: activeJobs, activeCount: activeJobs.length, seenCwd: payload.cwd };
        },
        async interrupt(payload) {
          interrupted.push(payload);
          activeJobs = [];
          return { ok: true };
        },
      },
    },
  };

  let layoutChanges = 0;
  const mainBox = dom.window.document.getElementById('antigravity.agentSidePanelInputBox');
  const rt = createCodexLiveCapsuleRuntime({
    rpcClient,
    getActiveCwd: () => '/Users/demo/repo',
    onLayoutChange: () => { layoutChanges += 1; },
    now: () => nowMs,
  });
  t.after(() => rt.dispose());

  const flushMicrotasks = () => new Promise((r) => origSetTimeout(r, 0));
  // Initial write triggers immediate poll (polledOnce = 0 -> 1)
  rt.write({ mainBox });
  await flushMicrotasks();
  assert.equal(listCalls, 1);
  assert.equal(timers.size, 1);
  const firstDue = [...timers.values()][0].due;

  // Simulate frequent composer streaming mutations every 500ms: must NOT push back firstDue
  activeJobs = [{
    instanceId: 'mcp-1', jobId: 'cdx-live-1', status: 'running', cwd: '/Users/demo/repo-wt/feat',
    model: 'gpt-6.3-astra', effort: 'high', engine: 'warm_app_server', startedAt: nowMs, updatedAt: nowMs,
    scopeClean: true, canInterrupt: true,
  }];
  for (let i = 0; i < 4; i += 1) {
    nowMs += 500;
    rt.write({ mainBox });
  }
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].due, firstDue, 'frequent write() calls must not starve scheduled poll');

  // Fire the scheduled poll when clock reaches firstDue
  nowMs = firstDue;
  const [[tid, entry]] = [...timers.entries()];
  timers.delete(tid);
  entry.fn();
  await flushMicrotasks();
  assert.equal(listCalls, 2);

  const pill = dom.window.document.getElementById('agy-codex-live-pill');
  assert.ok(pill, 'Codex live capsule must mount into composer footer');
  assert.equal(pill.parentElement, mainBox.querySelector('.agy-composer-footer').children[0]);
  assert.equal(pill.className, '');
  assert.match(pill.querySelector('.cxl-lb').textContent, /^Codex \d+s$/);
  assert.ok(layoutChanges >= 1);

  // Clicking inline stop button interrupts the active job and removes the pill
  pill.querySelector('.cxl-stop').click();
  await flushMicrotasks();
  assert.equal(interrupted.length, 1);
  assert.equal(interrupted[0].jobId, 'cdx-live-1');
  assert.equal(dom.window.document.getElementById('agy-codex-live-pill'), null);
});
