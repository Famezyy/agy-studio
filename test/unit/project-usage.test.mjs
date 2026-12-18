import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { EVENT_PROJECTS_RENDERED, EVENT_PROJECTS_USAGE_UPDATED } from '../../desktop/core/dom.mjs';
import { createProjectUsageRuntime } from '../../desktop/modules/project-usage.mjs';
import { buildPeriodSpans, localDay } from '../../desktop/modules/usage-card-core.mjs';

function setup(t, markup, respond) {
  const { window } = new JSDOM('<html data-ag-ux-lang="zh"><body>' +
    '<section id="ag-claude-projects-view" data-open="true">' + markup + '</section></body></html>',
  { url: 'https://localhost/' });
  const calls = [];
  window.__ag_last_metrics = { cascadeId: 'active' };
  window.__agProjectCall = (name, payload) => {
    calls.push([name, structuredClone(payload)]);
    return respond(payload);
  };
  const previous = {};
  for (const key of ['window', 'document', 'localStorage']) {
    previous[key] = globalThis[key];
    globalThis[key] = window[key];
  }
  const runtime = createProjectUsageRuntime();
  t.after(() => {
    runtime.dispose();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    window.close();
  });
  const render = () => window.dispatchEvent(new window.CustomEvent(EVENT_PROJECTS_RENDERED));
  return { window, calls, render, runtime, find: selector => window.document.querySelector(selector) };
}

const slot = '<div id="agy-pd-usage-slot" data-ag-pd-proj-id="p" data-ag-pd-dir="/repo" data-ag-pd-chat-ids="root,old,child"></div>';
const toggle = '[data-agy-usage-action="toggle"]';

test('Project usage defaults open with today and share, includes archived and worker IDs and toggles in place', async t => {
  const days = buildPeriodSpans(localDay(), 'day', 0);
  const record = (index, output, requests, name) => ({
    date: days.at(index).from, output, requests, models: [{ name, output, requests }],
  });
  const { render, calls, find, runtime } = setup(t, slot, () => ({ ok: true, globalTotalTokens: 276400000, days: [
    record(-8, 90000000, 400, 'Earlier'), record(-7, 200000, 12, 'Other'), record(-1, 48000000, 300, 'Atlas'),
  ] }));
  render();
  render();
  await settle();
  assert.deepEqual(calls, [['studio.usage.get', {
    conversationIds: ['root', 'old', 'child'], projectDir: '/repo', force: false, activeId: 'active',
  }]]);
  const card = find('#agy-pd-usage-slot #agy-pd-usage-card');
  assert.equal(find(toggle).getAttribute('aria-expanded'), 'true');
  assert.ok(card.querySelector('.ag-ov-card-body'));
  find(toggle).click();
  assert.equal(card.children.length, 1);
  assert.equal(find(toggle).getAttribute('aria-expanded'), 'false');
  assert.equal(find(toggle).textContent, '项目用量');
  assert.equal(find('.ag-ov-hdr-toggle svg.ag-ov-chev').dataset.open, 'false');
  assert.equal(find('.agy-usage-hdr-right .ag-ov-tabular').textContent, '今日 48.0M');
  assert.equal(find('.agy-usage-hdr-right .agy-usage-share-pill').textContent, '50%');
  assert.equal(find('.agy-usage-hdr-right .ag-ov-icon-btn').title, '刷新项目用量');
  assert.equal(find('.ag-ov-card-body'), null);
  find(toggle).click();
  assert.equal(find('#agy-pd-usage-card'), card);
  assert.equal(find(toggle).getAttribute('aria-expanded'), 'true');
  assert.equal(find('.ag-ov-chev').dataset.open, 'true');
  assert.equal(JSON.parse(localStorage.getItem('agy_studio_project_usage_ui_v2')).open, true);
  assert.equal(card.querySelectorAll('.agy-usage-kpi').length, 3);
  assert.equal(card.querySelectorAll('.agy-usage-bar').length, 14);
  assert.match(find('.agy-usage-models').textContent, /Atlas/);
  for (const period of ['week', 'month', 'day']) {
    const selector = '[data-agy-usage-period="' + period + '"]';
    find(selector).click();
    assert.equal(find(selector).getAttribute('aria-pressed'), 'true');
  }
  find('[data-agy-usage-action="refresh"]').click();
  await settle();
  assert.equal(calls[1][1].force, true);
  runtime.dispose();
  render();
  assert.equal(find('#agy-pd-usage-card'), null);
  assert.equal(calls.length, 2);
});

