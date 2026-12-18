import { clickFor, clickAndSettle, keyAndSettle, desktopCases } from './harness-common.mjs';
import { computeContrastRatio, parseCssRgba } from './audit-checks.mjs';

const waitForWallpaper = (page) => page.waitForFn(() => document.documentElement.getAttribute('data-agy-wallpaper') === 'on'
  && document.getElementById('agy-appearance-bg-img')?.naturalWidth > 0, { timeoutMs: 8000 });

async function inspectGlass(page, selectors) {
  const info = await page.evalFn((targets) => {
    const bg = document.getElementById('agy-appearance-bg');
    const details = { hasHoleAttr: document.body.getAttribute('data-has-browser-hole'), bgDisplay: bg ? getComputedStyle(bg).display : '', bgOpacity: bg ? getComputedStyle(bg).opacity : '',
      bgImgNaturalW: document.getElementById('agy-appearance-bg-img')?.naturalWidth || 0,
      ovInnerEnhanced: document.querySelector('[data-testid="overview-panel"]')?.getAttribute('data-ag-ov-enhanced') || '' };
    for (const [key, selector] of Object.entries(targets)) {
      const el = document.querySelector(selector), style = el && getComputedStyle(el);
      details[`${key}Bg`] = style?.backgroundColor || '';
      details[`${key}Backdrop`] = style?.backdropFilter || style?.webkitBackdropFilter || 'none';
    }
    return details;
  }, selectors);
  for (const key of Object.keys(selectors)) info[`${key}Alpha`] = parseCssRgba(info[`${key}Bg`])?.a ?? -1;
  return info;
}

