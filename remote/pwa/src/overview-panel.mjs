/**
 * AGY Studio Remote PWA — Right Overview Panel & Shared Overview Primitives
 * Pure-DOM, strict CSSOM.
 */
import { formatCompactTokens } from './studio-panel.mjs';
import {
  appendNodes, btn, btnSm, clearNode, copyTextWithFeedback, createSvgIcon, div, el,
  formatPresetBadge, formatResetCountdown, kvRow, normalizeRunStatus, normalizeWsStatus, pill, span,
} from './ui-helpers.mjs';

export const ovCard = (title, right, ...body) =>
  el('section', { className: 'rc-ov-card' }, div('rc-ov-card-head', el('strong', { className: 'rc-ov-card-title', text: title }), right), ...body);

export function shortenPath(rawPath) {
  const norm = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!norm) return '';
  const parts = norm.split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : norm;
}

export function buildOvRefreshBtn(onRefresh, { refreshing = false, label = '刷新', iconSize = 13, text = '' } = {}) {
  return btnSm(
    'rc-ov-refresh-btn', null,
    (ev) => { ev?.currentTarget?.setAttribute?.('data-spinning', 'true'); onRefresh?.(); },
    { 'data-spinning': refreshing ? 'true' : 'false', 'aria-busy': refreshing ? 'true' : 'false', 'aria-label': label, title: label },
    span('rc-ov-refresh-ico', null, { 'aria-hidden': 'true' }, createSvgIcon('refresh', { size: iconSize })),
    text ? span('', text) : null
  );
}

export function buildMeterRow(label, pct, { resetSec = null, resetText = '', tone = 'blue', fillColor = '', className = '' } = {}) {
  const valid = pct != null && Number.isFinite(Number(pct));
  const clamped = valid ? Math.max(0, Math.min(100, Math.round(Number(pct)))) : 0;
  const rText = resetText || formatResetCountdown(resetSec);
  const isLow = valid && clamped <= 15;
  const fillStyle = !isLow && fillColor ? { width: `${clamped}%`, backgroundColor: fillColor } : { width: `${clamped}%` };
  return div(
    className ? `rc-meter-row ${className}` : 'rc-meter-row',
    div('rc-meter-top', span('rc-meter-label', label), span('rc-meter-val', valid ? `${clamped}%${rText ? ` · ${rText}` : ''}` : '--')),
    div('rc-meter-track', el('div', { className: 'rc-meter-fill', 'data-tone': isLow ? 'warn' : tone, style: fillStyle }))
  );
}

const hasFinitePool = (p) => Boolean(p && typeof p === 'object' && ([p.fiveHourRemainingPct, p.weeklyRemainingPct].some((v) => v != null && Number.isFinite(Number(v)))));

function renderQuotaCard(quota) {
  const body = div('rc-ov-card-stack');
  const rawPlan = typeof quota?.codexPlanType === 'string' ? quota.codexPlanType.trim() : '';
  const pools = [
    ['Claude', quota?.claude, 'accent', ''],
    ['Gemini', quota?.gemini, 'blue', ''],
    [rawPlan ? `GPT (${rawPlan[0].toUpperCase()}${rawPlan.slice(1).toLowerCase()})` : 'GPT (Codex)', quota?.codex, 'ok', '#10A37F'],
  ];
  for (const [name, pool, tone, fillColor] of pools) {
    if (!hasFinitePool(pool)) continue;
    body.appendChild(div('rc-ov-pool', div('rc-ov-pool-name', name),
      buildMeterRow('5 小时剩余', pool.fiveHourRemainingPct, { resetSec: pool.fiveHourResetSec, tone, fillColor }),
      buildMeterRow('周配额剩余', pool.weeklyRemainingPct, { resetSec: pool.weeklyResetSec, tone, fillColor })));
  }
  if (!body.childNodes.length) body.appendChild(div('rc-convo-meta', '等待宿主同步模型配额…'));
  return ovCard('配额与窗口', quota?.tierName ? pill(quota.tierName, 'info') : null, body);
}

