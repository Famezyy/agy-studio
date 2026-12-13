/**
 * Shared Semantic Pure-DOM Builders for AGY Studio Settings Views.
 */
import { fragmentWithDoc, h } from '../../shared/dom-kit.mjs';
import { createChevRightIcon, createOrchMiniIcon } from './constants.mjs';

export const SHARED_3D_TAIL = [
  ['nebula', '星云充能', 'Nebula'],
  ['beam', '流光边界', 'Border beam'],
  ['orb', '液态流珠', 'Liquid orb'],
];
export const REVIEW_MODELS = [
  ['opus', 'Opus High'],
  ['codex', 'Codex'],
  ['split', '智能分流', 'Split (Opus + Codex)'],
];
export const pickReviewModel = (p) => (p?.opusGateModel === 'codex' ? 'codex' : p?.opusGateModel === 'split' ? 'split' : 'opus');
export const OPT_OFF = ['off', '关闭', 'Off'];
export const OPT_SEMI = ['semi', '提示', 'Suggest'];
export const OPT_SEMI_AUTO = ['semi', '提示', 'Suggest'];
export const OPT_AUTO_FULL = ['auto', '自动', 'Automatic'];

function safeIdToken(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
}

function stableA11yId(ctrl, prefix, title) {
  if (ctrl?.id) return ctrl.id;
  const attrKey =
    ctrl?.getAttribute?.('data-ms-ai-input') ||
    ctrl?.getAttribute?.('data-ms-codex-input') ||
    ctrl?.getAttribute?.('data-ms-remote-input') ||
    ctrl?.getAttribute?.('data-ms-host') ||
    (ctrl?.hasAttribute?.('data-ms-codex-repo-input') ? 'codex-repo' : '') ||
    ctrl?.getAttribute?.('name') ||
    '';
  const seed = attrKey || String(title || '').trim();
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  return `agy-ms-${prefix}-${safeIdToken(seed) || 'f'}-${(hash >>> 0).toString(36)}`;
}

export function buildBreadcrumbTrail(stack, resolveMeta, L) {
  if (!Array.isArray(stack) || stack.length <= 1) return '';
  return stack
    .slice(0, -1)
    .map((entry) => entry?.meta?.title || resolveMeta(entry?.view || 'l1', L)?.title || '')
    .filter(Boolean)
    .join(' / ');
}

export function resolveSettingsScrollEl(hostEl, root, mode) {
  if (mode === 'drawer') return root?.querySelector?.('.agy-ms-body') || null;
  if (!hostEl) return null;
  const parent = hostEl.parentElement;
  if (parent && parent.scrollTop > 0 && hostEl.scrollTop === 0) return parent;
  if (hostEl.scrollHeight > hostEl.clientHeight || hostEl.scrollTop > 0) return hostEl;
  if (parent && parent.scrollHeight > parent.clientHeight) return parent;
  return hostEl;
}

export function applyToastAria(toastEl) {
  if (!toastEl) return;
  toastEl.setAttribute('role', 'status');
  toastEl.setAttribute('aria-live', 'polite');
  toastEl.setAttribute('aria-atomic', 'true');
}

export function setDrawerAccessibility(el, hidden, ariaLabel) {
  if (!el) return;
  if (ariaLabel) el.setAttribute('aria-label', ariaLabel);
  if (hidden) {
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('inert', '');
    el.inert = true;
  } else {
    el.removeAttribute('aria-hidden');
    el.removeAttribute('inert');
    el.inert = false;
  }
}

export function restoreSettingsScroll(hostEl, bodyEl, prevScrollEl, prevScrollTop, mode, preserveScroll) {
  if (preserveScroll) {
    if (prevScrollTop > 0) {
      if (mode === 'drawer') bodyEl.scrollTop = prevScrollTop;
      else if (prevScrollEl) prevScrollEl.scrollTop = prevScrollTop;
    }
    return;
  }
  if (mode === 'page') {
    if (hostEl) hostEl.scrollTop = 0;
    if (hostEl?.parentElement && hostEl.parentElement.scrollTop > 0) hostEl.parentElement.scrollTop = 0;
  } else if (bodyEl) {
    bodyEl.scrollTop = 0;
  }
}

