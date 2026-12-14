/**
 * AGY Studio Config CLI — deterministic get/set/reset over studio-prefs.json.
 */
import {
  DEFAULT_STUDIO_PREFS,
  UI_MODULE_KEYS,
  VALID_CJK_SCALES,
} from './shared/prefs-schema.mjs';
import { inspectEffectiveConfig, saveStudioPrefs, saveUiPrefs } from '../core/daemon/prefs-bundle.mjs';
const UI_MODULE_KEY_SET = new Set(UI_MODULE_KEYS);

export const CONFIG_VALID_KEYS = Object.freeze([
  'enabled',
  'cjkFontScale',
  ...UI_MODULE_KEYS,
]);

function parseBoolValue(raw, key) {
  if (typeof raw === 'boolean') return raw;
  const normalized = String(raw ?? '').trim().toLowerCase();
  if (normalized === 'true' || normalized === 'on' || normalized === '1') return true;
  if (normalized === 'false' || normalized === 'off' || normalized === '0') return false;
  throw new Error(`Invalid boolean value "${raw}" for "${key}" (expected: true | false | on | off | 1 | 0)`);
}

function parseCjkScaleValue(raw) {
  const normalized = String(raw ?? '').trim().replace(/%$/, '');
  if (VALID_CJK_SCALES.has(normalized)) return normalized;
  throw new Error(
    `Invalid cjkFontScale "${raw}" (expected: ${Array.from(VALID_CJK_SCALES).join(' | ')})`
  );
}

function unknownKeyError(key) {
  return new Error(`Unknown config key "${key}". Valid keys: ${CONFIG_VALID_KEYS.join(', ')}`);
}

