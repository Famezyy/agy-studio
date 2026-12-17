import { setTimeout as delay } from 'node:timers/promises';
import { makeTempDir } from '../helpers/tmp.mjs';
import { withDomGlobals } from '../helpers/dom.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { dispatchRpc } from '../../core/daemon/rpc/dispatch.mjs';
import { resolveRpc } from '../../core/daemon/rpc/registry.mjs';
import { STYLE_FILES } from '../../studio/build.mjs';
import { OWN_HOST_IDS } from '../../desktop/core/dom.mjs';
import { BUILTIN_WALLPAPER_PRESETS, DEFAULT_WALLPAPERS_DIR, MAX_WALLPAPER_BYTES, clearAppearanceCache, clearCustomWallpaper, detectImageMagic, getAppearanceWallpaper, handleAppearanceRpc, uploadCustomWallpaper } from '../../core/daemon/services/appearance-service.mjs';
import { STATE_REGISTRY } from '../../core/daemon/services/state-gc.mjs';
import { APPEARANCE_BG_ID, APPEARANCE_BG_IMG_ID, APPEARANCE_BG_SCRIM_ID, applyAppearanceRootTokens, createAppearanceRuntime } from '../../desktop/modules/appearance.mjs';
import { APPEARANCE_RESET_PATCH } from '../../desktop/modules/settings/constants.mjs';
import { bindSettingsRootEvents, loadAppearancePresetsIfNeeded } from '../../desktop/modules/settings/events.mjs';
import { getAccentLabel, getAppearanceEntrySummary, getWallpaperLabel, renderL3AppearanceWallpaper } from '../../desktop/modules/settings/views-appearance.mjs';
import { getViewMeta, renderL2Appearance, renderSettingsViewBody } from '../../desktop/modules/settings/views.mjs';
import { APPEARANCE_ACCENT_IDS, APPEARANCE_RADIUS_SCALES, APPEARANCE_WALLPAPER_IDS, DEFAULT_STUDIO_PREFS, STUDIO_PREFS_ENUMS, sanitizeStudioPrefs } from '../../studio/shared/prefs-schema.mjs';
import { createRpcClient } from '../../studio/shared/rpc-client.mjs';
import { RPC_CONTRACT } from '../../studio/shared/rpc-contract.mjs';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

async function waitFor(predicate, timeoutMs = 200) { const deadline = Date.now() + timeoutMs; while (!predicate() && Date.now() < deadline) { await delay(5); } }

function makePngBuffer(size = 32) {
  const buf = Buffer.alloc(Math.max(12, size), 0x11);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  return buf;
}

function makeJpegBuffer(size = 32) {
  const buf = Buffer.alloc(Math.max(12, size), 0x22); Buffer.from([0xff, 0xd8, 0xff, 0xe0]).copy(buf, 0);
  buf[buf.length - 2] = 0xff; buf[buf.length - 1] = 0xd9;
  return buf;
}

function makeWebpBuffer(size = 32) {
  const buf = Buffer.alloc(Math.max(12, size), 0x33); buf.write('RIFF', 0, 'ascii'); buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WEBP', 8, 'ascii');
  return buf;
}

function makeMockStudioPrefs(initial = {}) {
  let current = sanitizeStudioPrefs(initial); const listeners = new Set(); const patches = [];
  return {
    get: () => current,
    patch: (delta, opts) => {
      patches.push({ delta, opts }); current = sanitizeStudioPrefs({ ...current, ...delta });
      for (const fn of listeners) fn(current);
      return current;
    },
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); }, getPatches: () => patches
  };
}

function checkFields(actual, expected) { for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, key); }

test('prefs-schema: appearance defaults, clamping (opacity/blur/dim), enum validation, and v3 migration', () => {
  checkFields(DEFAULT_STUDIO_PREFS, {
    appearanceWallpaper: 'none', appearanceWallpaperOpacity: 35, appearanceWallpaperBlur: 8, appearanceWallpaperDim: 35, appearanceRadiusScale: 'default',
    appearanceAccent: 'default'
  });
  assert.equal(APPEARANCE_WALLPAPER_IDS.length, 12);
  assert.deepEqual([...APPEARANCE_RADIUS_SCALES], ['compact', 'default', 'rounded']);
  assert.deepEqual([...APPEARANCE_ACCENT_IDS], ['default', 'terracotta', 'indigo', 'emerald', 'rose', 'amber', 'mono']);
  assert.equal(STUDIO_PREFS_ENUMS.appearanceWallpaper.size, 12);
  assert.equal(STUDIO_PREFS_ENUMS.appearanceRadiusScale.size, 3);
  assert.equal(STUDIO_PREFS_ENUMS.appearanceAccent.size, 7);
  const lowBound = sanitizeStudioPrefs({
    appearanceWallpaper: 'wp-01', appearanceWallpaperOpacity: 0, appearanceWallpaperBlur: 0, appearanceWallpaperDim: 0, appearanceRadiusScale: 'compact',
    appearanceAccent: 'terracotta'
  });
  checkFields(lowBound, {
    appearanceWallpaper: 'wp-01', appearanceWallpaperOpacity: 0, appearanceWallpaperBlur: 0, appearanceWallpaperDim: 0, appearanceRadiusScale: 'compact',
    appearanceAccent: 'terracotta'
  });
  const highClamp = sanitizeStudioPrefs({
    appearanceWallpaper: 'custom', appearanceWallpaperOpacity: 250, appearanceWallpaperBlur: 99, appearanceWallpaperDim: 100, appearanceRadiusScale: 'rounded',
    appearanceAccent: 'mono'
  });
  checkFields(highClamp, {
    appearanceWallpaper: 'custom', appearanceWallpaperOpacity: 100, appearanceWallpaperBlur: 32, appearanceWallpaperDim: 85, appearanceRadiusScale: 'rounded',
    appearanceAccent: 'mono'
  });
  const negAndFloat = sanitizeStudioPrefs({ appearanceWallpaperOpacity: -12, appearanceWallpaperBlur: 12.6, appearanceWallpaperDim: -1 });
  checkFields(negAndFloat, { appearanceWallpaperOpacity: 0, appearanceWallpaperBlur: 13, appearanceWallpaperDim: 0 });
  for (const badVal of [null, undefined, '', true, false, 'not-a-num', Number.NaN, Number.POSITIVE_INFINITY]) {
    const res = sanitizeStudioPrefs({
      appearanceWallpaper: '../etc/passwd', appearanceWallpaperOpacity: badVal, appearanceWallpaperBlur: badVal, appearanceWallpaperDim: badVal, appearanceRadiusScale: 'giant',
      appearanceAccent: 'neon-pink'
    });
    checkFields(res, {
      appearanceWallpaper: 'none', appearanceWallpaperOpacity: 35, appearanceWallpaperBlur: 8, appearanceWallpaperDim: 35, appearanceRadiusScale: 'default',
      appearanceAccent: 'default'
    });
  }
  const prefs = sanitizeStudioPrefs({ appearanceWallpaper: 'wp-10', appearanceAccent: 'indigo', appearanceWallpaperBlur: 20 });
  checkFields(prefs, {
    schemaVersion: 3, appearanceWallpaper: 'wp-10', appearanceAccent: 'indigo', appearanceWallpaperBlur: 20, appearanceWallpaperOpacity: 35, appearanceRadiusScale: 'default'
  });
});