export function restoreDrawerFocus(drawerEl, lastFocus, triggerId) {
  const doc = drawerEl?.ownerDocument || (typeof document === 'object' ? document : null);
  if (!doc || !drawerEl?.contains?.(doc.activeElement)) return;
  if (lastFocus && lastFocus.isConnected && !lastFocus.disabled) {
    try { lastFocus.focus(); return; } catch {}
  }
  const trig = doc.getElementById(triggerId);
  if (trig && !trig.disabled) {
    try { trig.focus(); return; } catch {}
  }
  try { doc.activeElement?.blur?.(); } catch {}
}

export function dismissSettingsPopovers(sourceId) {
  const win = typeof window === 'object' ? window : null;
  try {
    const CEv = win?.CustomEvent || (typeof CustomEvent === 'function' ? CustomEvent : null);
    if (win?.dispatchEvent && CEv) win.dispatchEvent(new CEv('agy:close-floating-menus', { detail: { source: sourceId } }));
  } catch {}
  if (typeof document === 'undefined') return;
  const MEv = document.defaultView?.MouseEvent || win?.MouseEvent || (typeof MouseEvent === 'function' ? MouseEvent : null);
  const fire = (t) => {
    try { if (MEv && document.body) document.body.dispatchEvent(new MEv(t, { bubbles: true, cancelable: true })); } catch {}
  };
  if (document.getElementById('agy-wt-menu')) { fire('mousedown'); document.getElementById('agy-wt-menu')?.remove(); }
  const subMenu = document.querySelector('#agy-subagent-menu[data-open="1"]');
  if (subMenu) { fire('click'); subMenu.removeAttribute('data-open'); }
  const autoMenu = document.querySelector('#agy-autonomy-menu[data-open="true"], #agy-autonomy-menu[data-open="1"]');
  if (autoMenu) {
    autoMenu.removeAttribute('data-open');
    document.getElementById('agy-autonomy-pill')?.setAttribute?.('data-menu-open', '0');
  }
}

export const percentOptions = (vals) => vals.map((v) => [v, `${v}%`]);
export const valueOptions = (vals) => vals.map((v) => [v, v]);
export const mapLocalizedOptions = (L, opts) =>
  opts.map(([v, z, e]) => [v, e === undefined ? z : L(z, e)]);

export function renderCard(children, cls = '', doc) {
  return h('div', { className: `agy-ms-card${cls ? ` ${cls}` : ''}`, doc }, children);
}

export function renderSection(title, children, cls = '', doc) {
  return fragmentWithDoc(
    doc,
    h('div', { className: 'agy-ms-sec-hdr', doc }, title),
    renderCard(children, cls, doc)
  );
}

export function renderSectionL(L, zhTitle, enTitle, children, cls = '', doc) {
  return renderSection(L(zhTitle, enTitle), children, cls, doc);
}

export function renderRowText(title, desc, doc, { titleId = '', descId = '' } = {}) {
  return h(
    'div',
    { className: 'agy-ms-row-text', doc },
    h('div', { className: 'agy-ms-row-title', id: titleId || null, doc }, title),
    desc ? h('div', { className: 'agy-ms-row-desc', id: descId || null, doc }, desc) : null
  );
}

export function renderRow(children, cls = '', attrs = {}, doc) {
  return h(
    'div',
    { ...attrs, className: `agy-ms-row${cls ? ` ${cls}` : ''}`, doc },
    children
  );
}

export function renderStackRow(title, desc, extra, doc) {
  const rowEl = renderRow([renderRowText(title, desc, doc), extra], 'is-stack', {}, doc);
  if (typeof rowEl.querySelectorAll === 'function') {
    const ctrls = rowEl.querySelectorAll('input:not([type="hidden"]), select, textarea');
    if (ctrls.length === 1) {
      const ctrl = ctrls[0];
      const titleNode = rowEl.querySelector('.agy-ms-row-title');
      const descNode = rowEl.querySelector('.agy-ms-row-desc');
      if (titleNode && !ctrl.getAttribute?.('aria-labelledby') && !ctrl.getAttribute?.('aria-label')) {
        const baseId = stableA11yId(ctrl, 'row', title);
        if (!titleNode.id) titleNode.id = `${baseId}-lbl`;
        ctrl.setAttribute('aria-labelledby', titleNode.id);
        if (descNode && !ctrl.getAttribute?.('aria-describedby')) {
          if (!descNode.id) descNode.id = `${baseId}-desc`;
          ctrl.setAttribute('aria-describedby', descNode.id);
        }
      }
    }
  }
  return rowEl;
}

