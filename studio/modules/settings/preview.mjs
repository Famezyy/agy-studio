/**
 * Interactive Shadow DOM Live Preview Controller for AGY Studio Settings (Effort Bar + Orchestrator + Capsule Pill).
 */
import { h } from '../../shared/dom-kit.mjs';
import {
  PREVIEW_MODEL_LIST,
  PREVIEW_SAMPLE_GROUPS,
  TIER_NAMES,
  createCheckSmIcon,
  createChevRightIcon,
  createDownSmIcon,
  extractPreviewTierName,
} from './constants.mjs';

export function createFxPreviewController({
  shadowCss,
  labelsByLang,
  mountEffortBar,
  mountOrchestratorSwitch,
  state,
  L,
  isZh,
  dotColorSafe,
  getActiveContainer,
}) {
  let fxPreview = null;

  function disposeFxPreview() {
    if (!fxPreview) return;
    try { fxPreview.orch?.dispose?.(); } catch {}
    try { fxPreview.bar?.setOpen?.(false); } catch {}
    try { fxPreview.hostEl?.remove?.(); } catch {}
    fxPreview = null;
  }

  function syncFxPreviewState() {
    if (!fxPreview) return;
    const activeName = PREVIEW_SAMPLE_GROUPS[state.fxPreviewModel] ? state.fxPreviewModel : 'Gemini 4 Neon';
    state.fxPreviewActiveModel = activeName;
    const grp = PREVIEW_SAMPLE_GROUPS[activeName];
    const selected = state.fxPreviewSelectedByModel[grp.name] || grp.items[0].label;
    const dict = (isZh() ? labelsByLang?.['zh-CN'] : labelsByLang?.en) || {};
    const caption = dict.effortLevel || L('思考强度', 'Effort level');
    const effortOptions = dict.effortBarOptions || null;

    fxPreview.bar?.refresh?.(grp, selected, null, caption, effortOptions);
    fxPreview.bar?.setOpen?.(true);
    fxPreview.orch?.setState?.({
      visible: true,
      disabled: false,
      ariaDisabled: false,
      checked: state.fxPreviewOrchOn,
      modelName: grp.name,
    });
    fxPreview.orch?.setOpen?.(true);
  }

  function ensureFxPreview() {
    if (fxPreview && fxPreview.hostEl) return fxPreview;
    if (typeof mountEffortBar !== 'function' || typeof mountOrchestratorSwitch !== 'function') return null;

    const hostEl = document.createElement('div');
    hostEl.setAttribute('data-agy-fx-preview', '1');
    const shadow = hostEl.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = [
      shadowCss || '',
      ':host { display: block; width: 100%; }',
      '.agy-fx-stage { display: flex; flex-direction: column; width: 100%; font-family: var(--font-sans, "Google Sans Flex", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif); }',
      '.agy-fx-stage > :is(.agy-effort, .dk-orch-slot) { contain: inline-size; }',
      '.agy-fx-stage .dk-orch-slot { margin: 4px 0 2px !important; padding: 0 !important; }',
      '.agy-fx-stage .dk-orch-slot[data-style="dock"] { margin: 4px 0 0 !important; }',
      '.agy-fx-stage .agy-effort { margin: 0 !important; }',
      '.agy-fx-stage .ces-ag-effort-row { width: 100%; }',
    ].join('\n');

    const stage = document.createElement('div');
    stage.className = 'agy-fx-stage';

    const orch = mountOrchestratorSwitch(
      () => {
        state.fxPreviewOrchOn = !state.fxPreviewOrchOn;
        syncFxPreviewState();
      },
      null
    );
    const bar = mountEffortBar(
      (label) => {
        state.fxPreviewSelectedByModel[state.fxPreviewActiveModel] = label;
        syncFxPreviewState();
        const container = getActiveContainer();
        const m = /\((off|low|medium|high|extra|xhigh|max|minimal)(?:\s+thinking)?\)$/i.exec(label);
        if (m) {
          const pretty = TIER_NAMES[m[1].toLowerCase()] || m[1];
          const pillEff = container?.querySelector('.agy-ms-prev-pill .agy-ms-prev-effort');
          const rowTier = container?.querySelector('.agy-ms-prev-row.is-active .agy-ms-prev-tier');
          const subHdr = container?.querySelector('.agy-ms-preview-sub');
          if (pillEff) pillEff.textContent = pretty;
          if (rowTier) rowTier.textContent = pretty;
          if (subHdr) subHdr.textContent = `${state.fxPreviewActiveModel} · ${pretty}`;
        }
      },
      (info) => orch?.setContext?.(info?.baseName, info?.energy)
    );

    stage.append(orch.element, bar.element);
    shadow.append(styleEl, stage);

    fxPreview = { hostEl, shadow, orch, bar };
    return fxPreview;
  }

  function mountFxPreviewInto(root, selector = '.agy-ms-prev-fx-host') {
    const slot = root?.querySelector(selector);
    if (!slot) {
      disposeFxPreview();
      return;
    }
    const inst = ensureFxPreview();
    if (!inst) return;
    if (inst.hostEl.parentElement !== slot) {
      slot.replaceChildren(inst.hostEl);
    }
    syncFxPreviewState();
  }

  function detachBeforeRebuild(wantsFx) {
    if (wantsFx) {
      if (fxPreview?.hostEl?.parentElement) {
        fxPreview.hostEl.parentElement.removeChild(fxPreview.hostEl);
      }
    } else {
      disposeFxPreview();
    }
  }

  function renderCapsulePreview(p, doc) {
    const activeModel = PREVIEW_SAMPLE_GROUPS[state.fxPreviewModel] ? state.fxPreviewModel : 'Gemini 4 Neon';
    const secondaryModel = activeModel === 'Claude Opus 5.5' ? 'Gemini 4 Neon' : 'Claude Opus 5.5';
    const activeAccent = dotColorSafe(activeModel);
    const secAccent = dotColorSafe(secondaryModel);
    const activeDefaultTier = /\bneon\b/i.test(activeModel) ? 'High' : 'Medium';
    const secDefaultTier = /\bneon\b/i.test(secondaryModel) ? 'High' : 'Medium';
    const activeTier = extractPreviewTierName(state.fxPreviewSelectedByModel[activeModel], activeDefaultTier);
    const secTier = extractPreviewTierName(state.fxPreviewSelectedByModel[secondaryModel], secDefaultTier);
    const showFxInPreview = Boolean(p.showEffortBar || state.fxStudioTab !== 'capsule');

    const railBtns = PREVIEW_MODEL_LIST.map(([name, shortLbl]) => {
      const accent = dotColorSafe(name);
      const isSelected = activeModel === name;
      return h(
        'button',
        {
          doc,
          type: 'button',
          className: 'agy-ms-model-chip',
          role: 'radio',
          'data-ms-fx-model': name,
          'aria-checked': isSelected ? 'true' : 'false',
          style: { '--sample-accent': accent },
        },
        h('span', { className: 'agy-ms-fx-sample-dot', 'aria-hidden': 'true', doc }),
        h('span', { doc }, shortLbl)
      );
    });

    return h(
      'div',
      { className: 'agy-ms-preview-stage', doc },
      h(
        'div',
        { className: 'agy-ms-preview-hdr', doc },
        h('span', { className: 'agy-ms-preview-cap', doc }, L('实时预览', 'Live preview')),
        h('span', { className: 'agy-ms-preview-sub', doc }, `${activeModel} · ${activeTier}`)
      ),
      h(
        'div',
        { className: 'agy-ms-studio-split', doc },
        h(
          'div',
          { className: 'agy-ms-model-rail', role: 'radiogroup', 'aria-label': L('预览模型', 'Preview model'), doc },
          railBtns
        ),
        h(
          'div',
          { className: 'agy-ms-prev-col', doc },
          h(
            'div',
            { className: 'agy-ms-prev-menu', doc },
            h(
              'div',
              { className: 'agy-ms-prev-row is-active', doc },
              h(
                'span',
                { className: 'agy-ms-prev-row-l', doc },
                p.showModelDots
                  ? h('span', { className: 'agy-ms-prev-dot', style: { '--prev-accent': activeAccent }, 'aria-hidden': 'true', doc })
                  : null,
                h('span', { doc }, activeModel),
                !p.hideDefaultEffort
                  ? h('span', { className: 'agy-ms-prev-tier', style: { '--prev-accent': activeAccent }, doc }, activeTier)
                  : null,
                !p.hideModelTags ? h('span', { className: 'agy-ms-prev-badge', doc }, L('新', 'New')) : null
              ),
              createCheckSmIcon(doc)
            ),
            h(
              'div',
              { className: 'agy-ms-prev-row', doc },
              h(
                'span',
                { className: 'agy-ms-prev-row-l', doc },
                p.showModelDots
                  ? h('span', { className: 'agy-ms-prev-dot', style: { '--prev-accent': secAccent }, 'aria-hidden': 'true', doc })
                  : null,
                h('span', { doc }, secondaryModel),
                !p.hideDefaultEffort
                  ? h('span', { className: 'agy-ms-prev-tier', style: { '--prev-accent': secAccent }, doc }, secTier)
                  : null
              ),
              createChevRightIcon(doc)
            ),
            showFxInPreview ? h('div', { className: 'agy-ms-prev-fx-host agy-ms-fx-shadow-host', doc }) : null,
            !p.showEffortBar && state.fxStudioTab !== 'capsule'
              ? h('div', { className: 'agy-ms-prev-hint', doc }, L('已在菜单中隐藏，此处仅作预览', 'Hidden in menu; preview only'))
              : null
          ),
          h(
            'div',
            { className: 'agy-ms-prev-pill', style: { '--prev-accent': activeAccent }, doc },
            p.showModelDots ? h('span', { className: 'agy-ms-prev-dot', 'aria-hidden': 'true', doc }) : null,
            h('span', { doc }, activeModel),
            h('span', { className: 'agy-ms-prev-effort', doc }, activeTier),
            createDownSmIcon(doc)
          )
        )
      )
    );
  }

  return {
    syncFxPreviewState,
    mountFxPreviewInto,
    detachBeforeRebuild,
    disposeFxPreview,
    renderCapsulePreview,
  };
}
