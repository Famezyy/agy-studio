/**
 * Exact Window Binding, Mixed-DPI Coordinate Mapping & Target Refusal Guards
 * for AGY Studio Computer Use.
 */
import {
  ERROR_CODES,
  RESULT_OUTCOMES,
} from '../../../../shared/automation-protocol.mjs';

const GOVERNED_BROWSER_BUNDLE_PATTERNS = Object.freeze([
  /^com\.google\.chrome(?:\.|$)/i,
  /^org\.chromium\.chromium(?:\.|$)/i,
  /^com\.microsoft\.edgemac(?:\.|$)/i,
  /^com\.microsoft\.edge(?:\.|$)/i,
]);

const GOVERNED_BROWSER_EXE_SET = new Set([
  'chrome',
  'chrome.exe',
  'google chrome',
  'google-chrome',
  'google-chrome-stable',
  'google-chrome-beta',
  'google-chrome-unstable',
  'chromium',
  'chromium.exe',
  'chromium-browser',
  'msedge',
  'msedge.exe',
  'microsoft edge',
  'microsoft-edge',
]);

const GOVERNED_BROWSER_NAME_RE = /\b(?:google\s+chrome|chromium|microsoft\s+edge)\b/i;

function normalizeLower(val) {
  return typeof val === 'string' ? val.trim().toLowerCase() : '';
}

function baseExeName(raw) {
  const s = normalizeLower(raw);
  if (!s) return '';
  const parts = s.split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

/**
 * Returns true if appInfo identifies Google Chrome, Chromium, or Microsoft Edge
 * governed by `maga-browser` (must be refused in Computer Use to prevent policy bypass).
 */
export function isGovernedBrowserTarget(appInfo) {
  if (!appInfo) return false;
  if (typeof appInfo === 'string') {
    const s = normalizeLower(appInfo);
    return GOVERNED_BROWSER_BUNDLE_PATTERNS.some((re) => re.test(s))
      || GOVERNED_BROWSER_EXE_SET.has(baseExeName(s))
      || GOVERNED_BROWSER_NAME_RE.test(s);
  }
  if (typeof appInfo !== 'object') return false;

  const bundleCandidates = [appInfo.bundleId, appInfo.appId, appInfo.applicationId];
  for (const candidate of bundleCandidates) {
    const b = normalizeLower(candidate);
    if (!b) continue;
    if (GOVERNED_BROWSER_BUNDLE_PATTERNS.some((re) => re.test(b))) return true;
    if (GOVERNED_BROWSER_EXE_SET.has(baseExeName(b))) return true;
  }

  const exeCandidates = [appInfo.executableName, appInfo.processName, appInfo.executablePath, appInfo.binary];
  for (const candidate of exeCandidates) {
    const exe = baseExeName(candidate);
    if (exe && GOVERNED_BROWSER_EXE_SET.has(exe)) return true;
  }

  const nameCandidates = [appInfo.displayName, appInfo.appName, appInfo.name, appInfo.ownerName];
  for (const candidate of nameCandidates) {
    const n = normalizeLower(candidate);
    if (n && (GOVERNED_BROWSER_EXE_SET.has(n) || GOVERNED_BROWSER_NAME_RE.test(n))) return true;
  }
  return false;
}

/**
 * Maps normalized capture coordinates [0, 1] x [0, 1] into logical and physical
 * window/screen pixel coordinates, recalculated fresh from each capture's bounds & DPI scale.
 */
export function mapNormalizedToWindowPixels({ captureBounds, dpiScale = 1, x, y } = {}) {
  if (!captureBounds || typeof captureBounds !== 'object') {
    throw new Error('captureBounds is required for coordinate mapping');
  }
  const bx = Number(captureBounds.x);
  const by = Number(captureBounds.y);
  const bw = Number(captureBounds.width);
  const bh = Number(captureBounds.height);
  const scale = Number(dpiScale);
  const nx = Number(x);
  const ny = Number(y);

  if (!Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bw) || !Number.isFinite(bh) || bw <= 0 || bh <= 0) {
    throw new Error('captureBounds must have finite x, y and positive width, height');
  }
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new Error('dpiScale must be a positive finite number');
  }
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 0 || nx > 1 || ny < 0 || ny > 1) {
    throw new Error('Normalized coordinates x and y must be finite numbers in [0, 1]');
  }

  const localLogicalX = nx * bw;
  const localLogicalY = ny * bh;
  const screenLogicalX = bx + localLogicalX;
  const screenLogicalY = by + localLogicalY;

  return {
    localLogicalX,
    localLogicalY,
    screenLogicalX,
    screenLogicalY,
    windowPixelX: Math.round(localLogicalX * scale),
    windowPixelY: Math.round(localLogicalY * scale),
    screenPixelX: Math.round(screenLogicalX * scale),
    screenPixelY: Math.round(screenLogicalY * scale),
    dpiScale: scale,
    captureBounds: { x: bx, y: by, width: bw, height: bh },
  };
}

