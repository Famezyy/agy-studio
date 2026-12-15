/**
 * AGY Studio Remote PWA — More / Settings Menu Controller
 * Manages settings navigation state, theme/palette/glass/wallpaper bindings,
 * native keep-alive/update actions, and layout switching.
 */
import { DEFAULT_PALETTE_ID, getPaletteMeta, normalizePaletteId, THEME_PALETTES } from './theme-palettes.mjs';
import {
  checkNativeAppUpdate, getNativeAppBrightness, getNativeAppVersion, isNativeAndroidApp,
  isNativeKeepAliveEnabled, openNativeDownloads, openNativeSettingsDialog, setNativeKeepAliveEnabled,
  supportsNativeAppBrightness, supportsNativeDownloads, syncNativeAppTheme, updateNativeKeepAliveState,
} from './native-bridge.mjs';
import {
  applyBrightnessPrefs, formatBrightnessDelta, normalizeBrightnessDarkOnly, normalizeBrightnessDelta,
  normalizeBrightnessFixed, normalizeBrightnessMode, normalizeMaxAttachments, writeBrightnessPrefs,
} from './wallpaper.mjs';
import {
  applyLiquidGlassPref, applyThemePref, buildKeepAliveState, navigateToReauth, readLiquidGlassPref, saveComposerFooterVis,
} from './mobile-enhancements.mjs';

const resolveVal = (v) => (typeof v === 'function' ? v() : v);
const finNum = (v, def) => (Number.isFinite(Number(v)) ? Number(v) : def);

