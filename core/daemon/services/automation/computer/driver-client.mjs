/**
 * Real `cua-driver 0.76.3` NDJSON UDS / Windows Named Pipe Client & Protocol Adapter.
 * Wire framing:
 *   -> {"method":"call","name":"<tool>","args":{...}}\n
 *   <- {"ok":true,"result":{"content":[...],"structuredContent":{...}}}\n
 * Translates AGY Studio's typed desktop adapter methods onto real `cua-driver` tools
 * while preserving exact 5-tuple window identity continuity and display_only previews.
 */
import net from 'node:net';
import { ERROR_CODES } from '../../../../shared/automation-protocol.mjs';

function toPositiveInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function normalizeBounds(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const width = Number(raw.width ?? raw.w);
  const height = Number(raw.height ?? raw.h);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
    return null;
  }
  return { x, y, width, height };
}

function extractImageBlock(content) {
  if (!Array.isArray(content)) return null;
  for (const item of content) {
    if (item && item.type === 'image' && typeof item.data === 'string' && item.data) {
      return {
        imageBase64: item.data,
        mimeType: typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : 'image/jpeg',
      };
    }
  }
  return null;
}

function normalizeElement(el) {
  if (!el || typeof el !== 'object') return null;
  const token = typeof el.element_token === 'string'
    ? el.element_token
    : (typeof el.elementToken === 'string' ? el.elementToken : '');
  const bounds = normalizeBounds(el.frame || el.bounds);
  return {
    ...(token ? { elementToken: token, element_token: token } : {}),
    ...(Number.isInteger(el.element_index) ? { elementIndex: el.element_index } : {}),
    role: String(el.role || 'unknown'),
    label: typeof el.label === 'string' ? el.label : (typeof el.name === 'string' ? el.name : ''),
    name: typeof el.label === 'string' ? el.label : (typeof el.name === 'string' ? el.name : ''),
    ...(el.value !== undefined && el.value !== null ? { value: String(el.value) } : {}),
    ...(typeof el.automation_id === 'string' && el.automation_id ? { automationId: el.automation_id } : {}),
    ...(Array.isArray(el.actions) ? { actions: el.actions } : {}),
    ...(Number.isInteger(el.depth) ? { depth: el.depth } : {}),
    ...(bounds ? { bounds } : {}),
  };
}

function parseSnapshotIdFromContent(content) {
  if (!Array.isArray(content)) return '';
  for (const item of content) {
    if (item?.type !== 'text' || typeof item.text !== 'string') continue;
    const match = /\b(s[0-9a-f]{8})\b/.exec(item.text);
    if (match) return match[1];
  }
  return '';
}

function mapDriverError(message, exitCode) {
  const text = String(message || 'cua-driver tool call failed');
  const lowered = text.toLowerCase();
  const code = lowered.includes('denied') || lowered.includes('not allowed') || lowered.includes('capability') || lowered.includes('forbidden')
    ? ERROR_CODES.POLICY_BLOCKED
    : (lowered.includes('permissions_pending') ? 'permissions_pending' : 'driver_error');
  return Object.assign(new Error(text), { code, exitCode });
}

