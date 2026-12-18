/**
 * Scoped New-Chat Model Defaults.
 *
 * Automatically applies separate default models for new chats started inside a
 * Project vs. standalone (outside-of-project) drafts on `/`, while never
 * fighting manual user picks within the same draft or touching `/c/...` chats.
 */
import { asList, asText, isArray, isCallable, isRecord, isString, lowerText, trimText } from '../core/env.mjs';
import { DEFAULT_STUDIO_PREFS, parseNewChatModelPref, sanitizeNewChatModelPref } from '../../studio/shared/prefs-schema.mjs';

const EFFORT_LABEL_RE = /^(.*?)\s*\((Low|Medium|High|XHigh|Extra|Max)\)\s*$/i;
const EFFORT_NORM = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  med: 'Medium',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  extra: 'XHigh',
  'extra-high': 'XHigh',
  'extra high': 'XHigh',
  max: 'Max',
};

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null || Object.getPrototypeOf(proto) === null;
}

function normalizeRoutePathname(pathname) {
  const raw = trimText(pathname);
  if (!raw) return '/';
  const stripped = raw.replace(/\/+$/, '');
  return stripped || '/';
}

function extractUrlProject(search) {
  if (!search) return '';
  if (isString(search)) {
    const trimmed = search.trim();
    if (!trimmed) return '';
    try {
      const qs = trimmed.startsWith('?') ? trimmed.slice(1) : trimmed;
      return trimText(new URLSearchParams(qs).get('project'));
    } catch {
      return '';
    }
  }
  if (isCallable(search.get)) {
    try {
      return trimText(search.get('project'));
    } catch {
      return '';
    }
  }
  if (isRecord(search) && 'project' in search) {
    return trimText(search.project);
  }
  return '';
}

export function resolveNewChatScope({ pathname, search, resourceSelector } = {}) {
  if (normalizeRoutePathname(pathname) !== '/') return null;

  const urlProject = extractUrlProject(search);
  if (urlProject) {
    if (urlProject === 'outside-of-project') {
      return { scope: 'standalone', projectId: '' };
    }
    return { scope: 'project', projectId: urlProject };
  }

  if (!isPlainObject(resourceSelector)) return null;

  if (resourceSelector.isPseudoProjectSelected === true || resourceSelector.isMagicWorkspaceSelected === true) {
    return { scope: 'standalone', projectId: '' };
  }
  if (
    resourceSelector.lastLocalSelection &&
    typeof resourceSelector.lastLocalSelection === 'object' &&
    resourceSelector.lastLocalSelection.kind &&
    resourceSelector.lastLocalSelection.kind !== 'project'
  ) {
    return { scope: 'standalone', projectId: '' };
  }
  const lastProjectId = resourceSelector.lastSelectedProjectId ? trimText(String(resourceSelector.lastSelectedProjectId)) : '';
  if (lastProjectId && lastProjectId !== 'outside-of-project') {
    return { scope: 'project', projectId: lastProjectId };
  }
  return { scope: 'standalone', projectId: '' };
}

function isUsableOption(o) {
  return Boolean(o && !o.disabled && !o.isDisabled && o.isAvailable !== false && trimText(o.label));
}

function fallbackIsOrchestratorModelOpt(opt) {
  if (!opt) return false;
  const id = isString(opt.modelId) ? opt.modelId : '';
  if (id === 'gemini-pro-coordinator' || id === 'gemini-pro-orchestrator' || id.startsWith('gemini-pro-orchestrator-')) {
    return true;
  }
  return /orchestrator|编排器/i.test(asText(opt.label));
}

function fallbackParseModelLabelEffort(rawLabel) {
  const normalizedLabel = asText(rawLabel)
    .replace(/编排器\s*\(([^)]+)\)/g, 'Orchestrator ($1)')
    .replace(/\s*\(Extra High\)\s*$/i, ' (XHigh)');
  const m = normalizedLabel.match(EFFORT_LABEL_RE);
  const baseName = m ? m[1].trim() : normalizedLabel.trim();
  const effort = m ? EFFORT_NORM[m[2].toLowerCase()] || m[2] : null;
  return { baseName, effort };
}

function normalizeEffort(raw) {
  const key = lowerText(raw).replace(/\s+/g, ' ');
  return (key && EFFORT_NORM[key]) || null;
}

