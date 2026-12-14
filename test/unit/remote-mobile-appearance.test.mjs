import test from 'node:test';
import assert, { equal, deepEqual, match, ok as check } from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { STORAGE_KEYS, applyLiquidGlassPref, readInitialAppearancePrefs, saveComposerFooterVis } from '../../remote/pwa/src/mobile-enhancements.mjs';
import { createMoreMenuController } from '../../remote/pwa/src/more-menu.mjs';
import { renderMobileMoreMenu } from '../../remote/pwa/src/studio-panel.mjs';
import {
  BUILTIN_WALLPAPERS, VISUAL_THEME_PACKS, WALLPAPER_STORAGE_KEYS, applyAppearanceTuning, applyBrightnessPrefs, applyLiquidGlassLevel, applyProjectGapPref, applyWallpaperPrefs,
  backfillCustomThemes, deleteCustomTheme, formatBrightnessDelta, formatCustomThemeDesc, getVisualThemePack, matchCustomTheme, matchVisualThemePack, normalizeBrightnessDarkOnly,
  normalizeBrightnessDelta, normalizeBrightnessFixed, normalizeBrightnessMode, normalizeComposerFooter, normalizeLayoutPref, normalizeListStyle, readActiveCustomThemeId,
  readCustomThemes, readInitialAppearanceTuning, readInitialBrightnessPrefs, readInitialProjectGap, readInitialWallpaperPrefs, sanitizeCustomWallpaperUrl, saveCustomTheme,
  writeActiveCustomThemeId, writeAppearanceTuning, writeBrightnessPrefs, writeProjectGap, writeWallpaperPrefs, normalizeMaxAttachments, readMaxAttachments, writeMaxAttachments
} from '../../remote/pwa/src/wallpaper.mjs';
import { REPO_ROOT, makeHarness } from '../helpers/codex-pwa-fixtures.mjs';
import { createConvoActionHandlers } from '../../remote/pwa/src/convo-actions.mjs';
import { createCodexRpcHandler } from '../../remote/gateway/codex-rpc-handler.mjs';
import { mountPwa, query, queryAll } from '../helpers/dom.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import * as mobEnh from '../../remote/pwa/src/mobile-enhancements.mjs';
import * as studioPanelMod from '../../remote/pwa/src/studio-panel.mjs';

function appearanceMenu(state, menuEl, overrides) {
  const noop=()=> {};
  return createMoreMenuController({
    state, getMenuEl: () => menuEl, renderMenu: renderMobileMoreMenu, getLayoutMode: () => 'mobile', alertManager: { getAlertLabel: () => '提醒: 开启', isEnabled: () => true },
    writeThemePref: noop, writePalettePref: noop, writeLiquidGlassPref: noop, renderStudioPanels: noop, refreshAllData: noop, handleUnpairDevice: noop, setActionNotice: noop,
    writeLayoutPref: noop, applyLayoutAttrs: noop, renderSidebarList: noop, ...overrides
  });
}

test('Per-conversation TURBO confirmation & settings menu (list style + new-chat TURBO default); project tree mirrors desktop order', async t => {
  mountPwa(t, '<div id="list"></div><div id="menu"></div>', { url: 'http://127.0.0.1/' }); const sidebarMod = await import('../../remote/pwa/src/sidebar-view.mjs');
  const idA = { deviceId: 'dev-a', gatewayFingerprint: 'fp-1' }; const idB = { deviceId: 'dev-b', gatewayFingerprint: 'fp-1' };
  const cid1 = '11111111-1111-4111-8111-111111111111'; const cid2 = '22222222-2222-4222-8222-222222222222'; equal(mobEnh.loadTurboConfirmedCids(idA).has(cid1), false);
  mobEnh.saveTurboConfirmedCid(idA, cid1, true); equal(mobEnh.loadTurboConfirmedCids(idA).has(cid1), true); equal(mobEnh.loadTurboConfirmedCids(idA).has(cid2), false);
  equal(mobEnh.loadTurboConfirmedCids(idB).has(cid1), false); mobEnh.saveTurboConfirmedCid(idA, cid2, true); mobEnh.saveTurboConfirmedCid(idA, cid1, false);
  equal(mobEnh.loadTurboConfirmedCids(idA).has(cid1), false); equal(mobEnh.loadTurboConfirmedCids(idA).has(cid2), true); mobEnh.saveTurboConfirmedCid(null, '', false);
  equal(mobEnh.loadTurboConfirmedCids(idA).size, 0); equal(mobEnh.loadNewChatTurboDefault(idA), false); mobEnh.saveNewChatTurboDefault(idA, true);
  equal(mobEnh.loadNewChatTurboDefault(idA), true); equal(mobEnh.loadNewChatTurboDefault(idB), false); mobEnh.saveNewChatTurboDefault(null, false);
  equal(mobEnh.loadNewChatTurboDefault(idA), false); const menuEl = document.getElementById('menu'); let toggledListStyle = 0;
  let toggledNewChatTurbo = 0;
  const menuOpts = {
    open: true, hostLine: 'CDP 在线', presetLabel: 'TURBO (3)', listStyleLabel: '列表风格: 按项目 (官方)', newChatTurboLabel: '新会话默认确认 TURBO: 关闭', layoutLabel: '视图: 自动',
    onToggleListStyle: () => { toggledListStyle += 1; }, onToggleNewChatTurboDefault: () => { toggledNewChatTurbo += 1; }
  };
  studioPanelMod.renderMobileMoreMenu(menuEl, menuOpts); const appearanceDir = query(menuEl, '[data-more-section="appearance"]');
  const sessionDir = query(menuEl, '[data-more-section="session"]'); check(appearanceDir); check(sessionDir);
  appearanceDir.click(); const listBtn = Array.from(queryAll(menuEl, '.rc-more-item')).find((b) => /列表风格/.test(b.textContent) && /按项目 \(官方\)/.test(b.textContent)); check(listBtn);
  check(query(listBtn, '.rc-more-val')); listBtn.click(); equal(toggledListStyle, 1);
  const backBtn = query(menuEl, '.rc-more-back-btn'); check(backBtn); backBtn.click();
  const sessionDirAgain = query(menuEl, '[data-more-section="session"]'); check(sessionDirAgain); sessionDirAgain.click();
  const turboBtn = Array.from(queryAll(menuEl, '.rc-more-item')).find((b) => /新会话默认确认 TURBO/.test(b.textContent)); check(turboBtn);
  equal(query(turboBtn, '.rc-switch')?.getAttribute('data-checked'), 'false'); turboBtn.click(); equal(toggledNewChatTurbo, 1);
  const listEl = document.getElementById('list');
  sidebarMod.renderSidebarListView({
    state: {
      selectedId: '', filter: 'all', searchQuery: '', includeSubagents: false, selectedProjectId: '', sidebarGroupBy: 'project', pinnedCollapsed: false,
      collapsedProjects: new Set(), expandedProjectGroups: new Set(), mobileTab: 'chats',
      studioOverview: { projects: [{ id: 'p-1', name: 'vault-app' }, { id: 'p-2', name: 'ledger-cli' }, { id: 'p-3', name: 'alpha-portal' }], worktreeByCid: {} },
      conversations: [
        { id: cid1, title: '核心模块重构', status: 'RUNNING', stepCount: 100, projectId: 'p-3', pinned: true, waitingSteps: [] },
        { id: cid2, title: '主题界面优化', status: 'IDLE', stepCount: 20, projectId: 'p-1', pinned: false, waitingSteps: [] }
      ]
    },
    refs: { sidebarList: listEl }, resolvedLayoutMode: 'mobile', onSelectConversation: () => {}
  });
  const projNames = Array.from(queryAll(listEl, '.rc-proj-group-name')).map((el) => el.textContent); deepEqual(projNames, ['vault-app', 'ledger-cli', 'alpha-portal']);
});

test('Rich configurable notification format: session<=5+.., optional (project<=5+.), and detailed result', async t => {
  const withProj = mobEnh.formatAlertNotificationContent({
    kind: 'completed', conversation: { id: '11111111-1111-4111-8111-111111111111', title: '任务优化方案一', status: 'IDLE', stepCount: 12 }, projectName: 'alpha-portal',
    includeProject: true, snapshot: { steps: [{ idx: 12, type: 'PLANNER_RESPONSE', text: '已完成全部 4 项修复并通过单元测试。' }] }
  });
  equal(withProj.targetLabel, '任务优化方..(alpha.)'); equal(withProj.title, '✓ 任务已完成'); match(withProj.body, /^任务优化方\.\.\(alpha\.\) · 已完成全部 4 项修复并通过单元测试。$/);
  const shortBoth = mobEnh.formatAlertNotificationContent({
    kind: 'completed', conversation: { id: '22222222-2222-4222-8222-222222222222', title: '接口联调室', status: 'IDLE', stepCount: 5 }, projectName: 'demo1', includeProject: true,
    snapshot: null
  });
  equal(shortBoth.targetLabel, '接口联调室(demo1)'); equal(shortBoth.body, '接口联调室(demo1) · 本轮处理已完成（共 5 步）');
  const noProj = mobEnh.formatAlertNotificationContent({
    kind: 'approval', conversation: { id: '33333333-3333-4333-8333-333333333333', title: '测试远程通知功能', waitingSteps: [{ commandLine: 'npm run build:remote' }] },
    projectName: 'agy-studio', includeProject: false
  });
  equal(noProj.targetLabel, '测试远程通..'); equal(noProj.body.includes('('), false); equal(noProj.body, '测试远程通.. · 等待执行：npm run build:remote');
  mountPwa(t, '<div id="menu"></div>'); let toggled = 0; const menuEl = document.getElementById('menu');
  studioPanelMod.renderMobileMoreMenu(menuEl, { open: true, alertLabel: '完成与审批提醒：已开启', alertProjectLabel: '通知显示项目名：已开启', onToggleAlerts: () => {}, onToggleAlertProject: () => { toggled += 1; } });
  const notifDir = query(menuEl, '[data-more-section="notifications"]'); check(notifDir); notifDir.click();
  const btn = Array.from(queryAll(menuEl, '.rc-more-item')).find((b) => /通知显示项目名/.test(b.textContent)); check(btn);
  equal(query(btn, '.rc-switch')?.getAttribute('data-checked'), 'true'); match(query(menuEl, '.rc-more-hint')?.textContent || '', /任务优化方案\.\.\(alpha\.\)/); btn.click();
  equal(toggled, 1);
});

