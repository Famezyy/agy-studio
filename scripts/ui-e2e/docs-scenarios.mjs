import { makeScenario, sleep, themeLocale, viewport, waitVisible } from './harness-common.mjs';

async function waitForDocsSettled(page, waitSelector = '#app .Layout') {
  await page.waitForFn((sel) => {
    if (document.readyState !== 'complete') return false;
    const app = document.getElementById('app');
    if (!app || !document.querySelector(sel)) return false;
    // VitePress attaches __vue_app__ onto #app once hydration completes.
    if (!app.__vue_app__ && !document.querySelector('.VPNavBar')) return false;
    return Array.from(document.images).every((img) => {
      const cs = getComputedStyle(img);
      return img.complete || img.loading === 'lazy' || cs.display === 'none' || cs.visibility === 'hidden';
    });
  }, { timeoutMs: 12_000, args: [waitSelector] });
  await page.evalFn(async () => {
    // Trigger decode on any eager/visible images so naturalWidth is guaranteed settled.
    const imgs = Array.from(document.querySelectorAll('img')).filter((img) => {
      const cs = getComputedStyle(img);
      return cs.display !== 'none' && cs.visibility !== 'hidden';
    });
    await Promise.allSettled(imgs.map(async (img) => {
      if (!img.complete) await new Promise((resolve) => {
        for (const event of ['load', 'error']) img.addEventListener(event, resolve, { once: true });
        setTimeout(resolve, 2500);
      });
      if (img.naturalWidth > 0) await img.decode?.();
    }));
    await Promise.race([document.fonts?.ready, new Promise((r) => setTimeout(r, 2000))]).catch(() => {});
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await sleep(160);
}

async function openDocsPage(page, baseUrl, routePath, { theme, waitSelector, exerciseToggle }) {
  const url = String(baseUrl || '').replace(/\/+$/, '') + routePath;
  const load = async () => {
    await page.goto(url, { waitAfterLoadMs: 150 });
    await waitForDocsSettled(page, waitSelector);
  };
  await load();
  const checkDark = () => page.evalFn(() => document.documentElement.classList.contains('dark'));
  const toggle = async (expected, delay) => {
    const visible = await page.evalFn(() => {
      const btn = document.querySelector('.VPNavBar .VPSwitchAppearance');
      if (!btn) return false;
      const cs = getComputedStyle(btn), r = btn.getBoundingClientRect();
      return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    });
    if (visible) {
      await page.click('.VPNavBar .VPSwitchAppearance');
      await page.waitForFn((dark) => document.documentElement.classList.contains('dark') === dark, { timeoutMs: 3000, args: [expected] });
      await sleep(delay);
    }
    return checkDark();
  };
  const wantDark = theme === 'dark';
  let isDark = await checkDark();
  if (exerciseToggle && isDark === wantDark) isDark = await toggle(!wantDark, 120);
  if (isDark !== wantDark) isDark = await toggle(wantDark, 160);
  if (isDark !== wantDark) {
    // Mobile navigation hides the switch. Apply the same preference before hydration.
    await page.evalFn((mode) => { try { localStorage.setItem('vitepress-theme-appearance', mode); } catch {} }, theme);
    await load();
  }
}

async function inspectDocsPage(page) {
  return page.evalFn(() => {
    const html = document.documentElement;
    const imgs = Array.from(document.querySelectorAll('img')).filter((img) => {
      const cs = getComputedStyle(img);
      return cs.display !== 'none' && cs.visibility !== 'hidden';
    });
    const brokenImgs = imgs.filter((img) => !img.complete || img.naturalWidth === 0)
      .map((img) => img.getAttribute('src') || img.currentSrc || '<img without src>');
    const docRoot = document.querySelector('.vp-doc');
    const headingAnchors = docRoot ? Array.from(docRoot.querySelectorAll('a.header-anchor')) : [];
    const missingHeadingTargets = headingAnchors.map((a) => String(a.getAttribute('href') || ''))
      .filter((href) => href.startsWith('#') && href.length > 1)
      .filter((href) => {
        try { const id = decodeURIComponent(href.slice(1)); return !document.getElementById(id); } catch { return true; }
      });
    const codeBlocks = Array.from(document.querySelectorAll('div[class*="language-"]'));
    const copyButtons = codeBlocks.filter((b) => Boolean(b.querySelector('button.copy'))).length;
    const leaks = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.right > window.innerWidth + 2;
    };
    const leakingCodeBlocks = codeBlocks.filter(leaks).map((b) => b.className);
    const tables = docRoot ? Array.from(docRoot.querySelectorAll('table')) : [];
    const leakingTables = tables.filter(leaks)
      .map((t, idx) => `table[${idx}]: right=${Math.round(t.getBoundingClientRect().right)} > ${window.innerWidth}`);
    const navLinks = Array.from(document.querySelectorAll('.VPNavBar a[href], .VPNavBarMenu a[href]'));
    const featureCards = Array.from(document.querySelectorAll('.VPFeatures .VPFeature'));
    const tourCards = Array.from(document.querySelectorAll('.agy-tour-card'));
    return {
      lang: html.getAttribute('lang') || '', isDark: html.classList.contains('dark'), title: document.title || '', innerWidth: window.innerWidth,
      scrollWidth: Math.max(html.scrollWidth, document.body ? document.body.scrollWidth : 0),
      hasNavBar: Boolean(document.querySelector('.VPNavBar')), hasHero: Boolean(document.querySelector('.VPHero')),
      hasSidebar: Boolean(document.querySelector('.VPSidebar')), hasDoc: Boolean(docRoot), navLinkCount: navLinks.length,
      featureCardCount: featureCards.length, tourCardCount: tourCards.length, imgCount: imgs.length, brokenImgCount: brokenImgs.length,
      brokenImgs, headingAnchorCount: headingAnchors.length, missingHeadingTargets, codeBlockCount: codeBlocks.length,
      copyButtonCount: copyButtons, leakingCodeBlocks, tableCount: tables.length, leakingTables,
      h1Text: String(document.querySelector('h1')?.textContent || '').trim(),
      bodyTextSample: String(document.body?.innerText || '').trim().slice(0, 180),
    };
  });
}

export function getDocsScenarios(baseUrl) {
  // Each route specifies its locale, viewport, hydration target and page-specific assertions.
  const route = (id, title, path, size, colorScheme, labels, waitSelector, verify) => {
    const tags = ['docs', ...labels.split(' ')];
    const { theme, lang } = themeLocale(colorScheme, tags[1]);
    const config = { id: `docs-${id}`, title, viewport: size, colorScheme, tags };
    return makeScenario('docs', config, async (ctx) => {
      const { page, snap, audit, meta } = ctx;
      await openDocsPage(page, baseUrl, path, { theme, waitSelector, exerciseToggle: tags.includes('theme-toggle') });
      if (!tags.includes('search')) {
        Object.assign(meta, await inspectDocsPage(page));
        if (lang === 'zh' && !size.mobile) meta.hasCjk = /[\u4e00-\u9fff]/.test(meta.bodyTextSample);
        await snap(config.id);
        await audit(id);
      }
      await verify(ctx, { ...meta });
    });
  };
  return [
    route('en-home-desktop-light', 'Docs EN Home Desktop Light (1440x900)', '/', viewport(1440, 900),
      'light', 'en home desktop light', '.VPHero', ({ check }, info) => {
        check(!info.isDark, 'light_theme_active', { selector: 'html', message: 'Expected light mode (no html.dark)', detail: info });
        check(info.lang.toLowerCase().startsWith('en'), 'en_locale_lang', { selector: 'html', detail: info });
        check(info.hasNavBar && info.navLinkCount >= 5, 'navbar_links_rendered', { selector: '.VPNavBar', detail: info });
        check(info.hasHero, 'hero_rendered', { selector: '.VPHero', detail: info });
        check(info.featureCardCount >= 4, 'feature_cards_rendered', { selector: '.VPFeatures .VPFeature', detail: info });
        check(info.tourCardCount >= 3, 'tour_cards_rendered', { selector: '.agy-tour-card', detail: info });
        check(info.imgCount >= 6 && info.brokenImgCount === 0, 'all_home_images_loaded', { code: 'broken_media', selector: 'img', message: `Broken images: ${info.brokenImgs.join(', ')}`, detail: info });
        check(info.scrollWidth <= info.innerWidth + 2, 'no_horizontal_overflow', { code: 'horizontal_page_overflow', selector: 'html', detail: info });
      }),
    route('en-home-desktop-dark', 'Docs EN Home Desktop Dark & Appearance Toggle (1440x900)', '/', viewport(1440, 900),
      'dark', 'en home desktop dark theme-toggle', '.VPHero', ({ check }, info) => {
        check(info.isDark, 'dark_theme_active', { selector: 'html', message: 'Expected html.dark after toggle', detail: info });
        check(info.hasHero, 'hero_rendered_dark', { selector: '.VPHero', detail: info });
        check(info.featureCardCount >= 4, 'feature_cards_rendered_dark', { selector: '.VPFeatures .VPFeature', detail: info });
        check(info.imgCount >= 6 && info.brokenImgCount === 0, 'all_home_dark_images_loaded', { code: 'broken_media', selector: 'img', message: `Broken images: ${info.brokenImgs.join(', ')}`, detail: info });
        check(info.scrollWidth <= info.innerWidth + 2, 'no_horizontal_overflow', { code: 'horizontal_page_overflow', selector: 'html', detail: info });
      }),
    route('zh-home-desktop-light', 'Docs ZH Home Desktop Light (1440x900)', '/zh/', viewport(1440, 900),
      'light', 'zh home desktop light', '.VPHero', ({ check }, info) => {
        check(!info.isDark, 'zh_light_theme_active', { selector: 'html', detail: info });
        check(info.lang.toLowerCase().startsWith('zh'), 'zh_locale_lang', { selector: 'html', detail: info });
        check(info.hasCjk, 'zh_cjk_content_rendered', { selector: 'body', detail: { bodyTextSample: info.bodyTextSample } });
        check(info.hasHero && info.featureCardCount >= 4, 'zh_hero_and_features_rendered', { selector: '.VPFeatures', detail: info });
        check(info.tourCardCount >= 3, 'zh_tour_cards_rendered', { selector: '.agy-tour-card', detail: info });
        check(info.hasNavBar && info.navLinkCount >= 5, 'zh_navbar_links_rendered', { selector: '.VPNavBar', detail: info });
        check(info.imgCount >= 6 && info.brokenImgCount === 0, 'zh_home_images_loaded', { code: 'broken_media', selector: 'img', message: `Broken images: ${info.brokenImgs.join(', ')}`, detail: info });
      }),
    route('zh-home-mobile-dark', 'Docs ZH Home Mobile Dark & Nav Drawer (375x667)', '/zh/', viewport(375, 667, true),
      'dark', 'zh home mobile dark nav-drawer', '.VPHero', async ({ page, audit, check, snap, meta }, initialInfo) => {
        // Open mobile navigation drawer
        await page.click('button.VPNavBarHamburger');
        const drawerOpened = await waitVisible(page, '.VPNavScreen', 4000);
        await sleep(220);
        const drawerInfo = await page.evalFn(() => {
          const scr = document.querySelector('.VPNavScreen'), r = scr ? scr.getBoundingClientRect() : null;
          const links = scr ? scr.querySelectorAll('a[href], button').length : 0;
          return {
            visible: Boolean(r && r.width > 0 && r.height > 0), inViewport: Boolean(r && r.left >= -1 && r.right <= window.innerWidth + 1),
            controls: links,
          };
        });
        await snap('docs-zh-home-mobile-dark-drawer');
        await audit('zh-home-mobile-dark-drawer', { overlaySelectors: ['.VPNavScreen'] });
        // Close mobile navigation drawer
        await page.click('button.VPNavBarHamburger');
        const drawerClosed = await page.waitForFn(() => {
          const scr = document.querySelector('.VPNavScreen');
          if (!scr) return true;
          const cs = getComputedStyle(scr);
          return cs.display === 'none' || cs.visibility === 'hidden' || scr.getBoundingClientRect().height === 0;
        }, { timeoutMs: 4000 });
        await sleep(160);
        Object.assign(meta, { ...initialInfo, drawerOpened, drawerInfo, drawerClosed });
        check(initialInfo.isDark, 'zh_mobile_dark_theme_active', { selector: 'html', detail: initialInfo });
        check(initialInfo.scrollWidth <= initialInfo.innerWidth + 2, 'zh_mobile_no_horizontal_overflow', { code: 'horizontal_page_overflow', selector: 'html', detail: initialInfo });
        check(initialInfo.brokenImgCount === 0 && initialInfo.imgCount >= 4, 'zh_mobile_images_loaded', { code: 'broken_media', selector: 'img', detail: initialInfo });
        check(drawerOpened && drawerInfo.visible && drawerInfo.controls >= 4, 'mobile_nav_drawer_opens', { selector: '.VPNavScreen', detail: drawerInfo });
        check(drawerClosed, 'mobile_nav_drawer_closes_cleanly', { selector: '.VPNavScreen', detail: { drawerClosed } });
      }),
    route('en-quick-start-desktop-light', 'Docs EN Getting Started Desktop Light (1280x800)', '/guide/getting-started', viewport(1280, 800),
      'light', 'en guide getting-started desktop light', '.vp-doc', ({ check }, info) => {
        check(!info.isDark, 'guide_light_theme_active', { selector: 'html', detail: info });
        check(info.hasSidebar, 'guide_sidebar_rendered', { selector: '.VPSidebar', detail: info });
        check(info.hasDoc && info.h1Text.toLowerCase().includes('getting started'), 'guide_h1_rendered', { selector: '.vp-doc h1', detail: info });
        check(info.codeBlockCount >= 5 && info.copyButtonCount >= 5, 'guide_code_blocks_and_copy_buttons', { selector: 'div[class*="language-"] button.copy', detail: info });
        check(info.headingAnchorCount >= 3 && info.missingHeadingTargets.length === 0, 'guide_internal_anchors_valid', { code: 'broken_anchor', selector: '.vp-doc a.header-anchor', detail: info });
        check(info.scrollWidth <= info.innerWidth + 2, 'guide_no_horizontal_overflow', { code: 'horizontal_page_overflow', selector: 'html', detail: info });
      }),
    route('zh-quick-start-mobile-light', 'Docs ZH Getting Started Mobile Light (375x667)', '/zh/guide/getting-started', viewport(375, 667, true),
      'light', 'zh guide getting-started mobile light', '.vp-doc', ({ check }, info) => {
        check(!info.isDark, 'zh_guide_mobile_light_active', { selector: 'html', detail: info });
        check(info.lang.toLowerCase().startsWith('zh'), 'zh_guide_locale_lang', { selector: 'html', detail: info });
        check(info.hasDoc && info.codeBlockCount >= 5, 'zh_guide_code_blocks_rendered', { selector: 'div[class*="language-"]', detail: info });
        check(info.leakingCodeBlocks.length === 0, 'zh_guide_code_blocks_contained', { code: 'code_block_overflow', selector: 'div[class*="language-"]', detail: info });
        check(info.scrollWidth <= info.innerWidth + 2, 'zh_guide_mobile_no_horizontal_overflow', { code: 'horizontal_page_overflow', selector: 'html', detail: info });
      }),
    route('en-cockpit-overview-dark', 'Docs EN Cockpit Overview Desktop Dark (1440x900)', '/cockpit/overview-and-dock', viewport(1440, 900),
      'dark', 'en cockpit desktop dark', '.vp-doc', ({ check }, info) => {
        check(info.isDark, 'cockpit_dark_theme_active', { selector: 'html', detail: info });
        check(info.hasDoc && info.hasSidebar, 'cockpit_doc_and_sidebar_rendered', { selector: '.vp-doc', detail: info });
        check(info.imgCount >= 3 && info.brokenImgCount === 0, 'cockpit_screenshots_loaded', { code: 'broken_media', selector: '.vp-doc img', message: `Broken images: ${info.brokenImgs.join(', ')}`, detail: info });
        check(info.leakingTables.length === 0, 'cockpit_tables_contained', { selector: '.vp-doc table', detail: info });
        check(info.scrollWidth <= info.innerWidth + 2, 'cockpit_no_horizontal_overflow', { code: 'horizontal_page_overflow', selector: 'html', detail: info });
      }),
    route('en-remote-control-mobile', 'Docs EN Remote Control Mobile Dark (375x812)', '/remote/remote-control', viewport(375, 812, true),
      'dark', 'en remote mobile dark', '.vp-doc', ({ check }, info) => {
        check(info.isDark, 'remote_mobile_dark_theme_active', { selector: 'html', detail: info });
        check(info.hasDoc, 'remote_mobile_doc_rendered', { selector: '.vp-doc', detail: info });
        check(info.imgCount >= 2 && info.brokenImgCount === 0, 'remote_mobile_images_loaded', { code: 'broken_media', selector: '.vp-doc img', message: `Broken images: ${info.brokenImgs.join(', ')}`, detail: info });
        check(info.leakingCodeBlocks.length === 0, 'remote_mobile_code_blocks_contained', { code: 'code_block_overflow', selector: 'div[class*="language-"]', detail: info });
        check(info.scrollWidth <= info.innerWidth + 2, 'remote_mobile_no_horizontal_overflow', { code: 'horizontal_page_overflow', selector: 'html', detail: info });
      }),
    route('en-workflows-desktop-light', 'Docs EN Workflows Verify & Land Desktop Light (1280x800)', '/workflows/verify-and-land', viewport(1280, 800),
      'light', 'en workflows desktop light', '.vp-doc', ({ check }, info) => {
        check(!info.isDark, 'workflows_light_theme_active', { selector: 'html', detail: info });
        check(info.hasDoc && info.hasSidebar, 'workflows_doc_and_sidebar_rendered', { selector: '.vp-doc', detail: info });
        check(info.imgCount >= 2 && info.brokenImgCount === 0, 'workflows_images_loaded', { code: 'broken_media', selector: '.vp-doc img', message: `Broken images: ${info.brokenImgs.join(', ')}`, detail: info });
        check(info.headingAnchorCount >= 3 && info.missingHeadingTargets.length === 0, 'workflows_heading_anchors_valid', { code: 'broken_anchor', selector: '.vp-doc a.header-anchor', detail: info });
        check(info.scrollWidth <= info.innerWidth + 2, 'workflows_no_horizontal_overflow', { code: 'horizontal_page_overflow', selector: 'html', detail: info });
      }),
    route('en-reference-desktop-dark', 'Docs EN Reference CLI & Prefs Tables Desktop Dark (1280x800)', '/reference/cli-shortcuts-and-prefs', viewport(1280, 800),
      'dark', 'en reference tables desktop dark', '.vp-doc table', ({ check }, info) => {
        check(info.isDark, 'reference_dark_theme_active', { selector: 'html', detail: info });
        check(info.hasDoc && info.tableCount >= 4, 'reference_wide_tables_rendered', { selector: '.vp-doc table', detail: info });
        check(info.leakingTables.length === 0, 'reference_tables_scroll_contained', { code: 'table_overflow', selector: '.vp-doc table', message: `Leaking tables: ${info.leakingTables.join('; ')}`, detail: info });
        check(info.headingAnchorCount >= 4 && info.missingHeadingTargets.length === 0, 'reference_anchors_valid', { code: 'broken_anchor', selector: '.vp-doc a.header-anchor', detail: info });
        check(info.scrollWidth <= info.innerWidth + 2, 'reference_no_horizontal_overflow', { code: 'horizontal_page_overflow', selector: 'html', detail: info });
      }),
    route('zh-remote-desktop-light', 'Docs ZH Remote Control Desktop Light (1440x900)', '/zh/remote/remote-control', viewport(1440, 900),
      'light', 'zh remote desktop light', '.vp-doc', ({ check }, info) => {
        check(!info.isDark, 'zh_remote_light_theme_active', { selector: 'html', detail: info });
        check(info.lang.toLowerCase().startsWith('zh') && info.hasCjk, 'zh_remote_cjk_rendered', { selector: 'html', detail: info });
        check(info.imgCount >= 2 && info.brokenImgCount === 0, 'zh_remote_images_loaded', { code: 'broken_media', selector: '.vp-doc img', message: `Broken images: ${info.brokenImgs.join(', ')}`, detail: info });
        check(info.headingAnchorCount >= 2 && info.missingHeadingTargets.length === 0, 'zh_remote_anchors_valid', { code: 'broken_anchor', selector: '.vp-doc a.header-anchor', detail: info });
        check(info.scrollWidth <= info.innerWidth + 2, 'zh_remote_no_horizontal_overflow', { code: 'horizontal_page_overflow', selector: 'html', detail: info });
      }),
    route('local-search-modal-desktop', 'Docs Local Search Modal Query, Results & Escape Close (1440x900)', '/', viewport(1440, 900),
      'dark', 'search modal desktop dark', '.VPNavBarSearch', async ({ page, audit, check, snap, meta }) => {
        // Open VitePress local search modal
        await page.click('.VPNavBarSearch button.DocSearch-Button, .VPNavBarSearch button');
        const inputVisible = await waitVisible(page, '#localsearch-input, .VPLocalSearchBox .search-input', 5000);
        await sleep(160);
        await page.type('#localsearch-input, .VPLocalSearchBox .search-input', 'Remote');
        const hasResults = await page.waitForFn(() => {
          const box = document.querySelector('.VPLocalSearchBox');
          if (!box) return false;
          return box.querySelectorAll('.results [role="option"], .results a.result, .results li a').length > 0;
        }, { timeoutMs: 6000 });
        await sleep(180);
        const modalInfo = await page.evalFn(() => {
          const box = document.querySelector('.VPLocalSearchBox'), shell = box?.querySelector('.shell') || box;
          const r = shell ? shell.getBoundingClientRect() : null;
          const results = box ? Array.from(box.querySelectorAll('.results [role="option"], .results a.result, .results li a')) : [];
          let unoccluded = false, topHit = '';
          if (r && r.width > 0 && r.height > 0) {
            const hits = document.elementsFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 120));
            const top = hits[0] || null;
            topHit = top ? top.id || top.className || top.tagName : '';
            unoccluded = Boolean(top && box && (top === box || box.contains(top)));
          }
          const inViewport = Boolean(
            r && r.width > 0 && r.height > 0 && r.left >= -1 &&
              r.right <= window.innerWidth + 1 &&
              r.top >= -1 &&
              r.bottom <= window.innerHeight + 1
          );
          return {
            hasModal: Boolean(box), resultCount: results.length,
            sampleTitles: results.slice(0, 3).map((el) => String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)), inViewport,
            unoccluded, topHit,
            rect: r ? { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) } : null,
          };
        });
        await snap('docs-local-search-modal-results');
        await audit('local-search-modal-open', { overlaySelectors: ['.VPLocalSearchBox .shell'] });
        // Close with Escape
        await page.pressKey('Escape');
        const closedCleanly = await page.waitForFn(() => !document.querySelector('.VPLocalSearchBox'), { timeoutMs: 4000 });
        await sleep(140);
        Object.assign(meta, { inputVisible, hasResults, modalInfo, closedCleanly });
        check(inputVisible && modalInfo.hasModal, 'local_search_modal_opens', { selector: '.VPLocalSearchBox', detail: modalInfo });
        check(hasResults && modalInfo.resultCount >= 1, 'local_search_renders_results', { selector: '.VPLocalSearchBox .results', detail: modalInfo });
        check(modalInfo.inViewport, 'local_search_modal_in_viewport', { code: 'overlay_clipped_viewport', selector: '.VPLocalSearchBox .shell', detail: modalInfo });
        check(modalInfo.unoccluded, 'local_search_modal_unoccluded', { code: 'overlay_occluded', selector: '.VPLocalSearchBox .shell', detail: modalInfo });
        check(closedCleanly, 'local_search_modal_closes_on_escape', { selector: '.VPLocalSearchBox', detail: { closedCleanly } });
      }),
  ];
}
