import { h } from '../../core/dom.mjs';
import {
  clusterWorkstreams, createProjectMapCoverage, createProjectMapEdge, createProjectMapNode,
  createProjectMapV1, isProjectMapEdge, isProjectMapNode, isProjectMapV1, projectMapParents,
} from '../../../studio/shared/project-map-schema.mjs';

const cidOf = chat => chat?.cid || chat?.id;
const conversationId = cid => 'conversation:' + cid;
const localize = zh => zh;

function machineOf(chat, fallback) {
  const host = chat.remoteHostId || /^rc~([^~]+)~/i.exec(cidOf(chat))?.[1];
  if (host) return 'rc~' + host;
  if (chat.isRemote || chat.readOnly || chat.offlineCache) {
    return chat.machineKey && chat.machineKey !== 'local' ? chat.machineKey : 'remote';
  }
  return chat.machineKey || fallback;
}

function activity(chat) {
  const status = chat.statusKind || chat.status;
  if (chat.offlineCache || status === 'offline') return 'offline';
  if (chat.waiting || chat.waitingSteps?.length || ['pending', 'waiting', 'blocked'].includes(status)) return 'waiting';
  if (chat.running || status === 'active' || status === 'running') return 'running';
  return status === 'landed' ? 'landed' : 'idle';
}

function withParents(nodes, edges, coverage) {
  const parents = projectMapParents(nodes, edges);
  const counts = new Map();
  for (const edge of parents) counts.set(edge.from, (counts.get(edge.from) || 0) + 1);
  return createProjectMapV1({
    nodes: nodes.map(node => counts.has(node.id)
      ? { ...node, childCount: Math.max(node.childCount, counts.get(node.id)) } : node),
    edges: [...parents, ...edges.filter(edge => edge.kind !== 'parentOf')], coverage,
  });
}

export function buildReduxChronologicalMap(logicalProject) {
  const observedAt = Date.now();
  const nodes = new Map(), edges = [];
  const children = new Map((logicalProject.childNodes || []).map(chat => [cidOf(chat), chat]));
  const links = new Map();
  for (const { parentId, childId } of logicalProject.parentEdges || []) {
    if (!links.has(parentId)) links.set(parentId, []);
    links.get(parentId).push(childId);
  }
  function connect(parent, child) {
    if (!parent || !child || parent === child) return;
    edges.push(createProjectMapEdge({
      from: conversationId(parent), to: conversationId(child), kind: 'parentOf',
      source: 'renderer', evidenceId: parent + ':' + child, observedAt,
    }));
  }
  const fallback = machineOf(logicalProject, 'local');
  const queue = (logicalProject.chats || []).map(chat => ({ chat, machine: fallback }));
  // Only walk descendants of this project's chats, even for a global Redux child index.
  for (const { chat, machine } of queue) {
    const cid = cidOf(chat);
    if (!cid || nodes.has(cid)) continue;
    const machineKey = machineOf(chat, machine);
    const ts = chat.ts ?? chat.updatedAt ?? chat.lastSec * 1000;
    nodes.set(cid, createProjectMapNode({
      id: conversationId(cid), kind: 'conversation', machineKey, label: chat.title?.trim() || cid,
      ts: Number.isFinite(ts) && ts > 0 ? ts : 0, status: activity(chat),
      childCount: Number.isSafeInteger(chat.childCount) ? Math.max(0, chat.childCount) : 0,
      meta: { cid, waitingSteps: chat.waitingSteps || [], projectId: chat.projectId },
      source: 'renderer', evidenceId: cid, observedAt,
    }));
    connect(chat.parentId || chat.parentConversationId, cid);
    for (const child of [...(chat.children || []), ...(links.get(cid) || [])]) {
      const id = typeof child === 'string' ? child : cidOf(child);
      connect(cid, id);
      const row = typeof child === 'string' ? children.get(id) : child;
      if (row) queue.push({ chat: row, machine: machineKey });
    }
  }
  return withParents([...nodes.values()], edges, createProjectMapCoverage({ observedAt }));
}

