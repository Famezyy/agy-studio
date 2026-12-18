import { h } from '../../core/dom.mjs';
import { computeProjectMapLayout } from './hub-map-layout.mjs';
import {
  buildReduxChronologicalMap, mergeDaemonMapOverlay, renderProjectKanbanBoard, renderProjectMapAccessibleList, renderProjectMapSvg,
} from './hub-map-render.mjs';

const button = (label, onClick, attrs = {}) => h('button', { type: 'button', onClick, ...attrs }, label);
const rowStyle = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' };
const conversations = map => map.nodes.filter(node => node.kind === 'conversation');
const machineName = (key, L) => key === 'local' ? L('本机', 'Local') : key.replace(/^rc~/, '');
const isLocal = project => project && !project.readOnly && !project.isRemote && !project.isRemoteHost &&
  !project.remoteHostId && !/^rc~/i.test(project.id) && (!project.machineKey || project.machineKey === 'local');

function readInput(room) {
  const parents = new Map(room.base.edges.filter(e => e.kind === 'parentOf').map(e => [e.to, room.byId.get(e.from).meta.cid]));
  return {
    dirPath: room.dirPath,
    conversations: conversations(room.base).filter(n => n.machineKey === 'local').map(n => ({
      cid: n.meta.cid, title: n.label, ts: n.ts, statusKind: n.status,
      parentConversationId: parents.get(n.id),
    })),
  };
}

function synthesisInput(room, L) {
  const { map, project, config } = room;
  const evidence = new Map();
  const worktrees = [];
  let gitHead;
  for (const node of map.nodes) {
    if (node.kind === 'worktree') {
      if (node.meta.isMain) gitHead = node.meta.head;
      if (map.coverage.hasWorktrees) worktrees.push({ id: node.id, head: node.meta.head });
    }
    if (node.kind !== 'conversation') continue;
    const isRemote = node.machineKey !== 'local';
    if (isRemote && config.privacyPolicy?.allowRemote !== true) continue;
    evidence.set(node.id, {
      id: node.meta.cid, title: node.label, updatedAt: node.ts, statusKind: node.status, isRemote,
      artifactTitles: [], artifactDigests: [],
    });
  }
  for (const edge of map.edges) {
    const chat = evidence.get(edge.from), target = room.byId.get(edge.to);
    if (!chat) continue;
    if (edge.kind === 'boundTo') chat.branch = target.meta.branch;
    if (edge.kind === 'artifactRef') {
      chat.artifactTitles.push(target.label);
      chat.artifactDigests.push(target.evidenceId + ':' + target.ts);
    }
  }
  return {
    projectId: room.id, dirPath: room.dirPath, membershipRev: project.membershipRev ?? project.rev,
    classificationRev: project.classificationRev, locale: L('zh-CN', 'en'),
    provider: config.provider, baseUrl: config.baseUrl || undefined, model: config.model, privacyPolicy: config.privacyPolicy,
    evidence: [...evidence.values()], gitHead, worktrees, hasWorktrees: map.coverage.hasWorktrees,
  };
}

function engineSettings(config, L, save) {
  const provider = h('select', { 'aria-label': L('简报引擎', 'Brief engine'), value: config.provider },
    h('option', { value: 'disabled' }, L('关闭', 'Off')),
    h('option', { value: 'openai-compatible' }, L('本地 DeepSeek 1214', 'Local DeepSeek 1214')),
    h('option', { value: 'gemini' }, 'Gemini Flash'));
  const local = config.provider === 'openai-compatible';
  const baseUrl = h('input', { name: 'baseUrl', type: 'url', value: (local && config.baseUrl) || 'http://127.0.0.1:8000/v1' });
  const model = h('input', { name: 'model', value: (local && config.model) || 'deepseek-1214' });
  const fields = h('div', null, h('label', null, 'Base URL ', baseUrl), h('label', null, L('模型 ', 'Model '), model));
  const key = h('input', { type: 'password', autocomplete: 'off' });
  const gemini = h('label', null, L('API 密钥（仅本次会话）', 'API key (session only)'), key);
  function change() {
    fields.hidden = provider.value !== 'openai-compatible';
    gemini.hidden = provider.value !== 'gemini';
  }
  provider.addEventListener('change', change);
  change();
  const error = h('span', { role: 'alert' });
  const submit = button(L('保存', 'Save'), async () => {
    const next = { provider: provider.value };
    if (!fields.hidden) Object.assign(next, { baseUrl: baseUrl.value.trim(), model: model.value.trim() });
    if (!gemini.hidden) next.model = 'gemini-3.8-flash';
    submit.disabled = true;
    try {
      await save(next, gemini.hidden ? '' : key.value.trim());
      key.value = '';
    } catch {
      error.textContent = L('配置保存失败', 'Could not save settings');
    } finally {
      submit.disabled = false;
    }
  });
  return h('div', { className: 'ag-hub-engine-settings', style: rowStyle }, provider, fields, gemini, submit, error);
}

