/**
 * AGY Studio Remote PWA — Sidebar Filter Chips, Approvals Queue & Conversation List
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import {
  btn, clearNode, collectPendingApprovals, createSvgIcon, div, el,
  filterActiveRunningSubagents, filterConversations, formatRelativeTime,
  getEffectiveWaitingCount, hasBackgroundTasks, isConversationUnread, isRunningStatus,
  mergeEffectiveProjects, normalizeRunStatus, pill, setHidden, span, stopEv, uniqKeys,
} from './ui-helpers.mjs';
import { computeRemoteInboxBadgeCount } from './inbox-view.mjs';
import { pinnedProjectsFirst } from './project-pins.mjs';

export const CODEX_INITIAL_GROUP_LIMIT = 5;
export const CODEX_SHOW_MORE_STEP = 10;
export const getEffectiveSidebarProjects = mergeEffectiveProjects;

const PROJECT_SORT_LABELS = { recent: '最近活跃', fixed: '固定顺序', name: '按名称', usage: '按用量' };
const VALID_PROJECT_SORT_MODES = new Set(Object.keys(PROJECT_SORT_LABELS));

export function resolveEffectiveProjectSortMode(state) {
  for (const raw of [state?.tapProjectSortMode, state?.studioOverview?.studioPrefs?.sidebarProjectSortMode]) {
    const m = String(raw || '').trim();
    if (VALID_PROJECT_SORT_MODES.has(m)) return m;
  }
  return 'fixed';
}

function getLatestGroupTimestampMs(grp) {
  let maxMs = 0;
  for (const item of Array.isArray(grp?.items) ? grp.items : []) {
    const raw = item?.lastModifiedTime;
    const ms = !raw ? 0 : typeof raw === 'number' ? raw : Date.parse(String(raw));
    if (Number.isFinite(ms) && ms > maxMs) maxMs = ms;
  }
  return maxMs;
}

export function sortSidebarProjectGroups(groups, state) {
  const standalone = [], named = [];
  (Array.isArray(groups) ? groups : []).forEach((g, idx) => (g.key === 'standalone' ? standalone : named).push({ ...g, _origIdx: idx }));
  const sortMode = resolveEffectiveProjectSortMode(state);
  const tapProjects = Array.isArray(state?.tapProjects) ? state.tapProjects : [];
  const tapSynced = Boolean(state?.tapProjectSortMode) && state.tapProjectSortMode === sortMode && tapProjects.length > 0;
  if (!tapSynced) {
    const tapById = new Map(tapProjects.filter((p) => p?.id).map((p) => [p.id, p]));
    const getOrder = (g) => {
      const raw = g?.project?.sidebarOrder ?? tapById.get(g?.projectId || g?.key)?.sidebarOrder;
      const n = Number(raw);
      return raw !== undefined && raw !== null && raw !== '' && Number.isFinite(n) ? n : null;
    };
    const isCodexMode = state?.hostMode === 'codex' || state?.activeEngine === 'codex';
    if (named.some((g) => getOrder(g) !== null) && (isCodexMode || sortMode === 'fixed')) {
      named.sort((a, b) => ((getOrder(a) ?? 1e9) - (getOrder(b) ?? 1e9)) || (a._origIdx - b._origIdx));
    } else if (sortMode === 'name') {
      named.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN') || (a._origIdx - b._origIdx));
    } else if (sortMode === 'recent') {
      named.sort((a, b) => (getLatestGroupTimestampMs(b) - getLatestGroupTimestampMs(a)) || (a._origIdx - b._origIdx));
    } else {
      named.sort((a, b) => a._origIdx - b._origIdx);
    }
  }
  return named.concat(standalone);
}

const fallbackDesktopTrackers = new WeakMap(), trackerPendingLinks = new WeakMap();

export function markPendingDesktopSync(pendingMap, keys, targetVal, ttlMs = 2500) {
  if (!(pendingMap instanceof Map) || typeof targetVal !== 'boolean') return;
  const list = Array.isArray(keys) ? keys : keys && typeof keys !== 'string' && typeof keys[Symbol.iterator] === 'function' ? [...keys] : [keys];
  const until = Date.now() + Math.max(0, Number(ttlMs) || 0);
  for (const k of uniqKeys(list)) pendingMap.set(k, { value: targetVal, until });
}

export function createProjectSidebarSyncer({
  sendFn, onSettledProjects = null, onError = null,
  pendingCollapsed = null, pendingExpanded = null, pendingLimit = null, retryDelayMs = 450, maxRetries = 2,
} = {}) {
  const slots = new Map();
  let disposed = false;
  const getPendingMap = (field, isStep = false) =>
    field === 'collapsed' ? pendingCollapsed : field === 'visibleLimit' ? pendingLimit
      : field === 'expandedMore' ? (isStep && pendingLimit instanceof Map && !(pendingExpanded instanceof Map) ? pendingLimit : pendingExpanded) : null;

  const resolveSlot = (key, keys = []) => {
    const allKeys = uniqKeys(key, Array.isArray(keys) ? keys : []);
    if (!allKeys.length) return null;
    const matched = [];
    for (const k of allKeys) { const s = slots.get(k); if (s && !matched.includes(s)) matched.push(s); }
    const slot = matched[0] || { seq: 0, inFlight: false, queue: [], retryTimer: null, keys: new Set() };
    for (let i = 1; i < matched.length; i += 1) {
      const other = matched[i];
      if (other.retryTimer) { clearTimeout(other.retryTimer); other.retryTimer = null; }
      for (const ok of other.keys) slot.keys.add(ok);
      slot.seq = Math.max(slot.seq, other.seq);
      if (other.queue.length) slot.queue.push(...other.queue);
    }
    for (const k of allKeys) slot.keys.add(k);
    for (const k of slot.keys) slots.set(k, slot);
    return slot;
  };

  const setPendingForJob = (job, { inFlight, ttlMs }) => {
    const map = getPendingMap(job.field, job.isStep);
    if (!(map instanceof Map)) return;
    const until = Date.now() + ttlMs;
    for (const k of job.keys) {
      const cur = map.get(k);
      if (cur && cur.seq === job.seq) map.set(k, { ...cur, value: job.targetVal, seq: job.seq, inFlight, until, ...(job.collapse ? { collapse: true } : {}) });
    }
  };

  async function flush(slot) {
    if (disposed || slot.inFlight) return;
    slot.inFlight = true;
    try {
      while (!disposed && slot.queue.length) {
        const job = slot.queue.shift();
        try {
          const res = await sendFn(job.payload, job);
          if (disposed) break;
          if (slot.queue.length || slot.seq !== job.seq) continue;
          setPendingForJob(job, { inFlight: false, ttlMs: 1200 });
          onSettledProjects?.(res, job);
        } catch (err) {
          if (disposed) break;
          if (slot.queue.length || slot.seq !== job.seq) continue;
          if (job.retries < maxRetries) {
            setPendingForJob(job, { inFlight: true, ttlMs: 5000 });
            const retryJob = { ...job, retries: job.retries + 1 };
            slot.retryTimer = setTimeout(() => {
              slot.retryTimer = null;
              if (!disposed && slot.seq === job.seq) { slot.queue.unshift(retryJob); flush(slot); }
            }, retryDelayMs);
            break;
          }
          setPendingForJob(job, { inFlight: false, ttlMs: 200 });
          onError?.(err, job);
        }
      }
    } finally {
      slot.inFlight = false;
      if (!disposed && slot.queue.length && !slot.retryTimer) flush(slot);
    }
  }

  return {
    enqueue({ key, keys = [], field = 'collapsed', targetVal, payload, isStep = false, collapse = false } = {}) {
      if (disposed || typeof sendFn !== 'function') return false;
      const slot = resolveSlot(key, keys);
      if (!slot) return false;
      if (slot.retryTimer) { clearTimeout(slot.retryTimer); slot.retryTimer = null; }
      const seq = ++slot.seq, jobKeys = [...slot.keys], map = getPendingMap(field, isStep);
      if (map instanceof Map) {
        const until = Date.now() + 5000;
        for (const k of jobKeys) map.set(k, { value: targetVal, seq, inFlight: true, until, ...(collapse ? { collapse: true } : {}) });
      }
      if (!isStep) {
        slot.queue = slot.queue.filter((j) => j.field !== field && !(field === 'collapsed' && targetVal === true && (j.field === 'expandedMore' || j.field === 'visibleLimit')));
      }
      slot.queue.push({ seq, keys: jobKeys, field, targetVal, payload, isStep: Boolean(isStep), collapse: Boolean(collapse), retries: 0 });
      if (!slot.inFlight) flush(slot);
      return true;
    },
    dispose() {
      disposed = true;
      for (const slot of new Set(slots.values())) {
        if (slot.retryTimer) { clearTimeout(slot.retryTimer); slot.retryTimer = null; }
        slot.queue = [];
      }
      slots.clear();
    },
  };
}

export function reconcileCodexVisibleLimits({ projects, visibleLimitMap, pendingLimitMap = null, collapsedSet = null } = {}) {
  if (!(visibleLimitMap instanceof Map)) return false;
  const nowMs = Date.now();
  let changed = false;
  for (const proj of Array.isArray(projects) ? projects : []) {
    if (!proj || typeof proj !== 'object') continue;
    const keys = uniqKeys(proj.id, proj.key, proj.name);
    if (!keys.length) continue;
    if (proj.collapsed === true) {
      if (collapsedSet instanceof Set && !keys.some((k) => collapsedSet.has(k))) continue;
      for (const k of keys) { if (visibleLimitMap.delete(k)) changed = true; if (pendingLimitMap instanceof Map) pendingLimitMap.delete(k); }
      continue;
    }
    if (proj.collapsed !== false || (collapsedSet instanceof Set && keys.some((k) => collapsedSet.has(k)))) continue;
    let activePending = null;
    if (pendingLimitMap instanceof Map) {
      for (const k of keys) {
        const pend = pendingLimitMap.get(k);
        if (!pend) continue;
        if (nowMs < pend.until) {
          if (!activePending || (pend.seq || 0) > (activePending.seq || 0) || ((pend.seq || 0) === (activePending.seq || 0) && pend.value > activePending.value)) activePending = pend;
        } else pendingLimitMap.delete(k);
      }
    }
    if (activePending?.inFlight === true) continue;
    if (typeof proj.visibleLimit === 'number' && proj.visibleLimit > 0 && proj.hasShowMore !== false) {
      const nextLimit = Math.floor(proj.visibleLimit);
      if (activePending && (activePending.collapse === true ? nextLimit > activePending.value : nextLimit < activePending.value)) continue;
      const confirmed = Boolean(activePending && (activePending.collapse === true ? nextLimit <= activePending.value : nextLimit >= activePending.value));
      for (const k of keys) {
        if (visibleLimitMap.get(k) !== nextLimit) { visibleLimitMap.set(k, nextLimit); changed = true; }
        if (pendingLimitMap instanceof Map && confirmed) pendingLimitMap.delete(k);
      }
    } else if (proj.hasShowMore === false) {
      if (activePending && (activePending.collapse === true || (activePending.value <= CODEX_INITIAL_GROUP_LIMIT && proj.expandedMore !== true))) continue;
      for (const k of keys) {
        if (visibleLimitMap.get(k) !== Infinity) { visibleLimitMap.set(k, Infinity); changed = true; }
        if (pendingLimitMap instanceof Map) pendingLimitMap.delete(k);
      }
    }
  }
  return changed;
}

export function reconcileDesktopSidebarState({
  projects, collapsedSet, expandedSet, lastDesktopCollapsed, lastDesktopExpanded,
  pendingCollapsed = null, pendingExpanded = null, visibleLimitMap = null, pendingLimitMap = null,
} = {}) {
  let collapsedChanged = false, expandedChanged = false;
  const nowMs = Date.now(), list = Array.isArray(projects) ? projects : [];
  const effPendingC = pendingCollapsed instanceof Map ? pendingCollapsed : lastDesktopCollapsed instanceof Map ? trackerPendingLinks.get(lastDesktopCollapsed) : null;
  const effPendingE = pendingExpanded instanceof Map ? pendingExpanded : lastDesktopExpanded instanceof Map ? trackerPendingLinks.get(lastDesktopExpanded) : null;
  if (lastDesktopCollapsed instanceof Map && effPendingC instanceof Map) trackerPendingLinks.set(lastDesktopCollapsed, effPendingC);
  if (lastDesktopExpanded instanceof Map && effPendingE instanceof Map) trackerPendingLinks.set(lastDesktopExpanded, effPendingE);

  const syncField = (keys, val, targetSet, tracker, pendingMap) => {
    if (typeof val !== 'boolean' || !targetSet || !tracker) return false;
    let changed = false;
    for (const k of keys) {
      const pend = pendingMap instanceof Map ? pendingMap.get(k) : null;
      if (pend) {
        if (nowMs < pend.until) { if (pend.inFlight === true || val !== pend.value) continue; }
        pendingMap.delete(k);
      }
      if (tracker.has(k) && tracker.get(k) === val) continue;
      if (val ? (!targetSet.has(k) && (targetSet.add(k), true)) : targetSet.delete(k)) changed = true;
      tracker.set(k, val);
    }
    return changed;
  };
  for (const proj of list) {
    if (!proj || typeof proj !== 'object') continue;
    const keys = uniqKeys(proj.id, proj.name, proj.key);
    if (!keys.length) continue;
    if (syncField(keys, proj.collapsed, collapsedSet, lastDesktopCollapsed, effPendingC)) collapsedChanged = true;
    if (syncField(keys, proj.expandedMore, expandedSet, lastDesktopExpanded, effPendingE)) expandedChanged = true;
  }
  const limitChanged = visibleLimitMap instanceof Map ? reconcileCodexVisibleLimits({ projects: list, visibleLimitMap, pendingLimitMap, collapsedSet }) : false;
  return { collapsedChanged, expandedChanged, ...(visibleLimitMap instanceof Map ? { limitChanged } : {}) };
}

function isUrgentSidebarItem(item, activeId, state) {
  if (!item) return false;
  if ((activeId && item.id === activeId) || isRunningStatus(item.status) || item.turnActive || item.isRunning) return true;
  if (getEffectiveWaitingCount(state, item) > 0 || item.waitingForUser || Number(item.waitingCount || item.pendingCount || 0) > 0) return true;
  if (String(item.status || '').toUpperCase() === 'WAITING') return true;
  const kind = item.status && typeof item.status === 'object' ? item.status.kind : '';
  return kind === 'pending' || kind === 'running';
}

function selectVisibleItemsWithPriority(items, limit, activeId, state) {
  const list = Array.isArray(items) ? items : [];
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : list.length;
  if (cap <= 0) return [];
  if (cap >= list.length) return list.slice();
  const urgent = [], rest = [];
  for (const it of list) (isUrgentSidebarItem(it, activeId, state) ? urgent : rest).push(it);
  return urgent.concat(rest).slice(0, cap);
}

export function computeSidebarProjectAllocation(groups, { maxPerProject = 4, maxTotal = 8, activeId = '', state = null } = {}) {
  const list = Array.isArray(groups) ? groups : [];
  const perCap = Number(maxPerProject) > 0 ? Math.floor(Number(maxPerProject)) : Infinity;
  const totCap = Number(maxTotal) > 0 ? Math.floor(Number(maxTotal)) : Infinity;
  const getKey = (g) => String(g?.key ?? g?.id ?? '');
  const getItems = (g) => (Array.isArray(g?.items) ? g.items : Array.isArray(g?.chats) ? g.chats : []);
  const eligible = list.filter((g) => g && !g.collapsed && !g.expandedOverride && !g.expandedMore && getItems(g).length > 0);
  const allocMap = new Map();
  let used = 0;

  for (const g of eligible) {
    const k = getKey(g);
    if (getItems(g).some((c) => isUrgentSidebarItem(c, activeId, state)) && (used < totCap || !allocMap.has(k))) { allocMap.set(k, 1); used += 1; }
  }
  for (const g of eligible) {
    if (used >= totCap) break;
    const k = getKey(g);
    if (!allocMap.has(k)) { allocMap.set(k, 1); used += 1; }
  }
  for (let progressed = true; used < totCap && progressed;) {
    progressed = false;
    for (const g of eligible) {
      if (used >= totCap) break;
      const k = getKey(g), cur = allocMap.get(k) || 0;
      if (cur < Math.min(getItems(g).length, perCap)) { allocMap.set(k, cur + 1); used += 1; progressed = true; }
    }
  }
  for (const g of eligible) if (!allocMap.has(getKey(g))) allocMap.set(getKey(g), 0);

  let totalVisible = 0, totalChats = 0, hiddenTotal = 0;
  const items = list.map((g) => {
    const k = getKey(g), raw = getItems(g);
    totalChats += raw.length;
    if (!g || g.collapsed) return { ...g, key: k, visibleItems: [], visibleChats: [], hiddenCount: 0 };
    if (g.expandedOverride || g.expandedMore) { totalVisible += raw.length; return { ...g, key: k, visibleItems: raw.slice(), visibleChats: raw.slice(), hiddenCount: 0 }; }
    const visibleItems = selectVisibleItemsWithPriority(raw, allocMap.get(k) || 0, activeId, state);
    const hiddenCount = Math.max(0, raw.length - visibleItems.length);
    totalVisible += visibleItems.length; hiddenTotal += hiddenCount;
    return { ...g, key: k, visibleItems, visibleChats: visibleItems, hiddenCount };
  });
  return { items, allocMap, totalVisible, totalChats, hiddenTotal };
}

function lookupProjectRecord(projects, groupKey) {
  const list = Array.isArray(projects) ? projects : [], raw = String(groupKey || '').trim();
  if (!raw || raw === 'standalone') return null;
  const cleanName = raw.startsWith('name:') ? raw.slice(5).trim() : raw;
  return list.find((p) => p && (p.id === raw || p.key === raw)) ||
    (cleanName && cleanName !== '独立会话' ? list.find((p) => p && (p.name === cleanName || p.label === cleanName)) : null) || null;
}

export function findProjectMetaForKey(projects, groupKey) {
  const p = lookupProjectRecord(projects, groupKey);
  return p ? { id: String(p.id || '').trim(), key: String(p.key || p.id || '').trim(), name: String(p.name || p.label || '').trim() } : null;
}

export function applyLocalProjectSidebarToggle({ projects, groupKey, targetSet, trackerMap, pendingMap, ttlMs = 2500, syncMaps = true, onPersistSet = null } = {}) {
  const k = String(groupKey || '').trim();
  if (!k || !(targetSet instanceof Set)) return null;
  const nextVal = !targetSet.has(k), meta = findProjectMetaForKey(projects, k), keys = uniqKeys(k, meta?.id, meta?.key, meta?.name);
  for (const ki of keys) nextVal ? targetSet.add(ki) : targetSet.delete(ki);
  if (syncMaps) {
    if (pendingMap instanceof Map) markPendingDesktopSync(pendingMap, keys, nextVal, ttlMs);
    if (trackerMap instanceof Map) {
      if (pendingMap instanceof Map) trackerPendingLinks.set(trackerMap, pendingMap);
      for (const ki of keys) trackerMap.set(ki, nextVal);
    }
  }
  onPersistSet?.(targetSet);
  return { nextVal, meta, keys };
}

export function applyLocalCodexShowMoreStep({ projects, groupKey, totalItems = 0, visibleLimitMap, pendingLimitMap, ttlMs = 2500 } = {}) {
  const k = String(groupKey || '').trim();
  if (!k) return null;
  const rawProj = lookupProjectRecord(projects, k), meta = findProjectMetaForKey(projects, k), keys = uniqKeys(k, meta?.id, meta?.key, meta?.name);
  const mapVal = visibleLimitMap instanceof Map ? keys.map((ki) => visibleLimitMap.get(ki)).find((v) => v === Infinity || (typeof v === 'number' && v > 0)) : undefined;
  const metaLimit = typeof rawProj?.visibleLimit === 'number' && rawProj.visibleLimit > 0 && rawProj?.hasShowMore !== false ? Math.floor(rawProj.visibleLimit) : 0;
  const cur = mapVal === Infinity ? Infinity : typeof mapVal === 'number' ? Math.floor(mapVal) : metaLimit || CODEX_INITIAL_GROUP_LIMIT;
  const next = Number.isFinite(cur) ? cur + CODEX_SHOW_MORE_STEP : Infinity;
  const until = Date.now() + Math.max(0, Number(ttlMs) || 0);
  for (const ki of keys) {
    if (visibleLimitMap instanceof Map) visibleLimitMap.set(ki, next);
    if (pendingLimitMap instanceof Map && Number.isFinite(next)) pendingLimitMap.set(ki, { value: next, until });
  }
  return { meta, keys, prevLimit: cur, nextLimit: next, totalItems: Number(totalItems) || 0 };
}

const findDesktopProjMeta = (tapProjects, grp) => {
  const gname = String(grp?.name || '').trim();
  return lookupProjectRecord(tapProjects, grp?.key) || lookupProjectRecord(tapProjects, grp?.projectId) || (gname && gname !== '独立会话' ? lookupProjectRecord(tapProjects, gname) : null);
};

export function resolveEffectiveSidebarGroupBy(state) {
  const pref = state?.sidebarGroupBy;
  if (pref === 'project') return 'project';
  if (pref === 'recent' || pref === 'flat') return 'recent';
  return state?.studioOverview?.studioPrefs?.desktopSidebarListStyle === 'flat' ? 'recent' : 'project';
}

export function resolveConversationProjectInfo(state, c) {
  const wtMeta = state?.studioOverview?.worktreeByCid?.[c.id] || null, projects = mergeEffectiveProjects(state);
  const rawPid = String(c.projectId || wtMeta?.projectId || '').trim(), pid = rawPid === 'outside-of-project' ? '' : rawPid;
  const matchedById = pid ? projects.find((p) => p?.id === pid) || null : null;
  if (matchedById) return { key: matchedById.id, projectId: matchedById.id, name: matchedById.name || c.projectName || wtMeta?.repoName || 'Project', project: matchedById };
  const directName = String(c.projectName || wtMeta?.repoName || '').trim();
  if (directName) {
    const byName = projects.filter((p) => p?.name === directName), u = byName.length === 1 ? byName[0] : null;
    return { key: u?.id || pid || `name:${directName}`, projectId: u?.id || pid || '', name: directName, project: u };
  }
  return pid ? { key: pid, projectId: pid, name: pid, project: null } : { key: 'standalone', projectId: '', name: '独立会话', project: null };
}

const syncAnimPhase = (node, ms) => { node?.style?.setProperty?.('animation-delay', `-${Date.now() % ms}ms`); return node; };
const toIdSet = (src, fallback) => { const v = src ?? fallback; return v instanceof Set ? v : new Set(Array.isArray(v) ? v : []); };
const isConversationRunning = (state, c) => Boolean(c?.id && getEffectiveWaitingCount(state, c) === 0 && isRunningStatus(c.status));
const buildRunningBadge = (n) => n > 0 ? span('rc-proj-running-badge', null, { title: `${n} 个进行中会话` }, syncAnimPhase(span('rc-proj-run-dot', null, { 'aria-hidden': 'true' }), 850), span('', `${n} 进行`)) : null;

function buildConversationRow(state, c, onSelectConversation, { showProjectSub = false, onOpenConvoActions = null, unreadSet = null, draftSet = null } = {}) {
  const waitCount = getEffectiveWaitingCount(state, c), statusInfo = normalizeRunStatus(c.status);
  const fgRunning = isRunningStatus(c.status) || Boolean(c.turnActive), bgActive = !fgRunning && hasBackgroundTasks(c, null, state.conversations);
  const isUnread = isConversationUnread(state, c, unreadSet), hasDraft = Boolean(draftSet?.has?.(c.id));
  const dotTone = waitCount > 0 ? 'warn' : fgRunning || bgActive ? 'info' : isUnread ? 'unread' : statusInfo.tone === 'danger' ? 'danger' : 'neutral';
  const wtMeta = state.studioOverview?.worktreeByCid?.[c.id] || null;
  const projInfo = showProjectSub ? resolveConversationProjectInfo(state, c) : null;
  const subRun = filterActiveRunningSubagents(c, state.conversations).length;
  const hasRichMeta = Boolean((showProjectSub && projInfo && projInfo.key !== 'standalone') || c.parentConversationId || wtMeta?.branch || c.desktopOpen);

  const dotEl = span('rc-convo-dot', null, {
    'data-tone': dotTone, 'data-running': String(fgRunning && waitCount === 0),
    'data-bg': String(bgActive && waitCount === 0), 'data-unread': String(isUnread),
  });
  if (waitCount === 0 && (fgRunning || bgActive)) syncAnimPhase(dotEl, fgRunning ? 850 : 2600);

  const draftBadge = hasDraft ? span('rc-convo-draft-badge', null, { title: '有未发送的编辑草稿' }, span('rc-convo-draft-dot', null, { 'aria-hidden': 'true' }), span('', '编辑中')) : null;
  const unreadBadge = isUnread && waitCount === 0 && !fgRunning ? span('rc-proj-unread-badge', '未读') : null;
  const statusPill = waitCount > 0 ? pill(`待审批 ${waitCount}`, 'warn', 'rc-convo-status')
    : isRunningStatus(c.status) && subRun > 0 ? pill(`${subRun + 1} 任务`, 'info', 'rc-convo-status')
    : bgActive ? pill(subRun > 0 ? `${subRun} 后台` : '后台', 'neutral', 'rc-convo-status') : null;
  const timeEl = c.lastModifiedTime ? span('rc-convo-time', formatRelativeTime(c.lastModifiedTime)) : null;
  const actBtnEl = onOpenConvoActions ? btn('rc-convo-act-btn', null, stopEv((ev) => onOpenConvoActions(c, ev)), { title: '会话操作（置顶、重命名、复制、归档）', 'aria-label': '会话操作' }, createSvgIcon('more', { size: 16 })) : null;
  const metaKids = [
    showProjectSub && projInfo && projInfo.key !== 'standalone' ? span('rc-convo-proj-sub', null, null, createSvgIcon('folder', { size: 12, className: 'rc-svg-icon rc-convo-proj-icon' }), span('', projInfo.name)) : null,
    c.parentConversationId ? pill('子代理') : null,
    wtMeta?.branch ? pill(`⎇ ${wtMeta.branch}`, 'info', 'rc-convo-branch') : null,
    c.desktopOpen ? pill('桌面端停留', 'info') : null,
    span('rc-convo-steps', `${c.stepCount ?? 0} 步`),
    c.lastModifiedTime ? span('rc-convo-meta-time', `· ${formatRelativeTime(c.lastModifiedTime)}`) : null,
  ];
  const titleEl = span('rc-convo-title', c.title || c.summary || c.id.slice(0, 8));
  const rowAttrs = {
    role: 'button', tabindex: '0', className: `rc-convo-item${c.pinned ? ' is-pinned' : ''}`,
    'data-selected': String(state.selectedId === c.id), 'data-waiting': String(waitCount > 0), 'data-pinned': String(Boolean(c.pinned)),
    'data-running': String(fgRunning && waitCount === 0), 'data-unread': String(isUnread), 'data-has-draft': String(hasDraft),
    onClick: () => onSelectConversation?.(c.id),
    onKeydown: (ev) => { if ((ev.key === 'Enter' || ev.key === ' ') && !ev.target?.closest?.('.rc-convo-act-btn')) { ev.preventDefault(); onSelectConversation?.(c.id); } },
  };
  if (c.pinned) {
    const anyBadge = draftBadge || unreadBadge || statusPill;
    return el('div', rowAttrs,
      span('rc-pinned-lead', null, { 'aria-hidden': 'true' }, createSvgIcon('pin', { size: 15, className: 'rc-svg-icon rc-pinned-ico' }), dotEl),
      div('rc-pinned-body', div('rc-convo-top', titleEl, timeEl, actBtnEl),
        div(`rc-convo-meta${hasRichMeta || anyBadge ? '' : ' is-steps-only'}`, ...metaKids, anyBadge ? span('rc-pinned-badges', null, null, draftBadge, unreadBadge, statusPill) : null)));
  }
  return el('div', rowAttrs, div('rc-convo-top', dotEl, titleEl, draftBadge, statusPill, unreadBadge, timeEl, actBtnEl), div(`rc-convo-meta${hasRichMeta ? '' : ' is-steps-only'}`, ...metaKids));
}

const filterCollapseStore = new WeakMap();
function resolveFilterCollapseSet(listEl, filterKey) {
  if (!listEl) return null;
  if (!filterKey) { filterCollapseStore.delete(listEl); return null; }
  let rec = filterCollapseStore.get(listEl);
  if (!rec || rec.key !== filterKey) { rec = { key: filterKey, collapsed: new Set() }; filterCollapseStore.set(listEl, rec); }
  return rec.collapsed;
}

function projectActionsButton(group, pinned, { refs, mobileHistory, onOpenNewChatInProject, onToggleProjectPin }) {
  const { projectId, name } = group, label = `项目操作 · ${name}`;
  const trigger = btn('rc-proj-act-btn rc-proj-menu-btn', null, stopEv(() => {
    if (refs.projectActions) return;
    const doc = trigger.ownerDocument;
    const close = ({ fromHistory = false, toNewChat = false } = {}) => {
      if (refs.projectActions?.close !== close) return;
      refs.projectActions = null; overlay.remove(); trigger.setAttribute('aria-expanded', 'false');
      if (toNewChat) return;
      trigger.focus({ preventScroll: true });
      if (!fromHistory) mobileHistory?.leaveModal?.();
    };
    const mkAct = (id, icon, text, fn, disabled = false) =>
      btn('rc-convo-sheet-item', null, fn, { 'data-project-action': id, disabled }, span('rc-project-action-icon', null, null, createSvgIcon(icon, { size: 17 })), span('rc-convo-sheet-label', text));
    const newChat = mkAct('new-chat', 'compose', '新会话', () => { close({ toNewChat: true }); onOpenNewChatInProject(projectId); }, !onOpenNewChatInProject);
    const pin = mkAct('pin', 'pin', pinned ? '取消置顶' : '项目置顶', () => {
      close(); onToggleProjectPin(projectId);
      const next = [...refs.sidebarList.querySelectorAll('.rc-proj-menu-btn')].find((b) => b.dataset.projectId === projectId);
      next?.focus({ preventScroll: true }); next?.closest('.rc-proj-group-head')?.scrollIntoView?.({ block: 'nearest' });
    }, !onToggleProjectPin);
    const dismiss = btn('rc-icon-btn', '×', () => close(), { 'aria-label': '关闭项目操作' });
    const sheet = el('div', {
      className: 'rc-convo-sheet rc-project-actions', role: 'dialog', 'aria-modal': 'true', 'aria-label': label,
      onKeydown: (ev) => {
        if (ev.key === 'Escape') { ev.preventDefault(); close(); }
        if (ev.key === 'Tab') {
          const last = pin.disabled ? newChat : pin;
          if (ev.shiftKey && ev.target === dismiss) { ev.preventDefault(); last.focus(); }
          if (!ev.shiftKey && ev.target === last) { ev.preventDefault(); dismiss.focus(); }
        }
      },
    }, div('rc-convo-sheet-head', createSvgIcon('folder', { size: 17 }), span('rc-convo-sheet-title', name, { title: name }), dismiss), div('rc-convo-sheet-list', newChat, pin));
    const overlay = el('div', { className: 'rc-modal-backdrop rc-convo-sheet-backdrop', onClick: (ev) => { if (ev.target === overlay) close(); } }, sheet);
    refs.projectActions = { close };
    trigger.setAttribute('aria-expanded', 'true');
    (trigger.closest('.rc-app') || doc.body).appendChild(overlay);
    mobileHistory?.enterModal?.();
    (newChat.disabled ? pin : newChat).focus({ preventScroll: true });
  }), { 'data-project-id': projectId, 'aria-label': label, 'aria-haspopup': 'dialog', 'aria-expanded': 'false', title: label }, createSvgIcon('more', { size: 18 }));
  return trigger;
}

function openProjectPickerSheet({ doc, title = '选择项目', items = [], selectedValue = '', onSelect }) {
  const root = doc?.body;
  if (!root) return null;
  root.querySelector('[data-proj-picker="true"]')?.remove();
  const close = () => { overlay.remove(); doc.removeEventListener('keydown', onKeydown); };
  const onKeydown = (ev) => { if (ev.key === 'Escape') close(); };
  const groupEl = div('rc-more-group', ...items.map((item) => {
    const active = item.value === selectedValue;
    return btn('rc-more-item', null, () => { close(); onSelect?.(item.value); }, { role: 'option', 'aria-selected': String(active), 'data-project-value': item.value },
      span('rc-more-ico-badge', null, { 'data-tone': active ? 'accent' : '' }, createSvgIcon('folder', { size: 15 })),
      span('rc-more-row-main', null, null, span('rc-more-row-title', item.label), item.sub ? span('rc-more-row-desc', item.sub) : null),
      active ? span('rc-more-role-pill', '✓ 已选') : null,
      !active ? buildRunningBadge(item.runningCount) : null,
      !active && item.unreadCount > 0 ? span('rc-proj-unread-badge', `${item.unreadCount} 未读`) : null);
  }));
  const overlay = el('div', { className: 'rc-more-menu is-entering', 'data-proj-picker': 'true', onClick: close },
    el('div', { className: 'rc-more-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, onClick: stopEv() },
      div('rc-more-root-head', span('rc-more-root-title', title), btn('rc-more-close-btn', '×', close, { 'aria-label': '关闭' })),
      div('rc-more-body', groupEl)));
  doc.addEventListener('keydown', onKeydown);
  root.appendChild(overlay);
  return overlay;
}

export function renderFilterChipsView({ state, refs, resolvedLayoutMode = 'desktop', unreadIds = null, onSelectFilter, onSelectGroupBy, onToggleSubagents, onSelectProject = null }) {
  clearNode(refs.filterRow); clearNode(refs.groupRow);
  if (refs.projFilterRow) clearNode(refs.projFilterRow);
  const unreadSet = toIdSet(unreadIds, state?.unreadIds), pendingCount = collectPendingApprovals(state).length;
  let allCount = 0, runningCount = 0, unreadCount = 0;
  for (const c of state.conversations) {
    if (!state.includeSubagents && c.parentConversationId) continue;
    allCount += 1;
    if (isRunningStatus(c.status) || hasBackgroundTasks(c, null, state.conversations)) runningCount += 1;
    if (isConversationUnread(state, c, unreadSet)) unreadCount += 1;
  }
  const inboxBadgeCount = computeRemoteInboxBadgeCount(state.inboxData, pendingCount);
  if (refs.navApprovalsBadge) { refs.navApprovalsBadge.textContent = String(inboxBadgeCount); setHidden(refs.navApprovalsBadge, inboxBadgeCount <= 0); }

  for (const [id, label] of [['all', `全部 (${allCount})`], ['unread', `未读 (${unreadCount})`], ['waiting', `待审批 (${pendingCount})`], ['running', `运行中 (${runningCount})`]]) {
    refs.filterRow.appendChild(btn('rc-chip', label, () => onSelectFilter?.(id), { 'data-filter': id, 'aria-pressed': String(state.filter === id) }));
  }
  refs.filterRow.appendChild(btn('rc-chip rc-mobile-only', '含子代理', () => onToggleSubagents?.(), { 'aria-pressed': String(Boolean(state.includeSubagents)) }));
  refs.groupRow.appendChild(span('rc-group-label', '视图'));
  for (const [id, label] of [['project', '按项目'], ['recent', '时间流']]) {
    refs.groupRow.appendChild(btn('rc-chip is-compact', label, () => onSelectGroupBy?.(id), { 'aria-pressed': String(state.sidebarGroupBy === id) }));
  }
  refs.groupRow.appendChild(btn('rc-chip is-compact rc-group-subagent', '含子代理', () => onToggleSubagents?.(), { 'aria-pressed': String(Boolean(state.includeSubagents)) }));

  if (!refs.projFilterRow) return;
  const projects = pinnedProjectsFirst(Array.isArray(state.studioOverview?.projects) ? state.studioOverview.projects : [], state.pinnedProjectIds);
  const hide = !projects.length || (state.sidebarGroupBy === 'project' && !state.selectedProjectId);
  setHidden(refs.projFilterRow, hide);
  if (hide) return;
  if (state.sidebarGroupBy === 'project' && state.selectedProjectId) {
    const activeProj = projects.find((p) => p?.id === state.selectedProjectId);
    refs.projFilterRow.appendChild(div('rc-active-proj-chip', createSvgIcon('folder', { size: 12 }), span('', `仅看项目：${activeProj?.name || state.selectedProjectId}`), btn('rc-active-proj-clear', '✕', () => onSelectProject?.(''), { 'aria-label': '清除项目筛选' })));
    return;
  }
  const cnt = new Map(), unr = new Map(), run = new Map();
  let tot = 0, totU = 0, totR = 0;
  for (const c of state.conversations) {
    if (!state.includeSubagents && c.parentConversationId) continue;
    tot += 1;
    const r = isConversationRunning(state, c), u = isConversationUnread(state, c, unreadSet), pid = resolveConversationProjectInfo(state, c).projectId;
    if (r) totR += 1; if (u) totU += 1;
    if (pid) { cnt.set(pid, (cnt.get(pid) || 0) + 1); if (r) run.set(pid, (run.get(pid) || 0) + 1); if (u) unr.set(pid, (unr.get(pid) || 0) + 1); }
  }
  if (resolvedLayoutMode === 'mobile') {
    const activeProj = projects.find((p) => p?.id === state.selectedProjectId);
    const curLabel = activeProj ? `项目：${activeProj.name || 'Project'} (${cnt.get(activeProj.id) || 0})` : '项目：全部项目';
    const items = [
      { value: '', label: '全部项目', sub: `共 ${tot} 条会话`, runningCount: totR, unreadCount: totU },
      ...projects.map((p) => ({ value: p.id, label: p.name || 'Project', sub: `${cnt.get(p.id) || 0} 条会话`, runningCount: run.get(p.id) || 0, unreadCount: unr.get(p.id) || 0 })),
    ];
    refs.projFilterRow.appendChild(btn('rc-select rc-sidebar-proj-select', null, () => openProjectPickerSheet({ doc: refs.projFilterRow.ownerDocument || document, items, selectedValue: state.selectedProjectId || '', onSelect: (v) => onSelectProject?.(v) }),
      { 'aria-label': '按项目筛选对话', 'aria-haspopup': 'listbox' }, span('rc-proj-group-name', curLabel), span('rc-proj-chevron', '▾')));
  } else {
    refs.projFilterRow.appendChild(el('select', { className: 'rc-select rc-sidebar-proj-select', 'aria-label': '按项目筛选对话', value: state.selectedProjectId || '', onChange: (ev) => onSelectProject?.(String(ev?.target?.value || '')) },
      el('option', { value: '', text: '项目：全部项目', ...(!state.selectedProjectId ? { selected: 'selected' } : {}) }),
      ...projects.map((p) => el('option', { value: p.id, text: `${p.name || 'Project'} (${cnt.get(p.id) || 0})`, ...(state.selectedProjectId === p.id ? { selected: 'selected' } : {}) }))));
  }
  if (state.selectedProjectId) refs.projFilterRow.appendChild(btn('rc-chip is-compact rc-proj-reset-chip', '全部', () => onSelectProject?.(''), { title: '清除项目筛选' }));
}

function resolveGroupVisibility(grp, { state, isCodexMode, hasFilter, projMeta, capConfigured, capEnabled, allocMap }) {
  let baseLimit, isExpanded;
  if (isCodexMode) {
    const lm = state.visibleLimitByProject instanceof Map ? state.visibleLimitByProject : null;
    const mapped = lm ? [grp.key, projMeta?.id, grp.name].map((k) => (k && lm.has(k) ? lm.get(k) : undefined)).find((v) => v === Infinity || (typeof v === 'number' && v > 0)) : undefined;
    baseLimit = mapped === Infinity ? Infinity : typeof mapped === 'number' && mapped > 0 ? Math.floor(mapped)
      : typeof projMeta?.visibleLimit === 'number' && projMeta.visibleLimit > 0 && projMeta?.hasShowMore !== false ? Math.floor(projMeta.visibleLimit)
      : projMeta && projMeta.collapsed === false && projMeta.hasShowMore === false ? Infinity : CODEX_INITIAL_GROUP_LIMIT;
    isExpanded = hasFilter || !Number.isFinite(baseLimit);
  } else {
    isExpanded = hasFilter || Boolean(state.expandedProjectGroups?.has?.(grp.key));
    baseLimit = typeof projMeta?.visibleLimit === 'number' && projMeta.visibleLimit > 0 ? Math.floor(projMeta.visibleLimit)
      : capConfigured && !capEnabled ? Infinity : allocMap?.has(grp.key) ? allocMap.get(grp.key) : 5;
  }
  return { baseLimit, isExpanded };
}

export function renderSidebarListView(viewOpts) {
  const { state, refs, resolvedLayoutMode, unreadIds = null, draftIds = null, onSelectConversation, onToggleCollapseProject = null, onToggleCollapsePinned = null, onExpandProjectGroup = null, onSelectProject = null, onOpenProjectGit = null, onOpenNewChatInProject = null, onOpenNewProject = null, onOpenConvoActions = null } = viewOpts;
  const unreadSet = toIdSet(unreadIds, state?.unreadIds), draftSet = toIdSet(draftIds, state?.draftIds);
  const listEl = refs.sidebarList, prevTab = listEl.dataset?.sidebarTab || '', curTab = resolvedLayoutMode === 'mobile' ? String(state.mobileTab || 'chats') : 'desktop';
  const prevScrollTop = !prevTab || prevTab === curTab ? (listEl.scrollTop || 0) : 0;
  const frag = (listEl.ownerDocument || document).createDocumentFragment();
  const rowOpts = (showProjectSub) => ({ showProjectSub, onOpenConvoActions, unreadSet, draftSet });
  const countRun = (arr) => arr.reduce((n, c) => n + (isConversationRunning(state, c) ? 1 : 0), 0);
  const countUnr = (arr) => arr.reduce((n, c) => n + (isConversationUnread(state, c, unreadSet) ? 1 : 0), 0);

  try {
    const pendingApprovals = collectPendingApprovals(state), mobileApprovalsOnly = resolvedLayoutMode === 'mobile' && state.mobileTab === 'approvals';
    if (pendingApprovals.length) {
      frag.appendChild(div('rc-sec-label', `待审批队列 (${pendingApprovals.length})`));
      for (const item of pendingApprovals) {
        frag.appendChild(btn('rc-approval-item', null, () => onSelectConversation?.(item.cascadeId), null,
          div('rc-convo-top', span('rc-convo-title', item.parentTitle ? `[子代理] ${item.title}` : item.title), pill(item.toolName || '审批', 'warn')),
          div('rc-mono', item.commandLine || item.action || item.interactionCase || '等待确认')));
      }
    } else if (mobileApprovalsOnly) { frag.appendChild(div('rc-empty', '当前没有等待审批的桌面端操作。')); return; }
    if (mobileApprovalsOnly) return;

    const searchTrim = String(state.searchQuery || '').trim(), hasFilter = Boolean(searchTrim || state.filter !== 'all' || state.selectedProjectId);
    const filterCollapsed = resolveFilterCollapseSet(listEl, hasFilter ? `${state.activeEngine || 'agy'}\0${state.filter || 'all'}\0${state.selectedProjectId || ''}\0${searchTrim.toLowerCase()}` : '');
    const toggleFilterCollapse = (k) => { filterCollapsed.has(k) ? filterCollapsed.delete(k) : filterCollapsed.add(k); renderSidebarListView(viewOpts); };

    const list = filterConversations(state, unreadSet);
    if (!list.length) { frag.appendChild(div('rc-sec-label', '会话列表 (0)')); frag.appendChild(div('rc-empty', '当前筛选条件下没有会话')); return; }

    const pinnedItems = list.filter((c) => Boolean(c.pinned)), regularItems = list.filter((c) => !c.pinned);
    if (pinnedItems.length) {
      const isCol = filterCollapsed ? filterCollapsed.has('__pinned__') : Boolean(state.pinnedCollapsed);
      const pRun = countRun(pinnedItems), pUnr = countUnr(pinnedItems);
      const pinnedSec = el('div', { className: 'rc-pinned-section', 'data-collapsed': String(isCol), 'data-has-running': String(pRun > 0), 'data-has-unread': String(pUnr > 0) },
        btn('rc-pinned-head', null, () => (filterCollapsed ? toggleFilterCollapse('__pinned__') : onToggleCollapsePinned?.()), { 'aria-expanded': String(!isCol) },
          span('rc-pinned-head-label', '置顶对话'), isCol ? buildRunningBadge(pRun) : null, isCol && pUnr > 0 ? span('rc-proj-unread-badge', '未读') : null, span('rc-proj-chevron', isCol ? '▸' : '▾')));
      if (!isCol) pinnedSec.appendChild(div('rc-pinned-items', ...pinnedItems.map((c) => buildConversationRow(state, c, onSelectConversation, rowOpts(true)))));
      frag.appendChild(pinnedSec);
    }
    if (!regularItems.length) return;

    if (resolveEffectiveSidebarGroupBy(state) !== 'project') {
      frag.appendChild(div('rc-sec-label', `会话列表 (${regularItems.length})`));
      for (const c of regularItems) frag.appendChild(buildConversationRow(state, c, onSelectConversation, rowOpts(true)));
      return;
    }

    const groups = new Map();
    for (const p of mergeEffectiveProjects(state)) {
      if (p?.id && (!state.selectedProjectId || p.id === state.selectedProjectId)) groups.set(p.id, { key: p.id, projectId: p.id, name: p.name || 'Project', project: p, items: [] });
    }
    for (const c of regularItems) {
      const info = resolveConversationProjectInfo(state, c);
      if (!groups.has(info.key)) groups.set(info.key, { ...info, items: [] });
      groups.get(info.key).items.push(c);
    }
    const rawVisible = [...groups.values()].filter((g) => !hasFilter || g.items.length > 0);
    if (!rawVisible.length) return;
    for (const g of rawVisible) g.items.sort((a, b) => String(b.lastModifiedTime || '').localeCompare(String(a.lastModifiedTime || '')));
    const visibleGroups = sortSidebarProjectGroups(rawVisible, state);
    const activeSortMode = resolveEffectiveProjectSortMode(state);
    const sortBadge = (state?.tapProjectSortMode || state?.studioOverview?.studioPrefs?.sidebarProjectSortMode) && PROJECT_SORT_LABELS[activeSortMode] ? ` · ${PROJECT_SORT_LABELS[activeSortMode]}` : '';
    frag.appendChild(div('rc-sec-label rc-projects-sec-label', span('', `项目 (${visibleGroups.length})${sortBadge}`), onOpenNewProject ? btn('rc-sec-action-btn', '+ 新建项目', () => onOpenNewProject(), { title: '选择电脑目录新建项目' }) : null));

    const isCodexMode = state?.hostMode === 'codex' || state?.activeEngine === 'codex';
    if (Array.isArray(state?.tapProjects) && state.collapsedProjects instanceof Set && state.expandedProjectGroups instanceof Set) {
      let tr = fallbackDesktopTrackers.get(state);
      if (!tr) { tr = { c: new Map(), e: new Map() }; fallbackDesktopTrackers.set(state, tr); }
      reconcileDesktopSidebarState({
        projects: state.tapProjects, collapsedSet: state.collapsedProjects, expandedSet: state.expandedProjectGroups,
        lastDesktopCollapsed: state.lastDesktopCollapsed instanceof Map ? state.lastDesktopCollapsed : tr.c,
        lastDesktopExpanded: state.lastDesktopExpanded instanceof Map ? state.lastDesktopExpanded : tr.e,
        pendingCollapsed: state.pendingDesktopCollapsed instanceof Map ? state.pendingDesktopCollapsed : null,
        pendingExpanded: state.pendingDesktopExpanded instanceof Map ? state.pendingDesktopExpanded : null,
        ...(isCodexMode && state.visibleLimitByProject instanceof Map ? { visibleLimitMap: state.visibleLimitByProject, pendingLimitMap: state.pendingVisibleLimit instanceof Map ? state.pendingVisibleLimit : null } : {}),
      });
    }

    const toggleExpandGroup = (key, opts = null) => {
      if (!key) return;
      if (opts?.collapse && typeof viewOpts.onCollapseShowMore === 'function') return viewOpts.onCollapseShowMore(key);
      if (typeof viewOpts.onToggleExpandGroup === 'function') return viewOpts.onToggleExpandGroup(key, opts);
      if (isCodexMode && state.visibleLimitByProject instanceof Map) {
        if (opts?.collapse) state.visibleLimitByProject.set(key, CODEX_INITIAL_GROUP_LIMIT);
        else applyLocalCodexShowMoreStep({ projects: state.tapProjects, groupKey: key, totalItems: visibleGroups.find((g) => g.key === key)?.items?.length || 0, visibleLimitMap: state.visibleLimitByProject, pendingLimitMap: state.pendingVisibleLimit instanceof Map ? state.pendingVisibleLimit : null });
        return renderSidebarListView(viewOpts);
      }
      if (typeof onExpandProjectGroup === 'function') {
        if (state.expandedProjectGroups?.has?.(key)) { state.expandedProjectGroups.delete(key); renderSidebarListView(viewOpts); } else onExpandProjectGroup(key);
        return;
      }
      if (state.expandedProjectGroups) { state.expandedProjectGroups.has(key) ? state.expandedProjectGroups.delete(key) : state.expandedProjectGroups.add(key); renderSidebarListView(viewOpts); }
    };

    const capInfo = state?.sidebarCap || state?.tapSidebarCap || null, prefs = state?.studioPrefs || state?.studioOverview?.studioPrefs || null;
    const numOr = (a, b, fb) => (Number.isFinite(Number(a)) ? Number(a) : Number.isFinite(Number(b)) ? Number(b) : fb);
    const capConfigured = Boolean(capInfo || typeof prefs?.sidebarProjectCapEnabled === 'boolean' || Number.isFinite(Number(prefs?.sidebarProjectMaxPerProject)) || Number.isFinite(Number(prefs?.sidebarProjectMaxTotal)));
    const capEnabled = capInfo ? capInfo.enabled !== false : typeof prefs?.sidebarProjectCapEnabled === 'boolean' ? prefs.sidebarProjectCapEnabled !== false : false;
    const allocMap = !isCodexMode && capConfigured && capEnabled
      ? computeSidebarProjectAllocation(
          visibleGroups.filter((g) => g.key !== 'standalone').map((g) => ({ ...g, collapsed: filterCollapsed ? filterCollapsed.has(g.key) : Boolean(state.collapsedProjects?.has?.(g.key)), expandedMore: hasFilter || Boolean(state.expandedProjectGroups?.has?.(g.key)) })),
          { maxPerProject: numOr(capInfo?.maxPerProject, prefs?.sidebarProjectMaxPerProject, 4), maxTotal: numOr(capInfo?.maxTotal, prefs?.sidebarProjectMaxTotal, 8), activeId: state.selectedId || '', state }
        ).allocMap
      : null;

    const projAct = (cls, text, title, fn) => btn(cls, text, stopEv(fn), { title });
    for (const grp of pinnedProjectsFirst(visibleGroups, state.pinnedProjectIds)) {
      const pinned = Boolean(grp.projectId && state.pinnedProjectIds?.has(grp.projectId)), projMeta = findDesktopProjMeta(state?.tapProjects, grp);
      const isCollapsed = filterCollapsed ? filterCollapsed.has(grp.key) : Boolean(state.collapsedProjects?.has?.(grp.key));
      const { baseLimit, isExpanded } = resolveGroupVisibility(grp, { state, isCodexMode, hasFilter, projMeta, capConfigured, capEnabled, allocMap });
      const visibleItems = isCollapsed ? [] : isExpanded || !Number.isFinite(baseLimit) || grp.items.length <= baseLimit ? grp.items : selectVisibleItemsWithPriority(grp.items, baseLimit, state.selectedId || '', state);
      const hiddenCount = Math.max(0, grp.items.length - visibleItems.length), filtered = state.selectedProjectId === grp.projectId;
      const actionKids = [
        grp.projectId && onSelectProject ? projAct('rc-proj-act-btn rc-desktop-only', filtered ? '全部' : '仅看', filtered ? '取消仅看此项目' : '仅看此项目对话', () => onSelectProject(filtered ? '' : grp.projectId)) : null,
        grp.project?.isGitRepo && onOpenProjectGit ? projAct('rc-proj-act-btn rc-desktop-only', 'Git', '查看该项目 Git 状态与 Diff', () => onOpenProjectGit({ projectId: grp.projectId })) : null,
        grp.projectId && (onOpenNewChatInProject || viewOpts.onToggleProjectPin) ? projectActionsButton(grp, pinned, viewOpts) : null,
      ].filter(Boolean);
      const grpRunning = countRun(grp.items), grpUnread = countUnr(grp.items);
      const toggleProj = () => (filterCollapsed ? toggleFilterCollapse(grp.key) : onToggleCollapseProject?.(grp.key));
      const sectionEl = el('div', { className: 'rc-proj-group', 'data-project-pinned': String(pinned), 'data-collapsed': String(isCollapsed), 'data-has-running': String(grpRunning > 0), 'data-has-unread': String(grpUnread > 0) },
        el('div', { className: 'rc-proj-group-head', role: 'button', tabindex: '0', 'aria-expanded': String(!isCollapsed), onClick: toggleProj, onKeydown: (ev) => { if (ev.target === ev.currentTarget && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); toggleProj(); } } },
          pinned ? span('rc-proj-pin', null, { title: '项目已置顶', 'aria-label': '项目已置顶', role: 'img' }, createSvgIcon('pin', { size: 16 })) : createSvgIcon('folder', { size: 14, className: 'rc-svg-icon rc-proj-folder-icon' }),
          span('rc-proj-group-main', null, null, span('rc-proj-group-name', grp.name), span('rc-proj-group-count', `${grp.items.length} 个会话`)),
          buildRunningBadge(grpRunning), grpUnread > 0 ? span('rc-proj-unread-badge', `${grpUnread} 未读`) : null, actionKids.length ? div('rc-proj-group-actions', ...actionKids) : null));

      if (!isCollapsed && grp.items.length) {
        const moreBtn = hasFilter ? null
          : isCodexMode ? (hiddenCount > 0 ? btn('rc-proj-more-btn rc-proj-show-more', `${projMeta?.showMoreLabel || '展开显示'}（余下 ${hiddenCount} 条）`, () => toggleExpandGroup(grp.key, { totalItems: grp.items.length }))
            : projMeta?.hasShowLess ? btn('rc-proj-more-btn rc-proj-show-more', '收起', () => toggleExpandGroup(grp.key, { collapse: true })) : null)
          : !isExpanded && hiddenCount > 0 ? btn('rc-proj-more-btn rc-proj-show-more', projMeta?.showMoreLabel ? `${projMeta.showMoreLabel}（余下 ${hiddenCount} 条）` : (projMeta || capConfigured) ? `展开余下的 ${hiddenCount} 条` : `展开其余 ${hiddenCount} 条会话`, () => toggleExpandGroup(grp.key))
          : isExpanded && grp.items.length > baseLimit && Number.isFinite(baseLimit) ? btn('rc-proj-more-btn rc-proj-show-more', '收起', () => toggleExpandGroup(grp.key)) : null;
        sectionEl.appendChild(div('rc-proj-group-items', ...visibleItems.map((c) => buildConversationRow(state, c, onSelectConversation, rowOpts(false))), moreBtn));
      }
      frag.appendChild(sectionEl);
    }
  } finally {
    if (listEl.dataset) listEl.dataset.sidebarTab = curTab;
    if (typeof listEl.replaceChildren === 'function') listEl.replaceChildren(frag);
    else { clearNode(listEl); listEl.appendChild(frag); }
    if (prevScrollTop > 0) listEl.scrollTop = prevScrollTop;
  }
}
