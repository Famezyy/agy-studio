/**
 * Managed `maga-fast-io` Plugin Service & Legacy `~/.gemini/AGENTS.md` Migrator.
 * - Default-on, toggleable via `studio-prefs.json` (`fastIoRulesEnabled`) or explicit enable/disable mode.
 * - Keeps `~/.gemini/AGENTS.md` untouched except when atomically migrating/stripping any pre-existing
 *   `<!-- BEGIN agy-fast-io-pruned -->` ... `<!-- END agy-fast-io-pruned -->` block.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HOME, STATE_DIR, writeAtomicUtf8 } from '../../core/daemon/env.mjs';
import { isPluginInstalled, syncManagedPlugin } from './plugin-sync.mjs';
import { resolveCanonicalRpcAction } from '../shared/rpc-contract.mjs';

export const FAST_IO_PLUGIN_NAME = 'maga-fast-io';
export const FAST_IO_LEGACY_BEGIN = '<!-- BEGIN agy-fast-io-pruned -->';
export const FAST_IO_LEGACY_END = '<!-- END agy-fast-io-pruned -->';
export const FAST_IO_ACTIONS = new Set(['studio.fastIo.sync']);

const PLUGIN_FILES = ['plugin.json', 'rules/AGENTS.md'];
const REQUIRED_PLUGIN_FILES = ['plugin.json', 'rules/AGENTS.md'];

function stripMarkedBlock(content, beginMarker, endMarker) {
  const start = content.indexOf(beginMarker);
  if (start === -1) return content;
  const end = content.indexOf(endMarker, start);
  if (end === -1) return content;
  const before = content.slice(0, start).replace(/\s+$/, '');
  const after = content.slice(end + endMarker.length).replace(/^\s+/, '');
  if (before && after) return `${before}\n\n${after}`;
  return before || after;
}

export function isFastIoPluginInstalled(opts = {}) {
  return isPluginInstalled(FAST_IO_PLUGIN_NAME, REQUIRED_PLUGIN_FILES, opts);
}

export function hasLegacyFastIoAgentsMdRule(agentsMdPath = path.join(HOME, '.gemini', 'AGENTS.md')) {
  try {
    if (!fs.existsSync(agentsMdPath)) return false;
    return fs.readFileSync(agentsMdPath, 'utf8').includes(FAST_IO_LEGACY_BEGIN);
  } catch {
    return false;
  }
}

export function stripLegacyFastIoAgentsMdRule(agentsMdPath = path.join(HOME, '.gemini', 'AGENTS.md')) {
  if (!fs.existsSync(agentsMdPath)) {
    return { ok: true, removed: false, path: agentsMdPath };
  }
  const existing = fs.readFileSync(agentsMdPath, 'utf8');
  const start = existing.indexOf(FAST_IO_LEGACY_BEGIN);
  if (start === -1 || existing.indexOf(FAST_IO_LEGACY_END, start) === -1) {
    return { ok: true, removed: false, path: agentsMdPath };
  }
  const cleaned = stripMarkedBlock(existing, FAST_IO_LEGACY_BEGIN, FAST_IO_LEGACY_END).trim();
  writeAtomicUtf8(agentsMdPath, cleaned ? `${cleaned}\n` : '');
  return { ok: true, removed: true, path: agentsMdPath };
}

export function syncFastIoPlugin({ remove = false } = {}, opts = {}) {
  return syncManagedPlugin(
    {
      pluginName: FAST_IO_PLUGIN_NAME,
      pluginFiles: PLUGIN_FILES,
      requiredFiles: REQUIRED_PLUGIN_FILES,
      remove,
    },
    opts
  );
}

export function inspectStudioPrefsFile(studioPrefsPath, { fsImpl = fs } = {}) {
  const prefsPath = studioPrefsPath || path.join(STATE_DIR, 'studio-prefs.json');
  try {
    if (typeof fsImpl.existsSync === 'function' && !fsImpl.existsSync(prefsPath)) {
      return { status: 'missing', prefs: null, path: prefsPath };
    }
    const text = String(fsImpl.readFileSync(prefsPath, 'utf8')).replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'unreadable', prefs: null, path: prefsPath, error: 'invalid_json_object' };
    }
    return { status: 'ok', prefs: parsed, path: prefsPath };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { status: 'missing', prefs: null, path: prefsPath };
    }
    return { status: 'unreadable', prefs: null, path: prefsPath, error: String(err?.message || err || 'read_failed') };
  }
}

export function isLegacySelfUpdateInstall({ stateDir = STATE_DIR, ppid = process.ppid, fsImpl = fs } = {}) {
  const parentPid = Number(ppid);
  if (!Number.isFinite(parentPid) || parentPid <= 0) return false;
  const statusPath = path.join(stateDir, 'update-status.json');
  try {
    if (typeof fsImpl.existsSync === 'function' && !fsImpl.existsSync(statusPath)) return false;
    const text = String(fsImpl.readFileSync(statusPath, 'utf8')).replace(/^\uFEFF/, '');
    const status = JSON.parse(text);
    return Boolean(status?.inProgress === true && Number(status?.workerPid) === parentPid);
  } catch {
    return false;
  }
}

export function resolveFastIoRulesEnabled({ studioPrefsPath, explicitMode, fsImpl = fs } = {}) {
  if (explicitMode === 'disable') return false;
  if (explicitMode === 'enable') return true;
  const inspected = inspectStudioPrefsFile(studioPrefsPath, { fsImpl });
  if (inspected.status === 'ok' && typeof inspected.prefs.fastIoRulesEnabled === 'boolean') {
    return inspected.prefs.fastIoRulesEnabled;
  }
  return true;
}

export function resolveInstallFastIoAction({
  skipRulesSync = false,
  enableRulesSync = false,
  stateDir = STATE_DIR,
  studioPrefsPath,
  ppid = process.ppid,
  fsImpl = fs,
} = {}) {
  const prefsPath = studioPrefsPath || path.join(stateDir, 'studio-prefs.json');
  const invokedBySelfUpdate = isLegacySelfUpdateInstall({ stateDir, ppid, fsImpl });
  if (invokedBySelfUpdate) {
    return {
      mode: 'auto',
      invokedBySelfUpdate: true,
      shouldPersist: false,
      persistValue: null,
      prefsStatus: inspectStudioPrefsFile(prefsPath, { fsImpl }).status,
    };
  }
  if (!skipRulesSync && !enableRulesSync) {
    return {
      mode: 'auto',
      invokedBySelfUpdate: false,
      shouldPersist: false,
      persistValue: null,
      prefsStatus: inspectStudioPrefsFile(prefsPath, { fsImpl }).status,
    };
  }
  const inspected = inspectStudioPrefsFile(prefsPath, { fsImpl });
  const fastIoEnabled = !skipRulesSync;
  return {
    mode: skipRulesSync ? 'disable' : 'enable',
    invokedBySelfUpdate: false,
    shouldPersist: inspected.status === 'missing' || inspected.status === 'ok',
    persistValue: fastIoEnabled,
    prefsStatus: inspected.status,
  };
}

/**
 * Reconciles `maga-fast-io` plugin state without writing into `~/.gemini/AGENTS.md`.
 * - `mode: 'enable'`: installs/updates `maga-fast-io` plugin and atomically strips any legacy `~/.gemini/AGENTS.md` block.
 * - `mode: 'disable'`: removes `maga-fast-io` plugin and atomically strips any legacy `~/.gemini/AGENTS.md` block.
 * - `mode: 'auto'`: resolves `enabled` (or `studio-prefs.json` `fastIoRulesEnabled`, defaulting to `true`),
 *   migrates/strips any legacy `~/.gemini/AGENTS.md` block, and installs or removes `maga-fast-io` accordingly.
 */