function briefBar(room, L, refresh, save) {
  const { config, result, busy, failed } = room;
  const bar = h('section', { className: 'ag-hub-brief-bar', 'aria-live': 'polite', style: rowStyle });
  const brief = result?.brief;
  const stale = Boolean(result?.stale);
  bar.dataset.stale = String(stale);
  if (config.provider === 'disabled') {
    bar.append(h('span', null, L('AI 简报未开启', 'AI brief is off')));
  } else {
    if (brief) {
      const time = new Date(brief.generatedAt);
      const stamp = time.toTimeString().slice(0, 5);
      const count = brief.basedOnCount;
      bar.append(h('div', { className: 'ag-hub-brief-content', style: { opacity: stale ? 0.55 : 1, flex: '1 1 280px' } },
        h('strong', null, brief.summary),
        brief.currentFocus && h('div', null, brief.currentFocus),
        brief.blocker && h('div', null, L('阻塞 · ', 'Blocker · '), brief.blocker),
        brief.nextAction && h('div', null, L('下一步 · ', 'Next · '), brief.nextAction),
        h('small', null, L('生成于 ' + stamp + ' · 基于 ' + count + ' 条对话',
          'Generated at ' + stamp + ' · Based on ' + count + ' conversations'))));
    }
    if (failed) {
      bar.append(h('span', { role: 'alert' }, config.provider === 'openai-compatible'
        ? L('本地模型不可达，已停留在确定性视图', 'Local model unavailable. Showing deterministic data.')
        : L('简报生成失败，请检查 Gemini 配置', 'Brief failed. Check Gemini settings.')));
    }
    const label = stale && brief ? L('已过期 · 刷新', 'Stale · Refresh') : brief ? L('刷新', 'Refresh') : L('生成简报', 'Generate brief');
    bar.append(button(busy && !room.request.cacheOnly ? L('生成中…', 'Generating…') : label, refresh, { disabled: busy }));
  }
  const configure = button(L('配置引擎', 'Configure engine'), () => {
    if (room.settings) {
      room.settings.remove();
      room.settings = null;
    } else {
      room.settings = engineSettings(config, L, save);
      bar.append(room.settings);
    }
    configure.setAttribute('aria-expanded', String(Boolean(room.settings)));
  }, { 'aria-expanded': Boolean(room.settings) });
  bar.append(configure);
  if (room.settings) bar.append(room.settings);
  return bar;
}

function projectDecisions(room) {
  const { project, decisions, id, byId, local } = room;
  // A scoped Hub result carries the coverage and overflow metadata of the shared strip.
  if (!Array.isArray(decisions)) return decisions;
  const projectIds = new Set([id, local?.id, ...(project.chats || []).map(c => c.projectId)].filter(Boolean));
  return decisions.filter(item => {
    if (item.logicalId) return item.logicalId === id;
    if (item.cid || item.rootCid) return [item.cid, item.rootCid].some(cid => cid && byId.has('conversation:' + cid));
    if (item.projectId) return projectIds.has(item.projectId);
    if (item.worktreePath) return byId.has('worktree:' + item.worktreePath);
    return true;
  });
}

function applyTopics(map, tracks) {
  const topics = new Map();
  for (const track of tracks || []) {
    for (const cid of track.conversationIds) if (!topics.has(cid)) topics.set(cid, track.label);
  }
  return { ...map, nodes: map.nodes.map(node => {
    const topic = topics.get(node.meta.cid);
    return topic ? { ...node, meta: { ...node.meta, topic } } : node;
  }) };
}

