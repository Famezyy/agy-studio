import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findLiveTrajectoryStore, readLiveSummaryFromStore, resolveActiveWorkspacePath, summaryEntries, summaryGet,
} from '../../desktop/core/env.mjs';
import { createProjectNativeStore } from '../../desktop/modules/projects/native-store.mjs';
import {
  extractRemoteDisplayPath, isRemoteProjectId, parseRemoteProjectRef, projectMultideviceState,
} from '../../desktop/modules/projects/projection.mjs';
import { REMOTE_READONLY_CAPABILITIES } from '../../remote/shared/protocol.mjs';

const cid = (host, n) => 'rc~' + host + '~00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const stateOf = (summaries, projects = [], indexes = {}) => ({
  sidebarProjects: { projects }, trajectorySummaries: { summaries, indexes },
});
const ids = chats => chats.map(chat => chat.id);
const shared = 'file:///Users/test/Shared%20Folder';
const local = { id: 'repo', name: 'Local', folderUris: [shared] };
const remote = { id: 'rc~desk~repo', name: 'Desktop', folderUris: [shared] };
const windows = { id: 'rc~win~default-cli-project', name: 'Windows', folderUris: ['file:///C:/Shared%20Folder'] };

function nativeStore(state, touch = () => {}) {
  return createProjectNativeStore({
    ICONS: {}, rtState: {}, pHooks: {}, L: (_, en) => en,
    pState: {
      optimisticallyDeletedProjectIds: new Set(), optimisticallyArchivedProjectIds: new Map(),
      optimisticProjectNames: new Map(), projectsContextQueueByDir: new Map(), projectsContextMap: {},
      projectMgmtSvcRef: {
        getProjectStateProvider: touch, deleteProject: touch, updateProject: touch,
        projectsStateProvider: { getState: touch },
      },
    },
    findSidebarBindings: () => ({ store: { getState: () => state }, router: { navigate: touch } }),
    isSidebarVisibleSummary: () => true,
  });
}

test('AC1 summary access accepts raw and wrapped maps and objects, ignores invalid containers and inherited keys', () => {
  const sum = { status: 2 };
  const object = Object.assign(Object.create({ inherited: sum }), { chat: sum });
  for (const container of [object, new Map([['chat', sum]]), Object.assign(Object.create(null), { chat: sum })]) {
    const state = stateOf(container);
    for (const source of [container, state]) {
      assert.equal(summaryGet(source, 'chat'), sum);
      assert.equal(summaryGet(source, ''), undefined);
      assert.equal(summaryGet(source, 'inherited'), undefined);
      assert.equal(summaryGet(source, 'constructor'), undefined);
      assert.deepEqual(summaryEntries(source), [['chat', sum]]);
    }
    assert.equal(readLiveSummaryFromStore({ getState: () => state }, 'chat').isBusy, true);
  }
  for (const invalid of [null, undefined, {}, new Map(), [], ['bad'], 'bad', 42, new Set(), stateOf(null), stateOf({})]) {
    assert.deepEqual(summaryEntries(invalid), []);
    assert.equal(summaryGet(invalid, '0'), undefined);
  }
});

test('AC1 live store discovery rejects null on first lookup and after caching a Map', t => {
  const previous = globalThis.document;
  t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
  let summaries = null;
  const store = { getState: () => stateOf(summaries) };
  const body = { __reactFiber$test: { memoizedProps: { sidebarStore: store } } };
  globalThis.document = { body, getElementById: () => null };
  assert.equal(findLiveTrajectoryStore(), null);
  summaries = new Map([['chat', { workspaces: [shared] }], [cid('desk', 1), { workspaces: [shared] }]]);
  assert.equal(findLiveTrajectoryStore(), store);
  assert.equal(resolveActiveWorkspacePath('chat'), '/Users/test/Shared Folder');
  assert.equal(resolveActiveWorkspacePath(cid('desk', 1)), '');
  summaries = null;
  assert.equal(findLiveTrajectoryStore(), null);
});

test('AC2 remote project references and display paths stay separate from local directories', () => {
  assert.deepEqual(parseRemoteProjectRef(windows.id), {
    ref: windows.id, hostId: 'win', remoteProjectId: 'default-cli-project',
  });
  assert.equal(parseRemoteProjectRef(cid('Desk:2', 1)).hostId, 'Desk:2');
  for (const id of ['rc~~repo', 'rc~host~a b', 'rc~host~a~b', ' RC~broken ']) {
    assert.equal(parseRemoteProjectRef(id), null);
    assert.equal(isRemoteProjectId(id), true);
  }
  assert.equal(extractRemoteDisplayPath(['file:///Users/a%20b/%00x%0A']), '/Users/a b/x');
  assert.equal(extractRemoteDisplayPath(['file:///bad%']), '/bad%');
  const located = { id: 'plain', locationId: 'rc~desk', name: 'Located', folderUris: [shared] };
  const state = stateOf(new Map(), [local, remote, windows, located]);
  const native = nativeStore(state);
  for (const projects of [native.collectNativeProjects(), native.collectNativeProjectStubs(), projectMultideviceState({ state }).projects]) {
    assert.equal(projects[0].dirPath, '/Users/test/Shared Folder');
    for (const p of projects.slice(1)) {
      assert.equal(p.dirPath, null);
      assert.equal(p.shortPath, '');
      assert.ok(p.isRemote && p.isRemoteHost && p.readOnly);
      assert.equal(p.remoteHostId, p.id === windows.id ? 'win' : 'desk');
      assert.match(p.remotePath, /Shared Folder$/);
      assert.deepEqual(p.capabilities, REMOTE_READONLY_CAPABILITIES);
    }
  }
});