export function reconcileFastIoRules({
  mode = 'auto',
  enabled,
  agentsMdPath,
  pluginsDir,
  pluginSrcDir,
  studioPrefsPath,
} = {}) {
  const targetAgentsMd = agentsMdPath || path.join(HOME, '.gemini', 'AGENTS.md');
  const pluginOpts = {};
  if (pluginsDir) pluginOpts.pluginsDir = pluginsDir;
  if (pluginSrcDir) pluginOpts.pluginSrcDir = pluginSrcDir;

  const alreadyInstalled = isFastIoPluginInstalled(pluginOpts);

  if (mode === 'disable') {
    const legacy = stripLegacyFastIoAgentsMdRule(targetAgentsMd);
    const plugin = syncFastIoPlugin({ remove: true }, pluginOpts);
    return {
      ok: Boolean(legacy.ok && plugin.ok),
      mode,
      installed: false,
      migratedFromLegacy: false,
      legacyRemoved: legacy.removed,
      removed: Boolean(legacy.removed || alreadyInstalled),
      plugin,
      legacy,
    };
  }

  if (mode === 'enable') {
    const legacy = stripLegacyFastIoAgentsMdRule(targetAgentsMd);
    const plugin = syncFastIoPlugin({ remove: false }, pluginOpts);
    return {
      ok: Boolean(legacy.ok && plugin.ok),
      mode,
      installed: Boolean(plugin.installed),
      migratedFromLegacy: legacy.removed,
      legacyRemoved: legacy.removed,
      plugin,
      legacy,
    };
  }

  // mode === 'auto'
  const desired = typeof enabled === 'boolean' ? enabled : resolveFastIoRulesEnabled({ studioPrefsPath });
  if (!desired) {
    const legacy = stripLegacyFastIoAgentsMdRule(targetAgentsMd);
    const plugin = syncFastIoPlugin({ remove: true }, pluginOpts);
    return {
      ok: Boolean(legacy.ok && plugin.ok),
      mode,
      installed: false,
      disabledByPref: true,
      migratedFromLegacy: false,
      legacyRemoved: legacy.removed,
      removed: Boolean(legacy.removed || alreadyInstalled),
      plugin,
      legacy,
    };
  }

  const legacy = stripLegacyFastIoAgentsMdRule(targetAgentsMd);
  const plugin = syncFastIoPlugin({ remove: false }, pluginOpts);
  return {
    ok: Boolean(legacy.ok && plugin.ok),
    mode,
    installed: Boolean(plugin.installed),
    migratedFromLegacy: legacy.removed,
    legacyRemoved: legacy.removed,
    keptExisting: Boolean(alreadyInstalled && !legacy.removed),
    plugin,
    legacy,
  };
}

export async function handleFastIoRpc(action, payload = {}, opts = {}) {
  switch (resolveCanonicalRpcAction(action)) {
    case 'studio.fastIo.sync': {
      const shouldRemove = payload?.remove === true || payload?.enabled === false;
      return reconcileFastIoRules({ mode: shouldRemove ? 'disable' : 'enable', ...opts });
    }
    default:
      return { ok: false, error: `unsupported_fast_io_action:${action}` };
  }
}