export function mergeDaemonMapOverlay(baseMap, daemonMap) {
  if (!daemonMap || daemonMap.ok === false || !Array.isArray(daemonMap.nodes)) return baseMap;
  const byId = new Map(baseMap.nodes.map(node => [node.id, node]));
  for (const node of daemonMap.nodes) {
    if (isProjectMapNode(node) && !byId.has(node.id)) byId.set(node.id, node);
  }
  const edges = [...baseMap.edges];
  const seen = new Set(edges.map(edge => JSON.stringify([edge.kind, edge.from, edge.to])));
  for (const edge of daemonMap.edges || []) {
    if (!isProjectMapEdge(edge)) continue;
    const from = byId.get(edge.from), to = byId.get(edge.to);
    if (!from || !to || from.machineKey !== 'local' || to.machineKey !== 'local') continue;
    const key = JSON.stringify([edge.kind, edge.from, edge.to]);
    if (seen.has(key)) continue;
    // Validate endpoint kinds as well as provenance without rejecting other good evidence.
    if (!isProjectMapV1({ ...baseMap, nodes: [from, to], edges: [edge] })) continue;
    seen.add(key);
    edges.push(edge);
  }
  const coverage = createProjectMapCoverage({ ...baseMap.coverage, ...daemonMap.coverage });
  return withParents([...byId.values()], edges, coverage);
}

function svg(tag, attrs = {}, label) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  if (label !== undefined) el.textContent = label;
  return el;
}

function interactive(attrs, label, activate) {
  const group = svg('g', { role: 'button', tabindex: 0, cursor: 'pointer', 'aria-label': label, ...attrs });
  group.append(svg('title', {}, label));
  group.addEventListener('click', activate);
  group.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.stopPropagation();
    activate();
  });
  return group;
}

const accent = 'var(--vscode-focusBorder, #4087e8)';
const colors = { running: '#16ad96', active: '#16ad96', waiting: '#db921d', landed: '#329866' };
const edgeColors = { parentOf: '#8d81d4', boundTo: '#289b98', blockedBy: '#db921d', artifactRef: '#8896aa' };

function pill(parent, x, y, label, width, color) {
  parent.append(
    svg('rect', { x: x - width / 2, y: y - 10, width, height: 20, rx: 10, fill: color, 'fill-opacity': 0.17 }),
    svg('text', { x, y: y + 4, 'text-anchor': 'middle', 'font-size': 11, fill: 'currentColor' }, label),
  );
}

function laneLabel(lane, L) {
  if (lane.label) return lane.label;
  if (lane.id === 'local') return L('本机', 'Local');
  if (lane.id === 'untitled') return L('未分组', 'Ungrouped');
  if (lane.id === 'local:history') return L('提交历史', 'History');
  if (lane.id === 'local:unbound') return L('未绑定', 'Unbound');
  if (lane.id === 'local:multiple') return L('多个分支', 'Multiple branches');
  return lane.nodes.find(node => node.id === lane.id)?.label || lane.id.replace(/^rc~/, '');
}

function statusLabel(status, L) {
  return ({
    running: L('运行中', 'Running'), active: L('运行中', 'Running'), waiting: L('待处理', 'Waiting'),
    idle: L('空闲', 'Idle'), landed: L('已落地', 'Landed'), offline: L('离线', 'Offline'),
  })[status] || status;
}