test('Settings menu skips DOM rebuild on RTT updates (no flicker) and rename closes synchronously in 1 click', async t => {
  const convoActionsMod = await import('../../remote/pwa/src/convo-actions.mjs'); mountPwa(t, '<div id="menu" class="rc-hidden"></div><div id="sheet" class="rc-hidden"></div>');
  const menuEl = document.getElementById('menu'); const baseOpts = { open: true, hostLine: 'CDP 在线 (cdp) · 18ms', role: 'steer', layoutLabel: '视图: 自动', onCycleLayout: () => {} };
  studioPanelMod.renderMobileMoreMenu(menuEl, baseOpts); equal(menuEl.classList.contains('is-entering'), true); const firstSheetNode = query(menuEl, '.rc-more-sheet');
  check(firstSheetNode); studioPanelMod.renderMobileMoreMenu(menuEl, { ...baseOpts, hostLine: 'CDP 在线 (cdp) · 29ms' });
  assert.strictEqual(query(menuEl, '.rc-more-sheet'), firstSheetNode); match(query(menuEl, '.rc-more-hero-host').textContent, /29ms/);
  const cid = '55555555-5555-4555-8555-555555555555'; const state = { hostAttached: true, wsStatus: 'connected', conversations: [{ id: cid, title: '旧标题', status: 'IDLE' }] };
  let mutateCalls = 0; let leaveModalCalls = 0;
  const ctrl = convoActionsMod.createConvoActionSheetController({
    state, getRefs: () => ({ convoActionModal: document.getElementById('sheet') }), canSteer: () => true, handleAnnotateConvo: async () => { mutateCalls += 1; return true; },
    handleCopyConvoId: () => {}, handleCopyConvoTranscript: () => {}, onLeaveModal: () => { leaveModalCalls += 1; }
  });
  ctrl.open(cid); const sheetEl = document.getElementById('sheet'); query(sheetEl, '[data-act="rename"]').click();
  const input = query(sheetEl, '.rc-rename-input'); input.value = '一次保存新标题'; input.dispatchEvent(new window.Event('input', { bubbles: true }));
  query(sheetEl, '.rc-rename-save').click(); await delay(15); equal(mutateCalls, 1);
  equal(leaveModalCalls, 1); equal(ctrl.isOpen(), false); equal(sheetEl.classList.contains('rc-hidden'), true);
});

test('liquid glass preference defaults to on, persists under ui.liquidGlass, and degrades on reduced transparency or missing CSS.supports', t => {
  mountPwa(t, ''); let reducedTransparency = false; let supportsBlur = true;
  window.matchMedia = (q) => ({ matches: q.includes('prefers-reduced-transparency') ? reducedTransparency : q.includes('prefers-color-scheme: dark'), addEventListener() {}, removeEventListener() {} });
  globalThis.CSS = { supports: () => supportsBlur }; equal(STORAGE_KEYS.liquidGlass, 'ui.liquidGlass'); const init = readInitialAppearancePrefs();
  equal(init.liquidGlassPref, true); const onRes = applyLiquidGlassPref(true); equal(onRes.wanted, true);
  equal(onRes.on, true); equal(document.documentElement.getAttribute('data-glass'), 'on'); const offRes = applyLiquidGlassPref(false);
  equal(offRes.wanted, false); equal(offRes.on, false); equal(document.documentElement.getAttribute('data-glass'), 'off');
  reducedTransparency = true; const redRes = applyLiquidGlassPref(true); equal(redRes.wanted, true);
  equal(redRes.on, false); equal(document.documentElement.getAttribute('data-glass'), 'off'); reducedTransparency = false;
  supportsBlur = false; const unsupRes = applyLiquidGlassPref(true); equal(unsupRes.wanted, true);
  equal(unsupRes.on, false); equal(document.documentElement.getAttribute('data-glass'), 'off');
});

test('Settings UI renders 3-way theme segmented control, Liquid Glass card, fallback note, and main summary status', t => {
  mountPwa(t, '<div id="menu" class="rc-more-menu rc-hidden"></div>'); let reducedTransparency = false;
  window.matchMedia = (q) => ({ matches: q.includes('prefers-reduced-transparency') ? reducedTransparency : q.includes('prefers-color-scheme: dark'), addEventListener() {}, removeEventListener() {} });
  const menuEl = document.getElementById('menu');
  const state = {
    moreMenuOpen: true, wsStatus: 'connected', wsRttMs: 35, hostAttached: true, source: 'cdp', identity: { deviceName: 'Android Mobile', role: 'steer' }, globalPreset: 3,
    themePref: 'dark', palettePref: 'default', liquidGlassPref: true, layoutPref: 'auto', sidebarGroupBy: 'auto', newChatTurboDefault: true
  };
  const stored = {};
  const ctl = appearanceMenu(state,menuEl,{
    getWsClient: () => null, formatPresetBadge: () => ({ label: 'TURBO (3)' }), layoutButtonLabel: () => '视图: 自动',
    themeButtonLabel: (m) => (m === 'dark' ? '外观: 深色' : m === 'light' ? '外观: 浅色' : '外观: 跟随系统'), writeThemePref: (v) => { stored.theme = v; },
    writePalettePref: (v) => { stored.palette = v; }, writeLiquidGlassPref: (v) => { stored.glass = v ? 'on' : 'off'; }
  });
  ctl.render(); const appearanceDir = query(menuEl, '[data-more-section="appearance"]'); check(appearanceDir);
  match(appearanceDir.textContent, /深色.*默认经典.*液态玻璃 开/); appearanceDir.click(); const segBtns = Array.from(queryAll(menuEl, '.rc-theme-seg-btn'));
  equal(segBtns.length, 3); equal(query(menuEl, '.rc-theme-seg-btn[data-theme-opt="dark"]')?.getAttribute('aria-checked'), 'true');
  query(menuEl, '.rc-theme-seg-btn[data-theme-opt="light"]').click(); equal(state.themePref, 'light'); equal(stored.theme, 'light');
  equal(document.documentElement.getAttribute('data-theme'), 'light');
  const glassSwitch = Array.from(queryAll(menuEl, 'button[role="switch"]')).find((b) => b.textContent.includes('液态玻璃')); check(glassSwitch);
  equal(glassSwitch.getAttribute('aria-checked'), 'true'); glassSwitch.click(); equal(state.liquidGlassPref, false);
  equal(stored.glass, 'off'); equal(document.documentElement.getAttribute('data-glass'), 'off'); reducedTransparency = true;
  Array.from(queryAll(menuEl, 'button[role="switch"]')).find((b) => b.textContent.includes('液态玻璃')).click(); equal(state.liquidGlassPref, true);
  equal(document.documentElement.getAttribute('data-glass'), 'off'); match(query(menuEl, '.rc-more-card-note')?.textContent || '', /已按关闭显示/);
});