test('AC2 native remote probes, mutations, pickers and context batches make zero local calls', async t => {
  const calls = [], touch = (...args) => calls.push(args);
  const previous = globalThis.window;
  t.after(() => { if (previous) globalThis.window = previous; else delete globalThis.window; });
  globalThis.window = { __agProjectCall: touch, electronNative: { getPathForFile: touch } };
  const native = nativeStore(stateOf({}, [local, remote, windows, { ...remote, id: 'rc~desk~empty', folderUris: [] }]), touch);
  const [localProject, ...projects] = native.collectNativeProjects();
  assert.equal(native.getRawNativeProjectRecord(remote.id), null);
  projects.push({ id: ' RC~broken', dirPath: localProject.dirPath }, { ...localProject, isRemoteHost: true },
    { ...localProject, dirPath: null }, { ...localProject, locationId: 'rc~win' });
  for (const p of projects) {
    assert.equal((await native.saveProjectContextDelta(p, touch)).error, 'remote_project_read_only');
    assert.equal((await native.renameNativeProject(p, 'Changed')).error, 'remote_project_read_only');
    assert.equal(await native.archiveNativeProject(p), false);
    assert.equal(await native.deleteNativeProject(p), false);
    native.openNativeProjectSettings(p);
    native.openProjectActionMenu(p);
    native.openInstantNativeFilePicker(p);
    await native.pickAndAddFolderToProject(p);
    await native.pickAndAddFilesToProject(p);
    await native.addDroppedFilesToProject(p, [{ name: 'x' }]);
    await native.removeExtraFolderFromProject(p, '/extra');
    await native.removeFileFromProject(p, 'x');
  }
  await native.refreshProjectsContexts(projects);
  assert.deepEqual(calls, []);
  await native.refreshProjectsContexts([localProject, ...projects]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], { paths: [localProject.dirPath], projectIds: [local.id] });
});

test('AC3 same-machine descendants roll up once, cross-machine edges are ignored and cycles terminate', () => {
  const root = cid('desk', 1), child = cid('desk', 2), leaf = cid('desk', 3), other = cid('win', 2);
  const summaries = new Map([
    [root, { projectId: 'repo' }], [child, {}], [leaf, { trajectoryMetadata: { parentConversationId: child }, status: 2 }],
    [other, { parentConversationId: root, waitingSteps: [{ stepIndex: 2 }] }],
    ['local', { projectId: 'repo' }], ['a', { parentConversationId: 'b' }], ['b', { parentConversationId: 'a' }],
    ['hidden', { annotations: { archived: true }, status: 2 }],
  ]);
  const state = stateOf(summaries, [local, remote], {
    byParent: { [root]: [child, child, other], local: [child, other] },
    byProject: { repo: [root, 'local', 'local'], [remote.id]: [root, child, leaf, 'local'] },
  });
  const result = projectMultideviceState({ state });
  assert.deepEqual(ids(result.triage.running), [root]);
  assert.deepEqual(ids(result.triage.waiting), [other]);
  assert.deepEqual(ids(result.byProjectId.get('rc~desk::' + remote.id).chats), [root]);
  assert.deepEqual(ids(result.byProjectId.get('local::' + local.id).chats), ['local']);
  assert.equal(result.byProjectId.get('local::' + local.id).runningCount, 0);
  assert.equal(result.counts.total, 4);
  assert.equal(result.counts.localTotal, 2);
  assert.equal(result.counts.remoteTotal, 2);
});

