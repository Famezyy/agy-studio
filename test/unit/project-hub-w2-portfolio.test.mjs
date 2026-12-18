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
  const buttons = [...scoped.querySelectorAll('.ag-hub-dec-card button')];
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

test('V2 attention filters all priorities before truncation and opens only unread core reports', t => {
  dom(t);
  const unread = { annotations: { markedAsUnread: true } };
  const snapshot = project({
    local: summary('Local update', unread), [remote('home')]: summary('Ship candidate', { ...unread, lastModifiedTime: 99 }),
    [remote('lab')]: summary('Daily cron', unread), [remote('away')]: summary('Disconnected', unread),
    cached: summary('Cached', { offlineRemoteControlCache: true, ...unread }),
    cron: summary('Nightly audit', unread), busy: summary('Compiling', { ...unread, status: 2 }),
    ask: summary('Permission', { ...waiting, ...unread }), standalone: { summary: 'Outside', ...unread },
  }, [repo, twin('home'), twin('lab'), twin('away')], ['rc~away']);
  const series = projectHubSeriesKey(snapshot.projects[0].chats.find(c => c.id === 'cron'));
  const projectHubPrefs = { ...DEFAULT_PROJECT_HUB, categories: [
    { scope: 'instance', key: 'rc~lab::repo', value: 'routine' },
    { scope: 'series', key: series, value: 'routine' },
  ] };
  const inbox = { items: [
    { kind: 'question', cid: 'q' }, { kind: 'lock', cid: 'locked' },
    { kind: 'landable', projectId: 'repo' }, { kind: 'review', cid: 'review' },
    { kind: 'swarm_alert', cid: 'swarm' }, { kind: 'approval', cid: 'cached' },
    { kind: 'approval', cid: remote('away') }, { kind: 'approval', cid: remote('unknown') },
    { kind: 'report', cid: 'cron' },
  ] };
  const calls = [];
  const { el, portfolio, decisions } = render({ snapshot, inbox, projectHubPrefs }, {
    formatAge: sec => sec === 99 ? '2 分钟前' : '', actions: { onDecisionAction: event => calls.push(event) },
  });
  const strip = el.querySelector('.ag-hub-decisions');
  const kinds = () => [...strip.querySelectorAll('.ag-hub-dec-card')].map(c => c.dataset.kind);
  const pill = name => strip.querySelector('[data-category="' + name + '"]');
  assert.equal(decisions.totalCount, 8);
  assert.deepEqual(kinds(), ['lock', 'approval', 'question', 'swarm_alert', 'review']);
  assert.deepEqual([...strip.querySelectorAll('[data-category]')].map(p => p.textContent),
    ['全部 (8)', '待批准 (3)', '新汇报 (2)', '待合并 (3)']);
  strip.querySelector('.ag-hub-more').click();
  assert.equal(strip.querySelectorAll('.ag-hub-overflow button').length, 3);
  pill('report').click();
  assert.equal(pill('report').getAttribute('aria-pressed'), 'true');
  assert.equal(strip.querySelector('.ag-hub-overflow, .ag-hub-more'), null);
  assert.deepEqual(kinds(), ['report', 'report']);
  const [home, local] = strip.querySelectorAll('.ag-hub-dec-card');
  assert.deepEqual([home.dataset.cid, local.dataset.cid], [remote('home'), 'local']);
  assert.equal(home.querySelector('div span').textContent, 'home-5080 · MAGA');
  assert.equal(home.querySelector('time').textContent, '2 分钟前');
  assert.equal(home.children[1].textContent, 'Ship candidate');
  assert.equal(home.querySelector('button').textContent, '查看汇报');
  home.querySelector('button').click();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].item.cid, remote('home'));
  assert.equal(calls[0].type, 'jump');
  pill('landable').click();
  assert.deepEqual(kinds(), ['swarm_alert', 'review', 'landable']);
  pill('approval').click();
  assert.deepEqual(kinds(), ['lock', 'approval', 'question']);
  pill('all').click();
  assert.equal(kinds().length, 5);
  assert.equal(portfolio.coreProjects.find(p => p.logicalId === 'rc~home::repo').waitingCount, 0);
  assert.match(el.querySelector('[data-terminal-id="local"] .ag-hub-terminal-head').textContent, /1 运行中.*1 新汇报.*3 待批准/);
  assert.match(el.querySelector('[data-terminal-id="rc~lab"] .ag-hub-terminal-head').textContent, /空闲/);
  assert.doesNotMatch(el.textContent, /Cached|Disconnected|away-5080/);
  const room = buildHubDecisions({ snapshot, inbox, projectHubPrefs, logicalProjectId: 'rc~home::repo' });
  const scoped = renderDecisionStrip({ decisions: room });
  assert.equal(scoped.querySelectorAll('[data-category]').length, 2);
  assert.equal(scoped.querySelector('.ag-hub-dec-card').dataset.cid, remote('home'));
});

