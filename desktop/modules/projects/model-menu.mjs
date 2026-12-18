import { actionButton, eventGroup, h, iconChevronDown16, setAttr, setLeafText, stopEvent } from '../../core/dom.mjs';
import { parseNewChatModelPref } from '../../../studio/shared/prefs-schema.mjs';
import { motionThemes } from '../../../vendor/agy-capsule/motion_themes.mjs';
import { shortenEffortBadge, shortenModelName } from '../capsule-picker.mjs';

export function createProjectModelMenu(modelApi, L) {
  let menu;
  const name = h('span', { className: 'ag-pd-model-name ag-proj-truncate' });
  const badge = h('span', { className: 'ag-pd-model-effort' });
  const trigger = actionButton(h, {
    id: 'ag-pd-model-btn', className: 'ag-pd-model-btn', 'data-ag-pd-model-trigger': 'true',
    'aria-haspopup': 'menu', 'aria-expanded': false, 'data-ag-i18n-ignore': '1', onClick: toggle,
  }, h('span', { className: 'agy-mp-dot' }), name, badge, iconChevronDown16());
  const doc = trigger.ownerDocument;
  const events = eventGroup(() => [
    [doc, 'pointerdown', outside, true], [doc, 'click', outside, true], [doc, 'keydown', escape, true],
  ]);

  function outside(event) {
    if (!trigger.contains(event.target) && !menu.contains(event.target)) close();
  }

  function escape(event) {
    if (event.key !== 'Escape' || event.isComposing) return;
    stopEvent(event);
    close();
    trigger.focus();
  }

  function close() {
    events.stop();
    menu?.remove();
    menu = null;
    setAttr(trigger, 'aria-expanded', false);
  }

  function display(family, effort) {
    const title = effort ? family + ' (' + effort + ')' : family;
    if (!setAttr(trigger, 'title', title)) return;
    trigger.style.setProperty('--agy-model-accent', motionThemes().dotColorFor(family));
    setLeafText(name, shortenModelName(family, L(true, false)));
    setLeafText(badge, shortenEffortBadge(effort));
  }

  function read() {
    const api = modelApi?.discoverModelSelectorApi?.(trigger);
    if (api) return { api, catalog: modelApi.buildModelCatalog(api) };
    return {};
  }

  function sync(model) {
    const { catalog } = read();
    if (catalog?.activeFamily) return display(catalog.activeFamily.baseName, catalog.activeVariant?.effort);
    const pref = parseNewChatModelPref(model);
    display(pref.enabled && pref.target !== 'default'
      ? (pref.orchestrator ? L('编排器 · ', 'Orchestrator · ') : '') + pref.target
      : L('使用项目默认模型', 'Project default model'));
  }

  function toggle() {
    if (menu) return close();
    const { api, catalog } = read();
    if (!catalog) return;
    const { activeFamily, activeVariant, primaryFamilies = [], moreFamilies = [] } = catalog;
    const effort = activeVariant?.effort || 'Medium';
    const choose = (family, variant) => event => {
      stopEvent(event);
      close();
      modelApi.applyModelSelectionOption(api, variant.opt, variant.plannerOpt);
      display(family.baseName, variant.effort);
      trigger.focus();
    };
    function row(family) {
      const variant = modelApi.pickVariantForFamily?.(family, effort) || family.variants[0];
      if (!variant) return null;
      const active = family.baseName === activeFamily?.baseName;
      return actionButton(h, {
        className: 'ag-pd-mm-row', role: 'menuitemradio', 'aria-checked': active,
        'data-ag-pd-model-family': family.baseName, onClick: choose(family, variant),
      }, h('span', { className: 'ag-proj-truncate' }, family.baseName),
      h('span', { className: 'ag-pd-mm-meta' }, variant.effort, active && ' ✓'));
    }
    const variants = activeFamily?.variants.filter(v => v.effort) || [];
    menu = h('div', { id: 'ag-pd-model-menu', role: 'menu', 'data-ag-i18n-ignore': '1' },
      primaryFamilies.map(row), moreFamilies.map(({ fam }) => row(fam)),
      variants.length > 1 && h('div', { className: 'ag-pd-mm-effs' },
        variants.map(v => actionButton(h, {
          className: 'ag-pd-mm-eff', role: 'menuitemradio', 'aria-checked': v.effort === effort,
          onClick: choose(activeFamily, v),
        }, v.effort))));
    trigger.after(menu);
    setAttr(trigger, 'aria-expanded', true);
    events.start();
  }

  return { trigger, sync, close };
}