test('adaptive wallpaper manager persists preferences, sanitizes custom data URLs, renders 11 built-in wallpapers in Settings, and serves static JPGs', t => {
  mountPwa(t, '<div id="menu" class="rc-more-menu rc-hidden"></div>'); window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  equal(BUILTIN_WALLPAPERS.length, 11); equal(sanitizeCustomWallpaperUrl('javascript:alert(1)'), ''); equal(sanitizeCustomWallpaperUrl('data:image/svg+xml;base64,PHN2Zz4='), '');
  const safeImg = 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='; equal(sanitizeCustomWallpaperUrl(safeImg), safeImg); const init = readInitialWallpaperPrefs();
  equal(init.wallpaperId, 'none'); equal(init.wallpaperTone, 'balanced'); const offRes = applyWallpaperPrefs({ id: 'none', tone: 'balanced' });
  equal(offRes.active, false); equal(document.documentElement.getAttribute('data-wallpaper'), 'off'); equal(document.getElementById('rc-wp-layer'), null);
  const onRes = applyWallpaperPrefs({ id: 'wp-03', tone: 'soft' }); equal(onRes.active, true); equal(document.documentElement.getAttribute('data-wallpaper'), 'on');
  equal(document.documentElement.getAttribute('data-wp-tone'), 'soft'); equal(query(document, '#rc-wp-layer .rc-wp-img')?.getAttribute('src'), '/wallpapers/wp-03.jpg');
  equal(writeWallpaperPrefs({ id: 'wp-03', tone: 'soft' }), true); const reloaded = readInitialWallpaperPrefs(); equal(reloaded.wallpaperId, 'wp-03');
  equal(reloaded.wallpaperTone, 'soft'); const menuEl = document.getElementById('menu');
  const state = {
    moreMenuOpen: true, wsStatus: 'connected', hostAttached: true, identity: { deviceName: 'Android', role: 'steer' }, globalPreset: 3, themePref: 'dark', palettePref: 'default',
    liquidGlassPref: true, wallpaperId: 'none', wallpaperTone: 'balanced', wallpaperCustomUrl: '', layoutPref: 'auto', sidebarGroupBy: 'auto'
  };
  const ctl = appearanceMenu(state,menuEl,{
    formatPresetBadge: () => ({ label: 'TURBO' }), layoutButtonLabel: () => '视图: 自动', themeButtonLabel: () => '外观: 深色',
    onSelectWallpaper: (id) => { state.wallpaperId = applyWallpaperPrefs({ id, tone: state.wallpaperTone, customUrl: state.wallpaperCustomUrl }).id; },
    onSelectWallpaperTone: (tone) => {
      const res = applyWallpaperPrefs({ id: state.wallpaperId, tone, customUrl: state.wallpaperCustomUrl }); state.wallpaperTone = res.tone; state.wallpaperOpacity = res.opacity;
    },
    onSelectWallpaperOpacity: (opacity) => {
      const res = applyWallpaperPrefs({ id: state.wallpaperId, opacity, customUrl: state.wallpaperCustomUrl }); state.wallpaperTone = res.tone;
      state.wallpaperOpacity = res.opacity;
    },
    onPickCustomWallpaper: () => {}, onSelectProjectGap: (gap) => { state.projectGapPx = applyProjectGapPref(gap); }
  });
  ctl.render(); query(menuEl, '[data-more-section="appearance"]').click(); const wpDir = query(menuEl, '[data-more-section="wallpaper"]');
  check(wpDir); wpDir.click(); const tiles = queryAll(menuEl, '.rc-wp-tile');
  equal(tiles.length, 13); query(menuEl, '.rc-wp-tile[data-wp-id="wp-01"]').click(); equal(state.wallpaperId, 'wp-01');
  equal(query(document, '#rc-wp-layer .rc-wp-img')?.getAttribute('src'), '/wallpapers/wp-01.jpg'); query(menuEl, '.rc-theme-seg-btn[data-wp-tone-opt="vivid"]').click();
  equal(state.wallpaperTone, 'vivid'); equal(state.wallpaperOpacity, 56); equal(document.documentElement.getAttribute('data-wp-tone'), 'vivid');
  equal(document.documentElement.style.getPropertyValue('--wp-op'), '0.56'); const wpSlider = query(menuEl, 'input.rc-range[aria-label="背景遮罩浓度"]'); check(wpSlider);
  equal(wpSlider.value, '56'); wpSlider.value = '68'; wpSlider.dispatchEvent(new window.Event('input', { bubbles: true }));
  equal(state.wallpaperOpacity, 68); equal(state.wallpaperTone, 'custom'); equal(document.documentElement.style.getPropertyValue('--wp-op'), '0.68');
  const checkedPresets = Array.from(queryAll(menuEl, '.rc-theme-seg-btn[data-wp-tone-opt]')).filter((b) => b.getAttribute('aria-checked') === 'true');
  equal(checkedPresets.length, 0); equal(readInitialProjectGap(), 6); equal(writeProjectGap(3), 3);
  equal(readInitialProjectGap(), 3); query(menuEl, '.rc-more-back-btn').click(); const gapSlider = query(menuEl, 'input.rc-range[aria-label="项目卡片间距"]');
  check(gapSlider); gapSlider.value = '2'; gapSlider.dispatchEvent(new window.Event('input', { bubbles: true }));
  equal(state.projectGapPx, 2); equal(document.documentElement.style.getPropertyValue('--rc-proj-gap'), '2px');
});

test('visual theme packs, appearance tuning sliders (blur/radius/surfaceAlpha), and light-mode wallpaper glass CSS', t => {
  mountPwa(t, '<div id="menu" class="rc-more-menu rc-hidden"></div>'); window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  equal(VISUAL_THEME_PACKS.length, 12); const wpIdSet = new Set(BUILTIN_WALLPAPERS.map((w) => w.id));
  for (const pack of VISUAL_THEME_PACKS) {
    if (pack.wallpaper !== 'none') { check(wpIdSet.has(pack.wallpaper), `theme pack ${pack.id} references valid wallpaper ${pack.wallpaper}`); }
    equal(matchVisualThemePack({ themePref: pack.theme, palettePref: pack.palette, wallpaperId: pack.wallpaper }), pack.id, `theme pack ${pack.id} must uniquely round-trip through matchVisualThemePack`);
  }
  const azure = getVisualThemePack('azure-breeze'); check(azure); equal(azure.theme, 'light');
  equal(azure.palette, 'slate-cobalt'); equal(azure.wallpaper, 'wp-04'); check(azure.blur >= 3);
  equal(getVisualThemePack('lavender-glow')?.wallpaper, 'wp-11'); equal(getVisualThemePack('amber-cafe')?.wallpaper, 'wp-10');
  equal(getVisualThemePack('wisteria-moon')?.wallpaper, 'wp-05'); equal(getVisualThemePack('aurora-snow')?.wallpaper, 'wp-06');
  equal(getVisualThemePack('crimson-bamboo')?.wallpaper, 'wp-08');
  equal(matchVisualThemePack({ themePref: 'light', palettePref: 'slate-cobalt', wallpaperId: 'wp-04' }), 'azure-breeze');
  equal(matchVisualThemePack({ themePref: 'dark', palettePref: 'slate-cobalt', wallpaperId: 'wp-04' }), ''); const defaults = readInitialAppearanceTuning();
  deepEqual(defaults, { projectGapPx: 6, wallpaperBlurPx: 0, cardRadiusPx: 18, surfaceAlpha: 64 });
  const applied = applyAppearanceTuning({ wallpaperBlurPx: 6, cardRadiusPx: 22, surfaceAlpha: 18, projectGapPx: 10 });
  deepEqual(applied, { wallpaperBlurPx: 6, cardRadiusPx: 22, surfaceAlpha: 18, projectGapPx: 10 }); const rootStyle = document.documentElement.style;
  equal(rootStyle.getPropertyValue('--wp-blur'), '6px'); equal(rootStyle.getPropertyValue('--wp-scale'), '1.07'); equal(rootStyle.getPropertyValue('--rc-card-r'), '22px');
  equal(rootStyle.getPropertyValue('--rc-glass-a'), '0.18'); equal(rootStyle.getPropertyValue('--rc-proj-gap'), '10px');
  equal(applyAppearanceTuning({ surfaceAlpha: 5 }).surfaceAlpha, 12); equal(rootStyle.getPropertyValue('--rc-glass-a'), '0.12'); applyAppearanceTuning({ wallpaperBlurPx: 0 });
  equal(rootStyle.getPropertyValue('--wp-blur'), '0px'); equal(rootStyle.getPropertyValue('--wp-scale'), '1');
  writeAppearanceTuning({ wallpaperBlurPx: 5, cardRadiusPx: 24, surfaceAlpha: 28, projectGapPx: 12 });
  deepEqual(readInitialAppearanceTuning(), { projectGapPx: 12, wallpaperBlurPx: 5, cardRadiusPx: 24, surfaceAlpha: 28 }); const menuEl = document.getElementById('menu');
  const state = {
    moreMenuOpen: true, wsStatus: 'connected', hostAttached: true, identity: { deviceName: 'Android', role: 'steer' }, globalPreset: 3, themePref: 'light', palettePref: 'default',
    liquidGlassPref: true, wallpaperId: 'none', wallpaperTone: 'balanced', wallpaperOpacity: 82, wallpaperBlurPx: 0, cardRadiusPx: 18, surfaceAlpha: 76, wallpaperCustomUrl: '',
    projectGapPx: 6, layoutPref: 'auto', sidebarGroupBy: 'auto'
  };
  const appliedPacks = [];
  const ctl = appearanceMenu(state,menuEl,{
    formatPresetBadge: () => ({ label: 'TURBO' }), layoutButtonLabel: () => '视图: 自动', themeButtonLabel: () => '外观: 浅色',
    onApplyThemePack: (packId) => {
      appliedPacks.push(packId); const pack = getVisualThemePack(packId); if (!pack) return;
      state.themePref = pack.theme; state.palettePref = pack.palette; state.wallpaperId = pack.wallpaper;
      state.wallpaperOpacity = pack.opacity; state.wallpaperBlurPx = pack.blur; state.cardRadiusPx = pack.radius;
      state.surfaceAlpha = pack.surfaceAlpha; applyAppearanceTuning({ wallpaperBlurPx: pack.blur, cardRadiusPx: pack.radius, surfaceAlpha: pack.surfaceAlpha });
    },
    onSelectWallpaper: (id) => { state.wallpaperId = id; }, onSelectWallpaperTone: () => {}, onSelectWallpaperOpacity: (op) => { state.wallpaperOpacity = op; },
    onSelectWallpaperBlur: (b) => { state.wallpaperBlurPx = applyAppearanceTuning({ wallpaperBlurPx: b }).wallpaperBlurPx; },
    onSelectCardRadius: (r) => { state.cardRadiusPx = applyAppearanceTuning({ cardRadiusPx: r }).cardRadiusPx; },
    onSelectSurfaceAlpha: (a) => { state.surfaceAlpha = applyAppearanceTuning({ surfaceAlpha: a }).surfaceAlpha; },
    onSelectProjectGap: (g) => { state.projectGapPx = applyAppearanceTuning({ projectGapPx: g }).projectGapPx; }, onPickCustomWallpaper: () => {}
  });
  ctl.render(); query(menuEl, '[data-more-section="appearance"]').click(); const packCards = Array.from(queryAll(menuEl, '.rc-tp-card'));
  equal(packCards.length, 12); query(menuEl, '.rc-more-body').scrollTop = 140; query(menuEl, '.rc-tp-strip').scrollLeft = 220;
  const azureCard = query(menuEl, '.rc-tp-card[data-theme-pack="azure-breeze"]'); check(azureCard); azureCard.click();
  deepEqual(appliedPacks, ['azure-breeze']); equal(state.moreMenuOpen, true); equal(query(menuEl, '.rc-more-subtitle')?.textContent, '显示与界面');
  equal(query(menuEl, '.rc-more-body')?.scrollTop, 140); equal(query(menuEl, '.rc-tp-strip')?.scrollLeft, 220);
  equal(query(menuEl, '.rc-tp-card[data-theme-pack="azure-breeze"]')?.getAttribute('aria-pressed'), 'true'); equal(rootStyle.getPropertyValue('--wp-blur'), '4px');
  equal(rootStyle.getPropertyValue('--rc-card-r'), '20px'); equal(rootStyle.getPropertyValue('--rc-glass-a'), '0.54'); const pvBox = query(menuEl, '.rc-tune-pv');
  check(pvBox); equal(queryAll(pvBox, '.rc-tune-pv-card').length, 2); equal(query(pvBox, '.rc-wp-img')?.getAttribute('src'), '/wallpapers/wp-04.jpg');
  const radiusSlider = query(menuEl, 'input[type="range"][aria-label="卡片圆角"]'); const alphaSlider = query(menuEl, 'input[type="range"][aria-label="卡片通透度"]');
  const gapSlider = query(menuEl, 'input[type="range"][aria-label="项目卡片间距"]'); check(radiusSlider); check(alphaSlider);
  equal(alphaSlider.min, '12'); check(gapSlider); alphaSlider.value = '16';
  alphaSlider.dispatchEvent(new window.Event('input', { bubbles: true })); equal(rootStyle.getPropertyValue('--rc-glass-a'), '0.16');
  radiusSlider.dispatchEvent(new window.Event('pointerdown', { bubbles: true })); radiusSlider.value = '24';
  radiusSlider.dispatchEvent(new window.Event('input', { bubbles: true })); state.wsRttMs = 42; ctl.render();
  assert.strictEqual(query(menuEl, 'input[type="range"][aria-label="卡片圆角"]'), radiusSlider); radiusSlider.dispatchEvent(new window.Event('change', { bubbles: true }));
  radiusSlider.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); assert.strictEqual(query(menuEl, 'input[type="range"][aria-label="卡片圆角"]'), radiusSlider);
  equal(state.moreMenuOpen, true); equal(query(menuEl, '.rc-more-body')?.scrollTop, 140); equal(rootStyle.getPropertyValue('--rc-card-r'), '24px');
  menuEl.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); equal(state.moreMenuOpen, true); query(menuEl, '.rc-tp-card[data-theme-pack="azure-breeze"]').click();
  equal(query(menuEl, 'input[type="range"][aria-label="卡片圆角"]')?.value, '20'); equal(query(menuEl, '.rc-more-body')?.scrollTop, 140);
  equal(query(menuEl, '.rc-tp-strip')?.scrollLeft, 220); const wpEntry = query(menuEl, '[data-more-section="wallpaper"]'); check(wpEntry);
  wpEntry.click(); equal(query(menuEl, '.rc-more-body')?.scrollTop, 0); query(menuEl, '.rc-more-body').scrollTop = 260;
  query(menuEl, '.rc-wp-tile[data-wp-id="wp-07"]').click(); equal(query(menuEl, '.rc-more-subtitle')?.textContent, '背景壁纸'); equal(query(menuEl, '.rc-more-body')?.scrollTop, 260);
  const blurSlider = query(menuEl, 'input[type="range"][aria-label="背景模糊度"]'); check(blurSlider); equal(blurSlider.value, '4');
  equal(query(menuEl, '.rc-tune-pv .rc-wp-img')?.getAttribute('src'), '/wallpapers/wp-07.jpg'); blurSlider.value = '8';
  blurSlider.dispatchEvent(new window.Event('input', { bubbles: true })); blurSlider.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.strictEqual(query(menuEl, 'input[type="range"][aria-label="背景模糊度"]'), blurSlider); equal(rootStyle.getPropertyValue('--wp-blur'), '8px');
  equal(query(menuEl, '.rc-more-body')?.scrollTop, 260); menuEl.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  menuEl.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); equal(state.moreMenuOpen, false);
});

