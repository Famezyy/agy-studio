import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { buildHubDecisions, renderDecisionStrip } from '../../desktop/modules/projects/hub-decision-strip.mjs';
import { buildLogicalProjects, renderHubPortfolio } from '../../desktop/modules/projects/hub-portfolio.mjs';
import { projectMultideviceState } from '../../desktop/modules/projects/projection.mjs';
import { projectHubSeriesKey } from '../../studio/shared/project-hub-classifier.mjs';
import { bulkCategorizeRoutineSeries, DEFAULT_PROJECT_HUB } from '../../studio/shared/project-hub-schema.mjs';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const uuid = '00000000-0000-4000-8000-000000000001';
const remote = host => 'rc~' + host + '~' + uuid;
const repo = { id: 'repo', name: 'MAGA', folderUris: ['file:///repo'] };
const twin = host => ({ id: 'repo', name: 'MAGA', locationId: 'rc~' + host });
const summary = (title, extra = {}) => ({ projectId: 'repo', summary: title, ...extra });
const waiting = { waitingSteps: [{ stepIndex: 3 }] };
const linked = (...hosts) => ({
  ...DEFAULT_PROJECT_HUB,
  groups: [{ id: 'studio', members: ['local::repo', ...hosts.map(host => 'rc~' + host + '::repo')] }],
});

function project(summaries = {}, projects = [repo], offline = []) {
  const locations = projects.filter(p => p.locationId).map(p => ({
    id: p.locationId, label: p.locationId.slice(3) + '-5080',
    availability: offline.includes(p.locationId) ? 'offline' : 'online',
  }));
  return projectMultideviceState({
    state: { sidebarProjects: { projects }, trajectorySummaries: { summaries } }, locations,
  });
}

function dom(t) {
  const { window } = new JSDOM();
  const old = globalThis.document;
  globalThis.document = window.document;
  t.after(() => {
    window.close();
    if (old === undefined) delete globalThis.document;
    else globalThis.document = old;
  });
}

function render(args, options = {}) {
  const portfolio = buildLogicalProjects(args);
  const decisions = buildHubDecisions(args);
  const el = renderHubPortfolio({ ...args, portfolio, decisions, ...options });
  document.body.replaceChildren(el);
  return { portfolio, decisions, el };
}

test('AC1 deduplicates IDs and step hashes, caps at five, and scopes before slicing', t => {
  dom(t);
  const snapshot = project({ root: summary('Root', waiting), other: summary('Other', { projectId: 'b' }) },
    [repo, { id: 'b', name: 'Other' }]);
  snapshot.triage.waiting[0].waitingSteps = [{ waitingStepSha: 'alpha' }, { waitingStepSha: 'beta' }];
  const lock = { id: 'locked', cid: 'root', kind: 'lock', summary: 'Guard', waitingStepSha: 'alpha' };
  const inbox = { coverage: { complete: true }, items: [
    lock, { ...lock, id: 'same-step', kind: 'approval' }, { ...lock, waitingStepSha: '' },
    { id: 'q', cid: 'other', kind: 'question', summary: 'Continue?' },
    { id: 'alert', cid: 'root', kind: 'swarm_alert' },
    { id: 'review', cid: 'root', kind: 'review' },
    { id: 'review2', cid: 'root', kind: 'review' },
    { id: 'land', projectId: 'b', kind: 'landable', summary: 'Ready' },
    { id: 'progress', cid: 'root', kind: 'running' },
  ] };
  const decisions = buildHubDecisions({ snapshot, inbox });
  assert.equal(decisions.totalCount, 7);
  assert.equal(decisions.items.length, 5);
  assert.equal(decisions.overflowCount, 2);
  assert.equal(decisions.isAllClear, false);
  assert.deepEqual(decisions.items.slice(0, 2).map(item => item.waitingStepSha), ['alpha', 'beta']);
  let showed = 0;
  const strip = renderDecisionStrip({ decisions, onShowAll: () => showed++ });
  assert.ok(strip.matches('section.ag-hub-decisions[data-scope="global"]'));
  assert.equal(strip.querySelectorAll('.ag-hub-dec-card').length, 5);
  assert.equal(strip.querySelector('.ag-hub-more').textContent, '+2 更多');
  strip.querySelector('.ag-hub-more').click();
  assert.equal(showed, 1);

  const room = buildHubDecisions({ snapshot, inbox, logicalProjectId: 'local::b' });
  assert.deepEqual(room.items.map(i => i.id), ['q', 'land']);
  const events = [];
  const scoped = renderDecisionStrip({ decisions: room, onAction: evt => events.push(evt) });
  assert.equal(scoped.dataset.scope, 'local::b');
  const buttons = [...scoped.querySelectorAll('button')];
  assert.deepEqual(buttons.map(b => b.textContent), ['去回答', '查看合并']);
  buttons[1].click();
  assert.deepEqual(events, [{ type: 'inspect-land', item: room.items[1] }]);
  const b = buildLogicalProjects({ snapshot, inbox }).coreProjects.find(p => p.name === 'Other');
  assert.equal(b.landableCount, 1);
});