export function getDesktopPhase2Scenarios(baseUrl, helpers) {
  const { sleep, mkAssert } = helpers;
  const scenario = desktopCases(baseUrl, helpers);
  return [
    scenario('appearance-studio-l3-light', 'Appearance Studio L3 Panel: Preview, Wallpaper Tiles, Sliders, Accent & Radius (Light)', 1440, 900, 'light', 'appearance settings l3 light',
      async ({ page, open, drawer, capture, finish }) => {
        await open('#agy-studio-sidebar-entry');
        await drawer();
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-nav="appearance"]', '#agy-maga-settings-drawer [data-ms-nav="appearance-wallpaper"]', 5000, false);
        await clickAndSettle(page, '#agy-maga-settings-drawer [data-ms-seg-key="appearanceAccent"][data-ms-seg-val="terracotta"]', 120);
        await clickAndSettle(page, '#agy-maga-settings-drawer [data-ms-seg-key="appearanceRadiusScale"][data-ms-seg-val="rounded"]', 160);
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-nav="appearance-wallpaper"]', '#agy-maga-settings-drawer .agy-ap-preview', 5000, false);
        await page.waitForFn('Array.from(document.querySelectorAll("#agy-maga-settings-drawer .agy-ap-tile-img")).filter((i) => i.complete && i.naturalWidth > 0).length >= 10', { timeoutMs: 6000 });
        await sleep(160);
        // Select wallpaper preset wp-01 and tune sliders sequentially
        await clickAndSettle(page, '#agy-maga-settings-drawer [data-ms-wp="wp-01"]', 180);
        for (const [key, val] of [['appearanceWallpaperOpacity', 52], ['appearanceWallpaperBlur', 12], ['appearanceWallpaperDim', 40]]) {
          await page.evalFn((key, value) => {
            const el = document.querySelector(`#agy-maga-settings-drawer input[data-ms-ap-range="${key}"]`);
            if (!el) return;
            el.value = value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }, key, String(val));
          await sleep(110);
        }
        await sleep(120);
        const info = await page.evalFn(() => {
          const root = document.documentElement;
          const tiles = Array.from(document.querySelectorAll('#agy-maga-settings-drawer .agy-ap-tile'));
          const imgs = Array.from(document.querySelectorAll('#agy-maga-settings-drawer .agy-ap-tile-img'));
          const loadedImgs = imgs.filter((i) => i.complete && i.naturalWidth > 0).length;
          const pvImg = document.querySelector('#agy-maga-settings-drawer .agy-ap-preview-img');
          const bgImg = document.getElementById('agy-appearance-bg-img');
          return {
            hasPreview: Boolean(document.querySelector('#agy-maga-settings-drawer .agy-ap-preview')), tileCount: tiles.length,
            presetImgCount: imgs.length, loadedImgs, previewImgLoaded: Boolean(pvImg && pvImg.complete && pvImg.naturalWidth > 0),
            bgImgLoaded: Boolean(bgImg && bgImg.complete && bgImg.naturalWidth > 0), wallpaperAttr: root.getAttribute('data-agy-wallpaper'),
            accentAttr: root.getAttribute('data-agy-accent'), radiusAttr: root.getAttribute('data-agy-radius'),
            opVal: document.querySelector('[data-ms-ap-val="appearanceWallpaperOpacity"]')?.textContent || '',
            blurVal: document.querySelector('[data-ms-ap-val="appearanceWallpaperBlur"]')?.textContent || '',
            dimVal: document.querySelector('[data-ms-ap-val="appearanceWallpaperDim"]')?.textContent || '',
          };
        });
        await capture('appearance-studio-l3-light', '#agy-maga-settings-drawer');
        return finish(info, [
          mkAssert('appearance preview card mounted', info.hasPreview, { selector: '.agy-ap-preview', detail: info }),
          mkAssert('all 11 wallpaper tiles mounted and 10 preset thumbnails loaded', info.tileCount >= 11 && info.loadedImgs >= 10, { selector: '.agy-ap-grid', detail: info }),
          mkAssert('preview and background wallpaper images loaded cleanly', info.previewImgLoaded && info.bgImgLoaded, { selector: '#agy-appearance-bg-img', detail: info }),
          mkAssert('wallpaper, accent, and radius root tokens applied', info.wallpaperAttr === 'on' && info.accentAttr === 'terracotta' && info.radiusAttr === 'rounded', { selector: 'html', detail: info }),
          mkAssert('slider calibration values reflected in UI', info.opVal === '52%' && info.blurVal === '12px' && info.dimVal === '40%', { selector: '.agy-ap-slider-val', detail: info }),
        ]);
      }),
    scenario('appearance-true-glass-light', 'Appearance Studio True Glass Single-Layer Alpha/Blur & Drawer Header Translucency (Light)', 1440, 900, 'light', 'appearance glass light',
      async ({ page, open, drawer, capture, finish }) => {
        await open('#agy-appearance-bg-img', { wallpaper: 'wp-01' });
        await waitForWallpaper(page);
        await sleep(200);
        const glassShell = await inspectGlass(page, {
          outerSb: '.host-left-sidebar.bg-sidebar', nestedSb: '.host-left-sidebar.bg-sidebar .bg-sidebar',
          ovOuter: '[data-testid="overview-panel-host-sibling"]', ovInner: '[data-testid="overview-panel"]',
        });
        await capture('appearance-true-glass-light-shell');
        await drawer();
        await sleep(200);
        const drawerGlass = await inspectGlass(page, { drawer: '#agy-maga-settings-drawer', header: '#agy-maga-settings-drawer .agy-ms-header' });
        await capture('appearance-true-glass-light-drawer', '#agy-maga-settings-drawer');
        const meta = { ...glassShell, ...drawerGlass };
        return finish(meta, [
          mkAssert('wallpaper layer visible and image loaded', glassShell.bgDisplay === 'block' && glassShell.bgImgNaturalW > 0, { selector: '#agy-appearance-bg-img', detail: meta }),
          mkAssert('outer sidebar has single-layer translucent glass and blur', glassShell.outerSbAlpha > 0 && glassShell.outerSbAlpha < 1 && glassShell.outerSbBackdrop !== 'none', { selector: '.host-left-sidebar.bg-sidebar', detail: meta }),
          mkAssert('nested .bg-sidebar has backdropFilter none and transparent bg', glassShell.nestedSbBackdrop === 'none' && glassShell.nestedSbAlpha === 0, { code: 'nested_sidebar_glass_stacking', selector: '.bg-sidebar .bg-sidebar', detail: meta }),
          mkAssert('outer overview host-sibling has translucent glass and blur', glassShell.ovOuterAlpha > 0 && glassShell.ovOuterAlpha < 1 && glassShell.ovOuterBackdrop !== 'none', { selector: '[data-testid="overview-panel-host-sibling"]', detail: meta }),
          mkAssert('inner overview panel has backdropFilter none and transparent bg', glassShell.ovInnerBackdrop === 'none' && glassShell.ovInnerAlpha === 0, { code: 'nested_overview_glass_stacking', selector: '[data-testid="overview-panel"]', detail: meta }),
          mkAssert('settings drawer .agy-ms-header preserves translucency (alpha < 1)', drawerGlass.headerAlpha < 1, { code: 'settings_drawer_header_opaque_glass', selector: '#agy-maga-settings-drawer .agy-ms-header', detail: meta }),
        ]);
      }),
    scenario('appearance-true-glass-dark', 'Appearance Studio True Glass Dark Tokens (html.dark vs data-ag-theme-mode) & Code Readability', 1440, 900, 'dark', 'appearance glass dark',
      async ({ page, open, shot, capture, finish }) => {
        await open('#agy-appearance-bg-img', { wallpaper: 'wp-01', themeAttr: 'both' });
        await waitForWallpaper(page);
        await sleep(200);
        await capture(null);
        await shot('appearance-true-glass-dark');
        const checkDarkTokens = () => {
          const cs = getComputedStyle(document.documentElement);
          const pre = document.querySelector('[data-markdown-root] pre');
          const sb = document.querySelector('.host-left-sidebar.bg-sidebar');
          const nestedSb = document.querySelector('.host-left-sidebar.bg-sidebar .bg-sidebar');
          return {
            wpBase: cs.getPropertyValue('--agy-wp-base').trim(),
            wpBg: cs.getPropertyValue('--agy-wp-bg').trim(),
            wpCode: cs.getPropertyValue('--agy-wp-code').trim(),
            preBg: pre ? getComputedStyle(pre).backgroundColor : '',
            preColor: pre ? getComputedStyle(pre).color : '',
            sbBg: sb ? getComputedStyle(sb).backgroundColor : '',
            nestedSbBackdrop: nestedSb ? (getComputedStyle(nestedSb).backdropFilter || 'none') : 'none',
          };
        };
        const bothTokens = await page.evalFn(checkDarkTokens);
        // Verify html.dark ONLY (without data-ag-theme-mode="dark") resolves dark glass tokens
        await open('#agy-appearance-bg-img', { wallpaper: 'wp-01', themeAttr: 'class' });
        await page.waitForFn('document.documentElement.getAttribute("data-agy-wallpaper") === "on"', { timeoutMs: 6000 });
        await sleep(140);
        const classOnlyTokens = await page.evalFn(checkDarkTokens);
        // Verify data-ag-theme-mode="dark" ONLY (without .dark class) resolves dark glass tokens
        await open('#agy-appearance-bg-img', { wallpaper: 'wp-01', themeAttr: 'attr' });
        await page.waitForFn('document.documentElement.getAttribute("data-agy-wallpaper") === "on"', { timeoutMs: 6000 });
        await sleep(140);
        const attrOnlyTokens = await page.evalFn(checkDarkTokens);
        const channels = (color) => {
          const rgb = parseCssRgba(color);
          return rgb ? [rgb.r, rgb.g, rgb.b] : [NaN];
        };
        const isDarkRgb = (color) => Math.max(...channels(color)) < 60;
        const isLightRgb = (color) => Math.min(...channels(color)) > 180;
        const meta = { bothTokens, classOnlyTokens, attrOnlyTokens };
        return finish(meta, [
          mkAssert('dark glass active with both class and theme attribute', isDarkRgb(bothTokens.sbBg) && bothTokens.nestedSbBackdrop === 'none', { selector: 'html', detail: meta }),
          mkAssert('code block retains dark readable surface over glass', isDarkRgb(bothTokens.preBg) && isLightRgb(bothTokens.preColor), { selector: '[data-markdown-root] pre', detail: meta }),
          mkAssert('html.dark alone activates dark glass tokens', isDarkRgb(classOnlyTokens.sbBg) && isDarkRgb(classOnlyTokens.preBg), { code: 'dark_glass_class_only_mismatch', selector: 'html.dark', detail: meta }),
          mkAssert('data-ag-theme-mode="dark" alone activates dark glass tokens', isDarkRgb(attrOnlyTokens.sbBg) && isDarkRgb(attrOnlyTokens.preBg), { code: 'dark_glass_attr_only_mismatch', selector: 'html[data-ag-theme-mode="dark"]', detail: meta }),
        ]);
      }),
    scenario('appearance-win32-true-glass', 'Appearance Win32 True Glass: Zero backdrop-filter Anywhere (I13 Parity) & Readability', 1280, 800, 'dark', 'appearance win32 glass i13',
      async ({ page, open, drawer, capture, finish }) => {
        await open('#agy-studio-sidebar-entry', { platform: 'win32', wallpaper: 'wp-02' });
        await waitForWallpaper(page);
        await drawer();
        await sleep(200);
        const info = await page.evalFn(() => {
          const hits = [];
          for (const el of document.querySelectorAll('*')) {
            const cs = getComputedStyle(el), bf = cs.backdropFilter || 'none';
            const wbf = cs.webkitBackdropFilter || 'none';
            if ((bf && bf !== 'none') || (wbf && wbf !== 'none')) {
              hits.push({ tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 60), backdropFilter: bf, webkitBackdropFilter: wbf });
            }
          }
          return {
            platform: document.documentElement.getAttribute('data-agy-platform'), perf: document.documentElement.getAttribute('data-agy-perf'),
            wallpaper: document.documentElement.getAttribute('data-agy-wallpaper'),
            bgImgNaturalW: document.getElementById('agy-appearance-bg-img')?.naturalWidth || 0, backdropFilterHits: hits,
          };
        });
        await capture('appearance-win32-true-glass', { checkWin32LiteAnimations: true });
        return finish(info, [
          mkAssert('win32 platform and wallpaper active', info.platform === 'win32' && info.wallpaper === 'on' && info.bgImgNaturalW > 0, { selector: 'html', detail: info }),
          mkAssert('zero elements use backdrop-filter on win32 (I13 parity)', info.backdropFilterHits.length === 0, { code: 'win32_backdrop_filter_violation', selector: '*', detail: info }),
        ]);
      }),
    scenario('appearance-browser-hole-guard', 'Appearance Browser-Hole Guard: Wallpaper Opacity 0 & Opaque Structural Shells', 1440, 900, 'light', 'appearance browser-hole guard',
      async ({ page, open, capture, finish }) => {
        await open('#agy-appearance-bg-img', { wallpaper: 'wp-01', browserHole: '1' });
        await page.waitForFn('document.documentElement.getAttribute("data-agy-wallpaper") === "on"', { timeoutMs: 8000 });
        await sleep(180);
        const info = await inspectGlass(page, { root: '#root', shell: '.agy-shell', inset: '.agy-inset-shell' });
        await capture('appearance-browser-hole-guard');
        return finish(info, [
          mkAssert('body has data-has-browser-hole="true"', info.hasHoleAttr === 'true', { selector: 'body', detail: info }),
          mkAssert('#agy-appearance-bg opacity is 0 over browser hole', Number(info.bgOpacity) === 0, { code: 'browser_hole_wallpaper_visible', selector: '#agy-appearance-bg', detail: info }),
          mkAssert('structural shells remain opaque over browser hole', info.rootAlpha >= 0.99 && info.shellAlpha >= 0.99 && info.insetAlpha >= 0.99, { code: 'browser_hole_shell_transparent', selector: '.agy-shell', detail: info }),
        ]);
      }),
    scenario('appearance-accent-contrast-sweep', 'Appearance Accent Preset Contrast Sweep Across Light & Dark (7 Presets · WCAG AA)', 1440, 900, 'light', 'appearance accent contrast',
      async ({ page, open, drawer, capture, finish }) => {
        const presets = ['default', 'terracotta', 'indigo', 'emerald', 'rose', 'amber', 'mono'], results = [];
        for (const theme of ['light', 'dark']) {
          await page.emulateMedia({ colorScheme: theme });
          await open('#agy-studio-sidebar-entry', { theme });
          await drawer();
          await clickFor(page, '#agy-maga-settings-drawer [data-ms-nav="appearance"]', '#agy-maga-settings-drawer .agy-ap-swatches', 5000, false);
          for (const preset of presets) {
            await clickAndSettle(page, `#agy-maga-settings-drawer [data-ms-seg-key="appearanceAccent"][data-ms-seg-val="${preset}"]`, 60);
            await clickFor(page, '#agy-maga-settings-drawer [data-ms-nav="appearance-wallpaper"]', '#agy-maga-settings-drawer .agy-ap-preview-pill', 5000, false);
            const sample = await page.evalFn((theme, preset) => {
              const pill = document.querySelector('#agy-maga-settings-drawer .agy-ap-preview-pill');
              const ov = document.querySelector('[data-testid="overview-panel"]');
              const pillCs = pill ? getComputedStyle(pill) : null;
              const rootCs = getComputedStyle(document.documentElement), pillFg = pillCs ? pillCs.color : '';
              const pillBg = pillCs ? pillCs.backgroundColor : '';
              return {
                theme, preset, accentAttr: document.documentElement.getAttribute('data-agy-accent') || '',
                accentToken: rootCs.getPropertyValue('--agy-accent').trim(), primaryToken: rootCs.getPropertyValue('--primary').trim(),
                ovBlueToken: ov ? getComputedStyle(ov).getPropertyValue('--ag-ov-blue').trim() : '', pillFg, pillBg,
              };
            }, theme, preset);
            const fg = parseCssRgba(sample.pillFg), bg = parseCssRgba(sample.pillBg);
            sample.pillContrast = fg && bg ? Math.round(computeContrastRatio({ ...fg, a: 1 }, bg) * 100) / 100 : 0;
            results.push(sample);
            await clickFor(page, '#agy-maga-settings-drawer [data-ms-action="back"]', '#agy-maga-settings-drawer .agy-ap-swatches', 5000, false);
          }
          await capture(`appearance-accent-sweep-${theme}`, '#agy-maga-settings-drawer');
        }
        const brokenTokens = results.filter((r) => !r.accentToken || !r.primaryToken || !r.ovBlueToken);
        const lowContrastPills = results.filter((r) => r.pillContrast < 4.5);
        const lowContrastSummary = lowContrastPills.map((r) => `${r.theme}/${r.preset} ${r.pillContrast}:1 (${r.pillFg} on ${r.pillBg})`).join('; ');
        return finish({ results }, [
          mkAssert('swept all 7 accent presets across Light and Dark (14 samples)', results.length === 14, { selector: '.agy-ap-swatches', detail: { count: results.length } }),
          mkAssert('no broken accent/primary/overview CSS tokens across presets', brokenTokens.length === 0, {
            code: 'accent_token_broken', selector: 'html',
            message: brokenTokens.length ? `broken accent tokens: ${brokenTokens.map((r) => `${r.theme}/${r.preset}`).join(', ')}` : 'no broken accent/primary/overview CSS tokens across presets',
            detail: { brokenTokens },
          }),
          mkAssert('all accent preview pills meet WCAG AA 4.5:1 contrast across Light and Dark', lowContrastPills.length === 0, {
            code: 'accent_pill_low_contrast', selector: '.agy-ap-preview-pill',
            message: lowContrastPills.length
              ? `accent preview pills below 4.5:1: ${lowContrastSummary}`
              : 'all accent preview pills meet WCAG AA 4.5:1 contrast across Light and Dark',
            detail: { lowContrastPills, results },
          }),
        ]);
      }),
    scenario('settings-l3-opus-codex-dark', 'Settings Cross-Review Checkpoints & GPT/Codex Channel Subviews (Dark)', 1440, 900, 'dark', 'settings l3 opus-gate codex dark',
      async ({ page, open, drawer, capture, finish }) => {
        await open('#agy-studio-sidebar-entry');
        await drawer();
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-nav="automation"]', '#agy-maga-settings-drawer [data-ms-action="toggle-review-guardrails"]', 5000, false);
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-action="toggle-review-guardrails"]', '#agy-maga-settings-drawer [data-ms-kind="opus-cp"]', 5000, false);
        await sleep(160);
        const beforeToggle = await page.eval('document.querySelector("#agy-maga-settings-drawer [data-ms-kind=\\"opus-cp\\"][data-ms-key=\\"plan\\"]")?.getAttribute("aria-checked")');
        await clickAndSettle(page, '#agy-maga-settings-drawer [data-ms-kind="opus-cp"][data-ms-key="plan"]', 120);
        const opusInfo = await page.evalFn(() => ({
          checkpointSwitches: document.querySelectorAll('#agy-maga-settings-drawer [data-ms-kind="opus-cp"]').length,
          afterToggle: document.querySelector('#agy-maga-settings-drawer [data-ms-kind="opus-cp"][data-ms-key="plan"]')?.getAttribute('aria-checked'),
          capSegments: document.querySelectorAll('#agy-maga-settings-drawer [data-ms-seg-key="opusGateMaxAutoPerSession"]').length,
        }));
        await capture('settings-l3-opus-gate-dark', '#agy-maga-settings-drawer');
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-action="back"]', '#agy-maga-settings-drawer [data-ms-nav="models"]', 5000, false);
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-nav="models"]', '#agy-maga-settings-drawer [data-ms-nav="models-codex"]', 5000, false);
        const codexSummary = await page.eval('document.querySelector("#agy-maga-settings-drawer [data-ms-nav=\\"models-codex\\"] .agy-ms-summary")?.textContent?.trim() || ""');
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-nav="models-codex"]', '#agy-maga-settings-drawer [data-ms-codex-channel="1"]', 5000, false);
        await sleep(180);
        await clickAndSettle(page, '#agy-maga-settings-drawer [data-ms-codex-mode="api_key"]', 160);
        const codexInfo = await page.evalFn((summary) => ({
          statusBadge: summary,
          hasBaseUrlInput: Boolean(document.querySelector('#agy-maga-settings-drawer [data-ms-codex-input="baseUrl"]')),
          hasApiKeyInput: Boolean(document.querySelector('#agy-maga-settings-drawer [data-ms-codex-input="apiKey"]')),
          effortBtns: document.querySelectorAll('#agy-maga-settings-drawer [data-ms-codex-effort]').length,
          hasSaveBtn: Boolean(document.querySelector('#agy-maga-settings-drawer [data-ms-action="codex-save-config"]')),
        }), codexSummary);
        await capture('settings-l3-codex-dark', '#agy-maga-settings-drawer');
        const meta = { beforeToggle, opusInfo, codexInfo };
        return finish(meta, [
          mkAssert('cross-review renders 3 checkpoints and toggles interactively', opusInfo.checkpointSwitches === 3 && opusInfo.afterToggle !== beforeToggle, { selector: '[data-ms-kind="opus-cp"]', detail: meta }),
          mkAssert('cross-review per-session cap controls present', opusInfo.capSegments >= 3, { selector: '[data-ms-seg-key="opusGateMaxAutoPerSession"]', detail: meta }),
          mkAssert('codex L3 renders status badge and switches cleanly to API Key relay form', Boolean(codexInfo.statusBadge) && codexInfo.hasBaseUrlInput && codexInfo.hasApiKeyInput && codexInfo.effortBtns === 4 && codexInfo.hasSaveBtn, { selector: '[data-ms-codex-channel="1"]', detail: meta }),
        ]);
      }),
    scenario('settings-l3-autocompact-git-light', 'Settings Auto-Compact & Git Parallel Workflow Subviews (Light)', 1440, 900, 'light', 'settings l3 auto-compact git-workflow light',
      async ({ page, open, drawer, capture, finish }) => {
        await open('#agy-studio-sidebar-entry');
        await drawer();
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-nav="automation"]', '#agy-maga-settings-drawer [data-ms-kind="ac-trigger"]', 5000, false);
        await sleep(160);
        const acInfo = await page.evalFn(() => ({
          triggerSwitches: document.querySelectorAll('#agy-maga-settings-drawer [data-ms-kind="ac-trigger"]').length,
          modeBtns: document.querySelectorAll('#agy-maga-settings-drawer [data-ms-seg-key="autoCompactMode"]').length,
          pctCapBtns: document.querySelectorAll('#agy-maga-settings-drawer [data-ms-seg-key="autoCompactHighWaterPct"]').length,
        }));
        await capture('settings-l3-autocompact-light', '#agy-maga-settings-drawer');
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-action="back"]', '#agy-maga-settings-drawer [data-ms-nav="rules"]', 5000, false);
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-nav="rules"]', '#agy-maga-settings-drawer [data-ms-nav="rules-git-repos"]', 5000, false);
        await sleep(140);
        const globalSegs = await page.eval('document.querySelectorAll("#agy-maga-settings-drawer [data-ms-seg-kind=\\"wf-global\\"]").length');
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-nav="rules-git-repos"]', '#agy-maga-settings-drawer .agy-ms-wf-proj-row', 5000, false);
        await sleep(180);
        const gitInfo = await page.evalFn((globalSegs) => ({
          globalSegs,
          projectRows: document.querySelectorAll('#agy-maga-settings-drawer .agy-ms-wf-proj-row').length,
          eventRows: document.querySelectorAll('#agy-maga-settings-drawer .agy-ms-wf-event-row').length,
        }), globalSegs);
        await capture('settings-l3-git-workflow-light', '#agy-maga-settings-drawer');
        const meta = { acInfo, gitInfo };
        return finish(meta, [
          mkAssert('auto-compact renders trigger switches, mode segments and threshold controls', acInfo.triggerSwitches === 2 && acInfo.modeBtns === 3 && acInfo.pctCapBtns >= 5, { selector: '[data-ms-kind="ac-trigger"]', detail: meta }),
          mkAssert('git workflow renders global policy, project tiers and recent block events', gitInfo.globalSegs >= 3 && gitInfo.projectRows >= 2 && gitInfo.eventRows >= 1, { selector: '.agy-ms-wf-proj-row', detail: meta }),
        ]);
      }),
    scenario('settings-l3-remote-update-dark', 'Settings Update Banner + Remote Control QR/Tunnel/Device Rows (Dark)', 1440, 900, 'dark', 'settings remote update dark',
      async ({ page, open, drawer, capture, finish }) => {
        await open('#agy-studio-sidebar-entry');
        await drawer();
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-nav="system"]', '#agy-maga-settings-drawer [data-ms-action="update-check"]', 5000, false);
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-action="update-check"]', '#agy-maga-settings-drawer .agy-ms-upd-panel', 5000, false);
        await sleep(180);
        const updInfo = await page.evalFn(() => ({
          hasPanel: Boolean(document.querySelector('#agy-maga-settings-drawer .agy-ms-upd-panel')),
          title: document.querySelector('#agy-maga-settings-drawer .agy-ms-upd-status-title')?.textContent?.trim() || '',
          notesCount: document.querySelectorAll('#agy-maga-settings-drawer .agy-ms-upd-notes li').length,
          hasPrimaryUpdateBtn: Boolean(document.querySelector('#agy-maga-settings-drawer [data-ms-action="update-arm"]')),
        }));
        await capture('settings-update-banner-dark', '#agy-maga-settings-drawer');
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-action="back"]', '#agy-maga-settings-drawer [data-ms-nav="remote"]', 5000, false);
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-nav="remote"]', '#agy-maga-settings-drawer .agy-ms-remote-dev-row', 5000, false);
        await clickAndSettle(page, '#agy-maga-settings-drawer [data-ms-remote-transport="cloudflare-access"]', 140);
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-remote-action="pair"]', '#agy-maga-settings-drawer .agy-ms-remote-qr-box svg', 5000, false);
        await sleep(180);
        const remoteInfo = await page.evalFn(() => ({
          statusTone: document.querySelector('#agy-maga-settings-drawer .agy-ms-remote-pill')?.getAttribute('data-tone') || '',
          hasTunnelStatus: Boolean(document.querySelector('#agy-maga-settings-drawer [data-ms-remote-tunnel-status]')),
          hasQrSvg: Boolean(document.querySelector('#agy-maga-settings-drawer .agy-ms-remote-qr-box svg')),
          qrCode: document.querySelector('#agy-maga-settings-drawer .agy-ms-remote-qr-code')?.textContent?.trim() || '',
          deviceRows: document.querySelectorAll('#agy-maga-settings-drawer .agy-ms-remote-dev-row').length,
        }));
        await capture('settings-l2-remote-dark', '#agy-maga-settings-drawer');
        const meta = { updInfo, remoteInfo };
        return finish(meta, [
          mkAssert('update banner displays release notes and one-click update button', updInfo.hasPanel && updInfo.notesCount >= 2 && updInfo.hasPrimaryUpdateBtn, { selector: '.agy-ms-upd-panel', detail: meta }),
          mkAssert('remote control renders tunnel status, SVG QR pairing, and paired devices', remoteInfo.statusTone === 'ok' && remoteInfo.hasTunnelStatus && remoteInfo.hasQrSvg && Boolean(remoteInfo.qrCode) && remoteInfo.deviceRows >= 2, { selector: '.agy-ms-remote-qr-stage', detail: meta }),
        ]);
      }),
    scenario('native-settings-view-light', 'Native Antigravity Settings Embedded Studio Settings Mount (Light)', 1440, 900, 'light', 'settings native-host light',
      async ({ page, open, capture, finish }) => {
        await open('[data-testid="settings-nav-item-ClaudeUX"]', { view: 'settings' });
        await clickFor(page, '[data-testid="settings-nav-item-ClaudeUX"]', '#ag-claude-ux-settings-panel #agy-maga-settings-root.is-page', 5000, false);
        await sleep(200);
        const l1Info = await page.evalFn(() => {
          const panel = document.getElementById('ag-claude-ux-settings-panel');
          const root = panel?.querySelector('#agy-maga-settings-root');
          return {
            navLabel: document.querySelector('#ag-claude-ux-settings-nav button span')?.textContent?.trim() || '',
            isPageMode: Boolean(root && root.classList.contains('is-page')), hasDrawerCloseBtn: Boolean(root?.querySelector('.agy-ms-close')),
            drawerOpen: Boolean(document.querySelector('#agy-maga-settings-drawer[data-open="1"]')),
            catCount: root ? root.querySelectorAll('.agy-ms-rail-btn, .agy-ms-cat').length : 0,
          };
        });
        await capture('native-settings-view-light', '.host-settings-dialog');
        await clickFor(page, '#ag-claude-ux-settings-panel [data-ms-rail-cat="appearance"], #ag-claude-ux-settings-panel [data-ms-nav="appearance"]', '#ag-claude-ux-settings-panel [data-ms-nav="appearance-wallpaper"]', 4000, false);
        await clickFor(page, '#ag-claude-ux-settings-panel [data-ms-nav="appearance-wallpaper"]', '#ag-claude-ux-settings-panel .agy-ap-preview', 4000, false);
        await sleep(160);
        const hasEmbeddedAppearance = await page.eval('Boolean(document.querySelector("#ag-claude-ux-settings-panel .agy-ap-preview"))');
        await capture(null, '.host-settings-dialog');
        const meta = { ...l1Info, hasEmbeddedAppearance };
        return finish(meta, [
          mkAssert('native settings nav item mounted and relabeled to AGY Studio', l1Info.navLabel === 'AGY Studio', { selector: '#ag-claude-ux-settings-nav', detail: meta }),
          mkAssert('embedded settings renders in is-page mode without drawer chrome collision', l1Info.isPageMode && !l1Info.hasDrawerCloseBtn && !l1Info.drawerOpen && l1Info.catCount === 7, { selector: '#ag-claude-ux-settings-panel #agy-maga-settings-root', detail: meta }),
          mkAssert('drill-down inside native embedded settings works cleanly', hasEmbeddedAppearance, { selector: '#ag-claude-ux-settings-panel .agy-ap-preview', detail: meta }),
        ]);
      }),
    scenario('compaction-gen-badge-and-handoff-pill', 'Compaction Generation Badge on Context Ring & Retired Lineage Bar Absence', 1440, 900, 'light', 'anchors compaction handoff',
      async ({ page, open, capture, finish }) => {
        await open('#ag-claude-ctx-ring .agy-ctx-gen-badge', { profile: 'stress', opusGate: 'manual' });
        await sleep(220);
        const info = await page.evalFn(() => {
          const pill = document.getElementById('agy-autonomy-pill');
          return {
            genBadgeText: document.querySelector('#ag-claude-ctx-ring .agy-ctx-gen-badge')?.textContent?.trim() || '',
            pillState: pill && !pill.hidden ? pill.getAttribute('data-state') || '' : 'hidden',
            legacyAnchorsPillRemoved: !document.getElementById('agy-anchors-pill'),
            legacyLineageBarRemoved: !document.getElementById('agy-handoff-lineage-bar'),
          };
        });
        await capture('compaction-gen-badge-and-handoff-pill', '.agy-composer-footer');
        return finish(info, [
          mkAssert('compaction generation badge shown on context ring', /^G\d+/.test(info.genBadgeText), { selector: '#ag-claude-ctx-ring .agy-ctx-gen-badge', detail: info }),
          mkAssert('legacy anchors pill and lineage bar retired', info.legacyAnchorsPillRemoved && info.legacyLineageBarRemoved, { selector: '#agy-handoff-lineage-bar', detail: info }),
        ]);
      }),
    scenario('opus-gate-and-autocompact-pills', 'Opus Gate & Auto-Compact Signals in On-Demand Autonomy Capsule (Light & Dark)', 1440, 900, 'light', 'opus-gate auto-compact autonomy',
      async ({ page, open, capture, finish }) => {
        const inspectPill = async (theme, opusGate, state) => {
          if (theme === 'dark') await page.emulateMedia({ colorScheme: theme });
          await open(`#agy-autonomy-pill[data-state="${state}"]`, { theme, opusGate, autoCompact: 'armed' });
          await sleep(160);
          const info = await page.evalFn(() => {
            const pill = document.getElementById('agy-autonomy-pill');
            const pr = pill && !pill.hidden ? pill.getBoundingClientRect() : null;
            return {
              pillState: pill?.getAttribute('data-state') || '', label: pill?.querySelector('.agy-auto-label')?.textContent?.trim() || '',
              dismissVisible: Boolean(pill?.querySelector('.agy-auto-dismiss:not([hidden])')),
              hasRetiredMenu: Boolean(document.getElementById('agy-autonomy-menu')),
              inViewport: Boolean(pr && pr.width > 0 && pr.left >= 0 && pr.right <= window.innerWidth && pr.top >= 0 && pr.bottom <= window.innerHeight),
            };
          });
          await capture(`opus-gate-autocompact-${theme}`, '#agy-autonomy-pill');
          return info;
        };
        const lightInfo = await inspectPill('light', 'pending', 'review');
        const darkInfo = await inspectPill('dark', 'manual', 'compact');
        const meta = { lightInfo, darkInfo };
        return finish(meta, [
          mkAssert('light mode surfaces pending Opus Gate pill directly inside viewport without popover menu', lightInfo.pillState === 'review' && Boolean(lightInfo.label) && lightInfo.dismissVisible && !lightInfo.hasRetiredMenu && lightInfo.inViewport, { selector: '#agy-autonomy-pill', detail: meta }),
          mkAssert('dark mode surfaces armed Auto-Compact pill directly inside viewport without popover menu', darkInfo.pillState === 'compact' && Boolean(darkInfo.label) && darkInfo.dismissVisible && !darkInfo.hasRetiredMenu && darkInfo.inViewport, { selector: '#agy-autonomy-pill', detail: meta }),
        ]);
      }),
    scenario('quota-popover-light-dark', 'Footer Context Ring Quota Popover: Multi-Model Tabs, Bars & Reset Timers (Light & Dark)', 1280, 800, 'light', 'quota popover light dark',
      async ({ page, open, capture, finish }) => {
        const snapResults = {};
        for (const [theme, profile] of [['light', 'normal'], ['dark', 'stress']]) {
          await page.emulateMedia({ colorScheme: theme });
          await open('#ag-claude-ctx-ring', { theme, profile });
          await clickFor(page, '#ag-claude-ctx-ring', '#ag-claude-quota-popover[data-open="true"]', 5000, false);
          await sleep(160);
          // Click Claude tab to verify multi-model switching
          await page.click('#ag-claude-quota-popover [data-ag-quota-tab="1"]').catch(() => {});
          await sleep(100);
          const info = await page.evalFn(() => {
            const pop = document.getElementById('ag-claude-quota-popover');
            const pr = pop ? pop.getBoundingClientRect() : null;
            return {
              isOpen: pop?.getAttribute('data-open') === 'true', tabCount: pop ? pop.querySelectorAll('.ag-qp-tab').length : 0,
              activeTab: pop?.querySelector('.ag-qp-tab[data-active="true"]')?.textContent?.trim() || '',
              barCount: pop ? pop.querySelectorAll('.ag-qp-fill').length : 0,
              resetTexts: pop ? Array.from(pop.querySelectorAll('.ag-qp-reset')).map((e) => e.textContent.trim()).filter(Boolean) : [],
              hasCompactBtn: Boolean(pop?.querySelector('[data-ag-qp-compact]')),
              inViewport: Boolean(pr && pr.left >= 0 && pr.right <= window.innerWidth && pr.top >= 0 && pr.bottom <= window.innerHeight),
            };
          });
          snapResults[theme] = info;
          await capture(`quota-popover-${theme}`, '#ag-claude-quota-popover');
        }
        return finish(snapResults, [
          mkAssert('light quota popover opens with 3 model tabs, bars, reset timers inside viewport', snapResults.light.isOpen && snapResults.light.tabCount >= 3 && snapResults.light.barCount >= 3 && snapResults.light.resetTexts.length >= 2 && snapResults.light.inViewport, { selector: '#ag-claude-quota-popover', detail: snapResults }),
          mkAssert('dark stress quota popover opens cleanly inside viewport', snapResults.dark.isOpen && snapResults.dark.tabCount >= 3 && snapResults.dark.barCount >= 3 && snapResults.dark.hasCompactBtn && snapResults.dark.inViewport, { selector: '#ag-claude-quota-popover', detail: snapResults }),
        ]);
      }),
    scenario('capsule-picker-popup', 'Shadow DOM Model/Effort Capsule Picker Popup: Open, Keyboard Nav & Viewport Clamping', 1280, 800, 'dark', 'capsule-picker shadow-dom keyboard',
      async ({ page, open, capture, finish }) => {
        await open('#agy-capsule-picker-host');
        await page.waitForFn('Boolean(document.getElementById("agy-capsule-picker-host")?.shadowRoot?.querySelector("button.dk-pill[data-el=\\"modelPicker\\"]"))', { timeoutMs: 8000 });
        await sleep(160);
        await page.evalFn(() => {
          const btn = document.getElementById('agy-capsule-picker-host')?.shadowRoot?.querySelector('button.dk-pill[data-el="modelPicker"]');
          if (btn) btn.click();
        });
        await page.waitForFn('Boolean(document.getElementById("agy-capsule-picker-host")?.shadowRoot?.querySelector(".dk-model-options:popover-open"))', { timeoutMs: 5000 });
        await sleep(180);
        // Keyboard focus & ArrowDown navigation inside shadow popover
        await page.evalFn(() => {
          const sr = document.getElementById('agy-capsule-picker-host')?.shadowRoot;
          const firstRow = sr?.querySelector('.dk-model-options .dk-model-row');
          if (firstRow) firstRow.focus();
        });
        await keyAndSettle(page, 'ArrowDown', 120);
        const openInfo = await page.evalFn(() => {
          const sr = document.getElementById('agy-capsule-picker-host')?.shadowRoot;
          const panel = sr?.querySelector('.dk-model-options');
          const rows = sr ? Array.from(sr.querySelectorAll('.dk-model-options .dk-model-row')) : [];
          const active = sr?.activeElement, pr = panel ? panel.getBoundingClientRect() : null;
          return {
            isOpen: Boolean(panel?.matches?.(':popover-open')), rowCount: rows.length, focusedRowText: active?.textContent?.trim() || '',
            focusedIdx: active ? rows.indexOf(active) : -1, hasEffortBar: Boolean(sr?.querySelector('.agy-effort')),
            inViewport: Boolean(pr && pr.width > 120 && pr.height > 60 && pr.left >= 0 && pr.right <= window.innerWidth && pr.top >= 0 && pr.bottom <= window.innerHeight),
            rect: pr ? { left: Math.round(pr.left), top: Math.round(pr.top), width: Math.round(pr.width), height: Math.round(pr.height) } : null,
          };
        });
        await capture('capsule-picker-popup');
        await keyAndSettle(page, 'Escape', 140);
        const closedAfterEsc = await page.eval(
          '!document.getElementById("agy-capsule-picker-host")?.shadowRoot?.querySelector(".dk-model-options:popover-open")'
        );
        return finish({ ...openInfo, closedAfterEsc }, [
          mkAssert('shadow DOM capsule picker popup opened with 4+ model families', openInfo.isOpen && openInfo.rowCount >= 4, { selector: '#agy-capsule-picker-host', detail: openInfo }),
          mkAssert('keyboard ArrowDown moves focus across model rows', openInfo.focusedIdx >= 1, { selector: '.dk-model-row', detail: openInfo }),
          mkAssert('capsule picker popup clamped within viewport bounds', openInfo.inViewport, { selector: '.dk-model-options', detail: openInfo }),
          mkAssert('Escape closes capsule picker cleanly', closedAfterEsc, { selector: '.dk-model-options' }),
        ]);
      }),
    scenario('resume-banner-and-verify-land', 'Interrupted Task Resume Pill & Topbar Worktree Verify-Land Card + Hit Areas', 1440, 900, 'light', 'resume verify-land autonomy topbar',
      async ({ page, open, capture, finish }) => {
        await open('#agy-autonomy-pill[data-state="resume"]', { resumeBanner: '1', verifyLand: '1' });
        await page.waitForSelector('#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]', { timeoutMs: 5000 });
        await clickFor(page, '#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]', '#agy-wt-menu .ag-wt-verify', 5000, false);
        await sleep(180);
        const info = await page.evalFn(() => {
          const pill = document.getElementById('agy-autonomy-pill');
          const wtMenu = document.getElementById('agy-wt-menu'), resumeBtn = pill?.querySelector('.agy-auto-main');
          const landBtn = wtMenu?.querySelector('[data-ag-wt-land]');
          const topbarWtBtn = document.querySelector('#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]');
          const rectOf = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { w: Math.round(r.width), h: Math.round(r.height) };
          };
          return {
            pillState: pill?.getAttribute('data-state') || '', hasRetiredAutonomyMenu: Boolean(document.getElementById('agy-autonomy-menu')),
            hasVerifyLandCard: Boolean(wtMenu?.querySelector('.ag-wt-verify')), resumeBtnRect: rectOf(resumeBtn), landBtnRect: rectOf(landBtn),
            topbarWtRect: rectOf(topbarWtBtn),
          };
        });
        await capture('resume-banner-and-verify-land', '#agy-wt-menu');
        return finish(info, [
          mkAssert('autonomy pill enters direct resume state without popover menu', info.pillState === 'resume' && !info.hasRetiredAutonomyMenu, { selector: '#agy-autonomy-pill', detail: info }),
          mkAssert('topbar worktree menu renders Verify & Land card', info.hasVerifyLandCard, { selector: '#agy-wt-menu', detail: info }),
          mkAssert('resume pill, land button, and topbar worktree button have healthy hit areas', Boolean(info.resumeBtnRect && info.resumeBtnRect.w >= 44 && info.resumeBtnRect.h >= 24 && info.landBtnRect && info.landBtnRect.w >= 44 && info.landBtnRect.h >= 24 && info.topbarWtRect && info.topbarWtRect.h >= 20), { selector: '#agy-wt-menu .ag-wt-land-btn', detail: info }),
        ]);
      }),
    scenario('narrow-split-step-plan-composer', 'Narrow Split Pane (900x700): Step Plan Bar, Topbar & Send Button Wrapping Guard', 900, 700, 'dark', 'narrow-split step-plan composer stress',
      async ({ page, open, capture, finish }) => {
        await open('#agy-step-plan-bar', { profile: 'stress', subagents: '1', overview: '1', narrowSplit: '1' });
        await page.waitForSelector('#agy-conv-project-bar', { timeoutMs: 5000 }).catch(() => {});
        await sleep(220);
        const info = await page.evalFn(() => {
          const sp = document.getElementById('agy-step-plan-bar');
          const spRect = sp && !sp.hidden ? sp.getBoundingClientRect() : null;
          const sendBtn = document.querySelector('#antigravity\\.agentSidePanelInputBox button[data-testid="input-send-button"]');
          const sendRect = sendBtn ? sendBtn.getBoundingClientRect() : null;
          const mainBody = document.querySelector('[data-main-content-body]');
          const mainRect = mainBody ? mainBody.getBoundingClientRect() : null;
          return {
            mainColW: mainRect ? Math.round(mainRect.width) : 0, hasConvBar: Boolean(document.getElementById('agy-conv-project-bar')),
            hasStepPlanBar: Boolean(spRect && spRect.width > 0),
            hasRetiredLineageBar: Boolean(document.getElementById('agy-handoff-lineage-bar')), sendBtnText: sendBtn?.textContent?.trim() || '',
            sendBtnHeight: sendRect ? Math.round(sendRect.height * 10) / 10 : 0,
            sendBtnScrollHeight: sendBtn ? Math.round(sendBtn.scrollHeight * 10) / 10 : 0,
            sendBtnWidth: sendRect ? Math.round(sendRect.width * 10) / 10 : 0,
          };
        });
        await capture('narrow-split-step-plan-composer', '[data-main-content-body]');
        return finish(info, [
          mkAssert('narrow split main column, project bar, and step plan bar mounted', info.hasStepPlanBar && info.hasConvBar && info.mainColW > 0 && info.mainColW <= 340, { selector: '#agy-step-plan-bar', detail: info }),
          mkAssert('retired handoff lineage bar remains absent', !info.hasRetiredLineageBar, { selector: '#agy-handoff-lineage-bar', detail: info }),
          mkAssert('"发送" button does not wrap vertically', info.sendBtnHeight > 0 && info.sendBtnHeight <= 34 && info.sendBtnScrollHeight <= info.sendBtnHeight + 2, { code: 'send_button_vertical_wrap', selector: 'button[data-testid="input-send-button"]', detail: info }),
        ]);
      }),
    scenario('win32-sidebar-sticky-overlap', 'Win32 Wallpaper Sticky Sidebar Headers Opaque Backing & Zero Overlap Ghosting (Light & Dark)', 1280, 800, 'light', 'win32 sidebar sticky wallpaper',
      async ({ page, open, capture, finish }) => {
        const results = {};
        for (const theme of ['light', 'dark']) {
          await page.emulateMedia({ colorScheme: theme });
          await open('#agy-appearance-bg-img', { platform: 'win32', theme, wallpaper: 'wp-01', profile: 'stress' });
          await waitForWallpaper(page);
          await sleep(180);
          const sample = await page.evalFn(() => {
            const scrollEl = document.querySelector('.host-sb-scroll');
            const list = document.querySelector('[data-testid="conversation-list-sidebar"]');
            const mainOuter = list?.querySelector('[data-sidebar-section-drop-id="main-section-header"].bg-sidebar');
            const mainInner = mainOuter?.querySelector('[data-testid="section-header"] .bg-sidebar');
            const standOuter = list?.querySelector('[data-sidebar-section-drop-id="standalone"].bg-sidebar');
            const standInner = standOuter?.querySelector('[data-testid="section-header"] .bg-sidebar');
            const readStyle = (el) => {
              if (!el) return { found: false, bg: '', backdrop: '', webkitBackdrop: '' };
              const cs = getComputedStyle(el);
              return { found: true, bg: cs.backgroundColor || '', backdrop: cs.backdropFilter || 'none', webkitBackdrop: cs.webkitBackdropFilter || 'none' };
            };
            const checkStickyAt = (el, extraPx) => {
              if (!scrollEl || !el) return { scrolledTop: 0, stuck: false, topmost: false };
              scrollEl.scrollTop = 0;
              const sr = scrollEl.getBoundingClientRect();
              const targetOffset = Math.max(0, el.getBoundingClientRect().top - sr.top);
              const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
              scrollEl.scrollTop = Math.min(maxScroll, Math.round(targetOffset + extraPx));
              const er = el.getBoundingClientRect();
              const hit = document.elementsFromPoint(er.left + er.width / 2, er.top + er.height / 2)[0] || null;
              return {
                scrolledTop: Math.round(scrollEl.scrollTop),
                stuck: Math.abs(er.top - sr.top) <= 4,
                topmost: Boolean(hit && (hit === el || el.contains(hit))),
              };
            };
            const mainSticky = checkStickyAt(mainOuter, 54);
            const standSticky = checkStickyAt(standOuter, 72);
            return {
              scrollHeight: scrollEl ? scrollEl.scrollHeight : 0,
              clientHeight: scrollEl ? scrollEl.clientHeight : 0,
              mainOuter: readStyle(mainOuter),
              mainInner: readStyle(mainInner),
              standOuter: readStyle(standOuter),
              standInner: readStyle(standInner),
              mainSticky,
              standSticky,
            };
          });
          for (const key of ['mainOuter', 'mainInner', 'standOuter', 'standInner']) {
            sample[key].alpha = parseCssRgba(sample[key].bg)?.a ?? -1;
          }
          results[theme] = sample;
          await capture(`win32-sidebar-sticky-${theme}`, { scopeSelector: '.host-left-sidebar', checkWin32LiteAnimations: true });
        }
        const themeOk = (r) => Boolean(
          r && r.scrollHeight > r.clientHeight + 40 &&
          r.mainOuter.found && r.mainInner.found && r.standOuter.found && r.standInner.found &&
          r.mainOuter.alpha >= 0.90 && r.mainInner.alpha >= 0.90 &&
          r.standOuter.alpha >= 0.90 && r.standInner.alpha >= 0.90 &&
          r.mainOuter.backdrop === 'none' && r.mainInner.backdrop === 'none' &&
          r.standOuter.backdrop === 'none' && r.standInner.backdrop === 'none' &&
          r.mainSticky.scrolledTop > 0 && r.mainSticky.stuck && r.mainSticky.topmost &&
          r.standSticky.scrolledTop > 0 && r.standSticky.stuck && r.standSticky.topmost
        );
        return finish(results, [
          mkAssert('light theme sticky main-section-header and standalone headers stay opaque (>=0.90), blur-free, and topmost over scrolled rows', themeOk(results.light), { code: 'win32_sticky_header_overlap_light', selector: '[data-sidebar-section-drop-id].bg-sidebar', detail: results.light }),
          mkAssert('dark theme sticky main-section-header and standalone headers stay opaque (>=0.90), blur-free, and topmost over scrolled rows', themeOk(results.dark), { code: 'win32_sticky_header_overlap_dark', selector: '[data-sidebar-section-drop-id].bg-sidebar', detail: results.dark }),
        ]);
      }),
    scenario('win32-add-context-baseui-click', 'Win32 Add-Context Base UI Focus Guards Preserve Dock Tier & Keep Menu Open Across Press-Hold-Release', 1440, 900, 'light', 'win32 footer add-context baseui',
      async ({ page, open, capture, finish }) => {
        await open('[data-testid="add-context-button"]', { platform: 'win32', wallpaper: 'wp-01', profile: 'normal', overview: '0' });
        await waitForWallpaper(page);
        await sleep(220);
        const before = await page.evalFn(() => {
          const footer = document.querySelector('#antigravity\\.agentSidePanelInputBox .agy-composer-footer');
          const btn = document.querySelector('[data-testid="add-context-button"]');
          const r = btn ? btn.getBoundingClientRect() : null;
          return {
            dockTier: footer?.getAttribute('data-agy-dock-tier') || '',
            width: r ? Math.round(r.width * 10) / 10 : 0,
            cx: r ? Math.round((r.left + r.width / 2) * 10) / 10 : 0,
            cy: r ? Math.round((r.top + r.height / 2) * 10) / 10 : 0,
          };
        });
        await page.evalFn((x, y) => {
          const btn = document.querySelector('[data-testid="add-context-button"]');
          if (!btn) return;
          btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: x, clientY: y }));
          btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, clientX: x, clientY: y }));
        }, before.cx, before.cy);
        await sleep(120);
        const mid = await page.evalFn(() => {
          const footer = document.querySelector('#antigravity\\.agentSidePanelInputBox .agy-composer-footer');
          const btn = document.querySelector('[data-testid="add-context-button"]');
          const r = btn ? btn.getBoundingClientRect() : null;
          const guards = footer ? footer.querySelectorAll('[data-base-ui-focus-guard]').length : 0;
          const owns = footer ? footer.querySelectorAll('[aria-owns="e2e-add-ctx-menu"]').length : 0;
          return { dockTier: footer?.getAttribute('data-agy-dock-tier') || '', width: r ? Math.round(r.width * 10) / 10 : 0, guards, owns };
        });
        await page.evalFn((x, y) => {
          const hit = document.elementFromPoint(x, y) || document.querySelector('[data-testid="add-context-button"]') || document;
          hit.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0, clientX: x, clientY: y }));
          hit.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window, button: 0, buttons: 0, clientX: x, clientY: y }));
        }, before.cx, before.cy);
        await sleep(100);
        const after = await page.evalFn(() => {
          const footer = document.querySelector('#antigravity\\.agentSidePanelInputBox .agy-composer-footer');
          const btn = document.querySelector('[data-testid="add-context-button"]');
          const menu = document.querySelector('#e2e-add-ctx-menu[role="menu"]');
          const br = btn ? btn.getBoundingClientRect() : null;
          const mr = menu ? menu.getBoundingClientRect() : null;
          const mcs = menu ? getComputedStyle(menu) : null;
          return {
            dockTier: footer?.getAttribute('data-agy-dock-tier') || '',
            ariaExpanded: btn?.getAttribute('aria-expanded') || '',
            btnWidth: br ? Math.round(br.width * 10) / 10 : 0,
            menuVisible: Boolean(menu && mcs && mcs.display !== 'none' && mcs.visibility !== 'hidden' && mr && mr.width > 0 && mr.height > 0),
            menuInViewport: Boolean(mr && mr.left >= 0 && mr.top >= 0 && mr.right <= window.innerWidth && mr.bottom <= window.innerHeight),
            menuRect: mr ? { left: Math.round(mr.left), top: Math.round(mr.top), width: Math.round(mr.width), height: Math.round(mr.height) } : null,
          };
        });
        await capture('win32-add-context-baseui-click', { checkWin32LiteAnimations: true });
        await keyAndSettle(page, 'Escape', 120);
        const closedAfterEsc = await page.eval('!document.getElementById("e2e-add-ctx-menu") && document.querySelector("[data-testid=\\"add-context-button\\"]")?.getAttribute("aria-expanded") === "false"');
        const info = { before, mid, after, closedAfterEsc };
        return finish(info, [
          mkAssert('dock tier remains full across press-hold-release (never collapses to icon)', before.dockTier === 'full' && mid.dockTier === 'full' && after.dockTier === 'full', { code: 'add_context_dock_tier_collapse', selector: '.agy-composer-footer', detail: info }),
          mkAssert('add-context button retains full width >= 60px with Base UI focus guards mounted', before.width >= 60 && mid.width >= 60 && after.btnWidth >= 60 && mid.guards === 2 && mid.owns === 1, { code: 'add_context_button_shrink', selector: '[data-testid="add-context-button"]', detail: info }),
          mkAssert('add-context menu stays open, visible, and unclipped inside viewport after release', after.ariaExpanded === 'true' && after.menuVisible && after.menuInViewport && closedAfterEsc, { code: 'add_context_menu_dismissed', selector: '#e2e-add-ctx-menu', detail: info }),
        ]);
      }),
  ];
}
