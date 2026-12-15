import {
  appendNode, dropAttr, elementById, nearest, stopEvent, writeAttr, classSpan, ATTR_ACTIVE, ATTR_AG_I18N_IGNORE,
  ATTR_ARIA_EXPANDED, ATTR_OPEN, UI_AG_PD_MODEL_BTN, h, actionButton,
} from '../../core/dom.mjs';

export function createProjectModelMenu(pState, modelApi) {
  const {
    displayEffortLabel, discoverModelSelectorApi, buildModelCatalog, pickVariantForFamily, syncProjectDetailModelTrigger,
    applyModelSelectionOption,
  } = modelApi;

  function closePdModelMenu() {
    pState.pdModelMenuOpen = false;
    if (pState.pdModelMenuEl) { pState.pdModelMenuEl.remove(); pState.pdModelMenuEl = null; }
    const btn = elementById(UI_AG_PD_MODEL_BTN);
    if (btn) { writeAttr(btn, ATTR_ARIA_EXPANDED, 'false'); dropAttr(btn, 'data-ag-model-open'); }
  }

  function renderPdModelMenu(pdBtn) {
    const api = discoverModelSelectorApi(pdBtn);
    if (!api) return;
    const cat = buildModelCatalog(api);
    const activeFamName = cat.activeFamily ? cat.activeFamily.baseName : '';
    const activeEffort = cat.activeVariant?.effort || 'Medium';
    pState.pdModelMenuEl?.remove();
    const menu = h('div', { id: 'ag-pd-model-menu', role: 'menu', [ATTR_OPEN]: 'true', [ATTR_AG_I18N_IGNORE]: '1' });
    const choose = resolve => event => {
      stopEvent(event);
      const variant = resolve();
      if (variant?.opt) applyModelSelectionOption(api, variant.opt, variant.plannerOpt);
      closePdModelMenu();
      syncProjectDetailModelTrigger();
    };
    const addRow = family => {
      const active = family.baseName === activeFamName;
      const pick = () => pickVariantForFamily(family, activeEffort);
      const effort = pick()?.effort;
      appendNode(menu, actionButton(h, {
        className: 'ag-pd-mm-row', role: 'menuitem', 'data-ag-pd-model-family': family.baseName,
        [ATTR_ACTIVE]: String(active), onClick: choose(pick),
      }, classSpan(h, 'ag-pd-mm-name', null, family.baseName),
        classSpan(h, 'ag-pd-mm-meta', null, effort ? displayEffortLabel(effort) : '',
          active && h('span', { className: 'ag-pd-mm-check', 'aria-hidden': 'true' }, '✓'))));
    };
    cat.primaryFamilies.forEach(addRow);
    if (cat.moreFamilies.length) {
      appendNode(menu, h('div', { className: 'ag-pd-mm-sep' }));
      for (const entry of cat.moreFamilies) addRow(entry.fam);
    }
    if (cat.activeFamily?.variants.length > 1) {
      const pills = cat.activeFamily.variants.filter(v => v.effort).map(v => actionButton(h, {
        className: 'ag-pd-mm-eff', [ATTR_ACTIVE]: String(v.effort === activeEffort), onClick: choose(() => v),
      }, displayEffortLabel(v.effort)));
      if (pills.length) appendNode(menu, h('div', { className: 'ag-pd-mm-effs' }, pills));
    }
    const host = nearest(pdBtn, '.ag-pd-composer-right') || pdBtn.parentElement || pState.projectsViewEl;
    if (!host) return;
    appendNode(host, menu);
    pState.pdModelMenuEl = menu;
    pState.pdModelMenuOpen = true;
    writeAttr(pdBtn, ATTR_ARIA_EXPANDED, 'true');
    writeAttr(pdBtn, 'data-ag-model-open', 'true');
  }

  function togglePdModelMenu(pdBtn) {
    if (pState.pdModelMenuOpen) { closePdModelMenu(); } else { renderPdModelMenu(pdBtn); }
  }

  return { closePdModelMenu, togglePdModelMenu };
}