test('AC1 only complete empty coverage shows all clear and the latest substantive output', t => {
  dom(t);
  for (const inbox of [undefined, { coverage: {} }, { coverage: { complete: false } }, { ok: false }]) {
    const decisions = buildHubDecisions({ inbox });
    assert.equal(decisions.isAllClear, false);
    const strip = renderDecisionStrip({ decisions });
    assert.match(strip.textContent, /部分状态同步中|离线受限/);
    assert.doesNotMatch(strip.textContent, /全部清空/);
  }
  const decisions = buildHubDecisions({ inbox: { items: [], coverage: { complete: true } } });
  assert.equal(decisions.isAllClear, true);
  const recentOutputs = [{ ts: 1, title: 'Old' }, { ts: 3, title: 'Noise', substantive: false },
    { ts: 2, title: 'Release', cid: 'root' }];
  let opened;
  const strip = renderDecisionStrip({ decisions, recentOutputs, onAction: e => { opened = e.item; } });
  assert.equal(strip.textContent, '全部清空Release');
  strip.querySelector('.ag-hub-latest').click();
  assert.equal(opened, recentOutputs[2]);
});

test('AC2 linked machines share a card and retain qualified decisions and local menu targets', t => {
  dom(t);
  const snapshot = project({
    [uuid]: summary('Local'), [remote('home')]: summary('Remote', waiting), [remote('lab')]: summary('Lab'),
  }, [twin('home'), repo, twin('lab')]);
  const inbox = { items: [
    { id: 'remote', cid: remote('home'), kind: 'approval', waitingStepSha: 'digest', projectId: '' },
    { id: 'local', cid: uuid, kind: 'approval', waitingStepSha: 'digest' },
  ] };
  const projectHubPrefs = linked('home');
  const calls = [];
  const actions = {
    onStartNewChat: target => calls.push(target), onOpenProjectMenu: (target, anchor) => calls.push([target, anchor]),
    onUnlinkGroup: id => calls.push(id), openRoom: lp => calls.push(lp),
  };
  const { portfolio, el, decisions } = render({ snapshot, projectHubPrefs, inbox }, { actions });
  assert.equal(buildLogicalProjects({ snapshot }).coreProjects.length, 3);
  assert.equal(el.querySelectorAll('.ag-hub-card').length, 2);
  const [group, lab] = portfolio.coreProjects;
  assert.equal(group.logicalId, 'studio');
  assert.equal(group.instances.length, 2);
  assert.equal(group.machines.length, 2);
  assert.equal(group.chats.length, 2);
  assert.equal(group.primaryLocalProject, snapshot.projects[1]);
  assert.equal(group.instances[0].readOnly, true);
  assert.equal(lab.logicalId, 'rc~lab::repo');
  assert.equal(lab.primaryLocalProject, null);
  assert.equal(lab.readOnly, true);
  assert.equal(group.waitingCount, 2);
  assert.deepEqual(decisions.items.map(i => [i.logicalProjectId, i.readOnly]), [['studio', true], ['studio', false]]);
  assert.equal(decisions.items[0].machineLabel, 'home-5080');
  assert.equal(buildHubDecisions({ snapshot, inbox, logicalProjectId: lab.logicalId, projectHubPrefs }).totalCount, 0);
  const [slot, unlinked] = el.querySelectorAll('.ag-hub-card-slot');
  assert.match(slot.querySelector('.ag-hub-machines').textContent, /home-5080 🔒/);
  assert.equal(unlinked.querySelector('[data-action="new-chat"]'), null);
  const trigger = slot.querySelector('.ag-hub-menu-toggle');
  for (const key of ['new-chat', 'project', 'unlink']) {
    trigger.click();
    assert.equal(slot.querySelector('.ag-hub-menu').hidden, false);
    slot.querySelector('[data-action="' + key + '"]').click();
  }
  assert.deepEqual(calls, [group.primaryLocalProject, [group.primaryLocalProject, trigger], 'studio']);
});

