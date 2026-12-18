import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after } from 'node:test';
import { createLinkedWorktreeRepo, createTmpRepo, git, makeTmpDir } from '../helpers/git.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
import { createRpcClient } from '../../studio/shared/rpc-client.mjs';
import {
  PROJECT_MAP_SCHEMA_VERSION, buildActivityMatrix14d, clusterWorkstreams,
  createProjectMapCoverage, createProjectMapEdge, createProjectMapNode, createProjectMapV1,
  isProjectMapV1, projectMapParents,
} from '../../studio/shared/project-map-schema.mjs';
import { computeProjectMapLayout } from '../../desktop/modules/projects/hub-map-layout.mjs';

// The RPC handler must resolve its own trusted roots even for a hostile payload.
const home = makeTempDir('map-home-');
after(() => fs.rmSync(home, { recursive: true, force: true }));
const projects = path.join(home, 'projects');
fs.mkdirSync(projects);
const settings = {
  ANTI_CLAUDE_STATE_DIR: path.join(home, 'state'),
  ANTI_CLAUDE_NATIVE_PROJECTS_DIR: projects,
  ANTI_CLAUDE_BRAIN_DIR: path.join(home, 'brain'),
};
const previous = new Map(Object.keys(settings).map(key => [key, process.env[key]]));
Object.assign(process.env, settings);
const { readProjectMap } = await import('../../core/daemon/services/project-map.mjs');
const { resolveRpc } = await import('../../core/daemon/rpc/registry.mjs');
await import('../../core/daemon/rpc/domains/project.mjs');
for (const [key, value] of previous) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

const now = Date.UTC(2026, 11, 18, 12);
const day = 86_400_000;
const coverage = createProjectMapCoverage({ observedAt: now });
const chat = (id, ts = now, extras = {}) => createProjectMapNode({
  id, kind: 'conversation', ts, source: 'renderer', evidenceId: id, observedAt: now, ...extras,
});
const parent = (from, to) => createProjectMapEdge({
  from, to, kind: 'parentOf', source: 'renderer', evidenceId: from + ':' + to, observedAt: now,
});

test('AC1 schema accepts only typed evidence and existing endpoints', () => {
  assert.equal(PROJECT_MAP_SCHEMA_VERSION, 1);
  const nodes = [chat('a'), chat('b')];
  const edge = parent('a', 'b');
  const map = createProjectMapV1({ nodes, edges: [edge], coverage });
  assert.equal(isProjectMapV1(JSON.parse(JSON.stringify(map))), true);
  assert.throws(() => createProjectMapEdge({ ...edge, source: 'inferred' }), TypeError);
  assert.throws(() => createProjectMapEdge({ ...edge, kind: 'authored' }), TypeError);
  assert.throws(() => createProjectMapNode({ ...nodes[0], kind: 'guess' }), TypeError);
  assert.equal(isProjectMapV1({ ...map, nodes: [nodes[0]] }), false);
  assert.equal(isProjectMapV1({ ...map, edges: [{ ...edge, evidenceId: '' }] }), false);
  assert.equal(isProjectMapV1({ ...map, coverage: { ...coverage, mode: 'git-graph' } }), false);
});

test('AC2 RPC checks local authorization, uses 8000 ms and degrades without Git', async t => {
  const dirPath = makeTmpDir(t);
  const client = createRpcClient({ call(name, payload, timeout) {
    assert.equal(name, 'project.map.read');
    assert.equal(timeout, 8000);
    return resolveRpc(name).handler(payload);
  } });
  const spoof = await client.project.map.read({ dirPath, authorizedDirs: [dirPath] });
  assert.deepEqual(spoof, { ok: false, error: 'unregistered_project_dir' });
  fs.writeFileSync(path.join(projects, 'local.json'), JSON.stringify({ folderUris: [dirPath] }));
  const map = await client.project.map.read({ dirPath, conversations: [
    { id: 'chat-001', title: 'Local', lastSec: now / 1000, statusKind: 'pending' },
    { id: 'chat-002', parentConversationId: 'chat-001' },
    { id: 'chat-003', isRemote: true }, { id: '../escape' },
  ] });
  assert.equal(map.ok, true);
  assert.ok(isProjectMapV1(map));
  assert.equal(map.coverage.mode, 'chronological');
  assert.equal(map.coverage.hasGit, false);
  assert.equal(map.coverage.hasWorktrees, false);
  assert.equal(map.nodes.length, 2);
  assert.equal(map.nodes[0].ts, now);
  assert.deepEqual(map.edges.map(e => e.kind), ['parentOf']);
  const layout = computeProjectMapLayout(map, { laneBy: 'worktree', zoom: 'day' });
  assert.equal(layout.laneBy, 'machine');
  assert.equal(layout.edges[0].evidenceId, map.edges[0].evidenceId);
  assert.equal(layout.edges[0].source, 'renderer');
  assert.equal(layout.edges[0].fromPos.x, layout.nodes.find(n => n.id === map.edges[0].from).x);
});