function renderUsageCard(todayUsage, { usageDays = [], usageRange = 'day', onChangeUsageRange = null, onRefresh = null, refreshing = false } = {}) {
  const days = Array.isArray(usageDays) ? usageDays : [];
  const mode = usageRange === '30d' ? '30d' : usageRange === '7d' ? '7d' : 'day';
  const sliced = mode === '30d' ? days.slice(-30) : mode === '7d' ? days.slice(-7) : [];
  const srcList = mode !== 'day' && sliced.length > 0 ? sliced : [todayUsage || {}];
  let totalTokens = 0, requests = 0, uncached = 0, cacheRead = 0, output = 0;
  for (const d of srcList) {
    totalTokens += Number(d?.totalTokens || 0); requests += Number(d?.requests || 0);
    uncached += Number(d?.uncached || 0); cacheRead += Number(d?.cacheRead || 0); output += Number(d?.output || 0);
  }
  const denom = Math.max(1, uncached + cacheRead + output);
  const cW = Math.round((cacheRead / denom) * 100), uW = Math.round((uncached / denom) * 100), oW = Math.max(0, 100 - cW - uW);
  const rangeBtns = days.length > 1 && onChangeUsageRange
    ? div('rc-usage-tabs', ...[['day', '今日'], ['7d', '7天'], ['30d', '30天']].map(([id, lbl]) => btn('rc-usage-tab', lbl, () => onChangeUsageRange(id), { 'aria-pressed': mode === id ? 'true' : 'false' })))
    : span('rc-ov-muted', todayUsage?.date || '今天');
  const kpiValEl = span('rc-ov-kpi', ''), kpiMetaEl = span('rc-ov-muted', '');
  const legC = el('span'), legU = el('span'), legO = el('span');
  const setSummary = ({ pfx = '', tot = totalTokens, req = requests, c = cacheRead, u = uncached, o = output } = {}) => {
    const inp = c + u;
    kpiValEl.textContent = `${formatCompactTokens(tot)} tok`;
    kpiMetaEl.textContent = `${pfx ? `${pfx} · ` : ''}${req} req${inp > 0 ? ` · 缓存 ${Math.round((c / inp) * 100)}%` : ''}`;
    legC.textContent = `缓存读 ${formatCompactTokens(c)}`;
    legU.textContent = `未缓存 ${formatCompactTokens(u)}`;
    legO.textContent = `输出 ${formatCompactTokens(o)}`;
  };
  setSummary();

  let trendChart = null;
  if (mode !== 'day' && sliced.length > 0) {
    const maxTok = Math.max(1, ...sliced.map((d) => Number(d?.totalTokens || 0)));
    const gridEl = el('div', { className: 'rc-usage-grid', 'aria-hidden': 'true' }, div('rc-usage-grid-line'), div('rc-usage-grid-line'), div('rc-usage-grid-line'), div('rc-usage-grid-line is-base'), span('rc-usage-max-tick', formatCompactTokens(maxTok)));
    const barsRow = el('div', { className: 'rc-usage-bars', 'data-range': mode }), colNodes = [];
    const clearActive = () => { for (const n of colNodes) n.removeAttribute('data-active'); setSummary(); };
    for (const d of sliced) {
      const tok = Number(d?.totalTokens || 0), reqs = Number(d?.requests || 0), hPct = tok > 0 ? Math.max(4, Math.round((tok / maxTok) * 100)) : 0;
      const dC = Number(d?.cacheRead || 0), dU = Number(d?.uncached || 0), dO = Number(d?.output || 0), dDen = Math.max(1, dC + dU + dO);
      const cp = Math.round((dC / dDen) * 100), up = Math.round((dU / dDen) * 100), op = Math.max(0, 100 - cp - up), lbl = String(d?.date || '').slice(5);
      const col = el(
        'div',
        { className: 'rc-usage-col', tabindex: '0', role: 'button', 'aria-label': `${d?.date || ''}: ${formatCompactTokens(tok)} tok, ${reqs} req` },
        div('rc-usage-col-track', tok > 0
          ? el('div', { className: 'rc-usage-col-bar', style: { height: `${hPct}%` } },
              el('div', { className: 'rc-usage-col-seg is-output', style: { height: `${op}%` } }),
              el('div', { className: 'rc-usage-col-seg is-uncached', style: { height: `${up}%` } }),
              el('div', { className: 'rc-usage-col-seg is-cache', style: { height: `${cp}%` } }))
          : div('rc-usage-col-zero')),
        mode === '7d' ? span('rc-usage-col-label', lbl) : null
      );
      const act = () => { for (const n of colNodes) n === col ? n.setAttribute('data-active', 'true') : n.removeAttribute('data-active'); setSummary({ pfx: lbl || d?.date || '', tot: tok, req: reqs, c: dC, u: dU, o: dO }); };
      for (const ev of ['pointerenter', 'focus', 'click']) col.addEventListener(ev, act);
      colNodes.push(col); barsRow.appendChild(col);
    }
    trendChart = el('div', { className: 'rc-usage-chart', 'data-range': mode }, gridEl, barsRow);
    trendChart.addEventListener('pointerleave', clearActive);
    trendChart.addEventListener('focusout', (ev) => { if (!trendChart.contains(ev?.relatedTarget)) clearActive(); });
  }
  const refBtn = typeof onRefresh === 'function' ? buildOvRefreshBtn(onRefresh, { refreshing, label: '刷新用量与配额', iconSize: 13 }) : null;
  return ovCard(
    mode === 'day' ? '今日用量' : mode === '7d' ? '近 7 天用量' : '近 30 天用量',
    refBtn ? div('rc-dock-group', rangeBtns, refBtn) : rangeBtns,
    div('rc-ov-kpi-row', kpiValEl, kpiMetaEl),
    trendChart || div('rc-usage-bar',
      ...[['is-cache', totalTokens > 0 ? cW : 0], ['is-uncached', totalTokens > 0 ? uW : 0], ['is-output', totalTokens > 0 ? oW : 0]].map(([cls, w]) => el('div', { className: `rc-usage-seg ${cls}`, style: { width: `${w}%` } }))
    ),
    div('rc-ov-legend', ...[['is-cache', legC], ['is-uncached', legU], ['is-output', legO]].map(([cls, n]) => span('rc-ov-legend-item', null, null, span(`rc-ov-legend-dot ${cls}`), n)))
  );
}

