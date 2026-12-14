// CDP bootstrap. The daemon supplies a lexical desktop entry alongside the data payload.
(function runBoot(boot, mountDesktop, fromDcl) {
  const IS_SWARM_PLUGIN_FRAME = !!(
    window.location &&
    ((window.location.protocol === 'plugin:' && /^swarm--/i.test(window.location.hostname || '')) ||
      /^plugin:\/\/swarm--/i.test(String(window.location.href || '')))
  );
  if (window.top !== window && !IS_SWARM_PLUGIN_FRAME) return;
  if (!boot || typeof boot !== 'object') return;

  if (window.__ag_boot_dcl_handler) {
    try {
      window.removeEventListener('DOMContentLoaded', window.__ag_boot_dcl_handler);
    } catch {}
    window.__ag_boot_dcl_handler = null;
  }
  if (window.__ag_boot_doc_observer) {
    try {
      window.__ag_boot_doc_observer.disconnect();
    } catch {}
    window.__ag_boot_doc_observer = null;
  }

  const isPreloadHost = () => {
    if (IS_SWARM_PLUGIN_FRAME || (window.location && window.location.protocol === 'vscode-file:')) {
      return true;
    }
    if (window.__APP_CONFIG__ && window.__APP_CONFIG__.productName === 'antigravity') {
      return true;
    }
    return !!(
      window.electronNative &&
      ((typeof window.electronNative.setTitleBarOverlay === 'function' &&
        window.nativeStorage &&
        typeof window.nativeStorage.getItems === 'function') ||
        (typeof window.electronNative.getZoomLevel === 'function' &&
          window.electronNative.wcvBrowser &&
          typeof window.electronNative.wcvBrowser.setThemeColor === 'function'))
    );
  };

  const isAntigravityHost = () => {
    if (isPreloadHost()) return true;
    return !!(
      typeof document !== 'undefined' &&
      typeof document.querySelector === 'function' &&
      document.querySelector(
        'link[href*="/jetbox.css"], body[data-agy-theme], body[data-newux-theme], [id="antigravity.agentSidePanelInputBox"]'
      )
    );
  };

  const scheduleBootOnDcl = () => {
    if (typeof window.addEventListener !== 'function') return;
    window.__ag_boot_dcl_handler = () => {
      window.__ag_boot_dcl_handler = null;
      runBoot(boot, mountDesktop, true);
    };
    window.addEventListener('DOMContentLoaded', window.__ag_boot_dcl_handler, { once: true });
  };

  if (typeof document === 'undefined' || !document.documentElement) {
    if (typeof document !== 'undefined') {
      if (isPreloadHost() && typeof MutationObserver === 'function') {
        try {
          const obs = new MutationObserver(() => {
            if (document.documentElement) {
              try {
                obs.disconnect();
              } catch {}
              window.__ag_boot_doc_observer = null;
              runBoot(boot, mountDesktop, false);
            }
          });
          window.__ag_boot_doc_observer = obs;
          obs.observe(document, { childList: true });
        } catch {}
      }
      if (!fromDcl && document.readyState === 'loading') {
        scheduleBootOnDcl();
      }
    }
    return;
  }

  if (!isAntigravityHost()) {
    if (!fromDcl && document.readyState === 'loading') {
      scheduleBootOnDcl();
      return;
    }
    window.__ag_skip_non_host = true;
    return;
  }

  if (window.__ag_skip_non_host) {
    try {
      delete window.__ag_skip_non_host;
    } catch {
      window.__ag_skip_non_host = false;
    }
  }

  const PATCH_VERSION = boot.version || 'anti-claude-core';
  const DETECTED_OS =
    boot.platform || (/Win/i.test(navigator.platform || '') ? 'win32' : /Mac/i.test(navigator.platform || '') ? 'darwin' : 'linux');
  const ENABLED = boot.enabled !== false;
  const CSS_TEXT = boot.cssText || '';
  const CUSTOM_CSS_TEXT = boot.customCss || '';
  const THEME_VARS = boot.themeVars && typeof boot.themeVars === 'object' ? boot.themeVars : {};
  const DARK_THEME_VARS = boot.darkThemeVars && typeof boot.darkThemeVars === 'object' ? boot.darkThemeVars : {};
  const DICT = boot.dict && typeof boot.dict === 'object' ? boot.dict : {};
  const MODULES = Object.assign(
    {
      i18n: false,
      metrics: true,
      zoomShortcuts: true,
      customCss: true,
      customJs: true
    },
    boot.modules || {}
  );
  const SELECTORS = Object.assign(
    {
      inputBoxId: 'antigravity.agentSidePanelInputBox',
      homeGreeting: '[data-testid="home-greeting"], [data-testid="home-splash-content"]'
    },
    boot.config && typeof boot.config.selectors === 'object' ? boot.config.selectors : {},
    boot.selectors || {}
  );
  const RPC_TOKEN = typeof boot.rpcToken === 'string' ? boot.rpcToken : '';
  const RPC_SESSION_ID = typeof boot.rpcSessionId === 'string' ? boot.rpcSessionId : '';

  /* Run previous cleanup callbacks before hot-reloading or tearing down */
  if (Array.isArray(window.__ag_cleanup_fns) && window.__ag_cleanup_fns.length > 0) {
    const prevCleanups = window.__ag_cleanup_fns.splice(0, window.__ag_cleanup_fns.length);
    for (let i = 0; i < prevCleanups.length; i++) {
      try {
        if (typeof prevCleanups[i] === 'function') prevCleanups[i]();
      } catch {}
    }
  }
  window.__ag_cleanup_fns = [];
  let runtimeDisposed = false;
  window.__ag_cleanup_fns.push(() => {
    runtimeDisposed = true;
    window.__ag_rpc_session_id = '';
    for (const pending of window.__ag_project_rpc_pending?.values() || []) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: 'rpc_unavailable' });
    }
    window.__ag_project_rpc_pending?.clear();
  });

  if (window.__ag_dcl_handler) {
    try {
      window.removeEventListener('DOMContentLoaded', window.__ag_dcl_handler);
    } catch {}
    window.__ag_dcl_handler = null;
  }
  if (window.__ag_doc_body_observer) {
    try {
      window.__ag_doc_body_observer.disconnect();
    } catch {}
    window.__ag_doc_body_observer = null;
  }
  if (window.__ag_theme_mode_observer) {
    try {
      window.__ag_theme_mode_observer.disconnect();
    } catch {}
    window.__ag_theme_mode_observer = null;
  }
  if (window.__ag_mql_cleanup) {
    try {
      window.__ag_mql_cleanup();
    } catch {}
    window.__ag_mql_cleanup = null;
  }
  if (window.__ag_zoom_keydown_fn) {
    try {
      window.removeEventListener('keydown', window.__ag_zoom_keydown_fn, true);
    } catch {}
    window.__ag_zoom_keydown_fn = null;
  }
  window.__ag_sync_preset_fn = null;
  window.__ag_set_host_theme_mode = null;
  window.__agProjectCall = null;
  window.__ag_project_rpc_resolve = null;
  window.__ag_custom_js_mounted = false;
  window.__ag_studio_css_ready = false;

  if (!window.__ag_orig_text_map) {
    window.__ag_orig_text_map = new WeakMap();
  }
  window.__ag_i18n_dict = DICT;

  function restoreAllTranslations(root = document.body) {
    if (!root) return;
    const origTextMap = window.__ag_orig_text_map;
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const rec = origTextMap.get(node);
        if (rec) {
          if (node.nodeValue === rec.lastVal) {
            node.nodeValue = rec.origRaw;
          }
          origTextMap.delete(node);
        }
      }
      const attrNames = ['title', 'placeholder', 'aria-label'];
      const attrEls = root.querySelectorAll
        ? root.querySelectorAll(
            '[data-ag-orig-title], [data-ag-orig-title-last], [data-ag-orig-placeholder], [data-ag-orig-placeholder-last], [data-ag-orig-aria-label], [data-ag-orig-aria-label-last]'
          )
        : [];
      for (let i = 0; i < attrEls.length; i++) {
        const el = attrEls[i];
        for (let j = 0; j < attrNames.length; j++) {
          const attr = attrNames[j];
          const origAttr = 'data-ag-orig-' + attr;
          const lastAttr = origAttr + '-last';
          if (el.hasAttribute(origAttr) || el.hasAttribute(lastAttr)) {
            const savedOrig = el.getAttribute(origAttr);
            const savedLast = el.getAttribute(lastAttr);
            const cur = el.getAttribute(attr);
            if (savedOrig !== null && (savedLast === null || cur === savedLast)) {
              el.setAttribute(attr, savedOrig);
            }
            el.removeAttribute(origAttr);
            el.removeAttribute(lastAttr);
          }
        }
      }
    } catch {}
  }

  function applyThemeVars(varsObj, darkVarsObj = {}) {
    const keys = Object.keys(varsObj || {});
    const globalDecls = [];
    const lightDecls = [];
    const darkDecls = [];

    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = varsObj[k];
      if (!k.startsWith('--') || v === null || v === undefined || String(v).trim() === '') continue;
      const cleanVal = String(v).trim().replace(/[;{}]/g, '');
      if (k.startsWith('--ag-dark-')) {
        darkDecls.push(`${k}: ${cleanVal} !important;`);
      } else if (k.startsWith('--ag-')) {
        globalDecls.push(`${k}: ${cleanVal} !important;`);
      } else {
        lightDecls.push(`${k}: ${cleanVal} !important;`);
      }
    }
    const darkKeys = Object.keys(darkVarsObj || {});
    for (let i = 0; i < darkKeys.length; i++) {
      const k = darkKeys[i];
      const v = darkVarsObj[k];
      if (!k.startsWith('--') || v === null || v === undefined || String(v).trim() === '') continue;
      const cleanVal = String(v).trim().replace(/[;{}]/g, '');
      darkDecls.push(`${k}: ${cleanVal} !important;`);
    }

    let varStyle = document.getElementById('ag-user-theme-vars');
    if (globalDecls.length === 0 && lightDecls.length === 0 && darkDecls.length === 0) {
      if (varStyle) varStyle.remove();
    } else {
      const head = document.head || document.getElementsByTagName('head')[0] || document.documentElement;
      if (!varStyle) {
        varStyle = document.createElement('style');
        varStyle.id = 'ag-user-theme-vars';
      }
      if (head) {
        const customStyleEl = document.getElementById('antigravity-user-custom-style');
        if (customStyleEl && customStyleEl.parentNode === head) {
          head.insertBefore(varStyle, customStyleEl);
        } else if (varStyle.parentNode !== head) {
          head.appendChild(varStyle);
        }
      }
      const blocks = [];
      if (globalDecls.length > 0) {
        blocks.push(`:root, html[data-ag-os]:not([data-ag-disabled]), html[data-ag-os]:not([data-ag-disabled]) body { ${globalDecls.join(' ')} }`);
      }
      if (lightDecls.length > 0) {
        blocks.push(
          `html[data-ag-os][data-ag-theme-mode="light"], html[data-ag-os]:not([data-ag-theme-mode="dark"]) body:not(.dark) { ${lightDecls.join(' ')} }`
        );
      }
      if (darkDecls.length > 0) {
        blocks.push(
          `html[data-ag-os][data-ag-theme-mode="dark"], html[data-ag-os][data-ag-theme-mode="dark"] body, html[data-ag-os] body.dark { ${darkDecls.join(' ')} }`
        );
      }
      const nextCss = blocks.join('\n');
      if (varStyle.textContent !== nextCss) varStyle.textContent = nextCss;
    }

    if (varsObj && varsObj['--ag-chat-font-size']) {
      document.documentElement.setAttribute('data-ag-custom-font-size', 'true');
    } else {
      document.documentElement.removeAttribute('data-ag-custom-font-size');
    }
  }

  function syncNativeWindowChrome(isDark) {
    if (IS_SWARM_PLUGIN_FRAME) return;
    try {
      const bgHex = isDark ? '#212120' : '#FFFFFF';
      const sidebarHex = isDark ? '#191918' : '#F9F9F8';
      const fgHex = isDark ? '#FAF9F5' : '#141413';
      const setThemeColor = window.electronNative?.wcvBrowser?.setThemeColor;
      if (typeof setThemeColor === 'function' && window.__ag_last_curtain_hex !== bgHex) {
        window.__ag_last_curtain_hex = bgHex;
        Promise.resolve(setThemeColor(bgHex)).catch(() => {});
      }
      if (DETECTED_OS === 'win32' && typeof window.electronNative?.setTitleBarOverlay === 'function') {
        const sig = `${sidebarHex}|${fgHex}`;
        if (window.__ag_last_overlay_sig !== sig) {
          window.__ag_last_overlay_sig = sig;
          Promise.resolve(window.electronNative.setTitleBarOverlay({ color: sidebarHex, symbolColor: fgHex })).catch(() => {});
        }
      }
    } catch {}
  }

  /* Lossless teardown when disabled */
  if (!ENABLED) {
    runtimeDisposed = true;
    window.__ag_rpc_session_id = '';
    window.__ag_watched_cascade_id = '';
    window.__ag_studio_css_ready = false;
    for (const id of ['ag-custom-fonts', 'ag-user-theme-vars', 'antigravity-user-custom-style', 'ag-live-metrics-pill', 'ag-live-metrics-tooltip']) {
      const el = document.getElementById(id);
      if (el) el.remove();
    }
    applyThemeVars({}, {});
    for (const attr of ['data-ag-theme-mode', 'data-ag-page-type', 'data-ag-os', 'data-ag-ux-lang', 'data-ag-custom-font-size', 'data-ag-cjk-scale']) {
      document.documentElement.removeAttribute(attr);
    }
    if (document.body) restoreAllTranslations(document.body);
    if (boot.purgeLocalStorage === true || boot.config?.purgeLocalStorage === true) {
      try {
        if (typeof localStorage === 'object' && localStorage && typeof localStorage.removeItem === 'function') {
          for (const key of [
            'ag_claude_ux_modules_v1',
            'ag_claude_ux_recent_collapsed',
            'ag_claude_ux_unified_recents_collapsed',
            'agy_studio_prefs_cache_v1',
            'agy-capsule.effort-bar.v1',
            'agy_host_seed_applied_v1'
          ]) {
            try {
              localStorage.removeItem(key);
            } catch {}
          }
        }
      } catch {}
    }
    window.__ag_resolved_theme_mode = null;
    return null;
  }

  document.documentElement.setAttribute('data-ag-os', DETECTED_OS);

  /* Ensure <style> tags stay at the end of <head> after native CSS links */
  function ensureStylesMounted() {
    const head = document.head || document.getElementsByTagName('head')[0] || document.documentElement;
    if (!head) {
      window.__ag_studio_css_ready = false;
      return;
    }

    let baseStyle = document.getElementById('ag-custom-fonts');
    if (!baseStyle) {
      baseStyle = document.createElement('style');
      baseStyle.id = 'ag-custom-fonts';
    }
    if (baseStyle.textContent !== CSS_TEXT) {
      baseStyle.textContent = CSS_TEXT;
    }
    if (baseStyle.parentNode !== head) {
      head.appendChild(baseStyle);
    }

    applyThemeVars(THEME_VARS, DARK_THEME_VARS);

    let customStyle = document.getElementById('antigravity-user-custom-style');
    if (MODULES.customCss && CUSTOM_CSS_TEXT) {
      if (!customStyle) {
        customStyle = document.createElement('style');
        customStyle.id = 'antigravity-user-custom-style';
      }
      if (customStyle.textContent !== CUSTOM_CSS_TEXT) {
        customStyle.textContent = CUSTOM_CSS_TEXT;
      }
      if (customStyle.parentNode !== head || head.lastElementChild !== customStyle) {
        head.appendChild(customStyle);
      }
    } else if (customStyle) {
      customStyle.remove();
    }

    window.__ag_studio_css_ready = isStudioCssReady();
  }

  function isStudioCssReady() {
    if (!ENABLED || !MODULES.customCss || !CUSTOM_CSS_TEXT) return false;
    const el = document.getElementById('antigravity-user-custom-style');
    if (!el || !el.isConnected) return false;
    const text = String(el.textContent || '');
    if (!text.includes('--ag-studio-css-ready') && !text.includes('/* === BEGIN AGY-STUDIO-CSS === */')) {
      return false;
    }
    if (typeof getComputedStyle === 'function' && document.documentElement) {
      try {
        const val = String(getComputedStyle(document.documentElement).getPropertyValue('--ag-studio-css-ready') || '').trim();
        if (val === '1') return true;
      } catch {}
    }
    try {
      const rules = el.sheet && el.sheet.cssRules;
      if (rules && rules.length) {
        for (let i = rules.length - 1; i >= 0; i--) {
          const rule = rules[i];
          if (
            rule &&
            String(rule.selectorText || '').trim() === ':root' &&
            String(rule.cssText || '').includes('--ag-studio-css-ready')
          ) {
            return true;
          }
        }
      }
    } catch {}
    return false;
  }

  ensureStylesMounted();

  /* Resolve Light / Dark mode and sync across main window + swarm plugin iframes */
  function detectHostDarkMode() {
    if (IS_SWARM_PLUGIN_FRAME && (window.__ag_host_theme_mode === 'dark' || window.__ag_host_theme_mode === 'light')) {
      return window.__ag_host_theme_mode === 'dark';
    }
    const hEl = document.documentElement;
    const bEl = document.body;
    if (bEl) {
      if (bEl.classList.contains('dark') || bEl.classList.contains('theme-dark') || bEl.classList.contains('dark-theme')) {
        return true;
      }
      if (bEl.classList.contains('light') || bEl.classList.contains('theme-light') || bEl.classList.contains('light-theme')) {
        return false;
      }
      const agyTheme = (bEl.getAttribute('data-agy-theme') || bEl.getAttribute('data-newux-theme') || '').toLowerCase();
      if (agyTheme.includes('dark') || agyTheme.includes('onyx') || agyTheme.includes('night')) return true;
      if (agyTheme.includes('light') || agyTheme.includes('day')) return false;
    }
    if (hEl) {
      const dt = (hEl.getAttribute('data-theme') || '').toLowerCase();
      if (dt === 'dark') return true;
      if (dt === 'light') return false;
      if (hEl.classList.contains('dark')) return true;
    }
    if (typeof boot.hostThemeMode === 'string' && (boot.hostThemeMode === 'dark' || boot.hostThemeMode === 'light')) {
      return boot.hostThemeMode === 'dark';
    }
    return !!(typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  function syncThemeMode() {
    const isDark = detectHostDarkMode();
    const mode = isDark ? 'dark' : 'light';
    window.__ag_resolved_theme_mode = mode;
    if (document.documentElement.getAttribute('data-ag-theme-mode') !== mode) {
      document.documentElement.setAttribute('data-ag-theme-mode', mode);
    }
    if (IS_SWARM_PLUGIN_FRAME) {
      if (document.documentElement.getAttribute('data-theme') !== mode) {
        document.documentElement.setAttribute('data-theme', mode);
      }
      if (document.documentElement.style.getPropertyValue('color-scheme') !== mode) {
        document.documentElement.style.setProperty('color-scheme', mode);
      }
    } else {
      syncNativeWindowChrome(isDark);
      if (typeof window.__agSyncHostThemeMode === 'function' && window.__ag_last_synced_host_mode !== mode) {
        window.__ag_last_synced_host_mode = mode;
        try {
          window.__agSyncHostThemeMode(mode);
        } catch {}
      }
    }
    return mode;
  }

  window.__ag_sync_preset_fn = syncThemeMode;
  if (IS_SWARM_PLUGIN_FRAME) {
    if (boot.hostThemeMode === 'dark' || boot.hostThemeMode === 'light') {
      window.__ag_host_theme_mode = boot.hostThemeMode;
    }
    window.__ag_set_host_theme_mode = (mode) => {
      if (mode === 'dark' || mode === 'light') {
        window.__ag_host_theme_mode = mode;
        syncThemeMode();
      }
    };
  }

  syncThemeMode();

  if ((IS_SWARM_PLUGIN_FRAME || !MODULES.customJs || !mountDesktop) && typeof MutationObserver === 'function') {
    const modeObs = new MutationObserver(() => syncThemeMode());
    modeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    if (document.body) {
      modeObs.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-agy-theme', 'data-newux-theme'] });
    }
    window.__ag_theme_mode_observer = modeObs;
  }
  if (typeof window.matchMedia === 'function') {
    try {
      const mql = window.matchMedia('(prefers-color-scheme: dark)');
      const onChange = () => syncThemeMode();
      mql.addEventListener('change', onChange);
      window.__ag_mql_cleanup = () => mql.removeEventListener('change', onChange);
    } catch {}
  }

  /* Optional zoom shortcuts (Cmd/Ctrl + =, -, 0) */
  if (!IS_SWARM_PLUGIN_FRAME && MODULES.zoomShortcuts !== false && window.electronNative) {
    const onZoomKey = (ev) => {
      const mod = DETECTED_OS === 'darwin' ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey;
      if (!mod || ev.altKey) return;
      const en = window.electronNative;
      if (!en || typeof en.getZoomLevel !== 'function' || typeof en.setZoomLevel !== 'function') return;
      if (ev.key === '=' || ev.key === '+') {
        ev.preventDefault();
        Promise.resolve(en.getZoomLevel()).then((z) => en.setZoomLevel(Math.min(5, (Number(z) || 0) + 0.5))).catch(() => {});
      } else if (ev.key === '-' || ev.key === '_') {
        ev.preventDefault();
        Promise.resolve(en.getZoomLevel()).then((z) => en.setZoomLevel(Math.max(-3, (Number(z) || 0) - 0.5))).catch(() => {});
      } else if (ev.key === '0') {
        ev.preventDefault();
        Promise.resolve(en.setZoomLevel(0)).catch(() => {});
      }
    };
    window.__ag_zoom_keydown_fn = onZoomKey;
    window.addEventListener('keydown', onZoomKey, true);
  }

  function startDesktop() {
    if (runtimeDisposed || !document.body) return;
    if (IS_SWARM_PLUGIN_FRAME) {
      document.documentElement.setAttribute('data-ag-page-type', 'plugin');
    } else if (MODULES.customJs && typeof mountDesktop === 'function') {
      mountDesktop(context);
    }
  }

  /* Handle early NewDocument injection when document.body is not yet created */
  if (!document.body) {
    const onRuntimeBodyReady = () => {
      if (runtimeDisposed || !ENABLED || !document.body) return;
      if (window.__ag_dcl_handler) {
        try {
          window.removeEventListener('DOMContentLoaded', window.__ag_dcl_handler);
        } catch {}
        window.__ag_dcl_handler = null;
      }
      if (window.__ag_doc_body_observer) {
        try {
          window.__ag_doc_body_observer.disconnect();
        } catch {}
        window.__ag_doc_body_observer = null;
      }
      ensureStylesMounted();
      if (document.body && window.__ag_theme_mode_observer) {
        try {
          window.__ag_theme_mode_observer.observe(document.body, {
            attributes: true,
            attributeFilter: ['class', 'data-agy-theme', 'data-newux-theme']
          });
        } catch {}
      }
      syncThemeMode();
      startDesktop();
    };
    window.__ag_dcl_handler = onRuntimeBodyReady;
    window.addEventListener('DOMContentLoaded', onRuntimeBodyReady, { once: true });
    if (typeof MutationObserver === 'function' && document.documentElement) {
      const docObs = new MutationObserver(() => {
        if (document.body) onRuntimeBodyReady();
      });
      docObs.observe(document.documentElement, { childList: true });
      window.__ag_doc_body_observer = docObs;
    }
  }

  /* Local project context RPC bridge (via daemon CDP binding __agProjectRpc) */
  if (!IS_SWARM_PLUGIN_FRAME) {
    window.__ag_rpc_session_id = RPC_SESSION_ID;
    if (!(window.__ag_project_rpc_pending instanceof Map)) {
      window.__ag_project_rpc_pending = new Map();
    }
    let rpcSeq = window.__ag_project_rpc_seq || 0;
    window.__ag_project_rpc_resolve = (reqId, result) => {
      const pending = window.__ag_project_rpc_pending.get(reqId);
      if (!pending) return;
      window.__ag_project_rpc_pending.delete(reqId);
      clearTimeout(pending.timer);
      pending.resolve(result);
    };
    window.__agProjectCall = (action, payload = {}, timeoutMs = 125000) => {
      if (runtimeDisposed || !ENABLED || typeof window.__agProjectRpc !== 'function') {
        return Promise.resolve({ ok: false, error: 'rpc_unavailable' });
      }
      const reqId = `prpc_${Date.now()}_${++rpcSeq}`;
      window.__ag_project_rpc_seq = rpcSeq;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          window.__ag_project_rpc_pending.delete(reqId);
          resolve({ ok: false, error: 'rpc_timeout' });
        }, timeoutMs);
        window.__ag_project_rpc_pending.set(reqId, { resolve, timer });
        try {
          window.__agProjectRpc(JSON.stringify({ reqId, action, payload, token: RPC_TOKEN }));
        } catch (err) {
          clearTimeout(timer);
          window.__ag_project_rpc_pending.delete(reqId);
          resolve({ ok: false, error: String(err?.message || err) });
        }
      });
    };
  }

  /* Execute user/custom.js with unified ctx */
  const context = {
    boot: { platform: DETECTED_OS, pendingHostSeed: boot.pendingHostSeed },
    selectors: SELECTORS,
    version: PATCH_VERSION,
    config: boot.config || {},
    modules: MODULES,
    features: MODULES,
    studioPrefs: boot.studioPrefs || null,
    themeVars: THEME_VARS,
    darkThemeVars: DARK_THEME_VARS,
    dict: DICT,
    get metrics() {
      return window.__ag_last_metrics || null;
    },
    get studioCssReady() {
      return isStudioCssReady();
    },
    isStudioCssReady,
    syncPreset: syncThemeMode,
    onCleanup(fn) {
      if (typeof fn === 'function') {
        window.__ag_cleanup_fns.push(fn);
      }
    }
  };

  startDesktop();
  if (!IS_SWARM_PLUGIN_FRAME) {
    return window.__ag_resolved_theme_mode || null;
  }
})(__AG_BOOT_PAYLOAD__);