/**
 * Verifies exact 5-tuple window identity continuity before any action.
 */
export function verifyWindowContinuity(expected, current) {
  if (!expected || !current) {
    return {
      ok: false,
      outcome: RESULT_OUTCOMES.STALE,
      code: ERROR_CODES.TARGET_STALE,
      mismatchField: 'binding',
      message: 'Window binding is missing or expired; observe the window again',
    };
  }
  const fields = ['runtimeGen', 'pid', 'processStartTime', 'windowId', 'snapshotRev'];
  for (const field of fields) {
    if (expected[field] === undefined || expected[field] === null || expected[field] === '') {
      return {
        ok: false,
        outcome: RESULT_OUTCOMES.STALE,
        code: ERROR_CODES.TARGET_STALE,
        mismatchField: field,
        message: `Missing expected identity field "${field}"`,
      };
    }
    if (String(expected[field]) !== String(current[field])) {
      return {
        ok: false,
        outcome: RESULT_OUTCOMES.STALE,
        code: ERROR_CODES.TARGET_STALE,
        mismatchField: field,
        expected: expected[field],
        actual: current[field],
        message: `Window identity drift on "${field}": expected ${expected[field]}, got ${current[field]}`,
      };
    }
  }
  return { ok: true };
}

/**
 * Evaluates explicit refusal guards for a target window/application before observation or action.
 */
export function evaluateTargetGuards(targetState = {}, {
  action = '',
  requiresRawKeyboard = false,
  exactWindowIdProvided = true,
} = {}) {
  if (!targetState || typeof targetState !== 'object') {
    return {
      ok: false,
      outcome: RESULT_OUTCOMES.REFUSED,
      code: ERROR_CODES.TARGET_OBSCURED,
      reason: 'unresolved_window',
      message: 'Target window could not be resolved',
    };
  }

  if (isGovernedBrowserTarget(targetState)) {
    return {
      ok: false,
      outcome: RESULT_OUTCOMES.REFUSED,
      code: ERROR_CODES.POLICY_BLOCKED,
      reason: 'governed_browser_blocked',
      message: 'Browser windows governed by maga-browser cannot be automated via Computer Use',
    };
  }

  const integrity = normalizeLower(targetState.integrityLevel);
  if (targetState.elevated === true || integrity === 'high' || integrity === 'system') {
    return {
      ok: false,
      outcome: RESULT_OUTCOMES.REFUSED,
      code: ERROR_CODES.ELEVATION_REFUSED,
      reason: 'elevated_target',
      message: 'Elevated Windows target is refused by least-privilege automation policy',
    };
  }

  const isElectron = targetState.isElectron === true
    || normalizeLower(targetState.framework) === 'electron'
    || (Number(targetState.siblingWindowCount) > 1 && targetState.multiWindowApp === true);
  const resolvedWindowId = typeof targetState.windowId === 'string'
    ? targetState.windowId.trim()
    : (Number.isInteger(targetState.windowId) ? String(targetState.windowId) : '');
  if (isElectron && (!exactWindowIdProvided || !resolvedWindowId || targetState.ambiguousWindow === true)) {
    return {
      ok: false,
      outcome: RESULT_OUTCOMES.REFUSED,
      code: ERROR_CODES.TARGET_OBSCURED,
      reason: 'ambiguous_electron_window',
      message: 'Ambiguous multi-window Electron process requires an exact windowId',
    };
  }

  if (targetState.minimized === true && (requiresRawKeyboard || action === 'computer_key')) {
    return {
      ok: false,
      outcome: RESULT_OUTCOMES.REFUSED,
      code: ERROR_CODES.TARGET_SUSPENDED,
      reason: 'minimized_raw_keyboard_refused',
      message: 'Raw keyboard input is refused for minimized windows',
    };
  }

  if (
    targetState.offSpace === true
    || targetState.onActiveSpace === false
    || targetState.unresolved === true
    || targetState.obscured === true
    || !resolvedWindowId
  ) {
    return {
      ok: false,
      outcome: RESULT_OUTCOMES.REFUSED,
      code: ERROR_CODES.TARGET_OBSCURED,
      reason: targetState.offSpace || targetState.onActiveSpace === false ? 'off_space_window' : 'unresolved_or_obscured_window',
      message: 'Target window is off-Space, occluded, or unresolved',
    };
  }

  return { ok: true };
}

