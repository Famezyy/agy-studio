/**
 * Independent Pinned `cua-driver` Supervisor for AGY Studio Computer Use.
 * Enforces Studio-owned private socket/PID isolation, macOS Aqua LaunchAgent
 * (`CuaDriver.app` TCC attribution, `KeepAlive=false`), Windows standard-integrity
 * interactive logon task specs, ephemeral bounded capability manifests, and
 * independent revocation with expected-PID stop fallback.
 */
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ERROR_CODES,
  SAFE_ID_RE,
  TASK_ABS_TTL_MS,
  TASK_IDLE_TTL_MS,
} from '../../../../shared/automation-protocol.mjs';
import { createDefaultCuaDriverClient } from './driver-client.mjs';
import { isGovernedBrowserTarget } from './identity.mjs';

const execFileAsync = promisify(execFile);

export const PINNED_CUA_DRIVER_VERSION = '0.76.3';
export const MAC_SYSTEM_CUA_APP_PATH = '/Applications/CuaDriver.app';
export const MAC_SYSTEM_CUA_BINARY_PATH = '/Applications/CuaDriver.app/Contents/MacOS/cua-driver';

export const PINNED_CUA_DRIVER_RELEASE = Object.freeze({
  version: PINNED_CUA_DRIVER_VERSION,
  macArchiveName: `cua-driver-rs-${PINNED_CUA_DRIVER_VERSION}-darwin-universal.tar.gz`,
  macAppBundleName: 'CuaDriver.app',
  macExecutableRelPath: 'CuaDriver.app/Contents/MacOS/cua-driver',
  winExecutableName: 'cua-driver.exe',
  sha256: Object.freeze({
    'darwin-universal': `sha256:pending-release-darwin-universal-cua-driver-${PINNED_CUA_DRIVER_VERSION}`,
    'darwin-arm64': `sha256:pending-release-darwin-arm64-cua-driver-${PINNED_CUA_DRIVER_VERSION}`,
    'darwin-x64': `sha256:pending-release-darwin-x64-cua-driver-${PINNED_CUA_DRIVER_VERSION}`,
    'win32-x64': `sha256:pending-release-win32-x64-cua-driver-${PINNED_CUA_DRIVER_VERSION}`,
  }),
});

export const FORBIDDEN_CUA_CAPABILITIES = Object.freeze([
  'existing_profile',
  'arbitrary_process_launch',
  'system_clipboard',
  'shell_execution',
  'process_termination',
  'full_display_capture',
  'unrestricted',
]);

export const ALLOWED_CUA_CAPABILITIES = Object.freeze([
  'window_observe',
  'window_accessibility',
  'window_input',
  'window_display_preview',
]);

export const CUA_DRIVER_ALLOWED_TOOLS = Object.freeze([
  'list_apps',
  'list_windows',
  'get_window_state',
  'click',
  'double_click',
  'right_click',
  'type_text',
  'set_value',
  'press_key',
  'hotkey',
  'scroll',
  'drag',
  'invoke_menu',
  'verify_state',
  'start_session',
  'end_session',
  'get_session',
  'list_sessions',
  'check_permissions',
  'health_report',
]);

export const CUA_DRIVER_DENIED_TOOLS = Object.freeze([
  'launch_app',
  'kill_app',
  'clipboard_read',
  'clipboard_write',
  'get_desktop_state',
  'run_script',
  'set_config',
  'browser_prepare',
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_pointer',
  'browser_select',
  'browser_dialog',
  'browser_download',
  'browser_set_input_files',
  'get_browser_state',
  'page',
]);

const FORBIDDEN_CAP_SET = new Set(FORBIDDEN_CUA_CAPABILITIES);
const ALLOWED_CAP_SET = new Set(ALLOWED_CUA_CAPABILITIES);
const DISALLOWED_MAC_WRAPPER_RE = /(?:^|[\\/])(?:node|fnm|nvm|sh|bash|zsh|python3?|osascript)(?:\s|$)/i;
const GLOBAL_CUA_SOCK_BLOCKLIST = Object.freeze(['/tmp/cua-driver.sock', '/var/run/cua-driver.sock']);

