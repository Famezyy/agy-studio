/**
 * Shared Semantic Pure-DOM Builders for AGY Studio Settings Views.
 */
import { hasDocument, isArray, isCallable, isString, lowerText, trimText } from '../../core/env.mjs';
import {
  dropAttr, findAll, findOne, hasAttr, readAttr, writeAttr, classDiv, classSpan, ATTR_ARIA_HIDDEN, ATTR_ARIA_LABEL,
  ATTR_MENU_OPEN, ATTR_MS_HOST, ATTR_OPEN, UI_AGY_AUTONOMY_PILL, UI_AGY_MS_LINK_BTN, UI_AGY_MS_ROW_DESC,
  UI_AGY_MS_ROW_TEXT, UI_AGY_MS_ROW_TITLE, UI_AGY_WT_MENU,
} from '../../core/dom.mjs';
import { fragmentWithDoc, h } from '../../../studio/shared/dom-kit.mjs';
import { createChevRightIcon, createOrchMiniIcon } from './constants.mjs';

const ATTR_ARIA_DESCRIBEDBY = 'aria-describedby';

export const SHARED_3D_TAIL = [['nebula', '星云充能', 'Nebula'], ['beam', '流光边界', 'Border beam'], ['orb', '液态流珠', 'Liquid orb']];
export const REVIEW_MODELS = [['opus', 'Opus High'], ['codex', 'Codex'], ['split', '智能分流', 'Split (Opus + Codex)']];
export const pickReviewModel = (p) => (p?.opusGateModel === 'codex' ? 'codex' : p?.opusGateModel === 'split' ? 'split' : 'opus');

const A11Y_ATTRS = ['data-ms-ai-input', 'data-ms-codex-input', 'data-ms-remote-input', ATTR_MS_HOST];
const CTRL_SEL = 'input:not([type="hidden"]), select, textarea';
const divEl = (doc, className, ...children) => classDiv(h, className, doc, ...children);
const spanEl = (doc, className, ...children) => classSpan(h, className, doc, ...children);
const btnEl = (doc, attrs, ...children) => h('button', { ...attrs, doc, type: 'button' }, ...children);

function safeIdToken(raw) { return lowerText(raw).replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32); }

function stableA11yId(ctrl, prefix, title) {
  if (ctrl?.id) return ctrl.id;
  const key = A11Y_ATTRS.map((attr) => readAttr(ctrl, attr)).find(Boolean)
    || (hasAttr(ctrl, 'data-ms-codex-repo-input') ? 'codex-repo' : '') || readAttr(ctrl, 'name') || '';
  const seed = key || trimText(title);
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  return `agy-ms-${prefix}-${safeIdToken(seed) || 'f'}-${(hash >>> 0).toString(36)}`;
}

function rowA11yIds(prefix, kind, key, desc) {
  const base = `agy-ms-${prefix}-${safeIdToken(kind) || prefix}-${safeIdToken(key) || 'k'}`;
  return { titleId: `${base}-lbl`, descId: desc ? `${base}-desc` : '' };
}

export function buildBreadcrumbTrail(stack, resolveMeta, L) {
  if (!isArray(stack) || stack.length <= 1) return '';
  return stack.slice(0, -1).map((e) => e?.meta?.title || resolveMeta(e?.view || 'l1', L)?.title || '').filter(Boolean).join(' / ');
}

export function resolveSettingsScrollEl(hostEl, root, mode) {
  if (mode === 'drawer') return findOne(root, '.agy-ms-body') || null;
  if (!hostEl) return null;
  const parent = hostEl.parentElement;
  if (parent && parent.scrollTop > 0 && hostEl.scrollTop === 0) return parent;
  if (hostEl.scrollHeight > hostEl.clientHeight || hostEl.scrollTop > 0) return hostEl;
  return parent && parent.scrollHeight > parent.clientHeight ? parent : hostEl;
}

export function applyToastAria(toastEl) {
  if (!toastEl) return;
  writeAttr(toastEl, 'role', 'status');
  writeAttr(toastEl, 'aria-live', 'polite');
  writeAttr(toastEl, 'aria-atomic', 'true');
}