function normalizeLabelForMatch(raw) {
  return trimText(raw)
    .replace(/\s+/g, ' ')
    .replace(/编排器\s*\(([^)]+)\)/g, 'Orchestrator ($1)')
    .replace(/\(\s*(?:extra\s+high|extra|xhigh)\s*\)/gi, '(XHigh)')
    .toLowerCase();
}

function tokenizeBase(raw) {
  return lowerText(raw).split(/[^a-z0-9]+/).filter(Boolean);
}

function tokensEqual(a, b) {
  if (a.length !== b.length || a.length === 0) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function extractBaseAndEffort(raw, parseEffortFn) {
  const text = trimText(raw);
  if (!text) return { tokens: [], effort: null };
  const parsed = isCallable(parseEffortFn) ? parseEffortFn(text) : fallbackParseModelLabelEffort(text);
  let base = trimText(parsed?.baseName || text);
  let effort = normalizeEffort(parsed?.effort);
  if (!effort) {
    const suffixMatch = base.match(/^(.*?)[\s_-]+(extra[\s_-]+high|xhigh|extra|medium|med|minimal|high|low|max|off)$/i);
    if (suffixMatch && trimText(suffixMatch[1])) {
      base = trimText(suffixMatch[1]);
      effort = normalizeEffort(suffixMatch[2].replace(/[_]+/g, '-'));
    }
  }
  return { tokens: tokenizeBase(base), effort };
}

function findMatchingOption(list, target, parseEffortFn) {
  const needle = trimText(target);
  if (!needle || !isArray(list) || !list.length) return null;
  const lowerNeedle = needle.toLowerCase();

  // 1. Exact modelId (case-insensitive)
  const byId = list.find((o) => lowerText(o?.modelId) === lowerNeedle);
  if (byId) return byId;

  // 2. Exact label (case-insensitive)
  const byLabel = list.find((o) => lowerText(o?.label) === lowerNeedle);
  if (byLabel) return byLabel;

  // 3. Normalized label (Extra High / Extra <-> XHigh)
  const normNeedle = normalizeLabelForMatch(needle);
  const byNormLabel = list.find((o) => normalizeLabelForMatch(o?.label) === normNeedle);
  if (byNormLabel) return byNormLabel;

  // 4. Token + effort fallback
  const targetParsed = extractBaseAndEffort(needle, parseEffortFn);
  if (!targetParsed.tokens.length) return null;
  for (const o of list) {
    const labelParsed = extractBaseAndEffort(o?.label, parseEffortFn);
    if (tokensEqual(labelParsed.tokens, targetParsed.tokens) && labelParsed.effort === targetParsed.effort) {
      return o;
    }
    if (o?.modelId) {
      const idParsed = extractBaseAndEffort(o.modelId, parseEffortFn);
      if (tokensEqual(idParsed.tokens, targetParsed.tokens) && idParsed.effort === targetParsed.effort) {
        return o;
      }
    }
  }
  return null;
}

function matchStaticOrchestratorOption(orchOpts, target, parseEffortFn) {
  const cleanTarget = trimText(target);
  if (!cleanTarget) return null;
  if (cleanTarget.toLowerCase() === 'default') return orchOpts[0] || null;

  const direct = findMatchingOption(orchOpts, cleanTarget, parseEffortFn);
  if (direct) return direct;

  const targetTokens = new Set(tokenizeBase(cleanTarget));
  if (!targetTokens.size) return null;

  const genericTags = new Set(['orchestrator', 'coordinator', 'default', 'low', 'medium', 'high', 'xhigh', 'extra', 'max']);
  let bestOpt = null;
  let bestScore = 0;

  for (const opt of orchOpts) {
    const candidateTags = [];
    const labelParen = asText(opt?.label).match(/\(([^)]+)\)/);
    if (labelParen && labelParen[1]) candidateTags.push(labelParen[1]);
    const idSuffix = asText(opt?.modelId).match(/^gemini-pro-orchestrator-(.+)$/i);
    if (idSuffix && idSuffix[1]) candidateTags.push(idSuffix[1]);

    for (const rawTag of candidateTags) {
      const tagTokens = tokenizeBase(rawTag).filter((t) => !genericTags.has(t));
      if (!tagTokens.length) continue;
      if (tagTokens.every((t) => targetTokens.has(t)) && tagTokens.length > bestScore) {
        bestOpt = opt;
        bestScore = tagTokens.length;
      }
    }
  }
  return bestOpt;
}