test('custom themes save/overwrite/apply/delete all theme settings in a separate Settings card from built-in packs', t => {
  mountPwa(t, '<div id="menu" class="rc-more-menu rc-hidden"></div>'); window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  deepEqual(readCustomThemes(), []); const customImg = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  const r1 = saveCustomTheme({
    name: '深夜极透', theme: 'dark', palette: 'nebula-iris', glass: true, wallpaper: 'custom', customUrl: customImg, opacity: 44, blur: 7, radius: 23, surfaceAlpha: 18, projectGap: 11
  });
  equal(r1.ok, true); equal(r1.updated, false); equal(r1.theme.name, '深夜极透');
  equal(r1.theme.customUrl, customImg); equal(r1.theme.surfaceAlpha, 18); equal(r1.theme.projectGap, 11);
  const reloaded = readCustomThemes(); equal(reloaded.length, 1); equal(reloaded[0].name, '深夜极透');
  equal(
    matchCustomTheme({
      themePref: 'dark', palettePref: 'nebula-iris', liquidGlassPref: true, wallpaperId: 'custom', wallpaperCustomUrl: customImg, wallpaperOpacity: 44, wallpaperBlurPx: 7,
      cardRadiusPx: 23, surfaceAlpha: 18, projectGapPx: 11
    }, reloaded),
    reloaded[0].id
  );
  const r2 = saveCustomTheme({ ...reloaded[0], name: '深夜极透', surfaceAlpha: 22 }, reloaded); equal(r2.ok, true); equal(r2.updated, true);
  equal(r2.list.length, 1); equal(r2.list[0].surfaceAlpha, 22); const menuEl = document.getElementById('menu');
  const state = {
    moreMenuOpen: true, wsStatus: 'connected', hostAttached: true, identity: { deviceName: 'Android', role: 'steer' }, globalPreset: 3, themePref: 'dark',
    palettePref: 'nebula-iris', liquidGlassPref: true, wallpaperId: 'wp-01', wallpaperTone: 'custom', wallpaperOpacity: 42, wallpaperBlurPx: 6, cardRadiusPx: 22, surfaceAlpha: 20,
    wallpaperCustomUrl: '', projectGapPx: 9, customThemes: [], activeCustomThemeId: '', layoutPref: 'auto', sidebarGroupBy: 'auto'
  };
  const syncActiveCustom = () => {
    if (!state.activeCustomThemeId) return; const cur = state.customThemes.find((t) => t.id === state.activeCustomThemeId); if (!cur) return;
    const res = saveCustomTheme({
      id: cur.id, name: cur.name, theme: state.themePref, palette: state.palettePref, glass: state.liquidGlassPref, wallpaper: state.wallpaperId,
      customUrl: state.wallpaperId === 'custom' ? state.wallpaperCustomUrl : '', opacity: state.wallpaperOpacity, blur: state.wallpaperBlurPx, radius: state.cardRadiusPx,
      surfaceAlpha: state.surfaceAlpha, projectGap: state.projectGapPx
    }, state.customThemes);
    if (res.ok) {
      state.customThemes = res.list; const descEl = query(menuEl, `.rc-tp-card[data-custom-theme="${cur.id}"] .rc-tp-desc`);
      if (descEl) descEl.textContent = formatCustomThemeDesc(res.theme);
    }
  };
  const applySpec = (pack, isCustom) => {
    if (!pack) return; state.activeCustomThemeId = isCustom ? pack.id : ''; writeActiveCustomThemeId(state.activeCustomThemeId);
    state.themePref = pack.theme; state.palettePref = pack.palette; if (isCustom) state.liquidGlassPref = Boolean(pack.glass);
    state.wallpaperId = pack.wallpaper; if (pack.wallpaper === 'custom' && pack.customUrl) state.wallpaperCustomUrl = pack.customUrl; state.wallpaperOpacity = pack.opacity;
    state.wallpaperBlurPx = pack.blur; state.cardRadiusPx = pack.radius; state.surfaceAlpha = pack.surfaceAlpha;
    if (pack.projectGap !== undefined) state.projectGapPx = pack.projectGap;
    applyAppearanceTuning({ wallpaperBlurPx: state.wallpaperBlurPx, cardRadiusPx: state.cardRadiusPx, surfaceAlpha: state.surfaceAlpha, projectGapPx: state.projectGapPx });
  };
  const ctl = appearanceMenu(state,menuEl,{
    formatPresetBadge: () => ({ label: 'TURBO' }), layoutButtonLabel: () => '视图: 自动', themeButtonLabel: () => '外观: 深色',
    onApplyThemePack: (id) => applySpec(getVisualThemePack(id), false), onApplyCustomTheme: (id) => applySpec(state.customThemes.find((t) => t.id === id), true),
    onSaveCustomTheme: (name) => {
      const res = saveCustomTheme({
        name, theme: state.themePref, palette: state.palettePref, glass: state.liquidGlassPref, wallpaper: state.wallpaperId,
        customUrl: state.wallpaperId === 'custom' ? state.wallpaperCustomUrl : '', opacity: state.wallpaperOpacity, blur: state.wallpaperBlurPx, radius: state.cardRadiusPx,
        surfaceAlpha: state.surfaceAlpha, projectGap: state.projectGapPx
      }, state.customThemes);
      if (res.ok) { state.customThemes = res.list; state.activeCustomThemeId = res.theme.id; writeActiveCustomThemeId(res.theme.id); }
    },
    onDeleteCustomTheme: (id) => {
      const res = deleteCustomTheme(id, state.customThemes);
      if (res.ok) { state.customThemes = res.list; if (state.activeCustomThemeId === id) { state.activeCustomThemeId = ''; writeActiveCustomThemeId(''); } }
    },
    onThemeConfigEdited: syncActiveCustom, onSelectWallpaper: (id) => { state.wallpaperId = id; syncActiveCustom(); }, onSelectWallpaperTone: () => {},
    onSelectWallpaperOpacity: () => {}, onSelectWallpaperBlur: () => {},
    onSelectCardRadius: (r, opts) => { state.cardRadiusPx = applyAppearanceTuning({ cardRadiusPx: r }).cardRadiusPx; if (opts?.commit) syncActiveCustom(); },
    onSelectSurfaceAlpha: (a, opts) => { state.surfaceAlpha = applyAppearanceTuning({ surfaceAlpha: a }).surfaceAlpha; if (opts?.commit) syncActiveCustom(); },
    onSelectProjectGap: () => {}, onPickCustomWallpaper: () => {}
  });
  ctl.render(); query(menuEl, '[data-more-section="appearance"]').click(); const builtinGroup = query(menuEl, '[data-theme-pack="classic"]')?.closest('.rc-more-group');
  const customGroup = query(menuEl, '[data-save-custom-theme-open="true"]')?.closest('.rc-more-group'); check(builtinGroup && customGroup);
  assert.notStrictEqual(builtinGroup, customGroup, 'custom themes MUST live in a separate .rc-more-group card from classic/built-in packs');
  const openBtn = query(menuEl, '[data-save-custom-theme-open="true"]'); openBtn.click(); const nameInput = query(menuEl, '.rc-ct-input');
  equal(nameInput.closest('.rc-ct-form').classList.contains('rc-hidden'), false); nameInput.value = '我的极透夜空'; query(menuEl, '[data-save-custom-theme-confirm="true"]').click();
  equal(state.customThemes.length, 1); const savedId = state.customThemes[0].id; equal(readActiveCustomThemeId(state.customThemes), savedId);
  const savedCard = query(menuEl, `.rc-tp-card[data-custom-theme="${savedId}"]`); check(savedCard); equal(savedCard.getAttribute('aria-pressed'), 'true');
  const selectedBuiltins = Array.from(queryAll(menuEl, '.rc-tp-card[data-theme-pack][aria-pressed="true"]')); equal(selectedBuiltins.length, 0); equal(state.moreMenuOpen, true);
  query(menuEl, '.rc-tp-card[data-theme-pack="azure-breeze"]').click(); equal(state.activeCustomThemeId, ''); equal(state.themePref, 'light');
  equal(state.surfaceAlpha, 54); equal(state.wallpaperId, 'wp-04'); equal(query(menuEl, '.rc-tp-card[data-theme-pack="azure-breeze"]')?.getAttribute('aria-pressed'), 'true');
  equal(query(menuEl, `.rc-tp-card[data-custom-theme="${savedId}"]`)?.getAttribute('aria-pressed'), 'false'); query(menuEl, `.rc-tp-card[data-custom-theme="${savedId}"]`).click();
  equal(state.activeCustomThemeId, savedId); equal(state.themePref, 'dark'); equal(state.palettePref, 'nebula-iris');
  equal(state.wallpaperId, 'wp-01'); equal(state.wallpaperOpacity, 42); equal(state.wallpaperBlurPx, 6);
  equal(state.cardRadiusPx, 22); equal(state.surfaceAlpha, 20); equal(state.projectGapPx, 9);
  equal(query(menuEl, `.rc-tp-card[data-custom-theme="${savedId}"]`)?.getAttribute('aria-pressed'), 'true');
  equal(queryAll(menuEl, '.rc-tp-card[data-theme-pack][aria-pressed="true"]').length, 0); const alphaSl = query(menuEl, 'input[type="range"][aria-label="卡片通透度"]');
  alphaSl.value = '28'; alphaSl.dispatchEvent(new window.Event('input', { bubbles: true })); alphaSl.dispatchEvent(new window.Event('change', { bubbles: true }));
  const radiusSl = query(menuEl, 'input[type="range"][aria-label="卡片圆角"]'); radiusSl.value = '24'; radiusSl.dispatchEvent(new window.Event('input', { bubbles: true }));
  radiusSl.dispatchEvent(new window.Event('change', { bubbles: true })); query(menuEl, '.rc-theme-seg-btn[data-theme-opt="light"]').click();
  equal(query(menuEl, `.rc-tp-card[data-custom-theme="${savedId}"]`)?.getAttribute('aria-pressed'), 'true');
  equal(queryAll(menuEl, '.rc-tp-card[data-theme-pack][aria-pressed="true"]').length, 0); const persisted = readCustomThemes(); equal(persisted[0].surfaceAlpha, 28);
  equal(persisted[0].radius, 24); equal(persisted[0].theme, 'light'); query(menuEl, '.rc-tp-card[data-theme-pack="azure-breeze"]').click();
  equal(state.surfaceAlpha, 54); query(menuEl, `.rc-tp-card[data-custom-theme="${savedId}"]`).click(); equal(state.themePref, 'light');
  equal(state.surfaceAlpha, 28); equal(state.cardRadiusPx, 24); const delBtn = query(menuEl, `[data-del-custom-theme="${savedId}"]`);
  check(delBtn); delBtn.click(); equal(state.customThemes.length, 1);
  equal(delBtn.getAttribute('data-confirm'), 'true'); equal(delBtn.textContent, '删?'); delBtn.click();
  equal(state.customThemes.length, 0); equal(state.activeCustomThemeId, ''); equal(query(menuEl, `[data-custom-theme="${savedId}"]`), null);
});

