import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import {
  formatContextLimit, formatContextTokens, isLocalUuidCascadeId, isRemoteCascadeId,
  isValidCascadeId, resolveContextLimit, toSafeTokenCount,
} from '../../studio/shared/context-limit.mjs';
import { isTrajectorySliceAtTail } from '../../desktop/core/trajectory-reader.mjs';

const local = '11111111-2222-3333-4444-555555555555';
const remote = 'rc~macbook~' + local;
const desktop = readFileSync(new URL('../../user/custom.js', import.meta.url), 'utf8');
const usage = { inputTokens: 2860n, cacheReadTokens: 323031n, outputTokens: 420n,
  thinkingOutputTokens: 320n, responseOutputTokens: 100n, cacheWriteTokens: 28n, model: 'unknown' };
const generation = (modelUsage = usage, metadata = {}) => ({
  status: 3, step: { case: 'plannerResponse' }, metadata: { modelUsage, ...metadata },
});

function mount(t, stepsInSlice = [generation()], cid = remote, i18n = false) {
  const { window } = new JSDOM(`<div data-testid="autoscroll-viewport"></div>
    <div id="antigravity.agentSidePanelInputBox"><div class="flex min-w-0 flex-1 items-center">
      <div><button data-testid="model-selector-trigger"></button></div>
    </div></div>
    <div data-testid="overview-panel"><div class="overflow-y-auto"></div></div>`,
    { url: 'http://localhost/c/' + cid, runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => { window.__agyStudio?.dispose(); window.close(); });
  const find = selector => window.document.querySelector(selector);
  const slice = { conversationId: cid, stepsInSlice };
  find('[data-testid="autoscroll-viewport"]').__reactFiber$test = { return: { memoizedProps: { trajectorySlice: slice } } };
  const requests = [];
  window.__agRequestMetrics = id => requests.push(id);
  window.ctx = { modules: { i18n } };
  window.__AG_ENABLE_TEST_HOOKS__ = true;
  window.localStorage.setItem('ag_claude_ux_quota_cache_v1', JSON.stringify({ groups: [
    { displayName: 'Gemini', buckets: [{ window: '5h', remainingFraction: 0.75 }, { window: 'weekly', remainingFraction: 0.5 }] },
  ] }));
  window.eval(desktop);
  const sync = window.__t.syncStepStream;
  sync();
  const navigate = path => {
    window.history.replaceState({}, '', path);
    window.__agyStudio.checkRoute();
    sync();
  };
  return { window, find, requests, slice, navigate, sync, ring: find('#ag-claude-ctx-ring'),
    read: options => window.__t.readLiveTrajectoryContext(cid, options),
    field: name => find(`[data-ov-card="context"] [data-ov-field="${name}"]`) };
}

test('AC1 validates cascade IDs, safe counts and exact limit priority', () => {
  assert.ok(isLocalUuidCascadeId(local) && isValidCascadeId(local));
  assert.ok(isRemoteCascadeId(remote) && isValidCascadeId('rc~host~session'));
  for (const id of ['rc~~x', 'rc~a/b~c', 'rc~a~b c', 'rc~x~y~z', null]) assert.equal(isValidCascadeId(id), false);
  for (const bad of [null, true, -1n, 1.1, '1.2', '', Infinity, 2n ** 53n]) assert.equal(toSafeTokenCount(bad), null);
  assert.equal(toSafeTokenCount('0'), 0);
  assert.equal(formatContextTokens(325891n), '325.9k');
  assert.equal(formatContextTokens(1_000_000), '1.00M');
  assert.equal(formatContextLimit(1_000_000), '1M');
  const opts = { modelName: ' Models/Example ', exactModelLimits: { example: 200000 }, verifiedCallLimit: 500000n };
  assert.deepEqual(resolveContextLimit({ ...opts, contextLimitOverride: '750000' }), { limit: 750000, source: 'override', limitLabel: '750k' });
  assert.equal(resolveContextLimit(opts).source, 'call');
  assert.equal(resolveContextLimit({ ...opts, verifiedCallLimit: 0n }).limit, 200000);
  assert.equal(resolveContextLimit({ ...opts, verifiedCallLimit: -1, modelName: 'other', planModel: 'example' }).source, 'model-map');
  for (const modelName of ['claude-opus-4-6', 'gemini-2.5-flash-custom', 'gpt-unknown']) {
    assert.deepEqual(resolveContextLimit({ modelName, maxOutputTokens: 9000 }), { limit: null, source: 'unknown', limitLabel: '' });
  }
});

test('AC2 reads only the latest main generation and matches generator metadata by execution or index', t => {
  const { read, slice } = mount(t, [
    generation({ inputTokens: 999n }), generation(usage, { executionId: 'main' }),
    generation({}), generation(usage, { isSubagent: true }), generation(usage, { subagentCascadeId: 'child' }),
    generation(usage, { cascadeId: local }), { ...generation({ inputTokens: 88n }), type: 23 },
  ]);
  slice.startIndex = 30;
  const gm = { executionId: 'main', plannerConfig: { maxOutputTokens: 8192n, truncationThresholdTokens: 0n } };
  slice.generatorMetadatasInSlice = [{ executionId: 'wrong', stepIndex: 31, maxContextTokens: 1024 }, gm];
  const snapshot = read({ envKey: 'mac' });
  assert.deepEqual({ ...snapshot }, {
    inputTokens: 2860, cacheReadTokens: 323031, outputTokens: 420, thinkingOutputTokens: 320, responseOutputTokens: 100, cacheWriteTokens: 28,
    cascadeId: remote, envKey: 'mac', source: 'trajectory-fallback', hasData: true, hasLimit: false,
    ctxTokens: 325891, limitTokens: null, limitSource: 'unknown', usedLabel: '325.9k', limitLabel: '', pct: null,
    ratioText: '325.9k tokens', outText: 'Out 420', modelName: 'unknown', planModel: '', stepIndex: 31, executionId: 'main',
  });
  gm.contextWindow = { maxTokens: 1_000_000n };
  assert.equal(read().pct, 33);
  slice.generatorMetadatasInSlice = [{ stepIndices: [31n], plannerConfig: { planModel: 'plan' } }];
  assert.equal(read({ exactModelLimits: { plan: 500000 } }).pct, 65);
  slice.generatorMetadatasInSlice[0].stepIndices = [30];
  assert.equal(read().planModel, '');
});

test('AC2 rejects missing attribution, partial slices and unsafe token sums', t => {
  const { slice, read } = mount(t);
  for (const flags of [{ isTail: false }, { isAtTail: false }, { hasMoreAfter: true },
    { numTotalSteps: 3, stepOffset: 1 }, { totalSteps: 3, endIndex: 2 }]) {
    assert.equal(isTrajectorySliceAtTail({ ...slice, ...flags }), false);
  }
  slice.totalStepCount = 5;
  slice.startIndex = 3;
  assert.equal(read(), null);
  slice.startIndex = 4;
  assert.ok(read());
  delete slice.conversationId;
  assert.equal(read(), null);
  slice.cascadeId = local;
  assert.equal(read(), null);
  slice.cascadeId = remote;
  slice.stepsInSlice = [generation({ inputTokens: Number.MAX_SAFE_INTEGER, cacheReadTokens: 1n })];
  assert.equal(read(), null);
});

test('AC3 switches daemon watches, rejects late replies and restores local data', async t => {
  const { window, slice, requests, navigate, ring, sync } = mount(t, [generation()], local);
  const send = window.__agyStudio.renderMetrics;
  const data = { cascadeId: local, hasData: true, metrics: { ctxRatioStr: '10k / 200k', ctxPct: 5, displayTps: 40 } };
  // Both the metrics bus and the step-plan bar can request the initial local report.
  assert.ok(requests.length && requests.every(id => id === local));
  requests.length = 0;
  assert.equal(window.__ag_last_metrics, null);
  assert.equal(ring.dataset.ctxUsed, '325.9k');
  send({ cascadeId: local, hasData: false });
  sync();
  assert.equal(ring.dataset.ctxState, 'unknown-limit');
  send(data);
  assert.equal(ring.dataset.ctxPct, '5');
  slice.conversationId = remote;
  navigate('/c/' + remote);
  await Promise.resolve().then(() => send({ ...data, metrics: { ctxRatioStr: '190k / 200k', ctxPct: 95 } }));
  sync();
  assert.equal(window.__ag_last_metrics, null);
  assert.equal(ring.dataset.ctxUsed, '325.9k');
  navigate('/workspace?cascadeId=' + encodeURIComponent(remote));
  assert.equal(window.__ag_watched_cascade_id, remote);
  const selected = window.document.createElement('div');
  Object.assign(selected.dataset, { testid: 'conversation-row-sidebar', selected: 'true', cascadeId: remote });
  window.document.body.append(selected);
  navigate('/workspace');
  assert.equal(window.__ag_watched_cascade_id, remote);
  navigate('/c/' + local);
  assert.equal(ring.dataset.ctxPct, '5');
  assert.equal(window.__ag_last_metrics.cascadeId, local);
  assert.deepEqual(requests, ['', local]);
  send({ ...data, metrics: { displayTps: 10 } });
  assert.match(window.__ag_last_metrics.tooltipHtml, /— Context unavailable/);
  send({ ...data, metrics: { ctx: 325891, displayTps: 10 } });
  assert.match(window.__ag_last_metrics.tooltipHtml, /325\.9k tokens · Limit unknown/);
});

test('AC4 separates unavailable, unknown limit and measured zero while keeping both plan buckets', t => {
  const { window, ring, find, field, slice, sync } = mount(t, [], remote, true);
  ring.click();
  const pop = find('#ag-claude-quota-popover');
  const pct = () => pop.querySelector('.ag-qp-pct').textContent;
  assert.equal(ring.dataset.ctxState, 'unavailable');
  assert.equal(find('.agy-ctx-full').textContent, '—');
  assert.equal(pct(), '—');
  assert.match(pop.textContent, /无法获取当前上下文/);
  assert.equal(field('ratio').textContent, '无法获取当前上下文');
  assert.deepEqual([...pop.querySelectorAll('.ag-qp-group-list .ag-qp-pct')].map(el => el.textContent), ['25%', '50%']);
  slice.stepsInSlice.push(generation());
  sync();
  assert.equal(ring.dataset.ctxState, 'unknown-limit');
  assert.equal(ring.dataset.ctxPct, undefined);
  assert.equal(find('.agy-ctx-tight').textContent, '325.9k');
  assert.equal(find('.ag-ctx-ring-arc').style.strokeOpacity, '0');
  assert.match(pop.textContent, /325\.9k tokens · 上限未知/);
  assert.equal(field('pct').textContent, '—');
  assert.equal(parseFloat(field('bar-cached').style.width), 0);
  slice.stepsInSlice.push(generation({ inputTokens: 0n }));
  window.__agyStudioPrefs.patch({ contextLimitOverride: 500000 }, { skipDaemon: true });
  sync();
  assert.equal(ring.dataset.ctxState, 'known');
  assert.equal(pct(), '0%');
  assert.equal(find('.agy-ctx-tight').textContent, '0%');
  slice.stepsInSlice.length = 0;
  sync();
  assert.equal(ring.dataset.ctxUsed, undefined);
  assert.equal(ring.dataset.ctxRatio, undefined);
  assert.equal(ring.dataset.ctxPct, undefined);
  assert.equal(pct(), '—');
});

test('AC5 invalidates model limits and applies live overrides without inventing session statistics', t => {
  const { window, ring, field, find, sync } = mount(t, [generation({ ...usage, model: 'gemini-2.5-flash' })]);
  assert.equal(ring.dataset.ctxState, 'known');
  find('[data-testid="model-selector-trigger"]').textContent = 'Claude Opus';
  sync();
  assert.equal(ring.dataset.ctxState, 'unknown-limit');
  assert.equal(field('ratio').textContent, '325.9k tokens · Limit unknown');
  window.__agyStudioPrefs.patch({ contextLimitOverride: 1000000 }, { skipDaemon: true });
  sync();
  assert.equal(ring.dataset.ctxPct, '33');
  assert.equal(field('ratio').textContent, '325.9k / 1M');
  assert.equal(parseFloat(field('bar-cached').style.width), 32.3);
  assert.equal(parseFloat(field('bar-uncached').style.width), 0.29);
  assert.equal(field('last-cache').textContent, '—');
  assert.equal(field('turns-calls').textContent, '');
  assert.equal(field('output-split').textContent, '');
  assert.equal(window.__ag_last_metrics, null);
});

test('AC6 preserves compacting and compacted summaries without a limit', t => {
  const { ring, slice, find, sync } = mount(t);
  ring.click();
  const checkpoint = { type: 23, status: 2, metadata: { modelUsage: { responseOutputTokens: 5178n } } };
  slice.stepsInSlice.push(checkpoint);
  sync();
  assert.equal(ring.dataset.compactState, 'compacting');
  checkpoint.status = 3;
  sync();
  assert.equal(ring.dataset.compactState, 'compacted');
  assert.equal(find('[data-ag-qp-compact]').dataset.state, 'compacted');
  assert.equal(find('.ag-qp-reset').textContent, 'Compacted (5.2k summary) · limit unknown');
  assert.equal(find('.ag-qp-pct').textContent, '—');
  assert.equal(ring.dataset.ctxPct, undefined);
});
