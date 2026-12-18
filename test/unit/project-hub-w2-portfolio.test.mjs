import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import {
  buildHubDecisions, dismissKeyForAttentionItem, renderDecisionStrip,
} from '../../desktop/modules/projects/hub-decision-strip.mjs';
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

test('AC4 only human decisions and the newest fresh linked report survive, with mixed filters and direct actions', t => {
  dom(t);
  const now = Math.floor(Date.now() / 1000);
  const unread = age => ({ lastModifiedTime: now - age, annotations: { markedAsUnread: true } });
  const snapshot = project({
    first: summary('Old wait', { ...waiting, lastModifiedTime: now - 900000 }),
    report: summary('Earlier', unread(600)), [remote('home')]: summary('Latest', unread(2)),
    stale: summary('Stale', { ...unread(86401), projectId: 'other' }),
    hidden: summary('Hidden', { agentInitiated: true, ...unread(1) }),
    worker: summary('Worker', { parentConversationId: 'report', ...unread(1) }),
    noise: summary('Reply with exactly DONE', { ...unread(1), projectId: 'other' }),
  }, [repo, twin('home'), { id: 'other', name: 'Other' }]);
  const inbox = { items: ['landable', 'review', 'swarm_alert'].map(kind => ({
    kind, cid: 'report', branch: 'feat/private', summary: 'Git stats',
  })) };
  const args = { snapshot, inbox, projectHubPrefs: linked('home') };
  const decisions = buildHubDecisions(args);
  assert.deepEqual(decisions.items.map(i => i.cid), ['first', remote('home')]);
  const events = [];
  const strip = renderDecisionStrip({ decisions, onAction: e => events.push(e) });
  assert.deepEqual([...strip.querySelectorAll('[data-category]')].map(b => b.textContent),
    ['全部 (2)', '等你拍板 (1)', '新汇报 (1)']);
  assert.doesNotMatch(strip.textContent, /待合并|Git stats|feat\/|请打开对话|Worker|Hidden|Stale|Earlier/);
  assert.equal(strip.querySelectorAll('.ag-hub-dec-dismiss').length, 1);
  assert.equal(dismissKeyForAttentionItem(decisions.items[0]), '');
  strip.querySelector('[data-category="report"]').click();
  assert.equal(strip.querySelectorAll('article').length, 1);
  assert.match(strip.textContent, /有新汇报.*home-5080.*Latest.*打开对话.*知道了/);
  strip.querySelector('article button').click();
  strip.querySelector('.ag-hub-dec-dismiss').click();
  assert.deepEqual(events.map(e => e.type), ['jump', 'dismiss']);
  const next = buildHubDecisions({ ...args, dismissedKeys: new Set([events[1].dismissKey]) });
  assert.equal(next.items[1].cid, 'report');
});

test('AC4 empty attention is absent and blocking decisions never expire, duplicate or offer dismissal', t => {
  dom(t);
  assert.equal(renderDecisionStrip({ decisions: buildHubDecisions({ snapshot: project() }) }), null);
  const snapshot = project({ a: summary('A'), b: summary('B') });
  const lock = { kind: 'lock', cid: 'a', id: 'a', waitingStepSha: 'hash' };
  const decisions = buildHubDecisions({ snapshot, inbox: { items: [
    lock, { ...lock, id: 'another' }, { kind: 'question', cid: 'b', id: 'b' },
  ] } });
  assert.deepEqual(decisions.items.map(i => i.kind), ['lock', 'question']);
  const strip = renderDecisionStrip({ decisions });
  assert.equal(strip.querySelector('[data-category], .ag-hub-dec-dismiss'), null);
});

test('AC4 overflow expands into actionable decisions', t => {
  dom(t);
  const snapshot = project(Object.fromEntries(Array.from({ length: 7 }, (_, i) => ['c' + i, summary('Chat ' + i, waiting)])));
  const { el } = render({ snapshot });
  assert.equal(el.querySelectorAll('.ag-hub-dec-card').length, 5);
  el.querySelector('.ag-hub-more').click();
  assert.equal(el.querySelectorAll('.ag-hub-dec-card button').length, 7);
});

test('AC1 AC2 AC5 online cards show only manual signals and local usage, linked rooms union historical IDs', t => {
  dom(t);
  const snapshot = project({
    a: summary('Manual', waiting), archived: summary('Archive', { archived: true }),
    child: summary('Worker', { parentConversationId: 'a' }), [remote('home')]: summary('Remote', { status: 2 }),
    [remote('lab')]: summary('Offline', waiting),
  }, [repo, twin('home'), twin('lab'), { id: 'empty', name: 'Empty' }], ['rc~lab']);
  Object.assign(snapshot.projects[0], { branch: 'feat/private', worktrees: [{}, {}], hasAgents: true });
  const { el, portfolio } = render({ snapshot, projectHubPrefs: linked('home') });
  const cards = [...el.querySelectorAll('.ag-proj-card')];
  assert.equal(cards.length, 3);
  const card = el.querySelector('[data-terminal-id="local"] [data-ag-proj-id="repo"]');
  assert.equal(card.dataset.agProjDir, '/repo');
  assert.deepEqual(card.dataset.agProjChatIds.split(',').sort(), ['a', 'archived', 'child']);
  assert.ok(card.querySelector('.ag-proj-card-usage[data-ag-proj-usage-badge]').hidden);
  assert.match(card.textContent, /MAGA.*1 待确认.*Manual.*1 个对话/);
  assert.equal(el.querySelector('[data-ag-proj-id="empty"] .ag-proj-status'), null);
  const other = el.querySelector('[data-terminal-id="rc~home"] .ag-proj-card');
  assert.match(other.textContent, /1 运行中.*Remote/);
  assert.equal(other.querySelector('[data-ag-proj-usage-badge]'), null);
  assert.equal(other.hasAttribute('data-ag-proj-dir'), false);
  assert.deepEqual(portfolio.coreProjects.find(lp => lp.groupId).usageChatIds.sort(), ['a', 'archived', 'child', remote('home')]);
  assert.doesNotMatch(el.textContent, /待合并|landable|feat\/|worktree|⎇|AGENTS|Offline|Archive|Worker|lab-5080/);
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
  assert.equal(decisions.items[0].cid, 'first');
  assert.doesNotMatch(el.textContent, /Worker/);
  assert.equal(el.querySelector('.ag-hub-dec-card button').textContent, '打开对话');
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
  for (const name of ['project-usage', 'projects/hub-room', 'projects/hub-portfolio', 'projects/hub-decision-strip', 'projects/workspace-ui', 'sidebar-recents']) {
    const source = readFileSync(new URL('../../desktop/modules/' + name + '.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|MutationObserver/);
    assert.ok(source.trimEnd().split('\n').length < (name.startsWith('projects/hub-') ? 500 : 750));
  }
});
