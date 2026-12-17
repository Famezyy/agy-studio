/**
 * Pure-DOM Views for AGY Studio Settings -> General & Updates (L2).
 */
import { classDiv, UI_AGY_MS_ROW_DESC } from '../../core/dom.mjs';
import { fragmentWithDoc, h } from '../../../studio/shared/dom-kit.mjs';
import { renderActionBtn, renderSectionL, renderTools } from './ui-primitives.mjs';
import { renderUpdateCard } from './update-view.mjs';

export function formatSystemSummary(state, L) {
  const ver = state?.updateVersionInfo?.local?.version;
  return ver && ver !== '0.0.0' ? `v${ver}` : L('备份 · 检查更新', 'Backup · Updates');
}

export function renderL2System(p, { state, L, doc } = {}) {
  const btn = (action, label, cls = '', attrs = {}) => renderActionBtn(action, label, cls, attrs, doc);
  const resetConfirm = state?.resetArmed
    ? classDiv(
        h,
        'agy-ms-reset-confirm',
        doc,
        h('span', { doc }, L('确认恢复 AGY Studio 设置、外观与步骤显示为默认？（外部密钥保留）', 'Reset AGY Studio preferences, appearance & step display? Saved keys are kept.')),
        h(
          'span',
          { style: { display: 'inline-flex', gap: '6px', flexShrink: '0' }, doc },
          btn('reset-cancel', L('取消', 'Cancel')),
          btn('reset-confirm', L('确认重置', 'Confirm Reset'), 'is-danger-solid')
        )
      )
    : null;

  return fragmentWithDoc(
    doc,
    renderSectionL(
      L,
      '配置管理',
      'Configuration',
      [
        renderTools(
          [
            btn('export', L('导出配置', 'Export JSON')),
            btn('import', L('导入配置', 'Import JSON')),
            btn('reset-arm', L('恢复默认', 'Reset Defaults'), 'is-danger', { style: { marginLeft: 'auto' } }),
            h('input', { type: 'file', 'data-ms-file-input': true, accept: 'application/json,.json', hidden: true, doc }),
            resetConfirm,
          ],
          {},
          doc
        ),
        h(
          'div',
          { className: 'agy-ms-row', style: { borderTop: '1px solid var(--ms-border)' }, doc },
          classDiv(
            h,
            UI_AGY_MS_ROW_DESC,
            doc,
            L('常规设置自动保存，表单与部分规范需保存或重启生效', 'General preferences save automatically; some forms and rules apply after save or restart')
          )
        ),
      ],
      '',
      doc
    ),
    renderUpdateCard(state, L, doc)
  );
}