export function renderDescRow(text, doc) {
  return renderRow(h('div', { className: 'agy-ms-row-desc', doc }, text), '', {}, doc);
}

export function renderField(title, desc, children, doc) {
  const fieldEl = h('div', { className: 'agy-ms-field', doc }, children);
  const ctrl =
    typeof fieldEl.querySelector === 'function'
      ? fieldEl.querySelector('input:not([type="hidden"]), select, textarea')
      : null;
  let titleEl;
  let descEl = null;
  if (ctrl && typeof fieldEl.insertBefore === 'function') {
    const ctrlId = stableA11yId(ctrl, 'field', title);
    if (!ctrl.id) ctrl.id = ctrlId;
    titleEl = h('label', { className: 'agy-ms-row-title', for: ctrl.id, doc }, title);
    if (desc) {
      const descId = `${ctrl.id}-desc`;
      descEl = h('div', { className: 'agy-ms-row-desc', id: descId, doc }, desc);
      if (!ctrl.getAttribute?.('aria-describedby')) ctrl.setAttribute('aria-describedby', descId);
    }
    const first = fieldEl.firstChild;
    if (descEl) fieldEl.insertBefore(descEl, first);
    fieldEl.insertBefore(titleEl, descEl || first);
    return fieldEl;
  }
  return h(
    'div',
    { className: 'agy-ms-field', doc },
    h('div', { className: 'agy-ms-row-title', doc }, title),
    desc ? h('div', { className: 'agy-ms-row-desc', doc }, desc) : null,
    children
  );
}

export function renderActionBtn(action, label, cls = '', attrs = {}, doc) {
  return h(
    'button',
    {
      ...attrs,
      doc,
      type: 'button',
      className: `agy-ms-btn${cls ? ` ${cls}` : ''}`,
      'data-ms-action': action,
    },
    label
  );
}

export function renderTools(children, attrs = {}, doc) {
  return h('div', { ...attrs, className: 'agy-ms-tools', doc }, children);
}

export function renderToolbar(text, action, btnLabel, doc) {
  return h(
    'div',
    { className: 'agy-ms-toolbar', doc },
    h('span', { className: 'agy-ms-row-desc', style: { margin: '0' }, doc }, text),
    h('button', { type: 'button', className: 'agy-ms-link-btn', 'data-ms-action': action, doc }, btnLabel)
  );
}

export function renderSegBtn(attrs, label, active, doc) {
  return h(
    'button',
    {
      ...attrs,
      doc,
      type: 'button',
      className: 'agy-ms-seg-btn',
      'aria-checked': active ? 'true' : 'false',
    },
    label
  );
}

export function renderSegGroup(ariaLabel, buttons, wrap = false, role = 'radiogroup', doc, extraAttrs = {}) {
  return h(
    'div',
    {
      ...extraAttrs,
      doc,
      className: `agy-ms-seg${wrap ? ' is-wrap' : ''}`,
      role,
      'aria-label': ariaLabel,
    },
    buttons
  );
}

export function renderSwitchRow(key, kind, title, desc, checked, doc) {
  const tok = `${safeIdToken(kind) || 'sw'}-${safeIdToken(key) || 'k'}`;
  const titleId = `agy-ms-sw-${tok}-lbl`;
  const descId = desc ? `agy-ms-sw-${tok}-desc` : '';
  return renderRow(
    [
      renderRowText(title, desc, doc, { titleId, descId }),
      h(
        'button',
        {
          doc,
          type: 'button',
          className: 'agy-ms-switch',
          role: 'switch',
          'data-ms-kind': kind,
          'data-ms-key': key,
          'aria-label': title,
          'aria-labelledby': titleId,
          'aria-describedby': descId || null,
          'aria-checked': checked ? 'true' : 'false',
        },
        h('span', { doc })
      ),
    ],
    '',
    {},
    doc
  );
}

export function renderSwitchList(L, kind, items, doc) {
  return items.map(([key, zhTitle, enTitle, zhDesc, enDesc, on]) =>
    renderSwitchRow(key, kind, L(zhTitle, enTitle), zhDesc ? L(zhDesc, enDesc) : '', on, doc)
  );
}