export function setDrawerAccessibility(el, hidden, ariaLabel) {
  if (!el) return;
  if (ariaLabel) writeAttr(el, ATTR_ARIA_LABEL, ariaLabel);
  if (hidden) { writeAttr(el, ATTR_ARIA_HIDDEN, 'true'); writeAttr(el, 'inert', ''); } else { dropAttr(el, ATTR_ARIA_HIDDEN); dropAttr(el, 'inert'); }
  el.inert = Boolean(hidden);
}

export function restoreSettingsScroll(hostEl, bodyEl, prevEl, prevTop, mode, preserve) {
  if (preserve) {
    if (prevTop > 0) { if (mode === 'drawer') bodyEl.scrollTop = prevTop; else if (prevEl) prevEl.scrollTop = prevTop; }
    return;
  }
  if (mode === 'page') {
    if (hostEl) hostEl.scrollTop = 0;
    if (hostEl?.parentElement && hostEl.parentElement.scrollTop > 0) hostEl.parentElement.scrollTop = 0;
  } else if (bodyEl) bodyEl.scrollTop = 0;
}

export function restoreDrawerFocus(drawerEl, lastFocus, triggerId) {
  const doc = drawerEl?.ownerDocument || (typeof document === 'object' ? document : null);
  if (!doc || !drawerEl?.contains?.(doc.activeElement)) return;
  if (lastFocus && lastFocus.isConnected && !lastFocus.disabled) { try { lastFocus.focus(); return; } catch {} }
  const trig = doc.getElementById(triggerId);
  if (trig && !trig.disabled) { try { trig.focus(); return; } catch {} }
  try { doc.activeElement?.blur?.(); } catch {}
}

export function dismissSettingsPopovers(sourceId) {
  const win = typeof window === 'object' ? window : null;
  try {
    const CEv = win?.CustomEvent || (typeof CustomEvent === 'function' ? CustomEvent : null);
    if (win?.dispatchEvent && CEv) win.dispatchEvent(new CEv('agy:close-floating-menus', { detail: { source: sourceId } }));
  } catch {}
  if (!hasDocument()) return;
  const doc = document;
  const MEv = doc.defaultView?.MouseEvent || win?.MouseEvent || (typeof MouseEvent === 'function' ? MouseEvent : null);
  const fire = (type) => { try { if (MEv && doc.body) doc.body.dispatchEvent(new MEv(type, { bubbles: true, cancelable: true })); } catch {} };
  if (doc.getElementById(UI_AGY_WT_MENU)) { fire('mousedown'); doc.getElementById(UI_AGY_WT_MENU)?.remove(); }
  const subMenu = findOne(doc, '#agy-subagent-menu[data-open="1"]');
  if (subMenu) { fire('click'); dropAttr(subMenu, ATTR_OPEN); }
  const autoMenu = findOne(doc, '#agy-autonomy-menu[data-open="true"], #agy-autonomy-menu[data-open="1"]');
  if (autoMenu) { dropAttr(autoMenu, ATTR_OPEN); writeAttr(doc.getElementById(UI_AGY_AUTONOMY_PILL), ATTR_MENU_OPEN, '0'); }
}

export const percentOptions = (vals) => vals.map((v) => [v, `${v}%`]);
export const valueOptions = (vals) => vals.map((v) => [v, v]);
export const mapLocalizedOptions = (L, opts) => opts.map(([v, z, e]) => [v, e === undefined ? z : L(z, e)]);

export function renderCard(children, cls = '', doc) { return divEl(doc, `agy-ms-card${cls ? ` ${cls}` : ''}`, children); }

export function renderSection(title, children, cls = '', doc) {
  return fragmentWithDoc(doc, divEl(doc, 'agy-ms-sec-hdr', title), renderCard(children, cls, doc));
}

export function renderSectionL(L, zhTitle, enTitle, children, cls = '', doc) {
  return renderSection(L(zhTitle, enTitle), children, cls, doc);
}