function details(room, layout, L, close, select, onOpenChat, onStartNewChat) {
  const { byId, map, selected, local } = room;
  const node = byId.get(selected);
  const { cid } = node.meta;
  const panel = h('aside', {
    className: 'ag-hub-drawer', 'aria-label': L('证据详情', 'Evidence details'),
  }, button('×', close, { 'aria-label': L('关闭', 'Close') }),
  h('h3', null, node.label), h('div', null, node.status, ' · ', machineName(node.machineKey, L)),
  node.ts ? h('time', { datetime: new Date(node.ts).toISOString() }, new Date(node.ts).toLocaleString()) : null,
  h('div', null, h('code', null, node.source + ' · ' + node.evidenceId)));
  const children = new Map();
  const heads = new Set();
  function showTree(tree) {
    heads.add(tree.meta.head);
    panel.append(h('div', null, tree.meta.branch || tree.label, ' · ', tree.meta.path));
  }
  if (node.kind === 'worktree') showTree(node);
  if (node.kind === 'commit') panel.append(h('div', null, node.meta.tags?.join(' · ')));
  for (const edge of map.edges) {
    if (edge.kind === 'parentOf') {
      if (!children.has(edge.from)) children.set(edge.from, []);
      children.get(edge.from).push(byId.get(edge.to));
    }
    if (edge.from !== selected && edge.to !== selected) continue;
    const from = byId.get(edge.from), to = byId.get(edge.to);
    if (edge.kind === 'boundTo' && edge.from === selected) showTree(to);
    if (edge.kind === 'artifactRef') panel.append(h('div', null, to.label, ' · brain/', from.meta.cid, '/', to.meta.filename));
    const other = edge.from === selected ? to : from;
    const relation = h('div', null, h('small', null, edge.kind, ' · ', edge.source, ' · ', edge.evidenceId));
    if (edge.kind !== 'parentOf') relation.append(button(other.label, () => select(other.id)));
    panel.append(relation);
  }
  for (const commit of map.nodes) {
    if (commit.kind === 'commit' && commit.meta.sha && heads.has(commit.meta.sha)) {
      panel.append(button('HEAD · ' + commit.meta.sha.slice(0, 10) + ' · ' + commit.label, () => select(commit.id)));
    }
  }
  const agents = [...(children.get(selected) || [])];
  for (const child of agents) agents.push(...(children.get(child.id) || []));
  const members = layout.lanes.flatMap(lane => [...(lane.overflow?.hiddenNodes || []), ...lane.nodes])
    .find(item => item.id === selected)?.meta.memberIds;
  if (members) {
    const descendants = new Set(agents.map(child => child.id));
    const peers = members.filter(id => id !== selected && !descendants.has(id));
    if (peers.length) panel.append(h('h4', null, L('同一工作树', 'Same worktree')),
      h('ul', null, peers.map(id => h('li', null, button(byId.get(id).label, () => select(id))))));
  }
  if (agents.length) {
    panel.append(h('h4', null, L('子代理', 'Subagents'), ' +', agents.length),
      h('ul', null, agents.map(child => h('li', { 'data-status': child.status },
        button(child.label, () => select(child.id)),
        child.status === 'waiting' ? h('strong', { style: { color: '#db921d' } }, L(' 待处理', ' Waiting')) : ' · ' + child.status,
        child.meta.waitingSteps?.map(step => h('div', null, step.toolName || step.action))))));
  }
  if (cid) {
    panel.append(button(L('打开对话', 'Open chat'), () => onOpenChat?.(cid)));
    if (local && node.machineKey === 'local') panel.append(button(L('基于此续开新对话', 'Continue in new chat'),
      () => onStartNewChat?.(local, cid)));
  }
  return panel;
}

