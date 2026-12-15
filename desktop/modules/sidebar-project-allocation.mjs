import { readAttr } from '../core/dom.mjs';
import { asText, isArray, asList, isFiniteNumber } from '../core/env.mjs';
import { pickDominantRunningSubkind } from './sidebar-status.mjs';

const RECENT_ACTIVE_WINDOW_SEC = 24 * 3600;
function getChatPriorityTier(chat, activeId) {
  if (!chat) return 0;
  const kind = chat.status && chat.status.kind;
  if (kind === 'pending') return 5;
  if (activeId && chat.id === activeId) return 4;
  if (kind === 'running') return 3;
  if (kind === 'unread') return 2;
  return 0;
}

function summarizeChatStatuses(chats, pickDominant = pickDominantRunningSubkind) {
  let pending = 0, running = 0, unread = 0;
  let pendingSubkind = null;
  const runSubkinds = [];
  for (const c of chats || []) {
    const kind = c?.status?.kind;
    if (kind === 'pending') { pending += 1; if (!pendingSubkind) pendingSubkind = c.status.subkind || null; } else if (kind === 'running') { running += 1; runSubkinds.push(c.status.subkind || 'orbit'); } else if (kind === 'unread') { unread += 1; }
  }
  return { pending, pendingSubkind, running, runningSubkind: running > 0 ? pickDominant(runSubkinds) : '', unread };
}

const emptyStatus = () => ({ pending: 0, pendingSubkind: null, running: 0, runningSubkind: '', unread: 0 });

function selectVisibleChatsWithPriority(chats, limit, activeId) {
  const list = asList(chats), k = Math.min(list.length, Math.max(0, limit));
  if (k <= 0) return [];
  if (k >= list.length) return list.slice();
  const ranked = list.map((chat, idx) => ({ idx, tier: getChatPriorityTier(chat, activeId) }));
  ranked.sort((a, b) => (b.tier !== a.tier ? b.tier - a.tier : a.idx - b.idx));
  const chosenIdx = new Set(ranked.slice(0, k).map((r) => r.idx));
  return list.filter((_, idx) => chosenIdx.has(idx));
}

function allocateExpandedProjects(eligible, { perCap, totCap, activeId = '', nowSec = 0 }) {
  const allocMap = new Map();
  if (!eligible.length) return allocMap;
  const isRecent = (chat) => {
    const ts = Number(chat?.updatedAt || 0);
    return ts > 0 && nowSec > 0 && nowSec - ts <= RECENT_ACTIVE_WINDOW_SEC;
  };
  // Compute intrinsic project profiles completely independent of `activeId` so switching
  // between already-visible conversations never shifts slot counts or causes sidebar jumps.
  const profiles = eligible.map((p, displayIdx) => {
    let pendingCount = 0, runningCount = 0, unreadCount = 0, recentIdleCount = 0, latestUpdatedAt = 0;
    let hasActiveId = false;
    for (const c of p.chats) {
      const ts = Number(c?.updatedAt || 0);
      if (ts > latestUpdatedAt) latestUpdatedAt = ts;
      if (activeId && c?.id === activeId) hasActiveId = true;
      const kind = c?.status?.kind;
      if (kind === 'pending') pendingCount += 1;
      else if (kind === 'running') runningCount += 1;
      else if (kind === 'unread') unreadCount += 1; else if (isRecent(c)) recentIdleCount += 1;
    }
    const maxForProj = Math.min(p.chats.length, perCap), urgentCount = pendingCount + runningCount;
    return {
      id: p.id, displayIdx, maxForProj, pendingCount, urgentCount, hasActiveId, unreadCount, recentIdleCount,
      attentionCount: urgentCount + unreadCount,
      recentTotal: Math.min(maxForProj, urgentCount + unreadCount + recentIdleCount),
      latestUpdatedAt,
      activityScore: pendingCount * 100 + runningCount * 60 + unreadCount * 35 + recentIdleCount * 10,
    };
  });

  const byUrgency = profiles.slice().sort(
    (a, b) =>
      (b.pendingCount > 0 ? 1 : 0) - (a.pendingCount > 0 ? 1 : 0) || b.urgentCount - a.urgentCount ||
      b.unreadCount - a.unreadCount ||
      b.latestUpdatedAt - a.latestUpdatedAt ||
      a.displayIdx - b.displayIdx
  );
  const byActivity = profiles.slice().sort(
    (a, b) => b.activityScore - a.activityScore || b.latestUpdatedAt - a.latestUpdatedAt || a.displayIdx - b.displayIdx
  );
  const byRecency = profiles.slice().sort((a, b) => b.latestUpdatedAt - a.latestUpdatedAt || a.displayIdx - b.displayIdx);
  let used = 0;
  const grantOne = (ordered, pred, bounded = true) => {
    for (const p of ordered) {
      if (bounded && used >= totCap) break;
      if (pred(p) && !(allocMap.get(p.id) || 0)) { allocMap.set(p.id, 1); used += 1; }
    }
  };
  const roundRobinFill = (ordered, targetOf) => {
    while (used < totCap) {
      let progressed = false;
      for (const p of ordered) {
        if (used >= totCap) break;
        const cur = allocMap.get(p.id) || 0, target = Math.min(p.maxForProj, targetOf(p));
        if (cur < target) {
          allocMap.set(p.id, cur + 1);
          used += 1;
          progressed = true;
        }
      }
      if (!progressed) break;
    }
  };

  // Pass 1a/1b: mandatory floor + round-robin for pending/running chats.
  grantOne(byUrgency, (p) => p.urgentCount > 0, false);
  roundRobinFill(byUrgency, (p) => p.urgentCount);
  // Pass 2: unread chats by activity score.
  roundRobinFill(byActivity, (p) => p.urgentCount + p.unreadCount);
  // Pass 3a/3b: recently active (<=24h) projects before dormant ones.
  grantOne(byActivity, (p) => p.recentIdleCount > 0);
  roundRobinFill(byActivity, (p) => p.recentTotal);
  // Pass 4: baseline 1-row for remaining expanded dormant projects.
  grantOne(byRecency, () => true);
  // Pass 5a/5b: priority headroom for active/unread projects, then fair water-fill.
  roundRobinFill(byActivity, (p) => (p.attentionCount > 0 ? p.maxForProj : 0));
  roundRobinFill(byRecency, (p) => p.maxForProj);

  // Post-pass: guarantee visibility for `activeId` only when its project received 0 rows.
  if (activeId) {
    const activeProj = profiles.find((p) => p.hasActiveId);
    if (activeProj && !(allocMap.get(activeProj.id) || 0)) {
      if (used >= totCap && isFiniteNumber(totCap)) {
        const donor = profiles .filter((p) => p.id !== activeProj.id && (allocMap.get(p.id) || 0) > p.urgentCount)
          .sort(
            (a, b) =>
              a.activityScore - b.activityScore || a.latestUpdatedAt - b.latestUpdatedAt ||
              (allocMap.get(b.id) || 0) - (allocMap.get(a.id) || 0) ||
              b.displayIdx - a.displayIdx
          )[0];
        if (donor) { allocMap.set(donor.id, (allocMap.get(donor.id) || 0) - 1); used -= 1; }
      }
      allocMap.set(activeProj.id, 1);
      used += 1;
    }
  }
  return allocMap;
}

