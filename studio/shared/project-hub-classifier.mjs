import { canonicalInstanceKey, DEFAULT_PROJECT_HUB } from './project-hub-schema.mjs';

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
  const index = { prefs, members: new Map(), group: new Map(), instance: new Map(), series: new Map(), hints: new Map() };
  for (const { id, members } of prefs.groups) for (const key of members) index.members.set(key, id);
  for (const item of prefs.categories) index[item.scope].set(item.key, item);
  for (const project of snapshot?.projects || []) {
    const repeated = new Map();
    for (const chat of project.chats) {
      if (chat.offlineCache) continue;
      const key = projectHubSeriesKey(chat);
      if (!key || explicit(index, instanceOf(chat), key)) continue;
      if (!repeated.has(key)) repeated.set(key, new Set());
      repeated.get(key).add(chat.id);
    }
    const scheduled = /(?:^|[-_])(?:daily|cron|triage|radar|review)(?:[-_]|$)/i.test(project.name);
    for (const [key, ids] of repeated) {
      if (ids.size < (scheduled ? 2 : 3)) continue;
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
  const override = explicit(index, instanceOf(chat), key);
  const hint = index.hints.get(key);
  return {
    visibility: override?.value || (hint ? 'routine' : 'core'),
    origin: override ? 'user' : hint ? 'inferred' : 'default',
    executionKind: hint || override?.scope === 'series' ? 'recurring' : 'unknown',
    confidence: override ? 1 : hint ? 0.8 : 0,
    reasonCodes: override ? ['category_' + override.scope] : hint?.reasonCodes || [],
  };
}

// Suggestions alone never hide work or suppress a report.
export function isCoreProjectChat(chat, snapshot, projectHubPrefs) {
  if (!chat || chat.offlineCache || !instanceOf(chat)) return false;
  if (!projectHubPrefs?.categories?.length) return true;
  const result = classifyHubConversation(chat, { snapshot, projectHubPrefs });
  return result.origin !== 'user' || result.visibility === 'core';
}
