import test from 'node:test';
import assert from 'node:assert/strict';
import { motionThemes } from '../../vendor/agy-capsule/motion_themes.mjs';
import { GEMINI_PALETTES } from '../../vendor/agy-capsule/theme_palettes.mjs';
import { createModelApi } from '../../desktop/core/model-api.mjs';
import { shortenModelName } from '../../desktop/modules/capsule-picker.mjs';
import { PREVIEW_MODEL_LIST, PREVIEW_SAMPLE_GROUPS } from '../../desktop/modules/settings/constants.mjs';
import { getHostExecutorSummary } from '../../desktop/modules/settings/views-models.mjs';

function makeCanvasMock({ minimal = false } = {}) {
  const calls = [];
  const grad = () => ({ addColorStop() {} });
  const ctx = {
    globalCompositeOperation: 'source-over',
    globalAlpha: 1,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    save() { calls.push('save'); },
    restore() { calls.push('restore'); },
    clearRect() { calls.push('clearRect'); },
    fillRect() { calls.push('fillRect'); },
    rect() { calls.push('rect'); },
    clip() { calls.push('clip'); },
    beginPath() { calls.push('beginPath'); },
    closePath() { calls.push('closePath'); },
    moveTo() { calls.push('moveTo'); },
    lineTo() { calls.push('lineTo'); },
    quadraticCurveTo() { calls.push('quadraticCurveTo'); },
    arc(...args) { calls.push(['arc', args]); },
    stroke() { calls.push('stroke'); },
    fill() { calls.push('fill'); },
    createLinearGradient() { calls.push('createLinearGradient'); return grad(); },
  };
  if (!minimal) {
    ctx.createRadialGradient = () => { calls.push('createRadialGradient'); return grad(); };
    ctx.ellipse = (...args) => { calls.push(['ellipse', args]); };
  }
  return { ctx, calls };
}

test('classifyModel, resolvePalette, dotColorFor, and speedForElement recognize Helium', () => {
  const mt = motionThemes();
  assert.deepEqual(mt.classifyModel('Gemini Helium'), { family: 'gemini', element: 'helium' });
  assert.deepEqual(mt.classifyModel('Gemini Helium (XHigh)'), { family: 'gemini', element: 'helium' });
  assert.deepEqual(mt.classifyModel('Orchestrator → Gemini Helium'), { family: 'gemini', element: 'helium' });

  const pal = mt.resolvePalette('Gemini Helium');
  assert.equal(pal, GEMINI_PALETTES.helium);
  assert.equal(pal, mt.GEMINI_PALETTES.helium);
  assert.equal(pal.accent, '#f4c152');
  assert.equal(mt.dotColorFor('Gemini Helium'), '#f4c152');

  const heSpeed = mt.speedForElement(mt.GEMINI_PALETTES.helium, 0.5);
  assert.equal(heSpeed, 0.56 + 0.5 * 1.48);
  assert.notEqual(heSpeed, mt.speedForElement(mt.GEMINI_PALETTES.flash, 0.5));
  assert.notEqual(heSpeed, mt.speedForElement(mt.GEMINI_PALETTES.hydrogen, 0.5));
});

test('paintGeminiSlider renders Helium across physical, ribbon, and nebula on full and minimal mocks', () => {
  const mt = motionThemes();
  const pal = mt.GEMINI_PALETTES.helium;

  for (const theme of ['physical', 'ribbon', 'nebula']) {
    const full = makeCanvasMock({ minimal: false });
    assert.doesNotThrow(() => {
      mt.paintGeminiSlider(full.ctx, pal, theme, 220, 22, 1.8, 2.4, 0.85, { glass: true });
    });
    const fullArcs = full.calls.filter((c) => Array.isArray(c) && c[0] === 'arc');
    const fullStrokes = full.calls.filter((c) => c === 'stroke');
    assert.ok(fullArcs.length > 0, `full mock (${theme}) should draw arcs`);
    assert.ok(fullStrokes.length > 0, `full mock (${theme}) should stroke paths`);
    if (theme === 'physical') {
      const crescentArcs = fullArcs.filter(([, args]) => Math.abs((args[4] - args[3]) - Math.PI * 1.15) < 1e-6);
      assert.ok(crescentArcs.length > 0, 'physical mode should render quantized vortex crescent arcs');
      assert.ok(full.calls.includes('createRadialGradient'), 'physical mode should paint corona caustics');
    }

    const minimal = makeCanvasMock({ minimal: true });
    assert.doesNotThrow(() => {
      mt.paintGeminiSlider(minimal.ctx, pal, theme, 220, 22, 1.8, 2.4, 0.85, { glass: true });
    });
    const minArcs = minimal.calls.filter((c) => Array.isArray(c) && c[0] === 'arc');
    const minStrokes = minimal.calls.filter((c) => c === 'stroke');
    assert.ok(minArcs.length > 0, `minimal mock (${theme}) should draw arcs`);
    assert.ok(minStrokes.length > 0, `minimal mock (${theme}) should stroke paths`);
  }
});

