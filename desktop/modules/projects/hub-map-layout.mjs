import { clusterWorkstreams, projectMapParents } from '../../../studio/shared/project-map-schema.mjs';

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const chronological = (a, b) => a.ts - b.ts || compare(a.id, b.id);
const inset = 24;
const trackHeight = 32;

function laneSelector(map, laneBy) {
  const bindings = new Map();
  const owners = new Map();
  const byId = new Map(map.nodes.map(node => [node.id, node]));
  for (const edge of map.edges) {
    if (edge.kind === 'boundTo') bindings.set(edge.from, edge.to);
    if (edge.kind === 'artifactRef') owners.set(edge.to, edge.from);
  }
  return node => {
    const subject = byId.get(owners.get(node.id)) || node;
    const machine = subject.machineKey || 'local';
    if (laneBy === 'machine') return machine;
    if (laneBy === 'topic') return subject.meta?.topic || 'untitled';
    if (subject.kind === 'worktree') return subject.id;
    // Commit ancestry never implies a conversation or worktree binding.
    if (subject.kind === 'commit') return machine + ':history';
    const ids = subject.meta?.memberIds || [subject.id];
    const trees = new Set(ids.map(id => bindings.get(id)).filter(Boolean));
    if (trees.size === 1) return trees.values().next().value;
    return machine + (trees.size ? ':multiple' : ':unbound');
  };
}

function groupLanes(map, laneBy, zoom, limit) {
  const items = zoom === 'week' ? clusterWorkstreams(map.nodes, map.edges) : map.nodes;
  const select = laneSelector(map, laneBy);
  const groups = new Map();
  for (const item of items) {
    const id = select(item);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(item);
  }
  return [...groups.keys()].sort(compare).map(id => {
    const ordered = groups.get(id).sort(chronological);
    const hidden = ordered.slice(0, -limit);
    const overflow = hidden.length ? {
      id: 'overflow:' + id, foldedCount: hidden.length, label: '+' + hidden.length,
      hiddenIds: hidden.map(n => n.id),
    } : null;
    return { id, nodes: ordered.slice(-limit), overflow };
  });
}

function positionLane(lane, top, xFor, metro, positions) {
  const mainY = top + trackHeight / 2;
  const hasMain = metro && lane.nodes.some(n => n.kind === 'commit' && n.meta?.isMain);
  // Reserve the trunk. Side commits and simultaneous observations stack below it.
  const rightEdges = [];
  lane.y = mainY;
  lane.nodes = lane.nodes.map(node => {
    const commit = metro && node.kind === 'commit';
    const isTrunk = Boolean(commit && node.meta?.isMain);
    const x = xFor(node.ts);
    let track = hasMain && !isTrunk ? 1 : 0;
    while (rightEdges[track] > x) track++;
    rightEdges[track] = x + 20;
    const y = mainY + track * trackHeight;
    const station = commit && node.meta?.tags?.length ? { tags: [...node.meta.tags] } : null;
    const placed = { ...node, laneId: lane.id, x, y, isTrunk, station };
    positions.set(node.id, placed);
    for (const member of node.meta?.memberIds || []) positions.set(member, placed);
    return placed;
  });
  lane.height = Math.max(1, rightEdges.length) * trackHeight;
  if (lane.overflow) Object.assign(lane.overflow, { x: inset, y: mainY });
}

function routeEdges(map, positions) {
  const edges = [];
  const parents = new Set(projectMapParents(map.nodes, map.edges));
  for (const edge of map.edges) {
    if (edge.kind === 'parentOf' && !parents.has(edge)) continue;
    const a = positions.get(edge.from), b = positions.get(edge.to);
    if (!a || !b || a === b) continue;
    const fromPos = { x: a.x, y: a.y }, toPos = { x: b.x, y: b.y };
    const midX = (a.x + b.x) / 2;
    const bends = a.y === b.y || a.x === b.x ? [] : [{ x: midX, y: a.y }, { x: midX, y: b.y }];
    edges.push({
      ...edge, from: a.id, to: b.id, fromPos, toPos, bends,
      isTrunk: edge.kind === 'commitParent' && a.isTrunk && b.isTrunk && a.meta.parents?.[0] === b.meta.sha,
    });
  }
  return edges;
}

/** Coordinates in CSS pixels. Fold markers live in the left margin, outside the node budget.
 * Undated nodes stay at the start. No ambient clock or host geometry is consulted.
 */
export function computeProjectMapLayout(map, opts = {}) {
  const { coverage } = map;
  const metro = coverage.mode === 'git-graph' && coverage.hasGit && coverage.hasWorktrees;
  const laneBy = opts.laneBy === 'worktree' && coverage.hasWorktrees ? 'worktree'
    : opts.laneBy === 'topic' ? 'topic' : 'machine';
  const zoom = opts.zoom === 'day' ? 'day' : 'week';
  const limit = Number.isFinite(opts.maxNodesPerLane) ? Math.max(1, Math.min(12, Math.floor(opts.maxNodesPerLane))) : 12;
  const width = Number.isFinite(opts.width) ? Math.max(160, opts.width) : 960;
  const nowX = width - inset;
  const now = Number.isFinite(opts.nowMs) ? opts.nowMs : coverage.observedAt;
  const lanes = groupLanes(map, laneBy, zoom, limit);
  let start = now - 1;
  for (const lane of lanes) {
    for (const node of lane.nodes) if (node.ts > 0) start = Math.min(start, node.ts);
  }
  const left = inset * 3;
  const xFor = ts => left + (nowX - left) * Math.max(0, Math.min(1, ((ts || start) - start) / (now - start)));
  const positions = new Map();
  let top = inset;
  for (const lane of lanes) {
    positionLane(lane, top, xFor, metro, positions);
    top += lane.height + inset;
  }
  return {
    mode: metro ? 'git-graph' : 'chronological', laneBy, zoom, width, height: top, nowX,
    lanes, nodes: lanes.flatMap(lane => lane.nodes), edges: routeEdges(map, positions),
  };
}
