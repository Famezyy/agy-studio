import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { withDomGlobals } from '../helpers/dom.mjs';
import {
  createCodexLiveCapsuleRuntime,
  formatCodexJobViewModel,
  selectRelevantCodexJob,
} from '../../desktop/modules/codex-live-capsule.mjs';

test('selectRelevantCodexJob enforces strict conversation binding, ranks cwd/scope/recency, and hides on empty activeCid', () => {
  const jobs = [
    { jobId: 'done', status: 'completed', cwd: '/repo', updatedAt: 999 },
    { jobId: 'other', status: 'running', cwd: '/other', updatedAt: 500 },
    { jobId: 'sub', status: 'running', cwd: '/repo/sub', updatedAt: 100 },
    { jobId: 'exact', status: 'running', cwd: '/repo', updatedAt: 50 },
  ];
  assert.equal(selectRelevantCodexJob(jobs, { activeCwd: '/repo' })?.jobId, 'exact');
  assert.equal(selectRelevantCodexJob(jobs.filter((j) => j.jobId !== 'exact'), { activeCwd: '/repo' })?.jobId, 'sub');
  assert.equal(selectRelevantCodexJob([jobs[0]], { activeCwd: '/repo' }), null);

  const boundJobs = [
    { jobId: 'unbound-exact', status: 'running', cwd: '/repo', updatedAt: 900 },
    { jobId: 'other-conv', status: 'running', conversationId: 'conv-2', cwd: '/repo', updatedAt: 800 },
    { jobId: 'match-direct', status: 'running', conversationId: 'conv-1', cwd: '/repo/sub', updatedAt: 100 },
    { jobId: 'match-parent', status: 'running', parentConversationId: 'conv-p', cwd: '/repo', updatedAt: 200 },
    { jobId: 'match-root', status: 'running', rootConversationId: 'conv-r', cwd: '/repo', updatedAt: 300 },
  ];
  // Strict mode (default when activeCid is non-empty) never leaks unbound or other-conversation jobs in same repo
  assert.equal(selectRelevantCodexJob(boundJobs, { activeCid: 'conv-1', activeCwd: '/repo' })?.jobId, 'match-direct');
  assert.equal(selectRelevantCodexJob(boundJobs, { activeCid: 'conv-p', activeCwd: '/repo' })?.jobId, 'match-parent');
  assert.equal(selectRelevantCodexJob(boundJobs, { activeCid: 'conv-r', activeCwd: '/repo' })?.jobId, 'match-root');
  assert.equal(selectRelevantCodexJob(boundJobs, { activeCid: 'conv-none', activeCwd: '/repo' }), null);
  // Brand-new chat / (empty activeCid) with strictConversation: true must NEVER show any job
  assert.equal(selectRelevantCodexJob(boundJobs, { activeCid: '', activeCwd: '/repo', strictConversation: true }), null);
  // Non-strict mode still excludes jobs bound to a different conversation and prioritizes matching cid over unbound
  assert.equal(selectRelevantCodexJob(boundJobs, { activeCid: 'conv-1', activeCwd: '/repo', strictConversation: false })?.jobId, 'match-direct');
  assert.equal(
    selectRelevantCodexJob(
      [{ jobId: 'other-conv', status: 'running', conversationId: 'conv-2', cwd: '/repo', updatedAt: 800 }],
      { activeCid: 'conv-1', activeCwd: '/repo', strictConversation: false },
    ),
    null,
  );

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
  const listPayloads = [];
  const interrupted = [];
  const rpcClient = {
    codex: {
      mcpJobs: {
        async list(payload) {
          listPayloads.push(payload);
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
  assert.equal(listPayloads.length, 1);
  assert.equal(listPayloads[0].conversationId, 'conv-1');
  assert.equal(listPayloads[0].strictConversation, true);
  assert.equal(timers.size, 1);
  const firstDue = [...timers.values()][0].due;

  // Simulate frequent composer streaming mutations every 500ms: must NOT push back firstDue
  activeJobs = [{
    instanceId: 'mcp-1', jobId: 'cdx-live-1', conversationId: 'conv-1', status: 'running', cwd: '/Users/demo/repo-wt/feat',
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
  assert.equal(listPayloads.length, 2);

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

test('codex-live-capsule: conversation switch clears immediately & drops stale RPC, notifyChanged wakes idle composer, and / hides capsule', async (t) => {
  const dom = new JSDOM(`<!doctype html><html data-ag-ux-lang="en"><body>
    <div id="antigravity.agentSidePanelInputBox">
      <div class="agy-composer-footer" data-agy-has-row2="true">
        <div><button type="button" data-testid="add-context-button">+</button></div>
        <div><button type="button" data-testid="input-send-button">Send</button></div>
      </div>
    </div>
  </body></html>`, { url: 'http://127.0.0.1/c/conv-1' });
  withDomGlobals(t, { window: dom.window });
  Object.defineProperty(dom.window.document, 'hidden', { value: false, configurable: true });
  t.after(() => dom.window.close());

  let nowMs = 5_000;
  const origSetTimeout = globalThis.setTimeout;
  const flushMicrotasks = () => new Promise((r) => origSetTimeout(r, 0));

  const pendingLists = [];
  let autoRespond = true;
  let serverJobs = [];
  const interrupted = [];
  const rpcClient = {
    codex: {
      mcpJobs: {
        list(payload) {
          if (autoRespond) {
            return Promise.resolve({ ok: true, jobs: serverJobs, activeCount: serverJobs.length });
          }
          return new Promise((resolve) => pendingLists.push({ payload, resolve }));
        },
        async interrupt(payload) {
          interrupted.push(payload);
          serverJobs = [];
          return { ok: true };
        },
      },
    },
  };

  const mainBox = dom.window.document.getElementById('antigravity.agentSidePanelInputBox');
  const rt = createCodexLiveCapsuleRuntime({
    rpcClient,
    getActiveCwd: () => '/Users/demo/repo',
    now: () => nowMs,
  });
  t.after(() => rt.dispose());

  // Idle composer (no cancel button): initial write polls conv-1 with empty jobs
  rt.write({ mainBox });
  await flushMicrotasks();
  assert.equal(dom.window.document.getElementById('agy-codex-live-pill'), null);
  assert.equal(rt.computePollDelayMs(), 12000);

  // (b) notifyChanged() wakes capsule immediately even while isComposerRunning() is false
  const jobC1 = {
    instanceId: 'mcp-1', jobId: 'job-c1', conversationId: 'conv-1', status: 'running',
    cwd: '/Users/demo/repo', model: 'gpt-6.3-astra', effort: 'high', engine: 'warm',
    startedAt: nowMs - 3000, updatedAt: nowMs, scopeClean: true, canInterrupt: true,
  };
  serverJobs = [jobC1];
  rt.notifyChanged();
  await flushMicrotasks();
  const pill1 = dom.window.document.getElementById('agy-codex-live-pill');
  assert.ok(pill1, 'notifyChanged() must wake capsule immediately even when composer is idle');
  assert.equal(pill1.querySelector('.cxl-lb').textContent, 'Codex 3s');

  // (a) Switching /c/conv-1 -> /c/conv-2 while a conv-1 poll is in flight:
  //     clears pill immediately on frame 0, drops stale conv-1 response, and repolls conv-2
  autoRespond = false;
  rt.notifyChanged(); // kicks off in-flight conv-1 list
  assert.equal(pendingLists.length, 1);
  assert.equal(pendingLists[0].payload.conversationId, 'conv-1');

  dom.window.history.pushState({}, '', '/c/conv-2');
  rt.write({ mainBox });
  assert.equal(dom.window.document.getElementById('agy-codex-live-pill'), null, 'capsule must clear on frame 0 after chat switch');

  // Stale conv-1 response arrives after switching to conv-2 -> must be dropped and trigger conv-2 repoll
  pendingLists.shift().resolve({ ok: true, jobs: [jobC1], activeCount: 1 });
  await flushMicrotasks();
  assert.equal(dom.window.document.getElementById('agy-codex-live-pill'), null, 'stale conv-1 response must not resurrect pill on conv-2');
  assert.equal(pendingLists.length, 1, 'forced switch during in-flight RPC must schedule immediate repoll for conv-2');
  assert.equal(pendingLists[0].payload.conversationId, 'conv-2');
  assert.equal(pendingLists[0].payload.strictConversation, true);

  // Resolve conv-2 with a job bound via parentConversationId alongside unrelated conv-1 repo job
  const jobC2 = {
    instanceId: 'mcp-1', jobId: 'job-c2', parentConversationId: 'conv-2', status: 'running',
    cwd: '/Users/demo/repo', model: 'gpt-6.3-astra', effort: 'medium', engine: 'warm',
    startedAt: nowMs - 1000, updatedAt: nowMs, scopeClean: true, canInterrupt: true,
  };
  pendingLists.shift().resolve({ ok: true, jobs: [jobC1, jobC2], activeCount: 2 });
  await flushMicrotasks();
  const pill2 = dom.window.document.getElementById('agy-codex-live-pill');
  assert.ok(pill2, 'conv-2 job matched via parentConversationId must mount');
  assert.equal(pill2.querySelector('.cxl-lb').textContent, 'Codex 1s');

  // (c) Switching to brand-new chat / hides capsule immediately and never polls or shows repo jobs
  dom.window.history.pushState({}, '', '/');
  rt.write({ mainBox });
  assert.equal(dom.window.document.getElementById('agy-codex-live-pill'), null, 'home / must hide capsule immediately');
  assert.equal(rt.computePollDelayMs(), 0, 'home / must not schedule background polling');
  rt.notifyChanged();
  await flushMicrotasks();
  assert.equal(pendingLists.length, 0, 'notifyChanged() on / must not poll');
  assert.equal(dom.window.document.getElementById('agy-codex-live-pill'), null);
});
