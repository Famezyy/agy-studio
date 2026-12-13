/**
 * Interactive Shadow DOM Live Preview Controller for AGY Studio Settings (Effort Bar + Orchestrator + Capsule Pill).
 */
import { h } from '../../shared/dom-kit.mjs';
import {
  PREVIEW_MODEL_LIST,
  PREVIEW_SAMPLE_GROUPS,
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
  let fx = null;
  const curModel = () => (PREVIEW_SAMPLE_GROUPS[state.fxPreviewModel] ? state.fxPreviewModel : 'Gemini 4 Neon');

  function disposeFxPreview() {
    if (!fx) return;
    try { fx.orch?.dispose?.(); } catch {}
    try { fx.bar?.setOpen?.(false); } catch {}
    try { fx.hostEl?.remove?.(); } catch {}
    fx = null;
  }

  function syncFxPreviewState() {
    if (!fx) return;
    const am = curModel();
    state.fxPreviewActiveModel = am;
    const grp = PREVIEW_SAMPLE_GROUPS[am];
    const sel = state.fxPreviewSelectedByModel[grp.name] || grp.items[0].label;
    const dict = (isZh() ? labelsByLang?.['zh-CN'] : labelsByLang?.en) || {};
    fx.bar?.refresh?.(grp, sel, null, dict.effortLevel || L('思考强度', 'Effort level'), dict.effortBarOptions || null);
    fx.bar?.setOpen?.(true);
    fx.orch?.setState?.({
      visible: true,
      disabled: false,
      ariaDisabled: false,
      checked: state.fxPreviewOrchOn,
      modelName: grp.name,
    });
    fx.orch?.setOpen?.(true);
  }

  function ensureFxPreview() {
    if (fx?.hostEl) return fx;
    if (typeof mountEffortBar !== 'function' || typeof mountOrchestratorSwitch !== 'function') return null;

    const ce = (t) => document.createElement(t);
    const hostEl = ce('div');
    hostEl.setAttribute('data-agy-fx-preview', '1');
    const shadow = hostEl.attachShadow({ mode: 'open' });

    const st = ce('style');
    st.textContent = [
      shadowCss || '',
      ':host { display: block; width: 100%; }',
      '.agy-fx-stage { display: flex; flex-direction: column; width: 100%; font-family: var(--font-sans, "Google Sans Flex", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif); }',
      '.agy-fx-stage > :is(.agy-effort, .dk-orch-slot) { contain: inline-size; }',
      '.agy-fx-stage .dk-orch-slot { margin: 4px 0 2px !important; padding: 0 !important; }',
      '.agy-fx-stage .dk-orch-slot[data-style="dock"] { margin: 4px 0 0 !important; }',
      '.agy-fx-stage .agy-effort { margin: 0 !important; }',
      '.agy-fx-stage .ces-ag-effort-row { width: 100%; }',
    ].join('\n');

    const stage = ce('div');
    stage.className = 'agy-fx-stage';

    const orch = mountOrchestratorSwitch(() => {
      state.fxPreviewOrchOn = !state.fxPreviewOrchOn;
      syncFxPreviewState();
    }, null);
    const bar = mountEffortBar(
      (label) => {
        state.fxPreviewSelectedByModel[state.fxPreviewActiveModel] = label;
        syncFxPreviewState();
        const pretty = extractPreviewTierName(label, '');
        if (pretty) {
          const c = getActiveContainer();
          const set = (sel, txt) => { const el = c?.querySelector(sel); if (el) el.textContent = txt; };
          set('.agy-ms-prev-pill .agy-ms-prev-effort', pretty);
          set('.agy-ms-prev-row.is-active .agy-ms-prev-tier', pretty);
          set('.agy-ms-preview-sub', `${state.fxPreviewActiveModel} · ${pretty}`);
        }
      },
      (info) => orch?.setContext?.(info?.baseName, info?.energy)
    );

    stage.append(orch.element, bar.element);
    shadow.append(st, stage);
    return (fx = { hostEl, shadow, orch, bar });
  }

  function mountFxPreviewInto(root, sel = '.agy-ms-prev-fx-host') {
    const slot = root?.querySelector(sel);
    if (!slot) { disposeFxPreview(); return; }
    const inst = ensureFxPreview();
    if (!inst) return;
    if (inst.hostEl.parentElement !== slot) slot.replaceChildren(inst.hostEl);
    syncFxPreviewState();
  }

  function detachBeforeRebuild(wantsFx) {
    if (wantsFx) fx?.hostEl?.parentElement?.removeChild(fx.hostEl);
    else disposeFxPreview();
  }

  function renderCapsulePreview(p, doc) {
    const el = (tag, attrs, ...children) => h(tag, attrs ? { ...attrs, doc } : { doc }, ...children);
    const div = (className, ...children) => el('div', { className }, ...children);
    const span = (className, ...children) => el('span', className ? { className } : null, ...children);
    const activeModel = curModel();
    const secondaryModel = activeModel === 'Claude Opus 5.5' ? 'Gemini 4 Neon' : 'Claude Opus 5.5';
    const activeAccent = dotColorSafe(activeModel);
    const tierOf = (model) => extractPreviewTierName(state.fxPreviewSelectedByModel[model], /\bneon\b/i.test(model) ? 'High' : 'Medium');
    const activeTier = tierOf(activeModel);
    const showFx = Boolean(p.showEffortBar || state.fxStudioTab !== 'capsule');

    const railBtns = PREVIEW_MODEL_LIST.map(([name, shortLbl]) =>
      el(
        'button',
        {
          type: 'button',
          className: 'agy-ms-model-chip',
          role: 'radio',
          'data-ms-fx-model': name,
          'aria-checked': activeModel === name ? 'true' : 'false',
          style: { '--sample-accent': dotColorSafe(name) },
        },
        el('span', { className: 'agy-ms-fx-sample-dot', 'aria-hidden': 'true' }),
        span('', shortLbl)
      )
    );

    const renderRow = (model, accent, tier, isActive) =>
      div(
        isActive ? 'agy-ms-prev-row is-active' : 'agy-ms-prev-row',
        span(
          'agy-ms-prev-row-l',
          p.showModelDots ? el('span', { className: 'agy-ms-prev-dot', style: { '--prev-accent': accent }, 'aria-hidden': 'true' }) : null,
          span('', model),
          !p.hideDefaultEffort ? el('span', { className: 'agy-ms-prev-tier', style: { '--prev-accent': accent } }, tier) : null,
          isActive && !p.hideModelTags ? span('agy-ms-prev-badge', L('新', 'New')) : null
        ),
        isActive ? createCheckSmIcon(doc) : createChevRightIcon(doc)
      );

    return div(
      'agy-ms-preview-stage',
      div('agy-ms-preview-hdr', span('agy-ms-preview-cap', L('实时预览', 'Live preview')), span('agy-ms-preview-sub', `${activeModel} · ${activeTier}`)),
      div(
        'agy-ms-studio-split',
        el('div', { className: 'agy-ms-model-rail', role: 'radiogroup', 'aria-label': L('预览模型', 'Preview model') }, railBtns),
        div(
          'agy-ms-prev-col',
          div(
            'agy-ms-prev-menu',
            renderRow(activeModel, activeAccent, activeTier, true),
            renderRow(secondaryModel, dotColorSafe(secondaryModel), tierOf(secondaryModel), false),
            showFx ? div('agy-ms-prev-fx-host agy-ms-fx-shadow-host') : null,
            !p.showEffortBar && state.fxStudioTab !== 'capsule'
              ? div('agy-ms-prev-hint', L('已在菜单中隐藏，此处仅作预览', 'Hidden in menu; preview only'))
              : null
          ),
          el(
            'div',
            { className: 'agy-ms-prev-pill', style: { '--prev-accent': activeAccent } },
            p.showModelDots ? el('span', { className: 'agy-ms-prev-dot', 'aria-hidden': 'true' }) : null,
            span('', activeModel),
            span('agy-ms-prev-effort', activeTier),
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