export function createProjectRoomView({
  L = zh => zh, formatAge, callMapRead, callMapSynthesize, renderDecisionStrip,
  onBack, onOpenChat, onStartNewChat, onDecisionAction, onSaveSynthesisPrefs,
}) {
  let current;
  let sessionKey = '';

  function draw(room) {
    const { project, local, map, root } = room;
    const tracks = room.result?.tracks;
    if ((room.laneBy === 'topic' && !tracks?.length) || (room.laneBy === 'worktree' && !map.coverage.hasWorktrees)) {
      room.laneBy = 'machine';
    }
    const displayMap = room.laneBy === 'topic' ? applyTopics(map, tracks) : map;
    const layout = computeProjectMapLayout(displayMap, { zoom: room.zoom, laneBy: room.laneBy });
    const machines = new Map();
    if (local) machines.set('local', L('本机', 'Local'));
    for (const machine of project.machines || []) {
      const key = typeof machine === 'string' ? machine : machine.machineKey || machine.id;
      if (key) machines.set(key, key === 'local' ? L('本机', 'Local') : machine.label || machineName(key, L));
    }
    for (const node of map.nodes) {
      if (!machines.has(node.machineKey)) machines.set(node.machineKey, machineName(node.machineKey, L));
    }
    for (const lane of layout.lanes) {
      lane.label = room.laneBy === 'machine' ? machines.get(lane.id) : room.byId.get(lane.id)?.label;
    }
    function control(key, value, label) {
      return button(label, () => {
        room[key] = value;
        room.expanded = null;
        draw(room);
        root.querySelector('[data-control="' + value + '"]')?.focus({ preventScroll: true });
      }, {
        'data-control': value, 'aria-pressed': room[key] === value, style: {
          margin: 0, padding: '5px 10px', borderRadius: '7px',
          background: room[key] === value ? 'var(--agy-panel, Canvas)' : 'transparent',
          color: room[key] === value ? 'var(--agy-ink)' : 'var(--agy-secondary)',
          boxShadow: room[key] === value ? '0 1px 3px rgb(0 0 0 / 12%)' : 'none',
        },
      });
    }
    function segment(label, ...controls) {
      return h('div', { role: 'group', 'aria-label': label, style: {
        ...rowStyle, gap: '2px', padding: '3px', borderRadius: '9px', background: 'rgb(128 128 128 / 10%)',
      } }, controls);
    }
    const header = h('header', { className: 'ag-hub-room-header' },
      h('div', { style: rowStyle }, button(L('← 项目总览', '← Projects'), () => onBack?.()),
        h('h2', null, project.name || project.label || room.id),
        [...machines].map(([key, name]) => h('span', { className: 'ag-hub-machine' }, '● ', name, key === 'local' ? '' : ' 🔒')),
        local && button(L('+ 新建对话', '+ New chat'), () => onStartNewChat?.(local))),
      h('div', { style: rowStyle },
        segment(L('视图', 'View'), control('renderer', 'kanban', L('看板', 'Board')),
          control('renderer', 'map', L('轨道图', 'Flow')), control('renderer', 'list', L('列表', 'List'))),
        room.renderer !== 'kanban' && segment(L('分组', 'Group by'),
          control('laneBy', 'machine', L('按终端', 'By terminal')),
          map.coverage.hasWorktrees && control('laneBy', 'worktree', L('按分支', 'By branch')),
          !!tracks?.length && control('laneBy', 'topic', L('按主题', 'By topic'))),
        room.renderer === 'map' && segment(L('缩放', 'Zoom'),
          control('zoom', 'week', L('周视图', 'Week')), control('zoom', 'day', L('日视图', 'Day')))));
    const strip = renderDecisionStrip?.({ decisions: projectDecisions(room), L, onAction: onDecisionAction });
    const brief = briefBar(room, L, () => synthesize(room, false), async (prefs, key) => {
      const saved = await onSaveSynthesisPrefs?.(prefs);
      if (saved === false || saved?.ok === false) throw new Error('save_failed');
      if (current !== room) return;
      sessionKey = key;
      room.settings = null;
      configure(room, prefs);
      draw(room);
      room.notify?.();
    });
    function select(id) {
      room.selected = id;
      draw(room);
      root.querySelector('.ag-hub-drawer button')?.focus({ preventScroll: true });
    }
    const options = { map: displayMap, layout, selectedNodeId: room.selected, L, formatAge, onSelectNode: select };
    const canvas = h('div', { className: 'ag-hub-canvas ag-hub-map-wrap', 'data-view': room.renderer, 'data-mode': layout.mode });
    if (room.renderer === 'kanban') canvas.append(renderProjectKanbanBoard(options));
    else if (!map.nodes.length) canvas.append(h('p', null, L('暂无对话', 'No conversations yet')));
    else if (room.renderer === 'list') canvas.append(renderProjectMapAccessibleList(options));
    else {
      canvas.append(h('div', { className: 'ag-hub-mode' },
        layout.mode === 'git-graph' ? L('Git 分支图', 'Git graph') : L('时间泳道', 'Chronological swimlanes')));
      canvas.append(renderProjectMapSvg({ ...options, onExpandFold(id) {
        room.expanded = room.expanded === id ? null : id;
        draw(room);
      } }));
      const lane = layout.lanes.find(item => item.id === room.expanded && item.overflow);
      if (lane) canvas.append(renderProjectMapAccessibleList({
        ...options, layout: { ...layout, lanes: [{ ...lane, nodes: [] }] },
      }));
    }
    const body = h('div', { className: 'ag-hub-room-body' }, canvas);
    if (room.byId.has(room.selected)) body.append(details(room, layout, L, () => {
      const selected = room.selected;
      room.selected = null;
      draw(room);
      const origin = [...root.querySelectorAll('[data-node-id]')].find(el => el.dataset.nodeId === selected);
      (origin || root.querySelector('[data-control][aria-pressed="true"]'))?.focus({ preventScroll: true });
    }, select, onOpenChat, onStartNewChat));
    const previous = root.querySelector('.ag-hub-canvas');
    const sameView = previous?.dataset.view === room.renderer;
    const left = sameView ? previous.scrollLeft : 0;
    const top = sameView ? previous.scrollTop : 0;
    const opening = !root.querySelector('.ag-hub-drawer') && body.querySelector('.ag-hub-drawer');
    root.replaceChildren(header, ...(strip ? [strip] : []), brief, body);
    if (opening && document.documentElement.dataset.agyMotion !== 'off' &&
        !document.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      opening.animate?.([{ transform: 'translateX(16px)', opacity: 0 }, { transform: 'translateX(0)', opacity: 1 }],
        { duration: 160, easing: 'ease-out' });
    }
    canvas.scrollLeft = left;
    canvas.scrollTop = top;
    if (room.selected && (opening || !sameView)) {
      canvas.querySelector('[data-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  }

  function update(room) {
    room.map = mergeDaemonMapOverlay(room.base, room.overlay);
    room.byId = new Map(room.map.nodes.map(node => [node.id, node]));
    configure(room, room.config);
    draw(room);
  }

  async function hydrate(room) {
    let overlay;
    try { overlay = await callMapRead(readInput(room)); } catch { return; }
    if (room !== current || !overlay?.ok) return;
    room.overlay = overlay;
    update(room);
    room.notify?.();
  }

  function configure(room, config) {
    room.config = config;
    const input = config.provider === 'disabled' ? null : synthesisInput(room, L);
    const signature = JSON.stringify(input);
    if (room.signature === signature) return;
    room.signature = signature;
    room.request = null;
    room.input = input;
    room.result = null;
    room.failed = room.busy = false;
    if (input) synthesize(room, true);
  }

  async function synthesize(room, cacheOnly) {
    const request = { ...room.input, cacheOnly, force: !cacheOnly };
    if (cacheOnly) {
      request.evidence = request.evidence.map(({ title, branch, artifactTitles, ...meta }) => meta);
    } else {
      request.apiKey = room.config.apiKey || (room.config.provider === 'gemini' && !room.config.baseUrl ? sessionKey : undefined);
    }
    room.request = request;
    room.busy = true;
    if (!cacheOnly) draw(room);
    let result;
    try { result = await callMapSynthesize(request); } catch { result = null; }
    if (room !== current || room.request !== request) return;
    room.busy = false;
    room.failed = !result?.ok;
    room.result = room.failed ? null : result.cached ? { ...result.cached, stale: true } : result;
    draw(room);
    room.notify?.();
  }

  function render({ logicalProject: project, decisions = [], synthesisConfig, onRequestRerender }) {
    const id = project.logicalId || project.id || project.instanceKey || project.name;
    const local = isLocal(project.primaryLocalProject) ? project.primaryLocalProject : null;
    const dirPath = local?.dirPath || (isLocal(project) ? project.dirPath : null);
    const entry = JSON.stringify([id, project.rev, dirPath]);
    const fresh = current?.entry !== entry;
    if (fresh) {
      const previous = current?.id === id ? current : null;
      current = {
        id, entry, dirPath, root: previous?.root || h('section', { className: 'ag-hub-room' }),
        zoom: previous?.zoom || 'week', laneBy: previous?.laneBy || 'machine',
        renderer: previous?.renderer || 'kanban', selected: previous?.selected,
      };
    }
    const config = synthesisConfig?.provider ? synthesisConfig : { provider: 'disabled' };
    Object.assign(current, { local, project, decisions, notify: onRequestRerender, base: buildReduxChronologicalMap(project), config });
    update(current);
    if (fresh && dirPath && callMapRead) hydrate(current);
    return current.root;
  }

  function leave() {
    current = null;
  }

  function dispose() {
    leave();
    sessionKey = '';
  }

  return { render, leave, dispose };
}
