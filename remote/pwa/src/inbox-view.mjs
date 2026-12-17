/**
 * AGY Studio Remote PWA — Decision Inbox & Shared Inbox Shell
 * Pure-DOM, strict CSSOM, read-only landing invariant (I11).
 */
import { isReadOnlyRemoteEntry, parseRemoteConversationRef } from '../../shared/protocol.mjs';
import { agyInboxFilter } from './inbox-filters.mjs';
import { appendHistory } from './inbox-history.mjs';
import { btn, btnSm, clearNode, div, el, formatRelativeTime, pill, span } from './ui-helpers.mjs';

const BLOCKING_KINDS = new Set(['lock', 'approval', 'question']);
const DISMISSED_KEY = 'maga.remote.inboxDismissed.v1';

export const isInboxItemDismissible = (item) => Boolean(item && !isReadOnlyRemoteEntry(item) && typeof item.id === 'string' && item.id.trim() && !BLOCKING_KINDS.has(item.kind));

export function computeRemoteInboxItemFingerprint(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.kind === 'landable') {
    const rs = item.receiptSummary && typeof item.receiptSummary === 'object' ? item.receiptSummary : {};
    return `${rs.headShortSha || ''}|${Number(rs.ahead || 0)}|${Number(rs.dirtyCount || 0)}|${Number(item.updatedAt || 0)}`;
  }
  if (item.kind === 'swarm_alert' && item.meta?.alertType === 'collision') {
    const files = Array.isArray(item.meta?.collisionFiles) ? item.meta.collisionFiles.slice().sort().join(',') : '';
    return `${files}|${String(item.meta?.collisionMode || '')}`;
  }
  return `${Number(item.updatedAt || 0)}|${String(item.summary || '').slice(0, 120)}`;
}

export function loadRemoteInboxDismissals() {
  try {
    const entries = JSON.parse(globalThis?.localStorage?.getItem(DISMISSED_KEY) || 'null')?.entries;
    if (!entries || typeof entries !== 'object') return {};
    const out = {};
    for (const [id, rec] of Object.entries(entries)) {
      if (id && rec && typeof rec === 'object') out[id] = { fp: typeof rec.fp === 'string' ? rec.fp : '', at: Number(rec.at || 0) };
    }
    return out;
  } catch { return {}; }
}

function saveRemoteInboxDismissals(entries) {
  try {
    const pruned = {};
    for (const [id, rec] of Object.entries(entries || {}).filter(([k, r]) => k && r && typeof r === 'object').sort((a, b) => Number(b[1].at || 0) - Number(a[1].at || 0)).slice(0, 200)) {
      pruned[id] = { fp: String(rec.fp || ''), at: Number(rec.at || 0) };
    }
    globalThis?.localStorage?.setItem(DISMISSED_KEY, JSON.stringify({ v: 1, entries: pruned }));
    return true;
  } catch { return false; }
}

export function dismissRemoteInboxItem(item) {
  if (!isInboxItemDismissible(item)) return false;
  const entries = loadRemoteInboxDismissals();
  entries[item.id] = { fp: computeRemoteInboxItemFingerprint(item), at: Date.now() };
  saveRemoteInboxDismissals(entries);
  return true;
}

export function restoreRemoteInboxDismissals(itemId = '') {
  try {
    const targetId = typeof itemId === 'string' ? itemId.trim() : '';
    if (targetId) {
      const entries = loadRemoteInboxDismissals();
      if (!(targetId in entries)) return false;
      delete entries[targetId];
      if (!Object.keys(entries).length) globalThis?.localStorage?.removeItem(DISMISSED_KEY);
      else saveRemoteInboxDismissals(entries);
      return true;
    }
    globalThis?.localStorage?.removeItem(DISMISSED_KEY);
    return true;
  } catch { return false; }
}

export function applyRemoteInboxDismissals(items, dismissedMap = null) {
  const map = dismissedMap && typeof dismissedMap === 'object' ? dismissedMap : loadRemoteInboxDismissals();
  const visibleItems = [], dismissedItems = [];
  for (const item of Array.isArray(items) ? items : []) {
    const rec = isInboxItemDismissible(item) ? map[item.id] : null;
    if (rec && (!rec.fp || rec.fp === computeRemoteInboxItemFingerprint(item))) dismissedItems.push(item);
    else visibleItems.push(item);
  }
  return { visibleItems, dismissedItems, dismissedCount: dismissedItems.length };
}