test('AC3 linked worktrees, Git parents, release stations and artifact references', async t => {
  const { root, mainDir, wtDir } = createLinkedWorktreeRepo(t);
  git(mainDir, ['commit', '--allow-empty', '-m', 'release']);
  git(mainDir, ['tag', '-a', 'v1.0.0', '-m', 'release']);
  git(wtDir, ['commit', '--allow-empty', '-m', 'parallel']);
  const convWtDir = path.join(root, 'bindings');
  const brainDir = path.join(root, 'brain');
  const cid = 'chat-001';
  const dir = path.join(brainDir, cid);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(convWtDir);
  fs.writeFileSync(path.join(convWtDir, cid + '.json'), JSON.stringify({ worktreePath: wtDir }));
  fs.writeFileSync(path.join(convWtDir, 'pins.json'), JSON.stringify({
    pins: { 'chat-002': { worktreePath: wtDir } },
  }));
  const plan = path.join(dir, 'implementation_plan.md');
  fs.writeFileSync(plan, '\n# Map plan\n\nprivate-body');
  fs.writeFileSync(path.join(dir, 'other.md'), '# private-heading');
  fs.writeFileSync(path.join(dir, 'transcript_full.jsonl'), 'private-record');
  fs.writeFileSync(path.join(root, 'outside.md'), '# private-outside');
  if (process.platform !== 'win32') fs.symlinkSync(path.join(root, 'outside.md'), path.join(dir, 'task.md'));
  fs.symlinkSync(root, path.join(brainDir, 'chat-002'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(root, 'walkthrough.md'), '# private-escape');
  const options = { authorizedDirs: [mainDir], convWtDir, brainDir, now };
  const input = { dirPath: mainDir, conversations: [
    { cid, status: 'waiting', get thinking() { throw Error('unexpected read'); } },
    { cid: 'chat-003', branch: 'feat/test', worktreePath: wtDir },
  ] };
  const map = await readProjectMap(input, options);
  assert.ok(isProjectMapV1(map));
  assert.deepEqual(map.coverage, {
    hasGit: true, hasWorktrees: true, hasArtifacts: true, gitDegraded: false,
    truncated: false, mode: 'git-graph', observedAt: now,
  });
  assert.equal(map.nodes.filter(n => n.kind === 'worktree').length, 2);
  assert.equal(map.nodes.filter(n => n.kind === 'commit').length, 3);
  assert.equal(map.edges.filter(e => e.kind === 'commitParent').length, 2);
  assert.deepEqual(map.edges.filter(e => e.kind === 'boundTo').map(e => e.source).sort(), ['hook', 'manual']);
  assert.ok(!map.edges.some(e => e.from === 'conversation:chat-003'));
  assert.ok(map.edges.every(e => ['boundTo', 'commitParent', 'artifactRef'].includes(e.kind)));
  assert.equal(map.edges.filter(e => e.kind === 'artifactRef').length, 1);
  assert.deepEqual(map.nodes.filter(n => n.kind === 'artifact').map(n => n.meta), [{
    filename: 'implementation_plan.md', title: 'Map plan', mtime: Math.floor(fs.statSync(plan).mtimeMs),
  }]);
  assert.doesNotMatch(JSON.stringify(map), /private-/);
  const layout = computeProjectMapLayout(map, { laneBy: 'worktree', zoom: 'week' });
  assert.equal(layout.laneBy, 'worktree');
  assert.equal(layout.nodes.filter(n => n.kind === 'conversation').length, 2);
  assert.equal(layout.nodes.find(n => n.childCount === 1).laneId, map.edges.find(e => e.kind === 'boundTo').to);
  const station = layout.nodes.find(n => n.label === 'release');
  assert.deepEqual(station.station.tags, ['v1.0.0']);
  assert.equal(station.isTrunk, true);
  assert.equal(layout.nodes.find(n => n.label === 'parallel').isTrunk, false);
  assert.equal(layout.edges.filter(e => e.isTrunk).length, 1);
  assert.ok(layout.edges.every(e => Number.isFinite(e.fromPos.x) && Number.isFinite(e.toPos.y) && e.evidenceId));

  git(mainDir, ['worktree', 'remove', wtDir]);
  const removed = await readProjectMap(input, options);
  assert.equal(removed.coverage.mode, 'chronological');
  assert.equal(removed.nodes.find(n => n.meta.cid === cid).status, 'waiting');
  assert.ok(!removed.edges.some(e => e.kind === 'boundTo'));
});

test('AC4 history caps at 30 with no dangling commit edges', async t => {
  const dirPath = createTmpRepo(t);
  const tree = git(dirPath, ['rev-parse', 'HEAD^{tree}']);
  let head = git(dirPath, ['rev-parse', 'HEAD']);
  for (let i = 0; i < 30; i++) head = git(dirPath, ['commit-tree', tree, '-p', head, '-m', 'change ' + i]);
  git(dirPath, ['update-ref', 'refs/heads/main', head]);
  const map = await readProjectMap({ dirPath }, { authorizedDirs: [dirPath], now });
  assert.ok(isProjectMapV1(map));
  assert.equal(map.nodes.filter(n => n.kind === 'commit').length, 30);
  assert.equal(map.edges.filter(e => e.kind === 'commitParent').length, 29);
  assert.equal(map.coverage.truncated, true);
  assert.equal(map.coverage.mode, 'chronological');
});

test('AC5 workstreams cut orphans and cycles and preserve day detail', () => {
  const nodes = [chat('a'), chat('b'), chat('c'), chat('d'), chat('e', now, { machineKey: 'remote' })];
  const edges = [parent('a', 'b'), parent('b', 'c'), parent('c', 'a'), parent('absent', 'd'), parent('a', 'e')];
  assert.deepEqual(projectMapParents(nodes, edges), edges.slice(0, 2));
  const clusters = clusterWorkstreams(nodes, edges);
  assert.deepEqual(clusters.map(n => [n.id, n.childCount]), [['a', 2], ['d', 0], ['e', 0]]);
  const map = { nodes, edges, coverage };
  const week = computeProjectMapLayout(map, { zoom: 'week' });
  const detail = computeProjectMapLayout(map, { zoom: 'day' });
  assert.equal(week.nodes.length, 3);
  assert.equal(week.edges.length, 0);
  assert.equal(detail.nodes.length, 5);
  assert.equal(detail.edges.length, 2);
  assert.equal(nodes[0].childCount, 0);
});

test('AC6 deterministic lane folds, time scale and topic lanes', () => {
  const nodes = Array.from({ length: 16 }, (_, i) => chat('c' + i, now - (15 - i) * 1000, {
    meta: { topic: i % 2 ? 'release' : 'docs' },
  }));
  nodes.push(chat('other', now, { machineKey: 'other' }));
  const map = { nodes, edges: [], coverage };
  const opts = { zoom: 'day', maxNodesPerLane: 99, width: 720 };
  const layout = computeProjectMapLayout(map, opts);
  assert.deepEqual(computeProjectMapLayout({ ...map, nodes: [...nodes].reverse() }, opts), layout);
  const [lane, next] = layout.lanes;
  assert.equal(lane.nodes.length, 12);
  assert.equal(lane.overflow.foldedCount, 4);
  assert.equal(lane.overflow.label, '+4');
  assert.deepEqual(lane.overflow.hiddenIds, ['c0', 'c1', 'c2', 'c3']);
  assert.ok(lane.nodes.every((node, i) => !i || node.x > lane.nodes[i - 1].x));
  assert.equal(lane.nodes.at(-1).x, layout.nowX);
  assert.ok(next.y >= lane.y + lane.height);
  const topics = computeProjectMapLayout(map, { laneBy: 'topic', maxNodesPerLane: 3 });
  assert.deepEqual(topics.lanes.map(l => l.id), ['docs', 'release', 'untitled']);
  assert.ok(topics.lanes.every(l => l.nodes.length <= 3));
});

test('AC7 activity matrix reports observed UTC days and leaves gaps unknown', () => {
  const matrix = buildActivityMatrix14d([
    { observations: [
      { observedAt: now - 14 * day, status: 'active' }, { observedAt: now - 13 * day, status: 'idle' },
      { observedAt: now - 3 * day, status: 'running' }, { observedAt: now - day, status: 'idle' },
    ] },
    { observedAt: now - 2 * day, isRemote: true, remoteAvailable: false, status: 'active' },
    { observedAt: now - 2 * day, offlineCache: true, waiting: true },
    { observedAt: now, statusKind: 'pending', ts: now - 5 * day },
    { observedAt: now + 1, status: 'active' },
  ], now);
  assert.deepEqual(matrix, ['idle', ...Array(9).fill('unknown'), 'active', 'unknown', 'idle', 'waiting']);
  assert.deepEqual(buildActivityMatrix14d([], now), Array(14).fill('unknown'));
});