/**
 * Pure priority-weighted allocator for expanded sidebar projects.
 * Prioritizes pending, running (including subagent/command/timer/bg-wait), activeId, unread,
 * and recently active (<=24h) projects over dormant ones, falling back to fair water-filling
 * when projects have equal activity.
 */

export { summarizeChatStatuses, emptyStatus, selectVisibleChatsWithPriority, allocateExpandedProjects };

export const DEFAULT_MAX_PER_PROJECT = 4;
export const DEFAULT_MAX_TOTAL = 8;
export const DEFAULT_STANDALONE_LIMIT = 8;
export const DEFAULT_SORT_MODE = 'recent';
export const DEFAULT_SORT_COOLDOWN_SEC = 300;
export const VALID_SORT_MODES = new Set(['recent', 'fixed', 'name', 'usage']);
export const VALID_SORT_COOLDOWNS = new Set([0, 60, 300]);

export function sidebarCap(root, cap) {
  const limit = (v, fallback) => v != null && v !== '' && isFiniteNumber(Number(v))
    ? Math.max(0, Math.round(Number(v))) : fallback;
  return {
    enabled: cap ? cap.enabled !== false : readAttr(root, 'data-agy-sb-cap') !== '0',
    maxPerProject: limit(cap ? cap.maxPerProject : readAttr(root, 'data-agy-sb-cap-per'), DEFAULT_MAX_PER_PROJECT),
    maxTotal: limit(cap ? cap.maxTotal : readAttr(root, 'data-agy-sb-cap-total'), DEFAULT_MAX_TOTAL),
  };
}