test('V2 terminal sections keep linked cards separate and open one room with local-only menu targets', t => {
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
  assert.equal(el.querySelectorAll('.ag-hub-card').length, 3);
  const sections = [...el.querySelectorAll('.ag-hub-terminal-section')];
  assert.deepEqual(sections.map(s => s.dataset.terminalId), ['local', 'rc~home', 'rc~lab']);
  for (const section of sections) {
    assert.ok(section.querySelector('.ag-hub-terminal-head .ag-machine-dot'));
    assert.equal(section.querySelectorAll('.ag-hub-grid .ag-hub-card').length, 1);
  }
  const toggle = sections[1].querySelector('.ag-hub-terminal-head button');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(sections[1].querySelector('.ag-hub-grid').hidden, true);
  assert.equal(sections[0].querySelector('.ag-hub-grid').hidden, false);
  toggle.click();
  assert.equal(sections[1].querySelector('.ag-hub-grid').hidden, false);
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
  const [slot, peer, unlinked] = el.querySelectorAll('.ag-hub-card-slot');
  assert.match(slot.querySelector('[data-row="3"]').textContent, /↔ 已关联 home-5080/);
  assert.match(peer.querySelector('[data-row="3"]').textContent, /↔ 已关联 本机/);
  assert.equal(peer.querySelector('[data-action="new-chat"]'), null);
  assert.equal(slot.querySelector('.ag-hub-primary').textContent, '去批准');
  assert.equal(peer.querySelector('.ag-hub-primary').textContent, '跳进对话');
  for (const target of [slot, peer]) {
    assert.equal(target.querySelector('.ag-hub-needs').textContent, '需要你 1');
    target.querySelector('.ag-hub-card').click();
    assert.equal(calls.pop(), group);
  }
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
  const snapshot = project({ root: summary('<img src=x>', { lastModifiedTime: 42, annotations: { lastUserViewTime: 42 } }) },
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
  assert.match(machines, /^↔ 已关联 home-5080 · lab-5080/);
  assert.equal(idle.el.querySelectorAll('.ag-hub-terminal-section').length, 4);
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

test('V2 series override instance and group, offline projects and archive are absent', t => {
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
  const { portfolio, el, decisions } = render({ snapshot, projectHubPrefs });
  assert.deepEqual(portfolio.coreProjects.flatMap(p => p.chats.map(c => c.id)), ['a']);
  assert.equal(portfolio.routineProjects.length, 2);
  assert.equal(decisions.totalCount, 0);
  assert.equal(el.querySelector('.ag-hub-offline, [data-terminal-id="rc~lab"]'), null);
  assert.doesNotMatch(el.textContent, /离线归档|lab-5080|Archive/);
  assert.equal(portfolio.terminals.length, 2);
});

test('AC6 cockpit and sidebar use pure DOM with no HTML sinks or extra observer', () => {
  for (const name of ['projects/hub-portfolio', 'projects/hub-decision-strip', 'projects/workspace-ui', 'sidebar-recents']) {
    const source = readFileSync(new URL('../../desktop/modules/' + name + '.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|MutationObserver/);
    assert.ok(source.trimEnd().split('\n').length < (name.startsWith('projects/hub-') ? 500 : 750));
  }
});