function renderActiveSessionCard({ overview, selectedConvo, snapshot, wsStatus, hostAttached, globalPreset, deviceName, role, onCopyId, onOpenProjectGit = null }) {
  const cid = selectedConvo?.id || snapshot?.cascadeId || '';
  if (!cid) {
    const wsInfo = normalizeWsStatus(wsStatus), presetInfo = formatPresetBadge(globalPreset);
    return ovCard('终端连接与宿主', pill(wsInfo.label, wsInfo.tone),
      div('rc-ov-kv-list',
        kvRow('宿主', span('', hostAttached ? 'CDP 在线' : '磁盘只读'), 'rc-ov-kv', ''),
        kvRow('权限策略', span('', presetInfo.label), 'rc-ov-kv', ''),
        kvRow('本机角色', span('', `${deviceName || '已配对设备'} (${role || 'observe'})`), 'rc-ov-kv', '')));
  }
  const runInfo = normalizeRunStatus(snapshot?.status ?? selectedConvo?.status), wt = overview?.worktreeByCid?.[cid] || null;
  const active = overview?.activeCascade?.cascadeId === cid ? overview.activeCascade : null;
  const steps = Math.max(Number(selectedConvo?.stepCount || 0), Array.isArray(snapshot?.steps) ? snapshot.steps.length : 0);
  const ctxPct = active?.metrics?.ctxLimit > 0 ? Math.round(Number(active.metrics.ctxPct || 0)) : null;
  const copyBtn = btn('rc-code-copy', '复制 ID', () => (typeof onCopyId === 'function' ? onCopyId(cid, copyBtn) : copyTextWithFeedback(copyBtn, cid, { idleText: '复制 ID', doneText: '已复制' })));
  const matches = !wt?.projectId && wt?.repoName && Array.isArray(overview?.projects) ? overview.projects.filter((p) => p?.name === wt.repoName) : [];
  const repoId = wt?.projectId || (matches.length === 1 ? matches[0].id || '' : '');
  const repoNode = wt?.repoName
    ? (onOpenProjectGit && repoId ? btn('rc-ov-session-repo', `仓库: ${wt.repoName} · Git →`, () => onOpenProjectGit({ projectId: repoId }), { title: '查看该仓库 Git 状态与 Diff' }) : div('rc-convo-meta', `仓库: ${wt.repoName}`))
    : null;
  return ovCard('当前会话', copyBtn,
    div('rc-ov-session-title', selectedConvo?.title || selectedConvo?.summary || cid),
    div('rc-mono rc-ov-muted', cid.slice(0, 18)),
    div('rc-studio-pills', pill(runInfo.label, runInfo.tone), pill(`${steps} 步`), ctxPct !== null ? pill(`上下文 ${ctxPct}%`) : null, wt?.branch ? pill(`⎇ ${wt.branch}`, 'info') : null, active?.opusGate?.proposal ? pill('Opus Gate 待核', 'warn') : null, active?.autoCompact?.pending ? pill('待 Compact', 'warn') : null),
    repoNode);
}

