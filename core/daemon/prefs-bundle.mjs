/**
 * 3. Config, Studio Prefs & Bundle Hot-Reload Compiler
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomicAsync } from '../shared/fs-atomic.mjs';
import { withFileLock, withFileLockAsync } from '../shared/git-paths.mjs';
import {
  DEFAULT_STUDIO_PREFS,
  STUDIO_PREFS_SCHEMA_VERSION,
  UI_MODULE_KEYS,
  migratePrefsToV3,
  sanitizeStudioPrefs,
  sanitizeUiPrefsPatch,
} from '../../studio/shared/prefs-schema.mjs';
import {
  BASE_CONFIG_FILE,
  CORE_BASE_CSS_FILE,
  CORE_I18N_FILE,
  CORE_RUNTIME_FILE,
  DAEMON_OPTIONS_FILE,
  PENDING_HOST_SEED_FILE,
  PKG_FILE,
  STATE_DIR,
  STUDIO_PREFS_FILE,
  UI_PREFS_FILE,
  USER_DIR,
  discoverEndpoints,
  readJsonOrFallback,
  readTextOrEmpty,
  renameWithWinRetry,
  statSig,
  writeAtomicUtf8
} from './env.mjs';

let lastBundleFilesSig = '';
let cachedRuntimeTemplate = '';
let cachedBootPayloadBase = null;
let cachedBundleHash = '';
let cachedVersion = '3.0.2';
let activeConfig = {
  enabled: true,
  paused: false,
  safeModeActive: false,
  autoRelaunch: true,
  contextLimit: 256000,
  contextLimitOverride: 0,
  modules: {},
  endpoints: []
};

export function getActiveConfig() {
  return activeConfig;
}

export function getBundleHash() {
  return cachedBundleHash;
}

export function getCachedVersion() {
  return cachedVersion;
}

export function getCachedBootPayload() {
  return cachedBootPayloadBase;
}

const DEFAULT_RUNTIME_MODULES = Object.freeze({
  i18n: false,
  metrics: true,
  zoomShortcuts: true,
  customCss: true,
  customJs: true,
});

const freshEpochByStateDir = new Map();

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function extractConfigModules(rawCfg) {
  return sanitizeUiPrefsPatch({ uiModules: rawCfg?.modules }).uiModules;
}

function areModuleMapsEqual(a, b) {
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function diffChangedConfigModules(configModules, syncedConfigModules) {
  const changed = {};
  if (!isPlainObject(configModules) || !isPlainObject(syncedConfigModules)) return changed;
  for (const key of UI_MODULE_KEYS) {
    const val = configModules[key];
    if (typeof val !== 'boolean') continue;
    const syncedVal = syncedConfigModules[key];
    if (typeof syncedVal === 'boolean') {
      if (syncedVal !== val) {
        changed[key] = val;
      }
      continue;
    }
    const defaultVal =
      typeof DEFAULT_STUDIO_PREFS.uiModules?.[key] === 'boolean'
        ? DEFAULT_STUDIO_PREFS.uiModules[key]
        : typeof DEFAULT_RUNTIME_MODULES[key] === 'boolean'
          ? DEFAULT_RUNTIME_MODULES[key]
          : undefined;
    if (typeof defaultVal === 'boolean' && val !== defaultVal) {
      changed[key] = val;
    }
  }
  return changed;
}

export function computeConfigModulesSha(rawCfg) {
  const modules = extractConfigModules(rawCfg);
  const cjkFontScale = rawCfg?.cjkFontScale ?? null;
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ modules, cjkFontScale }))
    .digest('hex')
    .slice(0, 16);
}

export function ensureInstallEpoch(prefs, { generateIfMissing = false } = {}) {
  const existing = typeof prefs?.installEpoch === 'string' ? prefs.installEpoch.trim() : '';
  if (existing) return existing.slice(0, 64);
  if (!generateIfMissing) return '';
  return `ep_${crypto.randomBytes(6).toString('hex')}`;
}

function computeFreshInstallEpoch(stateDir) {
  const resolvedDir = stateDir ? path.resolve(stateDir) : STATE_DIR;
  const installState = readJsonOrFallback(path.join(resolvedDir, 'install-state.json'), null);
  const installedAt = installState?.installedAt;
  if (installedAt !== undefined && installedAt !== null && String(installedAt).trim()) {
    const digest = crypto
      .createHash('sha256')
      .update(`install:${String(installedAt).trim()}`)
      .digest('hex')
      .slice(0, 12);
    return `ep_${digest}`;
  }
  let cached = freshEpochByStateDir.get(resolvedDir);
  if (!cached) {
    cached = `ep_${crypto.randomBytes(6).toString('hex')}`;
    if (freshEpochByStateDir.size >= 64) {
      const first = freshEpochByStateDir.keys().next().value;
      if (first !== undefined) freshEpochByStateDir.delete(first);
    }
    freshEpochByStateDir.set(resolvedDir, cached);
  }
  return cached;
}

function didConfigChangeExternally(userConfigFile, rawCfg, prefs) {
  const configSha = computeConfigModulesSha(rawCfg);
  const syncedSha = typeof prefs?.syncedConfigSha === 'string' ? prefs.syncedConfigSha.trim() : '';
  const uiPrefsUpdatedAt = Number(prefs?.uiPrefsUpdatedAt) > 0 ? Math.floor(Number(prefs.uiPrefsUpdatedAt)) : 0;
  let configMtimeMs = 0;
  try {
    const st = fs.statSync(userConfigFile, { throwIfNoEntry: false });
    if (st) configMtimeMs = Math.floor(st.mtimeMs);
  } catch {}

  let configChangedExternally = false;
  if (syncedSha) {
    configChangedExternally = configSha !== syncedSha;
  } else if (uiPrefsUpdatedAt > 0 && configMtimeMs > uiPrefsUpdatedAt + 500) {
    const userRaw = readTextOrEmpty(userConfigFile);
    configChangedExternally = Boolean(userRaw && userRaw !== readTextOrEmpty(BASE_CONFIG_FILE));
  }
  return { configSha, syncedSha, configMtimeMs, uiPrefsUpdatedAt, configChangedExternally };
}

export function resolveEffectiveUserConfig(userConfigFile, rawCfg, prefs) {
  const baseObj = rawCfg && typeof rawCfg === 'object' && !Array.isArray(rawCfg) ? rawCfg : {};
  const safePrefs = prefs && typeof prefs === 'object' ? prefs : DEFAULT_STUDIO_PREFS;
  const {
    configSha,
    syncedSha,
    configMtimeMs,
    uiPrefsUpdatedAt,
    configChangedExternally,
  } = didConfigChangeExternally(userConfigFile, baseObj, safePrefs);
  const preferConfig = uiPrefsUpdatedAt === 0 || configChangedExternally;

  let effectiveUiPrefsUpdatedAt = uiPrefsUpdatedAt;
  if (preferConfig && configChangedExternally) {
    effectiveUiPrefsUpdatedAt = Math.max(uiPrefsUpdatedAt + 1, configMtimeMs, Date.now());
  } else if (preferConfig && uiPrefsUpdatedAt === 0 && configMtimeMs > 0) {
    effectiveUiPrefsUpdatedAt = configMtimeMs;
  }

  const configModules =
    baseObj.modules && typeof baseObj.modules === 'object' && !Array.isArray(baseObj.modules)
      ? baseObj.modules
      : {};
  const prefsModules =
    safePrefs.uiModules && typeof safePrefs.uiModules === 'object' && !Array.isArray(safePrefs.uiModules)
      ? safePrefs.uiModules
      : {};
  const configUiState =
    baseObj.uiState && typeof baseObj.uiState === 'object' && !Array.isArray(baseObj.uiState)
      ? baseObj.uiState
      : {};
  const usePerKeyDiff =
    configChangedExternally &&
    uiPrefsUpdatedAt > 0 &&
    isPlainObject(safePrefs.syncedConfigModules);
  const changedConfigModules = usePerKeyDiff
    ? diffChangedConfigModules(configModules, safePrefs.syncedConfigModules)
    : null;
  const resolvedModules = usePerKeyDiff
    ? { ...configModules, ...prefsModules, ...changedConfigModules }
    : preferConfig
      ? { ...prefsModules, ...configModules }
      : { ...configModules, ...prefsModules };

  const effectiveSources = {
    preferConfig,
    configChangedExternally,
    configSha,
    syncedConfigSha: syncedSha,
  };
  const allModKeys = new Set([
    ...UI_MODULE_KEYS,
    ...Object.keys(DEFAULT_RUNTIME_MODULES),
    ...Object.keys(resolvedModules),
  ]);
  for (const key of allModKeys) {
    const hasConfig = typeof configModules[key] === 'boolean';
    const hasPrefs = typeof prefsModules[key] === 'boolean';
    if (usePerKeyDiff) {
      if (typeof changedConfigModules[key] === 'boolean') effectiveSources[key] = 'user/config.json';
      else if (hasPrefs) effectiveSources[key] = 'studio-prefs.json';
      else if (hasConfig) effectiveSources[key] = 'user/config.json';
      else effectiveSources[key] = 'default';
    } else if (preferConfig) {
      if (hasConfig) effectiveSources[key] = 'user/config.json';
      else if (hasPrefs && uiPrefsUpdatedAt > 0) effectiveSources[key] = 'studio-prefs.json';
      else effectiveSources[key] = 'default';
    } else if (hasPrefs) {
      effectiveSources[key] = 'studio-prefs.json';
    } else if (hasConfig) {
      effectiveSources[key] = 'user/config.json';
    } else {
      effectiveSources[key] = 'default';
    }
  }

  const resolvedCjkFontScale =
    (preferConfig && baseObj.cjkFontScale) || safePrefs.cjkFontScale || baseObj.cjkFontScale || null;
  effectiveSources.cjkFontScale =
    preferConfig && baseObj.cjkFontScale
      ? 'user/config.json'
      : safePrefs.cjkFontScale
        ? 'studio-prefs.json'
        : baseObj.cjkFontScale
          ? 'user/config.json'
          : 'default';

  return {
    ...baseObj,
    modules: resolvedModules,
    cjkFontScale: resolvedCjkFontScale,
    uiState: { ...configUiState, ...safePrefs.uiState },
    uiPrefsUpdatedAt: effectiveUiPrefsUpdatedAt,
    installEpoch: safePrefs.installEpoch || '',
    effectiveSources,
  };
}

export { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs };

function inferStateDirFromConfigPath(configPath) {
  const configDir = path.dirname(path.resolve(configPath));
  return path.basename(configDir).toLowerCase() === 'user'
    ? path.dirname(configDir)
    : configDir;
}

function getPrefsPaths(opts = {}) {
  const baseDir = opts.stateDir
    ? path.resolve(opts.stateDir)
    : !opts.studioPrefsFile && opts.userConfigFile
      ? inferStateDirFromConfigPath(opts.userConfigFile)
      : null;
  const studioPrefsFile = opts.studioPrefsFile || (baseDir ? path.join(baseDir, 'studio-prefs.json') : STUDIO_PREFS_FILE);
  const resolvedDir = path.dirname(studioPrefsFile);
  const hasScopedDir = Boolean(opts.studioPrefsFile || baseDir);
  const uiPrefsFile = opts.uiPrefsFile || (hasScopedDir
    ? path.join(resolvedDir, 'ui-prefs.json')
    : UI_PREFS_FILE);
  const userConfigFile = opts.userConfigFile || (hasScopedDir
    ? path.join(resolvedDir, 'user', 'config.json')
    : path.join(USER_DIR, 'config.json'));
  const daemonOptionsFile = opts.daemonOptionsFile || (hasScopedDir
    ? path.join(resolvedDir, 'daemon-options.json')
    : DAEMON_OPTIONS_FILE);
  return { studioPrefsFile, uiPrefsFile, userConfigFile, daemonOptionsFile };
}

function readLegacyUiPrefs(uiPrefsFile) {
  let raw;
  try {
    raw = fs.readFileSync(uiPrefsFile, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  let prefs = null;
  try {
    prefs = JSON.parse(raw);
  } catch {}
  return { raw, prefs };
}

function readConfigModules(userConfigFile) {
  return extractConfigModules(readJsonOrFallback(userConfigFile, null));
}

function isManualConfigNewerThan(userConfigFile, uiUpdatedAt) {
  if (!(Number(uiUpdatedAt) > 0)) return false;
  try {
    const st = fs.statSync(userConfigFile, { throwIfNoEntry: false });
    if (st && st.mtimeMs > Number(uiUpdatedAt) + 500) {
      const userRaw = readTextOrEmpty(userConfigFile);
      const baseRaw = readTextOrEmpty(BASE_CONFIG_FILE);
      if (userRaw && userRaw !== baseRaw) return true;
    }
  } catch {}
  return false;
}

function loadPrefs(paths, studioPrefs, migrateOnDisk) {
  if (studioPrefs?.schemaVersion === STUDIO_PREFS_SCHEMA_VERSION) return sanitizeStudioPrefs(studioPrefs);
  const { studioPrefsFile, uiPrefsFile, userConfigFile } = paths;
  const legacy = readLegacyUiPrefs(uiPrefsFile);
  const configModules = readConfigModules(userConfigFile);
  const manualConfigNewer = Boolean(legacy?.prefs && isManualConfigNewerThan(userConfigFile, legacy.prefs.updatedAt));
  let effectiveLegacyUi = legacy?.prefs || null;
  if (manualConfigNewer && effectiveLegacyUi) {
    const mergedMods = {
      ...(effectiveLegacyUi.modules && typeof effectiveLegacyUi.modules === 'object' ? effectiveLegacyUi.modules : {}),
      ...configModules,
    };
    const cfg = readJsonOrFallback(userConfigFile, null);
    effectiveLegacyUi = {
      ...effectiveLegacyUi,
      modules: mergedMods,
      ...(cfg?.cjkFontScale ? { cjkFontScale: cfg.cjkFontScale } : {}),
    };
  }
  const baseline = legacy?.prefs ? {
    ...studioPrefs,
    uiModules: { ...configModules, ...studioPrefs?.uiModules },
  } : studioPrefs;
  const { prefs, report } = migratePrefsToV3({ studioPrefs: baseline, uiPrefs: effectiveLegacyUi });
  if (!migrateOnDisk || !legacy) return prefs;

  // Keep the original until both the backup and the v3 document have committed.
  const backup = `${uiPrefsFile}.v2.bak`;
  if (!fs.existsSync(backup)) writeAtomicUtf8(backup, legacy.raw);
  if (
    !manualConfigNewer &&
    (report.includes('step_unfold_default_applied') || (report.includes('ui_prefs_merged') && !prefs.uiPrefsUpdatedAt))
  ) {
    prefs.uiPrefsUpdatedAt = Math.max(Date.now(), (prefs.uiPrefsUpdatedAt || 0) + 1);
  }
  const diskCfg = readJsonOrFallback(userConfigFile, null);
  prefs.syncedConfigSha = computeConfigModulesSha(diskCfg);
  prefs.syncedConfigModules = extractConfigModules(diskCfg);
  prefs.installEpoch = ensureInstallEpoch(prefs, { generateIfMissing: true });
  writeAtomicUtf8(studioPrefsFile, `${JSON.stringify(prefs, null, 2)}\n`);
  renameWithWinRetry(uiPrefsFile, `${uiPrefsFile}.migrated-v3`);
  return prefs;
}

export function loadStudioPrefs(opts = {}) {
  const paths = getPrefsPaths(opts);
  const studioExists = fs.existsSync(paths.studioPrefsFile);
  const uiExists = fs.existsSync(paths.uiPrefsFile);
  const prefsFileExists = studioExists || uiExists;
  const existing = studioExists ? readJsonOrFallback(paths.studioPrefsFile, null) : null;
  if (existing?.schemaVersion === STUDIO_PREFS_SCHEMA_VERSION) {
    return sanitizeStudioPrefs(existing);
  }
  if (!uiExists) {
    const prefs = migratePrefsToV3({ studioPrefs: existing, uiPrefs: null }).prefs;
    if (!prefsFileExists) {
      const freshEpoch = computeFreshInstallEpoch(path.dirname(paths.studioPrefsFile));
      return { ...prefs, installEpoch: prefs.installEpoch || freshEpoch, freshDiskDefault: true };
    }
    return prefs;
  }
  if (opts.migrate === false) {
    return loadPrefs(paths, existing, false);
  }
  const locked = withFileLock(paths.studioPrefsFile, () =>
    loadPrefs(paths, readJsonOrFallback(paths.studioPrefsFile, null), true), { busyError: 'prefs_locked' });
  if (locked.ok) return locked.value;
  return loadPrefs(paths, readJsonOrFallback(paths.studioPrefsFile, null), false);
}

export function inspectEffectiveConfig(opts = {}) {
  const paths = getPrefsPaths(opts);
  const prefs = loadStudioPrefs({ ...opts, migrate: false });
  const diskCfg = readJsonOrFallback(paths.userConfigFile, {});
  const resolved = resolveEffectiveUserConfig(paths.userConfigFile, diskCfg, prefs);
  const daemonOptions = readJsonOrFallback(paths.daemonOptionsFile, null);
  const paused = daemonOptions?.paused === true;
  const safeModeActive = daemonOptions?.safeMode?.active === true;
  const configEnabled = resolved?.enabled !== false;
  const enabled = !paused && !safeModeActive && configEnabled;
  const effectiveModules = Object.assign({}, DEFAULT_RUNTIME_MODULES, resolved?.modules || {});
  const enabledSource = paused
    ? 'daemon-options.json (paused)'
    : safeModeActive
      ? 'daemon-options.json (safeMode)'
      : typeof diskCfg?.enabled === 'boolean'
        ? 'user/config.json'
        : 'default';
  const sources = {
    ...resolved.effectiveSources,
    enabled: enabledSource,
  };
  return {
    enabled,
    paused,
    safeModeActive,
    configEnabled,
    effectiveModules,
    cjkFontScale: resolved.cjkFontScale ?? null,
    uiState: resolved.uiState || {},
    uiPrefsUpdatedAt: resolved.uiPrefsUpdatedAt || 0,
    installEpoch: resolved.installEpoch || '',
    freshDiskDefault: Boolean(prefs.freshDiskDefault),
    sources,
    paths: {
      studioPrefsFile: paths.studioPrefsFile,
      userConfigFile: paths.userConfigFile,
      daemonOptionsFile: paths.daemonOptionsFile,
    },
  };
}

function updateStudioPrefs(opts, update) {
  const paths = getPrefsPaths(opts);
  const stateDir = path.dirname(paths.studioPrefsFile);
  const locked = withFileLock(paths.studioPrefsFile, () => {
    const current = loadPrefs(paths, readJsonOrFallback(paths.studioPrefsFile, null), true);
    const next = update(current, paths.userConfigFile, stateDir);
    writeAtomicUtf8(paths.studioPrefsFile, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  }, { busyError: 'prefs_locked' });
  return locked.ok ? { ok: true, prefs: locked.value } : locked;
}

async function updateStudioPrefsAsync(opts, update) {
  const paths = getPrefsPaths(opts);
  const stateDir = path.dirname(paths.studioPrefsFile);
  const locked = await withFileLockAsync(
    paths.studioPrefsFile,
    async () => {
      const current = loadPrefs(paths, readJsonOrFallback(paths.studioPrefsFile, null), true);
      const next = update(current, paths.userConfigFile, stateDir);
      await writeFileAtomicAsync(paths.studioPrefsFile, `${JSON.stringify(next, null, 2)}\n`, {
        followSymlink: true,
        preserveMode: true,
      });
      return next;
    },
    { busyError: 'prefs_locked' }
  );
  return locked.ok ? { ok: true, prefs: locked.value } : locked;
}

export function syncStudioPrefsConfigSha(opts = {}) {
  const paths = getPrefsPaths(opts);
  if (!fs.existsSync(paths.studioPrefsFile)) {
    return { ok: true, updated: false, skipped: 'missing' };
  }
  const locked = withFileLock(
    paths.studioPrefsFile,
    () => {
      if (!fs.existsSync(paths.studioPrefsFile)) {
        return { updated: false, skipped: 'missing' };
      }
      const current = readJsonOrFallback(paths.studioPrefsFile, null);
      if (!isPlainObject(current)) {
        return { updated: false, skipped: 'unreadable' };
      }
      const rawCfg = readJsonOrFallback(paths.userConfigFile, null);
      const nextSha = computeConfigModulesSha(rawCfg);
      const nextModules = extractConfigModules(rawCfg);
      const curSha = typeof current.syncedConfigSha === 'string' ? current.syncedConfigSha.trim() : '';
      const curModules = isPlainObject(current.syncedConfigModules) ? current.syncedConfigModules : null;
      if (curSha === nextSha && areModuleMapsEqual(curModules, nextModules)) {
        return { updated: false, syncedConfigSha: nextSha, syncedConfigModules: nextModules };
      }
      const next = {
        ...current,
        syncedConfigSha: nextSha,
        syncedConfigModules: nextModules,
      };
      writeAtomicUtf8(paths.studioPrefsFile, `${JSON.stringify(next, null, 2)}\n`);
      return { updated: true, syncedConfigSha: nextSha, syncedConfigModules: nextModules };
    },
    { busyError: 'prefs_locked' }
  );
  return locked.ok ? { ok: true, ...locked.value } : locked;
}

function mergeUiPrefs(current, patch, userConfigFile, { stampSha = true, stateDir = null } = {}) {
  const rawCfg = readJsonOrFallback(userConfigFile, null);
  const currentConfigModules = extractConfigModules(rawCfg);
  const { configSha: currentConfigSha, configChangedExternally } = didConfigChangeExternally(
    userConfigFile,
    rawCfg,
    current
  );
  // Absorb user/config.json before applying patch when either UI prefs were never written
  // or user/config.json changed externally since the last UI write.
  const absorbConfig = !current.uiPrefsUpdatedAt || configChangedExternally;
  const configPatch = absorbConfig
    ? sanitizeUiPrefsPatch({ uiModules: rawCfg?.modules, cjkFontScale: rawCfg?.cjkFontScale })
    : { uiModules: {} };
  const absorbedUiModules =
    absorbConfig && current.uiPrefsUpdatedAt > 0 && isPlainObject(current.syncedConfigModules)
      ? diffChangedConfigModules(currentConfigModules, current.syncedConfigModules)
      : configPatch.uiModules;
  const cjkFontScale = Object.hasOwn(patch, 'cjkFontScale')
    ? patch.cjkFontScale
    : absorbConfig && Object.hasOwn(configPatch, 'cjkFontScale')
      ? configPatch.cjkFontScale
      : current.cjkFontScale;
  const installEpoch =
    ensureInstallEpoch(current, { generateIfMissing: false }) ||
    (stateDir ? computeFreshInstallEpoch(stateDir) : ensureInstallEpoch(current, { generateIfMissing: true }));
  const shouldStampConfig = stampSha || configChangedExternally;
  const nextSyncedConfigSha = shouldStampConfig ? currentConfigSha : (current.syncedConfigSha || '');
  const nextSyncedConfigModules = shouldStampConfig
    ? currentConfigModules
    : isPlainObject(current.syncedConfigModules)
      ? current.syncedConfigModules
      : current.syncedConfigSha && current.syncedConfigSha === currentConfigSha
        ? currentConfigModules
        : null;
  return {
    uiModules: { ...current.uiModules, ...absorbedUiModules, ...patch.uiModules },
    cjkFontScale,
    uiState: { ...current.uiState, ...patch.uiState },
    uiPrefsUpdatedAt: current.uiPrefsUpdatedAt,
    syncedConfigSha: nextSyncedConfigSha,
    syncedConfigModules: nextSyncedConfigModules,
    installEpoch,
  };
}

function nextTimestamp(current, incoming) {
  const timestamp = Number(incoming);
  return Math.max(Date.now(), (current || 0) + 1, Number.isFinite(timestamp) ? Math.floor(timestamp) : 0);
}

function buildUiPrefsUpdate(payload) {
  const patch = sanitizeUiPrefsPatch({ ...payload, uiModules: payload?.modules });
  return (cur, userConfigFile, stateDir = null) => ({
    ...cur,
    ...mergeUiPrefs(cur, patch, userConfigFile, { stampSha: true, stateDir }),
    uiPrefsUpdatedAt: nextTimestamp(cur.uiPrefsUpdatedAt, payload?.updatedAt),
  });
}

function formatUiPrefsSaveResult(res) {
  if (!res.ok) return res;
  const { uiModules: modules, cjkFontScale, uiState, uiPrefsUpdatedAt: updatedAt } = res.prefs;
  return { ok: true, updatedAt, modules, cjkFontScale, uiState };
}

export function saveUiPrefs(payload, opts = {}) {
  return formatUiPrefsSaveResult(updateStudioPrefs(opts, buildUiPrefsUpdate(payload)));
}

export async function saveUiPrefsAsync(payload, opts = {}) {
  return formatUiPrefsSaveResult(await updateStudioPrefsAsync(opts, buildUiPrefsUpdate(payload)));
}

function buildStudioPrefsUpdate(payload) {
  const src = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  return (cur, userConfigFile, stateDir = null) => {
    const raw = src.reset === true ? {} : src.replace === true ? (src.prefs ?? src) : src;
    const incomingUiTs = Number(raw?.uiPrefsUpdatedAt ?? src.uiPrefsUpdatedAt ?? 0);
    const preserveNewerUi =
      src.replace === true &&
      cur.uiPrefsUpdatedAt > 0 &&
      (!Number.isFinite(incomingUiTs) || incomingUiTs < cur.uiPrefsUpdatedAt);
    const patch = preserveNewerUi ? { uiModules: {}, uiState: {} } : sanitizeUiPrefsPatch(raw);
    const hasUiWrite =
      !preserveNewerUi &&
      (Object.keys(patch.uiModules).length > 0 || Object.keys(patch.uiState).length > 0 || 'cjkFontScale' in patch);
    const updatedAt = nextTimestamp(cur.updatedAt, src.updatedAt);
    const baseRaw = { ...raw };
    if (preserveNewerUi) {
      delete baseRaw.uiModules;
      delete baseRaw.cjkFontScale;
      delete baseRaw.uiState;
      delete baseRaw.uiPrefsUpdatedAt;
    }
    delete baseRaw.syncedConfigSha;
    delete baseRaw.syncedConfigModules;
    delete baseRaw.installEpoch;

    const rawCfg = readJsonOrFallback(userConfigFile, null);
    const { configChangedExternally } = didConfigChangeExternally(userConfigFile, rawCfg, cur);
    const mergedUi = mergeUiPrefs(cur, patch, userConfigFile, {
      stampSha: hasUiWrite || configChangedExternally,
      stateDir,
    });
    const installEpoch =
      src.reset === true
        ? ensureInstallEpoch({}, { generateIfMissing: true })
        : mergedUi.installEpoch;

    const merged = {
      ...(src.reset === true || src.replace === true ? {} : cur),
      ...baseRaw,
      ...mergedUi,
      installEpoch,
      updatedAt,
    };
    if (hasUiWrite || configChangedExternally) {
      merged.uiPrefsUpdatedAt = nextTimestamp(cur.uiPrefsUpdatedAt, src.updatedAt);
    }
    return sanitizeStudioPrefs(merged);
  };
}

export function saveStudioPrefs(payload, opts = {}) {
  return updateStudioPrefs(opts, buildStudioPrefsUpdate(payload));
}

export async function saveStudioPrefsAsync(payload, opts = {}) {
  return updateStudioPrefsAsync(opts, buildStudioPrefsUpdate(payload));
}

export function rebuildBundleIfNeeded() {
  const userConfigFile = path.join(USER_DIR, 'config.json');
  const userCssFile = path.join(USER_DIR, 'custom.css');
  const userJsFile = path.join(USER_DIR, 'custom.js');
  const userI18nFile = path.join(USER_DIR, 'i18n.override.json');

  const computeFilesSig = () => [
    statSig(PKG_FILE),
    statSig(CORE_BASE_CSS_FILE),
    statSig(CORE_I18N_FILE),
    statSig(CORE_RUNTIME_FILE),
    statSig(userConfigFile),
    statSig(STUDIO_PREFS_FILE),
    statSig(UI_PREFS_FILE),
    statSig(path.join(STATE_DIR, 'install-state.json')),
    statSig(DAEMON_OPTIONS_FILE),
    statSig(PENDING_HOST_SEED_FILE),
    statSig(userCssFile),
    statSig(userJsFile),
    statSig(userI18nFile)
  ].join('|');

  const filesSig = computeFilesSig();

  const endpoints = discoverEndpoints();
  activeConfig.endpoints = endpoints;

  if (filesSig === lastBundleFilesSig && cachedBootPayloadBase) {
    return false;
  }
  const studioPrefs = loadStudioPrefs();
  lastBundleFilesSig = computeFilesSig();

  const pkg = readJsonOrFallback(PKG_FILE, {});
  cachedVersion = pkg?.version ? `anti-claude-${pkg.version}` : 'anti-claude-3.0.2';

  const diskCfg = readJsonOrFallback(userConfigFile, {});
  const rawCfg = resolveEffectiveUserConfig(userConfigFile, diskCfg, studioPrefs);
  const daemonOptions = readJsonOrFallback(DAEMON_OPTIONS_FILE, null);
  const paused = daemonOptions?.paused === true;
  const safeModeActive = daemonOptions?.safeMode?.active === true;
  const enabled = !paused && !safeModeActive && rawCfg?.enabled !== false;
  const autoRelaunch =
    daemonOptions && typeof daemonOptions.autoRelaunch === 'boolean'
      ? daemonOptions.autoRelaunch
      : rawCfg?.autoRelaunch !== false;
  const modules = Object.assign({}, DEFAULT_RUNTIME_MODULES, rawCfg?.modules || {});
  const themeVars = rawCfg?.themeVars && typeof rawCfg.themeVars === 'object' ? rawCfg.themeVars : {};
  const darkThemeVars = rawCfg?.darkThemeVars && typeof rawCfg.darkThemeVars === 'object' ? rawCfg.darkThemeVars : {};

  const coreDict = readJsonOrFallback(CORE_I18N_FILE, {});
  const overrideDict = readJsonOrFallback(userI18nFile, {});
  const mergedDict = Object.assign({}, coreDict, overrideDict);
  delete mergedDict._comment;

  const baseCss = readTextOrEmpty(CORE_BASE_CSS_FILE);
  const customCss = readTextOrEmpty(userCssFile);
  const customJs = readTextOrEmpty(userJsFile);
  cachedRuntimeTemplate = readTextOrEmpty(CORE_RUNTIME_FILE);

  activeConfig = {
    enabled,
    paused,
    safeModeActive,
    autoRelaunch,
    contextLimit: Number(rawCfg?.contextLimit) > 0 ? Number(rawCfg.contextLimit) : 256000,
    contextLimitOverride: Number(rawCfg?.contextLimitOverride) > 0 ? Number(rawCfg.contextLimitOverride) : 0,
    modules,
    cjkFontScale: rawCfg.cjkFontScale,
    uiState: rawCfg.uiState,
    endpoints
  };

  cachedBootPayloadBase = {
    version: cachedVersion,
    platform: process.platform,
    enabled,
    config: rawCfg || {},
    modules,
    studioPrefs,
    pendingHostSeed: readJsonOrFallback(PENDING_HOST_SEED_FILE, null),
    themeVars,
    darkThemeVars,
    cssText: baseCss,
    customCss,
    customJs,
    dict: mergedDict
  };

  cachedBundleHash = crypto
    .createHash('sha1')
    .update(JSON.stringify(cachedBootPayloadBase))
    .update(cachedRuntimeTemplate)
    .digest('hex')
    .slice(0, 12);

  return true;
}

export function buildRuntimeScript(hostThemeMode = null, rpcToken = '', rpcSessionId = '') {
  if (!cachedRuntimeTemplate || !cachedBootPayloadBase) return '';
  const extra = {};
  if (hostThemeMode) extra.hostThemeMode = hostThemeMode;
  if (rpcToken) extra.rpcToken = rpcToken;
  if (rpcSessionId) extra.rpcSessionId = rpcSessionId;
  const payload = Object.keys(extra).length > 0 ? Object.assign({}, cachedBootPayloadBase, extra) : cachedBootPayloadBase;
  return cachedRuntimeTemplate.replace('(__AG_BOOT_PAYLOAD__);', () => `(${JSON.stringify(payload)});`);
}
