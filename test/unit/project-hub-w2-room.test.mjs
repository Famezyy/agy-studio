import '../hermetic-preload.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import {
  createProjectMapCoverage, createProjectMapEdge, createProjectMapNode, createProjectMapV1, isProjectMapV1,
} from '../../studio/shared/project-map-schema.mjs';
import { computeProjectMapLayout } from '../../desktop/modules/projects/hub-map-layout.mjs';
import {
  buildReduxChronologicalMap, mergeDaemonMapOverlay, renderProjectMapSvg,
} from '../../desktop/modules/projects/hub-map-render.mjs';
import { createProjectRoomView } from '../../desktop/modules/projects/hub-room.mjs';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const now = 1_800_000_000_000;
const L = zh => zh;
const local = { id: 'p', dirPath: '/repo' };
const remoteChat = { id: 'rc~home-5080~r', title: '远程实验', lastSec: now / 1000 - 35, isRemote: true };
const worker = {
  id: 'worker', title: '验证算子', lastSec: now / 1000 - 10, waiting: true,
  waitingSteps: [{ stepIndex: 2, toolName: 'run_command', commandLine: 'private input' }],
};
const research = {
  logicalId: 'study', name: 'LeVi 昇腾适配', rev: 1,
  chats: [{ id: 'a', title: '训练实验', lastSec: now / 1000 - 40, running: true }],
};
const repo = {
  logicalId: 'repo', rev: 2, name: 'Work', primaryLocalProject: local,
  chats: [
    { ...research.chats[0], children: [worker], childCount: 1 },
    { id: 'b', title: '调试', running: true, lastSec: now / 1000 - 20 }, remoteChat,
  ],
  parentEdges: [{ parentId: 'a', childId: worker.id }],
};
const deepseek = { provider: 'openai-compatible', model: 'deepseek-1214', baseUrl: 'http://localhost:8000/v1' };
const cached = {
  ok: true, fromCache: true, stale: false,
  brief: {
    summary: '已完成适配', currentFocus: '复测', blocker: '等待数据', nextAction: '运行实验',
    generatedAt: new Date(2026, 10, 12, 8, 5).getTime(), basedOnCount: 7,
  },
  tracks: [{ id: 'perf', label: '性能实验', conversationIds: ['a'], evidenceIds: ['a'] }],
  edges: [{ kind: 'blockedBy', from: 'conversation:a', to: 'conversation:b', source: 'explicit' }],
};

function overlay() {
  const make = (kind, id, label, meta, source, ts = now - 5000) => createProjectMapNode({
    id, kind, label, meta, source, ts, observedAt: now, evidenceId: id, status: 'idle',
  });
  const chat = make('conversation', 'conversation:a', 'Stale', { cid: 'a' }, 'renderer');
  const tree = make('worktree', 'worktree:/feature', 'feature', { branch: 'feature', path: '/feature', head: 'aaa' }, 'git', 0);
  const head = make('commit', 'commit:aaa', 'Ship', { sha: 'aaa', parents: ['bbb'], isMain: true, tags: ['v2.1'] }, 'git');
  const parent = make('commit', 'commit:bbb', 'Build', { sha: 'bbb', parents: [], isMain: true }, 'git', now - 80_000);
  const artifact = make('artifact', 'artifact:a:task.md', 'Test plan', { filename: 'task.md' }, 'brain');
  const edge = (kind, from, to, source) => createProjectMapEdge({
    kind, from: from.id, to: to.id, source, observedAt: now, evidenceId: from.id + ':' + to.id,
  });
  const map = createProjectMapV1({
    nodes: [chat, tree, head, parent, artifact],
    edges: [edge('commitParent', head, parent, 'git'), edge('boundTo', chat, tree, 'hook'),
      edge('artifactRef', chat, artifact, 'brain')],
    coverage: createProjectMapCoverage({ hasGit: true, hasWorktrees: true, hasArtifacts: true, observedAt: now }),
  });
  return { ok: true, ...map };
}