test('appearance-service: curated presets wp-01..wp-10, magic-byte validation, atomic upload/replace, rejection & clear', async t => {
  const stateDir = makeTempDir('agy-appearance-svc-'); const emptyBuiltinDir = makeTempDir('agy-appearance-empty-');
  clearAppearanceCache();
  t.after(() => {
    clearAppearanceCache(); fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(emptyBuiltinDir, { recursive: true, force: true });
  });
  assert.equal(BUILTIN_WALLPAPER_PRESETS.length, 10);
  const allRes = getAppearanceWallpaper({ includeAllPresets: true }, { stateDir });
  checkFields(allRes, { ok: true, hasCustom: false, customDataUrl: '' }); assert.equal(allRes.presets.length, 10);
  for (let i = 1; i <= 10; i += 1) {
    const id = `wp-${String(i).padStart(2, '0')}`; const item = allRes.presets[i - 1]; assert.equal(item.id, id);
    assert.equal(item.available, true, `${id}.jpg must exist in ${DEFAULT_WALLPAPERS_DIR}`);
    assert.ok(item.bytes > 1000, `${id}.jpg must be non-empty`);
    assert.ok(item.dataUrl.startsWith('data:image/jpeg;base64,'), `${id} must return JPEG dataUrl`);
  }
  const singleWp = getAppearanceWallpaper({ id: 'wp-04' }, { stateDir });
  checkFields(singleWp, { ok: true, id: 'wp-04', mime: 'image/jpeg' });
  assert.ok(singleWp.dataUrl.startsWith('data:image/jpeg;base64,'));
  const noneRes = getAppearanceWallpaper({ id: 'none' }, { stateDir });
  checkFields(noneRes, { ok: true, id: 'none', dataUrl: '', hasCustom: false });
  const missingPreset = getAppearanceWallpaper({ id: 'wp-01' }, { stateDir, wallpapersDir: emptyBuiltinDir });
  assert.deepEqual(missingPreset, { ok: false, error: 'wallpaper_not_found', id: 'wp-01', found: false, hasCustom: false });
  for (const badId of ['wp-00', 'wp-11', '../package.json', 'wp-01.jpg', 'custom.png']) { assert.deepEqual(getAppearanceWallpaper({ id: badId }, { stateDir }), { ok: false, error: 'invalid_wallpaper_id' }); }
  const pngBuf = makePngBuffer(64); const jpgBuf = makeJpegBuffer(64); const webpBuf = makeWebpBuffer(64);
  assert.deepEqual(detectImageMagic(pngBuf), { ext: 'png', mime: 'image/png' });
  assert.deepEqual(detectImageMagic(jpgBuf), { ext: 'jpg', mime: 'image/jpeg' });
  assert.deepEqual(detectImageMagic(webpBuf), { ext: 'webp', mime: 'image/webp' });
  assert.equal(detectImageMagic(Buffer.from('<html><body>xss</body></html>')), null);
  assert.equal(detectImageMagic(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.equal(detectImageMagic(Buffer.from('GIF89a0123456789')), null);
  assert.equal(detectImageMagic(Buffer.from([0x89, 0x50, 0x4e, 0x47])), null);
  const largePngBuf = makePngBuffer(256 * 1024);
  const upPng = await uploadCustomWallpaper({ dataUrl: `data:image/png;base64,${largePngBuf.toString('base64')}` }, { stateDir });
  checkFields(upPng, { ok: true, ext: 'png', mime: 'image/png' }); assert.equal(upPng.bytes, largePngBuf.byteLength);
  assert.equal(upPng.hasCustom, true); assert.equal(typeof upPng.updatedAt, 'number');
  assert.equal('dataUrl' in upPng, false, 'upload response must not echo multi-MB dataUrl back over CDP');
  assert.ok(JSON.stringify(upPng).length < 512, 'upload response JSON must stay compact');
  const wpDir = path.join(stateDir, 'wallpapers'); assert.deepEqual(fs.readdirSync(wpDir), ['custom.png']);
  assert.deepEqual(fs.readFileSync(path.join(wpDir, 'custom.png')), largePngBuf);
  const upJpg = await uploadCustomWallpaper({ dataBase64: jpgBuf.toString('base64') }, { stateDir });
  checkFields(upJpg, { ok: true, ext: 'jpg', mime: 'image/jpeg' });
  assert.deepEqual(fs.readdirSync(wpDir), ['custom.jpg']);
  const upWebp = await uploadCustomWallpaper({ dataUrl: `data:image/webp;base64,${webpBuf.toString('base64')}` }, { stateDir });
  checkFields(upWebp, { ok: true, ext: 'webp', mime: 'image/webp' });
  assert.deepEqual(fs.readdirSync(wpDir), ['custom.webp']);
  const fetchedCustom = getAppearanceWallpaper({ id: 'custom' }, { stateDir });
  checkFields(fetchedCustom, { ok: true, hasCustom: true, mime: 'image/webp' });
  assert.equal(fetchedCustom.dataUrl, `data:image/webp;base64,${webpBuf.toString('base64')}`);
  const htmlB64 = Buffer.from('<!doctype html><script>alert(1)</script>').toString('base64');
  const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>').toString('base64');
  const gifB64 = Buffer.from('GIF89a0123456789abcdef').toString('base64');
  assert.deepEqual(await uploadCustomWallpaper({ dataUrl: `data:text/html;base64,${htmlB64}` }, { stateDir }), { ok: false, error: 'invalid_data_url' });
  assert.deepEqual(await uploadCustomWallpaper({ dataUrl: `data:image/svg+xml;base64,${svgB64}` }, { stateDir }), { ok: false, error: 'invalid_data_url' });
  assert.deepEqual(await uploadCustomWallpaper({ dataUrl: `data:image/png;base64,${htmlB64}` }, { stateDir }), { ok: false, error: 'unsupported_image_format' });
  assert.deepEqual(await uploadCustomWallpaper({ dataUrl: `data:image/webp;base64,${svgB64}` }, { stateDir }), { ok: false, error: 'unsupported_image_format' });
  assert.deepEqual(await uploadCustomWallpaper({ dataBase64: gifB64 }, { stateDir }), { ok: false, error: 'unsupported_image_format' });
  assert.deepEqual(await uploadCustomWallpaper({}, { stateDir }), { ok: false, error: 'empty_image' });
  assert.deepEqual(await uploadCustomWallpaper({ dataBase64: 'not*valid*base64!' }, { stateDir }), { ok: false, error: 'invalid_base64' });
  const oversizedBuf = makePngBuffer(MAX_WALLPAPER_BYTES + 1);
  const oversizedRes = await uploadCustomWallpaper({ dataBase64: oversizedBuf.toString('base64') }, { stateDir });
  assert.deepEqual(oversizedRes, { ok: false, error: 'image_too_large', maxBytes: MAX_WALLPAPER_BYTES });
  assert.deepEqual(fs.readdirSync(wpDir), ['custom.webp']);
  assert.deepEqual(fs.readFileSync(path.join(wpDir, 'custom.webp')), webpBuf);
  const cleared1 = await clearCustomWallpaper({ stateDir });
  assert.deepEqual(cleared1, { ok: true, cleared: true, hasCustom: false }); assert.deepEqual(fs.readdirSync(wpDir), []);
  const cleared2 = await clearCustomWallpaper({ stateDir });
  assert.deepEqual(cleared2, { ok: true, cleared: false, hasCustom: false });
  const afterClear = getAppearanceWallpaper({ id: 'custom' }, { stateDir });
  checkFields(afterClear, { ok: true, found: false, hasCustom: false, dataUrl: '' });
  const rpcGet = await handleAppearanceRpc('studio.appearance.get', { id: 'wp-01' }, { stateDir });
  assert.equal(rpcGet.ok, true); assert.equal(rpcGet.id, 'wp-01');
  const rpcUp = await handleAppearanceRpc('studio.appearance.upload', { dataBase64: pngBuf.toString('base64') }, { stateDir });
  assert.equal(rpcUp.ok, true); assert.equal(rpcUp.ext, 'png');
  const rpcClr = await handleAppearanceRpc('studio.appearance.clear', {}, { stateDir });
  assert.deepEqual(rpcClr, { ok: true, cleared: true, hasCustom: false });
  const rpcBad = await handleAppearanceRpc('studio.appearance.bogus', {}, { stateDir });
  assert.deepEqual(rpcBad, { ok: false, error: 'unknown_action', action: 'studio.appearance.bogus' });
});

test('appearance runtime: Pure-DOM mount/update/race-guard/preview/upload/clear/reset/dispose + dark accent contrast', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root">app</div></body></html>');
  const doc = dom.window.document; const rootEl = doc.documentElement; const studioPrefs = makeMockStudioPrefs();
  const pngUrl = `data:image/png;base64,${makePngBuffer(24).toString('base64')}`;
  const wp2Url = `data:image/jpeg;base64,${makeJpegBuffer(24).toString('base64')}`;
  const wp3Url = `data:image/jpeg;base64,${makeJpegBuffer(28).toString('base64')}`;
  const wp4Url = `data:image/jpeg;base64,${makeJpegBuffer(32).toString('base64')}`; let resolveWp3;
  const wp3Promise = new Promise(resolve => { resolveWp3 = resolve; }); const rpcCalls = [];
  const rpc = createRpcClient({
    call: async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'studio.appearance.get') {
        if (payload.includeAllPresets) { return { ok: true, hasCustom: false, customDataUrl: '', presets: [{ id: 'wp-02', dataUrl: wp2Url }] }; }
        if (payload.id === 'wp-02') return { ok: true, id: 'wp-02', dataUrl: wp2Url, hasCustom: false };
        if (payload.id === 'wp-03') return wp3Promise;
        if (payload.id === 'wp-04') return { ok: true, id: 'wp-04', dataUrl: wp4Url, hasCustom: false };
        return { ok: true, id: payload.id, dataUrl: '', hasCustom: false };
      }
      if (action === 'studio.appearance.upload') {
        return { ok: true, id: 'custom', ext: 'png', mime: 'image/png', bytes: 24, updatedAt: Date.now(), hasCustom: true };
      }
      if (action === 'studio.appearance.clear') { return { ok: true, cleared: true, hasCustom: false }; }
      return { ok: false, error: 'unknown_action' };
    }
  });
  try {
    applyAppearanceRootTokens(doc, { appearanceRadiusScale: 'compact', appearanceAccent: 'rose', appearanceWallpaperOpacity: 60, appearanceWallpaperBlur: 14, appearanceWallpaperDim: 50 });
    assert.equal(rootEl.getAttribute('data-agy-radius'), 'compact');
    assert.equal(rootEl.getAttribute('data-agy-accent'), 'rose');
    assert.equal(rootEl.style.getPropertyValue('--agy-wp-opacity'), '0.60');
    assert.equal(rootEl.style.getPropertyValue('--agy-wp-blur'), '14px');
    assert.equal(rootEl.style.getPropertyValue('--agy-wp-dim'), '0.50');
    const rt = createAppearanceRuntime({ studioPrefs, rpc, doc });
    assert.equal(rootEl.getAttribute('data-agy-wallpaper'), null);
    assert.equal(rootEl.getAttribute('data-agy-radius'), 'default');
    assert.equal(rootEl.getAttribute('data-agy-accent'), 'default');
    assert.equal(doc.getElementById(APPEARANCE_BG_ID), null);
    studioPrefs.patch({ appearanceWallpaper: 'wp-02', appearanceRadiusScale: 'rounded', appearanceAccent: 'emerald' });
    await delay(10); const host = doc.getElementById(APPEARANCE_BG_ID);
    const img = doc.getElementById(APPEARANCE_BG_IMG_ID); const scrim = doc.getElementById(APPEARANCE_BG_SCRIM_ID);
    assert.ok(host && img && scrim, 'wallpaper host, img, and scrim must mount');
    assert.equal(doc.body.firstChild, host, '#agy-appearance-bg must be body.firstChild');
    assert.equal(doc.body.firstElementChild, host, '#agy-appearance-bg must be body.firstElementChild');
    assert.equal(host.nextElementSibling, doc.getElementById('root'), '#agy-appearance-bg must mount strictly before #root');
    assert.equal(host.getAttribute('data-maga-own'), '1'); doc.body.appendChild(host);
    assert.notEqual(doc.body.firstElementChild, host); rt.apply();
    assert.equal(doc.body.firstElementChild, host, 'apply() must prepend #agy-appearance-bg back before #root');
    assert.equal(host.nextElementSibling, doc.getElementById('root')); assert.equal(img.getAttribute('src'), wp2Url);
    assert.equal(rootEl.getAttribute('data-agy-wallpaper'), 'on');
    assert.equal(rootEl.getAttribute('data-agy-radius'), 'rounded');
    assert.equal(rootEl.getAttribute('data-agy-accent'), 'emerald'); rootEl.setAttribute('data-ag-theme-mode', 'dark');
    studioPrefs.patch({ appearanceAccent: 'amber' }); assert.equal(rootEl.getAttribute('data-ag-theme-mode'), 'dark');
    assert.equal(rootEl.getAttribute('data-agy-accent'), 'amber');
    assert.equal(rootEl.getAttribute('data-agy-wallpaper'), 'on'); studioPrefs.patch({ appearanceWallpaper: 'wp-03' });
    studioPrefs.patch({ appearanceWallpaper: 'wp-04' }); await delay(10); assert.equal(img.getAttribute('src'), wp4Url);
    resolveWp3({ ok: true, id: 'wp-03', dataUrl: wp3Url, hasCustom: false }); await delay(10);
    assert.equal(img.getAttribute('src'), wp4Url, 'stale wp-03 response must not clobber active wp-04');
    rt.previewRange('appearanceWallpaperOpacity', 80); rt.previewRange('appearanceWallpaperBlur', 20);
    rt.previewRange('appearanceWallpaperDim', 999); assert.equal(rootEl.style.getPropertyValue('--agy-wp-opacity'), '0.80');
    assert.equal(rootEl.style.getPropertyValue('--agy-wp-blur'), '20px');
    assert.equal(rootEl.style.getPropertyValue('--agy-wp-dim'), '0.85');
    assert.equal(studioPrefs.get().appearanceWallpaperOpacity, 35); studioPrefs.patch({ appearanceWallpaper: 'custom' });
    await delay(10);
    const customGetCountBefore = rpcCalls.filter(c => c.action === 'studio.appearance.get' && c.payload?.id === 'custom').length;
    assert.equal(customGetCountBefore, 1, 'missing custom wallpaper must query daemon once');
    assert.equal(rootEl.getAttribute('data-agy-wallpaper'), null);
    for (let tick = 0; tick < 5; tick += 1) { rt.write(); rt.sync(); rt.apply(); }
    await delay(10);
    const customGetCountAfter = rpcCalls.filter(c => c.action === 'studio.appearance.get' && c.payload?.id === 'custom').length;
    assert.equal(customGetCountAfter, 1, 'subsequent 15s kernel ticks must NOT re-poll missing custom wallpaper');
    const upRes = await rt.uploadCustom(pngUrl, 'my.png'); assert.equal(upRes.ok, true);
    assert.equal(studioPrefs.get().appearanceWallpaper, 'custom'); assert.equal(rt.getCacheState().hasCustom, true);
    assert.equal(img.getAttribute('src'), pngUrl);
    assert.equal(rpcCalls.filter(c => c.action === 'studio.appearance.get' && c.payload?.id === 'custom').length, 1, 'uploadCustom must cache local dataUrl without an extra get RPC');
    const clrRes = await rt.clearCustom(); assert.equal(clrRes.ok, true);
    assert.equal(studioPrefs.get().appearanceWallpaper, 'none'); assert.equal(rt.getCacheState().hasCustom, false);
    assert.equal(rootEl.getAttribute('data-agy-wallpaper'), null); assert.equal(img.hasAttribute('src'), false);
    studioPrefs.patch({
      appearanceWallpaper: 'wp-02', appearanceWallpaperOpacity: 75, appearanceWallpaperBlur: 24, appearanceWallpaperDim: 60, appearanceRadiusScale: 'compact',
      appearanceAccent: 'indigo'
    });
    rt.resetAppearance();
    for (const [k, v] of Object.entries(APPEARANCE_RESET_PATCH)) { assert.equal(studioPrefs.get()[k], v, `resetAppearance must restore ${k}`); }
    assert.equal(rootEl.getAttribute('data-agy-wallpaper'), null);
    assert.equal(rootEl.getAttribute('data-agy-radius'), 'default');
    assert.equal(rootEl.getAttribute('data-agy-accent'), 'default'); rt.dispose();
    assert.equal(doc.getElementById(APPEARANCE_BG_ID), null); assert.equal(rootEl.getAttribute('data-agy-radius'), null);
    assert.equal(rootEl.getAttribute('data-agy-accent'), null);
    assert.equal(rootEl.style.getPropertyValue('--agy-wp-blur'), '');
  } finally { dom.window.close(); }
  assert.equal(OWN_HOST_IDS.has(APPEARANCE_BG_ID), true); assert.equal(OWN_HOST_IDS.has(APPEARANCE_BG_IMG_ID), true);
  assert.equal(OWN_HOST_IDS.has(APPEARANCE_BG_SCRIM_ID), true);
  assert.equal(STYLE_FILES.includes('appearance.css'), true);
  const tokens = fs.readFileSync(path.join(REPO, 'studio/styles/00-tokens.css'), 'utf8');
  const { window } = new JSDOM(`<style>${tokens}</style>`); const root = window.document.documentElement;
  root.dataset.agThemeMode = 'dark';
  const relLum = hex => {
    const n = parseInt(hex.slice(1), 16);
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const contrastRatio = (a, b) => { const [hi, lo] = [relLum(a), relLum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  for (const accent of APPEARANCE_ACCENT_IDS.filter(id => id !== 'default')) {
    root.dataset.agyAccent = accent; const style = window.getComputedStyle(root);
    const bgHex = style.getPropertyValue('--agy-accent').trim();
    const fgHex = style.getPropertyValue('--agy-accent-fg').trim(); assert.match(bgHex, /^#[0-9a-f]{6}$/i);
    assert.match(fgHex, /^#[0-9a-f]{6}$/i); const ratio = contrastRatio(bgHex, fgHex);
    assert.ok(ratio >= 4.5, `dark ${accent} contrast (${bgHex} vs ${fgHex} = ${ratio.toFixed(2)}:1) must be >= 4.5:1`);
  }
  window.close();
});

test('views-appearance + events: L2/L3 settings rendering, preset selection, live slider preview/commit, upload & reset', async t => {
  const dom = new JSDOM('<!doctype html><html><body><div id="settings-root"></div></body></html>');
  const { FileReader } = dom.window; withDomGlobals(t, { window: dom.window, FileReader });
  t.after(() => dom.window.close()); const doc = dom.window.document; const root = doc.getElementById('settings-root');
  const L = (_zh, en) => en; assert.equal(getViewMeta('appearance-wallpaper', L).title, 'Wallpaper Studio');
  assert.equal(getWallpaperLabel('none', L), 'Default Solid');
  assert.equal(getWallpaperLabel('wp-01', L), 'Starlight Neon'); assert.equal(getAccentLabel('emerald', L), 'Emerald');
  assert.equal(getAppearanceEntrySummary({ appearanceWallpaper: 'wp-02', appearanceAccent: 'rose', appearanceRadiusScale: 'default' }, L), 'Sakura Dusk · Rose');
  assert.equal(getAppearanceEntrySummary({ appearanceWallpaper: 'none', appearanceAccent: 'default', appearanceRadiusScale: 'rounded' }, L), 'Solid · Rounded');
  const l2Frag = renderL2Appearance(DEFAULT_STUDIO_PREFS, { modules: {}, cjkFontScale: '95' }, { L, doc });
  const l2Host = doc.createElement('div'); l2Host.appendChild(l2Frag);
  assert.ok(l2Host.querySelector('[data-ms-nav="appearance-wallpaper"]'), 'L2 Appearance must expose appearance-wallpaper drill row');
  assert.equal(l2Host.querySelectorAll('[data-ms-seg-key="appearanceRadiusScale"]').length, 3);
  assert.equal(l2Host.querySelectorAll('[data-ms-seg-key="appearanceAccent"]').length, 7);
  const studioPrefs = makeMockStudioPrefs({
    appearanceWallpaper: 'wp-01', appearanceWallpaperOpacity: 40, appearanceWallpaperBlur: 10, appearanceWallpaperDim: 30, appearanceRadiusScale: 'default',
    appearanceAccent: 'terracotta'
  });
  const fakeThumb = `data:image/jpeg;base64,${makeJpegBuffer(20).toString('base64')}`;
  const fakeCustom = `data:image/png;base64,${makePngBuffer(20).toString('base64')}`; const previewEvents = [];
  let resetCalls = 0; let clearCalls = 0; const uploadCalls = [];
  const cacheState = { thumbs: { 'wp-01': fakeThumb, custom: fakeCustom }, hasCustom: true, loaded: false, loading: false };
  const appearance = {
    getCacheState: () => ({ ...cacheState, thumbs: { ...cacheState.thumbs } }), getCachedDataUrl: id => cacheState.thumbs[id] || '',
    previewRange: (key, val) => previewEvents.push([key, val]),
    loadAllPresets: async () => { cacheState.loaded = true; cacheState.thumbs['wp-02'] = fakeThumb; return { ...cacheState, thumbs: { ...cacheState.thumbs } }; },
    uploadCustom: async (dataUrl, fileName) => {
      uploadCalls.push({ dataUrl, fileName }); cacheState.hasCustom = true; cacheState.thumbs.custom = dataUrl;
      studioPrefs.patch({ appearanceWallpaper: 'custom' }, { immediate: true });
      return { ok: true, id: 'custom', dataUrl, hasCustom: true };
    },
    clearCustom: async () => {
      clearCalls += 1; cacheState.hasCustom = false; delete cacheState.thumbs.custom;
      return { ok: true, cleared: true, hasCustom: false };
    },
    resetAppearance: () => { resetCalls += 1; studioPrefs.patch({ ...APPEARANCE_RESET_PATCH }, { immediate: true }); }
  };
  const state = {}; const toasts = []; let renders = 0; let activeView = 'appearance-wallpaper';
  const render = () => {
    renders += 1;
    root.replaceChildren(renderSettingsViewBody(activeView, { p: studioPrefs.get(), base: { modules: {}, cjkFontScale: '95' }, catalog: {}, state, viewCtx: { state, appearance, L, doc } }));
  };
  bindSettingsRootEvents(root, {
    studioPrefs, state, appearance, pushView: () => {}, popView: () => {}, closeDrawer: () => {}, renderActiveHost: () => render(),
    flashToast: (zh, en, tone = 'ok') => toasts.push({ zh, en, tone })
  });
  let loadedCb = 0;
  loadAppearancePresetsIfNeeded(state, 'appearance-wallpaper', appearance, () => { loadedCb += 1; }); await delay(10);
  assert.equal(loadedCb, 1); assert.equal(state.appearanceCache?.loaded, true); render();
  assert.equal(root.querySelectorAll('[data-ms-wp]').length, 12);
  assert.equal(root.querySelectorAll('input[data-ms-ap-range]').length, 3);
  assert.ok(root.querySelector('[data-ap-preview="1"]'));
  assert.ok(root.querySelector('[data-ms-action="appearance-clear-custom"]'));
  assert.equal(root.querySelectorAll('[data-ms-action="appearance-reset"]').length, 1, 'only one Reset button must render');
  root.querySelector('[data-ms-wp="wp-05"]').click(); assert.equal(studioPrefs.get().appearanceWallpaper, 'wp-05');
  assert.equal(toasts.at(-1)?.en, '✓ Wallpaper updated');
  const blurInput = root.querySelector('input[data-ms-ap-range="appearanceWallpaperBlur"]');
  const blurVal = root.querySelector('[data-ms-ap-val="appearanceWallpaperBlur"]');
  const previewEl = root.querySelector('[data-ap-preview="1"]'); blurInput.value = '18';
  blurInput.dispatchEvent(new dom.window.Event('input', { bubbles: true })); assert.equal(blurVal.textContent, '18px');
  assert.equal(previewEl.style.getPropertyValue('--agy-ap-pv-blur'), '18px');
  assert.deepEqual(previewEvents.at(-1), ['appearanceWallpaperBlur', 18]);
  assert.equal(studioPrefs.get().appearanceWallpaperBlur, 10, 'input event must not commit prefs before change');
  blurInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.equal(studioPrefs.get().appearanceWallpaperBlur, 18);
  activeView = 'appearance'; render();
  assert.equal(root.querySelectorAll('[data-ms-seg-key="appearanceRadiusScale"]').length, 3);
  assert.equal(root.querySelectorAll('[data-ms-seg-key="appearanceAccent"]').length, 7);
  root.querySelector('[data-ms-seg-key="appearanceRadiusScale"][data-ms-seg-val="rounded"]').click();
  root.querySelector('[data-ms-seg-key="appearanceAccent"][data-ms-seg-val="indigo"]').click(); await delay(10);
  assert.equal(studioPrefs.get().appearanceRadiusScale, 'rounded');
  assert.equal(studioPrefs.get().appearanceAccent, 'indigo');
  activeView = 'appearance-wallpaper'; render();
  const fileInput = root.querySelector('input[data-ms-ap-file]');
  const triggerFileChange = async fileObj => {
    Object.defineProperty(fileInput, 'files', { value: [fileObj], configurable: true });
    fileInput.dispatchEvent(new dom.window.Event('change', { bubbles: true })); await delay(15);
  };
  await triggerFileChange({ name: 'huge.png', size: MAX_WALLPAPER_BYTES + 10, type: 'image/png' });
  assert.equal(toasts.at(-1)?.tone, 'error'); assert.equal(uploadCalls.length, 0);
  await triggerFileChange({ name: 'bad.svg', size: 128, type: 'image/svg+xml' });
  assert.equal(toasts.at(-1)?.tone, 'error'); assert.equal(uploadCalls.length, 0);
  const pngFile = new dom.window.File([makePngBuffer(32)], 'desk.png', { type: 'image/png' });
  await triggerFileChange(pngFile); await waitFor(() => uploadCalls.length === 1); assert.equal(uploadCalls.length, 1);
  assert.equal(uploadCalls[0].fileName, 'desk.png');
  assert.ok(uploadCalls[0].dataUrl.startsWith('data:image/png;base64,'));
  assert.equal(studioPrefs.get().appearanceWallpaper, 'custom');
  root.querySelector('[data-ms-action="appearance-clear-custom"]').click(); await delay(10); assert.equal(clearCalls, 1);
  assert.equal(studioPrefs.get().appearanceWallpaper, 'none'); const rendersBeforeReset = renders;
  root.querySelector('[data-ms-action="appearance-reset"]').click(); await delay(10); assert.equal(resetCalls, 1);
  assert.ok(renders > rendersBeforeReset);
  for (const [k, v] of Object.entries(APPEARANCE_RESET_PATCH)) { assert.equal(studioPrefs.get()[k], v); }
  const resetFrag = renderL3AppearanceWallpaper(studioPrefs.get(), { state, appearance, L, doc });
  const resetWrap = doc.createElement('div'); resetWrap.appendChild(resetFrag);
  assert.equal(resetWrap.querySelectorAll('[data-ms-wp]').length, 11, 'none + 10 presets when hasCustom is false');
  assert.equal(resetWrap.querySelector('[data-ms-action="appearance-clear-custom"]'), null);
});

test('RPC contract, typed client, state-gc registry, and studio domain dispatcher wire studio.appearance.{get,upload,clear}', async () => {
  assert.deepEqual(RPC_CONTRACT['studio.appearance.get'], { timeoutMs: 8000 });
  assert.deepEqual(RPC_CONTRACT['studio.appearance.upload'], { timeoutMs: 15000 });
  assert.deepEqual(RPC_CONTRACT['studio.appearance.clear'], { timeoutMs: 5000 }); const seenCalls = [];
  const client = createRpcClient({ call: async (action, payload, timeoutMs) => { seenCalls.push({ action, payload, timeoutMs }); return { ok: true, action }; } });
  await client.studio.appearance.get({ id: 'wp-01' });
  await client.studio.appearance.upload({ dataUrl: 'data:image/png;base64,AAAA' });
  await client.studio.appearance.clear({});
  assert.deepEqual(seenCalls, [
    { action: 'studio.appearance.get', payload: { id: 'wp-01' }, timeoutMs: 8000 },
    { action: 'studio.appearance.upload', payload: { dataUrl: 'data:image/png;base64,AAAA' }, timeoutMs: 15000 },
    { action: 'studio.appearance.clear', payload: {}, timeoutMs: 5000 }
  ]);
  for (const name of ['studio.appearance.get', 'studio.appearance.upload', 'studio.appearance.clear']) {
    const entry = resolveRpc(name); assert.ok(entry, `${name} must be registered in RPC registry`);
    assert.equal(entry.canonicalName, name);
  }
  const wpRes = await dispatchRpc({ reqId: 'ap-get-1', action: 'studio.appearance.get', payload: { id: 'wp-01' } });
  assert.equal(wpRes.reqId, 'ap-get-1'); assert.equal(wpRes.result.ok, true); assert.equal(wpRes.result.id, 'wp-01');
  assert.ok(wpRes.result.dataUrl.startsWith('data:image/jpeg;base64,'));
  const badIdRes = await dispatchRpc({ reqId: 'ap-get-bad', action: 'studio.appearance.get', payload: { id: '../evil' } });
  assert.deepEqual(badIdRes, { reqId: 'ap-get-bad', result: { ok: false, error: 'invalid_wallpaper_id' } });
  const badUploadRes = await dispatchRpc({ reqId: 'ap-up-bad', action: 'studio.appearance.upload', payload: { dataUrl: 'data:text/html;base64,PGgxPmhpPC9oMT4=' } });
  assert.deepEqual(badUploadRes, { reqId: 'ap-up-bad', result: { ok: false, error: 'invalid_data_url' } });
  const wpState = STATE_REGISTRY.find(entry => entry.name === 'wallpapers');
  assert.ok(wpState, 'STATE_REGISTRY must declare wallpapers dir');
  checkFields(wpState, { kind: 'dir', status: 'active', owner: 'core/daemon/services/appearance-service.mjs' });
});

test('v3 polish: preset mode/tone propagation, adaptive contrast scrim', async t => {
  const stateDir = makeTempDir('agy-ap-v3-tone-'); clearAppearanceCache();
  t.after(() => { clearAppearanceCache(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  assert.equal(getAppearanceWallpaper({ id: 'wp-01' }, { stateDir }).mode, 'dark');
  assert.equal(getAppearanceWallpaper({ id: 'wp-02' }, { stateDir }).mode, 'both');
  assert.equal(getAppearanceWallpaper({ id: 'wp-04' }, { stateDir }).mode, 'light');
  assert.equal(getAppearanceWallpaper({ id: 'wp-07' }, { stateDir }).mode, 'light');
  const allPresets = getAppearanceWallpaper({ includeAllPresets: true }, { stateDir });
  assert.equal(allPresets.presets.every(p => ['dark', 'light', 'both'].includes(p.mode)), true);
  const dom = new JSDOM('<!doctype html><html><body><div id="root">app</div></body></html>');
  const doc = dom.window.document; const rootEl = doc.documentElement; const studioPrefs = makeMockStudioPrefs();
  const imgUrl = `data:image/jpeg;base64,${makeJpegBuffer(24).toString('base64')}`;
  const customPng = `data:image/png;base64,${makePngBuffer(24).toString('base64')}`;
  const rpc = createRpcClient({
    call: async (action, payload) => {
      if (action === 'studio.appearance.get') {
        if (payload.id === 'wp-04') return { ok: true, id: 'wp-04', mode: 'light', dataUrl: imgUrl, hasCustom: false };
        if (payload.id === 'wp-01') return { ok: true, id: 'wp-01', mode: 'dark', dataUrl: imgUrl, hasCustom: false };
        if (payload.id === 'wp-02') return { ok: true, id: 'wp-02', mode: 'both', dataUrl: imgUrl, hasCustom: false };
      }
      if (action === 'studio.appearance.upload') { return { ok: true, id: 'custom', ext: 'png', mime: 'image/png', bytes: 24, updatedAt: Date.now(), hasCustom: true }; }
      if (action === 'studio.appearance.clear') return { ok: true, cleared: true, hasCustom: false };
      return { ok: false, error: 'unknown' };
    }
  });
  try {
    const rt = createAppearanceRuntime({ studioPrefs, rpc, doc });
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), null); studioPrefs.patch({ appearanceWallpaper: 'wp-04' });
    await delay(10); assert.equal(rootEl.getAttribute('data-agy-wp-tone'), 'light');
    studioPrefs.patch({ appearanceWallpaper: 'wp-01' }); await delay(10);
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), 'dark'); studioPrefs.patch({ appearanceWallpaper: 'wp-02' });
    await delay(10); assert.equal(rootEl.getAttribute('data-agy-wp-tone'), 'both');
    await rt.uploadCustom(customPng, 'desk.png'); assert.equal(rootEl.getAttribute('data-agy-wallpaper'), 'on');
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), null, 'custom wallpaper must clear data-agy-wp-tone');
    studioPrefs.patch({ appearanceWallpaper: 'wp-04' }); await delay(10);
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), 'light'); studioPrefs.patch({ appearanceWallpaper: 'none' });
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), null, 'none wallpaper must remove data-agy-wp-tone');
    studioPrefs.patch({ appearanceWallpaper: 'wp-01' }); await delay(10);
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), 'dark'); rt.dispose();
    assert.equal(rootEl.getAttribute('data-agy-wp-tone'), null, 'dispose must remove data-agy-wp-tone');
  } finally { dom.window.close(); }
});