test('AC4 cached chats, cached descendants and offline machines cannot contribute activity', () => {
  const active = { status: 2, waitingSteps: [{ stepIndex: 1 }], hasRunningSubagents: true };
  const cached = { ...active, offlineRemoteControlCache: true };
  const state = stateOf({
    [cid('desk', 1)]: { projectId: 'repo' },
    [cid('desk', 2)]: { ...cached, parentConversationId: cid('desk', 1) },
    [cid('desk', 3)]: { ...cached, projectId: 'repo' },
    [cid('win', 1)]: { ...active, projectId: windows.id },
    [cid('live', 1)]: { status: 2 }, [cid('live', 2)]: active,
  }, [remote, windows]);
  const locations = [{ id: 'rc~win', label: 'Windows', kind: 'machine', availability: 'offline', readOnlyReason: 'Disconnected' }];
  const result = projectMultideviceState({ state, locations });
  assert.deepEqual(result.counts, { total: 5, waiting: 1, running: 1, unread: 0, idle: 1, offlineCached: 2, localTotal: 0, remoteTotal: 5 });
  assert.deepEqual(ids(result.triage.waiting), [cid('live', 2)]);
  assert.deepEqual(ids(result.triage.running), [cid('live', 1)]);
  assert.equal(result.machines.at(-1).readOnlyReason, 'Disconnected');
  for (const p of result.projects) {
    assert.equal(p.waitingCount, 0);
    assert.equal(p.runningCount, 0);
    const chat = p.chats.find(c => c.offlineCache);
    assert.deepEqual([chat.statusKind, chat.waiting, chat.running], ['offline', false, false]);
  }
  const desk = nativeStore(state).collectNativeProjects()[0];
  assert.equal(desk.waitingCount + desk.runningCount, 0);
});

test('AC5 cold starts discover machines from projects and standalone chats before locations arrive', () => {
  for (const state of [undefined, {}, { sidebarProjects: {} }, { trajectorySummaries: {} }]) {
    const result = projectMultideviceState({ state });
    assert.equal(result.counts.total, 0);
    assert.deepEqual(ids(result.machines), ['local']);
    assert.equal(result.machines[0].label, 'This computer');
  }
  const state = stateOf({ [cid('new', 1)]: { status: 2 } }, [remote, { id: 'outside-of-project' }]);
  const cold = projectMultideviceState({ state, locations: [] });
  assert.deepEqual(ids(cold.machines), ['local', 'rc~new', 'rc~desk']);
  assert.deepEqual(ids(cold.machines[1].standaloneChats), [cid('new', 1)]);
  assert.equal(cold.machines[2].projects[0], cold.byProjectId.get('rc~desk::' + remote.id));
  assert.equal(cold.projects.length, 1);
  const warm = projectMultideviceState({ state, locations: [
    { id: 'local', kind: 'machine', label: 'Home' }, { id: 'rc~desk', kind: 'machine', label: 'Laptop' },
    { id: 'rc~new', kind: 'machine', label: 'Work' }, { id: 'rc~third', kind: 'machine', label: 'Alpha' },
  ] });
  assert.deepEqual(warm.machines.map(m => m.label), ['Home', 'Work', 'Alpha', 'Laptop']);
});

test('AC6 identical paths and project keys never join across hosts in either projection', () => {
  const summary = { summary: 'Chat', workspaces: [shared] };
  const state = stateOf(new Map([
    ['local', summary], [cid('desk', 1), summary], [cid('desk', 2), { ...summary, projectId: 'repo' }],
    [cid('desk', 3), { ...summary, projectId: remote.id }], [cid('win', 1), { ...summary, projectId: remote.id }],
    ['indexed', { summary: 'From index' }],
  ]), [local, remote], { byProject: { repo: new Set(['indexed', cid('win', 1)]) } });
  const result = projectMultideviceState({ state });
  const native = nativeStore(state);
  for (const [here, there] of [result.projects, native.collectNativeProjects()]) {
    assert.deepEqual(ids(here.chats).sort(), ['indexed', 'local']);
    assert.deepEqual(ids(there.chats).sort(), [cid('desk', 2), cid('desk', 3)]);
  }
  assert.deepEqual(ids(native.collectProjectConversations(result.projects[0], state)).sort(), ['indexed', 'local']);
  assert.equal(result.counts.total, 6);
  assert.equal(result.machines.flatMap(m => m.standaloneChats).length, 2);
});

test('AC3 triage respects pinning, fractional timestamps, focus and optimistic masks without mutating state', () => {
  const state = stateOf({
    newest: { lastModifiedTime: { seconds: 20, nanos: 2 } }, older: { lastModifiedTime: { seconds: 20, nanos: 1 } },
    pinned: { lastModifiedTime: 1 }, focused: { lastModifiedTime: 40 }, read: { lastModifiedTime: 50 },
  }, [local, windows, remote], { pinned: ['pinned'] });
  const snapshot = structuredClone(state);
  const result = projectMultideviceState({
    state, activeCid: 'focused', windowFocused: true, localLastViewedTimes: { read: 51 },
    optimisticArchivedProjectIds: new Map([[remote.id, 100], [local.id, 11000]]), nowMs: 12000,
    optimisticDeletedProjectIds: new Set([windows.id]), optimisticProjectNames: new Map([[remote.id, 'New']]),
  });
  assert.deepEqual(ids(result.triage.unread), ['pinned', 'newest', 'older']);
  assert.deepEqual(result.projects.map(p => p.name), ['New']);
  assert.deepEqual(state, snapshot);
});
