/**
 * 11 Typed Desktop Actions + Race-Free Preview Adapter for AGY Studio Computer Use.
 * Enforces single-mutation-at-a-time execution, exact window identity continuity,
 * mixed-DPI coordinate mapping, Chinese/Unicode text readback verification, and
 * display-only preview capture that never invalidates active observation tokens.
 */
import crypto from 'node:crypto';
import {
  COMPUTER_TOOL_NAMES,
  ERROR_CODES,
  MAX_OBSERVATION_PAGE_BYTES,
  MAX_PREVIEW_IMAGE_BYTES,
  RESULT_OUTCOMES,
  measureUtf8Bytes,
} from '../../../../shared/automation-protocol.mjs';
import {
  createWindowIdentityGuard,
  evaluateTargetGuards,
  isGovernedBrowserTarget,
  mapNormalizedToWindowPixels,
} from './identity.mjs';

const MUTATING_OPERATIONS = Object.freeze([
  'computer_click', 'computer_type', 'computer_key',
  'computer_scroll', 'computer_drag', 'computer_menu',
]);
const MAX_WAIT_TIMEOUT_MS = 30_000;

const makeRefusal = (code, message, extra = {}) => ({
  ok: false, outcome: RESULT_OUTCOMES.REFUSED, code, message, ...extra,
});

function paginateObservationNodes(baseEnvelope, nodes, cursorIndex = 0, maxBytes = MAX_OBSERVATION_PAGE_BYTES) {
  const start = Math.max(0, Number.isInteger(cursorIndex) ? cursorIndex : Number.parseInt(String(cursorIndex || '0'), 10) || 0);
  const allNodes = Array.isArray(nodes) ? nodes : [];
  const pageNodes = [];
  let nextIdx = start;

  for (let i = start; i < allNodes.length; i++) {
    const more = i + 1 < allNodes.length;
    const candidate = { ...baseEnvelope, nodes: [...pageNodes, allNodes[i]], truncated: more, nextCursor: more ? String(i + 1) : null, pageBytes: maxBytes };
    if (measureUtf8Bytes(candidate) > maxBytes) break;
    pageNodes.push(allNodes[i]);
    nextIdx = i + 1;
  }

  const truncated = nextIdx < allNodes.length;
  const payload = { ...baseEnvelope, nodes: pageNodes, truncated, nextCursor: truncated ? String(nextIdx) : null };
  const pageBytes = measureUtf8Bytes({ ...payload, pageBytes: maxBytes });
  return { ...payload, pageBytes: Math.min(pageBytes, maxBytes) };
}

async function fetchLiveWindowState(driverClient, windowId) {
  if (typeof driverClient.getWindowIdentity === 'function') {
    return driverClient.getWindowIdentity({ window_id: windowId });
  }
  const fn = driverClient.get_window_state || driverClient.getWindowState;
  if (typeof fn === 'function') {
    return fn.call(driverClient, { window_id: windowId, include_accessibility_tree: false, display_only: true });
  }
  return null;
}