test('v3 polish: drag-and-drop upload, non-image drop rejection, scoped clipboard paste & radiogroup keyboard nav', async t => {
  const dom = new JSDOM('<!doctype html><html><body><aside id="agy-maga-settings-drawer" data-open="1"><div id="agy-maga-settings-root"></div></aside><input id="unrelated-input" type="text" /></body></html>');
  const { FileReader } = dom.window; withDomGlobals(t, { window: dom.window, FileReader });
  t.after(() => dom.window.close()); const doc = dom.window.document;
  const drawer = doc.getElementById('agy-maga-settings-drawer');
  const root = doc.getElementById('agy-maga-settings-root'); const unrelatedInput = doc.getElementById('unrelated-input');
  const L = (_zh, en) => en;
  const studioPrefs = makeMockStudioPrefs({ appearanceWallpaper: 'wp-01', appearanceRadiusScale: 'default', appearanceAccent: 'default' });
  const uploadCalls = []; const cacheState = { thumbs: {}, hasCustom: false, loaded: true, loading: false };
  const appearance = {
    getCacheState: () => ({ ...cacheState, thumbs: { ...cacheState.thumbs } }), getCachedDataUrl: id => cacheState.thumbs[id] || '',
    uploadCustom: async (dataUrl, fileName) => {
      uploadCalls.push({ dataUrl, fileName }); cacheState.hasCustom = true; cacheState.thumbs.custom = dataUrl;
      studioPrefs.patch({ appearanceWallpaper: 'custom' }, { immediate: true });
      return { ok: true, id: 'custom', dataUrl, hasCustom: true };
    }
  };
  const state = {}; const toasts = []; let activeView = 'appearance-wallpaper';
  const render = () => {
    root.replaceChildren(renderSettingsViewBody(activeView, { p: studioPrefs.get(), base: { modules: {}, cjkFontScale: '95' }, catalog: {}, state, viewCtx: { state, appearance, L, doc } }));
  };
  studioPrefs.subscribe(() => render());
  const disposeEvents = bindSettingsRootEvents(root, {
    studioPrefs, state, appearance, pushView: () => {}, popView: () => {}, closeDrawer: () => {}, renderActiveHost: () => render(),
    flashToast: (zh, en, tone = 'ok') => toasts.push({ zh, en, tone })
  });
  render();
  assert.equal(root.querySelector('[data-ap-drop-hint]')?.textContent, 'Drop / Paste image');
  const zhFrag = renderL3AppearanceWallpaper(studioPrefs.get(), { state, appearance, L: zh => zh, doc });
  const zhWrap = doc.createElement('div'); zhWrap.appendChild(zhFrag);
  assert.equal(zhWrap.querySelector('[data-ap-drop-hint]')?.textContent, '拖拽 / 粘贴图片');
  const preview = root.querySelector('.agy-ap-preview'); const previewCard = root.querySelector('.agy-ap-preview-card');
  preview.dispatchEvent(new dom.window.Event('dragenter', { bubbles: true, cancelable: true }));
  assert.equal(preview.classList.contains('agy-ap-drop-active'), true);
  const innerLeave = new dom.window.Event('dragleave', { bubbles: true, cancelable: true });
  Object.defineProperty(innerLeave, 'relatedTarget', { value: previewCard }); preview.dispatchEvent(innerLeave);
  assert.equal(preview.classList.contains('agy-ap-drop-active'), true, 'moving into child must not clear drop highlight');
  preview.dispatchEvent(new dom.window.Event('dragleave', { bubbles: true, cancelable: true }));
  assert.equal(preview.classList.contains('agy-ap-drop-active'), false); const grid = root.querySelector('.agy-ap-grid');
  grid.dispatchEvent(new dom.window.Event('dragover', { bubbles: true, cancelable: true }));
  assert.equal(grid.classList.contains('agy-ap-drop-active'), true);
  const badDrop = new dom.window.Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(badDrop, 'dataTransfer', { value: { files: [new dom.window.File(['hello'], 'notes.txt', { type: 'text/plain' })] } });
  grid.dispatchEvent(badDrop); await delay(15); assert.equal(grid.classList.contains('agy-ap-drop-active'), false);
  assert.equal(uploadCalls.length, 0); assert.equal(toasts.at(-1)?.tone, 'error');
  const emptyDrop = new dom.window.Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(emptyDrop, 'dataTransfer', { value: { files: [], items: [{ kind: 'string', type: 'text/plain' }] } });
  preview.dispatchEvent(emptyDrop); await delay(15); assert.equal(uploadCalls.length, 0);
  assert.equal(toasts.at(-1)?.tone, 'error');
  const goodDrop = new dom.window.Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(goodDrop, 'dataTransfer', { value: { files: [new dom.window.File([makePngBuffer(32)], 'drop.png', { type: 'image/png' })] } });
  preview.dispatchEvent(goodDrop); await waitFor(() => uploadCalls.length === 1); assert.equal(uploadCalls.length, 1);
  assert.equal(uploadCalls[0].fileName, 'drop.png');
  assert.ok(uploadCalls[0].dataUrl.startsWith('data:image/png;base64,'));
  assert.equal(studioPrefs.get().appearanceWallpaper, 'custom');
  const dispatchPaste = (target, clipboardData) => {
    const ev = new dom.window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clipboardData', { value: clipboardData }); target.dispatchEvent(ev);
    return ev;
  };
  const webpBlob = new dom.window.Blob([makeWebpBuffer(32)], { type: 'image/webp' });
  const pasteOk = dispatchPaste(doc.body, { items: [{ kind: 'file', type: 'image/webp', getAsFile: () => webpBlob }] });
  await waitFor(() => uploadCalls.length === 2); assert.equal(pasteOk.defaultPrevented, true);
  assert.equal(uploadCalls.length, 2); assert.ok(uploadCalls[1].dataUrl.startsWith('data:image/webp;base64,'));
  const toastCountBeforeText = toasts.length;
  const textPaste = dispatchPaste(doc.body, { files: [], items: [{ kind: 'string', type: 'text/plain' }] });
  assert.equal(textPaste.defaultPrevented, false); assert.equal(toasts.length, toastCountBeforeText);
  unrelatedInput.focus();
  const inputPaste = dispatchPaste(unrelatedInput, { files: [new dom.window.File([makePngBuffer(24)], 'in.png', { type: 'image/png' })] });
  await delay(15); assert.equal(inputPaste.defaultPrevented, false); assert.equal(uploadCalls.length, 2);
  unrelatedInput.blur(); drawer.removeAttribute('data-open');
  const closedPaste = dispatchPaste(doc.body, { files: [new dom.window.File([makePngBuffer(24)], 'closed.png', { type: 'image/png' })] });
  await delay(15); assert.equal(closedPaste.defaultPrevented, false); assert.equal(uploadCalls.length, 2);
  drawer.setAttribute('data-open', '1');
  const pressKey = (el, key) => {
    el.focus();
    const ev = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }); el.dispatchEvent(ev);
    return ev;
  };
  pressKey(root.querySelector('[data-ms-wp="custom"]'), 'ArrowRight');
  assert.equal(studioPrefs.get().appearanceWallpaper, 'wp-01');
  assert.equal(doc.activeElement?.getAttribute('data-ms-wp'), 'wp-01'); pressKey(doc.activeElement, 'Home');
  assert.equal(studioPrefs.get().appearanceWallpaper, 'none');
  assert.equal(doc.activeElement?.getAttribute('data-ms-wp'), 'none'); pressKey(doc.activeElement, 'ArrowLeft');
  assert.equal(studioPrefs.get().appearanceWallpaper, 'wp-10');
  assert.equal(doc.activeElement?.getAttribute('data-ms-wp'), 'wp-10'); pressKey(doc.activeElement, 'ArrowDown');
  assert.equal(studioPrefs.get().appearanceWallpaper, 'none', 'ArrowDown from last tile wraps to first');
  assert.equal(doc.activeElement?.getAttribute('data-ms-wp'), 'none'); pressKey(doc.activeElement, 'End');
  assert.equal(studioPrefs.get().appearanceWallpaper, 'wp-10');
  assert.equal(doc.activeElement?.getAttribute('data-ms-wp'), 'wp-10');
  activeView = 'appearance'; render();
  pressKey(root.querySelector('[data-ms-seg-key="appearanceRadiusScale"][data-ms-seg-val="default"]'), 'ArrowRight');
  assert.equal(studioPrefs.get().appearanceRadiusScale, 'rounded');
  assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'rounded'); pressKey(doc.activeElement, 'ArrowRight');
  assert.equal(studioPrefs.get().appearanceRadiusScale, 'compact');
  assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'compact'); pressKey(doc.activeElement, 'ArrowUp');
  assert.equal(studioPrefs.get().appearanceRadiusScale, 'rounded');
  assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'rounded');
  pressKey(root.querySelector('[data-ms-seg-key="appearanceAccent"][data-ms-seg-val="default"]'), 'ArrowRight');
  assert.equal(studioPrefs.get().appearanceAccent, 'terracotta');
  assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'terracotta'); pressKey(doc.activeElement, 'End');
  assert.equal(studioPrefs.get().appearanceAccent, 'mono');
  assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'mono'); pressKey(doc.activeElement, 'Home');
  assert.equal(studioPrefs.get().appearanceAccent, 'default');
  assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'default'); disposeEvents();
  const afterDispose = dispatchPaste(doc.body, { files: [new dom.window.File([makePngBuffer(24)], 'after.png', { type: 'image/png' })] });
  await delay(15); assert.equal(afterDispose.defaultPrevented, false); assert.equal(uploadCalls.length, 2);
});