test('Settings range sliders ignore vertical scroll touches and stationary taps, while allowing intentional horizontal drag', t => {
  mountPwa(t, '<div id="menu"></div>');
  const mkTouchEv = (type, clientX, clientY, { cancelable = true } = {}) => {
    const ev = new window.Event(type, { bubbles: true, cancelable });
    Object.defineProperty(ev, 'touches', { value: type === 'touchend' || type === 'touchcancel' ? [] : [{ clientX, clientY }] }); return ev;
  };
  const mkPtrEv = (type, pointerType = 'touch') => { const ev = new window.Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(ev, 'pointerType', { value: pointerType }); return ev; };
  const menuEl = document.getElementById('menu'); const alphaEvents = []; const opacityEvents = [];
  renderMobileMoreMenu(menuEl, {
    open: true, section: 'appearance', themePref: 'dark', paletteId: 'default', liquidGlassWanted: true, liquidGlassEffective: true, wallpaperId: 'wp-01', surfaceAlpha: 64,
    cardRadiusPx: 18, projectGapPx: 6, onSelectSurfaceAlpha: (v, o) => alphaEvents.push({ v, commit: Boolean(o?.commit) }), onSelectCardRadius: () => {},
    onSelectProjectGap: () => {}
  });
  const alphaSl = query(menuEl, 'input.rc-range[aria-label="卡片通透度"]'); check(alphaSl); const alphaPill = alphaSl.closest('.rc-more-seg-block')?.querySelector('.rc-range-val');
  equal(alphaSl.value, '64'); equal(alphaPill?.textContent, '64%'); alphaSl.getBoundingClientRect = () => ({ left: 0, width: 220, top: 0, height: 28, right: 220, bottom: 28 });
  alphaSl.dispatchEvent(mkPtrEv('pointerdown', 'touch')); alphaSl.dispatchEvent(mkTouchEv('touchstart', 110, 200)); alphaSl.value = '20';
  alphaSl.dispatchEvent(new window.Event('input', { bubbles: true })); const vMove = mkTouchEv('touchmove', 112, 224); alphaSl.dispatchEvent(vMove);
  equal(vMove.defaultPrevented, false); alphaSl.dispatchEvent(mkTouchEv('touchend', 112, 224)); alphaSl.value = '20';
  alphaSl.dispatchEvent(new window.Event('change', { bubbles: true })); equal(alphaSl.value, '64'); equal(alphaPill?.textContent, '64%');
  equal(alphaEvents.length, 0); alphaSl.dispatchEvent(mkTouchEv('touchstart', 30, 200)); alphaSl.value = '15';
  alphaSl.dispatchEvent(new window.Event('input', { bubbles: true })); alphaSl.dispatchEvent(mkTouchEv('touchend', 30, 200)); alphaSl.value = '15';
  alphaSl.dispatchEvent(new window.Event('change', { bubbles: true })); equal(alphaSl.value, '64'); equal(alphaEvents.length, 0);
  alphaSl.dispatchEvent(mkTouchEv('touchstart', 110, 200)); const hMove1 = mkTouchEv('touchmove', 150, 202); alphaSl.dispatchEvent(hMove1);
  equal(hMove1.defaultPrevented, true); const hMove2 = mkTouchEv('touchmove', 170, 204); alphaSl.dispatchEvent(hMove2);
  alphaSl.dispatchEvent(mkTouchEv('touchend', 170, 204)); check(alphaEvents.some((e) => e.commit === false)); const committed = alphaEvents.filter((e) => e.commit === true);
  equal(committed.length, 1); equal(committed[0].v, 78); equal(alphaSl.value, '78');
  equal(alphaPill?.textContent, '78%'); const countBeforeCancel = alphaEvents.length; alphaSl.dispatchEvent(mkTouchEv('touchstart', 170, 200));
  alphaSl.dispatchEvent(mkTouchEv('touchmove', 50, 201)); assert.notEqual(alphaSl.value, '78'); alphaSl.dispatchEvent(mkTouchEv('touchcancel', 50, 201));
  equal(alphaSl.value, '78'); equal(alphaPill?.textContent, '78%'); equal(alphaEvents.slice(countBeforeCancel).some((e) => e.commit), false);
  renderMobileMoreMenu(menuEl, {
    open: true, section: 'wallpaper', wallpaperId: 'wp-01', wallpaperOpacity: 82, wallpaperBlurPx: 4, onSelectWallpaper: () => {},
    onSelectWallpaperOpacity: (v, o) => opacityEvents.push({ v, commit: Boolean(o?.commit) }), onSelectWallpaperBlur: () => {}
  });
  const opSl = query(menuEl, 'input.rc-range[aria-label="背景遮罩浓度"]'); check(opSl);
  opSl.getBoundingClientRect = () => ({ left: 0, width: 220, top: 0, height: 28, right: 220, bottom: 28 }); opSl.dispatchEvent(mkTouchEv('touchstart', 100, 150));
  opSl.value = '35'; opSl.dispatchEvent(new window.Event('input', { bubbles: true })); opSl.dispatchEvent(mkTouchEv('touchmove', 102, 180));
  opSl.dispatchEvent(mkTouchEv('touchend', 102, 180)); equal(opSl.value, '82'); equal(opacityEvents.length, 0);
  opSl.dispatchEvent(mkTouchEv('touchstart', 110, 150)); opSl.dispatchEvent(mkTouchEv('touchmove', 60, 151)); opSl.dispatchEvent(mkTouchEv('touchend', 60, 151));
  equal(opSl.value, '40'); equal(opacityEvents.at(-1)?.v, 40); equal(opacityEvents.at(-1)?.commit, true);
});

