/**
 * Studio and base UI preferences use the daemon's studio-prefs.json snapshot.
 * Host settings continue to use Antigravity's native prefStore.
 */
import { rpcReady } from '../core/ui-helpers.mjs';
import { setAttr, bindEvent, pageElements, reactFiberKey, readAttr, unbindEvent, writeAttr, ATTR_AG_CJK_SCALE, EVENT_SIDEBAR_CAP_PREFS_CHANGED, SEL_BUTTON_MODEL_SELECTOR_TRIGGER } from '../core/dom.mjs';
import {
  findHostProvider, isPrefStore, asList, asText, isArray, isCallable, isFiniteNumber, isNumeric, isRecord, isString,
} from '../core/env.mjs';
import {
  DEFAULT_STUDIO_PREFS, buildAutonomyProfilePatch, resolveAutonomyProfileState, sanitizeStudioPrefs,
} from '../shared/prefs-schema.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';

export function createStudioPrefsRuntime({ initialPrefs, defaultPrefs, effortEffects, cfgMods, pendingHostSeed, desktop, onQuotaDisplayChange } = {}) {
  const HOST_SEED_APPLIED_KEY = 'agy_host_seed_applied_v1';
  const MODEL_CATALOG_CACHE_KEY = 'agy_studio_model_catalog_v1';
  const EFFORT_EVENT = 'agy-capsule:effort-bar';

  const DEFAULTS = Object.assign({}, DEFAULT_STUDIO_PREFS, defaultPrefs || {});
  const sanitizeLocal = (raw) => sanitizeStudioPrefs(raw, DEFAULTS);
  const EFFORT_LOCAL_TO_PREF = {
    theme: 'effortTheme', geminiTheme: 'geminiTheme', claudeTheme: 'claudeTheme', codexTheme: 'codexTheme',
    ticks: 'effortTicks', orchestratorMode: 'orchestratorMode', orchestrator3dStyle: 'orchestrator3dStyle',
    orchestratorIcon: 'orchestratorIcon', motion: 'motionLevel',
  };
  const EFFORT_KEYS = Object.values(EFFORT_LOCAL_TO_PREF);
  const BASE_MODULE_DEFAULTS = {
    i18n: false, claudeUxStepUnfold: true, claudeUxCodeFold: true, claudeUxHideSidebarProjects: false,
    claudeUxContextRing: true, claudeUxProjects: true, claudeUxCustomizations: true,
  };
  let disposed = false;
  let applyingSidecar = false;
  let saveTimer = 0;
  let retryTimer = 0;
  let hostSeedTimer = 0;
  let cachedHostPrefStore = null;
  let toastListenersBound = false;
  const listeners = new Set();

  function cloneJson(v) { try { return JSON.parse(JSON.stringify(v)); } catch { return v; } }

  function applyDomEffects(cur) {
    const docRoot = typeof document === 'object' ? document.documentElement : null;
    if (!docRoot) return;
    const apply = (name, value) => setAttr(docRoot, 'data-agy-' + name, value);
    apply('show-thinking', cur.hideThinkingProse === false ? '1' : null);
    apply('collapse-tool-details', cur.collapseToolDetails === false ? '0' : null);
    apply('quarantine-eos-leaks', cur.quarantineEosLeaks === false ? '0' : null);
    apply('motion', cur.motionLevel || 'full');
    const sidebar = {
      cap: cur.sidebarProjectCapEnabled !== false ? '1' : '0',
      'cap-per': cur.sidebarProjectMaxPerProject ?? 4,
      'cap-total': cur.sidebarProjectMaxTotal ?? 8,
      sort: cur.sidebarProjectSortMode || 'recent',
      'sort-cd': cur.sidebarProjectSortCooldownSec ?? 300,
    };
    let changed = false;
    for (const [key, value] of Object.entries(sidebar)) {
      if (apply('sb-' + key, value)) changed = true;
    }
    if (changed) {
      if (typeof window === 'object' && isCallable(window?.dispatchEvent)) {
        try {
          const Ctor = window.CustomEvent || (typeof CustomEvent === 'function' ? CustomEvent : null);
          if (Ctor) window.dispatchEvent(new Ctor(EVENT_SIDEBAR_CAP_PREFS_CHANGED));
        } catch {}
      }
    }
    const quotaDisplayMode = cur.quotaDisplayMode === 'remaining' ? 'remaining' : 'used';
    if (apply('quota-display', quotaDisplayMode)) { onQuotaDisplayChange?.(quotaDisplayMode); }
  }

  function deriveSidecarMotion(motionLevel) {
    return motionLevel === 'reduced' || motionLevel === 'off' ? 'fast' : 'full';
  }

  function pushSidecarPrefs(cur) {
    if (!isCallable(effortEffects)) return;
    applyingSidecar = true;
    try {
      const sidecarPrefs =
        cur && typeof cur === 'object' ? { ...cur, effortMotion: deriveSidecarMotion(cur.motionLevel) } : cur;
      effortEffects().applySidecarPrefs(sidecarPrefs, window);
    } catch {} finally { applyingSidecar = false; }
  }

  let state = sanitizeLocal(initialPrefs || DEFAULTS);
  applyDomEffects(state);
  pushSidecarPrefs(state);

  function notify(reason = 'change') {
    const snap = cloneJson(state);
    for (const fn of Array.from(listeners)) {
      try { fn(snap, reason); } catch {}
    }
  }

  let saveSeq = 0;
  let localSeq = 0;
  let resetEpoch = 0;
  let pendingPatch = null;
  let pendingRetryPatch = null;
  let pendingRetryFull = false;

  function isPlainObject(v) {
    if (!isRecord(v) || isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null || Object.getPrototypeOf(proto) === null;
  }

  function mergePendingPatch(base, incoming) {
    const out = isPlainObject(base) ? Object.assign({}, base) : {};
    if (!isPlainObject(incoming)) return out;
    for (const [k, v] of Object.entries(incoming)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype' || v === undefined) continue;
      if (k === 'updatedAt' && isNumeric(out.updatedAt) && isNumeric(v)) {
        out.updatedAt = Math.max(out.updatedAt, v);
      } else if (isPlainObject(v) && isPlainObject(out[k])) { out[k] = mergePendingPatch(out[k], v); } else if (isPlainObject(v)) { out[k] = mergePendingPatch({}, v); } else if (isArray(v)) { out[k] = cloneJson(v); } else { out[k] = v; }
    }
    return out;
  }

  function cancelPendingSave() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = 0; }
    pendingPatch = null;
    pendingRetryPatch = null;
    pendingRetryFull = false;
  }

  function stripUiPrefsFields(obj) {
    if (!isRecord(obj)) return obj;
    const out = Object.assign({}, obj);
    delete out.uiModules;
    delete out.cjkFontScale;
    delete out.uiState;
    delete out.uiPrefsUpdatedAt;
    return out;
  }

  function applyConfirmedPrefs(res, seq, sentLocalSeq) {
    if (disposed || seq !== saveSeq || pendingPatch || sentLocalSeq !== localSeq) return;
    if (res && res.ok && res.prefs && typeof res.prefs === 'object') {
      const confirmed = sanitizeLocal(res.prefs);
      if (confirmed.updatedAt >= state.updatedAt) {
        const drifted =
          JSON.stringify(Object.assign({}, confirmed, { updatedAt: 0 })) !==
          JSON.stringify(Object.assign({}, state, { updatedAt: 0 }));
        state = confirmed;
        if (drifted) {
          applyDomEffects(state);
          pushSidecarPrefs(state);
          notify('daemon-confirm');
        }
      }
    }
  }

  function sendSaveRpc(payload, seq = ++saveSeq, sentLocalSeq = localSeq) {
    if (disposed || !rpcReady()) return;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = 0; }
    const sentEpoch = resetEpoch;
    const isPatchPayload = Boolean(payload && typeof payload === 'object' && !payload.replace && !payload.reset);
    desktopRpc.studio.prefs
      .save(payload)
      .then((res) => {
        if (disposed) return;
        if (res?.error === 'unknown_action') return;
        if (!res || !res.ok) {
          if (seq !== saveSeq || pendingPatch) {
            if (sentEpoch === resetEpoch) {
              if (isPatchPayload && pendingPatch) { pendingPatch = mergePendingPatch(payload, pendingPatch); } else if (!isPatchPayload) {
                pendingRetryFull = true;
                if (!pendingPatch && !saveTimer) { scheduleDaemonSave({}, true); }
              }
            }
            return;
          }
          if (sentEpoch === resetEpoch) {
            if (isPatchPayload) { pendingRetryPatch = payload; } else { pendingRetryFull = true; }
          }
          if (retryTimer) clearTimeout(retryTimer);
          retryTimer = setTimeout(() => {
            retryTimer = 0;
            if (!disposed && seq === saveSeq && !pendingPatch && rpcReady()) {
              pendingRetryPatch = null;
              pendingRetryFull = false;
              const retryPayload = isPatchPayload
                ? payload
                : { replace: true, prefs: stripUiPrefsFields(state), updatedAt: state.updatedAt };
              desktopRpc.studio.prefs.save(retryPayload).then((retryRes) => {
                if (disposed) return;
                if (!retryRes || !retryRes.ok) {
                  if (sentEpoch === resetEpoch) {
                    if (isPatchPayload) pendingRetryPatch = mergePendingPatch(retryPayload, pendingRetryPatch || {});
                    else pendingRetryFull = true;
                  }
                  return;
                }
                applyConfirmedPrefs(retryRes, seq, sentLocalSeq);
              });
            }
          }, 450);
          return;
        }
        if (seq !== saveSeq) return;
        pendingRetryPatch = null;
        pendingRetryFull = false;
        applyConfirmedPrefs(res, seq, sentLocalSeq);
      });
  }

  function flushPendingSave(seq) {
    if (disposed || seq !== saveSeq || (!pendingPatch && !pendingRetryFull)) return;
    const payload = pendingRetryFull
      ? { replace: true, prefs: stripUiPrefsFields(state), updatedAt: state.updatedAt }
      : pendingPatch;
    const sentLocalSeq = localSeq;
    pendingPatch = null;
    pendingRetryFull = false;
    sendSaveRpc(payload, seq, sentLocalSeq);
  }

  function scheduleDaemonSave(payload, immediate = false) {
    const seq = ++saveSeq;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = 0; }
    if (pendingRetryFull) { pendingRetryPatch = null; } else if (pendingRetryPatch) {
      pendingPatch = mergePendingPatch(pendingRetryPatch, pendingPatch || {});
      pendingRetryPatch = null;
    }
    pendingPatch = mergePendingPatch(pendingPatch, payload);
    if (immediate) { flushPendingSave(seq); return; }
    saveTimer = setTimeout(() => { saveTimer = 0; flushPendingSave(seq); }, 60);
  }

  function hasEffortChanges(obj) { return EFFORT_KEYS.some((k) => k in obj); }

  function get() { return state; }

  function syncCodexPluginIfChanged(prevEnabled, nextEnabled) {
    if (Boolean(prevEnabled) === Boolean(nextEnabled) || !rpcReady()) { return; }
    desktopRpc.codex.plugin.sync({ remove: !nextEnabled });
  }

  function patch(partial, { skipDaemon = false, immediate = false, reason = 'patch' } = {}) {
    if (!isRecord(partial)) return state;
    const prevCodexPluginEnabled = Boolean(state.codexPluginEnabled);
    const rawPatch = Object.assign({}, partial);
    const nextTs = Math.max(Date.now(), (state.updatedAt || 0) + 1);
    const next = sanitizeLocal(Object.assign({}, state, rawPatch, { updatedAt: nextTs }));
    localSeq += 1;
    state = next;
    applyDomEffects(state);
    if (hasEffortChanges(rawPatch)) pushSidecarPrefs(state);
    notify(reason);
    if (!skipDaemon) {
      scheduleDaemonSave(Object.assign({}, rawPatch, { updatedAt: nextTs }), immediate);
      if ('codexPluginEnabled' in rawPatch && typeof rawPatch.codexPluginEnabled === 'boolean') {
        syncCodexPluginIfChanged(prevCodexPluginEnabled, next.codexPluginEnabled);
      }
    }
    return state;
  }

  function applyAutonomyProfile(profile, opts = {}) {
    const profilePatch = buildAutonomyProfilePatch(profile, state);
    return patch(profilePatch, { ...opts, reason: opts.reason || 'profile' });
  }

  function resetAutonomyProfile(opts = {}) {
    return applyAutonomyProfile(state.autonomyProfile || 'guarded', {
      ...opts,
      reason: opts.reason || 'profile-reset',
    });
  }

  function getAutonomyProfileState() { return resolveAutonomyProfileState(state); }

  function replaceAll(nextRaw, { reason = 'replace' } = {}) {
    const prevCodexPluginEnabled = Boolean(state.codexPluginEnabled);
    const nextTs = Math.max(Date.now(), (state.updatedAt || 0) + 1);
    const next = sanitizeLocal(Object.assign({}, nextRaw || {}, { updatedAt: nextTs }));
    localSeq += 1;
    resetEpoch += 1;
    cancelPendingSave();
    state = next;
    applyDomEffects(state);
    pushSidecarPrefs(state);
    notify(reason);
    sendSaveRpc({ replace: true, prefs: next, updatedAt: nextTs });
    syncCodexPluginIfChanged(prevCodexPluginEnabled, next.codexPluginEnabled);
    return state;
  }

  function reset({ reason = 'reset' } = {}) {
    const prevCodexPluginEnabled = Boolean(state.codexPluginEnabled);
    const nextTs = Math.max(Date.now(), (state.updatedAt || 0) + 1);
    localSeq += 1;
    resetEpoch += 1;
    cancelPendingSave();
    state = sanitizeLocal(
      Object.assign({}, DEFAULTS, {
        hiddenModels: [],
        codexRelayAllowedRepos: [],
        defaultTierByFamily: Object.assign({}, DEFAULTS.defaultTierByFamily),
        updatedAt: nextTs,
      })
    );
    applyDomEffects(state);
    pushSidecarPrefs(state);
    notify(reason);
    sendSaveRpc({ reset: true, updatedAt: nextTs });
    syncCodexPluginIfChanged(prevCodexPluginEnabled, state.codexPluginEnabled);
    return state;
  }

  async function resetAll() {
    reset({ reason: 'reset-all' });
    for (const [k, defVal] of Object.entries(BASE_MODULE_DEFAULTS)) { setBaseModule(k, defVal); }
    setCjkScale('95');
    const hostOk = await setHostPref('verboseConversationSteps', false);
    notify('reset-all');
    return { ok: true, hostOk };
  }

  function subscribe(fn) {
    if (!isCallable(fn)) return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  // Bidirectional sync when user edits Effort Bar settings via its right-click menu
  function onSidecarEffortEvent(event) {
    if (disposed || applyingSidecar) return;
    const detail = event?.detail;
    if (!isRecord(detail)) return;
    const delta = {};
    for (const [localKey, prefKey] of Object.entries(EFFORT_LOCAL_TO_PREF)) {
      if (!(localKey in detail)) continue;
      if (localKey === 'motion') {
        const nextMotion =
          detail.motion === 'fast'
            ? state.motionLevel === 'off' ? 'off' : 'reduced'
            : detail.motion === 'full' ? 'full' : null;
        if (nextMotion && nextMotion !== state.motionLevel) { delta[prefKey] = nextMotion; }
        continue;
      }
      if (detail[localKey] !== state[prefKey]) { delta[prefKey] = detail[localKey]; }
    }
    if (Object.keys(delta).length > 0) { patch(delta, { reason: 'effort-sidecar' }); }
  }
  if (typeof window === 'object' && isCallable(window?.addEventListener)) {
    bindEvent(window, EFFORT_EVENT, onSidecarEffortEvent);
    toastListenersBound = true;
  }

  // Pull latest daemon snapshot once shortly after boot in case another tab saved recently
  let hydrateTimer = 0;
  function hydrateFromDaemon() {
    if (disposed || !rpcReady()) return;
    const startLocalSeq = localSeq;
    const startSaveSeq = saveSeq;
    desktopRpc.studio.prefs
      .get()
      .then((res) => {
        if (disposed || !res || !res.ok || !res.prefs) return;
        if (pendingPatch || localSeq !== startLocalSeq || saveSeq !== startSaveSeq) return;
        if (pendingRetryPatch || pendingRetryFull) return;
        const remote = sanitizeLocal(res.prefs);
        if (JSON.stringify(remote) === JSON.stringify(state)) return;
        localSeq += 1;
        state = remote;
        applyDomEffects(state);
        pushSidecarPrefs(state);
        notify('daemon-hydrate');
      });
  }
  if (typeof window === 'object' && window) {
    hydrateTimer = setTimeout(() => { hydrateTimer = 0; hydrateFromDaemon(); }, 350);
  }

  // One-time fresh-install host preference seed applied via Antigravity's native React prefStore
  // (never by editing ~/.gemini/config/config.json on disk).
  let hostSeedAttempts = 0;
  function getHostSeedToken() { return String((pendingHostSeed && pendingHostSeed.createdAt) || '1'); }
  function markHostSeedAppliedLocal(seedToken) {
    try {
      if (typeof localStorage === 'object' && localStorage) { localStorage.setItem(HOST_SEED_APPLIED_KEY, seedToken); }
    } catch {}
  }
  function wasHostSeedAppliedLocal(seedToken) {
    try {
      return typeof localStorage === 'object' && localStorage && localStorage.getItem(HOST_SEED_APPLIED_KEY) === seedToken;
    } catch { return false; }
  }
  function clearPendingHostSeedRemote() { if (!disposed && rpcReady()) { desktopRpc.studio.hostSeed.clear(); } }
  function applyPendingHostSeedOnce() {
    if (disposed || !pendingHostSeed || typeof pendingHostSeed !== 'object') return;
    if (typeof pendingHostSeed.verboseConversationSteps !== 'boolean') return;
    const seedToken = getHostSeedToken();
    if (wasHostSeedAppliedLocal(seedToken)) { clearPendingHostSeedRemote(); return; }
    const store = discoverHostPrefStore();
    if (!store) {
      if (hostSeedAttempts < 8) {
        hostSeedAttempts += 1;
        hostSeedTimer = setTimeout(() => { hostSeedTimer = 0; applyPendingHostSeedOnce(); }, 600);
      }
      return;
    }
    if (getHostPref('verboseConversationSteps') === pendingHostSeed.verboseConversationSteps) {
      markHostSeedAppliedLocal(seedToken);
      clearPendingHostSeedRemote();
      return;
    }
    Promise.resolve(setHostPref('verboseConversationSteps', pendingHostSeed.verboseConversationSteps))
      .then((ok) => { if (ok) { markHostSeedAppliedLocal(seedToken); clearPendingHostSeedRemote(); } })
      .catch(() => {});
  }
  if (typeof window === 'object' && window && pendingHostSeed && typeof pendingHostSeed.verboseConversationSteps === 'boolean') {
    hostSeedTimer = setTimeout(() => { hostSeedTimer = 0; applyPendingHostSeedOnce(); }, 450);
  }

  /* ---- Anti-Claude Base Bridge ---- */

  function getBaseState() {
    const bridge = desktop ?? globalThis.window?.__agyStudio;
    if (isCallable(bridge?.getState)) {
      try {
        const res = bridge.getState();
        if (res && res.modules) return res;
      } catch {}
    }
    const modules = Object.assign({}, BASE_MODULE_DEFAULTS);
    try {
      const cfg = isRecord(cfgMods) ? cfgMods : {};
      for (const k of Object.keys(modules)) {
        if (k in cfg) modules[k] = Boolean(cfg[k]);
      }
      if (state.uiModules && typeof state.uiModules === 'object') {
        for (const k of Object.keys(modules)) {
          if (typeof state.uiModules[k] === 'boolean') modules[k] = state.uiModules[k];
        }
      }
    } catch {}
    const scaleAttr = typeof document === 'object' ? readAttr(document.documentElement, ATTR_AG_CJK_SCALE) : '';
    const stateScale = isString(state.cjkFontScale) ? state.cjkFontScale : '';
    const cjkFontScale =
      scaleAttr === '94.5' || scaleAttr === '95' || scaleAttr === '100'
        ? scaleAttr
        : stateScale === '94.5' || stateScale === '95' || stateScale === '100' ? stateScale : '95';
    return { modules, cjkFontScale };
  }

  function setBaseModule(modKey, nextBool) {
    const val = Boolean(nextBool);
    const bridge = desktop ?? globalThis.window?.__agyStudio;
    if (isCallable(bridge?.setModule)) {
      try {
        bridge.setModule(modKey, val);
        if (state.uiModules && typeof state.uiModules === 'object') {
          localSeq += 1;
          state = Object.assign({}, state, { uiModules: { ...state.uiModules, [modKey]: val } });
        }
        notify('base-module');
        return true;
      } catch {}
    }
    try {
      if (state.uiModules && typeof state.uiModules === 'object') {
        localSeq += 1;
        state = Object.assign({}, state, { uiModules: { ...state.uiModules, [modKey]: val } });
      }
      if (rpcReady()) {
        desktopRpc.studio.uiPrefs.save({ updatedAt: Date.now(), modules: { [modKey]: val } }, { timeoutMs: 4000 });
      }
    } catch {}
    notify('base-module');
    return true;
  }

  function setCjkScale(rawScale) {
    const normScale = rawScale === '94.5' || rawScale === '95' || rawScale === '100' ? String(rawScale) : null;
    const bridge = desktop ?? globalThis.window?.__agyStudio;
    if (isCallable(bridge?.setCjkScale)) {
      try {
        bridge.setCjkScale(rawScale);
        if (normScale && Object.hasOwn(state, 'cjkFontScale')) {
          localSeq += 1;
          state = Object.assign({}, state, { cjkFontScale: normScale });
        }
        notify('cjk-scale');
        return true;
      } catch {}
    }
    if (normScale && Object.hasOwn(state, 'cjkFontScale')) {
      localSeq += 1;
      state = Object.assign({}, state, { cjkFontScale: normScale });
      if (typeof document === 'object' && document?.documentElement) {
        writeAttr(document.documentElement, ATTR_AG_CJK_SCALE, normScale);
      }
      if (rpcReady()) {
        desktopRpc.studio.uiPrefs.save({ updatedAt: Date.now(), cjkFontScale: normScale }, { timeoutMs: 4000 });
      }
      notify('cjk-scale');
      return true;
    }
    return false;
  }

  /* ---- Host Native React PrefStore Bridge ---- */

  function discoverHostPrefStore() {
    if (typeof window === 'object' && window?.__ag_test_pref_store && isPrefStore(window.__ag_test_pref_store)) {
      cachedHostPrefStore = window.__ag_test_pref_store;
      return cachedHostPrefStore;
    }
    if (isPrefStore(cachedHostPrefStore)) return cachedHostPrefStore;
    if (typeof document !== 'object') return null;
    const store = findHostProvider(700, value => isPrefStore(value) && value);
    if (store) cachedHostPrefStore = store;
    return store;
  }

  function getHostPref(key) {
    const store = discoverHostPrefStore();
    if (!store) return undefined;
    try { return store.getState().getPrefValue(key); } catch { return undefined; }
  }

  async function setHostPref(key, value) {
    const store = discoverHostPrefStore();
    if (!store) return false;
    try {
      const res = await store.getState().setPrefValue(key, value);
      if (res === false) return false;
      notify('host-pref');
      return true;
    } catch { return false; }
  }

  function getStepStreamMode() {
    const base = getBaseState();
    const hostVerbose = getHostPref('verboseConversationSteps');
    if (hostVerbose === true) return 'verbose';
    return base?.modules?.claudeUxStepUnfold === false ? 'compact' : 'inline';
  }

  async function setStepStreamMode(mode) {
    const nextMode = mode === 'expanded' ? 'inline' : mode;
    if (nextMode === 'compact') {
      const hostOk = await setHostPref('verboseConversationSteps', false);
      setBaseModule('claudeUxStepUnfold', false);
      notify('step-stream');
      return hostOk;
    }
    if (nextMode === 'verbose') {
      const hostOk = await setHostPref('verboseConversationSteps', true);
      if (!hostOk) return false;
      setBaseModule('claudeUxStepUnfold', true);
      notify('step-stream');
      return true;
    }
    const hostOk = await setHostPref('verboseConversationSteps', false);
    setBaseModule('claudeUxStepUnfold', true);
    notify('step-stream');
    return hostOk;
  }

  /* ---- Dynamic Account Model Catalog Discovery + Cache ---- */

  function getModelCatalog() {
    const tierRe = /^(.*?)\s*\((off|low|medium|high|extra|xhigh|max|minimal)(?:\s+thinking)?\)$/i;
    const isOrchestratorOpt = (opt) =>
      /^(gemini-pro-coordinator|gemini-pro-orchestrator(?:-.+)?)$/.test(opt?.modelId || '');
    const execSuffixRe = /-(off|minimal|low|medium|high|xhigh|extra|max)$/i;
    const TIER_RANK = { off: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, extra: 6, max: 7 };

    const sortGroupItemsAsc = (items) => {
      if (!isArray(items) || items.length <= 1) return asList(items);
      return items
        .map((item, idx) => {
          const t = isString(item?.tier) ? item.tier.toLowerCase() : '';
          const rank = t && Object.hasOwn(TIER_RANK, t) ? TIER_RANK[t] : 99;
          return { item, idx, rank };
        })
        .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
        .map((x) => x.item);
    };

    const sortOptionsByFamilyAndTierDesc = (list) => {
      if (!isArray(list) || list.length <= 1) return asList(list);
      const famOrder = new Map();
      const annotated = list.map((item, idx) => {
        const m = tierRe.exec(asText(item?.label));
        const famName = (m ? m[1] : asText(item?.label)).trim().toLowerCase();
        const tierKey = m ? m[2].toLowerCase() : '';
        const rank = tierKey && Object.hasOwn(TIER_RANK, tierKey) ? TIER_RANK[tierKey] : -1;
        if (!famOrder.has(famName)) famOrder.set(famName, famOrder.size);
        return { item, idx, famIdx: famOrder.get(famName), rank };
      });
      annotated.sort((a, b) => a.famIdx - b.famIdx || b.rank - a.rank || a.idx - b.idx);
      return annotated.map((x) => x.item);
    };

    const triggers = typeof document === 'object' ? pageElements(SEL_BUTTON_MODEL_SELECTOR_TRIGGER) : [];
    let selector = null;
    for (const trig of triggers) {
      const fk = reactFiberKey(trig);
      for (let node = fk ? trig[fk] : null; node; node = node.return) {
        const p = node.memoizedProps;
        const cand = p?.value && typeof p.value === 'object' ? p.value : p;
        if (isCallable(cand?.setSelectedModel) && isArray(cand.modelOptions)) { selector = cand; break; }
      }
      if (selector) break;
    }

    if (!selector) {
      try {
        const raw = typeof localStorage === 'object' && localStorage ? localStorage.getItem(MODEL_CATALOG_CACHE_KEY) : null;
        if (raw) {
          const parsed = JSON.parse(raw);
          if (isArray(parsed?.families)) {
            return {
              families: parsed.families.map((grp) => ({ ...grp, items: sortGroupItemsAsc(grp?.items) })),
              planners: sortOptionsByFamilyAndTierDesc(parsed.planners),
              executors: sortOptionsByFamilyAndTierDesc(parsed.executors),
              orchestratorDefaultPlanner: parsed.orchestratorDefaultPlanner || null,
            };
          }
        }
      } catch {}
      return { families: [], planners: [], executors: [], orchestratorDefaultPlanner: null };
    }

    const usable = (selector.modelOptions || []).filter(
      (o) => o && !o.disabled && !o.isDisabled && o.isAvailable !== false && !o.isHidden && isString(o.label) && o.label.trim()
    );

    const famMap = new Map();
    for (const opt of usable) {
      if (isOrchestratorOpt(opt)) continue;
      const m = tierRe.exec(opt.label);
      const famName = m ? m[1].trim() : opt.label.trim();
      const tier = m ? m[2].toLowerCase() : null;
      let grp = famMap.get(famName);
      if (!grp) {
        grp = { name: famName, displayName: famName, items: [], isMultiTier: false, tagTitle: opt.tagTitle || '' };
        famMap.set(famName, grp);
      }
      grp.items.push({ label: opt.label, tier, value: opt.value, modelId: opt.modelId || '' });
    }
    const families = [];
    for (const grp of famMap.values()) {
      const tieredCount = grp.items.filter((i) => Boolean(i.tier)).length;
      grp.isMultiTier = tieredCount >= 2;
      if (grp.isMultiTier) grp.items = sortGroupItemsAsc(grp.items);
      grp.displayName = grp.isMultiTier ? grp.name : grp.items[0].label;
      families.push(grp);
    }

    const planners = sortOptionsByFamilyAndTierDesc(
      (selector.orchestratorPlanners || [])
        .filter((o) => o && !o.disabled && !o.isDisabled && o.isAvailable !== false && !o.isHidden)
        .map((o) => ({ label: o.label, modelId: o.modelId || '', value: o.value }))
    );

    const execBaseIds = (desktop ?? globalThis.window?.__agyStudio)?.getExecutorBaseIds?.() || null;
    const execSet = isArray(execBaseIds) && execBaseIds.length > 0 ? new Set(execBaseIds) : null;
    const executors = sortOptionsByFamilyAndTierDesc(
      usable
        .filter((o) => {
          if (isOrchestratorOpt(o) || o.isCustom) return false;
          if (execSet && o.modelId) { return execSet.has(o.modelId.replace(execSuffixRe, '')); }
          return /\b(?:flash|sonnet|hydrogen|mini|haiku|oss)\b/i.test(`${o.label} ${o.modelId || ''}`);
        })
        .map((o) => ({ label: o.label, modelId: o.modelId || '', value: o.value }))
    );

    const catalog = {
      families,
      planners,
      executors,
      orchestratorDefaultPlanner: selector.orchestratorDefaultPlanner
        ? { label: selector.orchestratorDefaultPlanner.label, value: selector.orchestratorDefaultPlanner.value }
        : null,
    };
    try {
      if (typeof localStorage === 'object' && localStorage) {
        localStorage.setItem(MODEL_CATALOG_CACHE_KEY, JSON.stringify(catalog));
      }
    } catch {}
    return catalog;
  }

  /* ---- Export / Import Full Config ---- */

  function exportConfig() {
    const base = getBaseState();
    const exportedBaseMods = {};
    for (const k of Object.keys(BASE_MODULE_DEFAULTS)) {
      if (k in (base.modules || {})) exportedBaseMods[k] = Boolean(base.modules[k]);
    }
    const orch = getHostPref('orchestratorModel');
    const exec = getHostPref('orchestratorExecutorModel');
    const verb = getHostPref('verboseConversationSteps');
    const hostPrefs = {};
    if (isNumeric(orch)) hostPrefs.orchestratorModel = orch;
    if (isNumeric(exec)) hostPrefs.orchestratorExecutorModel = exec;
    if (typeof verb === 'boolean') hostPrefs.verboseConversationSteps = verb;

    return {
      schema: 'agy-studio-config-v1', exportedAt: new Date().toISOString(), studioPrefs: cloneJson(state),
      baseModules: exportedBaseMods, cjkFontScale: base.cjkFontScale || '95', hostPrefs,
    };
  }

  const STANDALONE_PREF_EXCLUDE = new Set([
    'uiModules', 'cjkFontScale', 'uiState', 'uiPrefsUpdatedAt', 'updatedAt', 'schema', 'schemaVersion', 'installEpoch',
  ]);

  function extractStandaloneStudioPatch(raw) {
    const picked = {};
    let count = 0;
    for (const key of Object.keys(DEFAULTS)) {
      if (STANDALONE_PREF_EXCLUDE.has(key) || !Object.hasOwn(raw, key)) continue;
      const val = raw[key];
      const defVal = DEFAULTS[key];
      if (
        (typeof defVal === 'boolean' && typeof val === 'boolean') || (isString(defVal) && isString(val)) ||
        (isNumeric(defVal) && isNumeric(val) && isFiniteNumber(val)) ||
        (isArray(defVal) && isArray(val)) ||
        (isPlainObject(defVal) && isPlainObject(val))
      ) {
        picked[key] = val;
        count += 1;
      }
    }
    return count > 0 ? picked : null;
  }

  async function importConfig(raw) {
    if (!isPlainObject(raw)) { return { ok: false, error: 'invalid_json' }; }
    const hasStudioPrefsProp = Object.hasOwn(raw, 'studioPrefs');
    if (hasStudioPrefsProp && !isPlainObject(raw.studioPrefs)) { return { ok: false, error: 'invalid_studio_prefs' }; }
    const isFullExport = raw.schema === 'agy-studio-config-v1' || hasStudioPrefsProp;
    const incomingStudio = hasStudioPrefsProp ? raw.studioPrefs : extractStandaloneStudioPatch(raw);
    if (!incomingStudio) return { ok: false, error: 'missing_studio_prefs' };

    if (isFullExport) { replaceAll(incomingStudio, { reason: 'import' }); } else { patch(incomingStudio, { reason: 'import', immediate: true }); }

    if (isPlainObject(raw.baseModules)) {
      for (const k of Object.keys(BASE_MODULE_DEFAULTS)) {
        if (typeof raw.baseModules[k] === 'boolean') { setBaseModule(k, raw.baseModules[k]); }
      }
    }
    if (isString(raw.cjkFontScale)) { setCjkScale(raw.cjkFontScale); }
    let hostOk = true;
    const failedHostKeys = [];
    if (isPlainObject(raw.hostPrefs)) {
      if (isNumeric(raw.hostPrefs.orchestratorModel) && isFiniteNumber(raw.hostPrefs.orchestratorModel)) {
        if (!(await setHostPref('orchestratorModel', raw.hostPrefs.orchestratorModel))) {
          hostOk = false;
          failedHostKeys.push('orchestratorModel');
        }
      }
      if (
        isNumeric(raw.hostPrefs.orchestratorExecutorModel) && isFiniteNumber(raw.hostPrefs.orchestratorExecutorModel)
      ) {
        if (!(await setHostPref('orchestratorExecutorModel', raw.hostPrefs.orchestratorExecutorModel))) {
          hostOk = false;
          failedHostKeys.push('orchestratorExecutorModel');
        }
      }
      if (typeof raw.hostPrefs.verboseConversationSteps === 'boolean') {
        if (!(await setHostPref('verboseConversationSteps', raw.hostPrefs.verboseConversationSteps))) {
          hostOk = false;
          failedHostKeys.push('verboseConversationSteps');
        }
      }
    }
    notify('import');
    return hostOk ? { ok: true, hostOk: true } : { ok: true, hostOk: false, failedHostKeys };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelPendingSave();
    if (hydrateTimer) { clearTimeout(hydrateTimer); hydrateTimer = 0; }
    if (hostSeedTimer) { clearTimeout(hostSeedTimer); hostSeedTimer = 0; }
    if (toastListenersBound && typeof window === 'object' && window?.removeEventListener) {
      unbindEvent(window, EFFORT_EVENT, onSidecarEffortEvent);
      toastListenersBound = false;
    }
    listeners.clear();
    if (typeof window === 'object' && window && window.__agyStudioPrefs === api) { window.__agyStudioPrefs = null; }
  }

  const api = {
    get, patch, applyAutonomyProfile, resetAutonomyProfile, getAutonomyProfileState, replaceAll, reset, resetAll,
    subscribe, getBaseState, setBaseModule, setCjkScale, discoverHostPrefStore, getHostPref, setHostPref,
    getStepStreamMode, setStepStreamMode, getModelCatalog, exportConfig, importConfig, hydrateFromDaemon, sanitizeLocal,
    dispose, DEFAULTS,
  };

  if (typeof window === 'object' && window) { window.__agyStudioPrefs = api; }

  return api;
}
