import { clusterWorkstreams, isProjectMapEdge, projectMapParents } from '../../../studio/shared/project-map-schema.mjs';

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const chronological = (a, b) => a.ts - b.ts || compare(a.id, b.id);
const inset = 24;
const railWidth = 168;
const cardWidth = 220;
const cardHeight = 88;
const stride = 248;
const trackHeight = 118;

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
      hiddenIds: hidden.map(n => n.id), hiddenNodes: hidden,
    } : null;
    return { id, nodes: ordered.slice(-limit), overflow };
  });
}

function positionLane(lane, top, xFor, lastX, metro, positions) {
  const mainY = top + trackHeight / 2;
  const hasMain = metro && lane.nodes.some(n => n.kind === 'commit' && n.meta?.isMain);
  let nextX = 0;
  lane.top = top;
  lane.y = mainY;
  lane.nodes = lane.nodes.map((node, index) => {
    const commit = metro && node.kind === 'commit';
    const isTrunk = Boolean(commit && node.meta?.isMain);
    // Leave room for every later card, even when timestamps coincide.
    const latest = lastX - (lane.nodes.length - index - 1) * stride;
    const x = Math.max(nextX, Math.min(xFor(node.ts), latest));
    nextX = x + stride;
    const y = hasMain && !isTrunk ? mainY + trackHeight : mainY;
    const station = commit && node.meta?.tags?.length ? { tags: [...node.meta.tags] } : null;
    const placed = {
      ...node, laneId: lane.id, x, y, isTrunk, station,
      cardX: x - cardWidth / 2, cardY: y - cardHeight / 2, cardW: cardWidth, cardH: cardHeight,
    };
    positions.set(node.id, placed);
    for (const member of node.meta?.memberIds || []) positions.set(member, placed);
    return placed;
  });
  lane.height = lane.nodes.some(n => n.y !== mainY) ? trackHeight * 2 : trackHeight;
  if (lane.overflow) Object.assign(lane.overflow, { x: railWidth / 2, y: mainY });
}

function cardPath(a, b) {
  const x = a.cardX + a.cardW, end = b.cardX;
  const start = `M ${x} ${a.y}`;
  if (end - x >= 28 && (a.y !== b.y || end - x < stride)) {
    const mid = (x + end) / 2;
    return `${start} C ${mid} ${a.y} ${mid} ${b.y} ${end} ${b.y}`;
  }
  // Git parents run backwards in time. Route around both card faces in the gutter.
  const side = b.y > a.y ? 1 : -1;
  const gutter = a.y + side * (a.cardH / 2 + 8);
  const turn = end > x ? 1 : -1;
  const arrival = b.y > gutter ? 1 : -1;
  return [
    start, `Q ${x + 12} ${a.y} ${x + 12} ${a.y + side * 12}`,
    `V ${gutter - side * 6} Q ${x + 12} ${gutter} ${x + 12 + turn * 6} ${gutter}`,
    `H ${end - 12 - turn * 6} Q ${end - 12} ${gutter} ${end - 12} ${gutter + arrival * 6}`,
    `V ${b.y - arrival * 12} Q ${end - 12} ${b.y} ${end} ${b.y}`,
  ].join(' ');
}

function routeEdges(map, positions) {
  const edges = [];
  const parents = new Set(projectMapParents(map.nodes, map.edges));
  for (const edge of map.edges) {
    if (!isProjectMapEdge(edge) || (edge.kind === 'parentOf' && !parents.has(edge))) continue;
    const a = positions.get(edge.from), b = positions.get(edge.to);
    if (!a || !b || a === b) continue;
    const fromPos = { x: a.x, y: a.y }, toPos = { x: b.x, y: b.y };
    const midX = (a.x + b.x) / 2;
    const bends = a.y === b.y || a.x === b.x ? [] : [{ x: midX, y: a.y }, { x: midX, y: b.y }];
    edges.push({
      ...edge, from: a.id, to: b.id, fromPos, toPos, bends, pathD: cardPath(a, b),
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
  const now = Number.isFinite(opts.nowMs) ? opts.nowMs : coverage.observedAt;
  const lanes = groupLanes(map, laneBy, zoom, limit);
  const left = railWidth + inset + cardWidth / 2;
  const columns = lanes.reduce((max, lane) => Math.max(max, lane.nodes.length), 1);
  const width = Math.max(Number.isFinite(opts.width) ? opts.width : 960,
    left + (columns - 1) * stride + cardWidth / 2 + 2 * inset);
  const lastX = width - cardWidth / 2 - 2 * inset;
  // An observation at exactly "now" retains the original center/time alignment.
  const nowX = lanes.some(lane => lane.nodes.at(-1)?.ts >= now) ? lastX : width - inset;
  let start = now - 1;
  for (const lane of lanes) {
    for (const node of lane.nodes) if (node.ts > 0) start = Math.min(start, node.ts);
  }
  const xFor = ts => left + Math.round((lastX - left) * Math.max(0, Math.min(1, ((ts || start) - start) / (now - start))));
  const positions = new Map();
  let top = inset;
  for (const lane of lanes) {
    positionLane(lane, top, xFor, lastX, metro, positions);
    top += lane.height;
  }
  return {
    mode: metro ? 'git-graph' : 'chronological', laneBy, zoom, width, height: top + inset, nowX,
    railWidth, cardWidth, cardHeight,
    lanes, nodes: lanes.flatMap(lane => lane.nodes), edges: routeEdges(map, positions),
  };
}