function drawNode(node, selected, L, onSelectNode, room) {
  const { id, x, y, status, childCount } = node;
  const tags = node.station?.tags || [];
  const label = [node.label, statusLabel(status, L), ...tags, childCount ? '+' + childCount : '',
    node.ts ? new Date(node.ts).toLocaleString() : ''].filter(Boolean).join(' · ');
  const group = interactive({
    'data-node-id': id, 'data-status': status, 'data-kind': node.kind,
    'aria-pressed': selected, 'data-selected': selected, 'data-trunk': node.isTrunk,
  }, label, () => onSelectNode?.(id));
  const color = node.isTrunk ? accent : colors[status] || '#8996a8';
  const filled = node.isTrunk || status === 'landed';
  if (selected) group.append(svg('circle', { cx: x, cy: y, r: 12, fill: accent, 'fill-opacity': 0.2, stroke: accent }));
  if ((status === 'running' || status === 'active') && !document.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    const pulse = svg('circle', { cx: x, cy: y, r: 10, fill: color, opacity: 0.2 });
    pulse.append(svg('animate', { attributeName: 'opacity', values: '0.1;0.45;0.1', dur: '1.8s', repeatCount: 'indefinite' }));
    group.append(pulse);
  }
  group.append(svg('circle', {
    cx: x, cy: y, r: 6, stroke: color, 'stroke-width': 2.5,
    fill: filled ? color : 'var(--vscode-editor-background, Canvas)',
  }));
  const side = room < 0 ? -1 : 1;
  const badge = tags.length ? tags.join(' · ') : childCount ? '+' + childCount : '';
  let offset = 12;
  if (badge) {
    const width = Math.min(126, 16 + badge.length * 7);
    const holder = svg('g', tags.length ? { 'data-station': tags.join(' ') } : { 'data-child-count': childCount });
    pill(holder, x + side * (offset + width / 2), y, badge.length > 16 ? badge.slice(0, 15) + '…' : badge, width, color);
    group.append(holder);
    offset += width + 4;
  }
  const chars = Math.min(20, Math.floor((Math.abs(room) - offset - 10) / 12));
  if (chars >= 3 && !tags.length && node.kind !== 'commit') {
    group.append(svg('text', {
      x: x + side * offset, y: y + 4, 'text-anchor': side > 0 ? 'start' : 'end',
    }, node.label.length > chars ? node.label.slice(0, chars - 1) + '…' : node.label));
  }
  return group;
}

// Layout reserves space for circles. Give badges and short conversation labels
// extra rows where necessary, keeping timestamps and edge endpoints aligned.
function spaceLabels(layout) {
  const positions = new Map();
  let extra = 0;
  const lanes = layout.lanes.map(lane => {
    const y = lane.y + extra;
    const rows = new Map();
    for (const node of lane.nodes) {
      if (!rows.has(node.y)) rows.set(node.y, []);
      rows.get(node.y).push(node);
    }
    const nodes = [];
    for (const [, row] of [...rows].sort(([a], [b]) => a - b)) {
      const ends = [];
      for (const node of row) {
        const width = node.station ? 154 : node.kind === 'commit' ? 20 : node.childCount ? 144 : 104;
        const left = node.x + width > layout.nowX + 32 ? node.x - width + 10 : node.x - 10;
        let index = 0;
        while (ends[index] > left) index++;
        ends[index] = left + width;
        const placed = { ...node, y: node.y + extra + index * 32, labelLeft: left < node.x - 10 };
        positions.set(node.id, placed);
        nodes.push(placed);
      }
      extra += (ends.length - 1) * 32;
    }
    return { ...lane, y, nodes, height: lane.height + lane.y + extra - y };
  });
  const edges = layout.edges.map(edge => {
    const a = positions.get(edge.from), b = positions.get(edge.to);
    if (!a || !b || (a.y === edge.fromPos.y && b.y === edge.toPos.y)) return edge;
    const x = (a.x + b.x) / 2;
    const bends = a.x === b.x || a.y === b.y ? [] : [{ x, y: a.y }, { x, y: b.y }];
    return { ...edge, fromPos: a, toPos: b, bends };
  });
  return { ...layout, lanes, edges, height: layout.height + extra };
}