const xmlEscape = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function normalizeSha256Hex(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim().toLowerCase().replace(/^sha256:/, '');
  return /^[0-9a-f]{64}$/.test(s) ? s : '';
}

export function resolveStudioCuaPaths({
  stateDir,
  homeDir,
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
  allowSystemApp,
} = {}) {
  const trimEnv = (val) => (typeof val === 'string' ? val.trim() : '');
  const defaultHostHome = path.resolve(os.homedir());
  const defaultHostState = path.resolve(defaultHostHome, '.gemini', 'antigravity', 'anti-claude');
  const resolvedHome = path.resolve(homeDir || defaultHostHome);
  const baseState = stateDir
    || trimEnv(env?.AGY_STUDIO_STATE_DIR)
    || trimEnv(env?.ANTI_CLAUDE_STATE_DIR)
    || path.join(resolvedHome, '.gemini', 'antigravity', 'anti-claude');
  const resolvedState = path.resolve(baseState);
  const runtimeDir = path.join(resolvedState, 'automation', 'cua');
  const pidFile = path.join(runtimeDir, 'cua-driver.pid');
  const manifestPath = path.join(runtimeDir, 'capability-manifest.json');
  const logPath = path.join(runtimeDir, 'cua-driver.log');

  let sockPath;
  if (platform === 'win32') {
    const hash16 = crypto.createHash('sha256').update(runtimeDir).digest('hex').slice(0, 16);
    sockPath = `\\\\.\\pipe\\agy-studio-cua-${hash16}`;
  } else {
    const candidate = path.join(runtimeDir, 'cua-driver.sock');
    if (Buffer.byteLength(candidate, 'utf8') > 95) {
      const hash12 = crypto.createHash('sha256').update(runtimeDir).digest('hex').slice(0, 12);
      sockPath = path.join(os.tmpdir(), `agy-cua-${hash12}`, 'c.sock');
    } else {
      sockPath = candidate;
    }
  }

  const studioAppBinaryPath = platform === 'win32'
    ? path.join(runtimeDir, PINNED_CUA_DRIVER_RELEASE.winExecutableName)
    : path.posix.join(runtimeDir.replace(/\\/g, '/'), PINNED_CUA_DRIVER_RELEASE.macExecutableRelPath);
  const systemAppBinaryPath = platform === 'darwin' ? MAC_SYSTEM_CUA_BINARY_PATH : null;
  const probeSystemApp = platform === 'darwin' && (
    allowSystemApp === true
    || (allowSystemApp !== false && resolvedState === defaultHostState && resolvedHome === defaultHostHome)
  );
  let appBinaryPath = studioAppBinaryPath;
  if (probeSystemApp && systemAppBinaryPath) {
    try {
      if (!fsImpl.existsSync(studioAppBinaryPath) && fsImpl.existsSync(systemAppBinaryPath)) {
        appBinaryPath = systemAppBinaryPath;
      }
    } catch {}
  }
  const launchAgentLabel = 'com.agy-studio.cua-driver';
  const launchAgentPlistPath = path.join(resolvedHome, 'Library', 'LaunchAgents', `${launchAgentLabel}.plist`);

  return {
    stateDir: resolvedState,
    runtimeDir,
    sockPath,
    pidFile,
    manifestPath,
    logPath,
    appBinaryPath,
    studioAppBinaryPath,
    systemAppBinaryPath,
    launchAgentLabel,
    launchAgentPlistPath,
    scheduledTaskName: 'AGYStudioCuaDriver',
  };
}