test('AC3 Codex-only directories request usage and a late response cannot replace a new project', async t => {
  const pending = Promise.withResolvers();
  const { render, calls, find } = setup(t, slot, payload => payload.projectDir === '/repo'
    ? pending.promise : { ok: true, days: [{ date: localDay(), output: 5000 }] });
  render();
  Object.assign(find('#agy-pd-usage-slot').dataset, { agPdProjId: 'q', agPdChatIds: '', agPdDir: '/codex' });
  render();
  await settle();
  assert.deepEqual(calls[1][1], { conversationIds: [], projectDir: '/codex', force: false, activeId: 'active' });
  pending.resolve({ ok: true, days: [] });
  await settle();
  assert.equal(find('.agy-usage-hdr-right .ag-ov-tabular').textContent, '今日 5.0k');
});

test('Project usage shows cumulative usage on quiet days and restores explicit open false', async t => {
  const { render, find, runtime } = setup(t, slot, () => ({
    ok: true, days: [{ date: '2025-01-01', output: 7500 }],
  }));
  render();
  await settle();
  assert.equal(find('.agy-usage-hdr-right .ag-ov-tabular').textContent, '累计 7.5k');
  assert.equal(find('.agy-usage-share-pill'), null);
  find(toggle).click();
  assert.equal(JSON.parse(localStorage.getItem('agy_studio_project_usage_ui_v2')).open, false);
  runtime.dispose();
  const restored = createProjectUsageRuntime();
  try {
    render();
    await settle();
    assert.equal(find('.ag-ov-chev').dataset.open, 'false');
    assert.equal(find('.ag-ov-card-body'), null);
  } finally { restored.dispose(); }
});

test('Hero and per-chat pills hydrate while collapsed, survive row replacement and hide at zero', async t => {
  const markup = '<span id="agy-pd-hero-usage" hidden></span>' +
    '<span data-ag-pd-chat-usage="root" hidden></span><span data-ag-pd-chat-usage="old" hidden></span>';
  const { render, find, calls } = setup(t, markup + slot, ({ force }) => force
    ? { ok: true, days: [], byChat: {} }
    : { ok: true, days: [{ date: localDay(), output: 3100000000 }],
      byChat: { root: { totalTokens: 34200000 }, old: { totalTokens: 0 } } });
  render();
  const hero = find('#agy-pd-hero-usage'), pill = find('[data-ag-pd-chat-usage="root"]');
  assert.ok(hero.hidden && pill.hidden);
  find(toggle).click();
  await settle();
  assert.equal(find('.ag-ov-card-body'), null);
  assert.equal(hero.textContent, '累计 3.10B');
  assert.equal(pill.textContent, '34.2M');
  assert.ok(!hero.hidden && !pill.hidden);
  assert.ok(find('[data-ag-pd-chat-usage="old"]').hidden);
  const replacement = pill.cloneNode(false);
  replacement.hidden = true;
  pill.replaceWith(replacement);
  render();
  assert.equal(replacement.textContent, '34.2M');
  assert.equal(replacement.hidden, false);
  assert.equal(calls.length, 1);
  find('[data-agy-usage-action="refresh"]').click();
  await settle();
  assert.ok(hero.hidden && replacement.hidden);
  assert.equal(replacement.textContent, '');
});

test('AC3 grid forwards local projectDirs, formats tiers and publishes totals once per request', async t => {
  const badge = '<span class="ag-proj-card-usage" data-ag-proj-usage-badge hidden></span>';
  const byProject = { p: { totalTokens: 48200000 }, q: { totalTokens: 0 } };
  const { window, render, calls, find } = setup(t,
    '<article class="ag-proj-card" data-ag-proj-id="p" data-ag-proj-chat-ids="root,old,child" data-ag-proj-dir="/repo">' + badge + '</article>' +
    '<article class="ag-proj-card" data-ag-proj-id="q" data-ag-proj-chat-ids="" data-ag-proj-dir="/q">' + badge + '</article>' +
    '<article class="ag-proj-card" data-ag-proj-id="rc~home~p"></article>',
    () => ({ ok: true, byProject, globalTotalTokens: 60000000 }));
  const events = [];
  window.addEventListener(EVENT_PROJECTS_USAGE_UPDATED, event => events.push(event.detail));
  render();
  await settle();
  render();
  assert.deepEqual(calls, [['studio.usage.get', {
    projectGroups: { p: ['root', 'old', 'child'], q: [] }, projectDirs: { p: '/repo', q: '/q' }, activeId: 'active',
  }]]);
  assert.deepEqual(events, [{ byProject, globalTotalTokens: 60000000 }]);
  const first = find('[data-ag-proj-usage-badge]');
  assert.equal(first.hidden, false);
  assert.equal(first.textContent, '48.2M');
  assert.equal(first.dataset.usageTier, 'mid');
  assert.equal(first.parentElement.dataset.usageTier, 'mid');
  assert.equal(find('[data-ag-proj-id="q"] span').hidden, true);
});
