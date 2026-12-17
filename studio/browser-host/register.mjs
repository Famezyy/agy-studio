/**
 * Cross-platform per-user Chrome Native Messaging host manifest generator & installer
 * for `dev.agystudio.browser_host` (macOS, Windows, Linux).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAtomicUtf8 } from '../../core/shared/fs-atomic.mjs';

export const NATIVE_HOST_NAME = 'dev.agystudio.browser_host';
export const DEV_EXTENSION_ID = 'kbeklfpgnhijdddadmbhadehbeipimlg';
export const CHROME_EXTENSION_ID_RE = /^[a-p]{32}$/;

const DEFAULT_HOST_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'host.mjs');

export function buildAllowedOrigins(extensionIds = [DEV_EXTENSION_ID]) {
  const list = Array.isArray(extensionIds) && extensionIds.length ? extensionIds : [DEV_EXTENSION_ID];
  const out = [];
  for (const raw of list) {
    const id = String(raw || '').trim();
    if (!CHROME_EXTENSION_ID_RE.test(id)) {
      throw new Error(`Invalid Chrome extension ID: ${id}`);
    }
    const origin = `chrome-extension://${id}/`;
    if (!out.includes(origin)) out.push(origin);
  }
  return out;
}

export function buildNativeHostManifest({
  name = NATIVE_HOST_NAME,
  description = 'AGY Studio Automation Broker Native Messaging Host',
  hostPath,
  extensionIds = [DEV_EXTENSION_ID],
} = {}) {
  if (!hostPath || typeof hostPath !== 'string') {
    throw new Error('hostPath is required for Native Messaging host manifest');
  }
  return {
    name,
    description,
    path: hostPath,
    type: 'stdio',
    allowed_origins: buildAllowedOrigins(extensionIds),
  };
}

function shellQuotePosix(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

export function buildMacLauncherScript({ nodePath = process.execPath, hostScriptPath = DEFAULT_HOST_SCRIPT } = {}) {
  return `#!/bin/sh\nexec ${shellQuotePosix(nodePath)} ${shellQuotePosix(hostScriptPath)} "$@"\n`;
}

export function buildWindowsWrapperScript({ nodePath = process.execPath, hostScriptPath = DEFAULT_HOST_SCRIPT } = {}) {
  const esc = (s) => String(s).replace(/"/g, '""');
  return `@echo off\r\n"${esc(nodePath)}" "${esc(hostScriptPath)}" %*\r\n`;
}

export function buildWindowsRegistryPlan({ manifestPath, name = NATIVE_HOST_NAME } = {}) {
  const key = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${name}`;
  return {
    key,
    valueName: '(Default)',
    valueType: 'REG_SZ',
    valueData: manifestPath,
    command: 'reg.exe',
    args: ['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'],
  };
}

export function resolveNativeHostPaths({
  platform = process.platform,
  homeDir = os.homedir(),
  stateDir,
  name = NATIVE_HOST_NAME,
} = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const baseState = stateDir || pathMod.join(homeDir, '.gemini', 'antigravity', 'anti-claude');
  const hostDir = pathMod.join(baseState, 'browser-host');

  if (platform === 'win32') {
    return {
      platform,
      manifestPath: pathMod.join(hostDir, `${name}.json`),
      launcherPath: pathMod.join(hostDir, 'run-host.cmd'),
    };
  }
  if (platform === 'darwin') {
    return {
      platform,
      manifestPath: pathMod.join(
        homeDir,
        'Library',
        'Application Support',
        'Google',
        'Chrome',
        'NativeMessagingHosts',
        `${name}.json`
      ),
      launcherPath: pathMod.join(hostDir, 'run-host.sh'),
    };
  }
  return {
    platform,
    manifestPath: pathMod.join(homeDir, '.config', 'google-chrome', 'NativeMessagingHosts', `${name}.json`),
    launcherPath: pathMod.join(hostDir, 'run-host.sh'),
  };
}

export function registerNativeHost({
  dryRun = false,
  platform = process.platform,
  homeDir = os.homedir(),
  stateDir,
  nodePath = process.execPath,
  hostScriptPath = DEFAULT_HOST_SCRIPT,
  extensionIds = [DEV_EXTENSION_ID],
  name = NATIVE_HOST_NAME,
  fsImpl = fs,
  execFileSyncImpl = execFileSync,
} = {}) {
  const { manifestPath, launcherPath } = resolveNativeHostPaths({ platform, homeDir, stateDir, name });
  const launcherContent = platform === 'win32'
    ? buildWindowsWrapperScript({ nodePath, hostScriptPath })
    : buildMacLauncherScript({ nodePath, hostScriptPath });
  const manifest = buildNativeHostManifest({ name, hostPath: launcherPath, extensionIds });
  const registryPlan = platform === 'win32'
    ? buildWindowsRegistryPlan({ manifestPath, name })
    : null;

  if (!dryRun) {
    writeAtomicUtf8(launcherPath, launcherContent, {
      fsImpl,
      platform,
      mode: platform === 'win32' ? undefined : 0o755,
      enforceMode: platform !== 'win32',
    });
    writeAtomicUtf8(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      fsImpl,
      platform,
      mode: platform === 'win32' ? undefined : 0o644,
    });
    if (registryPlan) {
      execFileSyncImpl(registryPlan.command, registryPlan.args, {
        windowsHide: true,
        shell: false,
        stdio: 'ignore',
      });
    }
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    platform,
    name,
    manifestPath,
    launcherPath,
    manifest,
    launcherContent,
    registryPlan,
  };
}
