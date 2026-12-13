/**
 * Enhanced Right Overview Panel (compact shortcuts, live context & cache, dual-window quotas, subagents & skills).
 */
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import { createDomKit } from '../../../studio/shared/dom-kit.mjs';
import { setChildren, strokeSvg, renderIcon } from '../core/dom-svg.mjs';

export function createOverviewPanelModule(rt, metricsQuota) {
  const { FEAT, L, FILE_MANAGER_EN, state: rtState, frame, later, cancelLater, setLeafText, hooks } = rt;
  const {
    SVG_COMPACT_ICON,
    SVG_COMPACT_DONE,
    detectCompactStatus,
    triggerConversationCompact,
    fmtCompactTokens,
    getActiveCascadeId,
    isPaneCurrentlyRunning,
    extractCompactLabels,
    discoverQuotaService,
    isOverviewPanelVisible,
    scheduleAutoQuotaRefresh,
    fetchQuotaSummary,
    formatResetLabel,
    localizeGroupShortName,
    detectDefaultGroupIndex,
    getQuotaDisplayMode,
    formatQuotaUsedPctStr,
  } = metricsQuota;

  const resolveProjectsStoreAndBindings = (...args) => hooks.resolveProjectsStoreAndBindings?.(...args) || {};
  const collectNativeProjects = (...args) => hooks.collectNativeProjects?.(...args) || [];
  const decodeFileUriToPath = (...args) => hooks.decodeFileUriToPath?.(...args) || '';
  const formatShortHomePath = (...args) => hooks.formatShortHomePath?.(...args) || '';
  const showProjectsFloatingNotice = (...args) => hooks.showProjectsFloatingNotice?.(...args);
  const openProjectInstructionsModal = (...args) => hooks.openProjectInstructionsModal?.(...args);
  const openProjectsView = (...args) => hooks.openProjectsView?.(...args);

  /* ==========================================================================
   * 11. Enhanced Right Overview Panel (`claudeUxOverviewPanel`)
   *     - Re-styles native quick shortcuts into a 4-tile toolbar via CSS `order: 0`
   *     - Keeps native Artifact section right below shortcuts (`order: 1`)
   *     - Appends `#ag-claude-ov-sections` as last DOM child (`order: 2`, React-safe)
   *     - Combines Environment, T3 Context/Cache breakdown + Compact, Google Blue
   *       dual-window Used-% Quotas + time cursor, Side chats, and Connectors list
   * ========================================================================== */
  const OV_COLLAPSE_STORAGE_KEY = 'ag_claude_ov_collapse_v2';
  const OV_DEFAULT_OPEN = {
    environment: true,
    context: true,
    quota: true,
    otherPools: true,
    connectors: false,
    invMemory: false,
    invSkills: false,
    invAgents: false,
    connectorsExtra: false
  };
  let ovCollapseState = (() => {
    try {
      const raw = typeof localStorage === 'object' && localStorage ? localStorage.getItem(OV_COLLAPSE_STORAGE_KEY) : null;
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object') return Object.assign({}, OV_DEFAULT_OPEN, parsed);
    } catch {}
    return Object.assign({}, OV_DEFAULT_OPEN);
  })();
  function persistOvCollapseState() {
    try {
      if (typeof localStorage === 'object' && localStorage) {
        localStorage.setItem(OV_COLLAPSE_STORAGE_KEY, JSON.stringify(ovCollapseState));
      }
    } catch {}
  }

  const ovSnapshotCache = new Map(); // dirKey -> { ts, data }
  const ovSnapshotInFlight = new Map(); // dirKey -> Promise
  let ovLastQuotaAutoTryTs = 0;
  let ovQuotaSpinTimer = 0;
  let ovRefreshSpinUntil = 0;
  let ovMinuteTickerId = null;
  let ovWorkspaceMemo = { ts: 0, key: '', value: null };
  let ovCompactMemo = { ts: 0, key: '', status: 'idle' };
  let lastCardSigs = null;
  let lastOverviewSectionsEl = null;

  function invalidateOverviewSnapshotCache() {
    ovSnapshotCache.clear();
    ovWorkspaceMemo = { ts: 0, key: '', value: null };
    lastCardSigs = null;
    lastOverviewSectionsEl = null;
    if (!rtState.disposed && FEAT.overviewPanel) {
      const sec = document.getElementById('ag-claude-ov-sections');
      if (sec) sec.removeAttribute('data-render-sig');
      renderOverviewPanel(true);
    }
  }

  function fmtOvTokens(n) {
    const v = Number(n) || 0;
    if (!Number.isFinite(v) || v <= 0) return '0';
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
    if (v >= 1000) return fmtCompactTokens(v);
    return String(Math.round(v));
  }

  function ovQuotaUsedColor(usedPct, groupOrName = '') {
    if (usedPct >= 90) return '#DC2626';
    if (usedPct >= 75) return '#D97706';
    const g = groupOrName && typeof groupOrName === 'object' ? groupOrName : null;
    const dn = String(g ? g.displayName : groupOrName || '').trim();
    if (g?.source === 'codex' || /^gpt\b|\bcodex\b/i.test(dn)) {
      return '#10A37F';
    }
    if (/claude|opus|sonnet/i.test(dn)) {
      return 'var(--ag-ov-claude, #D97757)';
    }
    return 'var(--ag-ov-blue, #2F75C3)';
  }

  function isCoreQuotaPool(groupOrName) {
    const g = groupOrName && typeof groupOrName === 'object' ? groupOrName : null;
    if (g?.source === 'codex') return true;
    const dn = String(g ? g.displayName : groupOrName || '').trim();
    return (
      /^gemini(?:\s+models?)?$/i.test(dn) ||
      /claude|opus|sonnet/i.test(dn) ||
      /^gpt(?:\s*\(|$)|\bcodex\b/i.test(dn)
    );
  }

  function localizeQuotaWindowTag(rawWin, fallbackName = '') {
    const win = String(rawWin || '').trim().toLowerCase();
    if (win === '5h') return L('5 小时', '5h');
    if (win === 'weekly') return L('每周', 'Weekly');
    if (win === 'daily') return L('每日', 'Daily');
    return fallbackName || L('配额', 'Quota');
  }

  function readOverviewModelLabel() {
    const inputBox = document.getElementById('antigravity.agentSidePanelInputBox');
    const trigger = inputBox && inputBox.querySelector('button[data-testid="model-selector-trigger"]');
    return ((trigger ? trigger.textContent : '') || '').trim();
  }

  function computeWindowElapsedPct(bucket, usedPct) {
    const win = String(bucket?.window || '').trim().toLowerCase();
    if (win === '5h' && usedPct === 0 && !bucket?.description) return null;
    const secStr = bucket?.resetTime && bucket.resetTime.seconds !== undefined ? String(bucket.resetTime.seconds) : '';
    const resetSec = secStr ? Number(secStr) : 0;
    if (!resetSec || Number.isNaN(resetSec)) return null;
    const totalSec = win === '5h' ? 5 * 3600 : win === 'daily' ? 86400 : win === 'weekly' ? 7 * 86400 : 0;
    if (!totalSec) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    const remSec = Math.max(0, Math.min(totalSec, resetSec - nowSec));
    const elapsedFrac = Math.max(0, Math.min(1, 1 - remSec / totalSec));
    return Math.round(elapsedFrac * 100);
  }

  function resolveActiveOverviewWorkspace(force = false) {
    const curCid = getActiveCascadeId();
    const locSearch = String(window.location.search || '');
    const memoKey = `${curCid}|${locSearch}`;
    const now = Date.now();
    if (!force && ovWorkspaceMemo.value && ovWorkspaceMemo.key === memoKey && now - ovWorkspaceMemo.ts < 400) {
      return ovWorkspaceMemo.value;
    }

    let urlPid = '';
    try {
      urlPid = new URLSearchParams(locSearch).get('project') || '';
    } catch {}
    const { store } = resolveProjectsStoreAndBindings();
    const state = store && typeof store.getState === 'function' ? store.getState() : null;
    const summaries = (state && state.trajectorySummaries && state.trajectorySummaries.summaries) || {};
    const sum = curCid ? summaries[curCid] : null;
    const projects = typeof collectNativeProjects === 'function' ? collectNativeProjects() : [];
    const norm = (p) => String(p || '').replace(/\/+$/, '').toLowerCase();

    const pid = (sum && (sum.projectId || (sum.trajectoryMetadata && sum.trajectoryMetadata.projectId))) || urlPid || '';
    let wsDir = '';
    if (sum) {
      const wsList = (sum.workspaces || []).concat((sum.trajectoryMetadata && sum.trajectoryMetadata.workspaces) || []);
      for (const ws of wsList) {
        const rawUri = ws && (ws.workspaceFolderAbsoluteUri || ws.uri || ws);
        if (typeof rawUri === 'string' && rawUri.trim()) {
          const decoded = decodeFileUriToPath(rawUri).replace(/\/+$/, '');
          if (decoded) {
            wsDir = decoded;
            break;
          }
        }
      }
    }

    let matchedProj = pid ? projects.find((p) => p.id === pid) : null;
    if (!matchedProj && wsDir) {
      matchedProj = projects.find((p) => norm(p.dirPath) === norm(wsDir)) || null;
    }
    const dirPath = (matchedProj && matchedProj.dirPath) || wsDir || '';
    const project = matchedProj || (dirPath ? { id: '', name: dirPath.split(/[\\/]/).filter(Boolean).pop() || dirPath, dirPath } : null);
    const result = { cid: curCid, dirPath, project, state, summaries };
    ovWorkspaceMemo = { ts: now, key: memoKey, value: result };
    return result;
  }

  function getOverviewCompactStatus(curCid, force = false) {
    const key = `${curCid}|${rtState.manualCompactPending.cascadeId}:${rtState.manualCompactPending.startedAt}`;
    const now = Date.now();
    if (!force && ovCompactMemo.key === key && now - ovCompactMemo.ts < 350) {
      return ovCompactMemo.status;
    }
    const status = detectCompactStatus(curCid);
    ovCompactMemo = { ts: now, key, status };
    return status;
  }

  function getSnapshotCacheKey(dirPath, cid = '') {
    return `${String(dirPath || '').trim() || '__global__'}::${String(cid || '').trim()}`;
  }

  function resolveEffectiveOverviewDir(ws) {
    const snap = ovSnapshotCache.get(getSnapshotCacheKey(ws?.dirPath, ws?.cid))?.data || null;
    return (snap && snap.workspace && snap.workspace.worktreePath) || (ws && ws.dirPath) || '';
  }

  function ensureOverviewSnapshot(dirPath, cid = '', force = false) {
    if (!desktopRpc.isAvailable()) return null;
    const key = getSnapshotCacheKey(dirPath, cid);
    const now = Date.now();
    const cached = ovSnapshotCache.get(key);
    if (!force && cached && now - cached.ts < 15000) return cached.data;
    if (!ovSnapshotInFlight.has(key)) {
      const p = desktopRpc.studio.overview
        .get({ dirPath: dirPath || '', cid: cid || '', force: Boolean(force) })
        .then((res) => {
          if (rtState.disposed || !res || !res.ok) return;
          ovSnapshotCache.set(key, { ts: Date.now(), data: res });
          if (FEAT.overviewPanel) renderOverviewPanel(false);
        })
        .finally(() => {
          ovSnapshotInFlight.delete(key);
        });
      ovSnapshotInFlight.set(key, p);
    }
    return cached ? cached.data : null;
  }

  function buildOvChevronSvg(isOpen, doc) {
    return strokeSvg(
      12,
      ['M6 4l4 4-4 4'],
      { class: 'ag-ov-chev', 'data-open': isOpen ? 'true' : 'false', 'stroke-width': '1.8' },
      '0 0 16 16',
      doc
    );
  }

  function onOverviewSectionsClick(e) {
    if (rtState.disposed || !FEAT.overviewPanel) return;
    const collapseBtn = e.target.closest('[data-ag-ov-collapse]');
    if (collapseBtn) {
      e.preventDefault();
      e.stopPropagation();
      const key = collapseBtn.getAttribute('data-ag-ov-collapse');
      if (key) {
        ovCollapseState[key] = !ovCollapseState[key];
        persistOvCollapseState();
        renderOverviewPanel(true);
      }
      return;
    }

    const actionEl = e.target.closest('[data-ag-ov-action]');
    if (!actionEl) return;
    e.preventDefault();
    e.stopPropagation();
    const action = actionEl.getAttribute('data-ag-ov-action');
    const ws = resolveActiveOverviewWorkspace(true);

    if (action === 'open-project') {
      if (ws.project && ws.project.id && FEAT.projects) {
        openProjectsView(ws.project.id);
      }
    } else if (action === 'finder') {
      const effectiveDir = resolveEffectiveOverviewDir(ws);
      if (effectiveDir && desktopRpc.isAvailable()) {
        desktopRpc.host.file.reveal(
          { targetPath: effectiveDir, dirPath: ws.dirPath || effectiveDir, openFolder: true },
          { timeoutMs: 5000 }
        );
      }
    } else if (action === 'copy-path') {
      const effectiveDir = resolveEffectiveOverviewDir(ws);
      if (effectiveDir && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(effectiveDir).then(
          () => showProjectsFloatingNotice(L('已复制工作区路径', 'Workspace path copied')),
          () => {}
        );
      }
    } else if (action === 'edit-rules') {
      if (ws.project && ws.project.dirPath) {
        openProjectInstructionsModal(ws.project);
      } else {
        const globalPath = actionEl.getAttribute('data-path') || '';
        if (globalPath && desktopRpc.isAvailable()) {
          desktopRpc.host.file.reveal({ targetPath: globalPath, dirPath: '' }, { timeoutMs: 5000 });
        }
      }
    } else if (action === 'compact') {
      if (!actionEl.disabled) {
        ovCompactMemo = { ts: 0, key: '', status: 'idle' };
        triggerConversationCompact();
      }
    } else if (action === 'refresh-quota') {
      ovRefreshSpinUntil = Date.now() + 600;
      const icon = actionEl.querySelector('svg');
      if (icon) {
        if (icon.classList.contains('ag-ov-spinning')) {
          icon.classList.remove('ag-ov-spinning');
          const restartSpin = () => {
            if (!rtState.disposed && icon.isConnected && ovRefreshSpinUntil > Date.now()) {
              icon.classList.add('ag-ov-spinning');
            }
          };
          if (typeof frame === 'function') frame(restartSpin);
          else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restartSpin);
          else icon.classList.add('ag-ov-spinning');
        } else {
          icon.classList.add('ag-ov-spinning');
        }
      }
      cancelLater(ovQuotaSpinTimer);
      ovQuotaSpinTimer = later(() => {
        ovQuotaSpinTimer = 0;
        ovRefreshSpinUntil = 0;
        const curIcon = document.querySelector('#ag-claude-ov-sections [data-ag-ov-action="refresh-quota"] svg');
        if (curIcon) curIcon.classList.remove('ag-ov-spinning');
      }, 620);
      discoverQuotaService(true);
      fetchQuotaSummary(true);
    } else if (action === 'reveal-path') {
      const targetPath = actionEl.getAttribute('data-path') || '';
      if (targetPath && desktopRpc.isAvailable()) {
        const effectiveDir = resolveEffectiveOverviewDir(ws);
        desktopRpc.host.file.reveal(
          { targetPath, dirPath: ws.dirPath || effectiveDir || '' },
          { timeoutMs: 5000 }
        );
      }
    } else if (action === 'open-plugins') {
      const pluginsBtn = document.querySelector('button[data-testid="overview-panel-row-plugins"]');
      if (pluginsBtn) pluginsBtn.click();
    } else if (action === 'open-skills-dir') {
      if (desktopRpc.isAvailable()) {
        desktopRpc.host.skills.open();
      }
    } else if (action === 'open-agents-dir') {
      if (desktopRpc.isAvailable()) {
        desktopRpc.host.agents.open();
      }
    } else if (action === 'toggle-connectors-more') {
      ovCollapseState.connectorsExtra = !ovCollapseState.connectorsExtra;
      persistOvCollapseState();
      renderOverviewPanel(true);
    }
  }

  let lastOvPaneCid = '';

  function renderOverviewPanel(force = false) {
    if (rtState.disposed || !FEAT.overviewPanel) return;
    const sectionsEl = document.getElementById('ag-claude-ov-sections');
    if (!sectionsEl) return;

    const ws = resolveActiveOverviewWorkspace(force);
    const curCid = ws.cid;
    const snap = ensureOverviewSnapshot(ws.dirPath, curCid, false);
    const rawM = window.__ag_last_metrics;
    const hasCtx = Boolean(rawM && rawM.hasData && (!curCid || rawM.cascadeId === curCid) && rawM.stats);
    const stats = hasCtx ? rawM.stats : null;
    const compactStatus = getOverviewCompactStatus(curCid, force);
    const paneRunning = isPaneCurrentlyRunning();
    if (curCid !== lastOvPaneCid) {
      lastOvPaneCid = curCid;
      rtState.wasOvPaneGenerating = paneRunning;
    } else if (rtState.wasOvPaneGenerating && !paneRunning) {
      scheduleAutoQuotaRefresh(500, 3000);
      rtState.wasOvPaneGenerating = paneRunning;
    } else {
      rtState.wasOvPaneGenerating = paneRunning;
    }
    const { preUsed, limitLabel, summaryLabel, summaryPct } = extractCompactLabels(rtState.latestCtxState, curCid);

    const groups = rtState.cachedQuotaGroups || [];
    const curModelLabel = readOverviewModelLabel();
    const ovPrimaryIdx = groups.length > 0 ? detectDefaultGroupIndex(groups) : 0;
    const minuteBucket = Math.floor(Date.now() / 60000);

    const langKey = FEAT.i18n ? 'zh' : 'en';
    const git = snap && snap.workspace && snap.workspace.git ? snap.workspace.git : null;
    const isWt = Boolean(snap && snap.workspace && snap.workspace.isWorktree);
    const effectiveDir = (snap && snap.workspace && snap.workspace.worktreePath) || ws.dirPath || '';
    const gitAdded = Number(git?.added) || 0;
    const gitDeleted = Number(git?.deleted) || 0;
    const gitChangedFiles = Number(git?.changedFiles) || 0;
    const gitBranch = typeof git?.branch === 'string' ? git.branch : '';
    const dirName = (ws.project && ws.project.name) || (snap && snap.workspace && snap.workspace.name) || '';
    const rulesList = (snap && Array.isArray(snap.rules) && snap.rules) || [];
    const hasGlobalRule = rulesList.some((r) => r.scope === 'global');
    const hasProjRule = rulesList.some((r) => r.scope === 'project');
    const hasPluginRule = rulesList.some((r) => r.scope === 'plugin');
    const globalRulePath = (rulesList.find((r) => r.scope === 'global') || {}).path || '';
    const canEditRules = Boolean((ws.project && ws.project.dirPath) || globalRulePath);

    const envSig = [
      langKey, ovCollapseState.environment ? 1 : 0, FEAT.projects ? 1 : 0, FILE_MANAGER_EN || '',
      ws.dirPath || '', ws.project?.id || '', ws.project?.dirPath || '', dirName, effectiveDir,
      isWt ? 1 : 0, gitBranch, gitAdded, gitDeleted, gitChangedFiles,
      rulesList.length, hasGlobalRule ? 1 : 0, hasProjRule ? 1 : 0, hasPluginRule ? 1 : 0, globalRulePath, canEditRules ? 1 : 0,
    ].join('|');

    /* ---- Context derived live metrics ---- */
    const finiteNonNeg = (v) => {
      if (v === null || v === undefined || v === '') return NaN;
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : NaN;
    };
    const safeCtx = stats ? finiteNonNeg(stats.ctx) : NaN;
    const safeLimit = stats ? finiteNonNeg(stats.limit) : NaN;
    const safeCached = stats ? finiteNonNeg(stats.cached) : NaN;
    const safeUncached = stats ? finiteNonNeg(stats.uncached) : NaN;
    const safeRemain = stats ? finiteNonNeg(stats.remain) : NaN;
    const rawPct = stats ? finiteNonNeg(stats.pct) : NaN;
    const derivedPct =
      Number.isFinite(rawPct)
        ? Math.min(100, rawPct)
        : Number.isFinite(safeCtx) && Number.isFinite(safeLimit) && safeLimit > 0
          ? Math.min(100, Math.round((safeCtx / safeLimit) * 100))
          : NaN;
    const pctNum = Number.isFinite(derivedPct) ? derivedPct : 0;
    const safeLimitStr =
      typeof stats?.limitStr === 'string' && stats.limitStr.trim()
        ? stats.limitStr.trim()
        : Number.isFinite(safeLimit) && safeLimit > 0
          ? fmtOvTokens(safeLimit)
          : '—';
    const rawLastCache = stats ? finiteNonNeg(stats.lastCacheRate) : NaN;
    const rawSessionCache = stats ? finiteNonNeg(stats.sessionCacheRate) : NaN;
    const lastCacheText = Number.isFinite(rawLastCache) ? `${rawLastCache}%` : '—';
    const sessionCacheText = Number.isFinite(rawSessionCache) ? `${rawSessionCache}%` : '—';
    const safeTurns = stats && Number.isFinite(finiteNonNeg(stats.turns)) ? Math.round(finiteNonNeg(stats.turns)) : 0;
    const safeCalls = stats && Number.isFinite(finiteNonNeg(stats.calls)) ? Math.round(finiteNonNeg(stats.calls)) : 0;
    const safeSummaryPct = Number.isFinite(Number(summaryPct)) ? Math.max(0, Math.min(100, Number(summaryPct))) : 0;

    let topPctText = hasCtx ? `${pctNum}% ${L('已用', 'used')}` : L('暂无消耗', 'No data');
    let topRatioText = hasCtx ? `${fmtOvTokens(Number.isFinite(safeCtx) ? safeCtx : 0)} / ${safeLimitStr}` : '';
    let topPctLevel = '';
    if (stats && Number.isFinite(derivedPct)) {
      if (pctNum >= 90) topPctLevel = 'crit';
      else if (pctNum >= 75) topPctLevel = 'warn';
    }

    const limitTok = Number.isFinite(safeLimit) && safeLimit > 0 ? safeLimit : 1;
    const cachedNum = Number.isFinite(safeCached) ? safeCached : 0;
    const uncachedNum = Number.isFinite(safeUncached) ? safeUncached : 0;
    const ctxNum = Number.isFinite(safeCtx) ? safeCtx : 0;
    const remainNum = Number.isFinite(safeRemain)
      ? safeRemain
      : Number.isFinite(safeLimit) && safeLimit > 0
        ? Math.max(0, safeLimit - ctxNum)
        : 0;
    const shareDenom = stats ? Math.max(limitTok, ctxNum, cachedNum + uncachedNum, 1) : 1;
    let cachedBarW = stats ? Math.min(100, (cachedNum / shareDenom) * 100) : 0;
    let uncachedBarW = stats ? Math.min(100 - cachedBarW, (uncachedNum / shareDenom) * 100) : 0;

    if (compactStatus === 'compacting') {
      topPctText = preUsed ? L(`正在压缩 ${preUsed}…`, `Compacting ${preUsed}…`) : L('正在压缩…', 'Compacting…');
      topRatioText = '';
      topPctLevel = '';
      cachedBarW = 14;
      uncachedBarW = 0;
    } else if (compactStatus === 'compacted') {
      topPctText = summaryLabel && limitLabel ? `${safeSummaryPct}% ${L('已用', 'used')}` : L('已完成压缩', 'Compacted');
      topRatioText = summaryLabel && limitLabel ? `${summaryLabel} / ${limitLabel}` : L('下轮刷新', 'Next turn');
      topPctLevel = '';
      cachedBarW = safeSummaryPct > 0 ? Math.max(2, safeSummaryPct) : 2;
      uncachedBarW = 0;
    }
    const readyUrgent =
      compactStatus !== 'compacting' && compactStatus !== 'compacted' && hasCtx && !paneRunning
        ? pctNum >= 85
          ? 'crit'
          : pctNum >= 70
            ? 'warn'
            : ''
        : '';
    const cachedPctStr = stats ? ((cachedNum / shareDenom) * 100).toFixed(1) : '0.0';
    const uncachedPctStr = stats ? ((uncachedNum / shareDenom) * 100).toFixed(1) : '0.0';
    const freePctVal = stats ? Math.max(0, 100 - Number(cachedPctStr) - Number(uncachedPctStr)) : 100;
    const freePctStr = freePctVal.toFixed(1);
    const cachedBarWStr = `${cachedBarW.toFixed(2)}%`;
    const uncachedBarWStr = `${uncachedBarW.toFixed(2)}%`;
    const cachedValText = fmtOvTokens(cachedNum);
    const uncachedValText = fmtOvTokens(uncachedNum);
    const freeValText = fmtOvTokens(remainNum);
    const sessionCacheLine = `${L('· 累计', '· avg')} ${sessionCacheText}`;
    const outputSplitText = stats ? `${L('思考', 'Think')} ${fmtOvTokens(stats.totalThink)} · ${L('正文', 'Resp')} ${fmtOvTokens(stats.totalResp)}` : '';
    const turnsCallsText = stats ? `${safeTurns} ${L('轮', 'turns')} · ${safeCalls} ${L('次调用', 'calls')}` : '';

    const ctxStructSig = `${langKey}|${ovCollapseState.context ? 1 : 0}|${hasCtx ? 1 : 0}|${compactStatus}|${paneRunning ? 1 : 0}|${topRatioText ? 1 : 0}`;
    const ctxLiveSig = `${topPctText}|${topPctLevel}|${topRatioText}|${cachedBarWStr}|${uncachedBarWStr}|${cachedValText}|${cachedPctStr}|${uncachedValText}|${uncachedPctStr}|${freeValText}|${freePctStr}|${lastCacheText}|${sessionCacheText}|${outputSplitText}|${turnsCallsText}|${readyUrgent}`;

    const quotaDisplayMode = typeof getQuotaDisplayMode === 'function' ? getQuotaDisplayMode() : 'used';
    const isRemainingMode = quotaDisplayMode === 'remaining';
    const isQuotaSpinning = Date.now() < ovRefreshSpinUntil;
    const quotaSig = `${langKey}|${ovCollapseState.quota ? 1 : 0}|${ovCollapseState.otherPools ? 1 : 0}|${rtState.quotaFetchInFlight ? 1 : 0}|${isQuotaSpinning ? 1 : 0}|${quotaDisplayMode}|${rtState.cachedUserTierName}|${ovPrimaryIdx}|${curModelLabel}|m${minuteBucket}|${groups
      .map((g) => `${g.source || ''}:${g.displayName}:${(g.buckets || []).map((b) => `${b.window}=${b.remaining?.value ?? b.remainingFraction}:${b.resetTime?.seconds ?? ''}`).join(',')}`)
      .join(';')}`;

    const rawSkills = (snap && snap.skills) || {};
    const skillsItems = Array.isArray(rawSkills.items) ? rawSkills.items : [];
    const skillsData = {
      total: Number.isFinite(Number(rawSkills.total)) ? Number(rawSkills.total) : skillsItems.length,
      userCount: Number.isFinite(Number(rawSkills.userCount)) ? Number(rawSkills.userCount) : 0,
      items: skillsItems,
    };
    const rawAgents = (snap && snap.agents) || {};
    const agentsItems = Array.isArray(rawAgents.items) ? rawAgents.items : [];
    const agentsData = {
      total: Number.isFinite(Number(rawAgents.total)) ? Number(rawAgents.total) : agentsItems.length,
      items: agentsItems,
    };
    const connList = (snap && Array.isArray(snap.connectors) && snap.connectors) || [];
    const shownConns = ovCollapseState.connectorsExtra ? connList : connList.slice(0, 5);
    const hiddenConnCount = Math.max(0, connList.length - 5);
    const connSig = [
      langKey,
      ovCollapseState.connectors ? 1 : 0, ovCollapseState.invMemory ? 1 : 0, ovCollapseState.invSkills ? 1 : 0, ovCollapseState.invAgents ? 1 : 0, ovCollapseState.connectorsExtra ? 1 : 0,
      rulesList.map((r) => `${r.scope}:${r.label || ''}:${r.path || ''}`).join(','),
      skillsData.total, skillsData.items.slice(0, 12).map((s) => `${s.name || ''}:${s.path || ''}`).join(','),
      agentsData.total, agentsData.items.map((a) => `${a.name || ''}:${a.path || ''}`).join(','),
      connList.length, shownConns.map((c) => c.name || c.id || '').join(','),
    ].join('|');

    const renderSig = `${curCid}||${envSig}||${ctxStructSig}||${ctxLiveSig}||${quotaSig}||${connSig}`;
    if (!force && sectionsEl === lastOverviewSectionsEl && lastCardSigs && sectionsEl.getAttribute('data-render-sig') === renderSig) return;
    sectionsEl.setAttribute('data-render-sig', renderSig);

    const doc = sectionsEl.ownerDocument || document;
    const { h: kh } = createDomKit(doc);

    /* ---- 1. Environment Card ---- */
    const buildEnvCard = () => {
      const gitPillEl = git && gitBranch
        ? kh('span', { className: 'ag-ov-git-pill' },
            isWt && kh('span', { className: 'ag-ov-wt-tag' }, 'wt'),
            gitBranch,
            gitAdded > 0 || gitDeleted > 0
              ? [' · ', kh('span', { className: 'ag-ov-git-add' }, `+${gitAdded}`), ' ', kh('span', { className: 'ag-ov-git-del' }, `-${gitDeleted}`)]
              : gitChangedFiles > 0 ? [' · ', kh('span', { className: 'ag-ov-muted' }, `${gitChangedFiles} ${L('变更', 'chg')}`)] : null)
        : null;
      const shortDir = effectiveDir ? formatShortHomePath(effectiveDir) : '';
      const folderRowEl = effectiveDir
        ? kh('button', { type: 'button', className: 'ag-ov-row-btn ag-ov-folder-btn', 'data-ag-ov-action': 'copy-path', title: effectiveDir },
            kh('span', { className: 'ag-ov-row-left' },
              strokeSvg(13, ['M2 4.2a1 1 0 0 1 1-1h3.5l1.3 1.4H13a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.2z'], { 'stroke-width': '1.4', 'stroke-linecap': null, 'stroke-linejoin': null }, '0 0 16 16', doc),
              kh('span', { className: 'ag-ov-row-title' }, dirName)),
            kh('span', { className: 'ag-ov-mono-muted' }, shortDir))
        : kh('div', { className: 'ag-ov-empty-inline ag-ov-env-pad' }, L('未绑定项目目录', 'No workspace folder bound'));
      const scopeParts = [hasGlobalRule && L('全局', 'Global'), hasProjRule && L('项目', 'Project'), hasPluginRule && L('插件', 'Plugin')].filter(Boolean);
      const ruleSummary = scopeParts.length ? `${scopeParts.join(' + ')} · ${L(`${rulesList.length} 份`, String(rulesList.length))}` : L('未配置', 'None');
      return kh('section', { className: 'ag-ov-card', 'data-ov-card': 'environment' },
        kh('div', { className: 'ag-ov-card-hdr' },
          kh('button', { type: 'button', className: 'ag-ov-hdr-toggle', 'data-ag-ov-collapse': 'environment' }, buildOvChevronSvg(ovCollapseState.environment, doc), kh('span', null, L('工作环境', 'Environment'))),
          kh('div', { className: 'ag-ov-hdr-actions' },
            ws.project && ws.project.id && FEAT.projects && kh('button', { type: 'button', className: 'ag-ov-hdr-action', 'data-ag-ov-action': 'open-project' }, L('项目页 ↗', 'Project ↗')),
            ws.dirPath && kh('button', { type: 'button', className: 'ag-ov-hdr-action', 'data-ag-ov-action': 'finder' }, `${FILE_MANAGER_EN || 'Finder'} ↗`))),
        ovCollapseState.environment && kh('div', { className: 'ag-ov-card-body ag-ov-env-body' },
          kh('div', { className: 'ag-ov-kv-row ag-ov-env-pad' },
            kh('span', { className: 'ag-ov-row-left' },
              strokeSvg(13, [['rect', { x: 1.8, y: 2.5, width: 12.4, height: 8.5, rx: 1.4 }], 'M5.5 13.5h5M8 11v2.5'], { 'stroke-width': '1.4', 'stroke-linejoin': null }, '0 0 16 16', doc),
              kh('span', null, L('本机工作区', 'This computer'))),
            gitPillEl),
          folderRowEl,
          kh('div', { className: 'ag-ov-rule-pill' },
            kh('span', { className: 'ag-ov-row-left' },
              strokeSvg(13, ['M4 2h5.2l3.3 3.3V14H4V2z', 'M9 2v3.5h3.5M6 8.5h4M6 11h3'], { 'stroke-width': '1.4', 'stroke-linejoin': null }, '0 0 16 16', doc),
              kh('span', { className: 'ag-ov-mono' }, 'AGENTS.md'),
              kh('span', { className: 'ag-ov-muted ag-ov-trunc' }, ruleSummary)),
            canEditRules && kh('button', { type: 'button', className: 'ag-ov-mini-btn', 'data-ag-ov-action': 'edit-rules', 'data-path': globalRulePath }, ws.project && ws.project.dirPath ? L('编辑', 'Edit') : L('查看', 'Open')))));
    };

    /* ---- 2. Context Card (T3 Style, zero-churn in-place live patching) ---- */
    const buildCtxCard = () => {
      const makeCompactBtn = (state, label, icon, extra) =>
        kh('button', { type: 'button', className: 'ag-ov-compact-btn', 'data-ag-ov-action': 'compact', 'data-state': state, ...extra }, renderIcon(icon, doc), kh('span', null, label));
      const compactBtnEl =
        compactStatus === 'compacting' ? makeCompactBtn('compacting', L('压缩中…', 'Compacting…'), SVG_COMPACT_ICON, { disabled: true })
          : compactStatus === 'compacted' ? makeCompactBtn('compacted', L('已压缩', 'Compacted'), SVG_COMPACT_DONE, { disabled: true })
            : !hasCtx ? makeCompactBtn('empty', L('压缩', 'Compact'), SVG_COMPACT_ICON, { disabled: true })
              : paneRunning ? makeCompactBtn('busy', L('压缩', 'Compact'), SVG_COMPACT_ICON, { disabled: true, title: L('请等待当前回复结束后压缩', 'Wait for response to finish') })
                : makeCompactBtn('ready', L('压缩', 'Compact'), SVG_COMPACT_ICON, { ...(readyUrgent ? { 'data-urgent': readyUrgent } : {}), title: L('立即执行 /compact 压缩上下文', 'Run /compact') });
      const bdRow = (dotCls, lbl, valKey, val, pctKey, pct, muted) =>
        kh('div', { className: 'ag-ov-bd-row' },
          kh('span', { className: 'ag-ov-bd-lbl' }, kh('i', { className: `ag-ov-dot ${dotCls}` }), kh('span', muted ? { className: 'ag-ov-muted' } : null, lbl)),
          kh('span', { className: muted ? 'ag-ov-bd-vals ag-ov-muted' : 'ag-ov-bd-vals' }, kh('span', { 'data-ov-field': valKey }, val), kh('span', { className: muted ? 'ag-ov-pct-w' : 'ag-ov-muted ag-ov-pct-w', 'data-ov-field': pctKey }, `${pct}%`)));
      return kh('section', { className: 'ag-ov-card', 'data-ov-card': 'context' },
        kh('div', { className: 'ag-ov-card-hdr' },
          kh('button', { type: 'button', className: 'ag-ov-hdr-toggle', 'data-ag-ov-collapse': 'context' }, buildOvChevronSvg(ovCollapseState.context, doc), kh('span', null, L('上下文', 'Context'))),
          kh('div', { className: 'ag-ov-ctx-hdr-meta' },
            kh('span', { className: 'ag-ov-ctx-pct', 'data-ov-field': 'pct', 'data-level': topPctLevel }, topPctText),
            topRatioText && kh('span', { className: 'ag-ov-muted', 'data-ov-field': 'ratio' }, topRatioText))),
        ovCollapseState.context && kh('div', { className: 'ag-ov-card-body' },
          kh('div', { className: 'ag-ov-stacked-bar' },
            kh('div', { className: 'ag-ov-bar-cached', 'data-ov-field': 'bar-cached', style: { width: cachedBarWStr } }),
            kh('div', { className: 'ag-ov-bar-uncached', 'data-ov-field': 'bar-uncached', style: { width: uncachedBarWStr } })),
          stats
            ? [
                kh('div', { className: 'ag-ov-breakdown' },
                  bdRow('ag-ov-dot-blue', L('缓存上下文', 'Cached context'), 'cached-val', cachedValText, 'cached-pct', cachedPctStr, false),
                  bdRow('ag-ov-dot-amber', L('新增上下文', 'Uncached context'), 'uncached-val', uncachedValText, 'uncached-pct', uncachedPctStr, false),
                  bdRow('ag-ov-dot-free', L('剩余空间', 'Free space'), 'free-val', freeValText, 'free-pct', freePctStr, true)),
                kh('div', { className: 'ag-ov-submetrics' },
                  kh('div', { className: 'ag-ov-kv-row' }, kh('span', { className: 'ag-ov-muted' }, L('缓存命中率', 'Prompt cache')), kh('span', null, kh('strong', { className: 'ag-ov-blue-txt', 'data-ov-field': 'last-cache' }, lastCacheText), ' ', kh('span', { className: 'ag-ov-muted', 'data-ov-field': 'session-cache' }, sessionCacheLine))),
                  kh('div', { className: 'ag-ov-kv-row' }, kh('span', { className: 'ag-ov-muted' }, L('累计输出', 'Output split')), kh('span', { 'data-ov-field': 'output-split' }, outputSplitText))),
              ]
            : kh('div', { className: 'ag-ov-empty-inline' }, L('发送消息后将显示实时上下文与缓存拆解', 'Context and cache telemetry appear after the first turn')),
          kh('div', { className: 'ag-ov-ctx-footer' }, kh('span', { className: 'ag-ov-muted', 'data-ov-field': 'turns-calls' }, turnsCallsText), compactBtnEl)));
    };

    const patchCtxCardInPlace = (card) => {
      const putText = (field, txt) => {
        const el = card.querySelector(`[data-ov-field="${field}"]`);
        if (!el) return null;
        if (setLeafText) setLeafText(el, txt); else if (el.textContent !== txt) el.textContent = txt;
        return el;
      };
      const pctEl = putText('pct', topPctText);
      if (pctEl && pctEl.getAttribute('data-level') !== topPctLevel) pctEl.setAttribute('data-level', topPctLevel);
      if (topRatioText) putText('ratio', topRatioText);
      const setW = (f, w) => { const el = card.querySelector(`[data-ov-field="${f}"]`); if (el && el.style.width !== w) el.style.width = w; };
      setW('bar-cached', cachedBarWStr);
      setW('bar-uncached', uncachedBarWStr);
      if (stats) {
        putText('cached-val', cachedValText); putText('cached-pct', `${cachedPctStr}%`);
        putText('uncached-val', uncachedValText); putText('uncached-pct', `${uncachedPctStr}%`);
        putText('free-val', freeValText); putText('free-pct', `${freePctStr}%`);
        putText('last-cache', lastCacheText); putText('session-cache', sessionCacheLine);
        putText('output-split', outputSplitText);
      }
      putText('turns-calls', turnsCallsText);
      const compactBtn = card.querySelector('[data-ag-ov-action="compact"]');
      if (compactBtn && compactBtn.getAttribute('data-state') === 'ready') {
        if (readyUrgent) { if (compactBtn.getAttribute('data-urgent') !== readyUrgent) compactBtn.setAttribute('data-urgent', readyUrgent); }
        else if (compactBtn.hasAttribute('data-urgent')) compactBtn.removeAttribute('data-urgent');
      }
    };

    /* ---- 3. Quota Card ---- */
    const buildQuotaCard = () => {
      const tierDisplay = rtState.cachedUserTierName ? rtState.cachedUserTierName.trim() : '';
      let quotaInnerNodes = [];
      if (groups.length === 0) {
        quotaInnerNodes = [kh('div', { className: 'ag-ov-empty-inline' }, rtState.quotaFetchInFlight ? L('正在读取实时套餐限额…', 'Loading plan quotas…') : L('点击右上角刷新读取实时配额', 'Click refresh to load plan quotas'))];
      } else {
        const pIdx = ovPrimaryIdx >= 0 && ovPrimaryIdx < groups.length ? ovPrimaryIdx : 0;
        const featuredIndices = [pIdx];
        groups.forEach((g, idx) => { if (idx !== pIdx && isCoreQuotaPool(g)) featuredIndices.push(idx); });
        const featuredSet = new Set(featuredIndices);
        const sortBuckets = (list) => (list || []).slice().sort((a, b) => {
          const r = (w) => (w === '5h' ? 0 : w === 'daily' ? 1 : 2);
          return r(String(a.window || '').toLowerCase()) - r(String(b.window || '').toLowerCase());
        });
        const bucketView = (grp, b) => {
          const rem = b.remaining && b.remaining.case === 'remainingFraction' && typeof b.remaining.value === 'number'
            ? b.remaining.value : typeof b.remainingFraction === 'number' ? b.remainingFraction : 1;
          const usedRaw = Math.max(0, Math.min(100, (1 - rem) * 100));
          const remRaw = Math.max(0, Math.min(100, 100 - usedRaw));
          const usedPctStr = formatQuotaUsedPctStr(usedRaw);
          const remPctStr = formatQuotaUsedPctStr(remRaw);
          return {
            usedRaw, barRaw: isRemainingMode ? remRaw : usedRaw, displayPctStr: isRemainingMode ? remPctStr : usedPctStr,
            winTag: localizeQuotaWindowTag(b.window, b.displayName || ''), col: ovQuotaUsedColor(usedRaw, grp),
            resetTxt: formatResetLabel(b, usedRaw),
            tipBase: isRemainingMode ? L(`可用 ${remPctStr}% · 已用 ${usedPctStr}%`, `${remPctStr}% left · ${usedPctStr}% used`) : L(`已用 ${usedPctStr}% · 剩余 ${remPctStr}%`, `${usedPctStr}% used · ${remPctStr}% left`),
            pctLabel: isRemainingMode ? `${remPctStr}% ${L('可用', 'left')}` : `${usedPctStr}% ${L('已用', 'used')}`,
          };
        };
        const renderQuotaBoxes = (grp) => {
          const gShort = localizeGroupShortName(grp.displayName);
          return sortBuckets(grp.buckets).map((b) => {
            const v = bucketView(grp, b);
            const litCount = v.barRaw <= 0 ? 0 : Math.min(20, Math.max(1, Math.round(v.barRaw / 5)));
            const segs = Array.from({ length: 20 }, (_, i) => kh('span', { className: 'ag-ov-seg', style: { background: i < litCount ? v.col : 'var(--ag-ov-track)' } }));
            const elapsedPct = computeWindowElapsedPct(b, v.usedRaw);
            const cursorEl = elapsedPct !== null
              ? kh('div', { className: 'ag-ov-time-track', title: L(`窗口时间已流逝 ${elapsedPct}%`, `Window elapsed ${elapsedPct}%`) },
                  kh('div', { className: 'ag-ov-time-fill', style: { width: `${elapsedPct}%` } }),
                  kh('span', { className: 'ag-ov-time-cursor', style: { left: `${elapsedPct}%` } }))
              : null;
            return kh('div', { className: 'ag-ov-quota-box', title: v.tipBase },
              kh('div', { className: 'ag-ov-kv-row' },
                kh('span', { className: 'ag-ov-row-left' }, kh('i', { className: 'ag-ov-qdot', style: { background: v.col } }), kh('span', { className: 'ag-ov-qtitle' }, `${gShort} · ${v.winTag}`)),
                kh('span', { className: 'ag-ov-qpct' }, v.pctLabel)),
              kh('div', { className: 'ag-ov-seg-bar' }, segs),
              cursorEl,
              v.resetTxt && kh('div', { className: 'ag-ov-reset-txt' }, v.resetTxt));
          });
        };
        const primaryNodes = featuredIndices.flatMap((idx, pos) => [pos > 0 && kh('div', { className: 'ag-ov-pool-sep' }), ...renderQuotaBoxes(groups[idx])]);
        const otherRows = [];
        groups.forEach((g, idx) => {
          if (featuredSet.has(idx)) return;
          const gShort = localizeGroupShortName(g.displayName);
          for (const b of sortBuckets(g.buckets)) {
            const v = bucketView(g, b);
            otherRows.push(kh('div', { className: 'ag-ov-other-pool-row', title: v.resetTxt ? `${v.tipBase} · ${v.resetTxt}` : v.tipBase },
              kh('span', { className: 'ag-ov-muted ag-ov-trunc' }, `${gShort}${v.winTag ? ` · ${v.winTag}` : ''}`),
              kh('span', { className: 'ag-ov-mini-meter-wrap' },
                kh('span', { className: 'ag-ov-mini-track' }, kh('span', { className: 'ag-ov-mini-fill', style: { width: `${v.barRaw.toFixed(1)}%`, background: v.col } })),
                kh('span', { className: 'ag-ov-mini-pct' }, `${v.displayPctStr}%`))));
          }
        });
        const otherEl = otherRows.length > 0
          ? kh('div', { className: 'ag-ov-other-pools' },
              kh('button', { type: 'button', className: 'ag-ov-sub-toggle', 'data-ag-ov-collapse': 'otherPools' },
                kh('span', { className: 'ag-ov-row-left' }, buildOvChevronSvg(ovCollapseState.otherPools, doc), kh('span', { className: 'ag-ov-muted' }, L('其他模型池', 'Other model pools'))),
                kh('span', { className: 'ag-ov-muted' }, String(otherRows.length))),
              ovCollapseState.otherPools && kh('div', { className: 'ag-ov-other-pools-list' }, otherRows))
          : null;
        quotaInnerNodes = [...primaryNodes, otherEl];
      }
      return kh('section', { className: 'ag-ov-card', 'data-ov-card': 'quota' },
        kh('div', { className: 'ag-ov-card-hdr' },
          kh('button', { type: 'button', className: 'ag-ov-hdr-toggle', 'data-ag-ov-collapse': 'quota' }, buildOvChevronSvg(ovCollapseState.quota, doc), kh('span', null, 'Antigravity'), tierDisplay && kh('span', { className: 'ag-ov-tier-pill' }, tierDisplay)),
          kh('div', { className: 'ag-ov-hdr-actions' },
            kh('button', { type: 'button', className: 'ag-ov-icon-btn', 'data-ag-ov-action': 'refresh-quota', title: L('刷新实时配额', 'Refresh quota'), 'aria-label': L('刷新配额', 'Refresh quota') },
              strokeSvg(13, ['M13.2 8a5.2 5.2 0 1 1-1.4-3.55', 'M13.4 2.5v2.6h-2.6'], { class: isQuotaSpinning ? 'ag-ov-spinning' : '' }, '0 0 16 16', doc)))),
        ovCollapseState.quota && kh('div', { className: 'ag-ov-card-body ag-ov-quota-body' }, quotaInnerNodes));
    };

    /* ---- 4. Connectors & Inventory ---- */
    const buildConnCard = () => {
      const invToggle = (key, label, count) =>
        kh('button', { type: 'button', className: 'ag-ov-inv-toggle', 'data-ag-ov-collapse': key },
          kh('span', { className: 'ag-ov-row-left' }, buildOvChevronSvg(ovCollapseState[key], doc), kh('span', null, label)),
          kh('span', { className: 'ag-ov-muted ag-ov-tabular' }, String(count)));
      return kh('section', { className: 'ag-ov-card', 'data-ov-card': 'connectors' },
        kh('div', { className: 'ag-ov-card-hdr' },
          kh('button', { type: 'button', className: 'ag-ov-hdr-toggle', 'data-ag-ov-collapse': 'connectors' }, buildOvChevronSvg(ovCollapseState.connectors, doc), kh('span', null, L('连接器与能力', 'Connectors & Skills'))),
          kh('span', { className: 'ag-ov-muted ag-ov-tabular' }, L(`${connList.length} MCP · ${skillsData.total} 技能`, `${connList.length} MCP · ${skillsData.total} Skills`))),
        ovCollapseState.connectors && kh('div', { className: 'ag-ov-card-body ag-ov-conn-wrap' },
          kh('div', { className: 'ag-ov-inv-group' },
            invToggle('invMemory', L('记忆与规则', 'Memory / Rules'), rulesList.length),
            ovCollapseState.invMemory && kh('div', { className: 'ag-ov-inv-items' },
              rulesList.length > 0
                ? rulesList.map((r) => kh('button', { type: 'button', className: 'ag-ov-inv-link', 'data-ag-ov-action': r.scope === 'project' ? 'edit-rules' : 'reveal-path', 'data-path': r.path }, r.label))
                : kh('div', { className: 'ag-ov-empty-inline' }, L('暂无规则文件', 'No rule files'))),
            invToggle('invSkills', L('技能清单', 'Skills'), skillsData.total),
            ovCollapseState.invSkills && kh('div', { className: 'ag-ov-inv-items' },
              skillsData.items.slice(0, 12).map((s) => kh('button', { type: 'button', className: 'ag-ov-inv-link', 'data-ag-ov-action': 'reveal-path', 'data-path': s.path, title: s.source }, s.name)),
              skillsData.total > 12 && kh('button', { type: 'button', className: 'ag-ov-inv-more', 'data-ag-ov-action': 'open-skills-dir' }, L(`… 其余 ${skillsData.total - 12} 项（打开技能目录）`, `… ${skillsData.total - 12} more (open folder)`))),
            invToggle('invAgents', L('自定义子 Agent', 'Custom agents'), agentsData.total),
            ovCollapseState.invAgents && kh('div', { className: 'ag-ov-inv-items' },
              agentsData.items.length > 0
                ? agentsData.items.map((a) => kh('button', { type: 'button', className: 'ag-ov-inv-link', 'data-ag-ov-action': 'reveal-path', 'data-path': a.path }, a.name))
                : kh('button', { type: 'button', className: 'ag-ov-inv-more', 'data-ag-ov-action': 'open-agents-dir' }, L('暂无自定义 Agent · 打开目录', 'None yet · open folder')))),
          kh('div', { className: 'ag-ov-conn-sub' },
            kh('div', { className: 'ag-ov-conn-title' }, L('已连接服务', 'Connectors')),
            shownConns.length > 0
              ? shownConns.map((c) => {
                  const mono = (String(c.name || c.id || 'M').match(/[A-Za-z0-9]/) || ['M'])[0].toUpperCase();
                  return kh('button', { type: 'button', className: 'ag-ov-conn-row', 'data-ag-ov-action': 'open-plugins', title: L('打开扩展插件管理', 'Open Extensions & Plugins') },
                    kh('span', { className: 'ag-ov-row-left' }, kh('span', { className: 'ag-ov-monogram' }, mono), kh('span', { className: 'ag-ov-trunc' }, c.name)),
                    kh('i', { className: 'ag-ov-dot ag-ov-dot-green' }));
                })
              : kh('div', { className: 'ag-ov-empty-inline' }, L('暂无已配置的 MCP 连接器', 'No MCP connectors configured')),
            hiddenConnCount > 0 && kh('button', { type: 'button', className: 'ag-ov-show-more', 'data-ag-ov-action': 'toggle-connectors-more' }, ovCollapseState.connectorsExtra ? L('收起', 'Show less') : L(`展开更多 (${hiddenConnCount})`, `Show more (${hiddenConnCount})`)))));
    };

    const findCard = (name) => {
      for (let ch = sectionsEl.firstElementChild; ch; ch = ch.nextElementSibling) {
        if (ch.getAttribute && ch.getAttribute('data-ov-card') === name) return ch;
      }
      return null;
    };
    const existingEnv = findCard('environment');
    const existingCtx = findCard('context');
    const existingQuota = findCard('quota');
    const existingConn = findCard('connectors');
    const nextCardSigs = { envSig, ctxStructSig, ctxLiveSig, quotaSig, connSig };

    let dispatchedRender = false;
    if (!existingEnv || !existingCtx || !existingQuota || !existingConn) {
      setChildren(sectionsEl, buildEnvCard(), buildCtxCard(), buildQuotaCard(), buildConnCard());
      dispatchedRender = true;
    } else {
      const prev = sectionsEl === lastOverviewSectionsEl ? lastCardSigs : null;
      if (!prev || envSig !== prev.envSig) {
        existingEnv.replaceWith(buildEnvCard());
        dispatchedRender = true;
      }
      if (!prev || ctxStructSig !== prev.ctxStructSig) {
        existingCtx.replaceWith(buildCtxCard());
        dispatchedRender = true;
      } else if (ctxLiveSig !== prev.ctxLiveSig || force) {
        patchCtxCardInPlace(existingCtx);
      }
      if (!prev || quotaSig !== prev.quotaSig) {
        existingQuota.replaceWith(buildQuotaCard());
        dispatchedRender = true;
      }
      if (!prev || connSig !== prev.connSig) {
        existingConn.replaceWith(buildConnCard());
        dispatchedRender = true;
      }
    }
    lastOverviewSectionsEl = sectionsEl;
    lastCardSigs = nextCardSigs;
    if (dispatchedRender && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      try { window.dispatchEvent(new CustomEvent('agy:overview-rendered')); } catch {}
    }
  }

  function isNativeArtifactOverviewBlock(el) {
    if (!el || !el.querySelector) return false;
    if (el.querySelector('[data-testid="artifact-row"], [data-testid*="artifact"]')) return true;
    const hdrLbl = el.querySelector('span.agy-hover-label');
    const txt = hdrLbl ? String(hdrLbl.textContent || '').trim() : '';
    return /^(?:artifacts?|产物)$/i.test(txt);
  }

  const OV_LIVE_POLL_MS = 12000;

  function onQuotaVisibilityOrFocus() {
    if (rtState.disposed) return;
    if (typeof document.visibilityState === 'string' && document.visibilityState === 'hidden') return;
    if ((isOverviewPanelVisible() || rtState.quotaPopoverOpen) && Date.now() - rtState.lastForceQuotaFetchTs >= 5000) {
      scheduleAutoQuotaRefresh(150, 4000);
    }
  }
  function onQuotaDisplayModeChanged() {
    if (!rtState.disposed && FEAT.overviewPanel) renderOverviewPanel(true);
  }
  window.addEventListener('focus', onQuotaVisibilityOrFocus);
  document.addEventListener('visibilitychange', onQuotaVisibilityOrFocus);
  window.addEventListener('agy:quota-display-mode-changed', onQuotaDisplayModeChanged);

  function stopOverviewMinuteTicker() {
    if (ovMinuteTickerId) {
      clearInterval(ovMinuteTickerId);
      ovMinuteTickerId = null;
    }
  }

  function ensureOverviewMinuteTicker() {
    if (ovMinuteTickerId || rtState.disposed) return;
    ovMinuteTickerId = setInterval(() => {
      if (rtState.disposed || !FEAT.overviewPanel || !isOverviewPanelVisible()) {
        stopOverviewMinuteTicker();
        return;
      }
      if (
        (typeof document.visibilityState !== 'string' || document.visibilityState !== 'hidden') &&
        Date.now() - rtState.lastForceQuotaFetchTs >= OV_LIVE_POLL_MS
      ) {
        if (discoverQuotaService(false)) fetchQuotaSummary(true);
      }
      renderOverviewPanel(false);
    }, OV_LIVE_POLL_MS);
    if (ovMinuteTickerId && typeof ovMinuteTickerId.unref === 'function') {
      ovMinuteTickerId.unref();
    }
  }

  function syncOverviewPanel(force = false) {
    if (rtState.disposed || !FEAT.overviewPanel) {
      teardownOverviewPanel();
      return;
    }
    const panel = document.querySelector('[data-testid="overview-panel"]');
    if (!panel || panel.hidden || panel.getAttribute('aria-hidden') === 'true') {
      stopOverviewMinuteTicker();
      return;
    }

    if (panel.getAttribute('data-ag-ov-enhanced') !== '1') {
      panel.setAttribute('data-ag-ov-enhanced', '1');
    }

    const scrollBody =
      Array.from(panel.children).find((ch) => ch.classList && ch.classList.contains('overflow-y-auto')) || panel.children[1];
    if (!scrollBody) return;

    let sectionsEl = document.getElementById('ag-claude-ov-sections');
    if (sectionsEl && sectionsEl.parentElement !== scrollBody) {
      sectionsEl.remove();
      sectionsEl = null;
    }

    for (const child of Array.from(scrollBody.children)) {
      if (child.id === 'ag-claude-ov-sections') continue;
      if (child.querySelector && child.querySelector('button[data-testid^="overview-panel-row-"]')) {
        if (child.getAttribute('data-ag-ov-shortcuts') !== '1') child.setAttribute('data-ag-ov-shortcuts', '1');
        if (child.hasAttribute('data-ag-ov-native-artifact')) child.removeAttribute('data-ag-ov-native-artifact');
        if (child.hasAttribute('data-ag-ov-native-tail')) child.removeAttribute('data-ag-ov-native-tail');
      } else if (isNativeArtifactOverviewBlock(child)) {
        if (child.getAttribute('data-ag-ov-native-artifact') !== '1') child.setAttribute('data-ag-ov-native-artifact', '1');
        if (child.hasAttribute('data-ag-ov-shortcuts')) child.removeAttribute('data-ag-ov-shortcuts');
        if (child.hasAttribute('data-ag-ov-native-tail')) child.removeAttribute('data-ag-ov-native-tail');
      } else {
        if (child.getAttribute('data-ag-ov-native-tail') !== '1') child.setAttribute('data-ag-ov-native-tail', '1');
        if (child.hasAttribute('data-ag-ov-shortcuts')) child.removeAttribute('data-ag-ov-shortcuts');
        if (child.hasAttribute('data-ag-ov-native-artifact')) child.removeAttribute('data-ag-ov-native-artifact');
      }
    }

    const reviewBtn = panel.querySelector('button[data-testid="overview-panel-row-review"]');
    if (reviewBtn) {
      const reviewDetail = Array.from(reviewBtn.children || []).find(
        (c) => c.getAttribute && c.getAttribute('data-testid') === 'overview-panel-row-review-detail'
      );
      const hasDetail = Boolean(reviewDetail && String(reviewDetail.textContent || '').trim());
      if (hasDetail) {
        if (reviewBtn.getAttribute('data-ag-has-detail') !== '1') reviewBtn.setAttribute('data-ag-has-detail', '1');
      } else if (reviewBtn.hasAttribute('data-ag-has-detail')) {
        reviewBtn.removeAttribute('data-ag-has-detail');
      }
    }

    if (!sectionsEl) {
      sectionsEl = document.createElement('div');
      sectionsEl.id = 'ag-claude-ov-sections';
      sectionsEl.setAttribute('data-ag-i18n-ignore', '1');
      sectionsEl.addEventListener('click', onOverviewSectionsClick);
      scrollBody.appendChild(sectionsEl);
    }

    ensureOverviewMinuteTicker();

    const now = Date.now();
    if ((!rtState.cachedQuotaGroups || now - rtState.lastForceQuotaFetchTs >= OV_LIVE_POLL_MS) && now - ovLastQuotaAutoTryTs > 4000) {
      ovLastQuotaAutoTryTs = now;
      if (discoverQuotaService(false)) fetchQuotaSummary(true);
    }

    renderOverviewPanel(force);
  }

  function teardownOverviewPanel() {
    stopOverviewMinuteTicker();
    if (ovQuotaSpinTimer) {
      cancelLater(ovQuotaSpinTimer);
      ovQuotaSpinTimer = 0;
    }
    ovRefreshSpinUntil = 0;
    ovSnapshotCache.clear();
    ovWorkspaceMemo = { ts: 0, key: '', value: null };
    ovCompactMemo = { ts: 0, key: '', status: 'idle' };
    lastCardSigs = null;
    lastOverviewSectionsEl = null;
    const sectionsEl = document.getElementById('ag-claude-ov-sections');
    if (sectionsEl) sectionsEl.remove();
    document.querySelectorAll('[data-ag-ov-enhanced]').forEach((el) => el.removeAttribute('data-ag-ov-enhanced'));
    document.querySelectorAll('[data-ag-ov-shortcuts]').forEach((el) => el.removeAttribute('data-ag-ov-shortcuts'));
    document.querySelectorAll('[data-ag-ov-native-artifact]').forEach((el) => el.removeAttribute('data-ag-ov-native-artifact'));
    document.querySelectorAll('[data-ag-ov-native-tail]').forEach((el) => el.removeAttribute('data-ag-ov-native-tail'));
  }


  function dispose() {
    window.removeEventListener('focus', onQuotaVisibilityOrFocus);
    document.removeEventListener('visibilitychange', onQuotaVisibilityOrFocus);
    window.removeEventListener('agy:quota-display-mode-changed', onQuotaDisplayModeChanged);
    teardownOverviewPanel();
  }

  return {
    invalidateOverviewSnapshotCache,
    renderOverviewPanel,
    syncOverviewPanel,
    teardownOverviewPanel,
    dispose,
  };
}