export function renderSegRow(key, kind, title, desc, options, activeVal, wrap = false, doc) {
  const tok = `${safeIdToken(kind) || 'seg'}-${safeIdToken(key) || 'k'}`;
  const titleId = `agy-ms-seg-${tok}-lbl`;
  const descId = desc ? `agy-ms-seg-${tok}-desc` : '';
  const buttons = options.map(([val, lbl]) =>
    renderSegBtn(
      {
        role: 'radio',
        'data-ms-seg-kind': kind,
        'data-ms-seg-key': key,
        'data-ms-seg-val': val,
      },
      lbl,
      activeVal === val,
      doc
    )
  );
  return renderRow(
    [
      renderRowText(title, desc, doc, { titleId, descId }),
      renderSegGroup(title, buttons, wrap, 'radiogroup', doc, {
        'aria-labelledby': titleId,
        'aria-describedby': descId || null,
      }),
    ],
    wrap ? 'is-stack' : '',
    {},
    doc
  );
}

export function renderSegRowL(L, key, zhTitle, enTitle, zhDesc, enDesc, options, activeVal, kind = 'studio', wrap = false, doc) {
  return renderSegRow(
    key,
    kind,
    L(zhTitle, enTitle),
    zhDesc ? L(zhDesc, enDesc) : '',
    mapLocalizedOptions(L, options),
    activeVal,
    wrap,
    doc
  );
}

export function renderDrillRow(targetView, title, desc, summary, doc) {
  return h(
    'button',
    { type: 'button', className: 'agy-ms-drill', 'data-ms-nav': targetView, doc },
    renderRowText(title, desc, doc),
    h(
      'span',
      { className: 'agy-ms-drill-end', doc },
      h('span', { className: 'agy-ms-summary', doc }, summary),
      createChevRightIcon(doc)
    )
  );
}

export function renderOptGroup(key, title, options, activeVal, cols, withOrchIcon = false, doc) {
  const labelId = `agy-ms-opt-${safeIdToken(key) || 'g'}-lbl`;
  const buttons = options.map(([val, lbl]) =>
    h(
      'button',
      {
        doc,
        type: 'button',
        className: 'agy-ms-opt',
        role: 'radio',
        'data-ms-seg-kind': 'studio',
        'data-ms-seg-key': key,
        'data-ms-seg-val': val,
        'aria-checked': activeVal === val ? 'true' : 'false',
      },
      withOrchIcon ? createOrchMiniIcon(val, doc) : null,
      h('span', { doc }, lbl)
    )
  );
  return h(
    'div',
    { className: 'agy-ms-opt-group', 'data-opt-group': key, doc },
    h('div', { className: 'agy-ms-opt-label', id: labelId, doc }, title),
    h(
      'div',
      {
        className: 'agy-ms-opt-grid',
        'data-cols': String(cols),
        role: 'radiogroup',
        'aria-label': title,
        'aria-labelledby': labelId,
        doc,
      },
      buttons
    )
  );
}

export function renderDisclosure({
  action,
  title,
  summary = '',
  open = false,
  badge = null,
  bodyAttrs = {},
  cls = '',
  children = null,
  doc,
} = {}) {
  const bodyId = `agy-ms-disc-${safeIdToken(action) || 'sec'}`;
  return h(
    'div',
    { className: `agy-ms-adv-wrap${cls ? ` ${cls}` : ''}`, 'data-open': open ? '1' : '0', doc },
    h(
      'button',
      {
        doc,
        type: 'button',
        className: 'agy-ms-adv-toggle',
        'data-ms-action': action,
        'aria-expanded': open ? 'true' : 'false',
        'aria-controls': bodyId,
      },
      h(
        'span',
        { className: 'agy-ms-adv-left', doc },
        h('span', { className: 'agy-ms-adv-chev', 'aria-hidden': 'true', doc }, open ? '▾' : '▸'),
        h('span', { className: 'agy-ms-adv-title', doc }, title),
        badge
      ),
      summary ? h('span', { className: 'agy-ms-adv-sum', doc }, summary) : null
    ),
    open ? h('div', { ...bodyAttrs, id: bodyId, className: 'agy-ms-adv-body', doc }, children) : null
  );
}

export function renderNote(text, doc) {
  return h('div', { className: 'agy-ms-note', doc }, text);
}
