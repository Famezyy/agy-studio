import { validateProjectHubPrefs } from './prefs-schema.mjs';

// The studio preference contract owns validation so daemon and browser reads
// use the same canonical keys and limits as interactive mutations.
export {
  canonicalInstanceKey, parseInstanceKey, isValidInstanceKey, DEFAULT_PROJECT_HUB,
  sanitizeProjectHubPrefs, validateProjectHubPrefs,
} from './prefs-schema.mjs';

function revise(prefs, patch) {
  const next = validateProjectHubPrefs({ ...prefs, ...patch, rev: prefs.rev + 1 });
  if (!next) throw new RangeError('invalid_project_hub');
  return next;
}

export function setProjectHubSynthesis(prefs, synthesis) {
  return revise(prefs, { synthesis });
}

export function linkProjectHubInstances(prefs, members) {
  const id = 'group-' + crypto.randomUUID();
  return revise(prefs, { groups: [...prefs.groups, { id, members }] });
}

export function unlinkProjectHubGroup(prefs, groupId) {
  return revise(prefs, {
    groups: prefs.groups.filter(group => group.id !== groupId),
    categories: prefs.categories.filter(c => c.scope !== 'group' || c.key !== groupId),
  });
}

function changeCategories(prefs, scope, keys, value) {
  const categories = prefs.categories.filter(item => item.scope !== scope || !keys.has(item.key));
  if (value !== null) for (const key of keys) categories.push({ scope, key, value });
  return revise(prefs, { categories });
}

export function setProjectHubCategory(prefs, scope, key, value) {
  return changeCategories(prefs, scope, new Set([key]), value);
}

export function clearProjectHubCategory(prefs, scope, key) {
  return changeCategories(prefs, scope, new Set([key]), null);
}

export function bulkCategorizeRoutineSeries(prefs, series) {
  const keys = new Set(series.map(item => typeof item === 'string' ? item : item.key));
  return changeCategories(prefs, 'series', keys, 'routine');
}