test('paintOrchestrator3D chamber renders Helium 3D precessing vortex rings and streamlines', () => {
  const mt = motionThemes();
  const pal = mt.GEMINI_PALETTES.helium;
  const full = makeCanvasMock({ minimal: false });
  assert.doesNotThrow(() => {
    mt.paintOrchestrator3D(full.ctx, {
      w: 220,
      h: 28,
      engineKey: 'chamber',
      elementId: 'helium',
      primaryPal: pal,
      reach: 1,
      bgReveal: 1,
      oPhase: 1.2,
      clock: 3.1,
      energy: 0.9,
      motion: 'full',
    });
  });
  const ellipses = full.calls.filter((c) => Array.isArray(c) && c[0] === 'ellipse');
  const lineTos = full.calls.filter((c) => c === 'lineTo');
  const strokes = full.calls.filter((c) => c === 'stroke');
  assert.ok(ellipses.length >= 12, 'chamber should draw back and front halves of 6 Helium vortex rings');
  assert.ok(lineTos.length >= 48, 'chamber should draw twin laminar superfluid filaments');
  assert.ok(strokes.length >= 16, 'chamber should stroke rings and filaments');

  const minimal = makeCanvasMock({ minimal: true });
  assert.doesNotThrow(() => {
    mt.paintOrchestrator3D(minimal.ctx, {
      w: 220,
      h: 28,
      engineKey: 'chamber',
      elementId: 'helium',
      primaryPal: pal,
      reach: 1,
      bgReveal: 1,
      oPhase: 1.2,
      clock: 3.1,
      energy: 0.9,
      motion: 'full',
    });
  });
  const fallbackArcs = minimal.calls.filter((c) => Array.isArray(c) && c[0] === 'arc');
  assert.ok(fallbackArcs.length >= 12, 'minimal mock without ellipse should fall back to arc for vortex rings');
});

test('desktop model wiring supports Gemini Helium across naming, ranking, and preview catalog', () => {
  assert.equal(shortenModelName('Gemini Helium'), 'Helium');
  assert.equal(shortenModelName('Gemini 4 Neon'), 'Neon');
  assert.equal(shortenModelName('Gemini'), 'Gemini');

  const api = createModelApi({ state: { disposed: false } });
  assert.equal(api.modelCoreRank('Gemini 4 Carbon'), 0);
  assert.equal(api.modelCoreRank('Gemini 4 Neon'), 1);
  assert.equal(api.modelCoreRank('Gemini Helium'), 2);
  assert.equal(api.modelCoreRank('Gemini 4 Argon'), 3);
  assert.equal(api.modelCoreRank('Gemini 4 Hydrogen'), 4);
  assert.equal(api.modelCoreRank('Gemini Flash'), 5);
  assert.equal(api.modelCoreRank('Claude Opus 5.5'), 10);

  assert.equal(
    getHostExecutorSummary({ executors: [{ value: 42, label: 'Gemini Helium (High)' }] }, 42, (zh, en) => en),
    'Helium (High)',
  );

  const names = PREVIEW_MODEL_LIST.map(([name]) => name);
  assert.ok(names.includes('Gemini Helium'));
  assert.equal(names.indexOf('Gemini Helium'), names.indexOf('Gemini 4 Carbon') + 1);
  assert.deepEqual(
    PREVIEW_SAMPLE_GROUPS['Gemini Helium'].items.map((it) => it.tier),
    ['Low', 'Medium', 'High', 'XHigh'],
  );
  assert.deepEqual(
    PREVIEW_SAMPLE_GROUPS['Gemini 4 Hydrogen'].items.map((it) => it.tier),
    ['Low', 'Medium', 'High', 'XHigh'],
  );
  assert.deepEqual(
    PREVIEW_SAMPLE_GROUPS['Gemini 4 Carbon'].items.map((it) => it.tier),
    ['Low', 'Medium', 'High'],
  );
});
