/** Shared wire format. Timestamps are epoch milliseconds, zero means undated. */
export const PROJECT_MAP_SCHEMA_VERSION = 1;
const nodeKinds = new Set(['conversation', 'worktree', 'commit', 'artifact', 'decision']);
const signals = {
  parentOf: ['renderer'],
  boundTo: ['manual', 'hook'],
  commitParent: ['git'],
  artifactRef: ['brain'],
  blockedBy: ['explicit'],
};
const flags = ['hasGit', 'hasWorktrees', 'hasArtifacts', 'gitDegraded', 'truncated'];
const text = value => typeof value === 'string' && value.trim().length > 0;
const timestamp = value => Number.isFinite(value) && value >= 0;
const evidence = value => text(value.source) && text(value.evidenceId) && timestamp(value.observedAt);

export function isProjectMapNode(node) {
  return text(node?.id) && nodeKinds.has(node.kind) && text(node.label) &&
    text(node.machineKey) && text(node.status) && timestamp(node.ts) &&
    Number.isSafeInteger(node.childCount) && node.childCount >= 0 &&
    node.meta != null && typeof node.meta === 'object' && !Array.isArray(node.meta) && evidence(node);
}

export function isProjectMapEdge(edge) {
  return text(edge?.from) && text(edge.to) && edge.from !== edge.to &&
    Object.hasOwn(signals, edge.kind) && signals[edge.kind].includes(edge.source) && evidence(edge);
}

export function isProjectMapCoverage(coverage) {
  return timestamp(coverage?.observedAt) && flags.every(key => typeof coverage[key] === 'boolean') &&
    (coverage.mode === 'chronological' ||
      (coverage.mode === 'git-graph' && coverage.hasGit && coverage.hasWorktrees));
}

function validEndpoints(edge, kinds) {
  const from = kinds.get(edge.from), to = kinds.get(edge.to);
  if (!from || !to) return false;
  switch (edge.kind) {
    case 'parentOf': return from === 'conversation' && to === 'conversation';
    case 'boundTo': return from === 'conversation' && to === 'worktree';
    case 'commitParent': return from === 'commit' && to === 'commit';
    case 'artifactRef': return from === 'conversation' && to === 'artifact';
    case 'blockedBy': return true;
  }
}

export function isProjectMapV1(map) {
  if (map?.schemaVersion !== PROJECT_MAP_SCHEMA_VERSION || !isProjectMapCoverage(map.coverage) ||
      !Array.isArray(map.nodes) || !Array.isArray(map.edges)) return false;
  const kinds = new Map();
  for (const node of map.nodes) {
    if (!isProjectMapNode(node) || kinds.has(node.id)) return false;
    kinds.set(node.id, node.kind);
  }
  return map.edges.every(edge => isProjectMapEdge(edge) && validEndpoints(edge, kinds));
}

function checked(value, validate) {
  if (!validate(value)) throw new TypeError('Invalid ProjectMapV1 evidence');
  return value;
}

export function createProjectMapNode({
  id, kind, label = id, machineKey = 'local', status = 'unknown', ts = 0,
  childCount = 0, meta = {}, source, evidenceId, observedAt,
}) {
  return checked({ id, kind, label, machineKey, status, ts, childCount, meta, source, evidenceId, observedAt },
    isProjectMapNode);
}

export function createProjectMapEdge({ from, to, kind, source, evidenceId, observedAt }) {
  return checked({ from, to, kind, source, evidenceId, observedAt }, isProjectMapEdge);
}

export function createProjectMapCoverage({
  hasGit = false, hasWorktrees = false, hasArtifacts = false, gitDegraded = false,
  truncated = false, observedAt, mode = hasGit && hasWorktrees ? 'git-graph' : 'chronological',
}) {
  return checked({ hasGit, hasWorktrees, hasArtifacts, gitDegraded, truncated, observedAt, mode },
    isProjectMapCoverage);
}

export function createProjectMapV1({ nodes = [], edges = [], coverage }) {
  return checked({ schemaVersion: PROJECT_MAP_SCHEMA_VERSION, nodes, edges, coverage }, isProjectMapV1);
}

const DAY_MS = 86_400_000;
const activity = ['unknown', 'idle', 'active', 'waiting'];

