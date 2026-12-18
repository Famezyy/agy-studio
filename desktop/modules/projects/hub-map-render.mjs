import { h } from '../../core/dom.mjs';
import {
  createProjectMapCoverage, createProjectMapEdge, createProjectMapNode,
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
  if (chat.unread) return 'unread';
  if (status === 'unread' || status === 'updated') return 'unread';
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
      meta: {
        cid, waitingSteps: chat.waitingSteps || [], projectId: chat.projectId,
        branch: chat.branch, commitCount: chat.commitCount,
      },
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

function laneLabel(lane, L) {
  if (lane.label) return lane.label;
  if (lane.id === 'local') return L('本机', 'Local');
  if (lane.id === 'untitled') return L('未分组', 'Ungrouped');
  if (lane.id === 'local:history') return L('提交历史', 'History');
  if (lane.id === 'local:unbound') return L('未绑定', 'Unbound');
  if (lane.id === 'local:multiple') return L('多个分支', 'Multiple branches');
  return lane.nodes.find(node => node.id === lane.id)?.label || lane.id.replace(/^rc~/, '');
}

const accent = 'var(--agy-accent-link, #4087e8)';
const colors = {
  running: '#16ad96', active: '#16ad96', waiting: '#db921d', unread: '#528cda', landed: '#329866', done: '#8292a7',
};
const edgeColors = { parentOf: '#8d81d4', boundTo: '#289b98', blockedBy: '#db921d', artifactRef: '#8896aa' };
const row = { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 };
const truncate = { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' };
const badge = { fontSize: '11px', lineHeight: '17px', padding: '0 6px', borderRadius: '6px' };
const subtle = 'rgb(128 128 128 / 10%)';
const border = '1px solid rgb(128 128 128 / 20%)';
const px = value => value + 'px';
const laneItems = lane => [...(lane.overflow?.hiddenNodes || []), ...lane.nodes];

function statusLabel(status, L) {
  return ({
    running: L('运行中', 'Running'), active: L('运行中', 'Running'), waiting: L('等你批准', 'Awaiting approval'),
    unread: L('新汇报', 'New report'), idle: L('已完成', 'Done'), landed: L('已合入', 'Merged'),
    offline: L('离线', 'Offline'), unknown: L('未标记', 'Unmarked'),
  })[status] || status;
}

function dot(status) {
  const el = h('span', {
    className: 'ag-hub-status-dot', 'aria-hidden': true,
    style: { width: '7px', height: '7px', borderRadius: '50%', background: colors[status] || colors.done },
  });
  if (['running', 'active'].includes(status) && document.documentElement.dataset.agyMotion !== 'off' &&
      !document.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    el.animate?.([{ opacity: 1 }, { opacity: 0.35 }, { opacity: 1 }], { duration: 1800, iterations: Infinity });
  }
  return el;
}

function activateButton(attrs, activate, ...children) {
  return h('button', {
    ...attrs, type: 'button', role: 'button', tabindex: 0, onClick: activate,
    onKeyDown(event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      activate();
    },
  }, ...children);
}

function age(ts, formatAge, L) {
  if (!ts) return '';
  if (formatAge) return formatAge(ts / 1000);
  const minutes = Math.floor((Date.now() - ts) / 60000);
  if (minutes < 1) return L('刚刚', 'now');
  const value = minutes < 60 ? minutes + 'm' : minutes < 1440 ? Math.floor(minutes / 60) + 'h' : Math.floor(minutes / 1440) + 'd';
  return value + L(' 前', ' ago');
}

// Count actual child relationships, not independent chats sharing a checkout.
function workstreamSummary(node, byId) {
  const members = node.meta.memberIds && byId ? node.meta.memberIds.map(id => byId.get(id)).filter(Boolean) : [node];
  const statuses = new Set(members.map(n => n.status === 'updated' ? 'unread' : n.status));
  const status = ['waiting', 'running', 'active', 'unread'].find(s => statuses.has(s)) || node.status;
  const children = members.reduce((n, member) => n + member.childCount, 0);
  return { members, status, children };
}

function cardData(map, layout, L) {
  const nodes = map?.nodes || layout.nodes;
  const byId = map && new Map(nodes.map(n => [n.id, n]));
  const multi = new Set(nodes.filter(n => n.kind === 'conversation' && n.status !== 'offline').map(n => n.machineKey)).size > 1;
  const commits = new Set(nodes.filter(n => n.kind === 'commit').map(n => n.meta.sha).filter(Boolean));
  const links = new Map();
  for (const edge of map?.edges || []) {
    if (!isProjectMapEdge(edge) || !['boundTo', 'artifactRef'].includes(edge.kind)) continue;
    if (!links.has(edge.from)) links.set(edge.from, []);
    links.get(edge.from).push(byId.get(edge.to));
  }
  return node => {
    const { members, status, children } = workstreamSummary(node, byId);
    const evidence = new Set(members.flatMap(n => links.get(n.id) || []));
    const trees = [...evidence].filter(n => n?.kind === 'worktree');
    const artifacts = [...evidence].filter(n => n?.kind === 'artifact');
    if (node.kind === 'worktree') trees.push(node);
    const chips = [];
    function chip(kind, label, attrs = {}) {
      chips.push(h('span', {
        'data-chip': kind, title: label, ...attrs,
        style: { ...badge, ...truncate, background: subtle, flex: kind === 'children' ? 'none' : '0 1 auto' },
      }, label));
    }
    if (multi || node.machineKey !== 'local') {
      chip('terminal', node.machineKey === 'local' ? L('本机', 'Local') : '🔒 ' + node.machineKey.replace(/^rc~/, ''));
    }
    const branch = trees[0]?.meta.branch || trees[0]?.label || node.meta.branch;
    if (branch) chip('branch', branch);
    if (children) chip('children', '+' + children + L(' 子任务', ' subtasks'), { 'data-child-count': children });
    if (artifacts.length === 1) chip('artifact', artifacts[0].meta.filename || artifacts[0].label);
    else if (artifacts.length) chip('artifact', artifacts.length + L(' 产物', ' artifacts'));
    if (node.kind === 'artifact' && node.meta.filename) chip('artifact', node.meta.filename);
    const count = node.meta.commitCount || new Set(trees.map(n => n.meta.head).filter(sha => commits.has(sha))).size;
    if (count > 0) chip('commits', count + (count === 1 ? ' commit' : ' commits'));
    if (node.station) chip('release', node.station.tags.join(' · '), { 'data-station': node.station.tags.join(' ') });
    if (node.kind === 'commit' && node.meta.sha) chip('sha', node.meta.sha.slice(0, 8));
    return { status, chips };
  };
}

function nodeCard(node, { status, chips }, { selectedNodeId, L, formatAge, onSelectNode }, flow = false) {
  const selected = node.id === selectedNodeId;
  const color = colors[status] || colors.done;
  const position = flow ? {
    position: 'absolute', left: px(node.cardX), top: px(node.cardY), width: px(node.cardW), height: px(node.cardH),
    pointerEvents: 'auto',
  } : { width: '100%', minHeight: '104px' };
  const pill = node.kind === 'conversation' ? statusLabel(status, L) : ({
    worktree: L('工作树', 'Worktree'), artifact: L('产物', 'Artifact'), commit: L('提交', 'Commit'), decision: L('决策', 'Decision'),
  })[node.kind];
  return activateButton({
    className: 'ag-hub-node-card', 'data-node-id': node.id, 'data-status': status, 'data-kind': node.kind,
    'data-selected': String(selected), 'aria-pressed': selected, 'data-trunk': String(!!node.isTrunk),
    style: {
      ...position, boxSizing: 'border-box', display: 'grid', gridTemplateRows: '17px 1fr auto',
      gridTemplateColumns: 'minmax(0, 1fr)', gap: flow ? '3px' : '7px', padding: flow ? '6px 9px' : '11px',
      textAlign: 'start', whiteSpace: 'normal', cursor: 'pointer', color: 'var(--agy-ink, CanvasText)',
      border: selected || node.isTrunk ? '1px solid ' + accent : border, borderRadius: '10px',
      background: 'var(--agy-panel, Canvas)', boxShadow: selected ? '0 0 0 1px ' + accent : '0 2px 4px rgb(0 0 0 / 5%)',
      transition: 'opacity 120ms, box-shadow 120ms',
    },
  }, () => onSelectNode?.(node.id),
  h('span', { style: row },
    h('span', { className: 'ag-hub-node-status', style: {
      ...row, ...badge, background: color + '20', fontWeight: 550,
    } }, dot(status), pill),
    h('time', { style: {
      ...truncate, marginInlineStart: 'auto', fontSize: '11px', fontVariantNumeric: 'tabular-nums', color: 'var(--agy-caption)',
    } }, age(node.ts, formatAge, L))),
  h('span', { className: 'ag-hub-node-title', title: node.label, style: {
    display: '-webkit-box', '-webkit-line-clamp': '2', '-webkit-box-orient': 'vertical', overflow: 'hidden',
    overflowWrap: 'anywhere', fontSize: '13px', lineHeight: '17px', maxHeight: '34px', fontWeight: 550,
  } }, node.label),
  h('span', { className: 'ag-hub-node-chips', style: {
    ...row, gap: '3px', flexWrap: flow ? 'nowrap' : 'wrap', color: 'var(--agy-secondary)',
  } }, chips));
}

export function renderProjectKanbanBoard({ map, layout, selectedNodeId, L = localize, formatAge, onSelectNode }) {
  const options = { selectedNodeId, L, formatAge, onSelectNode };
  const describe = cardData(map, layout, L);
  const columns = [
    ['waiting', L('等你拍板', 'Your decision')], ['running', L('推进中', 'In progress')],
    ['unread', L('有新汇报', 'New reports')], ['done', L('近期完成', 'Recently completed')],
  ];
  const groups = new Map(columns.map(([id]) => [id, []]));
  const items = layout.lanes.flatMap(laneItems).filter(n => n.kind === 'conversation' && n.status !== 'offline');
  for (const node of items.sort((a, b) => b.ts - a.ts)) {
    const data = describe(node);
    const key = data.status === 'active' ? 'running' : data.status;
    const column = groups.get(key) || groups.get('done');
    column.push(nodeCard(node, data, options));
  }
  return h('div', { className: 'ag-hub-kanban', style: {
    display: 'grid', gridTemplateColumns: 'repeat(4, minmax(218px, 1fr))', gap: '12px', minHeight: '100%',
  } }, columns.map(([id, title]) => {
    const cards = groups.get(id);
    return h('section', { className: 'ag-hub-kb-col', 'data-col': id, 'aria-label': title, style: {
      display: 'flex', flexDirection: 'column', gap: '9px', padding: '9px', borderRadius: '12px',
      background: 'rgb(128 128 128 / 5%)',
    } },
    h('h3', { style: { ...row, margin: '3px 3px 6px', fontSize: '13px', fontWeight: 600 } },
      dot(id), title, h('span', { className: 'ag-hub-kb-count', style: {
        ...badge, fontVariantNumeric: 'tabular-nums', background: subtle,
      } }, cards.length)),
    cards.length ? cards : h('span', { style: { textAlign: 'center', opacity: 0.4 } }, '—'));
  }));
}

function highlightPaths(canvas, cards, paths) {
  let current;
  function mark(el, highlight) {
    delete el.dataset.highlight;
    delete el.dataset.dim;
    if (current) el.dataset[highlight ? 'highlight' : 'dim'] = 'true';
    el.style.opacity = current && !highlight ? '0.25' : '';
    if (el.dataset.edgeKind) el.style.strokeWidth = current && highlight ? '4' : '';
    else el.style.outline = current && highlight ? '2px solid ' + accent : '';
  }
  function show(id) {
    if (current === id) return;
    current = id;
    if (id) canvas.dataset.hoverActive = 'true';
    else delete canvas.dataset.hoverActive;
    const neighbors = new Set([id]);
    for (const path of paths) {
      const { from, to } = path.dataset;
      const linked = from === id || to === id;
      if (linked) neighbors.add(from === id ? to : from);
      mark(path, linked);
    }
    for (const [key, card] of cards) mark(card, neighbors.has(key));
  }
  for (const [id, card] of cards) {
    const enter = () => show(id);
    const leave = () => { if (current === id) show(null); };
    for (const type of ['pointerenter', 'mouseenter', 'focus']) card.addEventListener(type, enter);
    for (const type of ['pointerleave', 'mouseleave', 'blur']) card.addEventListener(type, leave);
  }
}

export function renderProjectMapSvg({ layout, map, selectedNodeId, L = localize, formatAge, onSelectNode, onExpandFold }) {
  const { width, height, nowX, mode, zoom, laneBy, railWidth } = layout;
  const attrs = { 'data-mode': mode, 'data-zoom': zoom, 'data-lane-by': laneBy };
  const canvas = h('div', {
    className: 'ag-hub-flow-canvas', ...attrs, role: 'group', 'aria-label': L('项目轨道图', 'Project flow'),
    style: { position: 'relative', isolation: 'isolate', width: px(width), height: px(height) },
  });
  const rail = h('div', { className: 'ag-hub-flow-lanes', style: {
    position: 'sticky', left: 0, width: px(railWidth), height: '100%', zIndex: 2,
    background: 'var(--agy-canvas, Canvas)', borderRight: border,
  } });
  const root = svg('svg', {
    class: 'ag-hub-map', ...attrs, viewBox: '0 0 ' + width + ' ' + height,
    width, height, fill: 'currentColor', 'font-size': 12,
  });
  root.style.position = 'absolute';
  root.style.inset = '0';
  const layer = h('div', { className: 'ag-hub-flow-nodes', style: {
    position: 'absolute', inset: 0, pointerEvents: 'none',
  } });
  const describe = cardData(map, layout, L);
  const cards = new Map(), paths = [];
  for (const [index, lane] of layout.lanes.entries()) {
    const trunk = lane.nodes.some(node => node.isTrunk);
    const title = laneLabel(lane, L) + (trunk ? ' · main' : '');
    const label = h('div', { 'data-lane-id': lane.id, style: {
      position: 'absolute', top: px(lane.top), height: px(lane.height), insetInline: 0, padding: '0 12px',
      display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: '8px', fontSize: '12px',
      background: index % 2 ? 'transparent' : 'rgb(128 128 128 / 5%)',
    } }, h('strong', { style: truncate, title }, title));
    rail.append(label);
    root.append(svg('rect', {
      x: railWidth, y: lane.top, width: width - railWidth, height: lane.height,
      fill: index % 2 ? 'currentColor' : accent, opacity: index % 2 ? 0.035 : 0.06,
    }));
    if (trunk) root.append(svg('line', {
      'data-trunk': 'true', x1: railWidth, x2: nowX, y1: lane.y, y2: lane.y, stroke: accent, opacity: 0.4, 'stroke-width': 3,
    }));
    const count = lane.overflow?.foldedCount ?? lane.foldedCount;
    if (count) label.append(activateButton({
      'data-fold-lane': lane.id, style: { ...badge, alignSelf: 'start', background: subtle, color: accent },
    }, () => onExpandFold?.(lane.id), '+' + count + L(' 更早', ' earlier')));
    for (const node of lane.nodes) {
      const card = nodeCard(node, describe(node), { selectedNodeId, L, formatAge, onSelectNode }, true);
      cards.set(node.id, card);
      layer.append(card);
    }
  }
  root.append(
    svg('line', { x1: nowX, x2: nowX, y1: 20, y2: height - 8, stroke: 'currentColor', 'stroke-dasharray': '4 5', opacity: 0.45 }),
    svg('text', { x: nowX, y: 16, 'text-anchor': 'middle' }, L('现在', 'Now')),
  );
  for (const edge of layout.edges) {
    if (!isProjectMapEdge(edge) || !cards.has(edge.from) || !cards.has(edge.to)) continue;
    const path = svg('path', {
      d: edge.pathD, 'data-edge-kind': edge.kind, 'data-from': edge.from, 'data-to': edge.to,
      fill: 'none', stroke: edgeColors[edge.kind] || accent, 'stroke-width': edge.isTrunk ? 4 : 2,
      'stroke-linecap': 'round', opacity: edge.isTrunk ? 1 : 0.75,
    });
    path.append(svg('title', {}, [edge.kind, edge.source, edge.evidenceId].join(' · ')));
    root.append(path);
    paths.push(path);
  }
  canvas.append(rail, root, layer);
  highlightPaths(canvas, cards, paths);
  return canvas;
}

export function renderProjectMapAccessibleList({ map, layout, selectedNodeId, L = localize, formatAge, onSelectNode }) {
  const byId = map && new Map(map.nodes.map(n => [n.id, n]));
  return h('div', { className: 'ag-hub-map-list' }, layout.lanes.map(lane => {
    const title = laneLabel(lane, L);
    return h('section', { 'data-lane-id': lane.id }, h('h3', null, title),
      h('ul', { 'aria-label': title }, laneItems(lane).reverse().map(node => {
        const selected = node.id === selectedNodeId;
        const { status, children } = workstreamSummary(node, byId);
        return h('li', null, h('button', {
          type: 'button', 'data-node-id': node.id, 'data-status': status,
          'data-selected': String(selected), 'aria-pressed': selected, onClick: () => onSelectNode?.(node.id),
        }, [node.label, statusLabel(status, L), ...(node.meta.tags || []),
          children && '+' + children, age(node.ts, formatAge, L)].filter(Boolean).join(' · ')));
      })));
  }));
}