export function renderRowText(title, desc, doc, { titleId = '', descId = '' } = {}) {
  return divEl(doc, UI_AGY_MS_ROW_TEXT,
    h('div', { className: UI_AGY_MS_ROW_TITLE, id: titleId || null, doc }, title),
    desc ? h('div', { className: UI_AGY_MS_ROW_DESC, id: descId || null, doc }, desc) : null);
}

export function renderRow(children, cls = '', attrs = {}, doc) {
  return h('div', { ...attrs, className: `agy-ms-row${cls ? ` ${cls}` : ''}`, doc }, children);
}

export function renderStackRow(title, desc, extra, doc) {
  const rowEl = renderRow([renderRowText(title, desc, doc), extra], 'is-stack', {}, doc);
  const ctrls = isCallable(rowEl.querySelectorAll) ? findAll(rowEl, CTRL_SEL) : null;
  if (ctrls?.length !== 1) return rowEl;
  const ctrl = ctrls[0], titleNode = findOne(rowEl, '.agy-ms-row-title'), descNode = findOne(rowEl, '.agy-ms-row-desc');
  if (!titleNode || readAttr(ctrl, 'aria-labelledby') || readAttr(ctrl, ATTR_ARIA_LABEL)) return rowEl;
  const baseId = stableA11yId(ctrl, 'row', title);
  if (!titleNode.id) titleNode.id = `${baseId}-lbl`;
  writeAttr(ctrl, 'aria-labelledby', titleNode.id);
  if (descNode && !readAttr(ctrl, ATTR_ARIA_DESCRIBEDBY)) {
    if (!descNode.id) descNode.id = `${baseId}-desc`;
    writeAttr(ctrl, ATTR_ARIA_DESCRIBEDBY, descNode.id);
  }
  return rowEl;
}

export function renderDescRow(text, doc) { return renderRow(divEl(doc, UI_AGY_MS_ROW_DESC, text), '', {}, doc); }

export function renderField(title, desc, children, doc) {
  const fieldEl = divEl(doc, 'agy-ms-field', children);
  const ctrl = isCallable(fieldEl.querySelector) ? findOne(fieldEl, CTRL_SEL) : null;
  if (!ctrl || !isCallable(fieldEl.insertBefore)) {
    return divEl(doc, 'agy-ms-field', divEl(doc, UI_AGY_MS_ROW_TITLE, title), desc ? divEl(doc, UI_AGY_MS_ROW_DESC, desc) : null, children);
  }
  if (!ctrl.id) ctrl.id = stableA11yId(ctrl, 'field', title);
  const titleEl = h('label', { className: UI_AGY_MS_ROW_TITLE, for: ctrl.id, doc }, title);
  const descEl = desc ? h('div', { className: UI_AGY_MS_ROW_DESC, id: `${ctrl.id}-desc`, doc }, desc) : null;
  if (descEl && !readAttr(ctrl, ATTR_ARIA_DESCRIBEDBY)) writeAttr(ctrl, ATTR_ARIA_DESCRIBEDBY, descEl.id);
  const first = fieldEl.firstChild;
  if (descEl) fieldEl.insertBefore(descEl, first);
  fieldEl.insertBefore(titleEl, descEl || first);
  return fieldEl;
}

export function renderActionBtn(action, label, cls = '', attrs = {}, doc) {
  return btnEl(doc, { ...attrs, className: `agy-ms-btn${cls ? ` ${cls}` : ''}`, 'data-ms-action': action }, label);
}

export function renderTools(children, attrs = {}, doc) {
  return h('div', { ...attrs, className: 'agy-ms-tools', doc }, children);
}

export function renderToolbar(text, action, btnLabel, doc) {
  return divEl(doc, 'agy-ms-toolbar',
    h('span', { className: UI_AGY_MS_ROW_DESC, style: { margin: '0' }, doc }, text),
    btnEl(doc, { className: UI_AGY_MS_LINK_BTN, 'data-ms-action': action }, btnLabel));
}