const KIND_META = {
  lock: ['danger', '🔒 锁确认'], approval: ['warn', '⏳ 待审批'], question: ['info', '❓ 待回复'],
  swarm_alert: ['alert', '⚡ 协作告警'], review: ['review', '✦ 待审查'], landable: ['ok', '⎇ 可合入'],
};
const VERIFY_META = {
  passed: ['ok', '✓ 测试通过'], failed: ['danger', '✕ 测试失败'],
  unverified_after_edit: ['warn', '⚠ 改后未测'], no_tests: ['neutral', '○ 无测试记录'],
};

const remoteRows = data => data?.ok && Array.isArray(data.remoteItems) ? data.remoteItems.filter(Boolean) : [];
const remoteWaiting = item => item.kind === 'approval' || item.kind === 'question' || item.waiting;

export function computeRemoteInboxBadgeCount(inboxData, fallbackPendingCount = 0, dismissedMap = null) {
  const waiting = remoteRows(inboxData).filter(remoteWaiting).length;
  const badge = local => Math.min(99, Math.max(0, Math.floor(local)) + waiting);
  if (inboxData?.ok && Array.isArray(inboxData.items)) return badge(applyRemoteInboxDismissals(inboxData.items, dismissedMap).visibleItems.length);
  const srv = Number(inboxData?.counts?.total);
  if (Number.isFinite(srv) && inboxData?.ok) return badge(srv);
  const fb = Number(fallbackPendingCount || 0);
  return badge(Number.isFinite(fb) ? fb : 0);
}

export function renderInboxShell(containerEl, {
  title, ariaLabel, badgeText, badgeTone = 'info', headerRight = [], filters = [], counts = {},
  activeFilter = 'all', onSelectFilter = null, listEl, filterAttr = '',
}) {
  clearNode(containerEl);
  const filterBar = el('div', { className: 'rc-inbox-filters', role: 'tablist' }, ...filters.map((f) => {
    const active = activeFilter === f.id;
    return btn('rc-chip is-compact', `${f.label} (${counts[f.id] || 0})`, () => onSelectFilter?.(f.id), {
      role: 'tab', 'aria-pressed': active ? 'true' : 'false', 'aria-selected': active ? 'true' : 'false',
      ...(filterAttr ? { [filterAttr]: f.id } : {}),
    });
  }));
  const panel = el(
    'section',
    { className: 'rc-inbox-inline', role: 'region', 'aria-label': ariaLabel },
    div('rc-inbox-head', div('rc-inbox-head-l', el('strong', { className: 'rc-inbox-title', text: title }), pill(badgeText, badgeTone)), div('rc-inbox-head-r', ...headerRight)),
    filterBar,
    listEl
  );
  containerEl.appendChild(panel);
}

function renderRemoteInboxCard(item) {
  const [tone, label] = KIND_META[item.kind] || ['info', '▶ 运行中'];
  const host = parseRemoteConversationRef(item.cid || item.remoteRef)?.hostId || item.hostId || item.meta?.hostId;
  const parent = item.meta?.parentTitle || item.parentCid;
  return el('article', {
    className: 'rc-inbox-card rc-inbox-remote', 'data-inbox-kind': item.kind, 'data-inbox-id': item.id,
  },
  div('rc-inbox-card-top',
    span('rc-inbox-kind-pill', label, { 'data-tone': tone }),
    span('rc-inbox-tag', '只读'),
    host ? span('rc-inbox-tag', `🖥️ ${host}`, { 'data-tone': 'info' }) : null,
    item.offlineCache ? span('rc-inbox-tag', '离线缓存', { 'data-tone': 'warn' }) : null,
    item.meta?.isSubagent || parent ? span('rc-inbox-tag', `子代理 ${item.meta?.subagentLabel || ''}`, { 'data-tone': 'review' }) : null,
    item.updatedAt ? span('rc-inbox-time', formatRelativeTime(item.updatedAt)) : null),
  div('rc-inbox-card-title', item.title || item.cid),
  parent ? div('rc-inbox-card-parent', `父会话：${parent}`) : null,
  item.project || item.remoteProjectPath ? div('rc-inbox-mono-dim', [item.project, item.remoteProjectPath].filter(Boolean).join(' · ')) : null,
  item.summary ? div('rc-inbox-card-summary', String(item.summary)) : null,
  div('rc-inbox-readonly-hint', '跨机只读摘要 · 请在桌面端 Remote Control 处理'));
}