export function resolveNewChatModelTarget(api, rawPref, modelApi = null) {
  const parsed = parseNewChatModelPref(rawPref);
  if (!parsed.enabled || !isRecord(api)) return null;

  const usable = asList(api.modelOptions).filter(isUsableOption).concat(asList(api.customModels).filter(isUsableOption));
  if (!usable.length) return null;

  const isOrch = isCallable(modelApi?.isOrchestratorModelOpt) ? modelApi.isOrchestratorModelOpt : fallbackIsOrchestratorModelOpt;
  const parseEffortFn = isCallable(modelApi?.parseModelLabelEffort) ? modelApi.parseModelLabelEffort : fallbackParseModelLabelEffort;

  if (parsed.orchestrator) {
    const orchOpts = usable.filter((o) => isOrch(o));
    if (!orchOpts.length) return null;

    const planners = asList(api.orchestratorPlanners).filter(isUsableOption);
    const hasDynamicOrch = Boolean(planners.length > 0 && api.orchestratorPick && isCallable(api.orchestratorPick.select));

    if (hasDynamicOrch) {
      const rootOpt = api.selectedModel && isOrch(api.selectedModel) && isUsableOption(api.selectedModel)
        ? api.selectedModel
        : orchOpts[0];
      let plannerOpt = null;
      if (parsed.target.toLowerCase() === 'default') {
        plannerOpt = api.orchestratorDefaultPlanner && isUsableOption(api.orchestratorDefaultPlanner)
          ? api.orchestratorDefaultPlanner
          : planners[0];
      } else {
        plannerOpt = findMatchingOption(planners, parsed.target, parseEffortFn);
      }
      if (!plannerOpt) return null;
      return { opt: rootOpt, plannerOpt, orchestrator: true };
    }

    const matchedOrch = matchStaticOrchestratorOption(orchOpts, parsed.target, parseEffortFn);
    if (!matchedOrch) return null;
    return { opt: matchedOrch, plannerOpt: null, orchestrator: true };
  }

  const nonOrch = usable.filter((o) => !isOrch(o));
  const matched = findMatchingOption(nonOrch, parsed.target, parseEffortFn);
  if (!matched) return null;
  return { opt: matched, plannerOpt: null, orchestrator: false };
}

function sameOption(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.value !== undefined && b.value !== undefined && a.value === b.value) return true;
  const aId = lowerText(a.modelId);
  const bId = lowerText(b.modelId);
  if (aId && bId && aId === bId) return true;
  const aLabel = lowerText(a.label);
  const bLabel = lowerText(b.label);
  if (aLabel && bLabel && aLabel === bLabel) return true;
  return false;
}

export function isTargetAlreadySelected(api, resolved, modelApi = null) {
  if (!isRecord(api) || !isRecord(resolved) || !resolved.opt) return false;
  if (!sameOption(api.selectedModel, resolved.opt)) return false;
  if (resolved.orchestrator && resolved.plannerOpt) {
    const planners = asList(api.orchestratorPlanners).filter(isUsableOption);
    const activePlanner = isCallable(modelApi?.resolveActiveOrchestratorPlanner)
      ? modelApi.resolveActiveOrchestratorPlanner(api, planners)
      : null;
    if (activePlanner) return sameOption(activePlanner, resolved.plannerOpt);

    const pickModel = api.orchestratorPick?.model;
    if (pickModel !== undefined && pickModel !== null && pickModel !== 0 && pickModel !== '') {
      if (isRecord(pickModel)) return sameOption(pickModel, resolved.plannerOpt);
      if (resolved.plannerOpt.value !== undefined && pickModel === resolved.plannerOpt.value) return true;
      const pickedOpt = planners.find(
        (p) => (p.value !== undefined && p.value === pickModel) || lowerText(p.modelId) === lowerText(pickModel)
      );
      return pickedOpt ? sameOption(pickedOpt, resolved.plannerOpt) : false;
    }
    if (api.orchestratorDefaultPlanner) {
      return sameOption(api.orchestratorDefaultPlanner, resolved.plannerOpt);
    }
    return false;
  }
  return true;
}

