import '../hermetic-preload.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { loadStudioPrefs, saveStudioPrefs } from '../../core/daemon/prefs-bundle.mjs';
import { DEFAULT_PROJECT_HUB, validateProjectHubPrefs } from '../../studio/shared/project-hub-schema.mjs';
import { createProjectMapCoverage, createProjectMapNode } from '../../studio/shared/project-map-schema.mjs';

const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const bundle = read('user/custom.js');
const styles = read('studio/styles/00-tokens.css') + read('studio/styles/projects-grid-modal.css');
const view = '#ag-claude-projects-view';
const localCard = '.ag-hub-card[data-logical-id="local::repo"]';
const remote = 'rc~home~00000000-0000-4000-8000-000000000001';
const chat = summary => ({
  projectId: 'repo', summary, lastModifiedTime: 1800000000, annotations: { lastUserViewTime: 1800000000 },
});
const inbox = (complete, ...items) => ({ ok: true, items, coverage: { complete } });
const local = { id: 'repo', name: 'MAGA', folderUris: ['file:///repo'] };
const twin = { id: 'repo', locationId: 'rc~home', name: 'agy-studio' };

function launch(t, { getInbox = () => inbox(false), readMap, summaries, projects = [local, twin],
  stateDir, noStore = false, disconnected = false } = {}) {
  if (!stateDir) {
    stateDir = mkdtempSync(join(tmpdir(), 'hub-wiring-'));
    t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  }
  const prefs = () => loadStudioPrefs({ stateDir });
  const { window } = new JSDOM('<!doctype html><aside class="bg-sidebar">' +
    '<button data-testid="automations-button"></button><button data-testid="customize-sidebar-button"></button>' +
    '<div data-testid="conversation-list-sidebar"></div></aside>', {
    url: 'https://127.0.0.1/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => { window.__agyStudio?.dispose(); window.close(); });
  const doc = window.document;
  const find = selector => doc.querySelector(selector);
  const all = selector => [...doc.querySelectorAll(selector)];
  const click = selector => {
    const target = find(selector);
    assert.ok(target, selector);
    target.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  };
  const escape = () => doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  const controls = {
    filterBy: ['env:local'], toggleFilter: t.mock.fn(),
    locations: [{ id: 'local' }, { id: 'rc~home', availability: 'online', label: 'Home PC' }],
  };
  const state = {
    sidebarProjects: { projects },
    trajectorySummaries: { summaries: summaries ?? { root: chat('Build'), [remote]: chat('Remote work') }, indexes: {} },
  };
  find('[data-testid="customize-sidebar-button"]').__reactFiber$env = { memoizedProps: controls };
  if (!noStore) find('[data-testid="conversation-list-sidebar"]').__reactFiber$store = {
    memoizedProps: { sidebarStore: { getState: () => state } },
  };
  const calls = [];
  const requests = name => calls.filter(call => call.name === name).map(call => call.payload);
  window.TextEncoder = TextEncoder;
  window.ctx = { modules: { i18n: true, claudeUxProjects: true }, studioPrefs: prefs(), onCleanup() {} };
  if (!disconnected) window.__agProjectCall = (name, payload) => {
    calls.push({ name, payload: structuredClone(payload) });
    if (name === 'studio.inbox.get') return getInbox(payload);
    if (name === 'project.map.read') return readMap?.(payload) ?? { ok: false };
    if (name === 'project.map.synthesize') return { ok: true, cached: null };
    if (name === 'studio.prefs.get') return { ok: true, prefs: prefs() };
    if (name === 'studio.prefs.save') return saveStudioPrefs(payload, { stateDir });
    return { ok: false, error: 'unknown_action' };
  };
  window.eval(bundle);
  const open = () => click('#ag-claude-projects-nav-btn');
  open();
  return { window, doc, find, all, click, escape, open, state, controls, requests, stateDir, hub: () => prefs().projectHub };
}

test('W1 Cockpit opens across online terminals and preserves Queue, By terminal and sidebar filters', t => {
  const { all, find, click, open, requests, controls } = launch(t);
  assert.equal(find(view).dataset.agProjView, 'hub');
  assert.deepEqual(all(view + ' [data-view]').map(tab => tab.textContent), ['驾驶舱', '队列', '按终端']);
  assert.ok(find('.ag-hub-decisions'));
  assert.ok(find('.ag-hub-routine-strip'));
  assert.equal(all('.ag-hub-grid .ag-hub-card').length, 2);
  assert.deepEqual(all('.ag-hub-terminal-section').map(section => section.dataset.terminalId), ['local', 'rc~home']);
  assert.match(find('[data-terminal-id="rc~home"] .ag-hub-terminal-head').textContent, /Home PC/);
  click('[data-view="queue"]');
  assert.equal(all(view + ' [data-ag-chat-id]').length, 2);
  click('[data-view="machines"]');
  assert.equal(all('.ag-proj-machine').length, 2);
  assert.equal(requests('studio.inbox.get').length, 1);
  open();
  open();
  assert.equal(find(view).dataset.agProjView, 'hub');
  assert.equal(requests('studio.inbox.get').length, 2);
  assert.deepEqual(controls.filterBy, ['env:local']);
  assert.equal(controls.toggleFilter.mock.callCount(), 0);
});

test('W2 global inbox normalizes children, protects coverage and discards a late response', async t => {
  const pending = [];
  const { window, state, find, requests, click } = launch(t, {
    summaries: { root: chat('Root'), child: { ...chat('Worker'), parentConversationId: 'root', status: 2 } },
    getInbox() {
      const request = Promise.withResolvers();
      pending.push(request);
      return request.promise;
    },
  });
  assert.match(find('.ag-hub-decisions').textContent, /部分状态同步中/);
  const [payload] = requests('studio.inbox.get');
  assert.ok(!('projectId' in payload));
  const child = payload.liveConversations.find(item => item.id === 'child');
  assert.equal(child.status, 'RUNNING');
  assert.equal(child.parentConversationId, 'root');
  const refresh = () => {
    state.trajectorySummaries.summaries = { ...state.trajectorySummaries.summaries };
    window.__agyStudio.kernel.flush(true);
  };
  pending[0].resolve(inbox(false));
  await settle();
  assert.doesNotMatch(find('.ag-hub-decisions').textContent, /全部清空/);
  refresh();
  pending[1].resolve(inbox(true));
  await settle();
  assert.match(find('.ag-hub-decisions').textContent, /全部清空/);
  refresh();
  refresh();
  assert.equal(pending.length, 4);
  pending[3].resolve(inbox(true, { kind: 'question', cid: 'child', rootCid: 'root', summary: 'Proceed?' }));
  await settle();
  pending[2].resolve(inbox(true));
  await settle();
  assert.match(find('.ag-hub-dec-card').textContent, /Proceed/);
  click('.ag-hub-dec-card button');
  assert.equal(window.location.pathname, '/c/child');
  assert.equal(find(view), null);
});

test('W3 missing store permits disk fallback and disconnected rooms stay deterministic', async t => {
  const empty = launch(t, { noStore: true });
  assert.deepEqual(empty.requests('studio.inbox.get'), [{}]);
  const offline = launch(t, { disconnected: true });
  assert.match(offline.find('.ag-hub-decisions').textContent, /离线受限/);
  offline.click(localCard);
  await settle();
  assert.ok(offline.find('.ag-hub-kanban'));
  offline.click('[data-control="map"]');
  assert.equal(offline.find('svg.ag-hub-map').dataset.mode, 'chronological');
});

test('W4 room scopes decisions, upgrades SVG, opens evidence and backs out in two steps', async t => {
  const map = Promise.withResolvers();
  const { find, all, click, escape, requests } = launch(t, {
    getInbox: () => inbox(true, { kind: 'review', cid: 'root' }, { kind: 'approval', cid: remote }),
    readMap: () => map.promise,
  });
  await settle();
  assert.equal(all('.ag-hub-dec-card').length, 2);
  click(localCard);
  assert.equal(find('.ag-hub-room .ag-hub-decisions').dataset.scope, 'local::repo');
  assert.deepEqual(all('.ag-hub-dec-card').map(el => el.dataset.cid), ['root']);
  assert.ok(find('[data-control="kanban"][aria-pressed="true"]'));
  assert.equal(find('[data-control="map"]').textContent, '轨道图');
  click('[data-control="map"]');
  assert.equal(find('.ag-hub-map-wrap svg').dataset.mode, 'chronological');
  const [input] = requests('project.map.read');
  assert.equal(input.dirPath, '/repo');
  assert.deepEqual(input.conversations.map(item => item.cid), ['root']);
  const observedAt = Date.now();
  map.resolve({
    ok: true, coverage: createProjectMapCoverage({ hasGit: true, hasWorktrees: true, observedAt }),
    nodes: [createProjectMapNode({
      id: 'worktree:/repo', kind: 'worktree', label: 'main', meta: { branch: 'main', path: '/repo' },
      evidenceId: 'tree', source: 'git', observedAt,
    })], edges: [],
  });
  await settle();
  assert.equal(find('.ag-hub-map').dataset.mode, 'git-graph');
  click('[data-node-id="worktree:/repo"]');
  assert.match(find('.ag-hub-room-body > .ag-hub-drawer').textContent, /git · tree/);
  escape();
  assert.ok(find(localCard));
  assert.equal(find('.ag-hub-room'), null);
  click(localCard);
  click('.ag-hub-room-header button');
  assert.ok(find('.ag-hub-portfolio'));
  assert.equal(requests('studio.inbox.get').length, 1);
  escape();
  assert.equal(find(view), null);
});

test('W5 linked terminal cards share a room, persist revisions and support undo', async t => {
  const { find, all, click, hub, requests } = launch(t);
  await settle();
  click(localCard + ' .ag-hub-menu-toggle');
  const link = '.ag-hub-menu:not([hidden]) [data-action="link"]';
  assert.equal(find(link).textContent, '关联为同一项目');
  click(link);
  assert.equal(all('.ag-hub-link-popover button').length, 1);
  click('.ag-hub-link-popover [data-instance-key="rc~home::repo"]');
  assert.equal(hub().rev, 1);
  assert.deepEqual(hub().groups[0].members, ['local::repo', 'rc~home::repo']);
  const linked = () => all('.ag-hub-workstations[data-linked="true"]').map(el => el.textContent);
  assert.deepEqual(linked(), ['↔ 已关联 Home PC', '↔ 已关联 本机']);
  assert.deepEqual(all('.ag-hub-card').map(el => el.dataset.logicalId), [hub().groups[0].id, hub().groups[0].id]);
  click('[data-terminal-id="rc~home"] .ag-hub-card');
  assert.equal(all('.ag-hub-kanban .ag-hub-node-card').length, 2);
  click('.ag-hub-room-header button');
  click('.ag-hub-menu-toggle');
  assert.equal(find('[data-action="unlink"]').textContent, '解除关联');
  click('[data-action="unlink"]');
  assert.equal(all('.ag-hub-card').length, 2);
  assert.deepEqual(linked(), []);
  assert.deepEqual(hub().groups, []);
  click('#ag-projects-float-toast button');
  assert.deepEqual(linked(), ['↔ 已关联 Home PC', '↔ 已关联 本机']);
  assert.deepEqual(requests('studio.prefs.save').map(p => p.projectHub.rev), [1, 2, 3]);
  assert.equal(requests('studio.inbox.get').length, 1);
});

test('W6 hints prioritize the remote twin, routine edits and bulk classification remain reversible', t => {
  const { click, find, all, hub } = launch(t, {
    projects: [local, { id: 'other', name: 'AAA' }, twin],
    summaries: { a: chat('Audit'), b: chat('Audit'), c: chat('Audit'), [remote]: chat('Review') },
  });
  const option = action => localCard + ' + .ag-hub-menu [data-action="' + action + '"]';
  click(localCard + ' .ag-hub-menu-toggle');
  click(option('link'));
  assert.equal(find('.ag-hub-link-popover button').dataset.instanceKey, 'rc~home::repo');
  click('.ag-hub-routine-banner [data-routine="confirm"]');
  assert.equal(hub().categories[0].scope, 'series');
  click('.ag-hub-routine-strip > button');
  assert.equal(all('.ag-hub-dots .ag-hub-dot').length, 14);
  click('#ag-projects-float-toast button');
  assert.deepEqual(hub().categories, []);
  click(localCard + ' .ag-hub-menu-toggle');
  click(option('routine'));
  assert.equal(find(localCard), null);
  assert.deepEqual(hub().categories, [{ scope: 'instance', key: 'local::repo', value: 'routine' }]);
  click('.ag-hub-routine-row button:last-child');
  assert.ok(find(localCard));
  assert.equal(hub().rev, 4);
});

test('W7 inspect-land opens the conversation without invoking a landing operation', async t => {
  const { click, requests, window } = launch(t, {
    getInbox: () => inbox(true, { kind: 'landable', cid: 'root', branch: 'feature' }),
  });
  await settle();
  click(localCard + ' .ag-hub-primary');
  assert.equal(window.location.pathname, '/c/root');
  assert.equal(requests('git.receipt.land').length, 0);
});

test('W8 synthesis survives reloads and only explicit Gemini generation receives the session key', async t => {
  async function configure(ui, provider) {
    ui.click('.ag-hub-brief-bar button[aria-expanded]');
    const select = ui.find('.ag-hub-engine-settings select');
    select.value = provider;
    select.dispatchEvent(new ui.window.Event('change'));
    if (provider === 'gemini') ui.find('.ag-hub-engine-settings [type=password]').value = 'session-secret';
    ui.click('.ag-hub-engine-settings button');
    await settle();
  }
  const first = launch(t);
  first.click(localCard);
  await configure(first, 'openai-compatible');
  assert.deepEqual(first.hub().synthesis, {
    provider: 'openai-compatible', model: 'deepseek-1214', baseUrl: 'http://127.0.0.1:8000/v1',
  });
  const ui = launch(t, { stateDir: first.stateDir });
  ui.click(localCard);
  await settle();
  const calls = () => ui.requests('project.map.synthesize');
  assert.equal(calls()[0].provider, 'openai-compatible');
  assert.equal(calls()[0].cacheOnly, true);
  await configure(ui, 'gemini');
  assert.equal(ui.hub().synthesis.provider, 'gemini');
  assert.equal(calls().at(-1).apiKey, undefined);
  assert.equal(calls().at(-1).baseUrl, undefined);
  ui.click('.ag-hub-brief-bar > button:first-of-type');
  await settle();
  assert.equal(calls().at(-1).force, true);
  assert.equal(calls().at(-1).apiKey, 'session-secret');
  assert.doesNotMatch(JSON.stringify(ui.requests('studio.prefs.save')), /apiKey|session-secret/);
  assert.doesNotMatch(readFileSync(join(ui.stateDir, 'studio-prefs.json'), 'utf8'), /session-secret/);
  const count = calls().length;
  await configure(ui, 'disabled');
  assert.deepEqual(ui.hub().synthesis, DEFAULT_PROJECT_HUB.synthesis);
  assert.equal(ui.hub().rev, 3);
  assert.equal(calls().length, count);
});

test('W9 legacy defaults, secret stripping, endpoint validation and total UTF-8 cap', () => {
  const old = { v: 1, rev: 5, groups: [], categories: [] };
  const validate = synthesis => validateProjectHubPrefs({ ...old, synthesis });
  assert.deepEqual(validate(undefined), { ...DEFAULT_PROJECT_HUB, rev: 5 });
  const localModel = { provider: 'openai-compatible', model: 'local/1214', baseUrl: 'http://localhost:8000/v1' };
  assert.deepEqual(validate({ ...localModel, apiKey: 'secret', token: 'secret' }).synthesis, localModel);
  for (const baseUrl of ['http://example.org', 'https://key@host', 'https://host/v1?key=secret', 'file:///tmp']) {
    assert.equal(validate({ ...localModel, baseUrl }), null);
  }
  assert.equal(validate({ provider: 'unknown' }), null);
  const categories = [{ scope: 'series', key: '界'.repeat(21750), value: 'routine' }];
  assert.ok(validateProjectHubPrefs({ ...old, categories }));
  assert.equal(validateProjectHubPrefs({ ...old, categories, synthesis: { ...localModel, model: 'x'.repeat(120) } }), null);
});

test('W10 light and dark layouts share the grid, split canvas and 320px drawer', t => {
  const { doc, find, window, click } = launch(t, { summaries: {
    root: { ...chat('Build'), annotations: { markedAsUnread: true } },
    child: { ...chat('Worker'), parentConversationId: 'root' },
    other: chat('Release'), check: { ...chat('Verify'), parentConversationId: 'other' },
  } });
  const style = doc.createElement('style');
  style.textContent = styles;
  doc.head.append(style);
  const computed = selector => window.getComputedStyle(find(selector));
  for (const theme of ['light', 'dark']) {
    doc.documentElement.dataset.agThemeMode = theme;
    assert.equal(computed('.ag-hub-grid').display, 'grid');
    assert.equal(computed('.ag-hub-grid').gap, '14px');
    assert.equal(computed('.ag-hub-dec-filters [aria-pressed="true"]').fontVariantNumeric, 'tabular-nums');
    assert.ok(find('.ag-hub-dec-card[data-kind="report"]'));
    assert.equal(find('.ag-hub-card').style.height, '9rem');
    click(localCard);
    assert.equal(computed('.ag-hub-kanban').display, 'grid');
    assert.equal(computed('.ag-hub-node-card').height, '88px');
    click('[data-node-id="conversation:root"]');
    assert.equal(computed('.ag-hub-room-body').display, 'flex');
    assert.equal(computed('.ag-hub-map-wrap').overflow, 'auto');
    assert.equal(computed('.ag-hub-drawer').flexBasis, '320px');
    click('[data-control="map"]');
    click('[data-control="day"]');
    const selected = find('.ag-hub-node-card[data-selected="true"]');
    selected.dispatchEvent(new window.Event('pointerenter'));
    assert.equal(Number(computed('.ag-hub-node-card[data-dim]').opacity), .32);
    assert.equal(Number(computed('path[data-dim]').opacity), .16);
    assert.equal(computed('path[data-highlight]').opacity, '1');
    selected.dispatchEvent(new window.Event('pointerleave'));
    assert.equal(find('.ag-hub-flow-canvas [data-dim]'), null);
    click('.ag-hub-room-header button');
  }
});

test('W11 overflow exposes unbound local worktrees for read-only inspection', async t => {
  const approvals = Array.from({ length: 5 }, (_, i) => ({ id: 'a' + i, kind: 'approval', cid: 'c' + i }));
  const { requests, click, all } = launch(t, {
    getInbox: () => inbox(true, ...approvals, {
      kind: 'landable', projectId: 'repo', branch: 'feature', worktreePath: '/repo-wt', summary: 'Ready',
    }),
  });
  await settle();
  assert.equal(all('.ag-hub-dec-card').length, 5);
  click('.ag-hub-more');
  click('.ag-hub-overflow button');
  assert.deepEqual(requests('git.landingStatus.get'), [{
    dirPath: '/repo', repoRoot: '/repo', worktreePath: '/repo-wt', force: true,
  }]);
  assert.equal(requests('git.receipt.land').length, 0);
});