export function renderProjectMapSvg({ layout, selectedNodeId, L = localize, onSelectNode, onExpandFold }) {
  layout = spaceLabels(layout);
  const { width, height, nowX, mode, zoom, laneBy } = layout;
  const root = svg('svg', {
    class: 'ag-hub-map', viewBox: '-20 0 ' + (width + 40) + ' ' + height,
    width: width + 40, height, role: 'group', 'aria-label': L('项目脉络图', 'Project map'),
    'data-mode': mode, 'data-zoom': zoom, 'data-lane-by': laneBy, fill: 'currentColor', 'font-size': 12,
  });
  const nodes = svg('g');
  for (const lane of layout.lanes) {
    const top = lane.y - 16;
    const trunk = lane.nodes.some(node => node.isTrunk);
    const band = svg('g', { 'data-lane-id': lane.id });
    band.append(
      svg('rect', { x: -16, y: top, width: width + 32, height: lane.height, rx: 8, opacity: 0.045 }),
      svg('text', { x: -8, y: top - 6, 'font-weight': 600 }, laneLabel(lane, L) + (trunk ? ' · main' : '')),
    );
    root.append(band);
    const count = lane.overflow?.foldedCount ?? lane.foldedCount;
    if (count) {
      const label = '+' + count + L(' 更早', ' earlier');
      const fold = interactive({ 'data-fold-lane': lane.id }, label, () => onExpandFold?.(lane.id));
      pill(fold, 21, lane.y, label, 76, accent);
      nodes.append(fold);
    }
    const tracks = new Map();
    for (const node of lane.nodes) {
      if (!tracks.has(node.y)) tracks.set(node.y, []);
      tracks.get(node.y).push(node);
    }
    for (const track of tracks.values()) {
      let right = 62;
      track.forEach((node, i) => {
        const next = track[i + 1];
        const ahead = (next ? next.x - (next.labelLeft ? 144 : 0) : width + 16) - node.x;
        const behind = node.x - right;
        const room = node.labelLeft ? -behind : ahead;
        const group = drawNode(node, node.id === selectedNodeId, L, onSelectNode, room);
        nodes.append(group);
        right = node.x + (room > 0 ? Math.min(room - 10, 260) : 10);
      });
    }
  }
  root.append(
    svg('line', { x1: nowX, x2: nowX, y1: 20, y2: height - 8, stroke: 'currentColor', opacity: 0.38 }),
    svg('text', { x: nowX, y: 16, 'text-anchor': 'middle' }, L('现在', 'Now')),
  );
  for (const edge of layout.edges) {
    if (!isProjectMapEdge(edge)) continue;
    const points = [edge.fromPos, ...(edge.bends || []), edge.toPos].map(p => p.x + ',' + p.y).join(' ');
    const line = svg('polyline', {
      points, 'data-edge-kind': edge.kind, fill: 'none', stroke: edgeColors[edge.kind] || accent,
      'stroke-width': edge.isTrunk ? 4 : 2, 'stroke-linejoin': 'round', opacity: edge.isTrunk ? 1 : 0.7,
    });
    line.append(svg('title', {}, [edge.kind, edge.source, edge.evidenceId].join(' · ')));
    root.append(line);
  }
  root.append(nodes);
  return root;
}

export function renderProjectMapAccessibleList({ map, layout, selectedNodeId, L = localize, formatAge, onSelectNode }) {
  const items = layout.zoom === 'week' ? clusterWorkstreams(map.nodes, map.edges) : map.nodes;
  const byId = new Map(items.map(node => [node.id, node]));
  return h('div', { className: 'ag-hub-map-list' }, layout.lanes.map(lane => {
    const hidden = (lane.overflow?.hiddenIds || []).map(id => byId.get(id)).filter(Boolean);
    const title = laneLabel(lane, L);
    return h('section', { 'data-lane-id': lane.id }, h('h3', null, title),
      h('ul', { 'aria-label': title }, [...hidden, ...lane.nodes].reverse().map(node => {
        const age = node.ts && (formatAge?.(node.ts / 1000) || new Date(node.ts).toLocaleString());
        return h('li', null, h('button', {
          type: 'button', 'data-node-id': node.id, 'data-status': node.status,
          'aria-pressed': node.id === selectedNodeId, onClick: () => onSelectNode?.(node.id),
        }, [node.label, statusLabel(node.status, L), ...(node.meta.tags || []),
          node.childCount && '+' + node.childCount, age].filter(Boolean).join(' · ')));
      })));
  }));
}