export function handleConfigCommand(args = [], opts = {}) {
  const list = Array.isArray(args) ? args : [];
  const [rawSub = 'get', ...rest] = list;
  const sub = String(rawSub || 'get').trim().toLowerCase();

  if (sub === 'help' || sub === '--help' || sub === '-h') {
    return {
      ok: true,
      command: 'config',
      subcommand: 'help',
      validKeys: [...CONFIG_VALID_KEYS],
      usage: [
        'node studio/cli.mjs config get [key]',
        'node studio/cli.mjs config list',
        'node studio/cli.mjs config set <key> <value>',
        'node studio/cli.mjs config set <key>=<value>',
        'node studio/cli.mjs config reset',
      ],
    };
  }

  if (sub === 'get' || sub === 'list') {
    const inspected = inspectEffectiveConfig(opts);
    const tokens = rest.filter((tok) => typeof tok === 'string' && tok !== '--json' && !tok.startsWith('--'));
    const key = sub === 'list' ? '' : String(tokens[0] || '').trim();
    const base = {
      ok: true,
      command: 'config',
      subcommand: 'get',
      enabled: inspected.enabled,
      paused: inspected.paused,
      safeModeActive: inspected.safeModeActive,
      cjkFontScale: inspected.cjkFontScale,
      effectiveModules: inspected.effectiveModules,
      uiState: inspected.uiState,
      uiPrefsUpdatedAt: inspected.uiPrefsUpdatedAt,
      installEpoch: inspected.installEpoch,
      sources: inspected.sources,
      paths: inspected.paths,
    };
    if (!key) return base;
    if (key === 'enabled') {
      return {
        ...base,
        key: 'enabled',
        value: inspected.enabled,
        source: inspected.sources.enabled,
      };
    }
    if (key === 'cjkFontScale') {
      return {
        ...base,
        key: 'cjkFontScale',
        value: inspected.cjkFontScale,
        source: inspected.sources.cjkFontScale,
      };
    }
    if (UI_MODULE_KEY_SET.has(key)) {
      return {
        ...base,
        key,
        value: inspected.effectiveModules[key],
        source: inspected.sources[key] || 'default',
      };
    }
    throw unknownKeyError(key);
  }

  if (sub === 'set') {
    const tokens = rest.filter((tok) => tok !== '--json');
    if (tokens.length === 0) {
      throw new Error(
        `Usage: node studio/cli.mjs config set <key> <value> (or <key>=<value>). Valid keys: ${CONFIG_VALID_KEYS.join(', ')}`
      );
    }
    let key = '';
    let rawVal;
    const first = String(tokens[0] ?? '');
    const eqIdx = first.indexOf('=');
    if (eqIdx > 0) {
      key = first.slice(0, eqIdx).trim();
      rawVal = first.slice(eqIdx + 1);
    } else {
      key = first.trim();
      if (tokens.length < 2) {
        throw new Error(`Missing value for config key "${key}". Usage: node studio/cli.mjs config set ${key} <value>`);
      }
      rawVal = tokens[1];
    }

    if (key === 'enabled') {
      const value = parseBoolValue(rawVal, 'enabled');
      const saved = saveStudioPrefs({ enabled: value }, opts);
      if (!saved.ok) throw new Error(`Failed to save enabled: ${saved.error}`);
      const effective = inspectEffectiveConfig(opts);
      const warnings = [];
      if (value === false) {
        warnings.push('AGY Studio injection disabled (enabled=false in studio-prefs.json). Set enabled=true to re-enable.');
      } else if (effective.paused || effective.safeModeActive) {
        warnings.push('Daemon is currently paused or in safeMode; run `node studio/cli.mjs on` to resume injection.');
      }
      return {
        ok: true,
        command: 'config',
        subcommand: 'set',
        key: 'enabled',
        value,
        effective,
        note: `Updated enabled=${value} in ${effective.paths.studioPrefsFile}. Daemon will hot-reload automatically within ~2.5s.`,
        warnings,
      };
    }

    if (key === 'cjkFontScale') {
      const value = parseCjkScaleValue(rawVal);
      const saved = saveUiPrefs({ cjkFontScale: value }, opts);
      if (!saved?.ok) {
        throw new Error(`Failed to save cjkFontScale: ${saved?.error || 'unknown'}`);
      }
      const effective = inspectEffectiveConfig(opts);
      return {
        ok: true,
        command: 'config',
        subcommand: 'set',
        key: 'cjkFontScale',
        value,
        effective,
        note: `Saved cjkFontScale=${value} to ${effective.paths.studioPrefsFile}. Daemon will hot-reload automatically within ~2.5s.`,
        warnings: [],
      };
    }

    if (UI_MODULE_KEY_SET.has(key)) {
      const value = parseBoolValue(rawVal, key);
      const saved = saveUiPrefs({ modules: { [key]: value } }, opts);
      if (!saved?.ok) {
        throw new Error(`Failed to save ${key}: ${saved?.error || 'unknown'}`);
      }
      const effective = inspectEffectiveConfig(opts);
      const warnings = [];
      if (key === 'customCss' && value === false) {
        warnings.push(
          'Disabling customCss turns off AGY Studio stylesheets; Studio UI overlays will degrade to native Antigravity UI until re-enabled.'
        );
      } else if (key === 'customJs' && value === false) {
        warnings.push(
          'Disabling customJs turns off AGY Studio runtime scripts and UI modules until re-enabled.'
        );
      }
      return {
        ok: true,
        command: 'config',
        subcommand: 'set',
        key,
        value,
        effective,
        note: `Saved modules.${key}=${value} to ${effective.paths.studioPrefsFile}. Daemon will hot-reload automatically within ~2.5s.`,
        warnings,
      };
    }

    throw unknownKeyError(key);
  }

  if (sub === 'reset') {
    const saved = saveUiPrefs(
      { modules: DEFAULT_STUDIO_PREFS.uiModules, cjkFontScale: DEFAULT_STUDIO_PREFS.cjkFontScale },
      opts
    );
    if (!saved?.ok) {
      throw new Error(`Failed to reset UI modules: ${saved?.error || 'unknown'}`);
    }
    const effective = inspectEffectiveConfig(opts);
    return {
      ok: true,
      command: 'config',
      subcommand: 'reset',
      modules: saved.modules,
      cjkFontScale: saved.cjkFontScale,
      effective,
      note: `Reset UI modules to defaults in ${effective.paths.studioPrefsFile}. Daemon will hot-reload automatically within ~2.5s.`,
      warnings: [],
    };
  }

  throw new Error(`Unknown config subcommand: ${rawSub}\nUse: get [key] | list | set <key> <value> | reset`);
}