export function createNewChatDefaultsRuntime({ rt, studioPrefs, modelApi, getLocation, getStore, onApplied } = {}) {
  let disposed = false;
  let applying = false;
  let wasOnHome = false;
  let visitSeq = 0;
  let appliedDraftKey = '';
  let missedCatalogSig = '';
  let pendingDraftKey = '';
  let pendingBaselineSig = '';
  let subscribedStore = null;
  let unsubStore = null;
  let unsubPrefs = null;

  function readSelectionSig(store, api) {
    // Prefer authoritative Redux modelSelection over synthesized Redux-fallback selectedModel
    // so catalog hydration matching a previously stored model never looks like a manual pick.
    if (store && isCallable(store.getState)) {
      try {
        const ms = store.getState()?.modelSelection;
        const def = ms?.default;
        if (isRecord(def) && def.model !== undefined && def.model !== null) {
          const customKey = def.customLabel ? `:${def.customLabel}` : '';
          const orchDraft = ms?.orchestratorByConversation?.[''];
          const orchKey = orchDraft !== undefined && orchDraft !== null && orchDraft !== '' ? String(orchDraft) : '0';
          return `${String(def.model)}${customKey}|${orchKey}`;
        }
      } catch {}
    }
    if (api && !api.isReduxFallback && isRecord(api.selectedModel)) {
      const sel = api.selectedModel;
      const modelKey = sel.value !== undefined && sel.value !== null ? String(sel.value) : lowerText(sel.modelId || sel.label);
      if (modelKey) {
        const customKey = sel.customLabel ? `:${sel.customLabel}` : '';
        const pickVal = api.orchestratorPick?.model;
        const orchKey = pickVal !== undefined && pickVal !== null && pickVal !== '' ? String(pickVal) : '0';
        return `${modelKey}${customKey}|${orchKey}`;
      }
    }
    return '';
  }

  function buildCatalogSig(api) {
    const optSig = (o) => `${o?.value ?? ''}:${lowerText(o?.modelId)}:${trimText(o?.label)}:${o?.customLabel || ''}`;
    const usableOpts = asList(api?.modelOptions).filter(isUsableOption).map(optSig).join('|');
    const usableCustom = asList(api?.customModels).filter(isUsableOption).map(optSig).join('|');
    const usablePlanners = asList(api?.orchestratorPlanners).filter(isUsableOption).map(optSig).join('|');
    const hasDynPick = isCallable(api?.orchestratorPick?.select) ? '1' : '0';
    const defPlanner = api?.orchestratorDefaultPlanner ? optSig(api.orchestratorDefaultPlanner) : '';
    return `${usableOpts}#${usableCustom}#${usablePlanners}#${hasDynPick}#${defPlanner}`;
  }

  function resolveLocation(snapshot) {
    if (isCallable(getLocation)) {
      try {
        const loc = getLocation();
        if (isRecord(loc)) {
          return { pathname: asText(loc.pathname), search: loc.search ?? '' };
        }
      } catch {}
    }
    if (isRecord(snapshot) && ('pathname' in snapshot || 'search' in snapshot)) {
      return { pathname: asText(snapshot.pathname), search: snapshot.search ?? '' };
    }
    if (typeof location !== 'undefined' && location) {
      return { pathname: asText(location.pathname), search: asText(location.search) };
    }
    return { pathname: '', search: '' };
  }

  function resolveStore() {
    if (isCallable(getStore)) {
      try { return getStore() || null; } catch { return null; }
    }
    try {
      const resolver = rt?.projects?.resolveProjectsStoreAndBindings;
      const resolved = isCallable(resolver) ? resolver() : null;
      return resolved?.store || null;
    } catch {
      return null;
    }
  }

  function ensureStoreSubscription(store) {
    if (disposed || !store || !isCallable(store.subscribe)) return;
    if (subscribedStore === store) return;
    if (unsubStore) {
      try { unsubStore(); } catch {}
      unsubStore = null;
    }
    subscribedStore = store;
    try {
      const unsub = store.subscribe(() => {
        if (!disposed) sync();
      });
      if (isCallable(unsub)) unsubStore = unsub;
    } catch {
      subscribedStore = null;
    }
  }

  function readPrefValue(scope) {
    const prefs = (isCallable(studioPrefs?.get) ? studioPrefs.get() : null) || DEFAULT_STUDIO_PREFS;
    const key = scope === 'project' ? 'newChatProjectModel' : 'newChatStandaloneModel';
    const raw = isRecord(prefs) && key in prefs ? prefs[key] : DEFAULT_STUDIO_PREFS[key];
    return sanitizeNewChatModelPref(raw, '');
  }

  function sync(locationHint = null) {
    if (disposed || applying) return false;

    const store = resolveStore();
    if (store) ensureStoreSubscription(store);

    const loc = resolveLocation(locationHint);
    const isHome = normalizeRoutePathname(loc.pathname) === '/';
    if (!isHome) {
      wasOnHome = false;
      appliedDraftKey = '';
      missedCatalogSig = '';
      pendingDraftKey = '';
      pendingBaselineSig = '';
      return false;
    }

    if (!wasOnHome) {
      wasOnHome = true;
      visitSeq += 1;
    }

    let resourceSelector = null;
    if (store && isCallable(store.getState)) {
      try {
        resourceSelector = store.getState()?.newConvoResourceSelector ?? null;
      } catch {}
    }

    const scopeInfo = resolveNewChatScope({
      pathname: loc.pathname,
      search: loc.search,
      resourceSelector,
    });
    if (!scopeInfo) return false;

    const prefVal = readPrefValue(scopeInfo.scope);
    const draftKey = `${visitSeq}|${scopeInfo.scope}|${scopeInfo.projectId}|${prefVal}`;
    if (draftKey === appliedDraftKey) return false;

    if (!prefVal) {
      appliedDraftKey = draftKey;
      missedCatalogSig = '';
      pendingDraftKey = '';
      pendingBaselineSig = '';
      return false;
    }

    const api = modelApi?.discoverModelSelectorApi?.();
    const curSelectionSig = readSelectionSig(store, api);
    if (pendingDraftKey !== draftKey) {
      pendingDraftKey = draftKey;
      pendingBaselineSig = curSelectionSig;
    } else if (curSelectionSig) {
      if (!pendingBaselineSig) {
        pendingBaselineSig = curSelectionSig;
      } else if (curSelectionSig !== pendingBaselineSig) {
        // Explicit manual or Handoff selection occurred while default was pending; cancel retries for this draft.
        appliedDraftKey = draftKey;
        missedCatalogSig = '';
        pendingDraftKey = '';
        pendingBaselineSig = '';
        return false;
      }
    }

    if (!api || !isArray(api.modelOptions) || api.modelOptions.length === 0) {
      return false;
    }

    const catalogSig = buildCatalogSig(api);
    const missKey = `${draftKey}::${catalogSig}`;
    if (missedCatalogSig === missKey) return false;

    const resolved = resolveNewChatModelTarget(api, prefVal, modelApi);
    if (!resolved) {
      missedCatalogSig = missKey;
      return false;
    }

    let didApply = false;
    applying = true;
    try {
      if (!isTargetAlreadySelected(api, resolved, modelApi)) {
        modelApi?.applyModelSelectionOption?.(api, resolved.opt, resolved.plannerOpt);
        didApply = true;
      }
      appliedDraftKey = draftKey;
      missedCatalogSig = '';
      pendingDraftKey = '';
      pendingBaselineSig = '';
    } finally {
      applying = false;
    }

    if (didApply && isCallable(onApplied)) {
      try {
        onApplied({
          scope: scopeInfo.scope,
          projectId: scopeInfo.projectId,
          pref: prefVal,
          resolved,
          draftKey,
        });
      } catch {}
    }
    return didApply;
  }

  if (isCallable(studioPrefs?.subscribe)) {
    try {
      const unsub = studioPrefs.subscribe(() => {
        if (!disposed) sync();
      });
      if (isCallable(unsub)) unsubPrefs = unsub;
    } catch {}
  }

  function read(snapshot) {
    if (disposed) return null;
    return resolveLocation(snapshot);
  }

  function write(snapshot, plan) {
    if (disposed) return;
    sync(plan || snapshot);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (unsubStore) {
      try { unsubStore(); } catch {}
      unsubStore = null;
    }
    subscribedStore = null;
    if (unsubPrefs) {
      try { unsubPrefs(); } catch {}
      unsubPrefs = null;
    }
    wasOnHome = false;
    appliedDraftKey = '';
    missedCatalogSig = '';
    pendingDraftKey = '';
    pendingBaselineSig = '';
  }

  return {
    topics: ['route', 'composer', 'prefs'],
    read,
    write,
    sync,
    dispose,
  };
}