function renderInboxCard(item, { onJumpToConversation, onOpenReceipt, onDismissItem, onRestoreDismissed, isDismissed = false }) {
  if (isReadOnlyRemoteEntry(item) || item.capabilities?.canJump === false || item.capabilities?.canApprove === false) {
    return renderRemoteInboxCard(item);
  }
  const [tone, label] = KIND_META[item.kind] || KIND_META.approval;
  const cid = String(item.cid || item.cascadeId || '').trim(), mode = item.kind === 'swarm_alert' && item.meta?.alertType === 'collision' ? item.meta.collisionMode : '';
  const rs = item.receiptSummary, [vTone, vLabel] = (rs && VERIFY_META[rs.verificationState]) || VERIFY_META.no_tests;
  const actions = [
    cid ? btnSm('is-primary', BLOCKING_KINDS.has(item.kind) ? '跳转审批 / 回复' : '打开会话', () => onJumpToConversation?.(cid, item.parentCid || ''), { 'data-rc-inbox-action': 'jump' }) : null,
    cid && item.capabilities?.canReceipt !== false && ['landable', 'review', 'swarm_alert'].includes(item.kind) ? btnSm('', '查看回执', () => onOpenReceipt?.(cid, item.meta?.projectId || ''), { 'data-rc-inbox-action': 'receipt' }) : null,
    isDismissed && onRestoreDismissed ? btnSm('rc-inbox-restore-btn', '恢复显示', () => onRestoreDismissed(item), { 'data-rc-inbox-action': 'restore', title: '恢复显示到收件箱' })
      : !isDismissed && isInboxItemDismissible(item) && onDismissItem ? btnSm('rc-inbox-dismiss-btn', '移除', () => onDismissItem(item), { 'data-rc-inbox-action': 'dismiss', title: '从收件箱移除（仅隐藏展示，不删除本机分支或文件；有新变化会自动重现）' }) : null,
    item.kind === 'landable' ? span('rc-inbox-readonly-hint', '仅 Antigravity 桌面客户端 (Ctrl+J / ⌘J) 可执行合入') : null,
  ].filter(Boolean);
  return el('article', { className: 'rc-inbox-card', 'data-inbox-kind': item.kind, 'data-inbox-id': item.id, 'data-inbox-dismissed': isDismissed ? 'true' : null },
    div('rc-inbox-card-top',
      span('rc-inbox-kind-pill', label, { 'data-tone': tone }),
      item.meta?.isSubagent ? span('rc-inbox-tag', '子代理冒泡', { 'data-tone': 'review' }) : null,
      mode ? span('rc-inbox-tag', mode === 'merge_conflict' ? '合并冲突' : mode === 'mixed' ? '并发编辑+冲突' : '并发编辑', { 'data-tone': mode === 'merge_conflict' || mode === 'mixed' ? 'danger' : 'warn' }) : null,
      item.project ? span('rc-inbox-tag', item.project) : null,
      item.branch ? span('rc-inbox-tag is-mono', `⎇ ${item.branch}`, { 'data-tone': 'info' }) : null,
      item.updatedAt ? span('rc-inbox-time', formatRelativeTime(new Date(item.updatedAt).toISOString())) : null),
    div('rc-inbox-card-title', item.title || cid || '未命名条目'),
    item.meta?.parentTitle ? div('rc-inbox-card-parent', `父会话：${item.meta.parentTitle}`) : null,
    item.summary ? div('rc-inbox-card-summary', item.summary) : null,
    item.kind === 'swarm_alert' && item.meta?.collisionFiles?.length ? div('rc-inbox-files', ...item.meta.collisionFiles.slice(0, 5).map((f) => span('rc-inbox-file-chip is-mono', f))) : null,
    rs ? div('rc-inbox-receipt-row', span('rc-inbox-tag', vLabel, { 'data-tone': vTone }), span('rc-inbox-mono-dim', `${rs.headShortSha || ''} · ${rs.ahead || 0} 领先`), span('rc-inbox-stat-add', `+${rs.added || 0}`), span('rc-inbox-stat-del', `-${rs.deleted || 0}`)) : null,
    actions.length ? div('rc-inbox-card-actions', ...actions) : null);
}