export function createComputerAdapter({ runtime = null, driverClient, identity = createWindowIdentityGuard() } = {}) {
  if (!driverClient || typeof driverClient !== 'object') {
    throw new Error('createComputerAdapter requires a driverClient');
  }
  let activeMutation = null;
  let snapshotSeq = 0;

  async function withSingleMutation(operation, args, fn) {
    if (Array.isArray(args?.actions) || Array.isArray(args?.batch) || Array.isArray(args)) {
      return makeRefusal(ERROR_CODES.POLICY_BLOCKED, 'Multi-action batches are forbidden in V1; dispatch one bounded mutation at a time', { reason: 'batch_forbidden' });
    }
    if (activeMutation) {
      return makeRefusal(ERROR_CODES.POLICY_BLOCKED, `Concurrent mutation rejected while "${activeMutation}" is in flight`, { reason: 'single_mutation_in_flight', inFlightOperation: activeMutation });
    }
    activeMutation = operation;
    try {
      return await fn();
    } finally {
      activeMutation = null;
    }
  }

  async function resolveAndVerifyTarget({ windowId, snapshotRev, elementToken, action, requiresRawKeyboard = false }) {
    const liveState = await fetchLiveWindowState(driverClient, windowId);
    if (!liveState) {
      return makeRefusal(ERROR_CODES.TARGET_OBSCURED, 'Unable to fetch live window state', { reason: 'live_state_unavailable' });
    }
    return identity.verifyActionTarget({ windowId, snapshotRev, liveState, elementToken, action, requiresRawKeyboard });
  }

  async function computer_apps(args = {}) {
    const rawApps = await driverClient.listApps(args);
    const apps = [];
    const excludedBrowsers = [];
    for (const app of Array.isArray(rawApps) ? rawApps : []) {
      if (isGovernedBrowserTarget(app)) {
        excludedBrowsers.push({ appId: app.appId || app.bundleId || app.executableName || app.name || 'browser', reason: 'governed_by_maga_browser' });
      } else {
        apps.push(app);
      }
    }
    return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, apps, excludedBrowsers };
  }

  async function computer_windows(args = {}) {
    if (isGovernedBrowserTarget(args)) {
      return makeRefusal(ERROR_CODES.POLICY_BLOCKED, 'Browser windows governed by maga-browser cannot be enumerated via Computer Use', { reason: 'governed_browser_blocked' });
    }
    const rawWindows = await driverClient.listWindows(args);
    const windows = [];
    let excludedBrowserWindows = 0;
    for (const win of Array.isArray(rawWindows) ? rawWindows : []) {
      if (isGovernedBrowserTarget(win)) excludedBrowserWindows += 1;
      else windows.push(win);
    }
    return { ok: true, outcome: RESULT_OUTCOMES.VERIFIED, windows, excludedBrowserWindows };
  }

  async function computer_observe(args = {}) {
    const windowId = args.window_id ?? args.windowId;
    const raw = await driverClient.observeWindow({
      window_id: windowId,
      include_accessibility_tree: args.include_accessibility_tree ?? true,
      include_screenshot: args.include_screenshot ?? false,
      max_nodes: args.max_nodes,
    });
    const guard = evaluateTargetGuards(raw, { action: 'computer_observe', exactWindowIdProvided: Boolean(windowId) });
    if (!guard.ok) return guard;

    snapshotSeq += 1;
    const snapshotRev = raw.snapshotRev || `snap-${snapshotSeq}-${crypto.randomBytes(3).toString('hex')}`;
    const elements = Array.isArray(raw.nodes) ? raw.nodes : (Array.isArray(raw.elements) ? raw.elements : []);
    const captureBounds = raw.captureBounds || raw.bounds || null;
    const dpiScale = Number(raw.dpiScale) || 1;

    identity.bindSnapshot({
      runtimeGen: raw.runtimeGen,
      pid: raw.pid,
      processStartTime: raw.processStartTime,
      windowId: raw.windowId ?? windowId,
      snapshotRev,
      captureBounds,
      dpiScale,
      elements,
      appInfo: {
        bundleId: raw.bundleId,
        appId: raw.appId,
        executableName: raw.executableName,
        displayName: raw.displayName || raw.appName,
        isElectron: raw.isElectron,
        framework: raw.framework,
      },
    });

    const baseEnvelope = {
      ok: true,
      outcome: RESULT_OUTCOMES.VERIFIED,
      windowId: String(raw.windowId ?? windowId),
      runtimeGen: raw.runtimeGen,
      pid: raw.pid,
      processStartTime: raw.processStartTime,
      snapshotRev,
      title: raw.title || '',
      captureBounds,
      dpiScale,
      totalNodes: elements.length,
    };
    return paginateObservationNodes(baseEnvelope, elements, args.cursor ?? 0, MAX_OBSERVATION_PAGE_BYTES);
  }

  async function computer_click(args = {}) {
    return withSingleMutation('computer_click', args, async () => {
      const windowId = args.window_id ?? args.windowId;
      const snapshotRev = args.snapshot_rev ?? args.snapshotRev;
      const elementToken = args.element_token ?? args.elementToken;
      const check = await resolveAndVerifyTarget({ windowId, snapshotRev, elementToken, action: 'computer_click' });
      if (!check.ok) return check;

      const mappedPoint = (elementToken === undefined || elementToken === null)
        ? mapNormalizedToWindowPixels({ captureBounds: check.binding.captureBounds, dpiScale: check.binding.dpiScale, x: args.x, y: args.y })
        : null;

      const driverRes = await driverClient.click({
        window_id: check.binding.windowId,
        snapshot_rev: check.binding.snapshotRev,
        ...(elementToken ? { element_token: elementToken } : {}),
        ...(mappedPoint ? {
          window_pixel_x: mappedPoint.windowPixelX,
          window_pixel_y: mappedPoint.windowPixelY,
          screen_pixel_x: mappedPoint.screenPixelX,
          screen_pixel_y: mappedPoint.screenPixelY,
          dpi_scale: mappedPoint.dpiScale,
        } : {}),
        button: args.button || 'left',
        clicks: args.clicks ?? 1,
        modifiers: Array.isArray(args.modifiers) ? args.modifiers : [],
      });
      const verified = driverRes?.verified !== false;
      return {
        ok: verified,
        outcome: verified ? RESULT_OUTCOMES.VERIFIED : RESULT_OUTCOMES.OUTCOME_UNKNOWN,
        windowId: check.binding.windowId,
        snapshotRev: check.binding.snapshotRev,
        ...(mappedPoint ? { mappedPoint } : {}),
        postState: driverRes?.postState ?? null,
      };
    });
  }

  async function computer_type(args = {}) {
    return withSingleMutation('computer_type', args, async () => {
      const windowId = args.window_id ?? args.windowId;
      const snapshotRev = args.snapshot_rev ?? args.snapshotRev;
      const elementToken = args.element_token ?? args.elementToken;
      const text = typeof args.text === 'string' ? args.text : '';
      const mode = args.mode || (elementToken ? 'semantic_value' : 'unicode_insert');
      const requiresRawKeyboard = mode === 'raw_keyboard' || mode === 'unicode_insert';

      const check = await resolveAndVerifyTarget({ windowId, snapshotRev, elementToken, action: 'computer_type', requiresRawKeyboard });
      if (!check.ok) return check;

      const preserveIme = args.preserve_ime !== false;
      const driverRes = await driverClient.typeText({
        window_id: check.binding.windowId,
        snapshot_rev: check.binding.snapshotRev,
        ...(elementToken ? { element_token: elementToken } : {}),
        text,
        mode,
        preserve_ime_composition: preserveIme,
        clear_first: Boolean(args.clear_first),
      });

      let readbackText = driverRes?.readbackText;
      if (readbackText === undefined && typeof driverClient.readElementValue === 'function' && elementToken) {
        readbackText = (await driverClient.readElementValue({ window_id: check.binding.windowId, element_token: elementToken }))?.value;
      }
      const readbackMatched = typeof readbackText === 'string'
        ? (readbackText === text || readbackText.includes(text))
        : Boolean(driverRes?.verified);

      return {
        ok: readbackMatched,
        outcome: readbackMatched ? RESULT_OUTCOMES.VERIFIED : RESULT_OUTCOMES.OUTCOME_UNKNOWN,
        windowId: check.binding.windowId,
        snapshotRev: check.binding.snapshotRev,
        mode,
        preserveImeComposition: preserveIme,
        readbackText: readbackText ?? null,
        readbackMatched,
        imeCompositionPreserved: driverRes?.imeCompositionPreserved ?? preserveIme,
      };
    });
  }

  async function computer_key(args = {}) {
    return withSingleMutation('computer_key', args, async () => {
      const check = await resolveAndVerifyTarget({
        windowId: args.window_id ?? args.windowId,
        snapshotRev: args.snapshot_rev ?? args.snapshotRev,
        action: 'computer_key',
        requiresRawKeyboard: true,
      });
      if (!check.ok) return check;
      const driverRes = await driverClient.pressKey({
        window_id: check.binding.windowId,
        snapshot_rev: check.binding.snapshotRev,
        key: args.key,
        modifiers: Array.isArray(args.modifiers) ? args.modifiers : [],
      });
      const verified = driverRes?.verified !== false;
      return { ok: verified, outcome: verified ? RESULT_OUTCOMES.VERIFIED : RESULT_OUTCOMES.OUTCOME_UNKNOWN, windowId: check.binding.windowId, key: args.key, postState: driverRes?.postState ?? null };
    });
  }

  async function computer_scroll(args = {}) {
    return withSingleMutation('computer_scroll', args, async () => {
      const check = await resolveAndVerifyTarget({
        windowId: args.window_id ?? args.windowId,
        snapshotRev: args.snapshot_rev ?? args.snapshotRev,
        action: 'computer_scroll',
      });
      if (!check.ok) return check;
      const mappedPoint = (args.x !== undefined && args.y !== undefined)
        ? mapNormalizedToWindowPixels({ captureBounds: check.binding.captureBounds, dpiScale: check.binding.dpiScale, x: args.x, y: args.y })
        : null;
      const driverRes = await driverClient.scroll({
        window_id: check.binding.windowId,
        snapshot_rev: check.binding.snapshotRev,
        delta_x: Number(args.delta_x ?? 0),
        delta_y: Number(args.delta_y ?? 0),
        ...(mappedPoint ? { window_pixel_x: mappedPoint.windowPixelX, window_pixel_y: mappedPoint.windowPixelY } : {}),
      });
      const verified = driverRes?.verified !== false;
      return { ok: verified, outcome: verified ? RESULT_OUTCOMES.VERIFIED : RESULT_OUTCOMES.OUTCOME_UNKNOWN, windowId: check.binding.windowId, ...(mappedPoint ? { mappedPoint } : {}), postState: driverRes?.postState ?? null };
    });
  }

  async function computer_drag(args = {}) {
    return withSingleMutation('computer_drag', args, async () => {
      const check = await resolveAndVerifyTarget({
        windowId: args.window_id ?? args.windowId,
        snapshotRev: args.snapshot_rev ?? args.snapshotRev,
        action: 'computer_drag',
      });
      if (!check.ok) return check;
      const fromPoint = mapNormalizedToWindowPixels({ captureBounds: check.binding.captureBounds, dpiScale: check.binding.dpiScale, x: args.from_x ?? args.from?.x, y: args.from_y ?? args.from?.y });
      const toPoint = mapNormalizedToWindowPixels({ captureBounds: check.binding.captureBounds, dpiScale: check.binding.dpiScale, x: args.to_x ?? args.to?.x, y: args.to_y ?? args.to?.y });
      const driverRes = await driverClient.drag({
        window_id: check.binding.windowId,
        snapshot_rev: check.binding.snapshotRev,
        from_window_pixel_x: fromPoint.windowPixelX,
        from_window_pixel_y: fromPoint.windowPixelY,
        to_window_pixel_x: toPoint.windowPixelX,
        to_window_pixel_y: toPoint.windowPixelY,
        steps: Math.max(1, Math.min(60, Number(args.steps) || 10)),
      });
      const verified = driverRes?.verified !== false;
      return { ok: verified, outcome: verified ? RESULT_OUTCOMES.VERIFIED : RESULT_OUTCOMES.OUTCOME_UNKNOWN, windowId: check.binding.windowId, fromPoint, toPoint, postState: driverRes?.postState ?? null };
    });
  }

  async function computer_menu(args = {}) {
    return withSingleMutation('computer_menu', args, async () => {
      const check = await resolveAndVerifyTarget({
        windowId: args.window_id ?? args.windowId,
        snapshotRev: args.snapshot_rev ?? args.snapshotRev,
        action: 'computer_menu',
      });
      if (!check.ok) return check;
      const menuPath = Array.isArray(args.menu_path ?? args.menuPath) ? (args.menu_path ?? args.menuPath).map(String) : [];
      const driverRes = await driverClient.invokeMenu({ window_id: check.binding.windowId, snapshot_rev: check.binding.snapshotRev, menu_path: menuPath });
      const verified = driverRes?.verified !== false;
      return { ok: verified, outcome: verified ? RESULT_OUTCOMES.VERIFIED : RESULT_OUTCOMES.OUTCOME_UNKNOWN, windowId: check.binding.windowId, menuPath, postState: driverRes?.postState ?? null };
    });
  }

  async function computer_wait(args = {}) {
    const windowId = args.window_id ?? args.windowId;
    const timeoutMs = Math.max(50, Math.min(MAX_WAIT_TIMEOUT_MS, Number(args.timeout_ms ?? args.timeoutMs) || 3000));
    const liveState = await fetchLiveWindowState(driverClient, windowId);
    const guard = evaluateTargetGuards(liveState, { action: 'computer_wait', exactWindowIdProvided: Boolean(windowId) });
    if (!guard.ok) return guard;
    const driverRes = await driverClient.waitFor({ window_id: String(windowId), condition: args.condition || 'idle', value: args.value, timeout_ms: timeoutMs });
    const matched = Boolean(driverRes?.matched ?? driverRes?.ok);
    return { ok: matched, outcome: matched ? RESULT_OUTCOMES.VERIFIED : RESULT_OUTCOMES.OUTCOME_UNKNOWN, windowId: String(windowId), condition: args.condition || 'idle', matched };
  }

  async function computer_release(args = {}) {
    const windowId = args.window_id ?? args.windowId;
    const sessionId = args.session_id ?? args.sessionId;
    identity.releaseWindow(windowId);
    let revocation = null;
    if (sessionId && typeof runtime?.revokeSession === 'function') {
      revocation = await runtime.revokeSession(sessionId);
    } else if (!sessionId && !windowId && typeof runtime?.revokeAll === 'function') {
      revocation = await runtime.revokeAll();
    }
    if (typeof driverClient.release === 'function') {
      await driverClient.release({ window_id: windowId, session_id: sessionId });
    }
    return { ok: true, outcome: RESULT_OUTCOMES.REVOKED, releasedWindowId: windowId ? String(windowId) : null, revocation };
  }

  /**
   * Race-free live preview polling: requests display_only=true and
   * include_accessibility_tree=false, and NEVER mutates active tokens or capture bounds.
   */
  async function capturePreviewFrame(windowId) {
    if (!windowId) return makeRefusal(ERROR_CODES.TARGET_OBSCURED, 'windowId is required for preview capture');
    const callFn = driverClient.get_window_state || driverClient.getWindowState;
    if (typeof callFn !== 'function') {
      return makeRefusal(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'Driver client does not support get_window_state');
    }
    const frame = await callFn.call(driverClient, { window_id: String(windowId), include_accessibility_tree: false, display_only: true });
    const guard = evaluateTargetGuards(frame, { action: 'preview', exactWindowIdProvided: true });
    if (!guard.ok) return guard;

    const imageBytes = typeof frame?.imageBase64 === 'string'
      ? Buffer.byteLength(frame.imageBase64, 'base64')
      : (Buffer.isBuffer(frame?.imageBytes) ? frame.imageBytes.length : 0);
    if (imageBytes > MAX_PREVIEW_IMAGE_BYTES) {
      return makeRefusal(ERROR_CODES.PAYLOAD_TOO_LARGE, `Preview frame (${imageBytes} bytes) exceeds ${MAX_PREVIEW_IMAGE_BYTES} byte limit`, { imageBytes, maxBytes: MAX_PREVIEW_IMAGE_BYTES });
    }
    return {
      ok: true,
      outcome: RESULT_OUTCOMES.VERIFIED,
      displayOnly: true,
      windowId: String(windowId),
      width: frame?.width ?? frame?.bounds?.width ?? null,
      height: frame?.height ?? frame?.bounds?.height ?? null,
      mimeType: frame?.mimeType || 'image/webp',
      imageBase64: frame?.imageBase64 ?? null,
      imageBytes,
    };
  }

  const handlers = {
    computer_apps, computer_windows, computer_observe, computer_click, computer_type,
    computer_key, computer_scroll, computer_drag, computer_menu, computer_wait, computer_release,
  };

  return {
    toolNames: COMPUTER_TOOL_NAMES,
    mutatingOperations: MUTATING_OPERATIONS,
    identity,
    ...handlers,
    capturePreviewFrame,
    dispatch(operation, args = {}) {
      if (!Object.prototype.hasOwnProperty.call(handlers, operation)) {
        return Promise.resolve(makeRefusal(ERROR_CODES.POLICY_BLOCKED, `Unknown computer operation: ${String(operation)}`));
      }
      return handlers[operation](args);
    },
  };
}