export function computeSidebarProjectAllocation(
  projects,
  { maxPerProject = DEFAULT_MAX_PER_PROJECT, maxTotal = DEFAULT_MAX_TOTAL, activeId = '', nowSec } = {}
) {
  const list = asList(projects);
  const perCap = Number(maxPerProject) > 0 ? Math.floor(Number(maxPerProject)) : Infinity;
  const totCap = Number(maxTotal) > 0 ? Math.floor(Number(maxTotal)) : Infinity;
  const effectiveNowSec = isFiniteNumber(Number(nowSec)) && Number(nowSec) > 0 ? Math.floor(Number(nowSec)) : Math.floor(Date.now() / 1000);
  const hasChats = (p) => Boolean(p && !p.collapsed && isArray(p.chats) && p.chats.length > 0);
  const allocOpts = { perCap, totCap, activeId, nowSec: effectiveNowSec };
  const allocMap = allocateExpandedProjects(list.filter((p) => hasChats(p) && !p.expandedOverride), allocOpts);
  const compactAllocMap =
    list.some((p) => hasChats(p) && p.expandedOverride) && (perCap < Infinity || totCap < Infinity)
      ? allocateExpandedProjects(list.filter(hasChats), allocOpts)
      : null;
  let totalVisible = 0, totalChats = 0, hiddenTotal = 0, attentionTotal = 0, expandedOverrideCount = 0;
  const items = list.map((p) => {
    const chats = asList(p?.chats);
    totalChats += chats.length;
    const allStatus = summarizeChatStatuses(chats);
    attentionTotal += allStatus.pending + allStatus.running + allStatus.unread;
    if (!p || p.collapsed) {
      return { ...p, visibleChats: [], hiddenCount: 0, hiddenStatus: emptyStatus(), allStatus, canCollapseToCompact: false };
    }
    if (p.expandedOverride) {
      totalVisible += chats.length;
      const canCollapseToCompact = chats.length > (compactAllocMap ? compactAllocMap.get(p.id) || 0 : chats.length);
      if (canCollapseToCompact) expandedOverrideCount += 1;
      return { ...p, visibleChats: chats.slice(), hiddenCount: 0, hiddenStatus: emptyStatus(), allStatus, canCollapseToCompact };
    }
    const visibleChats = selectVisibleChatsWithPriority(chats, allocMap.get(p.id) || 0, activeId);
    const visibleIdSet = new Set(visibleChats.map((c) => c.id));
    const hiddenChats = chats.filter((c) => !visibleIdSet.has(c.id));
    totalVisible += visibleChats.length;
    hiddenTotal += hiddenChats.length;
    return { ...p, visibleChats, hiddenCount: hiddenChats.length, hiddenStatus: summarizeChatStatuses(hiddenChats), allStatus, canCollapseToCompact: false };
  });
  return { items, allocMap, totalVisible, totalChats, hiddenTotal, attentionTotal, expandedOverrideCount };
}

/**
 * Pure project ordering resolver with anti-jump cooldown snapshot for `recent` mode.
 */
export function resolveSidebarProjectOrder(projects, snapshot = null, opts = {}) {
  const list = isArray(projects) ? projects.slice() : [];
  const { sortMode, cooldownSec } = sidebarSort(opts.sortMode, opts.cooldownSec);
  const usageByProject = opts.usageByProject && typeof opts.usageByProject === 'object' ? opts.usageByProject : null;
  const nowMs = isFiniteNumber(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const forceRefresh = Boolean(opts.forceRefresh);
  const done = (ordered) => ({
    orderedProjects: ordered,
    nextSnapshot: { mode: sortMode, orderIds: ordered.map((p) => p.id), lastSortedAt: nowMs },
    didReorder: true, hasPendingDrift: false,
  });
  if (sortMode === 'fixed') return done(list.sort((a, b) => (a.origIdx ?? 0) - (b.origIdx ?? 0)));
  if (sortMode === 'name') {
    return done(list.sort((a, b) => asText(a.name).localeCompare(asText(b.name), 'zh-Hans-CN') || (a.origIdx ?? 0) - (b.origIdx ?? 0)));
  }
  if (sortMode === 'usage') {
    return done(list.sort((a, b) => (Number(usageByProject?.[b.id]?.totalTokens || 0) - Number(usageByProject?.[a.id]?.totalTokens || 0)) || (a.origIdx ?? 0) - (b.origIdx ?? 0)));
  }

  // `recent` mode with anti-jump order snapshot
  const fresh = list.sort((a, b) => ((b.chats?.[0]?.updatedAt || 0) - (a.chats?.[0]?.updatedAt || 0)) || (a.origIdx ?? 0) - (b.origIdx ?? 0));
  const freshIds = fresh.map((p) => p.id);
  const prevIds = asList(snapshot?.orderIds), prevSet = new Set(prevIds);
  const sameSet = snapshot?.mode === 'recent' && prevIds.length === freshIds.length && freshIds.every((id) => prevSet.has(id));
  const cooldownExpired = cooldownSec > 0 && isFiniteNumber(snapshot?.lastSortedAt) && nowMs - snapshot.lastSortedAt >= cooldownSec * 1000;
  if (forceRefresh || !sameSet || cooldownExpired) return done(fresh);
  const byId = new Map(fresh.map((p) => [p.id, p]));
  return {
    orderedProjects: prevIds.map((id) => byId.get(id)).filter(Boolean), nextSnapshot: snapshot, didReorder: false,
    hasPendingDrift: freshIds.join(',') !== prevIds.join(','),
  };
}

export function sidebarSort(mode, cooldown) {
  const value = Math.round(Number(cooldown ?? DEFAULT_SORT_COOLDOWN_SEC));
  return {
    sortMode: VALID_SORT_MODES.has(mode) ? mode : DEFAULT_SORT_MODE,
    cooldownSec: VALID_SORT_COOLDOWNS.has(value) ? value : DEFAULT_SORT_COOLDOWN_SEC,
  };
}