test('Custom themes capture all Display & Interface settings and auto-backfill missing fields on legacy data when opening Appearance', t => {
  mountPwa(t, '<div id="menu"></div>'); window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const legacyRecords = [
    {
      id: 'ct-legacy-1', name: '老版本主题', theme: 'dark', palette: 'nebula-iris', glass: true, wallpaper: 'wp-01', customUrl: '', opacity: 44, blur: 6, radius: 20, surfaceAlpha: 24,
      projectGap: 8
    },
    {
      id: 'ct-legacy-2', name: '部分字段老主题', theme: 'light', palette: 'slate-cobalt', glass: true, wallpaper: 'wp-04', customUrl: '', opacity: 50, blur: 4, radius: 18,
      surfaceAlpha: 52, projectGap: 6, composerFooter: { context: false }
    }
  ];
  window.localStorage.setItem(WALLPAPER_STORAGE_KEYS.customThemes, JSON.stringify(legacyRecords)); const menuEl = document.getElementById('menu');
  const state = {
    moreMenuOpen: true, wsStatus: 'connected', hostAttached: true, identity: { deviceName: 'Android', role: 'steer' }, globalPreset: 3, themePref: 'light',
    palettePref: 'moss-studio', sidebarGroupBy: 'recent', layoutPref: 'desktop', liquidGlassPref: true, liquidGlassLevel: 'high', wallpaperId: 'wp-07', wallpaperTone: 'custom',
    wallpaperOpacity: 52, wallpaperBlurPx: 4, cardRadiusPx: 20, surfaceAlpha: 56, wallpaperCustomUrl: '', projectGapPx: 6,
    composerFooterVis: { context: true, speed: false, quota: true }, customThemes: readCustomThemes(), activeCustomThemeId: ''
  };
  const captureSnapshot = (extra = {}) => ({
    theme: state.themePref, palette: state.palettePref, listStyle: state.sidebarGroupBy, layout: state.layoutPref, glass: state.liquidGlassPref,
    glassLevel: state.liquidGlassLevel, wallpaper: state.wallpaperId, customUrl: state.wallpaperId === 'custom' ? state.wallpaperCustomUrl : '', opacity: state.wallpaperOpacity,
    blur: state.wallpaperBlurPx, radius: state.cardRadiusPx, surfaceAlpha: state.surfaceAlpha, projectGap: state.projectGapPx, composerFooter: { ...state.composerFooterVis },
    ...extra
  });
  const ensureBackfilled = () => { const res = backfillCustomThemes(captureSnapshot()); if (!res.changed) return false; state.customThemes = res.list; return true; };
  const syncActiveCustom = () => {
    ensureBackfilled(); if (!state.activeCustomThemeId) return; const cur = state.customThemes.find((t) => t.id === state.activeCustomThemeId);
    if (!cur) return; const res = saveCustomTheme(captureSnapshot({ id: cur.id, name: cur.name }), state.customThemes); if (res.ok) state.customThemes = res.list;
  };
  const applySpec = (pack, isCustom) => {
    if (!pack) return; state.activeCustomThemeId = isCustom ? pack.id : ''; writeActiveCustomThemeId(state.activeCustomThemeId);
    state.themePref = pack.theme; state.palettePref = pack.palette;
    if (isCustom) {
      state.liquidGlassPref = pack.glass !== false; state.liquidGlassLevel = applyLiquidGlassLevel(pack.glassLevel); state.layoutPref = normalizeLayoutPref(pack.layout);
      state.sidebarGroupBy = normalizeListStyle(pack.listStyle); state.composerFooterVis = saveComposerFooterVis(normalizeComposerFooter(pack.composerFooter));
    }
    state.wallpaperId = pack.wallpaper; state.wallpaperOpacity = pack.opacity; state.wallpaperBlurPx = pack.blur;
    state.cardRadiusPx = pack.radius; state.surfaceAlpha = pack.surfaceAlpha; if (pack.projectGap !== undefined) state.projectGapPx = pack.projectGap;
  };
  const ctl = appearanceMenu(state,menuEl,{
    formatPresetBadge: () => ({ label: 'TURBO' }), layoutButtonLabel: (v) => `视图: ${v}`, themeButtonLabel: (v) => `外观: ${v}`,
    onSelectGlassLevel: (lvl) => { state.liquidGlassLevel = applyLiquidGlassLevel(lvl); syncActiveCustom(); }, onApplyThemePack: (id) => applySpec(getVisualThemePack(id), false),
    onApplyCustomTheme: (id) => { ensureBackfilled(); applySpec(state.customThemes.find((t) => t.id === id), true); },
    onSaveCustomTheme: (name) => {
      ensureBackfilled(); const res = saveCustomTheme(captureSnapshot({ name }), state.customThemes);
      if (res.ok) { state.customThemes = res.list; state.activeCustomThemeId = res.theme.id; writeActiveCustomThemeId(res.theme.id); }
    },
    onDeleteCustomTheme: (id) => { const res = deleteCustomTheme(id, state.customThemes); if (res.ok) state.customThemes = res.list; }, onOpenAppearanceSection: ensureBackfilled,
    onThemeConfigEdited: syncActiveCustom, onSelectWallpaper: (id) => { state.wallpaperId = id; syncActiveCustom(); }, onSelectWallpaperTone: () => {},
    onSelectWallpaperOpacity: () => {}, onSelectWallpaperBlur: () => {}, onSelectCardRadius: () => {}, onSelectSurfaceAlpha: () => {}, onSelectProjectGap: () => {},
    onToggleSidebarGroupBy: () => { const order = ['auto', 'project', 'recent']; state.sidebarGroupBy = order[(order.indexOf(state.sidebarGroupBy) + 1) % order.length]; },
    syncComposerControls: () => {}
  });
  ctl.render(); query(menuEl, '[data-more-section="appearance"]').click(); const rawAfter = JSON.parse(window.localStorage.getItem(WALLPAPER_STORAGE_KEYS.customThemes));
  equal(rawAfter.length, 2); equal(rawAfter[0].id, 'ct-legacy-1'); equal(rawAfter[0].listStyle, 'recent');
  equal(rawAfter[0].layout, 'desktop'); equal(rawAfter[0].glassLevel, 'high'); deepEqual(rawAfter[0].composerFooter, { context: true, speed: false, quota: true });
  equal(rawAfter[0].theme, 'dark'); equal(rawAfter[0].palette, 'nebula-iris'); equal(rawAfter[0].surfaceAlpha, 24);
  deepEqual(rawAfter[1].composerFooter, { context: false, speed: false, quota: true }); state.sidebarGroupBy = 'project'; state.liquidGlassLevel = 'low';
  const second = backfillCustomThemes(captureSnapshot()); equal(second.changed, false); equal(second.list[0].listStyle, 'recent');
  equal(second.list[0].glassLevel, 'high'); query(menuEl, '.rc-tp-card[data-custom-theme="ct-legacy-1"]').click(); equal(state.activeCustomThemeId, 'ct-legacy-1');
  equal(state.themePref, 'dark'); equal(state.sidebarGroupBy, 'recent'); equal(state.layoutPref, 'desktop');
  equal(state.liquidGlassLevel, 'high'); deepEqual(state.composerFooterVis, { context: true, speed: false, quota: true });
  query(menuEl, '.rc-theme-seg-btn[data-glass-level-opt="low"]').click(); equal(readCustomThemes()[0].glassLevel, 'low');
  const listRow = Array.from(queryAll(menuEl, '.rc-more-row')).find((n) => n.textContent.includes('列表风格')); check(listRow); listRow.click();
  equal(state.sidebarGroupBy, 'auto'); equal(readCustomThemes()[0].listStyle, 'auto'); query(menuEl, '[data-more-section="composerFooter"]').click();
  const quotaRow = Array.from(queryAll(menuEl, '.rc-more-row')).find((n) => n.textContent.includes('显示剩余额度')); check(quotaRow); quotaRow.click();
  deepEqual(readCustomThemes()[0].composerFooter, { context: true, speed: false, quota: false }); query(menuEl, '.rc-more-back-btn').click();
  const layoutRow = Array.from(queryAll(menuEl, '.rc-more-row')).find((n) => n.textContent.includes('视图')); check(layoutRow); layoutRow.click();
  equal(state.layoutPref, 'mobile'); equal(readCustomThemes()[0].layout, 'mobile'); ctl.render();
  state.moreMenuOpen = true; ctl.render(); query(menuEl, '[data-more-section="appearance"]').click();
  query(menuEl, '.rc-tp-card[data-custom-theme="ct-legacy-2"]').click(); equal(state.layoutPref, 'desktop'); equal(state.liquidGlassLevel, 'high');
  deepEqual(state.composerFooterVis, { context: false, speed: false, quota: true }); query(menuEl, '.rc-tp-card[data-custom-theme="ct-legacy-1"]').click();
  equal(state.layoutPref, 'mobile'); equal(state.sidebarGroupBy, 'auto'); equal(state.liquidGlassLevel, 'low');
  deepEqual(state.composerFooterVis, { context: true, speed: false, quota: false });
});