export function renderDecisionInboxView({ containerEl, inboxData = null, history = null, fallbackPending = [], loading = false, error = '', activeFilter = 'all', dismissedMap = null, onSelectFilter = null, onRefresh = null, onJumpToConversation = null, onOpenReceipt = null, onDismissItem = null, onRestoreDismissed = null } = {}) {
  if (!containerEl) return;
  const rawItems = inboxData?.ok && Array.isArray(inboxData.items)
    ? inboxData.items
    : (Array.isArray(fallbackPending) ? fallbackPending : []).map((p, idx) => ({
        schema: 1, id: `approval:${p.cascadeId || 'chat'}:${p.waitingStepHash || idx}`,
        kind: p.interactionCase === 'askQuestion' ? 'question' : 'approval', priority: p.interactionCase === 'askQuestion' ? 85 : 90,
        cid: String(p.cascadeId || ''), parentCid: p.parentId ? String(p.parentId) : '',
        title: String(p.title || p.cascadeId || '会话'), project: '', repoRoot: '', worktreePath: '', branch: '',
        summary: String(p.commandLine || p.action || p.interactionCase || '等待确认'), receiptSummary: null, updatedAt: 0,
        actions: [{ id: 'jump', label: '跳转审批' }],
        meta: { isSubagent: Boolean(p.parentTitle), ...(p.parentTitle ? { parentTitle: String(p.parentTitle) } : {}), ...(p.toolName ? { toolName: String(p.toolName) } : {}) },
      }));
  const { visibleItems: items, dismissedItems, dismissedCount } = applyRemoteInboxDismissals(rawItems, dismissedMap);
  const past = history?.ready ? history.total : 0, isDismissedTab = activeFilter === 'dismissed';
  const remote = remoteRows(inboxData), pending = remote.filter(remoteWaiting);
  const groups = {
    all: [...items, ...remote], pending: [...items, ...pending], remote, handled: [], dismissed: dismissedItems,
    blocking: items.filter(i => BLOCKING_KINDS.has(i.kind)),
    alerts: items.filter(i => i.kind === 'swarm_alert' || i.kind === 'review'),
    landable: items.filter(i => i.kind === 'landable'),
  };
  const filtered = Object.hasOwn(groups, activeFilter) ? groups[activeFilter] : groups.all;
  const gitAge = inboxData?.ok && Number(inboxData.gitScannedAt) > 0 ? `Git ${formatRelativeTime(inboxData.gitScannedAt)}` : '';
  const headerRight = [
    gitAge ? el('span', { className: 'rc-pill', 'data-tone': 'neutral', title: '最近一次只读 Git 扫描时间', text: gitAge }) : null,
    btnSm('', loading ? '刷新中…' : '↻ 刷新', () => { history?.refresh(); onRefresh?.(); }, { disabled: loading ? 'true' : null }),
  ].filter(Boolean);
  const listWrap = div('rc-inbox-list');
  if (error) listWrap.appendChild(div('rc-inbox-status is-err', `加载失败：${error}`));
  else if (loading && !filtered.length) listWrap.appendChild(div('rc-inbox-status', '正在加载跨对话决策收件箱…'));
  else if (!filtered.length && !(history && (activeFilter === 'handled' || (activeFilter === 'all' && (past || history.loading))))) {
    listWrap.appendChild(div('rc-empty rc-inbox-empty', div('rc-inbox-empty-text', isDismissedTab ? '暂无已隐藏条目。' : activeFilter === 'all' ? '当前没有待处理决策或可合入回执。' : '当前分类下暂无条目。')));
  } else {
    for (const item of filtered) {
      listWrap.appendChild(remote.includes(item) ? renderRemoteInboxCard(item) : renderInboxCard(item, {
        onJumpToConversation, onOpenReceipt, onDismissItem, onRestoreDismissed, isDismissed: isDismissedTab,
      }));
    }
    if (isDismissedTab && dismissedCount > 1 && typeof onRestoreDismissed === 'function') {
      listWrap.appendChild(div('rc-inbox-dismissed-bar', span('rc-inbox-dismissed-text', `共隐藏 ${dismissedCount} 条`), btn('rc-inbox-restore-btn', '全部恢复', () => onRestoreDismissed(), { 'data-rc-inbox-action': 'restore-all' })));
    }
  }
  appendHistory(listWrap, history, activeFilter, onJumpToConversation);
  renderInboxShell(containerEl, {
    title: '决策收件箱', ariaLabel: '决策与合入收件箱', badgeText: `${groups.all.length} 项`, badgeTone: groups.blocking.length || pending.length ? 'warn' : 'info',
    headerRight, filters: agyInboxFilter.options, activeFilter, onSelectFilter, listEl: listWrap, filterAttr: 'data-rc-inbox-filter',
    counts: {
      all: groups.all.length + past, pending: groups.pending.length, remote: remote.length, handled: past,
      blocking: groups.blocking.length, alerts: groups.alerts.length, dismissed: dismissedCount, landable: groups.landable.length,
    },
  });
}