export function verifyCuaDriverChecksum(binaryPath, expectedSha256, { fsImpl = fs } = {}) {
  const expectedHex = normalizeSha256Hex(expectedSha256);
  if (!expectedHex) {
    return { ok: false, code: 'invalid_expected_sha256', message: 'Expected SHA-256 must be a 64-char hex digest' };
  }
  if (typeof binaryPath !== 'string' || !binaryPath.trim()) {
    return { ok: false, code: 'invalid_binary_path', message: 'binaryPath is required' };
  }
  let data;
  try {
    data = fsImpl.readFileSync(binaryPath);
  } catch (err) {
    return { ok: false, code: ERROR_CODES.HOST_MISSING, message: `Unable to read driver binary: ${err?.message || err}` };
  }
  const actualHex = crypto.createHash('sha256').update(data).digest('hex');
  const a = Buffer.from(actualHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  const match = a.length === b.length && crypto.timingSafeEqual(a, b);
  return match
    ? { ok: true, actualSha256: actualHex, expectedSha256: expectedHex }
    : { ok: false, code: ERROR_CODES.POLICY_BLOCKED, message: 'Pinned cua-driver SHA-256 verification failed', actualSha256: actualHex, expectedSha256: expectedHex };
}

export function buildCuaServeFlags({ sockPath, pidFile, manifestPath, permissionMode = 'bounded' } = {}) {
  if (permissionMode !== 'bounded') {
    throw Object.assign(
      new Error(`Unsupported cua-driver permission mode "${String(permissionMode)}": only "bounded" mode is permitted`),
      { code: ERROR_CODES.POLICY_BLOCKED },
    );
  }
  const flags = [
    '--socket', sockPath,
    '--pid-file', pidFile,
    '--permission-mode', 'bounded',
  ];
  if (manifestPath) {
    flags.push('--capability-manifest', manifestPath, '--approve-capability-manifest');
  }
  return flags;
}

export function buildCuaServeArgs(opts = {}) {
  return ['serve', ...buildCuaServeFlags(opts)];
}

export function buildMacCuaLaunchAgentPlist({
  label, appBinaryPath, sockPath, pidFile, manifestPath, logPath, stateDir, homeDir, env, fsImpl, allowSystemApp,
} = {}) {
  const defaults = resolveStudioCuaPaths({ stateDir, homeDir, env, platform: 'darwin', fsImpl, allowSystemApp });
  const resolvedLabel = label || defaults.launchAgentLabel;
  const resolvedBinary = appBinaryPath || defaults.appBinaryPath;
  const resolvedSock = sockPath || defaults.sockPath;
  const resolvedPidFile = pidFile || defaults.pidFile;
  const resolvedManifest = manifestPath === null ? '' : (manifestPath || defaults.manifestPath);
  const resolvedLogPath = logPath || defaults.logPath;

  const normalizedBinary = String(resolvedBinary || '').replace(/\\/g, '/');
  if (DISALLOWED_MAC_WRAPPER_RE.test(normalizedBinary) || !/\.app\/Contents\/MacOS\/[^/]+$/.test(normalizedBinary)) {
    throw Object.assign(
      new Error('macOS LaunchAgent must invoke the signed CuaDriver.app executable directly (never node/fnm/shell wrappers)'),
      { code: ERROR_CODES.POLICY_BLOCKED },
    );
  }
  if (GLOBAL_CUA_SOCK_BLOCKLIST.includes(resolvedSock)) {
    throw Object.assign(
      new Error('Studio cua-driver socket must remain isolated from global cua-driver sockets'),
      { code: ERROR_CODES.POLICY_BLOCKED },
    );
  }

  const programArguments = [
    resolvedBinary,
    ...buildCuaServeArgs({
      sockPath: resolvedSock,
      pidFile: resolvedPidFile,
      manifestPath: resolvedManifest,
      permissionMode: 'bounded',
    }),
  ];

  const config = {
    Label: resolvedLabel,
    ProgramArguments: programArguments,
    LimitLoadToSessionType: 'Aqua',
    KeepAlive: false,
    RunAtLoad: false,
    ProcessType: 'Interactive',
    StandardOutPath: resolvedLogPath,
    StandardErrorPath: resolvedLogPath,
  };

  const argsXml = programArguments.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join('\n');
  const plistXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key>\n  <string>${xmlEscape(config.Label)}</string>`,
    `  <key>ProgramArguments</key>\n  <array>\n${argsXml}\n  </array>`,
    '  <key>LimitLoadToSessionType</key>\n  <string>Aqua</string>',
    '  <key>KeepAlive</key>\n  <false/>',
    '  <key>RunAtLoad</key>\n  <false/>',
    '  <key>ProcessType</key>\n  <string>Interactive</string>',
    `  <key>StandardOutPath</key>\n  <string>${xmlEscape(config.StandardOutPath)}</string>`,
    `  <key>StandardErrorPath</key>\n  <string>${xmlEscape(config.StandardErrorPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');

  return { label: resolvedLabel, plistPath: defaults.launchAgentPlistPath, config, plistXml };
}

export function validateWinInteractiveSession(sessionContext = {}) {
  if (!sessionContext || typeof sessionContext !== 'object') return { ok: true };
  if (sessionContext.sessionId === 0 || sessionContext.isSession0 === true) {
    return { ok: false, code: ERROR_CODES.POLICY_BLOCKED, reason: 'session_0_rejected', message: 'Windows Session 0 is not permitted for interactive GUI automation' };
  }
  if (sessionContext.desktopLocked === true || sessionContext.workstationLocked === true) {
    return { ok: false, code: ERROR_CODES.TARGET_SUSPENDED, reason: 'locked_desktop_rejected', message: 'Locked Windows desktop cannot receive GUI automation input' };
  }
  const integrity = String(sessionContext.integrityLevel || '').toLowerCase();
  if (sessionContext.elevated === true || integrity === 'high' || integrity === 'system') {
    return { ok: false, code: ERROR_CODES.ELEVATION_REFUSED, reason: 'elevated_target_rejected', message: 'Elevated Windows processes or high-integrity tokens are refused' };
  }
  return { ok: true };
}

export function buildWinCuaScheduledTaskSpec({
  taskName, binaryPath, sockPath, pidFile, manifestPath, userId = '', sessionContext, stateDir, homeDir, env,
} = {}) {
  const sessionCheck = validateWinInteractiveSession(sessionContext);
  if (!sessionCheck.ok) {
    throw Object.assign(new Error(sessionCheck.message), { code: sessionCheck.code, reason: sessionCheck.reason });
  }
  const defaults = resolveStudioCuaPaths({ stateDir, homeDir, env, platform: 'win32' });
  const resolvedName = taskName || defaults.scheduledTaskName;
  const resolvedBinary = binaryPath || defaults.appBinaryPath;
  const resolvedSock = sockPath || defaults.sockPath;
  const resolvedPidFile = pidFile || defaults.pidFile;
  const resolvedManifest = manifestPath === null ? '' : (manifestPath || defaults.manifestPath);

  const argTokens = buildCuaServeFlags({
    sockPath: resolvedSock,
    pidFile: resolvedPidFile,
    manifestPath: resolvedManifest,
    permissionMode: 'bounded',
  });
  const serveArgTokens = ['serve', ...argTokens];
  const quotedArgs = serveArgTokens.map((t) => `"${String(t).replace(/"/g, '\\"')}"`).join(' ');

  const spec = {
    TaskName: resolvedName,
    LogonType: 'InteractiveToken',
    RunLevel: 'LeastPrivilege',
    Command: resolvedBinary,
    Arguments: quotedArgs,
    ArgList: argTokens,
    ServeArgList: serveArgTokens,
    RestartOnFailure: false,
    DisallowSession0: true,
    RejectLockedDesktop: true,
    RejectElevatedTargets: true,
    StopIfGoingOnBatteries: false,
    MultipleInstances: 'IgnoreNew',
    ...(userId ? { UserId: userId } : {}),
  };

  const taskXml = [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <Principals><Principal id="Author">',
    ...(userId ? [`    <UserId>${xmlEscape(userId)}</UserId>`] : []),
    '    <LogonType>InteractiveToken</LogonType>',
    '    <RunLevel>LeastPrivilege</RunLevel>',
    '  </Principal></Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>false</StartWhenAvailable>',
    '    <Enabled>true</Enabled>',
    '  </Settings>',
    `  <Actions Context="Author"><Exec><Command>${xmlEscape(resolvedBinary)}</Command><Arguments>${xmlEscape(quotedArgs)}</Arguments></Exec></Actions>`,
    '</Task>',
    '',
  ].join('\n');

  return { taskName: resolvedName, spec, taskXml };
}

function normalizeAppEntry(entry) {
  if (typeof entry === 'string' && entry.trim()) return { appId: entry.trim() };
  if (!entry || typeof entry !== 'object') return null;
  const out = {};
  for (const key of ['appId', 'bundleId', 'executableName', 'displayName']) {
    if (typeof entry[key] === 'string' && entry[key].trim()) out[key] = entry[key].trim();
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function buildBoundedCapabilityManifest({
  allowedApps = [],
  idleTtlMs = TASK_IDLE_TTL_MS,
  absTtlMs = TASK_ABS_TTL_MS,
  requestedCapabilities = ALLOWED_CUA_CAPABILITIES,
  mode = 'bounded',
  sessionId,
  nowMs = Date.now(),
} = {}) {
  if (mode !== 'bounded') {
    throw Object.assign(new Error(`Unsupported capability mode "${String(mode)}": only "bounded" mode is permitted`), { code: ERROR_CODES.POLICY_BLOCKED });
  }
  if (sessionId !== undefined && !SAFE_ID_RE.test(String(sessionId))) {
    throw Object.assign(new Error('Invalid sessionId for capability manifest'), { code: 'invalid_session_id' });
  }
  const reqCaps = Array.isArray(requestedCapabilities) ? requestedCapabilities : [];
  for (const cap of reqCaps) {
    const key = String(cap || '').trim();
    if (FORBIDDEN_CAP_SET.has(key)) {
      throw Object.assign(new Error(`Forbidden cua-driver capability requested: ${key}`), { code: ERROR_CODES.POLICY_BLOCKED, forbiddenCapability: key });
    }
    if (!ALLOWED_CAP_SET.has(key)) {
      throw Object.assign(new Error(`Unknown cua-driver capability requested: ${key}`), { code: ERROR_CODES.POLICY_BLOCKED, capability: key });
    }
  }

  const clampedAbs = Math.max(1000, Math.min(TASK_ABS_TTL_MS, Number(absTtlMs) || TASK_ABS_TTL_MS));
  const clampedIdle = Math.max(1000, Math.min(clampedAbs, Number(idleTtlMs) || TASK_IDLE_TTL_MS));
  const normalizedAllowed = [];
  const excludedApps = [];
  for (const rawApp of Array.isArray(allowedApps) ? allowedApps : []) {
    const norm = normalizeAppEntry(rawApp);
    if (!norm) continue;
    if (isGovernedBrowserTarget(norm)) {
      excludedApps.push({ ...norm, reason: 'governed_browser_excluded' });
      continue;
    }
    normalizedAllowed.push(norm);
  }

  return {
    version: 1,
    pinnedDriverVersion: PINNED_CUA_DRIVER_VERSION,
    ephemeral: true,
    mode: 'bounded',
    ...(sessionId ? { sessionId } : {}),
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + clampedAbs).toISOString(),
    idleTtlMs: clampedIdle,
    absTtlMs: clampedAbs,
    allowedApps: normalizedAllowed,
    excludedApps,
    grantedCapabilities: [...new Set(reqCaps.map((c) => String(c).trim()))],
    deniedCapabilities: [...FORBIDDEN_CUA_CAPABILITIES],
    restrictions: {
      allowExistingProfile: false,
      allowArbitraryProcessLaunch: false,
      allowSystemClipboard: false,
      allowShellExecution: false,
      allowProcessTermination: false,
      allowFullDisplayCapture: false,
      allowUnrestricted: false,
    },
  };
}

export function serializeCuaDriverManifest(boundedManifest = {}) {
  const absMs = Math.max(60_000, Math.min(24 * 60 * 60_000, Number(boundedManifest?.absTtlMs) || TASK_ABS_TTL_MS));
  const idleMs = Math.max(60_000, Math.min(absMs, Number(boundedManifest?.idleTtlMs) || TASK_IDLE_TTL_MS));
  const absMin = Math.max(1, Math.round(absMs / 60_000));
  const idleMin = Math.max(1, Math.min(absMin, Math.round(idleMs / 60_000)));
  const apps = [];
  for (const app of Array.isArray(boundedManifest?.allowedApps) ? boundedManifest.allowedApps : []) {
    if (!app || typeof app !== 'object' || isGovernedBrowserTarget(app)) continue;
    const bundleId = typeof app.bundleId === 'string' && app.bundleId.trim()
      ? app.bundleId.trim()
      : (typeof app.appId === 'string' && app.appId.includes('.') ? app.appId.trim() : '');
    const executable = !bundleId && typeof app.executableName === 'string' && app.executableName.trim()
      ? app.executableName.trim()
      : (!bundleId && typeof app.appId === 'string' && app.appId.trim() ? app.appId.trim() : '');
    if (bundleId) {
      apps.push({ bundle_id: bundleId, windows: 'all', launch: false, terminate: 'deny' });
    } else if (executable) {
      apps.push({ executable, windows: 'all', launch: false, terminate: 'deny' });
    }
  }
  return {
    version: 3,
    expires_after: `${absMin}m`,
    idle_timeout: `${idleMin}m`,
    allow: { tools: [...CUA_DRIVER_ALLOWED_TOOLS] },
    deny: { tools: [...CUA_DRIVER_DENIED_TOOLS] },
    resources: {
      desktop: { display: true },
      ...(apps.length > 0 ? { apps } : {}),
    },
  };
}

export { createDefaultCuaDriverClient };

export function createCuaRuntimeSupervisor({
  stateDir, homeDir, env = process.env, platform = process.platform, binaryPath,
  execFileImpl = execFileAsync, fsImpl = fs, allowSystemApp,
  killImpl = (pid, sig) => process.kill(pid, sig),
  readProcessMetaImpl = null, revokeTimeoutMs = 5000,
} = {}) {
  const paths = resolveStudioCuaPaths({ stateDir, homeDir, env, platform, fsImpl, allowSystemApp });
  const driverBin = binaryPath || paths.appBinaryPath;
  let expectedPid = null;
  let expectedProcessStartTime = null;
  let runtimeGen = 0;

  function readRecordedPid() {
    try {
      if (!fsImpl.existsSync(paths.pidFile)) return null;
      const raw = String(fsImpl.readFileSync(paths.pidFile, 'utf8') || '').trim();
      if (!raw) return null;
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        const pid = Number(parsed?.pid);
        return Number.isInteger(pid) && pid > 1
          ? { pid, processStartTime: parsed?.processStartTime ?? null, runtimeGen: Number(parsed?.runtimeGen) || 0 }
          : null;
      }
      const pid = Number.parseInt(raw, 10);
      return Number.isInteger(pid) && pid > 1 ? { pid, processStartTime: null, runtimeGen: 0 } : null;
    } catch {
      return null;
    }
  }

  function registerRunningProcess({ pid, processStartTime = null, gen } = {}) {
    if (!Number.isInteger(pid) || pid <= 1) throw new Error('Runtime PID must be a positive integer > 1');
    runtimeGen = Number.isInteger(gen) && gen > 0 ? gen : runtimeGen + 1;
    expectedPid = pid;
    expectedProcessStartTime = processStartTime;
    return { pid: expectedPid, processStartTime: expectedProcessStartTime, runtimeGen };
  }

  async function stopExpectedRuntime({ expectedPid: overridePid, expectedProcessStartTime: overrideStart, signal = 'SIGTERM' } = {}) {
    const recorded = readRecordedPid();
    const targetPid = overridePid ?? expectedPid;
    if (!Number.isInteger(targetPid) || targetPid <= 1) {
      return { ok: false, stopped: false, reason: 'no_studio_runtime_pid' };
    }
    if (!recorded || recorded.pid !== targetPid) {
      return { ok: false, stopped: false, code: ERROR_CODES.POLICY_BLOCKED, reason: 'pid_mismatch_refused', expectedPid: targetPid, recordedPid: recorded?.pid ?? null };
    }
    const targetStart = overrideStart ?? expectedProcessStartTime ?? recorded.processStartTime;
    if (typeof readProcessMetaImpl === 'function') {
      const liveMeta = await readProcessMetaImpl(targetPid);
      if (!liveMeta || (targetStart && liveMeta.processStartTime && liveMeta.processStartTime !== targetStart)) {
        return { ok: false, stopped: false, code: ERROR_CODES.POLICY_BLOCKED, reason: 'process_start_time_mismatch_refused', expectedPid: targetPid };
      }
    }
    const stopArgs = ['stop', '--socket', paths.sockPath, '--expected-pid', String(targetPid)];
    try {
      const res = await execFileImpl(driverBin, stopArgs, { timeout: revokeTimeoutMs, windowsHide: true });
      if (expectedPid === targetPid) {
        expectedPid = null;
        expectedProcessStartTime = null;
      }
      return {
        ok: true,
        stopped: true,
        method: 'cua_driver_stop',
        pid: targetPid,
        args: stopArgs,
        stdout: String(res?.stdout || ''),
        stderr: String(res?.stderr || ''),
      };
    } catch {}
    try {
      killImpl(targetPid, signal);
      if (expectedPid === targetPid) {
        expectedPid = null;
        expectedProcessStartTime = null;
      }
      return { ok: true, stopped: true, method: 'expected_pid_stop', pid: targetPid, signal };
    } catch (err) {
      if (err?.code === 'ESRCH') return { ok: true, stopped: true, method: 'already_exited', pid: targetPid };
      return { ok: false, stopped: false, reason: 'kill_failed', message: String(err?.message || err), pid: targetPid };
    }
  }

  async function runDoctor({ fix = false } = {}) {
    const args = ['doctor', '--json', ...(fix ? ['--fix'] : [])];
    try {
      const res = await execFileImpl(driverBin, args, { timeout: revokeTimeoutMs, windowsHide: true });
      const stdout = String(res?.stdout || '').trim();
      let report = null;
      try { report = stdout ? JSON.parse(stdout) : null; } catch {}
      return { ok: true, args, report, stdout, stderr: String(res?.stderr || '') };
    } catch (err) {
      return { ok: false, args, message: String(err?.message || err) };
    }
  }

  async function runRevokeCommand(args, { fallbackStopOnFailure = true } = {}) {
    try {
      const res = await execFileImpl(driverBin, args, { timeout: revokeTimeoutMs, windowsHide: true });
      return { ok: true, method: 'cua_driver_revoke', args, stdout: String(res?.stdout || ''), stderr: String(res?.stderr || '') };
    } catch (err) {
      if (!fallbackStopOnFailure) {
        return { ok: false, method: 'cua_driver_revoke', args, message: String(err?.message || err) };
      }
      const fallback = await stopExpectedRuntime();
      return { ok: fallback.ok, method: fallback.ok ? 'expected_pid_stop_fallback' : 'revoke_and_fallback_failed', args, revokeError: String(err?.message || err), fallback };
    }
  }

  async function revokeSession(sessionId, opts = {}) {
    if (typeof sessionId !== 'string' || !SAFE_ID_RE.test(sessionId)) {
      return { ok: false, code: 'invalid_session_id', message: 'sessionId must match SAFE_ID_RE' };
    }
    return runRevokeCommand(['revoke', '--socket', paths.sockPath, '--session', sessionId], opts);
  }

  async function revokeAll(opts = {}) {
    return runRevokeCommand(['revoke', '--socket', paths.sockPath, '--all'], opts);
  }

  return {
    paths,
    sockPath: paths.sockPath,
    driverBin,
    pinnedVersion: PINNED_CUA_DRIVER_VERSION,
    getState: () => ({ expectedPid, expectedProcessStartTime, runtimeGen, sockPath: paths.sockPath, pidFile: paths.pidFile }),
    registerRunningProcess,
    readRecordedPid,
    stopExpectedRuntime,
    revokeSession,
    revokeAll,
    runDoctor,
    buildMacLaunchAgentPlist: (opts = {}) => buildMacCuaLaunchAgentPlist({ ...opts, stateDir: paths.stateDir, homeDir, env, fsImpl, allowSystemApp }),
    buildWinScheduledTaskSpec: (opts = {}) => buildWinCuaScheduledTaskSpec({ ...opts, stateDir: paths.stateDir, homeDir, env }),
    buildCapabilityManifest: (opts = {}) => buildBoundedCapabilityManifest(opts),
    verifyBinaryIntegrity: (sha256, bin = driverBin) => verifyCuaDriverChecksum(bin, sha256, { fsImpl }),
  };
}