export function createMoreMenuController(cfg) {
  const { state, getMenuEl, getWsClient, renderMenu, formatPresetBadge, layoutButtonLabel, alertManager, setActionNotice, writeLayoutPref, applyLayoutAttrs, renderSidebarList, renderStudioPanels, refreshAllData, handleUnpairDevice } = cfg;
  let activeSection = '';
  let appearanceRev = 0;

  function render() {
    if (!state.moreMenuOpen) activeSection = '';
    const rttSuffix = state.wsStatus === 'connected' && state.wsRttMs > 0 ? ` · ${state.wsRttMs}ms` : '';
    const rawEngine = resolveVal(cfg.activeEngine);
    const engine = rawEngine === 'codex' || (!rawEngine && state.activeEngine === 'codex') ? 'codex' : 'agy';
    const codexStateStr = String(resolveVal(cfg.codexStatus) ?? state.codex?.status ?? 'stopped');
    const codexReady = codexStateStr === 'ready' || codexStateStr === 'running' || codexStateStr === 'connected';
    const codexAttached = state.codex && 'hostAttached' in state.codex ? Boolean(state.codex.hostAttached) : codexReady;
    const codexPort = state.codex?.cdpPort || 0;
    const baseHostLine = engine === 'codex'
      ? (state.wsStatus === 'connected' && codexAttached ? (codexPort ? `Codex 桌面 CDP 在线 (${codexPort})` : 'Codex 桌面 CDP 在线') : 'Codex 桌面未连接 · 只读')
      : (state.hostAttached ? `AGY 桌面 CDP 在线 (${state.source || 'cdp'})` : '宿主离线 · 只读');
    const heroOnline = Boolean(state.wsStatus === 'connected' && (engine === 'codex' ? codexAttached : state.hostAttached));
    const nativeMode = isNativeAndroidApp();
    const brightSup = supportsNativeAppBrightness();
    const nativeVer = nativeMode ? getNativeAppVersion() : '';
    const keepAliveOn = nativeMode ? isNativeKeepAliveEnabled() : false;
    const canSwitchTheme = typeof cfg.themeButtonLabel === 'function' && typeof cfg.writeThemePref === 'function';
    const canSwitchPalette = typeof cfg.writePalettePref === 'function';
    const canSwitchGlass = typeof cfg.writeLiquidGlassPref === 'function';
    const glassState = applyLiquidGlassPref(typeof state.liquidGlassPref === 'boolean' ? state.liquidGlassPref : undefined);
    const currentPalette = normalizePaletteId(state.palettePref || DEFAULT_PALETTE_ID);
    const darkMql = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    const isDarkTheme = state.themePref === 'dark' || (state.themePref !== 'light' && Boolean(darkMql?.matches));
    const isDesktopMode = typeof cfg.getLayoutMode === 'function' && cfg.getLayoutMode() === 'desktop';
    const resolvedPerm = (resolveVal(cfg.codexDefaultPermMode) ?? state.codex?.defaultPermissionMode) === 'full-access' ? 'full-access' : 'approval';
    const resolvedBusy = (resolveVal(cfg.codexBusySendMode) ?? state.codex?.busySendMode) === 'steer' ? 'steer' : 'queue';
    const resolvedAgyBusy = (resolveVal(cfg.agyBusySendMode) ?? state.agyBusySendMode) === 'steer' ? 'steer' : 'queue';
    const rawShowThink = resolveVal(cfg.codexShowThinking);
    const resolvedShowThink = rawShowThink != null ? Boolean(rawShowThink) : Boolean(state.codex?.showThinking);

    const pass = (fn, map = fn) => (typeof fn === 'function' ? map : null);
    const wrapRender = (fn) => pass(fn, (...args) => { fn(...args); render(); });
    const wrapRev = (fn, syncNative = false) => pass(fn, (v) => {
      fn(v);
      if (syncNative && nativeMode) syncNativeAppTheme(state.themePref || 'auto', normalizePaletteId(state.palettePref));
      appearanceRev += 1;
      render();
    });
    const closeAnd = (fn) => () => { state.moreMenuOpen = false; render(); fn(); };
    const applyThemeSel = (next) => {
      state.themePref = next;
      cfg.writeThemePref(next);
      applyThemePref(next, currentPalette);
      if (nativeMode) syncNativeAppTheme(next, currentPalette);
      if (brightSup) applyBrightnessPrefs(state, next);
      cfg.onThemeConfigEdited?.();
      render();
      setActionNotice(`已切换${cfg.themeButtonLabel(next)}`);
    };
    const mkBrightSlider = (key, normFn) => brightSup ? (val, { commit = true } = {}) => {
      const norm = normFn(val);
      state[key] = norm;
      applyBrightnessPrefs(state, state.themePref || 'auto');
      if (commit) { writeBrightnessPrefs({ [key]: norm }); cfg.onThemeConfigEdited?.(); }
    } : null;

    const nativeBright = brightSup && activeSection === 'appearance' ? getNativeAppBrightness() : null;
    const systemBrightnessPct = nativeBright && Number.isFinite(Number(nativeBright.systemPct)) ? Number(nativeBright.systemPct) : -1;

    renderMenu(getMenuEl(), {
      open: state.moreMenuOpen,
      section: activeSection,
      onSelectSection: (nextSection) => {
        activeSection = nextSection || '';
        if (['appearance', 'wallpaper', 'palette', 'composerFooter'].includes(activeSection) && cfg.onOpenAppearanceSection?.()) appearanceRev += 1;
        render();
      },
      onClose: () => { state.moreMenuOpen = false; activeSection = ''; render(); },
      hostLine: `${baseHostLine}${rttSuffix}`,
      hostOnline: heroOnline,
      activeEngine: engine,
      codexAvailability: state.wsStatus === 'connected' ? state.codex?.cdpAvailability || (codexAttached ? 'ready' : 'unknown') : 'disconnected',
      onCheckCodex: cfg.onCheckCodex || null,
      onSelectEngine: pass(cfg.onSelectEngine),
      codexDefaultPermMode: resolvedPerm,
      onSelectCodexDefaultPermMode: wrapRender(cfg.onSelectCodexDefaultPermMode),
      codexBusySendMode: resolvedBusy,
      onSelectCodexBusySendMode: wrapRender(cfg.onSelectCodexBusySendMode),
      agyBusySendMode: resolvedAgyBusy,
      onSelectAgyBusySendMode: wrapRender(cfg.onSelectAgyBusySendMode),
      codexShowThinking: resolvedShowThink,
      onToggleCodexShowThinking: wrapRender(cfg.onToggleCodexShowThinking),
      deviceLine: state.identity?.deviceName || '',
      role: state.identity?.role || 'observe',
      presetLabel: engine === 'codex' ? (state.codex?.account?.planType ? `CODEX · ${String(state.codex.account.planType).toUpperCase()}` : 'CODEX') : formatPresetBadge(state.globalPreset).label,
      newChatTurboEnabled: Boolean(state.newChatTurboDefault),
      alertsEnabled: typeof alertManager.isEnabled === 'function' ? alertManager.isEnabled() : true,
      keepAliveEnabled: keepAliveOn,
      listStyle: state.sidebarGroupBy || 'auto',
      listStyleLabel: pass(cfg.onToggleSidebarGroupBy)
        ? state.sidebarGroupBy === 'auto'
          ? `列表风格: 跟随桌面 (${state.studioOverview?.studioPrefs?.desktopSidebarListStyle === 'flat' ? '平铺' : '按项目'})`
          : state.sidebarGroupBy === 'project' ? '列表风格: 按项目 (官方)' : '列表风格: 平铺'
        : '',
      newChatTurboLabel: engine !== 'codex' && typeof cfg.onToggleNewChatTurboDefault === 'function' ? (state.newChatTurboDefault ? '新会话默认确认 TURBO: 开启' : '新会话默认确认 TURBO: 关闭') : '',
      themePref: state.themePref || 'auto',
      themeLabel: canSwitchTheme ? cfg.themeButtonLabel(state.themePref || 'auto') : '',
      paletteId: currentPalette,
      paletteLabel: canSwitchPalette ? getPaletteMeta(currentPalette).name : '',
      palettePresets: canSwitchPalette ? THEME_PALETTES : [],
      liquidGlassWanted: canSwitchGlass ? glassState.wanted : null,
      liquidGlassEffective: canSwitchGlass ? glassState.on : null,
      liquidGlassFallback: canSwitchGlass ? Boolean(glassState.wanted && !glassState.on) : false,
      liquidGlassLevel: state.liquidGlassLevel || 'medium',
      onSelectGlassLevel: wrapRender(cfg.onSelectGlassLevel),
      wallpaperId: state.wallpaperId || 'none',
      wallpaperTone: state.wallpaperTone || 'balanced',
      wallpaperOpacity: finNum(state.wallpaperOpacity, 82),
      wallpaperBlurPx: finNum(state.wallpaperBlurPx, 0),
      cardRadiusPx: finNum(state.cardRadiusPx, 18),
      surfaceAlpha: finNum(state.surfaceAlpha, 64),
      wallpaperCustomUrl: state.wallpaperCustomUrl || '',
      projectGapPx: finNum(state.projectGapPx, 6),
      brightnessMode: normalizeBrightnessMode(state.brightnessMode),
      brightnessDelta: normalizeBrightnessDelta(state.brightnessDelta),
      brightnessFixed: normalizeBrightnessFixed(state.brightnessFixed),
      brightnessDarkOnly: normalizeBrightnessDarkOnly(state.brightnessDarkOnly),
      systemBrightnessPct,
      systemBrightnessAutomatic: nativeBright?.systemAutomatic === true,
      onSelectBrightnessMode: brightSup ? (nextMode) => {
        const norm = normalizeBrightnessMode(nextMode);
        if (normalizeBrightnessMode(state.brightnessMode) === norm) return;
        state.brightnessMode = norm;
        writeBrightnessPrefs({ brightnessMode: norm });
        applyBrightnessPrefs(state, state.themePref || 'auto');
        cfg.onThemeConfigEdited?.();
        appearanceRev += 1;
        render();
        setActionNotice(norm === 'delta' ? `App 亮度：跟随系统 ${formatBrightnessDelta(state.brightnessDelta)}` : norm === 'fixed' ? `App 亮度：固定 ${normalizeBrightnessFixed(state.brightnessFixed)}%` : 'App 亮度：跟随系统');
      } : null,
      onSelectBrightnessDelta: mkBrightSlider('brightnessDelta', normalizeBrightnessDelta),
      onSelectBrightnessFixed: mkBrightSlider('brightnessFixed', normalizeBrightnessFixed),
      onToggleBrightnessDarkOnly: brightSup ? () => {
        const next = !normalizeBrightnessDarkOnly(state.brightnessDarkOnly);
        state.brightnessDarkOnly = next;
        writeBrightnessPrefs({ brightnessDarkOnly: next });
        applyBrightnessPrefs(state, state.themePref || 'auto');
        cfg.onThemeConfigEdited?.();
        appearanceRev += 1;
        render();
        setActionNotice(next ? 'App 亮度已设为：仅深色主题生效' : 'App 亮度已设为：浅色与深色均生效');
      } : null,
      customThemes: Array.isArray(state.customThemes) ? state.customThemes : [],
      activeCustomThemeId: state.activeCustomThemeId || '',
      appearanceRev,
      onApplyThemePack: wrapRev(cfg.onApplyThemePack, true),
      onApplyCustomTheme: wrapRev(cfg.onApplyCustomTheme, true),
      onSaveCustomTheme: wrapRev(cfg.onSaveCustomTheme),
      onDeleteCustomTheme: wrapRev(cfg.onDeleteCustomTheme),
      onSelectWallpaper: wrapRev(cfg.onSelectWallpaper),
      onSelectWallpaperTone: wrapRev(cfg.onSelectWallpaperTone),
      onSelectWallpaperOpacity: pass(cfg.onSelectWallpaperOpacity),
      onSelectWallpaperBlur: pass(cfg.onSelectWallpaperBlur),
      onSelectCardRadius: pass(cfg.onSelectCardRadius),
      onSelectSurfaceAlpha: pass(cfg.onSelectSurfaceAlpha),
      onPickCustomWallpaper: pass(cfg.onPickCustomWallpaper, (file) => Promise.resolve(cfg.onPickCustomWallpaper(file)).finally(() => { appearanceRev += 1; render(); })),
      onSelectProjectGap: pass(cfg.onSelectProjectGap),
      isDarkTheme,
      layoutPref: state.layoutPref || 'auto',
      layoutLabel: layoutButtonLabel(state.layoutPref),
      overviewLabel: isDesktopMode ? (state.overviewCollapsed ? '展开概览面板' : '收起概览面板') : '查看配额与概览',
      alertLabel: alertManager.getAlertLabel(),
      alertProjectLabel: typeof alertManager.getAlertProjectLabel === 'function' ? alertManager.getAlertProjectLabel() : '',
      alertProjectEnabled: typeof alertManager.isIncludeProjectEnabled === 'function' ? alertManager.isIncludeProjectEnabled() : true,
      composerFooterVis: state.composerFooterVis || { context: true, speed: true, quota: true },
      maxAttachments: normalizeMaxAttachments(state.maxAttachments),
      onSelectMaxAttachments: pass(cfg.onSelectMaxAttachments),
      onToggleComposerFooterItem: pass(cfg.syncComposerControls, (key) => {
        if (!['context', 'speed', 'quota'].includes(key)) return;
        const cur = state.composerFooterVis || { context: true, speed: true, quota: true };
        const next = saveComposerFooterVis({ ...cur, [key]: cur[key] === false });
        state.composerFooterVis = next;
        cfg.syncComposerControls();
        cfg.onThemeConfigEdited?.();
        render();
        setActionNotice(`${next[key] ? '已显示' : '已隐藏'}输入框底部：${{ context: '上下文占用', speed: 'Token 速度', quota: '剩余额度' }[key]}`);
      }),
      nativeVersion: nativeVer,
      keepAliveLabel: nativeMode ? (keepAliveOn ? '后台常驻监听：已开启' : '后台常驻监听：已关闭') : '',
      updateLabel: nativeMode ? (nativeVer ? `检查 App 更新 (v${nativeVer})` : '检查 App 更新') : '',
      onToggleListStyle: pass(cfg.onToggleSidebarGroupBy, () => { cfg.onToggleSidebarGroupBy(); cfg.onThemeConfigEdited?.(); render(); }),
      onToggleNewChatTurboDefault: wrapRender(cfg.onToggleNewChatTurboDefault),
      onReconnectNow: state.wsStatus !== 'connected' ? closeAnd(() => (state.wsStatus === 'auth_expired' ? navigateToReauth() : getWsClient?.()?.reconnectNow?.())) : null,
      onToggleKeepAlive: nativeMode ? () => {
        const want = !isNativeKeepAliveEnabled(), actual = setNativeKeepAliveEnabled(want);
        if (actual) updateNativeKeepAliveState(buildKeepAliveState(state, { unreadIds: alertManager?.getUnreadIds?.() || [] }));
        render();
        setActionNotice(want && !actual ? '系统当前限制开启后台常驻监听，请检查电池优化设置' : actual ? '已开启后台常驻监听（通知栏可查看状态）' : '已关闭后台常驻监听');
      } : null,
      onCheckForUpdate: nativeMode ? closeAnd(() => checkNativeAppUpdate(false)) : null,
      onToggleAlerts: () => { const next = alertManager.toggleAlerts(); render(); setActionNotice(next ? '已开启完成与审批提醒' : '已关闭完成与审批提醒'); },
      onToggleAlertProject: pass(alertManager.toggleIncludeProject, () => { const next = alertManager.toggleIncludeProject(); render(); setActionNotice(next ? '通知已开启显示项目名' : '通知已关闭显示项目名'); }),
      onSelectTheme: canSwitchTheme ? (m) => { const next = m === 'light' || m === 'dark' ? m : 'auto'; if (state.themePref !== next) applyThemeSel(next); } : null,
      onCycleTheme: canSwitchTheme ? () => { const order = ['auto', 'light', 'dark']; applyThemeSel(order[(order.indexOf(order.includes(state.themePref) ? state.themePref : 'auto') + 1) % 3]); } : null,
      onToggleLiquidGlass: canSwitchGlass ? () => {
        const nextWanted = !(typeof state.liquidGlassPref === 'boolean' ? state.liquidGlassPref : readLiquidGlassPref());
        state.liquidGlassPref = nextWanted;
        cfg.writeLiquidGlassPref(nextWanted);
        const applied = applyLiquidGlassPref(nextWanted);
        cfg.onThemeConfigEdited?.();
        render();
        setActionNotice(nextWanted && !applied.on ? '当前设备不支持模糊或已开启「降低透明度」，已按关闭显示' : nextWanted ? '已开启液态玻璃效果' : '已关闭液态玻璃效果');
      } : null,
      onSelectPalette: canSwitchPalette ? (pid) => {
        const next = normalizePaletteId(pid);
        state.palettePref = next;
        cfg.writePalettePref(next);
        applyThemePref(state.themePref || 'auto', next);
        if (nativeMode) syncNativeAppTheme(state.themePref || 'auto', next);
        cfg.onThemeConfigEdited?.();
        render();
        setActionNotice(`已切换配色：${getPaletteMeta(next).name}`);
      } : null,
      onCycleLayout: () => {
        const order = ['auto', 'desktop', 'mobile'];
        const next = order[(order.indexOf(state.layoutPref) + 1) % 3];
        state.layoutPref = next;
        writeLayoutPref(next);
        cfg.onThemeConfigEdited?.();
        state.moreMenuOpen = false;
        applyLayoutAttrs();
        renderSidebarList();
      },
      onOpenOverview: () => {
        state.moreMenuOpen = false;
        if (isDesktopMode && typeof cfg.onToggleDesktopOverview === 'function') { cfg.onToggleDesktopOverview(); render(); return; }
        state.mobileTab = 'overview';
        state.mobileView = 'list';
        applyLayoutAttrs();
        renderStudioPanels();
        if (state.activeEngine !== 'codex') cfg.refreshStudioOverview?.(state.selectedId, { force: true });
      },
      onRefreshAll: closeAnd(refreshAllData),
      onOpenDownloads: nativeMode && supportsNativeDownloads() ? () => { if (!openNativeDownloads()) return setActionNotice('暂时无法打开下载管理'); state.moreMenuOpen = false; render(); } : null,
      onOpenNativeSettings: nativeMode ? closeAnd(openNativeSettingsDialog) : null,
      onUnpair: () => handleUnpairDevice(),
    });
  }
  return { render };
}