test('AC3 three fixed rows, bounded workstations, stale briefs and direct primary actions', t => {
  dom(t);
  const snapshot = project({ root: summary('<img src=x>', { lastModifiedTime: 42 }) },
    [repo, twin('home'), twin('lab'), twin('fourth')]);
  const projectHubPrefs = linked('home', 'lab', 'fourth');
  const calls = [];
  const actions = { openRoom: lp => calls.push(lp), onDecisionAction: e => calls.push(e) };
  const args = { snapshot, projectHubPrefs };
  const idle = render(args, { actions, formatAge: () => '1h' });
  const card = idle.el.querySelector('.ag-hub-card');
  assert.equal(card.querySelectorAll('[data-row]').length, 3);
  assert.equal(card.querySelector('.ag-hub-stage, .ag-hub-primary, img'), null);
  assert.doesNotMatch(card.textContent, /未知/);
  assert.match(card.textContent, /最新：<img src=x> · 1h · 本机/);
  const machines = card.querySelector('.ag-hub-machines').textContent;
  assert.equal(machines.match(/●/g).length, 3);
  assert.match(machines, /\+1$/);
  assert.doesNotMatch(machines, /fourth/);
  card.click();
  assert.equal(calls.pop(), idle.portfolio.coreProjects[0]);
  for (const [kind, label] of [['approval', '待拍板'], ['landable', '可合并']]) {
    const inbox = { items: [{ id: kind, kind, cid: 'root' }] };
    const briefsByProject = new Map([['studio', { stale: true, cached: { brief: { summary: 'Ship it' } } }]]);
    const { el, portfolio } = render({ ...args, inbox, briefsByProject }, { actions });
    const active = el.querySelector('.ag-hub-card');
    assert.ok(active.style.height && active.style.height === card.style.height);
    assert.ok(active.querySelectorAll('*').length <= 7);
    assert.equal(active.querySelectorAll('[data-row]').length, 3);
    assert.equal(active.querySelector('.ag-hub-stage').textContent, label);
    assert.equal(active.querySelector('.ag-hub-needs').textContent, '需要你 1');
    assert.match(active.querySelector('[data-stale="true"]').textContent, /已过期 · Ship it/);
    assert.equal(active.querySelectorAll('.ag-hub-primary').length, 1);
    active.querySelector('.ag-hub-primary').click();
    assert.deepEqual(calls.splice(0), [portfolio.coreProjects[0].primaryAction]);
    if (kind === 'landable') assert.equal(portfolio.coreProjects[0].primaryAction.type, 'inspect-land');
  }
});

test('AC4 human decisions outrank running work and then recency, including empty projects', () => {
  const projects = ['old', 'fresh', 'running', 'land', 'wait', 'empty'].map(id => ({ id, name: id }));
  const snapshot = project(Object.fromEntries(projects.slice(0, 5).map(({ id }, index) =>
    [id, summary(id, { projectId: id, lastModifiedTime: [50, 500, 20, 5, 9][index] })])), projects);
  snapshot.projects[2].chats[0].running = true;
  const inbox = { items: [{ kind: 'landable', projectId: 'land', id: 'ready' },
    { kind: 'question', cid: 'wait', id: 'input' }] };
  const { coreProjects } = buildLogicalProjects({ snapshot, inbox });
  assert.deepEqual(coreProjects.map(p => p.name), ['wait', 'land', 'running', 'fresh', 'old', 'empty']);
  assert.deepEqual(coreProjects.map(p => p.stage), ['待拍板', '可合并', '推进中', '', '', '']);
  assert.equal(coreProjects.at(-1).oneLineStatus, '暂无活跃对话');
  assert.deepEqual(buildLogicalProjects({ snapshot, inbox, query: 'FRESH' }).coreProjects.map(p => p.name), ['fresh']);
});