function setup(t, options = {}) {
  const dom = new JSDOM('<!doctype html>');
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  const view = createProjectRoomView({ L, formatAge: seconds => 'age-' + seconds, ...options });
  t.after(() => {
    view.dispose();
    dom.window.close();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  const render = (logicalProject, opts) => {
    const root = view.render({ logicalProject, ...opts });
    document.body.replaceChildren(root);
    return root;
  };
  return { render, dispose: view.dispose };
}

const find = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const getNode = id => find('[data-node-id="conversation:' + id + '"]');
const byText = label => all('button').find(item => item.textContent === label);
const click = el => el.dispatchEvent(new document.defaultView.MouseEvent('click', { bubbles: true }));
const press = (el, key) => el.dispatchEvent(new document.defaultView.KeyboardEvent('keydown', { key, bubbles: true }));

test('AC1 pure DOM, SVG namespaces, safe labels and keyboard activation', t => {
  setup(t);
  for (const file of ['hub-map-render', 'hub-room']) {
    const source = readFileSync(new URL('../../desktop/modules/projects/' + file + '.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\s*\.\s*write|MutationObserver/);
  }
  const map = buildReduxChronologicalMap({ chats: [{ id: 'x', title: '<img src=x>', status: 'landed' }] });
  assert.ok(isProjectMapV1(map));
  const layout = computeProjectMapLayout(map);
  const selected = [];
  document.body.append(renderProjectMapSvg({ layout, L, onSelectNode: id => selected.push(id) }));
  assert.ok(find('svg circle'));
  for (const el of all('svg, svg *')) assert.equal(el.namespaceURI, 'http://www.w3.org/2000/svg');
  assert.equal(find('img'), null);
  assert.match(getNode('x').textContent, /<img src=x>/);
  assert.equal(getNode('x').dataset.status, 'landed');
  assert.equal(getNode('x').getAttribute('role'), 'button');
  assert.equal(getNode('x').getAttribute('tabindex'), '0');
  press(getNode('x'), 'Enter');
  press(getNode('x'), ' ');
  assert.deepEqual(selected, ['conversation:x', 'conversation:x']);
  assert.equal(find('svg line').getAttribute('x1'), String(layout.nowX));
});

test('AC2 remote and non-Git rooms have immediate chronological lanes without local writes', async t => {
  const reads = [];
  const view = setup(t, { callMapRead: args => { reads.push(args); return { ok: false }; } });
  const remote = { logicalId: 'remote', name: 'Remote', readOnly: true, dirPath: '/remote', chats: [remoteChat] };
  const root = view.render(remote);
  assert.equal(find('svg').dataset.mode, 'chronological');
  assert.ok(getNode(remoteChat.id));
  assert.match(root.textContent, /时间泳道.*现在/);
  assert.match(root.textContent, /● home-5080 🔒/);
  assert.equal(byText('+ 新建对话'), undefined);
  click(getNode(remoteChat.id));
  assert.equal(byText('基于此续开新对话'), undefined);
  assert.deepEqual(reads, []);
  view.render({ ...research, primaryLocalProject: local });
  assert.match(document.body.textContent, /LeVi 昇腾适配/);
  assert.equal(getNode('a').dataset.status, 'running');
  assert.ok(getNode('a').querySelector('animate'));
  await settle();
  assert.equal(reads.length, 1);
  assert.equal(find('svg').dataset.mode, 'chronological');
});

test('AC3 one read per revision upgrades to Git graph, preserving live chats and validated evidence only', async t => {
  const result = overlay();
  result.edges.push({ ...result.edges[1], source: 'ai' }, { ...result.edges[0], kind: 'inferred' },
    { ...result.edges[1], source: 'manual', from: 'conversation:b', to: 'commit:aaa' });
  const base = buildReduxChronologicalMap(repo);
  const merged = mergeDaemonMapOverlay(base, result);
  assert.ok(isProjectMapV1(merged));
  assert.equal(merged.edges.length, 4);
  assert.equal(merged.nodes.find(n => n.meta.cid === 'a').status, 'running');
  assert.equal(merged.nodes.find(n => n.meta.cid === worker.id).meta.waitingSteps[0].stepIndex, 2);
  assert.equal(base.coverage.mode, 'chronological');
  const reads = [];
  const view = setup(t, { callMapRead: args => { reads.push(args); return result; } });
  view.render(repo);
  assert.equal(find('svg').dataset.mode, 'chronological');
  view.render(repo);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].dirPath, local.dirPath);
  assert.deepEqual(reads[0].conversations.map(c => c.cid), ['a', 'b', 'worker']);
  assert.equal(reads[0].conversations[2].parentConversationId, 'a');
  await settle();
  assert.equal(find('svg').dataset.mode, 'git-graph');
  assert.match(find('svg').textContent, /main/);
  assert.equal(find('[data-station]').textContent, 'v2.1');
  assert.ok(getNode(remoteChat.id));
  assert.equal(getNode('b').dataset.status, 'running');
  assert.equal(getNode('a').dataset.status, 'waiting');
  assert.equal(getNode('a').querySelector('[data-child-count]').textContent, '+1');
  byText('日视图').click();
  assert.deepEqual(all('[data-edge-kind] title').map(t => t.textContent).sort(), [
    'artifactRef · brain · conversation:a:artifact:a:task.md', 'boundTo · hook · conversation:a:worktree:/feature',
    'commitParent · git · commit:aaa:commit:bbb', 'parentOf · renderer · a:worker',
  ]);
  view.render({ ...repo, chats: [{ ...repo.chats[0], waiting: true }] });
  assert.equal(getNode('a').dataset.status, 'waiting');
  assert.equal(reads.length, 1);
});

test('AC3 stale reads cannot overwrite a newer revision, another room or a disposed view', async t => {
  const pending = [];
  let updates = 0;
  const view = setup(t, { callMapRead: () => new Promise(resolve => pending.push(resolve)) });
  const opts = { onRequestRerender: () => updates++ };
  view.render(repo, opts);
  view.render({ ...repo, rev: 3 }, opts);
  pending[0](overlay());
  await settle();
  assert.equal(find('svg').dataset.mode, 'chronological');
  view.render(research, opts);
  pending[1](overlay());
  await settle();
  assert.equal(find('svg').dataset.mode, 'chronological');
  view.render(repo, opts);
  view.dispose();
  pending[2](overlay());
  await settle();
  assert.equal(updates, 0);
});

test('AC3 and AC4 indexed children stay project-scoped and explicit blockers require evidence', t => {
  setup(t);
  const base = buildReduxChronologicalMap({
    ...research, childNodes: [worker, { id: 'unrelated' }],
    parentEdges: [{ parentId: 'a', childId: worker.id }, { parentId: 'other', childId: 'unrelated' }],
  });
  assert.deepEqual(base.nodes.map(n => n.meta.cid), ['a', 'worker']);
  assert.equal(base.nodes[1].status, 'waiting');
  const blocker = createProjectMapEdge({
    kind: 'blockedBy', from: 'conversation:a', to: 'conversation:worker',
    source: 'explicit', observedAt: now, evidenceId: 'approval-2',
  });
  const map = mergeDaemonMapOverlay(base, { nodes: [], edges: [blocker] });
  const layout = computeProjectMapLayout(map, { zoom: 'day' });
  layout.edges.push({ ...layout.edges[1], source: 'model' }, { ...layout.edges[1], evidenceId: '' });
  const svg = renderProjectMapSvg({ layout });
  assert.equal(svg.querySelectorAll('[data-edge-kind="blockedBy"]').length, 1);
  assert.equal(svg.querySelector('[data-edge-kind="blockedBy"] title').textContent, 'blockedBy · explicit · approval-2');
});

test('AC4 drawer stays in place with child blocker, linked artifact, HEAD, scoped decisions and actions', async t => {
  const opened = [], started = [];
  let stripArgs;
  const onDecisionAction = () => {};
  const view = setup(t, {
    callMapRead: overlay, onOpenChat: cid => opened.push(cid), onStartNewChat: (...args) => started.push(args),
    onDecisionAction, renderDecisionStrip: args => { stripArgs = args; return document.createElement('nav'); },
  });
  const decision = { rootCid: 'a', cid: worker.id };
  const root = view.render(repo, { decisions: [decision, { cid: 'outside' }] });
  assert.deepEqual(stripArgs, { decisions: [decision], L, onAction: onDecisionAction });
  assert.ok(find('header + nav'));
  click(getNode('a'));
  assert.deepEqual(opened, []);
  await settle();
  assert.equal(document.body.firstChild, root);
  const panel = find('.ag-hub-drawer');
  assert.equal(getNode('a').getAttribute('aria-pressed'), 'true');
  assert.match(panel.textContent, /训练实验.*renderer · a/);
  assert.match(panel.textContent, /feature · \/feature/);
  assert.match(panel.textContent, /brain\/a\/task.md/);
  assert.match(panel.textContent, /HEAD · aaa · Ship/);
  assert.match(panel.textContent, /子代理 \+1.*验证算子.*待处理.*run_command/);
  assert.ok(panel.querySelector('li[data-status="waiting"] strong'));
  byText('打开对话').click();
  byText('基于此续开新对话').click();
  assert.deepEqual(opened, ['a']);
  assert.deepEqual(started, [[local, 'a']]);
  byText('×').click();
  assert.equal(find('.ag-hub-drawer'), null);
  assert.equal(document.activeElement, getNode('a'));
  byText('+ 新建对话').click();
  assert.deepEqual(started[1], [local]);
});

test('AC5 week/day, machine/branch, fold expansion and semantic list share selection', async t => {
  const opened = [];
  const view = setup(t, { callMapRead: overlay, onOpenChat: cid => opened.push(cid) });
  view.render(repo);
  await settle();
  byText('按分支').click();
  assert.equal(find('svg').dataset.laneBy, 'worktree');
  assert.ok(find('[data-lane-id="worktree:/feature"]'));
  byText('日视图').click();
  assert.ok(getNode(worker.id));
  byText('周视图').click();
  assert.equal(getNode(worker.id), null);
  byText('按机器').click();
  assert.equal(find('svg').dataset.laneBy, 'machine');
  view.render({ ...research, chats: Array.from({ length: 15 }, (_, i) => ({ id: 'item' + i, lastSec: i + 1 })) });
  assert.equal(all('svg [data-node-id]').length, 12);
  assert.match(find('[data-fold-lane]').textContent, /\+3 更早/);
  press(find('[data-fold-lane]'), 'Enter');
  assert.equal(all('[data-node-id]').length, 15);
  getNode('item0').click();
  assert.ok(find('.ag-hub-drawer'));
  byText('列表').click();
  assert.equal(find('svg'), null);
  assert.equal(all('.ag-hub-map-list section ul li button').length, 15);
  assert.match(getNode('item2').textContent, /age-3/);
  getNode('item2').click();
  byText('打开对话').click();
  assert.deepEqual(opened, ['item2']);
  byText('脉络图').click();
  assert.ok(find('svg'));
});

test('AC6 disabled makes zero calls, settings save explicitly and cache miss requires generation', async t => {
  const calls = [], saves = [];
  const view = setup(t, {
    callMapSynthesize: args => { calls.push(args); return args.cacheOnly ? { ok: true, stale: true, cached: null } : cached; },
    onSaveSynthesisPrefs: prefs => saves.push(prefs),
  });
  view.render(research);
  assert.match(find('.ag-hub-brief-bar').textContent, /AI 简报未开启/);
  assert.equal(calls.length, 0);
  byText('配置引擎').click();
  const select = find('select');
  assert.deepEqual([...select.options].map(o => o.textContent), ['关闭', '本地 DeepSeek 1214', 'Gemini Flash']);
  select.value = deepseek.provider;
  select.dispatchEvent(new document.defaultView.Event('change'));
  find('[name=baseUrl]').value = deepseek.baseUrl;
  byText('保存').click();
  await settle();
  assert.deepEqual(saves, [deepseek]);
  assert.deepEqual(calls.map(c => c.cacheOnly), [true]);
  byText('生成简报').click();
  await settle();
  assert.equal(calls[1].cacheOnly, false);
  assert.equal(calls[1].evidence[0].title, '训练实验');
  assert.match(find('.ag-hub-brief-bar').textContent, /已完成适配/);
});

test('AC6 cached brief shows provenance and topic lanes without adding model edges or disclosing remote data', async t => {
  const calls = [];
  const view = setup(t, { callMapSynthesize: args => { calls.push(args); return cached; } });
  const input = { ...research, chats: repo.chats };
  const opts = { synthesisConfig: deepseek };
  view.render(input, opts);
  await settle();
  view.render(input, opts);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cacheOnly, true);
  assert.doesNotMatch(JSON.stringify(calls[0]), /远程实验|home-5080|private input|训练实验/);
  assert.match(find('.ag-hub-brief-bar').textContent, /已完成适配.*等待数据.*运行实验.*生成于 08:05 · 基于 7 条对话/);
  byText('按主题').click();
  assert.equal(find('svg').dataset.laneBy, 'topic');
  assert.match(find('svg').textContent, /性能实验/);
  assert.ok(getNode(remoteChat.id));
  assert.equal(all('[data-edge-kind]').length, 0);
  byText('刷新').click();
  await settle();
  assert.equal(calls[1].force, true);
  assert.doesNotMatch(JSON.stringify(calls[1]), /远程实验|home-5080|private input/);
});

test('AC6 stale cache dims, local refresh fails closed without cloud fallback or late results', async t => {
  const calls = [];
  let finish;
  const view = setup(t, { callMapSynthesize: args => {
    calls.push(args);
    if (calls.length === 1) return { ok: true, stale: true, cached: { ...cached, stale: true } };
    if (calls.length === 2) return { ok: false, error: 'network_error' };
    return new Promise(resolve => { finish = resolve; });
  } });
  view.render(research, { synthesisConfig: deepseek });
  await settle();
  assert.ok(Number(find('.ag-hub-brief-content').style.opacity) < 1);
  byText('已过期 · 刷新').click();
  await settle();
  assert.deepEqual(calls.map(c => [c.provider, c.cacheOnly]), [['openai-compatible', true], ['openai-compatible', false]]);
  assert.match(find('[role=alert]').textContent, /本地模型不可达，已停留在确定性视图/);
  assert.ok(getNode('a'));
  assert.equal(byText('按主题'), undefined);
  byText('生成简报').click();
  view.render(research, { synthesisConfig: { provider: 'disabled' } });
  finish(cached);
  await settle();
  assert.doesNotMatch(find('.ag-hub-brief-bar').textContent, /已完成适配/);
  assert.equal(calls.length, 3);
});