function renderProjectsOverviewCard({ overview, selectedProjectId = '', onSelectProject, onOpenProjectGit = null }) {
  const projects = Array.isArray(overview?.projects) ? overview.projects : [];
  const card = ovCard(`项目与 Worktree (${projects.length})`, selectedProjectId ? btnSm('', '清除筛选', () => onSelectProject?.('')) : null);
  if (!projects.length) { card.appendChild(div('rc-convo-meta', '暂未发现已授权项目目录。')); return card; }
  card.appendChild(div('rc-ov-proj-list', ...projects.map((proj) => {
    const isSel = Boolean(selectedProjectId && selectedProjectId === proj.id), wts = Array.isArray(proj.worktrees) ? proj.worktrees : [];
    return el('div', { className: 'rc-ov-proj-item', 'data-selected': isSel ? 'true' : 'false' },
      div('rc-convo-top', span('rc-ov-proj-name', proj.name || 'Project'), div('rc-dock-group',
        proj.isGitRepo && onOpenProjectGit ? btnSm('', 'Git', () => onOpenProjectGit({ projectId: proj.id }), { title: '查看该项目 Git 状态与 Diff' }) : null,
        btnSm('', isSel ? '取消' : '筛选', () => onSelectProject?.(isSel ? '' : proj.id)))),
      proj.shortPath ? div('rc-mono rc-ov-muted', proj.shortPath) : null,
      wts.length ? div('rc-studio-pills', ...wts.slice(0, 4).map((w) => { const l = w.branch || w.name || 'worktree'; return pill(w.isMain ? (l === 'main' ? 'main' : `${l} (main)`) : l, w.isMain ? 'neutral' : 'info'); }), wts.length > 4 ? pill(`+${wts.length - 4}`) : null) : null);
  })));
  return card;
}

export function renderOverviewPanel(container, { overview = null, selectedConvo = null, snapshot = null, wsStatus = 'disconnected', hostAttached = false, globalPreset = null, deviceName = '', role = 'observe', selectedProjectId = '', usageRange = 'day', onChangeUsageRange = null, onRefresh = null, refreshing = false, onSelectProject = null, onOpenProjectGit = null, onCopyId = null } = {}) {
  if (!container) return;
  clearNode(container);
  const body = div('rc-overview-body');
  appendNodes(body, renderQuotaCard(overview?.quota || null), renderUsageCard(overview?.todayUsage || null, { usageDays: overview?.usageDays || [], usageRange, onChangeUsageRange, onRefresh, refreshing }), renderActiveSessionCard({ overview, selectedConvo, snapshot, wsStatus, hostAttached, globalPreset, deviceName, role, onCopyId, onOpenProjectGit }), renderProjectsOverviewCard({ overview, selectedProjectId, onSelectProject, onOpenProjectGit }));
  container.appendChild(body);
}