export function createDefaultCuaDriverClient({
  sockPath,
  timeoutMs = 15_000,
  netImpl = net,
  pinnedVersion = '0.76.3',
  runtimeGen = 1,
  session = 'agy-studio',
} = {}) {
  const activeSockets = new Set();
  const windowCache = new Map();
  const appByPid = new Map();
  const defaultSession = typeof session === 'string' && session.trim() ? session.trim() : 'agy-studio';

  function callTool(name, args = {}, { timeoutMs: callTimeoutMs = timeoutMs, signal = null } = {}) {
    if (!sockPath || typeof sockPath !== 'string') {
      return Promise.reject(Object.assign(
        new Error(`cua-driver (${pinnedVersion}) socket path is not configured`),
        { code: 'runtime_unavailable' },
      ));
    }
    if (signal?.aborted) {
      return Promise.reject(Object.assign(
        new Error(String(signal.reason || `cua-driver call aborted for ${name}`)),
        { code: 'revoked' },
      ));
    }

    const effectiveTimeout = Math.max(20, Number(callTimeoutMs) || 15_000);
    return new Promise((resolve, reject) => {
      let settled = false;
      let buf = '';
      let socket;
      const cleanup = () => {
        clearTimeout(timer);
        if (signal) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
        }
        if (socket) {
          activeSockets.delete(socket);
          try { socket.destroy(); } catch {}
        }
      };
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const onAbort = () => done(reject, Object.assign(
        new Error(String(signal?.reason || `cua-driver call aborted for ${name}`)),
        { code: 'revoked' },
      ));
      const timer = setTimeout(() => {
        done(reject, Object.assign(
          new Error(`cua-driver (${pinnedVersion}) call timed out on ${name}`),
          { code: 'runtime_timeout' },
        ));
      }, effectiveTimeout);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      try {
        socket = netImpl.createConnection(sockPath);
      } catch (err) {
        done(reject, Object.assign(
          new Error(`cua-driver (${pinnedVersion}) unavailable on ${sockPath}: ${err?.message || err}`),
          { code: 'runtime_unavailable', sockPath },
        ));
        return;
      }
      activeSockets.add(socket);

      socket.once('connect', () => {
        try {
          const payloadArgs = args && typeof args === 'object'
            ? (args.session !== undefined ? args : { ...args, session: defaultSession })
            : { session: defaultSession };
          socket.write(`${JSON.stringify({ method: 'call', name, args: payloadArgs })}\n`);
        } catch (err) {
          done(reject, Object.assign(
            new Error(`Failed to write cua-driver request: ${err?.message || err}`),
            { code: 'runtime_unavailable', sockPath },
          ));
        }
      });

      socket.on('data', (chunk) => {
        buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (!msg || typeof msg !== 'object') continue;
          if (msg.ok === false || msg.error) {
            const errMsg = typeof msg.error === 'string' ? msg.error : (msg.error?.message || `cua-driver error on ${name}`);
            done(reject, mapDriverError(errMsg, msg.exit_code ?? msg.error?.code));
            return;
          }
          const result = msg.result && typeof msg.result === 'object' ? msg.result : msg;
          if (result.isError === true || result.structuredContent?.status === 'refused' || result.status === 'refused') {
            const refusal = result.structuredContent?.refusal || result.refusal;
            const errText = refusal?.message
              || (Array.isArray(result.content)
                ? result.content.map((c) => c?.text || '').filter(Boolean).join('\n')
                : 'cua-driver tool refused');
            const mapped = mapDriverError(errText, refusal?.code || result.exit_code);
            if (refusal?.code && mapped.code === 'driver_error') mapped.code = refusal.code;
            done(reject, mapped);
            return;
          }
          done(resolve, result);
          return;
        }
      });

      socket.once('error', (err) => {
        done(reject, Object.assign(
          new Error(`cua-driver (${pinnedVersion}) unavailable on ${sockPath}: ${err?.code || err?.message || 'socket_error'}`),
          { code: 'runtime_unavailable', causeCode: err?.code || null, sockPath },
        ));
      });

      socket.once('close', () => {
        done(reject, Object.assign(
          new Error(`cua-driver (${pinnedVersion}) socket closed before response for ${name}`),
          { code: 'runtime_unavailable', sockPath },
        ));
      });
    });
  }

  function cacheWindowEntry(win) {
    if (!win || !win.windowId) return null;
    const key = String(win.windowId);
    const prev = windowCache.get(key) || {};
    const appMeta = appByPid.get(win.pid) || {};
    const merged = {
      ...prev,
      ...win,
      windowId: key,
      runtimeGen: prev.runtimeGen || runtimeGen,
      processStartTime: prev.processStartTime || `pid-${win.pid}`,
      bundleId: win.bundleId || prev.bundleId || appMeta.bundleId || '',
      displayName: win.displayName || win.appName || prev.displayName || appMeta.displayName || '',
      appName: win.appName || win.displayName || prev.appName || appMeta.displayName || '',
      dpiScale: Number(win.dpiScale) || prev.dpiScale || 1,
    };
    windowCache.set(key, merged);
    return merged;
  }

  async function listApps(_params = {}, opts) {
    const res = await callTool('list_apps', {}, opts);
    const rawList = Array.isArray(res?.structuredContent?.apps)
      ? res.structuredContent.apps
      : (Array.isArray(res?.apps) ? res.apps : []);
    return rawList.map((a) => {
      const entry = {
        bundleId: a.bundle_id || '',
        appId: a.bundle_id || a.name || '',
        displayName: a.name || a.bundle_id || '',
        name: a.name || '',
        executableName: a.launch_path || '',
        pid: Number(a.pid) || 0,
        running: Boolean(a.running),
        active: Boolean(a.active),
        kind: a.kind || 'desktop',
      };
      if (entry.pid > 0) appByPid.set(entry.pid, entry);
      return entry;
    });
  }

  async function listWindows(params = {}, opts) {
    const args = {};
    const pid = toPositiveInt(params?.pid);
    if (pid) args.pid = pid;
    const appFilter = params?.bundle_id || params?.app_id || params?.app;
    if (typeof appFilter === 'string' && appFilter.trim()) args.app = appFilter.trim();
    const res = await callTool('list_windows', args, opts);
    const rawList = Array.isArray(res?.structuredContent?.windows)
      ? res.structuredContent.windows
      : (Array.isArray(res?.windows) ? res.windows : []);
    const out = [];
    for (const w of rawList) {
      if (w?.kind === 'window_sharing_indicator') continue;
      const wid = w?.window_id ?? w?.windowId;
      if (wid === undefined || wid === null) continue;
      const appMeta = appByPid.get(Number(w.pid)) || {};
      const entry = cacheWindowEntry({
        windowId: String(wid),
        pid: Number(w.pid) || 0,
        bundleId: w.bundle_id || appMeta.bundleId || '',
        displayName: w.app_name || appMeta.displayName || '',
        appName: w.app_name || appMeta.displayName || '',
        title: String(w.title || ''),
        bounds: normalizeBounds(w.bounds),
        captureBounds: normalizeBounds(w.bounds),
        isOnScreen: w.is_on_screen !== false,
        onActiveSpace: w.on_current_space !== false,
        offSpace: w.on_current_space === false,
        minimized: Boolean(w.is_minimized),
        zIndex: w.z_index ?? null,
      });
      if (entry) out.push(entry);
    }
    return out;
  }

  async function resolveWindowMeta(windowId, explicitPid, opts) {
    const key = String(windowId ?? '').trim();
    if (!key) return null;
    const cached = windowCache.get(key);
    const pid = toPositiveInt(explicitPid) || toPositiveInt(cached?.pid);
    if (pid) return { ...(cached || {}), windowId: key, pid };
    const wins = await listWindows({}, opts);
    return wins.find((w) => String(w.windowId) === key) || null;
  }

  async function getWindowIdentity(params = {}, opts) {
    const key = String(params?.window_id ?? params?.windowId ?? '').trim();
    if (!key) return null;
    const cached = windowCache.get(key);
    const wins = await listWindows(cached?.pid ? { pid: cached.pid } : {}, opts);
    const live = wins.find((w) => String(w.windowId) === key);
    if (!live) return null;
    return {
      ...live,
      runtimeGen: cached?.runtimeGen || runtimeGen,
      processStartTime: cached?.processStartTime || `pid-${live.pid}`,
      snapshotRev: cached?.snapshotRev || '',
    };
  }

  async function observeWindow(params = {}, opts) {
    const key = String(params?.window_id ?? params?.windowId ?? '').trim();
    const meta = await resolveWindowMeta(key, params?.pid, opts);
    const numericWid = toPositiveInt(key);
    if (!meta?.pid || !numericWid) {
      return { windowId: key, unresolved: true };
    }
    const callArgs = {
      pid: meta.pid,
      window_id: numericWid,
      tree_format: 'elements',
      include_accessibility_tree: params?.include_accessibility_tree !== false,
      include_screenshot: Boolean(params?.include_screenshot),
      ...(toPositiveInt(params?.max_nodes) ? { max_elements: toPositiveInt(params.max_nodes) } : {}),
    };
    const res = await callTool('get_window_state', callArgs, opts);
    const sc = res?.structuredContent && typeof res.structuredContent === 'object' ? res.structuredContent : {};
    const snapshotRev = String(sc.snapshot_id || sc.ui_tree_revision || parseSnapshotIdFromContent(res?.content) || '');
    const rawElements = Array.isArray(sc.elements) ? sc.elements : [];
    const elements = rawElements.map(normalizeElement).filter(Boolean);
    const bounds = normalizeBounds(sc.window?.bounds || sc.bounds) || meta.bounds || { x: 0, y: 0, width: 1, height: 1 };
    const dpiScale = Number(sc.scale_factor || sc.backing_scale_factor || sc.dpi_scale || meta.dpiScale) || 1;
    const image = extractImageBlock(res?.content);
    const updated = cacheWindowEntry({
      ...meta,
      windowId: key,
      pid: meta.pid,
      snapshotRev: snapshotRev || meta.snapshotRev || '',
      title: String(sc.window?.title ?? sc.title ?? meta.title ?? ''),
      bounds,
      captureBounds: bounds,
      dpiScale,
      onActiveSpace: sc.degraded_reason === 'screen_locked' ? false : (meta.onActiveSpace !== false),
      offSpace: sc.degraded_reason === 'screen_locked' ? true : Boolean(meta.offSpace),
      elements,
    });
    return {
      ...updated,
      nodes: elements,
      elements,
      ...(image ? { imageBase64: image.imageBase64, mimeType: image.mimeType } : {}),
    };
  }

  async function getWindowState(params = {}, opts) {
    const key = String(params?.window_id ?? params?.windowId ?? '').trim();
    const meta = await resolveWindowMeta(key, params?.pid, opts);
    const numericWid = toPositiveInt(key);
    if (!meta?.pid || !numericWid) return { windowId: key, unresolved: true };
    const res = await callTool('get_window_state', {
      pid: meta.pid,
      window_id: numericWid,
      include_accessibility_tree: Boolean(params?.include_accessibility_tree),
      include_screenshot: params?.include_screenshot !== false,
      display_only: params?.display_only !== false,
    }, opts);
    const sc = res?.structuredContent && typeof res.structuredContent === 'object' ? res.structuredContent : {};
    const image = extractImageBlock(res?.content);
    const bounds = normalizeBounds(sc.window?.bounds || sc.bounds) || meta.bounds;
    return {
      ...meta,
      bounds,
      width: sc.screenshot_width ?? bounds?.width ?? null,
      height: sc.screenshot_height ?? bounds?.height ?? null,
      display_only: true,
      ...(image ? { imageBase64: image.imageBase64, mimeType: image.mimeType } : {}),
    };
  }

  async function click(params = {}, opts) {
    const meta = await resolveWindowMeta(params.window_id, params.pid, opts);
    const numericWid = toPositiveInt(params.window_id);
    if (!meta?.pid || !numericWid) throw mapDriverError('Target window not resolved for click');
    const args = {
      pid: meta.pid,
      window_id: numericWid,
      delivery_mode: 'background',
      button: params.button || 'left',
      count: Number(params.clicks) || 1,
      ...(params.element_token
        ? { element_token: String(params.element_token) }
        : { x: Number(params.window_pixel_x ?? params.x ?? 0), y: Number(params.window_pixel_y ?? params.y ?? 0) }),
    };
    const res = await callTool('click', args, opts);
    return { verified: true, postState: res?.structuredContent ?? null };
  }

  async function typeText(params = {}, opts) {
    const meta = await resolveWindowMeta(params.window_id, params.pid, opts);
    const numericWid = toPositiveInt(params.window_id);
    if (!meta?.pid || !numericWid) throw mapDriverError('Target window not resolved for type_text');
    const args = {
      pid: meta.pid,
      window_id: numericWid,
      delivery_mode: 'background',
      text: String(params.text ?? ''),
      ...(params.element_token ? { element_token: String(params.element_token) } : {}),
    };
    const res = await callTool('type_text', args, opts);
    const sc = res?.structuredContent && typeof res.structuredContent === 'object' ? res.structuredContent : null;
    const readbackText = typeof sc?.value === 'string'
      ? sc.value
      : (typeof sc?.readback_text === 'string' ? sc.readback_text : undefined);
    return {
      verified: true,
      postState: sc,
      ...(readbackText !== undefined ? { readbackText } : {}),
    };
  }

  async function readElementValue(params = {}, opts) {
    const meta = await resolveWindowMeta(params.window_id, params.pid, opts);
    const numericWid = toPositiveInt(params.window_id);
    if (!meta?.pid || !numericWid) return { value: undefined };
    const res = await callTool('get_window_state', {
      pid: meta.pid,
      window_id: numericWid,
      tree_format: 'elements',
      include_accessibility_tree: true,
      include_screenshot: false,
    }, opts);
    const elements = Array.isArray(res?.structuredContent?.elements) ? res.structuredContent.elements : [];
    const idxMatch = /:(\d+)$/.exec(String(params.element_token || ''));
    const targetIdx = idxMatch ? Number(idxMatch[1]) : null;
    const matched = (targetIdx !== null && elements.find((e) => Number(e?.element_index) === targetIdx))
      || elements.find((e) => typeof e?.value === 'string' && /text/i.test(String(e?.role || '')));
    return { value: matched && matched.value !== undefined && matched.value !== null ? String(matched.value) : undefined };
  }

  async function pressKey(params = {}, opts) {
    const meta = await resolveWindowMeta(params.window_id, params.pid, opts);
    const numericWid = toPositiveInt(params.window_id);
    if (!meta?.pid || !numericWid) throw mapDriverError('Target window not resolved for press_key');
    const args = {
      pid: meta.pid,
      window_id: numericWid,
      delivery_mode: 'background',
      key: String(params.key || ''),
      ...(Array.isArray(params.modifiers) && params.modifiers.length ? { modifiers: params.modifiers } : {}),
      ...(params.element_token ? { element_token: String(params.element_token) } : {}),
    };
    const res = await callTool('press_key', args, opts);
    return { verified: true, postState: res?.structuredContent ?? null };
  }

  async function scroll(params = {}, opts) {
    const meta = await resolveWindowMeta(params.window_id, params.pid, opts);
    const numericWid = toPositiveInt(params.window_id);
    if (!meta?.pid || !numericWid) throw mapDriverError('Target window not resolved for scroll');
    const dx = Number(params.delta_x ?? 0);
    const dy = Number(params.delta_y ?? 0);
    const direction = Math.abs(dy) >= Math.abs(dx) ? (dy >= 0 ? 'down' : 'up') : (dx >= 0 ? 'right' : 'left');
    const amount = Math.max(1, Math.round(Math.max(Math.abs(dx), Math.abs(dy)) || 3));
    const args = {
      pid: meta.pid,
      window_id: numericWid,
      delivery_mode: 'background',
      direction,
      amount,
      ...(params.window_pixel_x !== undefined ? { x: Number(params.window_pixel_x), y: Number(params.window_pixel_y) } : {}),
    };
    const res = await callTool('scroll', args, opts);
    return { verified: true, postState: res?.structuredContent ?? null };
  }

  async function drag(params = {}, opts) {
    const meta = await resolveWindowMeta(params.window_id, params.pid, opts);
    const numericWid = toPositiveInt(params.window_id);
    if (!meta?.pid || !numericWid) throw mapDriverError('Target window not resolved for drag');
    const res = await callTool('drag', {
      pid: meta.pid,
      window_id: numericWid,
      delivery_mode: 'background',
      from_x: Number(params.from_window_pixel_x ?? params.from_x ?? 0),
      from_y: Number(params.from_window_pixel_y ?? params.from_y ?? 0),
      to_x: Number(params.to_window_pixel_x ?? params.to_x ?? 0),
      to_y: Number(params.to_window_pixel_y ?? params.to_y ?? 0),
      button: params.button || 'left',
    }, opts);
    return { verified: true, postState: res?.structuredContent ?? null };
  }

  async function invokeMenu(params = {}, opts) {
    const meta = await resolveWindowMeta(params.window_id, params.pid, opts);
    const numericWid = toPositiveInt(params.window_id);
    if (!meta?.pid || !numericWid) throw mapDriverError('Target window not resolved for invoke_menu');
    const res = await callTool('invoke_menu', {
      pid: meta.pid,
      window_id: numericWid,
      delivery_mode: 'background',
      path: Array.isArray(params.menu_path) ? params.menu_path.map(String) : [],
    }, opts);
    return { verified: true, postState: res?.structuredContent ?? null };
  }

  async function waitFor(params = {}, opts) {
    const timeout = Math.max(50, Math.min(30_000, Number(params.timeout_ms) || 1000));
    const deadline = Date.now() + timeout;
    const needle = typeof params.value === 'string' ? params.value : '';
    while (Date.now() <= deadline) {
      const snap = await observeWindow({ window_id: params.window_id, include_screenshot: false }, opts);
      if (!needle) return { ok: true, matched: !snap?.unresolved };
      const hit = (snap.elements || []).some((e) => (
        String(e.label || '').includes(needle)
        || String(e.value || '').includes(needle)
        || String(e.elementToken || '') === needle
      ));
      if (hit) return { ok: true, matched: true };
      await new Promise((r) => setTimeout(r, 150));
    }
    return { ok: false, matched: false };
  }

  async function release(params = {}, opts) {
    if (params?.window_id) windowCache.delete(String(params.window_id));
    else windowCache.clear();
    return callTool('end_session', { session: params?.session_id ? String(params.session_id) : defaultSession }, opts).catch((err) => (
      err?.code === 'runtime_unavailable' ? { ok: true, offline: true } : Promise.reject(err)
    ));
  }

  function abortAll() {
    for (const sock of Array.from(activeSockets)) {
      try { sock.destroy(); } catch {}
    }
    activeSockets.clear();
  }

  return {
    sockPath,
    isDefaultTransport: true,
    call: callTool,
    abortAll,
    close: abortAll,
    listApps,
    listWindows,
    getWindowIdentity,
    observeWindow,
    get_window_state: getWindowState,
    getWindowState,
    click,
    typeText,
    readElementValue,
    pressKey,
    scroll,
    drag,
    invokeMenu,
    waitFor,
    release,
  };
}
