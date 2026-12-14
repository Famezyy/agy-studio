/**
 * AGY Studio Remote PWA — Conversation Bottom Bar V2 (Model/Effort Capsule, SVG Context Ring,
 * Live Speed Pill, Auto-Growing Composer & Client-Side Image Attachment Compression).
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement / createElementNS + textContent only.
 */
import {
  DEFAULT_MAX_ATTACHMENTS, appendNodes, btn, btnSm, checklistIcon, clearNode, createSvgIcon,
  div, el, formatBytes, hasNonEmptyArgs, kvRow, normalizeMaxAttachments, parseChecklistItems,
  parseJsonObj, pill, readFileAsDataUrl, renderScaledCanvas, setHidden, span, stopEv, svgEl,
} from './ui-helpers.mjs';

const RING_RADIUS = 7, RING_CIRC = 2 * Math.PI * RING_RADIUS, MAX_IMAGE_DIM = 1600, MAX_B64_CHARS = 600_000;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const ALLOWED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function parseDataUrlParts(dataUrl) {
  const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || '').trim());
  return m ? { mimeType: m[1].toLowerCase(), dataBase64: m[2] } : null;
}

const makeImageRecord = (name, { mimeType, dataBase64 }) => ({
  id: `img-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  name, mimeType, dataBase64,
  previewUrl: `data:${mimeType};base64,${dataBase64}`,
  sizeBytes: Math.floor((dataBase64.length * 3) / 4),
});

export async function compressImageFile(file) {
  if (!file || typeof file !== 'object') throw new Error('invalid_image_file');
  const rawType = String(file.type || 'image/png').toLowerCase(), safeName = String(file.name || 'pasted-image.png').slice(0, 128);
  const canCanvas = typeof createImageBitmap === 'function' && typeof document !== 'undefined' && typeof document.createElement === 'function';

  if (!canCanvas || (rawType === 'image/gif' && Number(file.size || 0) <= 380_000)) {
    const parsed = parseDataUrlParts(await readFileAsDataUrl(file));
    if (!parsed || !ALLOWED_MIME_TYPES.has(parsed.mimeType)) throw new Error('unsupported_image_type');
    if (parsed.dataBase64.length > MAX_B64_CHARS) throw new Error('image_too_large');
    return makeImageRecord(safeName, parsed);
  }

  const bitmap = await createImageBitmap(file);
  try {
    let chosenParts = null;
    for (const dimFactor of [1, 0.78, 0.58]) {
      const canvas = renderScaledCanvas(bitmap, bitmap.width, bitmap.height, MAX_IMAGE_DIM, dimFactor);
      if (!canvas) throw new Error('canvas_unavailable');
      for (const mime of ['image/webp', 'image/jpeg']) {
        for (const q of [0.82, 0.68, 0.52]) {
          let candidate = '';
          try { candidate = canvas.toDataURL(mime, q); } catch {}
          const parsed = parseDataUrlParts(candidate);
          if (parsed && ALLOWED_MIME_TYPES.has(parsed.mimeType) && parsed.dataBase64.length <= MAX_B64_CHARS) { chosenParts = parsed; break; }
        }
        if (chosenParts) break;
      }
      if (chosenParts) break;
    }
    if (!chosenParts || chosenParts.dataBase64.length > MAX_B64_CHARS) throw new Error('image_too_large');
    return makeImageRecord(safeName, chosenParts);
  } finally { bitmap.close?.(); }
}

export function autoResizeTextarea(textarea) {
  if (!textarea?.style) return;
  if (!String(textarea.value || '')) { textarea.style.height = ''; return; }
  textarea.style.height = 'auto';
  const scHeight = Number(textarea.scrollHeight || 0);
  if (scHeight > 0) textarea.style.height = `${Math.min(180, Math.max(34, scHeight))}px`;
}

export function createSvgContextRing(pct, tone = 'ok') {
  const offset = RING_CIRC * (1 - Math.max(0, Math.min(100, Number(pct) || 0)) / 100);
  const base = { cx: 10, cy: 10, r: RING_RADIUS, fill: 'none', stroke: 'currentColor', 'stroke-width': 2.5 };
  const svg = svgEl('svg', { class: 'rc-ctx-ring', 'data-tone': tone, width: 16, height: 16, viewBox: '0 0 20 20', 'aria-hidden': 'true' });
  svg.appendChild(svgEl('circle', { ...base, 'stroke-opacity': 0.2 }));
  svg.appendChild(svgEl('circle', { ...base, 'stroke-linecap': 'round', 'stroke-dasharray': RING_CIRC.toFixed(2), 'stroke-dashoffset': offset.toFixed(2), transform: 'rotate(-90 10 10)' }));
  return svg;
}

export function renderMediaPreviewStrip(container, mediaList = [], { disabled = false, onRemove = null, onPreview = null } = {}) {
  if (!container) return;
  clearNode(container);
  const items = Array.isArray(mediaList) ? mediaList : [];
  setHidden(container, items.length === 0);
  for (const item of items) {
    if (!item) continue;
    const isFile = item.kind === 'file';
    if (!isFile && !SAFE_DATA_IMAGE_RE.test(String(item.previewUrl || ''))) continue;
    const rawBytes = Number(item.sizeBytes || (item.dataBase64?.length || 0) * 0.75);
    const sizeText = item.uploading ? '上传中…' : rawBytes >= 1024 * 1024 ? formatBytes(rawBytes) : `${Math.max(1, Math.round(rawBytes / 1024))} KB`;
    const itemName = String(item.name || (isFile ? '文件' : '图片'));
    const leadEl = isFile ? span('rc-media-file-icon', '📎', { 'aria-hidden': 'true' }) : el('img', { className: 'rc-media-thumb', src: item.previewUrl, alt: String(item.name || 'image') });
    const metaEl = div('rc-media-meta', span('rc-media-name', itemName), span('rc-media-size', sizeText));
    const canPreview = typeof onPreview === 'function' && !item.uploading && (!isFile || Boolean(item.hostPath));
    const kindLbl = isFile ? '文件' : '图片';
    container.appendChild(div(
      `rc-media-chip${isFile ? ' is-file' : ''}${item.uploading ? ' is-uploading' : ''}${canPreview ? ' is-previewable' : ''}`,
      ...(canPreview ? [btn('rc-media-preview-btn', null, stopEv(() => onPreview(item)), { title: `点击预览${kindLbl} ${itemName}`, 'aria-label': `预览${kindLbl} ${itemName}` }, leadEl, metaEl)] : [leadEl, metaEl]),
      btn('rc-media-rm', '×', stopEv(() => onRemove?.(item.id)), { disabled: disabled || Boolean(item.uploading), 'aria-label': `移除 ${item.name || '附件'}` })
    ));
  }
}

const MODEL_ACCENT_RULES = [
  [/\bneon\b/i, '#e14d67'], [/\bargon\b/i, '#7c5ce6'], [/\bhydrogen\b/i, '#38a3c7'],
  [/\bcarbon\b/i, '#c78c3c'], [/\bflash\b/i, '#eab308'], [/\bopus\b/i, '#e07b53'],
  [/\bsonnet\b/i, '#d47c5d'], [/\bhaiku\b/i, '#5ea8a0'], [/\bgpt\b|\bcodex\b|\bo[134]\b/i, '#8b5cf6'],
];
const TIER_SUFFIX_RE = /\s*\((?:off|low|medium|high|extra\s*high|extra|xhigh|max|minimal)(?:\s+thinking)?\)\s*$/i;
const TIER_ALIASES = { xhigh: 'xhigh', extra: 'xhigh', 'extra high': 'xhigh', extra_high: 'xhigh', high: 'high', medium: 'medium', med: 'medium', low: 'low', max: 'max', minimal: 'minimal', min: 'minimal', off: 'off' };

export const stripModelTierSuffix = (name) => String(name || '').replace(TIER_SUFFIX_RE, '').trim();

export function extractOrchestratorPlanner(baseName = '', plannerLabel = '') {
  const raw = String(baseName || '').trim();
  const m = /^orchestrator\s*[·→\-–:]\s*(.+)$/i.exec(raw) || /^orchestrator\s*\(([^)]+)\)$/i.exec(raw);
  if (m?.[1].trim()) return stripModelTierSuffix(m[1]);
  const pLbl = stripModelTierSuffix(plannerLabel);
  return pLbl && !/^orchestrator$/i.test(pLbl) ? pLbl : '';
}

export function resolveModelAccent(name) {
  const raw = String(name || '').trim();
  const target = /^orchestrator/i.test(raw) ? extractOrchestratorPlanner(raw, '') || raw : raw;
  return MODEL_ACCENT_RULES.find(([re]) => re.test(target))?.[1] || '#7c5ce6';
}

export function shortenModelName(name) {
  const raw = String(name || '').trim();
  if (!raw) return '模型';
  if (/^orchestrator$/i.test(raw)) return '路由';
  const stripped = raw.replace(/^(?:Google\s+)?Gemini\s+\d+(?:\.\d+)?\s+/i, '').replace(/^Claude\s+(?:\d+(?:\.\d+)?\s+)?/i, '').replace(/^OpenAI\s+/i, '').trim();
  return stripped.length >= 2 && stripped.length < raw.length ? stripped : raw;
}

export const shortenEffortBadge = (effortText) =>
  String(effortText || '').trim().replace(/\bExtra\s+High\b/i, 'XHigh').replace(/\bExtra\b/i, 'XHigh').replace(/\bMedium\b/i, 'Med').replace(/\bMinimal\b/i, 'Min').trim();

export const normalizeTierKey = (raw) => { const s = String(raw || '').trim().toLowerCase(); return !s ? '' : TIER_ALIASES[s] || s; };

function lookupDefaultTierKey(map, familyName) {
  if (!map || typeof map !== 'object' || !familyName) return '';
  if (map[familyName]) return normalizeTierKey(map[familyName]);
  const want = stripModelTierSuffix(familyName).toLowerCase();
  for (const [k, v] of Object.entries(map)) if (v && stripModelTierSuffix(k).toLowerCase() === want) return normalizeTierKey(v);
  return '';
}

function isFamilyHiddenByPrefs(fam, studioPrefs) {
  if (studioPrefs?.customizeModelList !== true || !studioPrefs.hiddenModels?.length) return false;
  const famExact = String(fam?.baseName || '').trim().toLowerCase(), famBase = stripModelTierSuffix(fam?.baseName || '').toLowerCase();
  return studioPrefs.hiddenModels.some((raw) => {
    const hExact = String(raw || '').trim().toLowerCase(), hBase = stripModelTierSuffix(raw).toLowerCase();
    return Boolean(hExact && (hExact === famExact || (hBase && hBase === famBase)));
  });
}

const orchPrismSvg = () => createSvgIcon('orchPrism', { size: 13, className: 'rc-model-orch-icon' });
const chevronDownSvg = () => createSvgIcon('chevronDown', { size: 12, className: 'rc-model-caret-svg' });
const formatCodexPoolLabel = (quota) => {
  const p = typeof quota?.codexPlanType === 'string' ? quota.codexPlanType.trim() : '';
  return p ? `GPT (${p.charAt(0).toUpperCase()}${p.slice(1).toLowerCase()})` : 'GPT (Codex)';
};

function findCurrentFamilyInCatalog(catalog, selected) {
  const fams = Array.isArray(catalog?.families) ? catalog.families : [];
  if (!fams.length) return null;
  if (selected) {
    return fams.find((f) => f.variants.some((v) => v.value === selected.value && (!selected.isOrchestrator || !selected.plannerValue || v.plannerValue === selected.plannerValue)))
      || fams.find((f) => f.baseName === selected.baseName) || fams[0];
  }
  return fams[0];
}

function renderModelPopoverPanel(container, { open = false, catalog = null, selected = null, studioPrefs = null, showHiddenModels = false, canWrite = false, modelBusy = false, onSelectModelOption = null, onToggleShowHiddenModels = null, onClose = null } = {}) {
  if (!container) return;
  clearNode(container);
  const families = Array.isArray(catalog?.families) ? catalog.families : [];
  setHidden(container, !open || !families.length);
  if (!open || !families.length) return;

  const prefs = studioPrefs || catalog?.studioPrefs || {}, showDots = prefs.showModelDots !== false, defaultTiers = prefs.defaultTierByFamily || {};
  const activeFam = findCurrentFamilyInCatalog(catalog, selected);
  const activePlanner = activeFam?.isOrchestrator ? extractOrchestratorPlanner(activeFam.baseName, selected?.plannerLabel || '') : '';
  container.style?.setProperty?.('--rc-model-accent', resolveModelAccent(activePlanner || activeFam?.baseName || selected?.baseName || ''));

  const pickVar = (v) => stopEv(() => v && onSelectModelOption?.({ model: v.value, plannerModel: v.plannerValue ?? null, customLabel: v.customLabel || '' }));
  const effortVariants = Array.isArray(activeFam?.variants) ? activeFam.variants.filter((v) => v.effort) : [];
  const effortSec = prefs.showEffortBar !== false && effortVariants.length > 1
    ? div('rc-model-pop-section', div('rc-model-sec-title', '思考深度 (Effort)'),
        div('rc-effort-seg', ...effortVariants.map((v) => {
          const active = Boolean(selected && v.value === selected.value && (!activeFam.isOrchestrator || !selected.plannerValue || v.plannerValue === selected.plannerValue));
          return btn('rc-effort-btn', v.displayEffort || v.effort, pickVar(v), { 'aria-pressed': String(active), disabled: !canWrite || modelBusy });
        })))
    : null;

  let hiddenCount = 0;
  const visibleFams = families.filter((fam) => {
    const isAct = Boolean(activeFam && fam.baseName === activeFam.baseName), hid = isFamilyHiddenByPrefs(fam, prefs);
    if (hid) hiddenCount += 1;
    return !hid || showHiddenModels || isAct;
  });

  const listWrap = div('rc-model-fam-list');
  const desiredEff = normalizeTierKey(selected?.effort || selected?.displayEffort || '');
  for (const [gid, glabel] of [['primary', '主力模型'], ['orch', '编排器 (Orchestrator)'], ['other', '其他模型']]) {
    const groupFams = visibleFams.filter((f) => f.group === gid);
    if (!groupFams.length) continue;
    listWrap.appendChild(div('rc-model-sec-title', glabel));
    for (const fam of groupFams) {
      const isAct = Boolean(activeFam && fam.baseName === activeFam.baseName), isOrch = Boolean(fam.isOrchestrator || gid === 'orch');
      const famPlanner = isOrch ? extractOrchestratorPlanner(fam.baseName, '') : '', lookupName = famPlanner || fam.baseName;
      const prefTier = lookupDefaultTierKey(defaultTiers, lookupName);
      const findEff = (k) => k && fam.variants.find((v) => normalizeTierKey(v.effort || v.displayEffort) === k);
      const targetVar = findEff(prefTier) || findEff(desiredEff) || findEff('high') || findEff('medium') || fam.variants[0];
      const badgeText = shortenEffortBadge(isAct && selected?.displayEffort ? selected.displayEffort : targetVar?.displayEffort || '');
      const rowBtn = btn('rc-model-fam-btn', null, pickVar(targetVar),
        { 'data-selected': String(isAct), 'data-is-orch': isOrch ? '1' : '0', disabled: !canWrite || modelBusy },
        span('rc-model-fam-main', null, null, isOrch ? orchPrismSvg() : showDots ? span('rc-model-dot', null, { 'aria-hidden': 'true' }) : null, span('rc-model-fam-name', isOrch && famPlanner ? famPlanner : fam.baseName)),
        badgeText ? span('rc-model-row-effort', badgeText, { 'data-active': String(isAct) }) : null);
      rowBtn.style?.setProperty?.('--rc-row-accent', resolveModelAccent(lookupName));
      listWrap.appendChild(rowBtn);
    }
  }
  if (hiddenCount > 0 && typeof onToggleShowHiddenModels === 'function') {
    listWrap.appendChild(btn('rc-model-hidden-toggle', showHiddenModels ? '收起已隐藏模型' : `显示已隐藏模型 (${hiddenCount})`, stopEv(onToggleShowHiddenModels)));
  }
  appendNodes(container, div('rc-model-pop-head', el('strong', { text: canWrite ? '切换模型与思考深度' : '模型与思考深度（只读预览）' }), btnSm('is-ghost', '关闭', stopEv(onClose))), effortSec, listWrap);
}

function formatQuotaShort(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const parsePct = (v) => (v != null && Number.isFinite(Number(v)) ? Math.max(0, Math.min(100, Math.round(Number(v)))) : null);
  const h5Pct = parsePct(pool.fiveHourRemainingPct), wkPct = parsePct(pool.weeklyRemainingPct);
  if (h5Pct === null && wkPct === null) return null;
  const minPct = Math.min(h5Pct ?? 100, wkPct ?? 100);
  return { h5Pct, wkPct, tone: minPct <= 10 ? 'crit' : minPct <= 25 ? 'warn' : 'ok' };
}

function renderContextPopoverPanel(container, { open = false, metrics = null, quota = null, canWrite = false, online = false, compactBusy = false, compactSupported = true, onCompact = null, onClose = null } = {}) {
  if (!container) return;
  clearNode(container); setHidden(container, !open);
  if (!open) return;
  const hasMetrics = Boolean(metrics && metrics.ctxLimit > 0), ctxPct = hasMetrics ? Math.max(0, Math.min(100, Math.round(Number(metrics.ctxPct || 0)))) : 0;
  const tone = !hasMetrics ? 'neutral' : ctxPct >= 90 ? 'crit' : ctxPct >= 75 ? 'warn' : 'ok';
  const fillEl = span('rc-ctx-meter-fill', null, { 'data-tone': tone });
  fillEl.style?.setProperty?.('width', `${hasMetrics ? ctxPct : 0}%`);
  const kv = (k, v) => kvRow(k, span('rc-ctx-pop-v', v), 'rc-ctx-pop-kv', 'rc-ctx-pop-k'), kvRows = [];
  if (hasMetrics) {
    kvRows.push(kv('本轮缓存命中', `${Number(metrics.lastCacheRate || 0).toFixed(1)}%`), kv('会话平均缓存', `${Number(metrics.sessionCacheRate || 0).toFixed(1)}%`));
    if (Number(metrics.turns || 0) > 0 || Number(metrics.calls || 0) > 0) kvRows.push(kv('累计调用', `${metrics.turns || 0} 轮 · ${metrics.calls || 0} 次`));
    if (Number(metrics.ttft || 0) > 0) kvRows.push(kv(metrics.useStream ? '首字延迟 (TTFT)' : '响应等待 (Hold)', `${Number(metrics.ttft).toFixed(1)}s`));
  }
  for (const [label, pool] of [['Gemini 剩余限额', formatQuotaShort(quota?.gemini)], ['Claude 剩余限额', formatQuotaShort(quota?.claude)], [`${formatCodexPoolLabel(quota)} 剩余限额`, formatQuotaShort(quota?.codex)]]) {
    if (pool) kvRows.push(kv(label, [pool.h5Pct !== null ? `5h ${pool.h5Pct}%` : '', pool.wkPct !== null ? `周 ${pool.wkPct}%` : ''].filter(Boolean).join(' · ')));
  }
  const actionsSec = canWrite ? div('rc-ctx-pop-actions',
    div('rc-ctx-pop-hint', !online ? '宿主离线，无法压缩上下文' : compactSupported === false ? '宿主不支持远程 /compact' : '整理历史释放窗口空间'),
    btnSm('rc-ctx-compact-btn', compactBusy ? '压缩中…' : '压缩上下文 (/compact)', stopEv(onCompact), { disabled: !online || compactBusy || compactSupported === false })) : null;
  appendNodes(container,
    div('rc-model-pop-head', el('strong', { text: '上下文窗口' }), btnSm('is-ghost', '关闭', stopEv(onClose))),
    div('rc-ctx-pop-summary', div('rc-ctx-pop-top', span('rc-ctx-pop-pct', hasMetrics ? `${ctxPct}%` : '--%', { 'data-tone': tone }), span('rc-ctx-pop-ratio', hasMetrics ? String(metrics.ctxRatioStr || '') : '暂无上下文计量数据')), div('rc-meter-track', fillEl)),
    kvRows.length ? div('rc-ctx-pop-meta', ...kvRows) : null, actionsSec);
}

export function renderComposerFooterBar(
  refs,
  { catalog = null, studioPrefs = null, modelPopoverOpen = false, contextPopoverOpen = false, showHiddenModels = false,
    modelBusy = false, metrics = null, quota = null, footerVis = null, canWrite = false, online = false, hasSelection = false,
    sendBusy = false, compactBusy = false, compactSupported = true, mediaCount = 0, maxMediaCount = DEFAULT_MAX_ATTACHMENTS,
    extraPills = null, extraAttachItems = null, attachPlanActive = false,
    onToggleModelPopover = null, onToggleContextPopover = null, onToggleShowHiddenModels = null, onSelectModelOption = null,
    onCloseModelPopover = null, onCloseContextPopover = null, onCompact = null, onPickCamera = null, onPickImages = null, onPickFiles = null } = {}
) {
  const footer = refs?.composerFooter;
  if (!footer) return;
  clearNode(footer);
  const selected = catalog?.selected || null, effectivePrefs = studioPrefs || catalog?.studioPrefs || {};
  if (refs.modelPopover) renderModelPopoverPanel(refs.modelPopover, { open: modelPopoverOpen && online, catalog, selected, studioPrefs: effectivePrefs, showHiddenModels, canWrite, modelBusy, onSelectModelOption, onToggleShowHiddenModels, onClose: onCloseModelPopover });
  if (refs.contextPopover) renderContextPopoverPanel(refs.contextPopover, { open: contextPopoverOpen && hasSelection, metrics, quota, canWrite, online, compactBusy, compactSupported, onCompact, onClose: onCloseContextPopover });

  const leftCluster = div('rc-footer-left'), rightCluster = div('rc-footer-right'), attachPopover = refs?.attachPopover || null;
  const extraOpts = Array.isArray(extraAttachItems) ? extraAttachItems.filter(Boolean) : [], hasExtraOpts = extraOpts.length > 0;
  const mediaLimit = normalizeMaxAttachments(maxMediaCount), mediaFull = mediaCount >= mediaLimit;
  const attachDisabled = !online || sendBusy || (!hasExtraOpts && mediaFull);
  if (attachPopover && (!canWrite || !hasSelection || attachDisabled || modelPopoverOpen || contextPopoverOpen)) closeAttachPopover(refs);

  if (canWrite && hasSelection) {
    const openAttachPopover = () => {
      if (!attachPopover || attachDisabled) return;
      if (attachPopover.dataset.open === 'true') return closeAttachPopover(refs);
      onCloseModelPopover?.(); onCloseContextPopover?.(); clearNode(attachPopover);
      for (const [key, icon, label, fn] of [['camera', 'camera', '相机', () => (onPickCamera || onPickImages)?.()], ['image', 'image', '图片', () => onPickImages?.()], ['file', 'paperclip', '文件', () => (onPickFiles || onPickImages)?.()]]) {
        attachPopover.appendChild(btn('rc-attach-menu-item', null, stopEv(() => { if (!mediaFull) { closeAttachPopover(refs); fn(); } }),
          { 'data-attach-kind': key, disabled: mediaFull }, createSvgIcon(icon, { size: 15, className: 'rc-svg-icon rc-attach-menu-icon' }), span('', label)));
      }
      if (hasExtraOpts) {
        attachPopover.appendChild(div('rc-attach-menu-sep'));
        for (const it of extraOpts) {
          const ico = !it.icon ? null : typeof it.icon === 'string' && /^(?:layers|doc|git|terminal|refresh|pin)$/.test(it.icon) ? createSvgIcon(it.icon, { size: 14, className: 'rc-svg-icon rc-attach-menu-icon' }) : span('rc-attach-menu-icon', String(it.icon));
          attachPopover.appendChild(btn('rc-attach-menu-item is-codex-opt', null, stopEv(() => { if (!it.disabled) { closeAttachPopover(refs); it.onClick?.(); } }),
            { 'data-codex-opt': String(it.key || ''), 'data-active': String(Boolean(it.active)), 'aria-pressed': String(Boolean(it.active)), disabled: Boolean(it.disabled) },
            span('rc-attach-opt-main', null, null, ico, span('', String(it.label || ''))),
            it.valueText ? span('rc-attach-opt-badge', String(it.valueText), { 'data-active': String(Boolean(it.active)) }) : null));
        }
      }
      attachPopover.dataset.open = 'true'; setHidden(attachPopover, false);
      if (typeof document !== 'undefined') {
        const onDocClick = (ev) => { if (!ev?.target || (!attachPopover.contains(ev.target) && !ev.target.closest?.('.rc-attach-btn'))) { closeAttachPopover(refs); document.removeEventListener('click', onDocClick, true); } };
        const triggerBtn = refs.composerFooter?.querySelector?.('.rc-attach-btn');
        triggerBtn?.setAttribute('aria-expanded', 'true');
        attachPopoverState.set(attachPopover, { triggerBtn, cleanup: () => document.removeEventListener('click', onDocClick, true) });
        document.addEventListener('click', onDocClick, true);
      }
    };
    leftCluster.appendChild(btn('rc-footer-pill rc-attach-btn', null, stopEv(() => (attachPopover ? openAttachPopover() : onPickImages?.())),
      {
        'data-has-media': String(mediaCount > 0), 'aria-haspopup': 'menu', 'aria-expanded': String(attachPopover?.dataset?.open === 'true'),
        'data-plan': String(Boolean(attachPlanActive)), disabled: attachDisabled,
        'aria-label': hasExtraOpts ? '添加附件与会话选项' : '添加附件（相机、图片、文件）',
        title: hasExtraOpts ? (attachPlanActive ? '附件与选项（计划模式已开启）' : '附件与会话选项') : `添加附件：相机、图片、文件（最多 ${mediaLimit} 个）`,
      }, span('rc-attach-plus', '+'), mediaCount > 0 ? span('rc-attach-count', ` ${mediaCount}/${mediaLimit}`) : null));
  }

  const hasModels = Boolean(catalog?.families?.length), rawBaseName = selected?.baseName || (hasModels ? '选择模型' : '默认模型');
  const isOrch = Boolean(!modelBusy && (selected?.isOrchestrator || /^orchestrator/i.test(rawBaseName)));
  const plannerBase = isOrch ? extractOrchestratorPlanner(rawBaseName, selected?.plannerLabel || '') : '', accentSource = plannerBase || rawBaseName;
  const effortLabelRaw = !modelBusy && selected?.displayEffort ? selected.displayEffort : '', effortShort = shortenEffortBadge(effortLabelRaw);
  const defTier = lookupDefaultTierKey(effectivePrefs.defaultTierByFamily, accentSource), curTier = normalizeTierKey(selected?.effort || effortLabelRaw);
  const hideDefEff = Boolean(effectivePrefs.hideDefaultEffort && defTier && curTier && defTier === curTier);
  const pShort = isOrch && plannerBase ? shortenModelName(plannerBase) : '';
  const effortFull = modelBusy ? '' : pShort ? (effortShort && !hideDefEff ? `${pShort} · ${effortShort}` : pShort) : (effortLabelRaw && !hideDefEff ? effortLabelRaw : '');
  const effortShortText = modelBusy ? '' : pShort ? effortFull : (effortLabelRaw && !hideDefEff ? effortShort : '');

  const capsuleBtn = btn('rc-footer-pill rc-model-capsule', null, stopEv(onToggleModelPopover),
    { 'data-is-orch': isOrch ? '1' : '0', 'data-has-effort': effortShortText ? '1' : '0', 'aria-expanded': String(Boolean(modelPopoverOpen)), disabled: !online || !hasModels || modelBusy,
      title: `${rawBaseName}${effortLabelRaw ? ` · ${effortLabelRaw}` : ''}（${canWrite ? '点击切换模型与思考深度' : '只读模式'}）` },
    isOrch ? orchPrismSvg() : effectivePrefs.showModelDots !== false ? span('rc-model-dot', null, { 'aria-hidden': 'true' }) : null,
    span('rc-model-capsule-name', null, null, span('rc-model-name-full', modelBusy ? '切换中…' : isOrch && plannerBase ? 'Orchestrator' : rawBaseName), span('rc-model-name-short', modelBusy ? '切换中…' : isOrch ? '路由' : shortenModelName(rawBaseName), { 'aria-hidden': 'true' })),
    effortShortText ? span('rc-model-effort-tag', null, null, span('rc-effort-full', effortFull), span('rc-effort-short', effortShortText, { 'aria-hidden': 'true' })) : null,
    chevronDownSvg());
  capsuleBtn.style?.setProperty?.('--rc-model-accent', resolveModelAccent(accentSource));
  leftCluster.appendChild(capsuleBtn);
  if (Array.isArray(extraPills)) for (const p of extraPills) if (p) leftCluster.appendChild(p);

  if (hasSelection && footerVis?.context !== false) {
    const hasMetrics = Boolean(metrics && metrics.ctxLimit > 0), ctxPct = hasMetrics ? Math.round(Number(metrics.ctxPct || 0)) : 0;
    const tone = !hasMetrics ? 'neutral' : ctxPct >= 90 ? 'crit' : ctxPct >= 75 ? 'warn' : 'ok';
    leftCluster.appendChild(btn('rc-footer-pill rc-ctx-pill', null, stopEv(onToggleContextPopover),
      { 'data-tone': tone, 'aria-expanded': String(Boolean(contextPopoverOpen)), title: hasMetrics ? `上下文 ${metrics.ctxRatioStr || ''} (${ctxPct}%) · 本轮缓存 ${Number(metrics.lastCacheRate || 0).toFixed(1)}%（点击查看详情与 /compact）` : '查看上下文窗口与 /compact' },
      createSvgContextRing(ctxPct, tone), span('', compactBusy ? '压缩中…' : hasMetrics ? `${ctxPct}%` : '--%'), chevronDownSvg()));
  }

  if (hasSelection && footerVis?.speed !== false && metrics && (Number(metrics.displayTps) > 0 || Number(metrics.ttft) > 0)) {
    const tpsVal = Number(metrics.displayTps || 0), hasTps = tpsVal > 0, tpsText = hasTps ? `${Math.round(tpsVal)} tok/s` : '';
    const durText = Number(metrics.ttft) > 0 ? `${metrics.useStream ? 'TTFT' : 'Hold'} ${Number(metrics.ttft).toFixed(1)}s` : '';
    if (tpsText || durText) {
      leftCluster.appendChild(btn('rc-footer-pill rc-metrics-pill', null, stopEv(onToggleContextPopover),
        { 'data-has-tps': String(hasTps), 'data-tone': !hasTps ? 'neutral' : tpsVal >= 40 ? 'fast' : tpsVal >= 15 ? 'mid' : 'slow',
          title: `输出速度 ${tpsText || '--'}${durText ? ` · ${durText}` : ''} · 累计 ${metrics.turns || 0} 轮 / ${metrics.calls || 0} 次调用 · 会话缓存 ${Number(metrics.sessionCacheRate || 0).toFixed(1)}%` },
        hasTps ? span('rc-metrics-dot', null, { 'aria-hidden': 'true' }) : null, tpsText ? span('rc-metrics-tps', tpsText) : null, durText ? span('rc-metrics-ttft', tpsText ? ` · ${durText}` : durText) : null));
    }
  }

  const pools = [
    ['GPT', formatCodexPoolLabel(quota), formatQuotaShort(quota?.codex)],
    ['C', 'Claude', formatQuotaShort(quota?.claude)],
    ['G', 'Gemini', formatQuotaShort(quota?.gemini)],
  ];
  const order = /\bgpt\b|\bcodex\b|\bo[134]\b/i.test(accentSource) ? [0, 2, 1] : /claude|opus|sonnet|haiku/i.test(accentSource) ? [1, 2, 0] : [2, 1, 0];
  const picked = order.map((i) => pools[i]).find(([, , q]) => q);
  if (footerVis?.quota !== false && picked) {
    const [tag, name, q] = picked;
    const detail = [q.h5Pct !== null ? `5h ${q.h5Pct}%` : '', q.wkPct !== null ? `周 ${q.wkPct}%` : ''].filter(Boolean).join(' · ');
    leftCluster.appendChild(btn('rc-footer-pill rc-quota-pill', null, stopEv(onToggleContextPopover),
      { 'data-tone': q.tone, title: `${name} 剩余限额：${detail}（点击查看详情）` },
      span('rc-quota-primary', q.h5Pct !== null ? `${tag} 5h ${q.h5Pct}%` : `${tag} 周 ${q.wkPct}%`),
      q.h5Pct !== null && q.wkPct !== null ? span('rc-quota-weekly', ` · 周 ${q.wkPct}%`) : null));
  }
  appendNodes(footer, leftCluster, rightCluster);
}

function buildStepPlanSummary(items) {
  if (!items?.length) return null;
  const count = (st) => items.filter((x) => x.status === st).length;
  const done = count('done'), inProgress = count('in_progress'), failed = count('failed'), skipped = count('skipped');
  const activeItem = items.find((x) => x.status === 'in_progress') || items.find((x) => x.status === 'pending') || null;
  return { items, done, inProgress, failed, skipped, total: items.length, activeTitle: activeItem?.title || '', allDone: done + skipped === items.length && failed === 0, signature: items.map((x) => `${x.status}:${x.title}`).join('|') };
}

export function extractLatestStepPlan(steps, fallbackPlan = null) {
  const list = Array.isArray(steps) ? steps : [], planArgsById = new Map();
  for (const step of list) {
    const t = String(step?.type || '');
    if (t === 'PLANNER_RESPONSE' || t === '15') {
      for (const tc of Array.isArray(step.toolCalls) ? step.toolCalls : []) if (tc?.id && hasNonEmptyArgs(tc.args)) planArgsById.set(String(tc.id), tc.args);
    }
  }
  let latest = null, latestPlanPos = -1, lastUserPos = -1, maxUserIdx = -1;
  list.forEach((step, si) => {
    if (!step) return;
    const t = String(step.type || '');
    if (t === 'USER_INPUT' || t === '14') { lastUserPos = si; if (Number.isInteger(step.idx) && step.idx > maxUserIdx) maxUserIdx = step.idx; }
    for (const tc of Array.isArray(step.toolCalls) ? step.toolCalls : []) {
      if (!/^(?:.*:)?update_?steps$/i.test(String(tc?.name || tc?.toolName || '').trim())) continue;
      const parsed = parseJsonObj(hasNonEmptyArgs(tc?.args) ? tc.args : (tc?.id && planArgsById.get(String(tc.id))) || '');
      const summary = buildStepPlanSummary(parseChecklistItems(parsed?.steps ?? parsed?.Steps, true));
      if (summary) { latestPlanPos = si; latest = summary; }
    }
  });
  if (latest) return latest.allDone && lastUserPos > latestPlanPos ? null : latest;
  if (fallbackPlan?.items?.length) {
    const summary = buildStepPlanSummary(parseChecklistItems(fallbackPlan.items, false));
    if (!summary) return null;
    const planIdx = Number.isInteger(fallbackPlan.stepIdx) ? fallbackPlan.stepIdx : -1;
    return summary.allDone && (Boolean(fallbackPlan.hasLaterUserTurn) || (planIdx >= 0 && maxUserIdx > planIdx)) ? null : summary;
  }
  return null;
}

export function renderStepPlanBar(container, { plan = null, expanded = false, onToggle = null, onDismiss = null } = {}) {
  if (!container) return;
  if (!plan?.items?.length) {
    if (!container.classList.contains('rc-hidden')) { clearNode(container); setHidden(container, true); container.removeAttribute('data-sig'); }
    return;
  }
  const nextSig = `${expanded ? 1 : 0}|${plan.allDone && onDismiss ? 1 : 0}|${plan.signature}`;
  if (!container.classList.contains('rc-hidden') && container.getAttribute('data-sig') === nextSig) return;
  container.setAttribute('data-sig', nextSig); setHidden(container, false); clearNode(container);

  const pct = Math.max(0, Math.min(100, Math.round(((plan.done + plan.skipped) / Math.max(1, plan.total)) * 100)));
  const tone = plan.failed > 0 ? 'danger' : plan.allDone ? 'ok' : plan.inProgress > 0 ? 'info' : 'neutral';
  const headline = plan.inProgress > 0 && plan.activeTitle ? plan.activeTitle : plan.allDone ? '执行步骤已全部完成' : plan.activeTitle ? `待执行：${plan.activeTitle}` : '步骤计划';
  const progressFill = span('rc-step-plan-progress-fill', null, { 'data-tone': tone });
  progressFill.style.width = `${pct}%`;

  container.appendChild(el('div', {
    role: 'button', tabindex: '0', className: 'rc-step-plan-head', 'aria-expanded': String(Boolean(expanded)),
    onClick: () => onToggle?.(!expanded),
    onKeydown: (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onToggle?.(!expanded); } },
  },
    span('rc-step-plan-left', null, null,
      plan.inProgress > 0 ? span('rc-pulse rc-step-plan-pulse') : span('rc-step-plan-glyph', plan.allDone ? '✓' : plan.failed > 0 ? '!' : '☰', { 'data-tone': tone }),
      span('rc-step-plan-tag', '步骤计划'), span('rc-step-plan-headline', headline)),
    span('rc-step-plan-right', null, null,
      pill(`${plan.done}/${plan.total}`, tone, 'rc-step-plan-count'), span('rc-step-plan-chevron', expanded ? '▾' : '▸'),
      plan.allDone && onDismiss ? btn('rc-step-plan-dismiss', '×', stopEv(() => onDismiss(plan)), { title: '关闭已完成计划', 'aria-label': '关闭已完成计划' }) : null),
    span('rc-step-plan-progress', null, { 'aria-hidden': 'true' }, progressFill)));

  if (expanded) {
    container.appendChild(div('rc-step-plan-body', ...plan.items.map((item) =>
      el('div', { className: 'rc-step-plan-item', 'data-status': item.status }, span('rc-step-plan-icon', checklistIcon(item.status)), span('rc-step-plan-text', item.title)))));
  }
}

const attachPopoverState = new WeakMap();

export function closeAttachPopover(refsOrPopover, { restoreFocus = false } = {}) {
  const pop = refsOrPopover && typeof refsOrPopover === 'object' && 'attachPopover' in refsOrPopover ? refsOrPopover.attachPopover : refsOrPopover;
  if (!pop) return false;
  const wasOpen = pop.dataset?.open === 'true' || !pop.classList.contains('rc-hidden'), prev = attachPopoverState.get(pop);
  prev?.cleanup?.();
  const triggerBtn = refsOrPopover?.composerFooter?.querySelector?.('.rc-attach-btn') || prev?.triggerBtn || (typeof document !== 'undefined' ? document.querySelector?.('.rc-attach-btn') : null);
  setHidden(pop, true);
  if (pop.dataset) pop.dataset.open = 'false'; else pop.setAttribute('data-open', 'false');
  clearNode(pop);
  if (triggerBtn) {
    triggerBtn.setAttribute('aria-expanded', 'false');
    if (restoreFocus && wasOpen) try { triggerBtn.focus?.(); } catch {}
  }
  attachPopoverState.delete(pop);
  return wasOpen;
}