function observationRank(row) {
  const status = String(row.statusKind || row.status || '').toLowerCase();
  if (row.waiting || status === 'waiting' || status === 'pending') return 3;
  if (row.running || status === 'active' || status === 'running') return 2;
  return status === 'idle' ? 1 : 0;
}

/** Oldest UTC day first. A snapshot describes its observation day only.
 * A last modification alone does not establish the status on intervening days.
 */
export function buildActivityMatrix14d(conversations, nowMs) {
  const cells = Array(14).fill(0);
  const today = Math.floor(nowMs / DAY_MS);
  for (const chat of conversations) {
    if (!chat || (chat.kind && chat.kind !== 'conversation') || chat.offlineCache ||
        chat.remoteAvailable === false || chat.coverageAvailable === false ||
        chat.statusKind === 'offline' || chat.status === 'offline') continue;
    for (const row of [chat, ...(Array.isArray(chat.observations) ? chat.observations : [])]) {
      if (!row || row.offlineCache || row.remoteAvailable === false || row.coverageAvailable === false) continue;
      const time = row.observedAt ?? row.ts ?? row.updatedAt ?? (row.lastSec * 1000);
      if (!timestamp(time) || !time || time > nowMs) continue;
      const index = 13 + Math.floor(time / DAY_MS) - today;
      if (index >= 0 && index < 14) cells[index] = Math.max(cells[index], observationRank(row));
    }
  }
  return cells.map(rank => activity[rank]);
}

function byId(a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Keep a forest with one parent per child. Path compression bounds long chains. */
export function projectMapParents(nodes, edges) {
  const chats = new Map(nodes.filter(n => n.kind === 'conversation').map(n => [n.id, n]));
  const roots = new Map();
  const parents = new Map();
  function root(id) {
    let current = id;
    while (roots.has(current)) current = roots.get(current);
    while (roots.has(id)) {
      const next = roots.get(id);
      roots.set(id, current);
      id = next;
    }
    return current;
  }
  for (const edge of edges) {
    if (edge.kind !== 'parentOf' || parents.has(edge.to)) continue;
    const parent = chats.get(edge.from), child = chats.get(edge.to);
    if (!parent || !child || parent.machineKey !== child.machineKey) continue;
    const ancestor = root(parent.id);
    if (ancestor === child.id) continue;
    roots.set(child.id, ancestor);
    parents.set(child.id, edge);
  }
  return [...parents.values()];
}

/** A cluster keeps a real conversation id and provenance. memberIds routes external edges. */
export function clusterWorkstreams(nodes, edges) {
  const chats = nodes.filter(n => n.kind === 'conversation').sort(byId);
  const adjacent = new Map(chats.map(n => [n.id, []]));
  const machines = new Map(nodes.map(n => [n.id, n.machineKey]));
  const trees = new Set(nodes.filter(n => n.kind === 'worktree').map(n => n.id));
  const children = new Set();
  function connect(a, b) {
    adjacent.get(a).push(b);
    adjacent.get(b).push(a);
  }
  for (const { from, to } of projectMapParents(nodes, edges)) {
    children.add(to);
    connect(from, to);
  }
  const bindings = new Map();
  for (const { kind, from, to } of edges) {
    if (kind !== 'boundTo' || !trees.has(to) || !adjacent.has(from) || machines.get(from) !== machines.get(to)) continue;
    if (bindings.has(to)) connect(from, bindings.get(to));
    else bindings.set(to, from);
  }

  const result = nodes.filter(n => n.kind !== 'conversation');
  const byChat = new Map(chats.map(n => [n.id, n]));
  const seen = new Set();
  for (const chat of chats) {
    if (seen.has(chat.id)) continue;
    const members = [];
    const stack = [chat.id];
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      members.push(byChat.get(id));
      for (const neighbor of adjacent.get(id)) stack.push(neighbor);
    }
    if (members.length === 1) {
      result.push(chat);
      continue;
    }
    members.sort((a, b) => b.ts - a.ts || byId(a, b));
    const head = members.find(n => !children.has(n.id));
    result.push({
      ...head, ts: members[0].ts,
      childCount: members.reduce((count, n) => count + (n.childCount || 0) + 1, -1),
      meta: { ...head.meta, memberIds: members.map(n => n.id) },
    });
  }
  return result;
}