/**
 * Stateful per-adapter window binding registry tracking exact 5-tuple identities
 * and snapshot-scoped element tokens. Never mutated by `display_only` preview polling.
 */
export function createWindowIdentityGuard() {
  const bindings = new Map();

  function bindSnapshot({
    runtimeGen,
    pid,
    processStartTime,
    windowId,
    snapshotRev,
    captureBounds,
    dpiScale = 1,
    elements = [],
    appInfo = {},
  }) {
    const key = String(windowId);
    const tokenMap = new Map();
    for (const el of Array.isArray(elements) ? elements : []) {
      if (el && typeof el.elementToken === 'string' && el.elementToken) {
        tokenMap.set(el.elementToken, { ...el, snapshotRev });
      }
    }
    const record = {
      runtimeGen,
      pid,
      processStartTime,
      windowId: key,
      snapshotRev: String(snapshotRev),
      captureBounds: captureBounds ? { ...captureBounds } : null,
      dpiScale: Number(dpiScale) || 1,
      appInfo: { ...appInfo },
      tokens: tokenMap,
    };
    bindings.set(key, record);
    return record;
  }

  function getBinding(windowId) {
    return bindings.get(String(windowId)) || null;
  }

  function verifyActionTarget({
    windowId,
    snapshotRev,
    liveState,
    elementToken,
    action = '',
    requiresRawKeyboard = false,
  }) {
    const key = String(windowId || '');
    const bound = bindings.get(key);
    if (!bound) {
      return {
        ok: false,
        outcome: RESULT_OUTCOMES.STALE,
        code: ERROR_CODES.TARGET_STALE,
        mismatchField: 'windowId',
        message: 'Window has no active observation snapshot; call computer_observe first',
      };
    }

    const mergedLive = { ...bound.appInfo, ...(liveState || {}) };
    const guard = evaluateTargetGuards(mergedLive, {
      action,
      requiresRawKeyboard,
      exactWindowIdProvided: Boolean(key),
    });
    if (!guard.ok) return guard;

    const currentIdentity = {
      runtimeGen: liveState?.runtimeGen,
      pid: liveState?.pid,
      processStartTime: liveState?.processStartTime,
      windowId: liveState?.windowId ?? key,
      snapshotRev: snapshotRev ?? liveState?.snapshotRev,
    };
    const continuity = verifyWindowContinuity(bound, currentIdentity);
    if (!continuity.ok) return continuity;

    let resolvedElement = null;
    if (elementToken !== undefined && elementToken !== null) {
      const entry = bound.tokens.get(String(elementToken));
      if (!entry || entry.snapshotRev !== bound.snapshotRev) {
        return {
          ok: false,
          outcome: RESULT_OUTCOMES.STALE,
          code: ERROR_CODES.TARGET_STALE,
          mismatchField: 'elementToken',
          message: `Element token "${String(elementToken)}" is stale for snapshot "${bound.snapshotRev}"`,
        };
      }
      resolvedElement = entry;
    }

    return { ok: true, binding: bound, element: resolvedElement };
  }

  function releaseWindow(windowId) {
    if (windowId === undefined || windowId === null || windowId === '') {
      bindings.clear();
      return;
    }
    bindings.delete(String(windowId));
  }

  return {
    bindSnapshot,
    getBinding,
    verifyActionTarget,
    releaseWindow,
    size: () => bindings.size,
  };
}
