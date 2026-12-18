import { clickFor, clickAndSettle, keyAndSettle, desktopCases, finishScenario, mkAssert, sleep, snap, viewport } from './harness-common.mjs';
import { getDesktopPhase2Scenarios } from './desktop-scenarios-phase2.mjs';

function harnessUrl(baseUrl, params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) { if (v !== undefined && v !== null && v !== '') qs.set(k, String(v)); }
  return `${baseUrl}/harness?${qs.toString()}`;
}

async function openHarness(page, baseUrl, params, waitSelector = null) {
  await page.goto(harnessUrl(baseUrl, params));
  await page.waitForFn('Boolean(window.__ag_custom_js_mounted && typeof window.__agyStudioDispose === "function")', { timeoutMs: 12000 });
  if (waitSelector) await page.waitForSelector(waitSelector, { timeoutMs: 8000 }).catch(() => null);
  await sleep(220);
}

function makeScenario(id, title, { width, height, colorScheme = 'light', tags = [] }, run) {
  return { id, surface: 'desktop', title, viewport: viewport(width, height), colorScheme, tags, run };
}

export function getDesktopScenarios(baseUrl) {
  const helpers = { sleep, openHarness, snap, mkAssert, finishScenario, makeScenario };
  const scenario = desktopCases(baseUrl, helpers);
  return [
    ...[
      ['light-normal', 'Overview Usage Card (Light · Normal)', 1440, 900, 'light', 'light', 'zh', 'normal'],
      ['dark-stress', 'Overview Usage Card (Dark · Stress · Overflow & Share-Pill Contrast)', 1440, 900, 'dark', 'dark stress', 'zh', 'stress'],
      ['compact-960', 'Overview Usage Card (960x700 Compact · Light Stress)', 960, 700, 'light', 'compact', 'en', 'stress'],
    ].map(([key, title, width, height, theme, tags, lang, profile]) =>
      scenario(`overview-usage-${key}`, title, width, height, theme, `overview usage ${tags}`, async ({ page, open, capture, finish }) => {
        await open('#agy-ov-usage-card .agy-usage-models', { lang, profile });
        const info = await page.evalFn(() => {
          const card = document.getElementById('agy-ov-usage-card');
          const breakdown = card?.querySelector('.agy-usage-breakdown');
          const models = card?.querySelector('.agy-usage-models');
          const pill = card?.querySelector('.agy-usage-share-pill');
          const modelRows = models?.querySelectorAll('.agy-usage-model-row').length || 0;
          const tabs = card?.querySelectorAll('[data-agy-usage-period]') || [];
          const ovPanel = document.querySelector('[data-testid="overview-panel"]');
          const undefinedHits = ovPanel
            ? Array.from(ovPanel.querySelectorAll('*')).filter((el) => el.children.length === 0 && String(el.textContent || '').includes('undefined'))
                .map((el) => String(el.textContent || '').trim().slice(0, 80))
            : [];
          return {
            exists: Boolean(models), rowCount: modelRows, sharePillColor: pill ? getComputedStyle(pill).color : '', hasCard: Boolean(card),
            hasBreakdown: Boolean(breakdown), breakdownScrollW: breakdown ? breakdown.scrollWidth : 0,
            breakdownClientW: breakdown ? breakdown.clientWidth : 0, modelsScrollW: models ? models.scrollWidth : 0,
            modelsClientW: models ? models.clientWidth : 0, modelRows, periodTabCount: tabs.length,
            hasLiteralUndefined: Boolean((ovPanel?.textContent || '').includes('undefined') || undefinedHits.length > 0), undefinedHits,
          };
        });
        if (profile === 'normal' && info.periodTabCount >= 2) {
          await page.click('#agy-ov-usage-card [data-agy-usage-period="week"]').catch(() => {});
          await sleep(120);
          await page.click('#agy-ov-usage-card [data-agy-usage-period="day"]').catch(() => {});
          await sleep(120);
        }
        await capture(`overview-usage-${key}`, '#agy-ov-usage-card');
        const assertions = [
          mkAssert('usage breakdown has no horizontal overflow', info.breakdownScrollW <= info.breakdownClientW + 2, { code: 'usage_breakdown_overflow', selector: '.agy-usage-breakdown', detail: info }),
          mkAssert('usage models list has no horizontal overflow', info.modelsScrollW <= info.modelsClientW + 2, { code: 'usage_models_overflow', selector: '.agy-usage-models', detail: info }),
          mkAssert('overview panel renders zero literal undefined strings', !info.hasLiteralUndefined, { code: 'overview_literal_undefined', selector: '[data-testid="overview-panel"]', detail: info }),
        ];
        if (profile === 'normal') assertions.push(
          mkAssert('usage card mounted', info.hasCard, { selector: '#agy-ov-usage-card' }),
          mkAssert('usage breakdown rendered', info.hasBreakdown, { selector: '.agy-usage-breakdown' }),
          mkAssert('3 model rows rendered', info.modelRows >= 3, { selector: '.agy-usage-models', detail: info }),
          mkAssert('period tabs present', info.periodTabCount >= 3, { selector: '[data-agy-usage-period]', detail: info }),
        );
        else if (key === 'compact-960') assertions.push(mkAssert('compact usage card mounted', info.exists, { selector: '#agy-ov-usage-card', detail: info }));
        else assertions.push(mkAssert('stress model rows rendered', info.rowCount >= 5, { selector: '.agy-usage-models', detail: info }));
        return finish(info, assertions);
      })),
    scenario('overview-empty-cold', 'Overview Cold-Start Empty State (1280x800 Light)', 1280, 800, 'light', 'overview empty cold-start',
      async ({ page, open, capture, finish }) => {
        await open('#agy-ov-usage-card', { profile: 'empty' });
        const info = await page.evalFn(() => ({
          hasUsage: Boolean(document.getElementById('agy-ov-usage-card')),
          hasRetiredDigest: Boolean(document.getElementById('agy-ov-digest-card')),
          hasMainSubPill: Boolean(document.getElementById('agy-main-subagent-pill')),
        }));
        await capture('overview-empty-cold');
        return finish(info, [
          mkAssert('usage card mounted on cold start', info.hasUsage, { selector: '#agy-ov-usage-card' }),
          mkAssert('retired digest card remains absent', !info.hasRetiredDigest, { selector: '#agy-ov-digest-card' }),
          mkAssert('subagent pill hidden when zero active subagents', !info.hasMainSubPill, { selector: '#agy-main-subagent-pill' }),
        ]);
      }),
    scenario('settings-drawer-light-tabs', 'Settings Drawer All L1/L2 Tabs & Escape Symmetry (Light)', 1440, 900, 'light', 'settings drawer light',
      async ({ page, open, drawer, capture, finish }) => {
        await open('#agy-studio-sidebar-entry');
        await drawer();
        await sleep(180);
        await capture('settings-drawer-l1', '#agy-maga-settings-drawer');
        const tabs = ['chat', 'models', 'automation', 'rules', 'appearance', 'remote', 'system'], visited = [];
        for (const tabId of tabs) {
          const btnSel = `#agy-maga-settings-drawer [data-ms-nav="${tabId}"]`;
          const exists = await page.eval(`Boolean(document.querySelector(${JSON.stringify(btnSel)}))`);
          if (!exists) continue;
          await clickAndSettle(page, btnSel, 180);
          visited.push(tabId);
          await capture(`settings-drawer-${tabId}`, '#agy-maga-settings-drawer');
          await keyAndSettle(page, 'Escape', 150);
        }
        // Escape on L1 closes drawer
        await keyAndSettle(page, 'Escape', 240);
        const closed = await page.eval('!document.querySelector("#agy-maga-settings-drawer[data-open=\\"1\\"]")');
        return finish({ visited, closed }, [
          mkAssert('visited all 7 settings L2 categories', visited.length === 7, { selector: '#agy-maga-settings-drawer', detail: { visited } }),
          mkAssert('Escape closes settings drawer cleanly', closed, { selector: '#agy-maga-settings-drawer' }),
        ]);
      }),
    scenario('settings-drawer-dark-compact', 'Settings Drawer Compact 960x680 (Dark · Stress)', 960, 680, 'dark', 'settings drawer dark compact',
      async ({ page, open, drawer, capture, finish }) => {
        await open('#agy-studio-sidebar-entry', { profile: 'stress' });
        await drawer();
        await sleep(160);
        await capture('settings-drawer-dark-l1-adv', '#agy-maga-settings-drawer');
        await clickFor(page, '#agy-maga-settings-drawer [data-ms-nav="models"]', '#agy-maga-settings-drawer .agy-ms-studio-split', 5000, false);
        await sleep(180);
        await capture('settings-drawer-dark-theme-split', '#agy-maga-settings-drawer');
        const hasSplit = await page.eval('Boolean(document.querySelector("#agy-maga-settings-drawer .agy-ms-studio-split"))');
        return finish(null, [mkAssert('settings theme studio split mounted', hasSplit, { selector: '.agy-ms-studio-split' })]);
      }),
    scenario('settings-zindex-stacking', 'Settings Drawer Z-Index Stacking vs Quota Popover Overlay', 1440, 900, 'light', 'settings zindex stacking',
      async ({ page, open, capture, finish }) => {
        await open('#ag-claude-ctx-ring');
        await page.click('#ag-claude-ctx-ring');
        const popoverOpenedBefore = Boolean(
          await page.waitForSelector('#ag-claude-quota-popover[data-open="true"]', { timeoutMs: 4000 }).catch(() => false)
        );
        await sleep(120);
        await clickFor(page, '#agy-studio-sidebar-entry', '#agy-maga-settings-drawer[data-open="1"]', 4000, false);
        await sleep(180);
        const zInfo = await page.evalFn(() => {
          const drawer = document.getElementById('agy-maga-settings-drawer');
          const pop = document.getElementById('ag-claude-quota-popover');
          const dZ = drawer ? Number(getComputedStyle(drawer).zIndex || 0) : 0;
          const pZ = pop ? Number(getComputedStyle(pop).zIndex || 0) : 0;
          const dRect = drawer ? drawer.getBoundingClientRect() : null;
          let topElAtDrawerCenter = '', drawerIsTopmost = false;
          if (dRect && dRect.width > 0 && dRect.height > 0) {
            const hits = document.elementsFromPoint(dRect.left + dRect.width / 2, dRect.top + dRect.height / 2);
            const hit = hits[0] || null;
            topElAtDrawerCenter = hit ? (hit.id || hit.className || hit.tagName) : '';
            drawerIsTopmost = Boolean(hit && drawer && (hit === drawer || drawer.contains(hit)));
          }
          return { dZ, pZ, hasRetiredAutonomyMenu: Boolean(document.getElementById('agy-autonomy-menu')), topElAtDrawerCenter, drawerIsTopmost };
        });
        await capture('settings-zindex-stacking');
        return finish({ popoverOpenedBefore, ...zInfo }, [
          mkAssert('quota popover opened before settings trigger', popoverOpenedBefore, { selector: '#ag-claude-quota-popover', detail: zInfo }),
          mkAssert('settings drawer opened above popover z-layer', zInfo.dZ > 0 && zInfo.dZ >= zInfo.pZ, { selector: '#agy-maga-settings-drawer', detail: zInfo }),
          mkAssert('retired autonomy popover menu absent', !zInfo.hasRetiredAutonomyMenu, { selector: '#agy-autonomy-menu', detail: zInfo }),
          mkAssert('settings drawer is topmost and unoccluded', zInfo.drawerIsTopmost, { code: 'drawer_occluded', selector: '#agy-maga-settings-drawer', detail: zInfo }),
        ]);
      }),
    scenario('settings-win32-lite', 'Settings Drawer Win32 30px Titlebar Offset & perf="lite" (Dark)', 1280, 800, 'dark', 'settings win32 dark',
      async ({ page, open, capture, finish }) => {
        await open('#agy-studio-sidebar-entry', { platform: 'win32' });
        await clickFor(page, '#agy-studio-sidebar-entry', '#agy-maga-settings-drawer[data-open="1"]', 4000, false);
        await sleep(180);
        const info = await page.evalFn(() => {
          const root = document.documentElement, drawer = document.getElementById('agy-maga-settings-drawer');
          const dRect = drawer ? drawer.getBoundingClientRect() : null;
          return {
            platform: root.getAttribute('data-agy-platform'), perf: root.getAttribute('data-agy-perf'),
            drawerTopVar: drawer ? drawer.style.getPropertyValue('--agy-drawer-top') : '', drawerTopPx: dRect ? Math.round(dRect.top) : 0,
          };
        });
        await capture('settings-win32-lite', { checkWin32LiteAnimations: true });
        return finish(info, [
          mkAssert('win32 sets data-agy-perf="lite"', info.perf === 'lite', { selector: 'html', detail: info }),
          mkAssert('settings drawer clears 30px win32 topbar', info.drawerTopPx >= 48, { selector: '#agy-maga-settings-drawer', detail: info }),
        ]);
      }),
    scenario('autonomy-pill-on-demand-light', 'On-Demand Autonomy Pill Direct Action & Dismiss (Light · Normal)', 1440, 900, 'light', 'autonomy pill light',
      async ({ page, open, capture, finish }) => {
        await open('#agy-autonomy-pill[data-state="review"]', { opusGate: 'pending' });
        const info = await page.evalFn(() => {
          const pill = document.getElementById('agy-autonomy-pill');
          const pr = pill && !pill.hidden ? pill.getBoundingClientRect() : null;
          const dismiss = pill?.querySelector('.agy-auto-dismiss');
          return {
            hasPill: Boolean(pill && !pill.hidden), state: pill?.getAttribute('data-state') || '',
            inViewport: Boolean(pr && pr.width > 0 && pr.left >= 0 && pr.right <= window.innerWidth && pr.top >= 0 && pr.bottom <= window.innerHeight),
            dismissVisible: Boolean(dismiss && !dismiss.hidden), hasRetiredMenu: Boolean(document.getElementById('agy-autonomy-menu')),
          };
        });
        await capture('autonomy-pill-on-demand-light', '#agy-autonomy-pill');
        return finish(info, [
          mkAssert('on-demand autonomy pill rendered for pending review', info.hasPill && info.state === 'review', { selector: '#agy-autonomy-pill', detail: info }),
          mkAssert('autonomy pill fits inside viewport with dismiss trigger', info.inViewport && info.dismissVisible, { selector: '#agy-autonomy-pill', detail: info }),
          mkAssert('retired #agy-autonomy-menu never mounts', !info.hasRetiredMenu, { selector: '#agy-autonomy-menu', detail: info }),
        ]);
      }),
    scenario('autonomy-pill-tight-stress', 'Autonomy Pill Tight Width Clipping (960x680 Dark · Stress)', 960, 680, 'dark', 'autonomy tight stress',
      async ({ page, open, capture, finish }) => {
        await open('#agy-autonomy-pill[data-state="review"]', { lang: 'en', profile: 'stress', opusGate: 'pending' });
        const info = await page.evalFn(() => {
          const pill = document.getElementById('agy-autonomy-pill'), main = pill?.querySelector('.agy-auto-main');
          const dismiss = pill?.querySelector('.agy-auto-dismiss'), pr = pill?.getBoundingClientRect();
          const dr = dismiss && !dismiss.hidden ? dismiss.getBoundingClientRect() : null;
          return {
            pillW: pr ? Math.round(pr.width) : 0, pillScrollW: pill ? pill.scrollWidth : 0, mainScrollW: main ? main.scrollWidth : 0,
            mainClientW: main ? main.clientWidth : 0, dismissW: dr ? Math.round(dr.width) : 0,
            dismissClipped: Boolean(pr && dr && dr.right > pr.right + 1),
          };
        });
        await capture('autonomy-pill-tight-stress', '#agy-autonomy-pill');
        return finish(info, [mkAssert('autonomy pill rendered in stress mode', info.pillW > 0 && !info.dismissClipped, { selector: '#agy-autonomy-pill', detail: info })]);
      }),
    scenario('footer-capsules-darwin-stress', 'Unified Footer Capsules & Critical Context Ring (Darwin Dark · Stress)', 1280, 800, 'dark', 'footer capsules stress',
      async ({ page, open, capture, finish }) => {
        await open('.agy-composer-footer', { profile: 'stress' });
        const info = await page.evalFn(() => ({
          hasFooter: Boolean(document.querySelector('.agy-composer-footer')),
          hasSpeedPill: Boolean(document.getElementById('ag-live-metrics-pill')),
          ctxTier: document.getElementById('ag-claude-ctx-ring')?.getAttribute('data-agy-ctx-tier') || '',
          hasPickerHost: Boolean(document.getElementById('agy-capsule-picker-host') || document.querySelector('[data-agy-picker-host]')),
          hasAutoPill: Boolean(document.getElementById('agy-autonomy-pill')),
        }));
        await capture('footer-capsules-darwin-stress', '.agy-composer-footer');
        return finish(info, [
          mkAssert('footer mounted', info.hasFooter, { selector: '.agy-composer-footer' }),
          mkAssert('context ring at crit tier', info.ctxTier === 'crit', { selector: '#ag-claude-ctx-ring', detail: info }),
          mkAssert('live metrics pill present', info.hasSpeedPill, { selector: '#ag-live-metrics-pill' }),
        ]);
      }),
    scenario('footer-win32-perf-lite', 'Footer & Subagent Dots Under Win32 perf="lite" (Infinite Animation Check)', 1280, 800, 'light', 'footer win32 perf-lite animations',
      async ({ page, open, capture, finish }) => {
        await open('.agy-composer-footer', { platform: 'win32', profile: 'stress', subagents: '1' });
        await capture('footer-win32-perf-lite', { checkWin32LiteAnimations: true });
        const perfAttr = await page.eval('document.documentElement.getAttribute("data-agy-perf")');
        return finish({ perfAttr }, [mkAssert('win32 perf=lite active', perfAttr === 'lite', { selector: 'html' })]);
      }),
    scenario('subagent-pill-menu-narrow', 'Subagent Pill, Selector Menu & Split Footer Pills (960x700 Dark · Stress)', 960, 700, 'dark', 'subagent narrow stress',
      async ({ page, open, capture, finish }) => {
        await open('#agy-main-subagent-pill', { profile: 'stress', subagents: '1' });
        const hasPill = await page.eval('Boolean(document.getElementById("agy-main-subagent-pill"))');
        if (hasPill) {
          await page.click('#agy-main-subagent-pill');
          await page.waitForSelector('#agy-subagent-menu[data-open="1"]', { timeoutMs: 4000 }).catch(() => {});
          await sleep(160);
        }
        const info = await page.evalFn(() => {
          const menu = document.getElementById('agy-subagent-menu'), r = menu ? menu.getBoundingClientRect() : null;
          const subPills = document.querySelectorAll('[data-testid="subagent-tab-composer"] [data-agy-sub-pill]').length;
          return {
            hasPill: Boolean(document.getElementById('agy-main-subagent-pill')), menuOpen: menu?.getAttribute('data-open') === '1',
            menuInBounds: Boolean(r && r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight), subPills,
          };
        });
        await capture('subagent-pill-menu-narrow');
        return finish(info, [
          mkAssert('main subagent pill rendered', info.hasPill, { selector: '#agy-main-subagent-pill', detail: info }),
          mkAssert('subagent menu opens cleanly', info.menuOpen, { selector: '#agy-subagent-menu', detail: info }),
          mkAssert('subagent footer pills rendered in aux composer', info.subPills >= 2, { selector: '[data-agy-sub-pill]', detail: info }),
        ]);
      }),
    scenario('topbar-worktree-darwin-narrow', 'Topbar Project Bar & Worktree Menu at 760px Narrow Width (Light · Stress)', 760, 700, 'light', 'topbar worktree narrow',
      async ({ page, open, capture, finish }) => {
        await open('#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]', { profile: 'stress', overview: '0' });
        await clickFor(page, '#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]', '#agy-wt-menu', 4000, false);
        await sleep(180);
        const info = await page.evalFn(() => {
          const bar = document.getElementById('agy-conv-project-bar');
          const menu = document.getElementById('agy-wt-menu'), mr = menu ? menu.getBoundingClientRect() : null;
          return {
            hasBar: Boolean(bar), hasMenu: Boolean(menu), menuW: mr ? Math.round(mr.width) : 0, menuH: mr ? Math.round(mr.height) : 0,
            menuInViewport: Boolean(mr && mr.left >= 0 && mr.right <= window.innerWidth && mr.bottom <= window.innerHeight),
          };
        });
        await capture('topbar-worktree-darwin-narrow');
        return finish(info, [
          mkAssert('conversation project topbar mounted', info.hasBar, { selector: '#agy-conv-project-bar' }),
          mkAssert('worktree menu opened', info.hasMenu, { selector: '#agy-wt-menu', detail: info }),
          mkAssert('worktree menu stays within 760px viewport', info.menuInViewport, { selector: '#agy-wt-menu', detail: info }),
        ]);
      }),
    scenario('topbar-worktree-win32', 'Topbar Worktree Menu Win32 Titlebar Clearance & Height Clamp (1024x700 Dark)', 1024, 700, 'dark', 'topbar worktree win32',
      async ({ page, open, capture, finish }) => {
        await open('#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]', { platform: 'win32', profile: 'stress' });
        await clickFor(page, '#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]', '#agy-wt-menu', 4000, false);
        await sleep(180);
        const info = await page.evalFn(() => {
          const menu = document.getElementById('agy-wt-menu'), mr = menu ? menu.getBoundingClientRect() : null;
          return { hasMenu: Boolean(menu), top: mr ? Math.round(mr.top) : 0, bottom: mr ? Math.round(mr.bottom) : 0, vh: window.innerHeight };
        });
        await capture('topbar-worktree-win32', { checkWin32LiteAnimations: true });
        return finish(info, [
            mkAssert('win32 worktree menu opened', info.hasMenu, { selector: '#agy-wt-menu', detail: info }),
            mkAssert('win32 worktree menu clears 30px titlebar', info.top >= 30, { selector: '#agy-wt-menu', detail: info }),
          ]);
      }),
    scenario('step-plan-bar-light', 'Composer-Top Step Plan Bar Layout & Retired Lineage Bar Absence (1280x800 Light)', 1280, 800, 'light', 'step-plan composer-top',
      async ({ page, open, capture, finish }) => {
        await open('#agy-step-plan-bar', { profile: 'stress' });
        await sleep(160);
        const info = await page.evalFn(() => {
          const sp = document.getElementById('agy-step-plan-bar');
          const sr = sp && !sp.hidden ? sp.getBoundingClientRect() : null;
          return {
            hasRetiredLineageBar: Boolean(document.getElementById('agy-handoff-lineage-bar')),
            stepPlanVisible: Boolean(sr && sr.height > 0 && sr.width > 0), stepPlanOverflowX: sp ? sp.scrollWidth > sp.clientWidth + 2 : false,
            stepPlanW: sr ? Math.round(sr.width * 10) / 10 : 0,
          };
        });
        await capture('step-plan-bar-light', '#agy-step-plan-bar');
        return finish(info, [
          mkAssert('step plan bar visible with zero horizontal overflow', info.stepPlanVisible && !info.stepPlanOverflowX, { selector: '#agy-step-plan-bar', detail: info }),
          mkAssert('retired handoff lineage bar absent', !info.hasRetiredLineageBar, { selector: '#agy-handoff-lineage-bar', detail: info }),
        ]);
      }),
    scenario('step-plan-narrow-dark', 'Step Plan Bar in Narrow Split Pane (900x700 Dark)', 900, 700, 'dark', 'step-plan narrow dark stress',
      async ({ page, open, capture, finish }) => {
        await open('#agy-step-plan-bar', { profile: 'stress', subagents: '1' });
        await sleep(160);
        const info = await page.evalFn(() => {
          const sp = document.getElementById('agy-step-plan-bar');
          const sr = sp && !sp.hidden ? sp.getBoundingClientRect() : null;
          return {
            hasRetiredLineageBar: Boolean(document.getElementById('agy-handoff-lineage-bar')),
            stepPlanVisible: Boolean(sr && sr.height > 0 && sr.width > 0), stepPlanOverflowX: sp ? sp.scrollWidth > sp.clientWidth + 2 : false,
            stepPlanW: sr ? Math.round(sr.width * 10) / 10 : 0,
          };
        });
        await capture('step-plan-narrow-dark', '#agy-step-plan-bar');
        return finish(info, [
          mkAssert('step plan bar rendered cleanly in narrow split pane', info.stepPlanVisible && !info.stepPlanOverflowX, { selector: '#agy-step-plan-bar', detail: info }),
          mkAssert('retired handoff lineage bar absent in narrow split pane', !info.hasRetiredLineageBar, { selector: '#agy-handoff-lineage-bar', detail: info }),
        ]);
      }),
    scenario('projects-grid-light-normal', 'Projects Full-Page Cockpit View (1440x900 Light · Normal)', 1440, 900, 'light', 'projects grid light',
      async ({ page, open, capture, finish }) => {
        await open('#ag-claude-projects-view[data-open="true"] .ag-hub-card', { view: 'projects' });
        await sleep(220);
        const info = await page.evalFn(() => {
          const view = document.getElementById('ag-claude-projects-view');
          return {
            isOpen: view?.getAttribute('data-open') === 'true',
            activeView: view?.getAttribute('data-ag-proj-view') || '',
            hasSearch: Boolean(view?.querySelector('#ag-proj-search-input')),
            hasSort: Boolean(view?.querySelector('#ag-proj-sort')),
            terminalSections: view ? view.querySelectorAll('section.ag-hub-terminal-section').length : 0,
            projectCards: view ? view.querySelectorAll('article.ag-hub-card[data-ag-proj-id]').length : 0,
            menuToggles: view ? view.querySelectorAll('.ag-hub-menu-toggle').length : 0,
          };
        });
        await capture('projects-grid-light-normal', '#ag-claude-projects-view');
        return finish(info, [
          mkAssert('projects cockpit opened with search, sort, terminal section and 4+ cards', info.isOpen && info.activeView === 'hub' && info.hasSearch && info.hasSort && info.terminalSections >= 1 && info.projectCards >= 4 && info.menuToggles >= 4, { selector: '#ag-claude-projects-view', detail: info }),
        ]);
      }),
    scenario('projects-grid-win32-dark-stress', 'Projects Cockpit Win32 --ag-proj-top Clearance & 15 Long Projects (Dark · Stress)', 1280, 800, 'dark', 'projects grid win32 stress',
      async ({ page, open, capture, finish }) => {
        await open('#ag-claude-projects-view[data-open="true"] .ag-hub-card', { platform: 'win32', profile: 'stress', view: 'projects' });
        await sleep(220);
        const info = await page.evalFn(() => {
          const view = document.getElementById('ag-claude-projects-view');
          const vr = view ? view.getBoundingClientRect() : null;
          return {
            isOpen: view?.getAttribute('data-open') === 'true', topPx: vr ? Math.round(vr.top) : 0,
            activeView: view?.getAttribute('data-ag-proj-view') || '',
            terminalSections: view ? view.querySelectorAll('section.ag-hub-terminal-section').length : 0,
            projectCards: view ? view.querySelectorAll('article.ag-hub-card[data-ag-proj-id]').length : 0,
          };
        });
        await capture('projects-grid-win32-dark-stress', { scopeSelector: '#ag-claude-projects-view', checkWin32LiteAnimations: true });
        return finish(info, [
          mkAssert('win32 projects view clears 30px topbar', info.isOpen && info.topPx >= 28, { selector: '#ag-claude-projects-view', detail: info }),
          mkAssert('15 stress project cards rendered in cockpit', info.activeView === 'hub' && info.terminalSections >= 1 && info.projectCards >= 15, { selector: 'article.ag-hub-card[data-ag-proj-id]', detail: info }),
        ]);
      }),
    scenario('projects-detail-composer', 'Projects Room Drill-Down & New-Chat Launch into Main Composer (Light · Normal)', 1440, 900, 'light', 'projects detail',
      async ({ page, open, capture, finish }) => {
        await open('#ag-claude-projects-view[data-open="true"] .ag-hub-card', { view: 'projects' });
        await clickFor(page, '#ag-claude-projects-view article.ag-hub-card[data-ag-proj-id]', '#ag-claude-projects-view .ag-hub-room .ag-pd-chat-row', 5000, false);
        await sleep(200);
        const roomInfo = await page.evalFn(() => ({
          hasRoom: Boolean(document.querySelector('#ag-claude-projects-view .ag-hub-room')),
          hasBackBtn: Boolean(document.querySelector('#ag-claude-projects-view .ag-pd-back')),
          hasInlineComposer: Boolean(document.querySelector('#ag-claude-projects-view .ag-pd-composer-input')),
          hasEnvCard: Boolean(document.querySelector('#ag-claude-projects-view .ag-pd-env-card')),
          hasRulesCard: Boolean(document.querySelector('#ag-claude-projects-view .ag-pd-rules-card')),
          chatRows: document.querySelectorAll('#ag-claude-projects-view .ag-hub-room .ag-pd-chat-row').length,
        }));
        await capture('projects-detail-composer', '#ag-claude-projects-view');
        await clickFor(page, '#ag-claude-projects-view .ag-pd-back', '#ag-claude-projects-view article.ag-hub-card[data-ag-proj-id]', 5000, false);
        await clickFor(page, '#ag-claude-projects-view .ag-hub-menu-toggle', '#ag-claude-projects-view .ag-hub-menu:not([hidden]) button[data-action="new-chat"]', 5000, false);
        await clickAndSettle(page, '#ag-claude-projects-view .ag-hub-menu:not([hidden]) button[data-action="new-chat"]', 220);
        const afterClick = await page.evalFn(() => ({
          projectsClosed: !document.querySelector('#ag-claude-projects-view[data-open="true"]'),
          hasComposer: Boolean(document.getElementById('antigravity.agentSidePanelInputBox')),
          hasEditor: Boolean(document.querySelector('#antigravity\\.agentSidePanelInputBox [data-lexical-editor="true"]')),
        }));
        const info = { ...roomInfo, ...afterClick };
        return finish(info, [
          mkAssert('project room renders inline composer, env card, rules card and chat rows', info.hasRoom && info.hasBackBtn && info.hasInlineComposer && info.hasEnvCard && info.hasRulesCard && info.chatRows >= 1, { selector: '.ag-hub-room', detail: info }),
          mkAssert('clicking project new-chat closes overlay and exposes main composer', info.projectsClosed && info.hasComposer && info.hasEditor, { selector: '#antigravity\\.agentSidePanelInputBox', detail: info }),
        ]);
      }),
    scenario('projects-empty-cold', 'Projects Cockpit Cold-Start Empty State (1280x800 Light)', 1280, 800, 'light', 'projects empty cold-start',
      async ({ page, open, capture, finish }) => {
        await open('#ag-claude-projects-view[data-open="true"] .ag-hub-portfolio', { profile: 'empty', view: 'projects' });
        await sleep(200);
        const info = await page.evalFn(() => ({
          isOpen: document.getElementById('ag-claude-projects-view')?.getAttribute('data-open') === 'true',
          activeView: document.getElementById('ag-claude-projects-view')?.getAttribute('data-ag-proj-view') || '',
          hasPortfolio: Boolean(document.querySelector('#ag-claude-projects-view .ag-hub-portfolio')),
          cardCount: document.querySelectorAll('#ag-claude-projects-view article.ag-hub-card').length,
          chatRowCount: document.querySelectorAll('#ag-claude-projects-view .ag-pd-chat-row, #ag-claude-projects-view .ag-proj-row').length,
          hasNewProjBtn: Boolean(document.querySelector('#ag-claude-projects-view button[data-ag-proj-new]')),
        }));
        await capture('projects-empty-cold', '#ag-claude-projects-view');
        return finish(info, [
          mkAssert('empty projects cockpit opens cleanly with new project trigger', info.isOpen && info.activeView === 'hub' && info.hasPortfolio && info.hasNewProjBtn, { selector: '#ag-claude-projects-view', detail: info }),
          mkAssert('zero project cards or chat rows in empty profile', info.cardCount === 0 && info.chatRowCount === 0, { selector: '.ag-hub-portfolio', detail: info }),
        ]);
      }),
    scenario('inline-undo-edit', 'Inline Undo & Edit Bubble, File Revert Chips & ESC Cancel (Light · Normal)', 1280, 800, 'light', 'inline-undo editor chat',
      async ({ page, open, capture, finish }) => {
        await open('button[data-testid="revert-button"]');
        await page.click('button[data-testid="revert-button"]');
        await page.waitForSelector('.ag-claude-inline-editor', { timeoutMs: 5000 }).catch(() => {});
        await sleep(220);
        const openInfo = await page.evalFn(() => ({
          hasEditor: Boolean(document.querySelector('.ag-claude-inline-editor')),
          hasTextarea: Boolean(document.querySelector('.ag-claude-inline-textarea')),
          fileChips: document.querySelectorAll('.ag-claude-inline-file-chip').length,
        }));
        await capture('inline-undo-edit-open', '.ag-claude-inline-editor');
        await keyAndSettle(page, 'Escape', 160);
        const closedAfterEsc = await page.eval('!document.querySelector(".ag-claude-inline-editor")');
        return finish({ ...openInfo, closedAfterEsc }, [
          mkAssert('inline undo editor opened', openInfo.hasEditor && openInfo.hasTextarea, { selector: '.ag-claude-inline-editor', detail: openInfo }),
          mkAssert('file revert preview chips rendered', openInfo.fileChips >= 3, { selector: '.ag-claude-inline-file-chip', detail: openInfo }),
          mkAssert('Escape cancels inline edit and restores bubble', closedAfterEsc, { selector: '.ag-claude-inline-editor' }),
        ]);
      }),
    scenario('sidebar-recents-projects-stress', 'Sidebar Pinned, Recents, Native Project Headers & Shortcut Badges (Dark · Stress)', 1280, 800, 'dark', 'sidebar recents projects stress',
      async ({ page, open, capture, finish }) => {
        await open('#ag-claude-recent-section', { profile: 'stress' });
        await sleep(200);
        const info = await page.evalFn(() => ({
          hasRecents: Boolean(document.getElementById('ag-claude-recent-section')),
          recentRows: document.querySelectorAll('#ag-claude-recent-section .ag-recent-row').length,
          nativeProjectHeaders: document.querySelectorAll('[data-testid="conversation-list-sidebar"] [data-testid="project-header"]').length,
          hasRetiredSidebarProjects: Boolean(document.getElementById('ag-claude-sidebar-projects')),
          shortcutBadges: document.querySelectorAll('.agy-row-shortcut-badge').length,
        }));
        await capture('sidebar-recents-projects-stress', '.host-left-sidebar');
        return finish(info, [
          mkAssert('recents section rendered', info.hasRecents && info.recentRows >= 2, { selector: '#ag-claude-recent-section', detail: info }),
          mkAssert('native sidebar project headers rendered and retired takeover absent', info.nativeProjectHeaders >= 2 && !info.hasRetiredSidebarProjects, { selector: '[data-testid="conversation-list-sidebar"] [data-testid="project-header"]', detail: info }),
          mkAssert('shortcut badges present on pinned rows', info.shortcutBadges >= 2, { selector: '.agy-row-shortcut-badge', detail: info }),
        ]);
      }),
    ...getDesktopPhase2Scenarios(baseUrl, helpers),
  ];
}
