import { canonicalInstanceKey, DEFAULT_PROJECT_HUB } from './project-hub-schema.mjs';

export const REPORT_WINDOW_SEC = 24 * 3600;
const SCHEDULED_PROJECT_RE = /(?:^|[-_])(?:daily|cron|triage|radar|review|premarket|brief|automation|digest|monitor|check)(?:[-_]|$)/i;

export function isFreshReportChat(chat, nowSec = Date.now() / 1000) {
  return chat?.lastSec > 0 && nowSec - chat.lastSec <= REPORT_WINDOW_SEC;
}

function isSmokeOrEvalNoise(chat, repeated = false) {
  const title = chat.title?.trim() || '';
  return /^reply with exactly\b/i.test(title) ||
    (/^you are a (?:senior |expert |helpful |staff )?/i.test(title) &&
      (repeated || /\b(?:smoke|eval|evaluation)\b/i.test(title)));
}

function instanceOf(chat) {
  return chat.projectInstanceKey || canonicalInstanceKey(
    chat.remoteHostId ? 'rc~' + chat.remoteHostId : 'local', chat.projectId
  );
}

export function projectHubSeriesKey(chat) {
  const instance = instanceOf(chat);
  if (!instance || !chat.title || chat.title === chat.id) return '';
  const title = chat.title.normalize('NFKC').toLowerCase()
    .replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:t\d\d:\d\d(?::\d\d)?z?)?\b/g, ' ')
    .replace(/\b\d{1,2}:\d\d(?::\d\d)?\b|#\d+\b/g, ' ')
    .replace(/[\s\p{P}]+/gu, ' ').trim();
  return title ? JSON.stringify([instance, title]) : '';
}

function explicit(index, instance, key) {
  return index.series.get(key) || index.instance.get(instance) || index.group.get(index.members.get(instance));
}

// Projections and preference snapshots are replaced atomically. Index each pair
// once so checking every unread chat doesn't rescan all conversations.
const cache = new WeakMap();
function indexFor(snapshot, prefs = DEFAULT_PROJECT_HUB) {
  const previous = snapshot && cache.get(snapshot);
  if (previous?.prefs === prefs) return previous;
  const index = {
    prefs, members: new Map(), group: new Map(), instance: new Map(), series: new Map(),
    hints: new Map(), scheduled: new Set(), repeatedTitles: new Set(),
  };
  for (const { id, members } of prefs.groups || []) for (const key of members) index.members.set(key, id);
  for (const item of prefs.categories || []) index[item.scope].set(item.key, item);
  for (const project of snapshot?.projects || []) {
    const repeated = new Map();
    const scheduled = SCHEDULED_PROJECT_RE.test(project.name);
    let liveCount = 0;
    for (const chat of project.chats || []) {
      if (chat.offlineCache || chat.statusKind === 'offline') continue;
      liveCount++;
      if (scheduled && liveCount === 2) index.scheduled.add(project.instanceKey || instanceOf(chat));
      const key = projectHubSeriesKey(chat);
      if (!key || explicit(index, instanceOf(chat), key)) continue;
      if (!repeated.has(key)) repeated.set(key, new Set());
      repeated.get(key).add(chat.id);
    }
    for (const [key, ids] of repeated) {
      if (ids.size < 2) continue;
      index.repeatedTitles.add(key);
      if (!scheduled && ids.size < 3) continue;
      const reasonCodes = ['repeated_title'];
      if (scheduled) reasonCodes.push('recurring_project');
      index.hints.set(key, { key, projectInstanceKey: project.instanceKey, chatIds: [...ids], count: ids.size, reasonCodes });
    }
  }
  if (snapshot) cache.set(snapshot, index);
  return index;
}

export function detectRecurringRoutineSeries(snapshot, projectHubPrefs) {
  return [...indexFor(snapshot, projectHubPrefs).hints.values()];
}

export function classifyHubConversation(chat, { snapshot, projectHubPrefs } = {}) {
  const index = indexFor(snapshot, projectHubPrefs);
  const key = projectHubSeriesKey(chat);
  const instance = instanceOf(chat);
  const override = explicit(index, instance, key);
  if (override) {
    return {
      visibility: override.value, origin: 'user', executionKind: override.scope === 'series' ? 'recurring' : 'unknown',
      confidence: 1, reasonCodes: ['category_' + override.scope],
    };
  }
  if (isSmokeOrEvalNoise(chat, index.repeatedTitles.has(key))) {
    return {
      visibility: 'routine', origin: 'inferred', executionKind: 'eval_or_smoke',
      confidence: 0.85, reasonCodes: ['smoke_or_eval'],
    };
  }
  const reasons = index.scheduled.has(instance) ? ['recurring_project'] : index.hints.get(key)?.reasonCodes;
  return {
    visibility: reasons ? 'routine' : 'core', origin: reasons ? 'inferred' : 'default',
    executionKind: reasons ? 'recurring' : 'unknown', confidence: reasons ? 0.8 : 0, reasonCodes: reasons || [],
  };
}

export function isCoreProjectChat(chat, snapshot, projectHubPrefs) {
  if (!chat || chat.offlineCache || !instanceOf(chat)) return false;
  return classifyHubConversation(chat, { snapshot, projectHubPrefs }).visibility === 'core';
}
