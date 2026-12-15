/**
 * AGY Studio Remote PWA — Safe DOM Builders, Formatters & State Selectors
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { isSafeNonTurboPreset, isTurboPreset } from '../../shared/protocol.mjs';
import { normalizeStepStatus as normalizeSharedStepStatus } from '../../shared/step-normalize.mjs';
export { isSafeNonTurboPreset, isTurboPreset };

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DESKTOP_BREAKPOINT_PX = 960;
export const PANE_WIDTH_BOUNDS = {
  sidebar: { min: 200, max: 420, compactDefault: 236, wideDefault: 284, default: 264 },
  overview: { min: 240, max: 440, compactDefault: 264, wideDefault: 316, default: 296 },
  minCenter: 480,
};

export function getDefaultPaneWidth(kind, viewportWidth = 1280) {
  const b = kind === 'sidebar' ? PANE_WIDTH_BOUNDS.sidebar : PANE_WIDTH_BOUNDS.overview;
  const vw = Number(viewportWidth);
  return Number.isFinite(vw) && vw > 0 ? (vw <= 1180 ? b.compactDefault : vw >= 1481 ? b.wideDefault : b.default) : b.default;
}

export function clampPaneWidth(kind, rawWidth, { viewportWidth = 1280, otherPaneWidth = 0, otherCollapsed = false } = {}) {
  const b = kind === 'sidebar' ? PANE_WIDTH_BOUNDS.sidebar : PANE_WIDTH_BOUNDS.overview;
  const vw = Number(viewportWidth);
  const other = otherCollapsed ? 0 : Number.isFinite(Number(otherPaneWidth)) && Number(otherPaneWidth) > 0 ? Number(otherPaneWidth) : getDefaultPaneWidth(kind === 'sidebar' ? 'overview' : 'sidebar', vw);
  const max = Math.max(b.min, Math.min(b.max, Number.isFinite(vw) && vw > 0 ? Math.floor(vw - other - PANE_WIDTH_BOUNDS.minCenter) : b.max));
  const target = Number.isFinite(Number(rawWidth)) ? Math.round(Number(rawWidth)) : getDefaultPaneWidth(kind, vw);
  return { min: b.min, max, value: Math.max(b.min, Math.min(max, target)) };
}

const SVG_NS = 'http://www.w3.org/2000/svg';

export function svgEl(tag, attrsObj = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrsObj)) {
    if (v !== undefined && v !== null && v !== '') node.setAttribute(k, String(v));
  }
  return node;
}

const ICON_SHAPES = {
  sidebar: ['R:2,2.75,12,10.5,2', 'L:6.25,2.75,6.25,13.25'],
  overview: ['R:2,2.75,12,10.5,2', 'L:9.75,2.75,9.75,13.25'],
  refresh: ['P:M13.2 8a5.2 5.2 0 1 1-1.45-3.6', 'Y:13.4 2.4 13.4 5.6 10.2 5.6'],
  more: ['CF:3.2,8,1.3', 'CF:8,8,1.3', 'CF:12.8,8,1.3'],
  doc: ['P:M4.25 2.25h5l3 3v8.5a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1z', 'Y:9.25 2.25 9.25 5.25 12.25 5.25', 'L:5.5,8.5,10.5,8.5', 'L:5.5,11.2,8.5,11.2'],
  git: ['C:5,3.75,1.5', 'C:5,12.25,1.5', 'C:11,6,1.5', 'L:5,5.25,5,10.75', 'P:M11 7.5v1a2.5 2.5 0 0 1-2.5 2.5H5'],
  arrowDown: ['L:8,2.75,8,12.5', 'Y:4.25 8.75 8 12.75 11.75 8.75'],
  folder: ['P:M2.25 4.25a1.25 1.25 0 0 1 1.25-1.25h2.9l1.35 1.5h4.75a1.25 1.25 0 0 1 1.25 1.25v6a1.25 1.25 0 0 1-1.25 1.25h-9a1.25 1.25 0 0 1-1.25-1.25v-7.5z'],
  pin: ['P:M9.8 2.4l3.8 3.8-1.3 1.3-1-.3-2.5 2.5.4 1.8-1.1 1.1-2.5-2.5-2.8 2.8-.7-.7 2.8-2.8-2.5-2.5 1.1-1.1 1.8.4 2.5-2.5-.3-1 1.3-1.3z'],
  compose: ['P:M8 2.75H3.5A1.5 1.5 0 0 0 2 4.25v8.25A1.5 1.5 0 0 0 3.5 14h8.25a1.5 1.5 0 0 0 1.5-1.5V8', 'P:m6 10 2.4-.5 5.35-5.35a1.55 1.55 0 0 0-2.2-2.2L6.2 7.3 6 10Z'],
  terminal: ['Y:3.25 4.75 6.75 8 3.25 11.25', 'L:8.25,11.25,12.75,11.25'],
  layers: ['G:8 2.25 13.75 5.5 8 8.75 2.25 5.5 8 2.25', 'Y:2.25 8.5 8 11.75 13.75 8.5', 'Y:2.25 11.25 8 14.5 13.75 11.25'],
  image: ['R:2.25,3,11.5,10,2', 'CF:6,6.25,1.1', 'P:M3.25 11.5l2.75-2.75 2.25 2.25 2-2 2.5 2.5'],
  paperclip: ['P:M11.6 7.1l-4.5 4.5a2.4 2.4 0 0 1-3.4-3.4l5.2-5.2a1.6 1.6 0 0 1 2.25 2.25l-5.1 5.1a.8.8 0 0 1-1.15-1.15l4.4-4.4'],
  camera: ['P:M2.25 5.75A1.5 1.5 0 0 1 3.75 4.25h1.5l1-1.5h3.5l1 1.5h1.5a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5h-8.5a1.5 1.5 0 0 1-1.5-1.5v-6z', 'C:8,8.75,2.25'],
  back: ['Y2.1:10.25 3.25 5.25 8 10.25 12.75'],
  swap: ['Y:10.5 3 13.5 5.75 10.5 8.5', 'L:3,5.75,13.25,5.75', 'Y:5.5 7.5 2.5 10.25 5.5 13', 'L:13,10.25,2.75,10.25'],
  clock: ['C:8,8,5.75', 'Y:8 4.8 8 8.2 10.4 9.6'],
  copy: ['R:5.25,5.25,8.25,8.25,1.6', 'P:M3.5 10.75H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6.25a1.5 1.5 0 0 1 1.5 1.5v.5'],
  orchPrism: [['polygon', { points: '8,1.5 14,8 8,14.5 2,8', 'stroke-width': '1.4', fill: 'currentColor', 'fill-opacity': '0.16' }], 'CF:8,8,2.1'],
  chevronDown: ['P1.6:M4.2 6.2L8 10l3.8-3.8'],
};

const SETTINGS_ICONS_24 = {
  appearance: ['M4 6h16M4 12h16M4 18h16', [9, 6, 2], [15, 12, 2], [11, 18, 2]],
  notifications: ['M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 0 1-3.46 0'],
  session: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM9 12l2 2 4-4'],
  native: ['M8.5 2h7A2.5 2.5 0 0 1 18 4.5v15a2.5 2.5 0 0 1-2.5 2.5h-7A2.5 2.5 0 0 1 6 19.5v-15A2.5 2.5 0 0 1 8.5 2zM12 18h.01'],
  composerFooter: ['M5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11A2.5 2.5 0 0 1 5.5 4zM3 15h18M7 17.5h3M13 17.5h4'],
  refresh: ['M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6'],
  reconnect: ['M5 12.55a11 11 0 0 1 14.08 0M8.53 16.11a6 6 0 0 1 6.95 0', [12, 19.5, 1]],
  overview: ['M4.5 3h4A1.5 1.5 0 0 1 10 4.5v6A1.5 1.5 0 0 1 8.5 12h-4A1.5 1.5 0 0 1 3 10.5v-6A1.5 1.5 0 0 1 4.5 3zM15.5 3h4A1.5 1.5 0 0 1 21 4.5v2A1.5 1.5 0 0 1 19.5 8h-4A1.5 1.5 0 0 1 14 6.5v-2A1.5 1.5 0 0 1 15.5 3zM15.5 12h4a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5h-4a1.5 1.5 0 0 1-1.5-1.5v-6a1.5 1.5 0 0 1 1.5-1.5zM4.5 16h4a1.5 1.5 0 0 1 1.5 1.5v2A1.5 1.5 0 0 1 8.5 21h-4A1.5 1.5 0 0 1 3 19.5v-2A1.5 1.5 0 0 1 4.5 16z'],
  update: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8.5 11.5L12 8l3.5 3.5M12 16V8'],
  downloads: ['M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4'],
  unpair: ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9'],
  back: ['M15 18l-6-6 6-6'],
  next: ['M9 18l6-6-6-6'],
};

function decodeIconShape(spec) {
  if (Array.isArray(spec)) return svgEl(spec[0], spec[1]);
  const idx = spec.indexOf(':');
  const head = spec.slice(0, idx), body = spec.slice(idx + 1);
  if (head[0] === 'P') return svgEl('path', { d: body, ...(head.length > 1 ? { 'stroke-width': head.slice(1) } : {}) });
  if (head[0] === 'Y') return svgEl('polyline', { points: body, ...(head.length > 1 ? { 'stroke-width': head.slice(1) } : {}) });
  if (head === 'G') return svgEl('polygon', { points: body });
  const p = body.split(',');
  if (head === 'R') return svgEl('rect', { x: p[0], y: p[1], width: p[2], height: p[3], rx: p[4] });
  if (head === 'L') return svgEl('line', { x1: p[0], y1: p[1], x2: p[2], y2: p[3] });
  return svgEl('circle', { cx: p[0], cy: p[1], r: p[2], ...(head === 'CF' ? { fill: 'currentColor', stroke: 'none' } : {}) });
}

export function syncEngineBadgeEl(node, engine = 'agy', available = true) {
  if (!node) return;
  setHidden(node, !available);
  const eng = engine === 'codex' ? 'codex' : 'agy', label = eng === 'codex' ? 'Codex' : 'AGY';
  node.setAttribute('data-engine', eng);
  const textEl = node.querySelector?.('.rc-engine-badge-text');
  if (textEl) {
    textEl.textContent = label;
    const tip = eng === 'codex' ? '当前 Codex，点击切换至 AGY Studio' : '当前 AGY，点击切换至 Codex';
    attrs(node, { title: tip, 'aria-label': tip });
  } else node.textContent = label;
}

export function createSvgIcon(kind, { size = 15, className = 'rc-svg-icon', variant = '' } = {}) {
  const isSettings = variant === 'settings';
  const svg = svgEl('svg', {
    class: className, width: size, height: size, viewBox: isSettings ? '0 0 24 24' : '0 0 16 16',
    fill: 'none', stroke: 'currentColor', 'stroke-width': isSettings ? '1.85' : '1.45',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  });
  if (isSettings) {
    const [d, ...dots] = SETTINGS_ICONS_24[kind] || SETTINGS_ICONS_24.next;
    svg.appendChild(svgEl('path', { d }));
    for (const [cx, cy, r] of dots) svg.appendChild(svgEl('circle', { cx, cy, r, fill: 'currentColor' }));
    return svg;
  }
  for (const spec of ICON_SHAPES[kind] || []) svg.appendChild(decodeIconShape(spec));
  return svg;
}

export function formatBytes(bytes, { kbDecimals = 1 } = {}) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${kbDecimals > 0 ? (n / 1024).toFixed(kbDecimals) : Math.max(1, Math.round(n / 1024))} KB`;
  return `${Math.round(n)} B`;
}

export function resolveLayoutMode(pref, viewportWidth = 1024) {
  if (pref === 'desktop' || pref === 'mobile') return pref;
  const w = Number(viewportWidth);
  return Number.isFinite(w) && w >= DESKTOP_BREAKPOINT_PX ? 'desktop' : 'mobile';
}

export function formatResetCountdown(sec, nowMs = Date.now()) {
  const raw = Number(sec);
  if (!Number.isFinite(raw) || raw <= 0) return '';
  const total = raw > 1e12 ? Math.floor(raw / 1000) - Math.floor(nowMs / 1000) : raw > 1e9 ? Math.floor(raw) - Math.floor(nowMs / 1000) : raw;
  if (!Number.isFinite(total) || total <= 0) return '';
  const mins = Math.ceil(total / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60), remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24), remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

const copyFlashTimers = new WeakMap();

export function copyTextWithFeedback(btnNode, text, { idleText = '复制', doneText = '已复制', textTarget = null } = {}) {
  const val = String(text ?? '');
  if (!val) return;
  copyPlainText(val).then((ok) => {
    if (!ok || !btnNode) return;
    const prev = copyFlashTimers.get(btnNode);
    if (prev) clearTimeout(prev);
    const labelNode = textTarget || btnNode;
    labelNode.textContent = doneText;
    btnNode.setAttribute('data-copied', 'true');
    const timer = setTimeout(() => {
      copyFlashTimers.delete(btnNode);
      labelNode.textContent = idleText;
      btnNode.removeAttribute('data-copied');
    }, 1400);
    timer?.unref?.();
    copyFlashTimers.set(btnNode, timer);
  }).catch(() => {});
}

/* Safe DOM helper — strictly textContent / setAttribute only */
export function el(spec, propsOrChild, ...children) {
  const parts = String(spec).split('.');
  const node = document.createElement(parts[0] || 'div');
  const baseCls = parts.length > 1 ? parts.slice(1).filter(Boolean).join(' ') : '';
  if (baseCls) node.className = baseCls;
  const hasProps = propsOrChild !== null && typeof propsOrChild === 'object' && !Array.isArray(propsOrChild) && !propsOrChild.nodeType;
  if (hasProps) {
    for (const [key, val] of Object.entries(propsOrChild)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === 'className') {
        const extra = String(val).trim();
        if (extra) node.className = baseCls ? `${baseCls} ${extra}` : extra;
        else if (!baseCls) node.className = '';
      } else if (key === 'text') node.textContent = String(val);
      else if (/^on[A-Z]/.test(key) && typeof val === 'function') node.addEventListener(key.slice(2).toLowerCase(), val);
      else if (key === 'disabled' || key === 'checked' || key === 'open') node[key] = Boolean(val);
      else if (key === 'value') node.value = String(val);
      else if (key === 'style') {
        if (typeof val === 'object') {
          for (const [p, v] of Object.entries(val)) {
            if (v === undefined || v === null || v === false) continue;
            if (p.startsWith('--') || p.includes('-')) node.style.setProperty(p, String(v));
            else node.style[p] = String(v);
          }
        } else if (typeof val === 'string') {
          for (const decl of val.split(';')) {
            const idx = decl.indexOf(':');
            if (idx > 0) { const p = decl.slice(0, idx).trim(), v = decl.slice(idx + 1).trim(); if (p && v) node.style.setProperty(p, v); }
          }
        }
      } else if (!/^on/i.test(key)) node.setAttribute(key, String(val));
    }
    return appendNodes(node, ...children);
  }
  return appendNodes(node, propsOrChild, ...children);
}

