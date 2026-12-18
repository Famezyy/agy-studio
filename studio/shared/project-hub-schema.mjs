import { validateProjectHubPrefs } from './prefs-schema.mjs';

// The studio preference contract owns validation so daemon and browser reads
// use the same canonical keys and limits as interactive mutations.
export {
  canonicalInstanceKey, parseInstanceKey, isValidInstanceKey, DEFAULT_PROJECT_HUB,
  sanitizeProjectHubPrefs, validateProjectHubPrefs,
} from './prefs-schema.mjs';

function changeCategories(prefs, scope, keys, value) {
  const categories = prefs.categories.filter(item => item.scope !== scope || !keys.has(item.key));
  if (value !== null) for (const key of keys) categories.push({ scope, key, value });
  const next = validateProjectHubPrefs({ ...prefs, rev: prefs.rev + 1, categories });
  if (!next) throw new RangeError('invalid_project_hub');
  return next;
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