test('AC5 routine series retain worker approvals, observed days and reversible triage controls', t => {
  dom(t);
  const snapshot = project({
    first: summary('Audit #1'), second: summary('Audit #2'), third: summary('Audit #3'),
    child: summary('Worker', { parentConversationId: 'first', ...waiting }), core: summary('Design'),
  });
  const now = Date.now(), day = 86400000;
  const root = snapshot.triage.waiting[0];
  root.observedAt = now;
  root.observations = [
    { observedAt: now - day, running: true }, { observedAt: now - day * 2, status: 'idle' },
    { observedAt: now - day * 3, running: true, offlineCache: true },
  ];
  const calls = [];
  const actions = {
    onBulkMarkRoutine: series => calls.push(series), onDismissBulk: () => calls.push('dismiss'),
    onToggleRoutine: () => calls.push('toggle'), onLinkProject: lp => calls.push(lp),
    onToggleProjectCategory: (lp, cat) => calls.push([lp, cat]),
  };
  const before = render({ snapshot }, { actions });
  assert.equal(before.portfolio.routineProjects.length, 0);
  const series = before.portfolio.suspectedRoutineSeries;
  assert.equal(series.length, 1);
  assert.equal(series[0].count, 3);
  before.el.querySelector('[data-routine="confirm"]').click();
  before.el.querySelector('[data-routine="dismiss"]').click();
  const core = before.portfolio.coreProjects[0];
  for (const key of ['link', 'routine']) {
    before.el.querySelector('.ag-hub-menu-toggle').click();
    before.el.querySelector('[data-action="' + key + '"]').click();
  }
  assert.deepEqual(calls.splice(0), [series, 'dismiss', core, [core, 'routine']]);
  assert.equal(render({ snapshot }, { bulkDismissed: true }).el.querySelector('.ag-hub-routine-banner'), null);
  const projectHubPrefs = bulkCategorizeRoutineSeries(DEFAULT_PROJECT_HUB, series);
  const inbox = { items: [{ cid: 'child', rootCid: 'first', kind: 'approval', id: 'worker', waitingStepSha: 'sha' }] };
  const args = { snapshot, projectHubPrefs, inbox };
  const collapsed = render(args, { actions });
  assert.equal(collapsed.el.querySelector('.ag-hub-routine-row'), null);
  collapsed.el.querySelector('.ag-hub-routine-strip button').click();
  assert.equal(calls.pop(), 'toggle');
  const { portfolio, el, decisions } = render(args, { actions, routineExpanded: true });
  assert.equal(decisions.totalCount, 1);
  assert.equal(decisions.items[0].cid, 'child');
  assert.equal(decisions.items[0].rootCid, 'first');
  assert.equal(el.querySelector('.ag-hub-dec-card button').textContent, '去批准');
  const routine = portfolio.routineProjects[0];
  assert.equal(routine.waitingCount, 1);
  assert.equal(routine.seriesKey, series[0].key);
  assert.equal(portfolio.coreProjects[0].waitingCount, 0);
  const dots = [...el.querySelectorAll('.ag-hub-routine-strip [data-state]')];
  assert.deepEqual(dots.map(d => d.dataset.state), [...Array(11).fill('unknown'), 'idle', 'active', 'waiting']);
  el.querySelector('.ag-hub-routine-row button:last-child').click();
  assert.deepEqual(calls, [[routine, 'core']]);
});

test('AC5 explicit series overrides instance and group, offline rooms stay read-only', t => {
  dom(t);
  const snapshot = project({
    a: summary('Keep'), b: summary('Recurring'), [remote('home')]: summary('Remote'),
    [remote('lab')]: summary('Archive', waiting),
  }, [repo, twin('home'), twin('lab')], ['rc~lab']);
  const series = projectHubSeriesKey(snapshot.projects[0].chats.find(c => c.id === 'b'));
  const projectHubPrefs = { ...linked('home'), categories: [
    { scope: 'group', key: 'studio', value: 'routine' },
    { scope: 'instance', key: 'local::repo', value: 'core' },
    { scope: 'series', key: series, value: 'routine' },
  ] };
  const calls = [];
  const actions = { onToggleOffline: () => calls.push('toggle'), openRoom: lp => calls.push(lp) };
  const args = { snapshot, projectHubPrefs };
  const { portfolio, el, decisions } = render(args, { actions });
  assert.deepEqual(portfolio.coreProjects.flatMap(p => p.chats.map(c => c.id)), ['a']);
  assert.equal(portfolio.routineProjects.length, 2);
  assert.equal(decisions.totalCount, 0);
  assert.equal(el.querySelectorAll('.ag-hub-offline button').length, 1);
  el.querySelector('.ag-hub-offline button').click();
  const expanded = render(args, { actions, offlineExpanded: true });
  expanded.el.querySelector('.ag-hub-offline button:last-child').click();
  assert.equal(calls[0], 'toggle');
  assert.equal(calls[1].readOnly, true);
  assert.equal(calls[1].primaryLocalProject, null);
});

test('AC6 both components use pure DOM with no HTML sinks or extra observer', () => {
  for (const name of ['hub-portfolio', 'hub-decision-strip']) {
    const source = readFileSync(new URL('../../desktop/modules/projects/' + name + '.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|MutationObserver/);
    assert.ok(source.split('\n').length < 500);
  }
});
