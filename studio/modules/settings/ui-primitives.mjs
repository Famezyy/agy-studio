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
export const OPT_SEMI = ['semi', '半自动', 'Semi'];
export const OPT_SEMI_AUTO = ['semi', '半自动', 'Semi-auto'];
export const OPT_AUTO_FULL = ['auto', '全自动', 'Auto'];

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

export function renderRowText(title, desc, doc) {
  return h(
    'div',
    { className: 'agy-ms-row-text', doc },
    h('div', { className: 'agy-ms-row-title', doc }, title),
    desc ? h('div', { className: 'agy-ms-row-desc', doc }, desc) : null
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
  return renderRow([renderRowText(title, desc, doc), extra], 'is-stack', {}, doc);
}

export function renderDescRow(text, doc) {
  return renderRow(h('div', { className: 'agy-ms-row-desc', doc }, text), '', {}, doc);
}

export function renderField(title, desc, children, doc) {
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

export function renderSegGroup(ariaLabel, buttons, wrap = false, role = 'radiogroup', doc) {
  return h(
    'div',
    {
      doc,
      className: `agy-ms-seg${wrap ? ' is-wrap' : ''}`,
      role,
      'aria-label': ariaLabel,
    },
    buttons
  );
}

export function renderSwitchRow(key, kind, title, desc, checked, doc) {
  return renderRow(
    [
      renderRowText(title, desc, doc),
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
    [renderRowText(title, desc, doc), renderSegGroup(title, buttons, wrap, 'radiogroup', doc)],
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
    h('div', { className: 'agy-ms-opt-label', doc }, title),
    h(
      'div',
      { className: 'agy-ms-opt-grid', 'data-cols': String(cols), role: 'radiogroup', 'aria-label': title, doc },
      buttons
    )
  );
}

export function renderNote(text, doc) {
  return h('div', { className: 'agy-ms-note', doc }, text);
}