export function renderSegBtn(attrs, label, active, doc) {
  return btnEl(doc, { ...attrs, className: 'agy-ms-seg-btn', 'aria-checked': active ? 'true' : 'false' }, label);
}

export function renderSegGroup(ariaLabel, buttons, wrap = false, role = 'radiogroup', doc, extraAttrs = {}) {
  return h('div', { ...extraAttrs, doc, className: `agy-ms-seg${wrap ? ' is-wrap' : ''}`, role, 'aria-label': ariaLabel }, buttons);
}

export function renderSwitchRow(key, kind, title, desc, checked, doc) {
  const { titleId, descId } = rowA11yIds('sw', kind, key, desc);
  const switchEl = btnEl(doc, {
    className: 'agy-ms-switch', role: 'switch', 'data-ms-kind': kind, 'data-ms-key': key,
    'aria-label': title, 'aria-labelledby': titleId, 'aria-describedby': descId || null,
    'aria-checked': checked ? 'true' : 'false',
  }, h('span', { doc }));
  return renderRow([renderRowText(title, desc, doc, { titleId, descId }), switchEl], '', {}, doc);
}

export function renderSwitchList(L, kind, items, doc) {
  return items.map(([key, zhT, enT, zhD, enD, on]) => renderSwitchRow(key, kind, L(zhT, enT), zhD ? L(zhD, enD) : '', on, doc));
}

export function renderSegRow(key, kind, title, desc, options, activeVal, wrap = false, doc) {
  const { titleId, descId } = rowA11yIds('seg', kind, key, desc);
  const buttons = options.map(([val, lbl]) =>
    renderSegBtn({ role: 'radio', 'data-ms-seg-kind': kind, 'data-ms-seg-key': key, 'data-ms-seg-val': val }, lbl, activeVal === val, doc),
  );
  const group = renderSegGroup(title, buttons, wrap, 'radiogroup', doc, { 'aria-labelledby': titleId, 'aria-describedby': descId || null });
  return renderRow([renderRowText(title, desc, doc, { titleId, descId }), group], wrap ? 'is-stack' : '', {}, doc);
}

export function renderSegRowL(L, key, zhT, enT, zhD, enD, options, activeVal, kind = 'studio', wrap = false, doc) {
  return renderSegRow(key, kind, L(zhT, enT), zhD ? L(zhD, enD) : '', mapLocalizedOptions(L, options), activeVal, wrap, doc);
}

export function renderDrillRow(targetView, title, desc, summary, doc) {
  return btnEl(doc, { className: 'agy-ms-drill', 'data-ms-nav': targetView }, renderRowText(title, desc, doc),
    spanEl(doc, 'agy-ms-drill-end', spanEl(doc, 'agy-ms-summary', summary), createChevRightIcon(doc)));
}

export function renderOptGroup(key, title, options, activeVal, cols, withOrchIcon = false, doc) {
  const labelId = `agy-ms-opt-${safeIdToken(key) || 'g'}-lbl`;
  const buttons = options.map(([val, lbl]) => btnEl(doc, {
    className: 'agy-ms-opt', role: 'radio', 'data-ms-seg-kind': 'studio', 'data-ms-seg-key': key,
    'data-ms-seg-val': val, 'aria-checked': activeVal === val ? 'true' : 'false',
  }, withOrchIcon ? createOrchMiniIcon(val, doc) : null, h('span', { doc }, lbl)));
  return h('div', { className: 'agy-ms-opt-group', 'data-opt-group': key, doc },
    h('div', { className: 'agy-ms-opt-label', id: labelId, doc }, title),
    h('div', { className: 'agy-ms-opt-grid', 'data-cols': String(cols), role: 'radiogroup', 'aria-label': title, 'aria-labelledby': labelId, doc }, buttons));
}

export function renderNote(text, doc) { return divEl(doc, 'agy-ms-note', text); }

export function settingsElement(doc, tag, omitEmptyClass = false) {
  return (attrs, ...children) => {
    const props = omitEmptyClass && !attrs ? {} : isString(attrs) ? { className: attrs } : attrs;
    return h(tag, { ...props, doc }, ...children);
  };
}