test('App brightness settings normalize, persist, sync with Android native bridge, and follow custom themes with legacy backfill', t => {
  mountPwa(t, '<div id="menu"></div>'); window.matchMedia = (q) => ({ matches: q.includes('prefers-color-scheme: dark'), addEventListener() {}, removeEventListener() {} });
  equal(normalizeBrightnessMode('DELTA'), 'delta'); equal(normalizeBrightnessMode('fixed'), 'fixed'); equal(normalizeBrightnessMode('invalid'), 'system');
  equal(normalizeBrightnessDelta(999), 50); equal(normalizeBrightnessDelta(-999), -30); equal(normalizeBrightnessDelta('bad'), 15);
  equal(normalizeBrightnessFixed(0), 5); equal(normalizeBrightnessFixed(200), 100); equal(normalizeBrightnessDarkOnly(false), false);
  equal(normalizeBrightnessDarkOnly('0'), false); equal(normalizeBrightnessDarkOnly(undefined), true); equal(formatBrightnessDelta(15), '+15%');
  equal(formatBrightnessDelta(0), '0%'); equal(formatBrightnessDelta(-10), '-10%');
  writeBrightnessPrefs({ brightnessMode: 'delta', brightnessDelta: 20, brightnessFixed: 55, brightnessDarkOnly: false });
  deepEqual(readInitialBrightnessPrefs(), { brightnessMode: 'delta', brightnessDelta: 20, brightnessFixed: 55, brightnessDarkOnly: false });
  writeBrightnessPrefs({ brightnessMode: 'system', brightnessDelta: 15, brightnessFixed: 45, brightnessDarkOnly: true }); const menuEl = document.getElementById('menu');
  const state = {
    moreMenuOpen: true, wsStatus: 'connected', hostAttached: true, identity: { deviceName: 'Android', role: 'steer' }, globalPreset: 1, themePref: 'dark', palettePref: 'default',
    sidebarGroupBy: 'auto', layoutPref: 'auto', liquidGlassPref: true, liquidGlassLevel: 'medium', wallpaperId: 'none', wallpaperTone: 'balanced', wallpaperOpacity: 82,
    wallpaperBlurPx: 0, cardRadiusPx: 18, surfaceAlpha: 64, wallpaperCustomUrl: '', projectGapPx: 6, brightnessMode: 'system', brightnessDelta: 15, brightnessFixed: 45,
    brightnessDarkOnly: true, composerFooterVis: { context: true, speed: true, quota: true }, customThemes: [], activeCustomThemeId: ''
  };
  window.localStorage.setItem(
    WALLPAPER_STORAGE_KEYS.customThemes,
    JSON.stringify([{
      id: 'ct-old-br', name: '旧夜间主题', theme: 'dark', palette: 'nebula-iris', listStyle: 'project', layout: 'mobile', glass: true, glassLevel: 'medium', wallpaper: 'wp-01',
      opacity: 66, blur: 0, radius: 18, surfaceAlpha: 46, projectGap: 6, composerFooter: { context: true, speed: true, quota: true }
    }])
  );
  state.customThemes = readCustomThemes();
  const captureSnapshot = (extra = {}) => ({
    theme: state.themePref, palette: state.palettePref, listStyle: state.sidebarGroupBy, layout: state.layoutPref, glass: state.liquidGlassPref,
    glassLevel: state.liquidGlassLevel, wallpaper: state.wallpaperId, customUrl: '', opacity: state.wallpaperOpacity, blur: state.wallpaperBlurPx, radius: state.cardRadiusPx,
    surfaceAlpha: state.surfaceAlpha, projectGap: state.projectGapPx, brightnessMode: state.brightnessMode, brightnessDelta: state.brightnessDelta,
    brightnessFixed: state.brightnessFixed, brightnessDarkOnly: state.brightnessDarkOnly, composerFooter: { ...state.composerFooterVis }, ...extra
  });
  const ensureBackfilled = () => { const res = backfillCustomThemes(captureSnapshot()); if (!res.changed) return false; state.customThemes = res.list; return true; };
  const syncActiveCustom = () => {
    ensureBackfilled(); if (!state.activeCustomThemeId) return; const cur = state.customThemes.find((t) => t.id === state.activeCustomThemeId);
    if (!cur) return; const res = saveCustomTheme(captureSnapshot({ id: cur.id, name: cur.name }), state.customThemes); if (res.ok) state.customThemes = res.list;
  };
  const applyCustom = (id) => {
    ensureBackfilled(); const pack = state.customThemes.find((t) => t.id === id); if (!pack) return;
    state.activeCustomThemeId = pack.id; writeActiveCustomThemeId(pack.id); state.themePref = pack.theme;
    state.palettePref = pack.palette;
    Object.assign(state, { brightnessMode: pack.brightnessMode, brightnessDelta: pack.brightnessDelta, brightnessFixed: pack.brightnessFixed, brightnessDarkOnly: pack.brightnessDarkOnly });
    writeBrightnessPrefs(state); applyBrightnessPrefs(state, state.themePref);
  };
  const ctl = appearanceMenu(state,menuEl,{
    formatPresetBadge: () => ({ label: 'SAFE' }), layoutButtonLabel: (v) => `视图: ${v}`, themeButtonLabel: (v) => `外观: ${v}`, onApplyCustomTheme: applyCustom,
    onSaveCustomTheme: (name) => {
      ensureBackfilled(); const res = saveCustomTheme(captureSnapshot({ name }), state.customThemes);
      if (res.ok) { state.customThemes = res.list; state.activeCustomThemeId = res.theme.id; writeActiveCustomThemeId(res.theme.id); }
    },
    onOpenAppearanceSection: ensureBackfilled, onThemeConfigEdited: syncActiveCustom
  });
  ctl.render(); query(menuEl, '[data-more-section="appearance"]').click(); equal(queryAll(menuEl, '[data-brightness-mode-opt]').length, 0);
  const backfilledRaw = JSON.parse(window.localStorage.getItem(WALLPAPER_STORAGE_KEYS.customThemes)); equal(backfilledRaw[0].brightnessMode, 'system');
  equal(backfilledRaw[0].brightnessDelta, 15); equal(backfilledRaw[0].brightnessFixed, 45); equal(backfilledRaw[0].brightnessDarkOnly, true);
  const nativeCalls = []; const systemBrightness = { systemPct: 12 };
  window.__agyNative = {
    isNative: () => true, getAppVersion: () => '1.8.21', isKeepAliveEnabled: () => false, setAppTheme: () => {},
    setAppBrightness: (mode, delta, fixed, darkOnly, isDark) => { nativeCalls.push({ mode, delta, fixed, darkOnly, isDark }); },
    getAppBrightness: () => JSON.stringify({ mode: state.brightnessMode, delta: state.brightnessDelta, fixed: state.brightnessFixed, darkOnly: state.brightnessDarkOnly, ...systemBrightness })
  };
  ctl.render(); equal(queryAll(menuEl, '[data-brightness-mode-opt]').length, 3); equal(query(menuEl, '[data-brightness-mode-opt="system"]')?.getAttribute('aria-checked'), 'true');
  query(menuEl, '.rc-tp-card[data-custom-theme="ct-old-br"]').click(); equal(state.activeCustomThemeId, 'ct-old-br'); query(menuEl, '[data-brightness-mode-opt="delta"]').click();
  equal(state.brightnessMode, 'delta'); deepEqual(nativeCalls.at(-1), { mode: 'delta', delta: 15, fixed: 45, darkOnly: true, isDark: true });
  match(menuEl.textContent, /当前系统 12% → App 27%/); const deltaRange = query(menuEl, 'input[type="range"][aria-label="相对系统亮度偏移"]'); check(deltaRange);
  deltaRange.value = '25'; deltaRange.dispatchEvent(new window.Event('input', { bubbles: true }));
  deepEqual(nativeCalls.at(-1), { mode: 'delta', delta: 25, fixed: 45, darkOnly: true, isDark: true }); match(menuEl.textContent, /当前系统 12% → App 37%/);
  deltaRange.dispatchEvent(new window.Event('change', { bubbles: true })); equal(readCustomThemes()[0].brightnessMode, 'delta'); equal(readCustomThemes()[0].brightnessDelta, 25);
  match(formatCustomThemeDesc(readCustomThemes()[0]), /·亮\+25%/); systemBrightness.systemAutomatic = true; ctl.render();
  match(menuEl.textContent, /自动亮度.*仅调整 App 画面亮度 \+25%/); assert.doesNotMatch(menuEl.textContent, /当前系统 12%/); systemBrightness.systemAutomatic = false;
  systemBrightness.systemPct = 40; ctl.render(); match(menuEl.textContent, /当前系统 40% → App 65%/);
  systemBrightness.systemPct = 50; ctl.render(); match(menuEl.textContent, /当前系统 50% → App 75%/);
  equal(readCustomThemes()[0].brightnessDelta, 25); query(menuEl, '.rc-theme-seg-btn[data-theme-opt="light"]').click();
  deepEqual(nativeCalls.at(-1), { mode: 'delta', delta: 25, fixed: 45, darkOnly: true, isDark: false }); match(menuEl.textContent, /浅色已暂停/);
  query(menuEl, '[data-brightness-dark-only="true"]').click(); equal(state.brightnessDarkOnly, false);
  deepEqual(nativeCalls.at(-1), { mode: 'delta', delta: 25, fixed: 45, darkOnly: false, isDark: false }); equal(readCustomThemes()[0].brightnessDarkOnly, false);
  query(menuEl, '[data-save-custom-theme-open="true"]').click(); query(menuEl, '.rc-ct-input').value = '固定明亮主题'; query(menuEl, '[data-save-custom-theme-confirm="true"]').click();
  query(menuEl, '[data-brightness-mode-opt="fixed"]').click(); const fixedRange = query(menuEl, 'input[type="range"][aria-label="固定屏幕亮度"]'); check(fixedRange);
  fixedRange.value = '60'; fixedRange.dispatchEvent(new window.Event('change', { bubbles: true }));
  deepEqual(nativeCalls.at(-1), { mode: 'fixed', delta: 25, fixed: 60, darkOnly: false, isDark: false }); const fixedTheme = readCustomThemes().find((t) => t.name === '固定明亮主题');
  check(fixedTheme); equal(fixedTheme.brightnessMode, 'fixed'); equal(fixedTheme.brightnessFixed, 60);
  query(menuEl, '.rc-tp-card[data-custom-theme="ct-old-br"]').click(); equal(state.brightnessMode, 'delta'); equal(state.brightnessDelta, 25);
  deepEqual(nativeCalls.at(-1), { mode: 'delta', delta: 25, fixed: 45, darkOnly: false, isDark: false });
  query(menuEl, `.rc-tp-card[data-custom-theme="${fixedTheme.id}"]`).click(); equal(state.brightnessMode, 'fixed'); equal(state.brightnessFixed, 60);
  deepEqual(nativeCalls.at(-1), { mode: 'fixed', delta: 25, fixed: 60, darkOnly: false, isDark: false });
  const manifestXml = fs.readFileSync(path.join(REPO_ROOT, 'remote/android/app/src/main/AndroidManifest.xml'), 'utf8');
  const brKt = fs.readFileSync(path.join(REPO_ROOT, 'remote/android/app/src/main/java/com/agystudio/remote/BrightnessController.kt'), 'utf8');
  const nbKt = fs.readFileSync(path.join(REPO_ROOT, 'remote/android/app/src/main/java/com/agystudio/remote/NativeBridge.kt'), 'utf8');
  const mainKt = fs.readFileSync(path.join(REPO_ROOT, 'remote/android/app/src/main/java/com/agystudio/remote/MainActivity.kt'), 'utf8');
  assert.doesNotMatch(manifestXml, /WRITE_SETTINGS/); match(brKt, /BRIGHTNESS_OVERRIDE_NONE/); match(brKt, /screen_brightness_float/);
  match(brKt, /Settings\.System\.SCREEN_BRIGHTNESS_MODE,/); match(brKt, /if \(system\.automatic\) return Target\(contentDelta = delta\)/); match(mainKt, /agy:brightnesschange/);
  match(brKt, /unregisterContentObserver/); match(nbKt, /fun setAppBrightness\(/); match(nbKt, /fun getAppBrightness\(/);
  match(mainKt, /override fun onSetAppBrightness[\s\S]*?isTrustedServerOrigin\(\)/); match(mainKt, /override fun onGetAppBrightness[\s\S]*?isTrustedServerOrigin\(\)/);
  match(mainKt, /override fun onWindowFocusChanged/);
});

test('Attachment count limit defaults to 6, is configurable (1-12), syncs with Custom Themes, and is enforced across AGY, Codex & Gateway', async t => {
  const dom = mountPwa(t); equal(normalizeMaxAttachments(undefined), 6); equal(normalizeMaxAttachments(0), 1);
  equal(normalizeMaxAttachments(99), 12); equal(normalizeMaxAttachments(8.4), 8); equal(readMaxAttachments(), 6);
  equal(writeMaxAttachments(9), 9); equal(readMaxAttachments(), 9); writeMaxAttachments(6);
  const saved = saveCustomTheme({ name: '多图主题', theme: 'dark', palette: 'obsidian', wallpaper: 'none', maxAttachments: 10 }, []); equal(saved.ok, true);
  equal(saved.theme.maxAttachments, 10); const loadedThemes = readCustomThemes(); equal(loadedThemes[0]?.maxAttachments, 10);
  const legacySaved = saveCustomTheme({ name: '旧主题', theme: 'light', palette: 'linen', wallpaper: 'none' }, loadedThemes); equal(legacySaved.theme.maxAttachments, 6);
  const menuHost = document.createElement('div'); document.body.appendChild(menuHost); const sliderEvents = [];
  renderMobileMoreMenu(menuHost, {
    open: true, section: 'appearance', maxAttachments: 9, onSelectSection: () => {}, onSelectMaxAttachments: (val, meta) => sliderEvents.push({ val, meta }),
    onToggleComposerFooterItem: () => {}
  });
  match(menuHost.textContent, /附件 9/);
  renderMobileMoreMenu(menuHost, {
    open: true, section: 'composerFooter', maxAttachments: 9, onSelectSection: () => {}, onSelectMaxAttachments: (val, meta) => sliderEvents.push({ val, meta }),
    onToggleComposerFooterItem: () => {}
  });
  const slider = query(menuHost, 'input[type="range"][aria-label="单次附件数量上限"]'); check(slider); equal(slider.min, '1');
  equal(slider.max, '12'); equal(slider.value, '9'); slider.value = '11';
  slider.dispatchEvent(new window.Event('input', { bubbles: true })); slider.dispatchEvent(new window.Event('change', { bubbles: true }));
  deepEqual(sliderEvents, [{ val: 11, meta: { commit: false } }, { val: 11, meta: { commit: true } }]); const h = makeHarness(dom, { layoutMode: 'mobile' });
  const { codexCtrl: controller, refs, state } = h; controller.switchEngine('codex'); await controller.refreshAll();
  await controller.selectThread('thr-1');
  state.codex.draftMedia = Array.from({ length: 2 }, (_, i) => ({ id: `m-${i}`, kind: 'image', name: `${i}.png`, previewUrl: 'data:image/png;base64,AAAA' }));
  controller.syncComposerControls(); match(refs.composerFooter.textContent, /\+\s*2\/6/); state.maxAttachments = 8;
  state.codex.draftMedia = Array.from({ length: 6 }, (_, i) => ({ id: `m-${i}`, kind: 'image', name: `${i}.png`, previewUrl: 'data:image/png;base64,AAAA' }));
  controller.syncComposerControls(); match(refs.composerFooter.textContent, /\+\s*6\/8/); query(refs.composerFooter, '.rc-attach-btn').click();
  equal(query(refs.attachPopover, '[data-attach-kind="image"]')?.disabled, false); query(refs.composerFooter, '.rc-attach-btn').click();
  state.codex.draftMedia = Array.from({ length: 8 }, (_, i) => ({ id: `m-${i}`, kind: 'image', name: `${i}.png`, previewUrl: 'data:image/png;base64,AAAA' }));
  await controller.attachFiles([{ name: 'ninth.png', type: 'image/png', size: 100 }]); equal(state.actionError, '单次最多附带 8 个附件'); state.activeEngine = 'agy';
  state.selectedId = '11111111-1111-4111-8111-111111111111';
  state.draftMedia = Array.from({ length: 8 }, (_, i) => ({ id: `a-${i}`, name: `${i}.png`, previewUrl: 'data:image/png;base64,AAAA' })); state.actionError = '';
  const agyActions = createConvoActionHandlers({
    state, getWsClient: () => h.wsClient, canSteer: () => true, getActiveEngine: () => 'agy', getCodexCtrl: () => controller, createIdempotencyKey: () => 'idem-att',
    setActionNotice: () => {}, syncComposerControls: () => {}, renderDetailTimeline: () => {}, fetchAndRenderSnapshot: () => {}, refreshAllData: () => {}
  });
  await agyActions.attachImageFiles([{ name: 'ninth.png', type: 'image/png', size: 100 }]); equal(state.actionError, '单次最多附带 8 个附件');
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'remote', 'pwa', 'src', 'app.mjs'), 'utf8');
  match(appSrc, /maxAttachments:\s*normalizeMaxAttachments\(state\.maxAttachments\)/); match(appSrc, /if\s*\(pack\.maxAttachments\s*!==\s*undefined\)/); let sentMediaCount = 0;
  const rpc = createCodexRpcHandler({
    codexAdapter: { async sendMessage({ media }) { sentMediaCount = Array.isArray(media) ? media.length : 0; return { ok: true, turnId: 'turn-m' }; } }, auditLog: { append() {} }
  });
  const mkImgs = (n) => Array.from({ length: n }, (_, i) => ({ name: `p${i}.png`, mimeType: 'image/png', dataBase64: 'AAAA' }));
  const rpcCtx = { device: { deviceId: 'dev-1', role: 'steer' } };
  const res6 = await rpc.handle('codex.thread.send', { threadId: 'thr-1', text: 'six', media: mkImgs(6) }, rpcCtx); equal(res6.ok, true); equal(sentMediaCount, 6);
  const res12 = await rpc.handle('codex.thread.send', { threadId: 'thr-1', text: 'twelve', media: mkImgs(12) }, rpcCtx); equal(res12.ok, true); equal(sentMediaCount, 12);
  const res13 = await rpc.handle('codex.thread.send', { threadId: 'thr-1', text: 'thirteen', media: mkImgs(13) }, rpcCtx); equal(res13.ok, false);
  equal(res13.error, 'too_many_media_items');
});