export function btn(className, content, onClick, attrsObj, ...kids) {
  const hasFn = typeof onClick === 'function';
  const extra = hasFn ? attrsObj : onClick && typeof onClick === 'object' ? onClick : attrsObj;
  const props = { type: 'button', ...(className ? { className } : {}), ...(extra || {}), ...(hasFn ? { onClick } : {}) };
  return el('button', props, content, ...kids);
}

export function readFileAsDataUrl(file, { unavailableErr = 'file_reader_unavailable', readErr = 'file_read_failed' } = {}) {
  return new Promise((resolve, reject) => {
    if (!file || typeof FileReader !== 'function') return reject(new Error(unavailableErr));
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error(readErr));
    reader.readAsDataURL(file);
  });
}

export function renderScaledCanvas(source, origW, origH, maxEdge, dimFactor = 1) {
  const w0 = Math.max(1, origW || 1), h0 = Math.max(1, origH || 1);
  const scale = Math.min(1, maxEdge / Math.max(w0, h0)) * dimFactor;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w0 * scale));
  canvas.height = Math.max(1, Math.round(h0 * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

export function appendNodes(parent, ...items) {
  for (const child of items.flat(Infinity)) {
    if (child === undefined || child === null || child === false || child === '') continue;
    parent.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
  return parent;
}

export const uniqKeys = (...vals) => [...new Set(vals.flat().map((v) => String(v || '').trim()).filter(Boolean))];
export const stopEv = (fn) => (ev) => { ev?.stopPropagation?.(); fn?.(ev); };

export function mergeEffectiveProjects(state) {
  const tapList = Array.isArray(state?.tapProjects) ? state.tapProjects : [];
  const ovList = Array.isArray(state?.studioOverview?.projects) ? state.studioOverview.projects : [];
  const ovById = new Map(ovList.filter((p) => p?.id).map((p) => [p.id, p]));
  const ovByName = new Map(ovList.filter((p) => p?.name).map((p) => [p.name, p]));
  const out = [], seen = new Set();
  for (const tp of tapList) {
    if (!tp?.id || seen.has(tp.id)) continue;
    seen.add(tp.id);
    const ov = ovById.get(tp.id) || ovByName.get(tp.name) || null;
    out.push({
      ...(ov || {}), ...tp, id: tp.id, name: tp.name || ov?.name || 'Project',
      ...(tp.rootPath || ov?.rootPath ? { rootPath: tp.rootPath || ov?.rootPath } : {}),
      ...(tp.shortPath || ov?.shortPath ? { shortPath: tp.shortPath || ov?.shortPath } : {}),
    });
  }
  for (const op of ovList) {
    if (!op?.id || seen.has(op.id)) continue;
    seen.add(op.id);
    out.push(op);
  }
  return out;
}

export function unwrapNestedStr(val) {
  if (typeof val !== 'string') return '';
  let s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { const unq = JSON.parse(s); if (typeof unq === 'string') s = unq.trim(); } catch {}
  }
  return s;
}

export function parseJsonObj(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try { const o = JSON.parse(raw.trim()); return o && typeof o === 'object' ? o : null; } catch { return null; }
}

export function hasNonEmptyArgs(raw) {
  if (!raw) return false;
  if (typeof raw === 'object') return Object.keys(raw).length > 0;
  const s = String(raw).trim();
  return Boolean(s && s !== '{}' && s !== 'null' && s !== '[]');
}

export function parseChecklistItems(rawSteps, includeDesc = false) {
  let arr = Array.isArray(rawSteps) ? rawSteps : null;
  if (!arr && typeof rawSteps === 'string') {
    try { const dec = JSON.parse(rawSteps); if (Array.isArray(dec)) arr = dec; } catch {}
  }
  if (!arr?.length) return null;
  const items = [];
  for (const s of arr) {
    if (!s || typeof s !== 'object') continue;
    const title = unwrapNestedStr(String(s.title || s.Title || (includeDesc ? s.description || s.text || '' : ''))).trim();
    const status = unwrapNestedStr(String(s.status || s.Status || 'pending')).toLowerCase();
    if (title) items.push({ title, status });
  }
  return items.length ? items : null;
}

export function shortenDisplayPath(rawPath) {
  const line = unwrapNestedStr(String(rawPath || '')).split('\n')[0];
  if (!line) return '';
  const norm = line.replace(/\\/g, '/');
  if (norm.startsWith('/') || /^[A-Za-z]:\//.test(norm)) {
    const parts = norm.split('/').filter(Boolean);
    return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : norm;
  }
  return line;
}

export function copyBtn(text, cls = 'rc-code-copy', extra = null) {
  const b = btn(cls, '复制', () => copyTextWithFeedback(b, text), extra);
  return b;
}

export const imgIcoBadge = (size = 13) => span('rc-img-ico-wrap', null, { 'aria-hidden': 'true' }, createSvgIcon('image', { size }));

export const toRunningSubagent = (c, fb = '') => ({
  id: c.id, title: c.title || c.summary || fb || c.id, status: c.status, stepCount: Number(c.stepCount || 0),
});

export function mergeSummariesDelta(prevList, data) {
  if (Array.isArray(data?.conversations)) return data.conversations;
  const next = new Map((Array.isArray(prevList) ? prevList : []).filter((c) => c?.id).map((c) => [c.id, { ...c }]));
  const prevBgById = new Map([...next].map(([cid, c]) => [cid, Boolean(c.backgroundRunning)]));
  const explicitWaitIds = new Set(), explicitRunIds = new Set();

  for (const item of Array.isArray(data?.changed) ? data.changed : []) {
    if (!item?.id) continue;
    if ('waitingSubagents' in item) explicitWaitIds.add(item.id);
    if ('runningSubagents' in item) explicitRunIds.add(item.id);
    const prevItem = next.get(item.id) || {};
    const merged = { ...prevItem, ...item };
    if ('waitingSteps' in item && !('waitingSubagents' in item)) {
      merged.waitingSubagents = Array.isArray(prevItem.waitingSubagents) ? prevItem.waitingSubagents : [];
    }
    next.set(item.id, merged);
  }
  const removedIds = new Set(Array.isArray(data?.removed) ? data.removed : []);
  for (const rmId of removedIds) next.delete(rmId);
  if (data?.summaries && typeof data.summaries === 'object') {
    for (const [cid, patch] of Object.entries(data.summaries)) {
      if (patch === null) { next.delete(cid); removedIds.add(cid); }
      else {
        if ('waitingSubagents' in patch) explicitWaitIds.add(cid);
        if ('runningSubagents' in patch) explicitRunIds.add(cid);
        next.set(cid, { ...(next.get(cid) || { id: cid }), ...patch, id: cid });
      }
    }
  }

  const toWaitSub = (c, fb = '') => ({ id: c.id, title: c.title || c.summary || fb || c.id, waitingSteps: c.waitingSteps });
  const toIdMap = (arr) => new Map((Array.isArray(arr) ? arr : []).filter((s) => s?.id && !removedIds.has(s.id)).map((s) => [s.id, s]));
  const reconcileRunList = (list, dropMissing = false) => {
    const out = [], seen = new Set();
    for (const s of list) {
      if (!s?.id || removedIds.has(s.id) || seen.has(s.id)) continue;
      const live = next.get(s.id);
      if (live ? !isSubagentActive(live) : dropMissing) continue;
      seen.add(s.id);
      out.push(live ? toRunningSubagent(live, s.title) : s);
    }
    return { out, seen };
  };
  const isBgStopped = (pid, conv) => !explicitRunIds.has(pid) && prevBgById.get(pid) === true && conv.backgroundRunning === false && !isRunningStatus(conv.status);

  if (data?.byParent && typeof data.byParent === 'object') {
    for (const [pid, conv] of next) {
      if (!conv) continue;
      const prevSubMap = toIdMap(conv.waitingSubagents), prevRunMap = toIdMap(conv.runningSubagents);
      const queue = Array.isArray(data.byParent[pid]) ? [...data.byParent[pid]] : [];
      if (!queue.length) {
        if (!explicitWaitIds.has(pid) || !Array.isArray(conv.waitingSubagents)) conv.waitingSubagents = [];
        conv.runningSubagents = explicitRunIds.has(pid) && Array.isArray(conv.runningSubagents) ? reconcileRunList(conv.runningSubagents).out : [];
        continue;
      }
      const seen = new Set([pid]), wSubs = [], rSubs = [], bgStopped = isBgStopped(pid, conv);
      while (queue.length) {
        const childId = queue.shift();
        if (!childId || seen.has(childId)) continue;
        seen.add(childId);
        const child = next.get(childId);
        if (child) {
          if (!child.archived && child.waitingSteps?.length) wSubs.push(toWaitSub(child));
          if (isSubagentActive(child)) rSubs.push(toRunningSubagent(child));
        } else {
          const prevSub = prevSubMap.get(childId);
          if (prevSub?.waitingSteps?.length) wSubs.push(prevSub);
          if (prevRunMap.has(childId) && !bgStopped) rSubs.push(prevRunMap.get(childId));
        }
        if (Array.isArray(data.byParent[childId])) queue.push(...data.byParent[childId]);
      }
      conv.waitingSubagents = wSubs;
      conv.runningSubagents = explicitRunIds.has(pid) && Array.isArray(conv.runningSubagents) ? reconcileRunList(conv.runningSubagents).out : rSubs;
    }
  } else {
    const activeByParent = new Map();
    for (const c of next.values()) {
      if (c?.parentConversationId && isSubagentActive(c)) {
        const arr = activeByParent.get(c.parentConversationId) || [];
        arr.push(toRunningSubagent(c));
        activeByParent.set(c.parentConversationId, arr);
      }
    }
    for (const [pid, conv] of next) {
      if (!conv) continue;
      if (Array.isArray(conv.runningSubagents)) {
        const { out, seen } = reconcileRunList(conv.runningSubagents, isBgStopped(pid, conv));
        if (!explicitRunIds.has(pid)) for (const ch of activeByParent.get(pid) || []) if (!seen.has(ch.id)) out.push(ch);
        conv.runningSubagents = out;
      } else if (activeByParent.has(pid)) conv.runningSubagents = activeByParent.get(pid);
      if (conv.waitingSubagents?.length && !explicitWaitIds.has(pid)) {
        conv.waitingSubagents = conv.waitingSubagents.reduce((acc, s) => {
          if (!s?.id || removedIds.has(s.id)) return acc;
          const live = next.get(s.id);
          if (!live) acc.push(s);
          else if (!live.archived && live.waitingSteps?.length) acc.push(toWaitSub(live, s.title));
          return acc;
        }, []);
      }
    }
  }
  return Array.from(next.values());
}

export function clearNode(node) { while (node.firstChild) node.removeChild(node.firstChild); }
export const div = (className, ...kids) => el('div', className ? { className } : {}, ...kids);
export const span = (className, text, extra, ...kids) => el('span', { ...(className ? { className } : {}), ...(text != null ? { text } : {}), ...extra }, ...kids);
export const checklistIcon = (st) => (st === 'done' ? '✓' : st === 'in_progress' ? '●' : st === 'failed' ? '✕' : st === 'skipped' ? '–' : '○');
export const pill = (text, tone, cls = '') => el('span', { className: cls ? `rc-pill ${cls}` : 'rc-pill', ...(tone ? { 'data-tone': tone } : {}), text });
export const btnSm = (cls, text, onClick, extra, ...kids) => btn(cls ? `rc-btn is-sm ${cls}` : 'rc-btn is-sm', text, onClick, extra, ...kids);
export const attrs = (node, obj) => { if (node) for (const [k, v] of Object.entries(obj)) if (v != null) node.setAttribute(k, String(v)); };
export const kvRow = (label, valNode, cls = 'rc-ov-kv', labelCls = 'rc-ov-muted') => el('div', { className: cls }, el('span', { className: labelCls, text: label }), valNode);
export const setHidden = (node, hidden) => { node?.classList.toggle('rc-hidden', Boolean(hidden)); };

export function formatTime(ts) {
  if (!ts) return '';
  const d = typeof ts === 'number' ? new Date(ts) : new Date(String(ts));
  if (Number.isNaN(d.getTime())) return '';
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

export function formatRelativeTime(ts) {
  if (!ts) return '';
  const ms = typeof ts === 'number' ? ts : Date.parse(String(ts));
  if (!Number.isFinite(ms)) return '';
  const diff = Math.max(0, Date.now() - ms);
  return diff < 60_000 ? '刚刚' : diff < 3_600_000 ? `${Math.floor(diff / 60_000)}m` : diff < 86_400_000 ? `${Math.floor(diff / 3_600_000)}h` : `${Math.floor(diff / 86_400_000)}d`;
}

export function isRunningStatus(status) {
  if (status === 2 || status === 8) return true;
  const s = String(status || '').toUpperCase();
  return s.includes('RUNNING') || s.includes('WAITING');
}

export function isConversationTurnActive(convo, snap = null, streamEntry = null) {
  if (typeof streamEntry === 'object' && streamEntry && isRunningStatus(streamEntry.status)) return true;
  if (typeof snap?.turnActive === 'boolean') return snap.turnActive;
  if (typeof convo?.turnActive === 'boolean') return convo.turnActive;
  if (!isRunningStatus(snap?.status ?? convo?.status)) return false;
  if ((snap?.waitingSteps?.length || 0) + (convo?.waitingSteps?.length || 0) > 0) return true;
  const steps = Array.isArray(snap?.steps) ? snap.steps : null;
  if (steps?.length && !snap?.streamingText) {
    const last = steps[steps.length - 1], lt = String(last?.type || '');
    if ((lt === 'PLANNER_RESPONSE' || lt === '15') && String(last?.status || '').toUpperCase() === 'DONE' && !last?.toolCalls?.length) return false;
  }
  return true;
}

export const isSubagentActive = (c) => Boolean(c && !c.archived && String(c.status || '').toUpperCase() !== 'KILLED' && (isRunningStatus(c.status) || Boolean(c.backgroundRunning)));

export function filterActiveRunningSubagents(convo, conversations = null) {
  const subs = Array.isArray(convo?.runningSubagents) ? convo.runningSubagents : [];
  if (!subs.length) return [];
  const liveMap = conversations?.length ? new Map(conversations.filter((c) => c?.id).map((c) => [c.id, c])) : null;
  return subs.filter((s) => s?.id && (!liveMap?.has(s.id) || isSubagentActive(liveMap.get(s.id))));
}

export const hasBackgroundTasks = (convo, snap = null, conversations = null) =>
  Boolean(snap?.backgroundRunning || convo?.backgroundRunning) || filterActiveRunningSubagents(convo, conversations).length > 0;

export function normalizeRunStatus(status) {
  if (status === 2) return { label: '运行中', tone: 'info' };
  if (status === 8) return { label: '待处理', tone: 'warn' };
  if (status === 4 || status === 7) return { label: '错误', tone: 'danger' };
  if (status === 6) return { label: '已取消', tone: 'neutral' };
  const s = String(status || '').toUpperCase();
  if (s.includes('RUNNING')) return { label: '运行中', tone: 'info' };
  if (s.includes('ERROR') || s.includes('FAIL')) return { label: '错误', tone: 'danger' };
  if (s.includes('CANCEL')) return { label: '已取消', tone: 'neutral' };
  if (s.includes('IDLE') || status === 1 || status === 3) return { label: '空闲', tone: 'neutral' };
  return { label: s || '未知', tone: 'neutral' };
}

const STEP_TONES = { DONE: 'ok', RUNNING: 'info', ERROR: 'danger' };

export function normalizeStepStatus(status) {
  const numeric = typeof status === 'number';
  const label = numeric
    ? normalizeSharedStepStatus(status, String(status || 'STEP').toUpperCase())
    : normalizeSharedStepStatus(String(status || 'STEP')) || 'STEP';
  if (status === 8) return { label: 'WAITING', tone: 'warn' };
  if (numeric && label === 'PENDING') return { label: 'QUEUED', tone: 'neutral' };
  if (numeric && label === 'CANCELED') return { label, tone: 'warn' };
  return { label, tone: Object.hasOwn(STEP_TONES, label) ? STEP_TONES[label] : 'neutral' };
}

export function reconcilePreservedOlderSteps(olderSteps, { nextMin = null, activeStepIndices = null } = {}) {
  if (!Array.isArray(olderSteps) || !olderSteps.length) return [];
  const activeSet = Array.isArray(activeStepIndices) ? new Set(activeStepIndices.map(Number).filter(Number.isInteger)) : null;
  const out = [];
  for (const s of olderSteps) {
    if (!s || !Number.isInteger(s.idx) || (Number.isInteger(nextMin) && s.idx >= nextMin)) continue;
    const norm = normalizeStepStatus(s.status).label;
    const isActiveLike = norm === 'RUNNING' || norm === 'QUEUED' || norm === 'PENDING';
    out.push(isActiveLike && (!activeSet || !activeSet.has(s.idx)) ? { ...s, status: 'DONE' } : s);
  }
  return out;
}

export function buildTimelineLoadingSkeleton(label = '正在加载会话') {
  const mkBar = (cls) => el(`span.rc-skel-bar.${cls}`);
  return el('div.rc-loading-shell', { role: 'status', 'aria-live': 'polite', 'aria-busy': 'true' },
    el('div.rc-loading-banner', el('span.rc-loading-orbit', { 'aria-hidden': 'true' }), el('span.rc-loading-label', label),
      el('span.rc-loading-dots', { 'aria-hidden': 'true' }, el('span.rc-loading-dot'), el('span.rc-loading-dot'), el('span.rc-loading-dot'))),
    el('div.rc-loading-skeleton', { 'aria-hidden': 'true' },
      el('div.rc-skel-row.is-user', el('div.rc-skel-bubble', mkBar('is-w78'), mkBar('is-w46'))),
      el('div.rc-skel-row.is-assistant.is-delay-1', el('div.rc-skel-card', el('div.rc-skel-chip'), mkBar('is-w92'), mkBar('is-w78'), mkBar('is-w54'))),
      el('div.rc-skel-row.is-user.is-delay-2', el('div.rc-skel-bubble.is-compact', mkBar('is-w64'))),
      el('div.rc-skel-row.is-assistant.is-delay-3', el('div.rc-skel-card', mkBar('is-w84'), mkBar('is-w60'))))
  );
}

const PRESET_BADGES = [['UNSPECIFIED (0)', 'warn'], ['SAFE (1)', 'ok'], ['REVIEW (2)', 'ok'], ['TURBO (3)', 'danger']];

export function formatPresetBadge(preset) {
  if (typeof preset === 'boolean' || preset == null || (typeof preset === 'string' && !/^\d+$/.test(preset.trim()))) {
    return { label: 'Preset 未知', tone: 'warn' };
  }
  const n = Number(preset);
  return PRESET_BADGES[n] ? { label: PRESET_BADGES[n][0], tone: PRESET_BADGES[n][1] } : { label: Number.isFinite(n) ? `Preset ${n}` : 'Preset 未知', tone: 'warn' };
}

const WS_STATUS_MAP = {
  connected: ['已连接', 'ok'], connecting: ['握手连接中', 'warn'], reconnecting: ['重连中…', 'warn', true],
  offline: ['网络已断开', 'warn', true], auth_expired: ['登录态已过期', 'danger'], revoked: ['设备已吊销', 'danger'], error: ['连接异常', 'danger', true],
};

export function normalizeWsStatus(status, detail = '') {
  const hit = Object.hasOwn(WS_STATUS_MAP, status) ? WS_STATUS_MAP[status] : null;
  return hit ? { label: hit[2] ? detail || hit[0] : hit[0], tone: hit[1] } : { label: '未连接', tone: 'neutral' };
}

export function shortFingerprint(fp) {
  const s = String(fp || '');
  return !s ? '未知' : s.length <= 20 ? s : `${s.slice(0, 10)}…${s.slice(-8)}`;
}

export const requiresTurboAck = (preset) => isTurboPreset(preset);
const convoLabel = (c) => c.title || c.summary || c.id.slice(0, 8);

export function countConvoWaiting(c) {
  let n = Array.isArray(c?.waitingSteps) ? c.waitingSteps.length : 0;
  for (const s of Array.isArray(c?.waitingSubagents) ? c.waitingSubagents : []) {
    if (Array.isArray(s?.waitingSteps)) n += s.waitingSteps.length;
  }
  return n;
}

export function collectPendingApprovals(state) {
  const out = [], seenKeys = new Set(), byId = new Map(state.conversations.map((c) => [c.id, c]));
  const pushWaiting = (cascadeId, title, parentTitle, isSubagent, w) => {
    if (!w || typeof w !== 'object') return;
    const key = `${cascadeId}:${w.stepIndex ?? ''}:${w.waitingStepHash || w.toolName || ''}`;
    if (!seenKeys.has(key)) { seenKeys.add(key); out.push({ cascadeId, title, parentTitle, isSubagent, ...w }); }
  };
  for (const convo of state.conversations) {
    const label = convoLabel(convo), parentTitle = convo.parentConversationId ? byId.get(convo.parentConversationId)?.title || null : null;
    for (const w of Array.isArray(convo.waitingSteps) ? convo.waitingSteps : []) pushWaiting(convo.id, label, parentTitle, Boolean(convo.parentConversationId), w);
    for (const sub of Array.isArray(convo.waitingSubagents) ? convo.waitingSubagents : []) {
      if (!sub?.id) continue;
      for (const w of Array.isArray(sub.waitingSteps) ? sub.waitingSteps : []) pushWaiting(sub.id, convoLabel(sub), label, true, w);
    }
  }
  return out;
}

export function getEffectiveWaitingCount(state, convo) {
  let count = Array.isArray(convo.waitingSteps) ? convo.waitingSteps.length : 0;
  const counted = new Set();
  for (const sub of Array.isArray(convo.waitingSubagents) ? convo.waitingSubagents : []) {
    if (sub?.id) { counted.add(sub.id); count += Array.isArray(sub.waitingSteps) ? sub.waitingSteps.length : 0; }
  }
  for (const c of state.conversations) {
    if (c.parentConversationId === convo.id && !counted.has(c.id) && Array.isArray(c.waitingSteps)) count += c.waitingSteps.length;
  }
  return count;
}

export function findConversationMeta(state, cascadeId) {
  if (!cascadeId) return null;
  const direct = state.conversations.find((c) => c.id === cascadeId);
  if (direct) return direct;
  for (const parent of state.conversations) {
    const hit = (Array.isArray(parent.waitingSubagents) ? parent.waitingSubagents : []).find((s) => s?.id === cascadeId);
    if (hit) return { id: hit.id, title: hit.title || hit.summary || hit.id, summary: hit.summary || '', status: 'WAITING', parentConversationId: parent.id, waitingSteps: Array.isArray(hit.waitingSteps) ? hit.waitingSteps : [] };
  }
  return null;
}

export function isConversationBusy(state, c) {
  if (!c?.id) return false;
  return Boolean(c.turnActive || isRunningStatus(c.status) || (state?.activeEngine !== 'codex' && hasBackgroundTasks(c, null, state?.conversations)));
}

export function isConversationUnread(state, c, unreadSet = null) {
  return Boolean(c?.id && (unreadSet?.has?.(c.id) || c.unread) && !isConversationBusy(state, c) && getEffectiveWaitingCount(state, c) === 0);
}

export function filterConversations(state, unreadIds = null) {
  const q = state.searchQuery.trim().toLowerCase(), rawU = unreadIds ?? state?.unreadIds;
  const uSet = state.filter === 'unread' ? (rawU instanceof Set ? rawU : new Set(Array.isArray(rawU) ? rawU : [])) : null;
  const projects = Array.isArray(state.studioOverview?.projects) ? state.studioOverview.projects : [];
  return state.conversations
    .filter((c) => {
      if (!state.includeSubagents && c.parentConversationId) return false;
      const wtMeta = state.studioOverview?.worktreeByCid?.[c.id];
      const pid = String(c.projectId || wtMeta?.projectId || '');
      if (state.selectedProjectId && pid !== state.selectedProjectId) return false;
      if (state.filter === 'running' && !isRunningStatus(c.status) && !hasBackgroundTasks(c, null, state.conversations)) return false;
      if (state.filter === 'waiting' && getEffectiveWaitingCount(state, c) === 0) return false;
      if (state.filter === 'unread' && !isConversationUnread(state, c, uSet)) return false;
      if (q) {
        const projName = pid ? projects.find((p) => p.id === pid)?.name || '' : '';
        const hay = `${c.title || ''} ${c.summary || ''} ${c.id || ''} ${wtMeta?.branch || ''} ${wtMeta?.repoName || ''} ${projName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const dw = (getEffectiveWaitingCount(state, b) > 0 ? 1 : 0) - (getEffectiveWaitingCount(state, a) > 0 ? 1 : 0);
      if (dw) return dw;
      const pa = a.pinned ? 1 : 0, pb = b.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      if (pa && pb) {
        const dOrd = (Number.isInteger(a.pinnedOrder) ? a.pinnedOrder : 9999) - (Number.isInteger(b.pinnedOrder) ? b.pinnedOrder : 9999);
        if (dOrd) return dOrd;
      }
      return (Number(b.lastModifiedTime || 0) || Date.parse(b.lastModifiedTime || 0) || 0) - (Number(a.lastModifiedTime || 0) || Date.parse(a.lastModifiedTime || 0) || 0);
    });
}

const MODAL_FOCUS_SEL = 'button:not([disabled]),[href],input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
const modalTraps = new WeakMap(), trapStack = [];

function isVisCtrl(n, hasLayout) {
  if (!n || n.disabled || n.hidden || n.getAttribute?.('aria-hidden') === 'true' || n.closest?.('.rc-hidden,[hidden]')) return false;
  if (typeof getComputedStyle === 'function') {
    const cs = getComputedStyle(n);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
  }
  if (hasLayout && n.getBoundingClientRect) {
    const r = n.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
  }
  return true;
}

function focusSafe(n, ps = true) {
  if (!n?.focus) return;
  try { n.focus(ps ? { preventScroll: true } : undefined); } catch { try { n.focus(); } catch {} }
}

function getFocusables(dlg) {
  const dr = dlg?.getBoundingClientRect?.();
  return Array.from(dlg?.querySelectorAll?.(MODAL_FOCUS_SEL) || []).filter((n) => isVisCtrl(n, Boolean(dr && (dr.width > 0 || dr.height > 0))));
}

export function activateFocusTrap(host, dialog, triggerEl = null, initialFocusEl = null) {
  const doc = dialog?.ownerDocument || host?.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!host || !dialog || !doc) return;
  if (!dialog.hasAttribute('tabindex')) dialog.setAttribute('tabindex', '-1');
  let entry = modalTraps.get(host);
  if (!entry) {
    const okTrig = (n) => Boolean(n && n.nodeType === 1 && n !== doc.body && n !== doc.documentElement && !host.contains(n));
    const onKey = (ev) => {
      if (ev.key !== 'Tab' || trapStack[trapStack.length - 1] !== entry || !entry.dialog?.isConnected) return;
      const list = getFocusables(entry.dialog);
      ev.preventDefault();
      if (!list.length) return focusSafe(entry.dialog);
      const idx = doc.activeElement && entry.dialog.contains(doc.activeElement) ? list.indexOf(doc.activeElement) : -1;
      focusSafe(list[ev.shiftKey ? (idx <= 0 ? list.length - 1 : idx - 1) : (idx < 0 || idx >= list.length - 1 ? 0 : idx + 1)], false);
    };
    entry = { host, dialog, doc, triggerEl: okTrig(triggerEl) ? triggerEl : okTrig(doc.activeElement) ? doc.activeElement : null, onKey };
    modalTraps.set(host, entry);
    trapStack.push(entry);
    doc.addEventListener('keydown', onKey, true);
  } else entry.dialog = dialog;
  if (!doc.activeElement || !dialog.contains(doc.activeElement)) {
    const list = getFocusables(dialog);
    focusSafe(initialFocusEl && list.includes(initialFocusEl) ? initialFocusEl : list[0] || dialog);
  }
}

export function releaseFocusTrap(host, restoreFocus = true) {
  const entry = host && modalTraps.get(host);
  if (!entry) return;
  modalTraps.delete(host);
  const idx = trapStack.indexOf(entry);
  if (idx >= 0) trapStack.splice(idx, 1);
  entry.doc?.removeEventListener?.('keydown', entry.onKey, true);
  const trig = entry.triggerEl;
  if (!restoreFocus || !trig?.isConnected) return;
  const br = entry.doc?.body?.getBoundingClientRect?.();
  if (isVisCtrl(trig, Boolean(br && (br.width > 0 || br.height > 0)))) focusSafe(trig);
}

export const DEFAULT_MAX_ATTACHMENTS = 6;
export const MIN_MAX_ATTACHMENTS = 1;
export const MAX_MAX_ATTACHMENTS = 12;

export function normalizeMaxAttachments(val) {
  if (val == null || val === '') return DEFAULT_MAX_ATTACHMENTS;
  const n = Math.round(Number(val));
  return Number.isFinite(n) ? Math.min(MAX_MAX_ATTACHMENTS, Math.max(MIN_MAX_ATTACHMENTS, n)) : DEFAULT_MAX_ATTACHMENTS;
}

export async function copyPlainText(text) {
  const str = String(text || '');
  if (!str) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator?.clipboard?.writeText) { await navigator.clipboard.writeText(str); return true; }
  } catch {}
  try {
    if (typeof document !== 'undefined' && document.body && typeof document.execCommand === 'function') {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      Object.assign(ta.style, { position: 'fixed', left: '-9999px', top: '-9999px', opacity: '0' });
      document.body.appendChild(ta);
      try { ta.select(); return Boolean(document.execCommand('copy')); } finally { ta.remove(); }
    }
  } catch {}
  return false;
}
