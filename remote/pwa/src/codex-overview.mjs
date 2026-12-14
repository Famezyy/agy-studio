/**
 * AGY Studio Remote PWA — Codex Engine Overview Panel
 * Pure-DOM, strict CSSOM. Reuses shared overview primitives from overview-panel.mjs.
 */
import { buildMeterRow, buildOvRefreshBtn, ovCard, shortenPath } from './overview-panel.mjs';
import { btnSm, clearNode, div, el, formatRelativeTime, kvRow, pill, span } from './ui-helpers.mjs';

const isArr = Array.isArray, normSlash = (p) => String(p || '').trim().replace(/\\/g, '/');

function formatChineseResetCountdown(resetsAt, nowMs = Date.now()) {
  if (resetsAt == null || resetsAt === '') return '';
  let targetMs = typeof resetsAt === 'string' ? Date.parse(resetsAt) : NaN;
  if (typeof resetsAt !== 'string') {
    const n = Number(resetsAt);
    if (Number.isFinite(n) && n > 0) targetMs = n > 1e12 ? n : n > 1e9 ? n * 1000 : nowMs + n * 1000;
  }
  if (!Number.isFinite(targetMs)) return '';
  const diffSec = Math.floor((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return '即将重置';
  const totalMins = Math.ceil(diffSec / 60);
  if (totalMins < 60) return `${totalMins}分钟后重置`;
  const h = Math.floor(totalMins / 60), m = totalMins % 60;
  if (h < 24) return `${h}小时${m ? `${m}分钟` : ''}后重置`;
  const d = Math.floor(h / 24), rh = h % 24;
  return `${d}天${rh ? `${rh}小时` : ''}后重置`;
}

const buildQuotaWindowRow = (win) =>
  buildMeterRow(
    String(win?.label || win?.windowKey || '额度窗口'),
    win?.remainingPercent ?? (win?.usedPercent !== undefined ? 100 - Number(win.usedPercent) : null),
    { resetText: formatChineseResetCountdown(win?.resetsAtMs ?? win?.resetAt ?? win?.resetsAt), tone: 'accent', className: 'rc-codex-quota-win' }
  );

function renderQuotaCard(overview, onRefresh, refreshing = false) {
  const quota = overview?.quota || null, src = String(quota?.source || ''), isLove = src.includes('loveapp'), isLocal = src.includes('local');
  const fetchedText = quota?.fetchedAt ? formatRelativeTime(quota.fetchedAt) : '';
  const headRight = div('rc-dock-group', src ? pill(isLove ? 'loveapp' : '本机', isLove ? 'info' : 'neutral') : null, fetchedText ? span('rc-ov-muted', fetchedText) : null, buildOvRefreshBtn(onRefresh, { refreshing, label: '刷新 Codex 额度', iconSize: 12, text: '刷新' }));
  const body = div('rc-ov-card-stack'), accounts = isArr(quota?.accounts) ? quota.accounts : [], errMsg = String(overview?.quotaError || quota?.error || '').trim();
  if (errMsg && !accounts.length) body.appendChild(el('div', { className: 'rc-action-banner', 'data-tone': 'danger', text: `额度获取失败：${errMsg}` }));
  else if (!accounts.length) body.appendChild(div('rc-convo-meta', '暂未获取到 Codex 账号额度数据，可点击刷新重试。'));
  else {
    if (errMsg) body.appendChild(div('rc-ov-muted', `提示：${errMsg}`));
    for (const a of accounts) {
      if (!a) continue;
      const credits = Number(a.resetCredits || 0), wins = isArr(a.windows) ? a.windows : [];
      body.appendChild(div('rc-codex-quota-acct',
        div('rc-ov-card-head', el('strong', { className: 'rc-ov-pool-name', text: String(a.customName || a.displayName || a.emailHint || 'Codex 账号') }),
          div('rc-studio-pills', a.planName ? pill(String(a.planName), 'info') : null, pill(a.open ? '开放中' : isLocal ? '本机登录' : '未开放', a.open ? 'ok' : isLocal ? 'info' : 'neutral'), credits > 0 ? pill(`重置券 x${credits}`, 'warn') : null)),
        wins.length ? div('rc-ov-pool', ...wins.map(buildQuotaWindowRow)) : div('rc-ov-muted', '暂无有效额度窗口')));
    }
  }
  return ovCard('Codex 账号额度', headRight, body);
}

function renderServiceStatusCard(cs, role, onReconnect) {
  const attached = 'hostAttached' in (cs || {}) ? Boolean(cs.hostAttached) : ['running', 'ready', 'connected'].includes(String(cs?.status || ''));
  const st = attached ? ['CDP 已挂载', 'ok'] : cs?.status === 'starting' ? ['连接中', 'warn'] : cs?.status === 'error' ? ['异常 · 只读离线', 'danger'] : ['只读离线', 'warn'];
  const port = cs?.cdpPort || cs?.overview?.cdpPort || cs?.desktopUi?.cdpPort || 0;
  const winTitle = String(cs?.desktopWindowTitle || cs?.desktopUi?.windowTitle || cs?.overview?.windowTitle || '');
  const acct = cs?.account || cs?.overview?.account || null, caps = cs?.capabilities || cs?.overview?.capabilities || {};
  const capPills = div('rc-studio-pills', pill('项目', (caps.projectsApi ?? caps.projects) !== false && attached ? 'ok' : 'neutral'), pill('计划', (caps.planModeApi ?? caps.plan) !== false && (cs?.collaborationModes?.length > 0 || attached) ? 'ok' : 'neutral'), pill('队列', (caps.nativeQueueApi ?? caps.queue) !== false && attached ? 'ok' : 'neutral'));
  const actions = (role === 'steer' || role === 'admin') && typeof onReconnect === 'function' ? div('rc-inbox-card-actions', btnSm('is-primary', '重新挂载桌面 CDP', () => onReconnect())) : null;
  return ovCard('Codex 桌面 CDP 状态', pill(st[0], st[1]),
    cs?.statusError ? el('div', { className: 'rc-action-banner', 'data-tone': 'danger', text: String(cs.statusError) }) : null,
    div('rc-ov-kv-list', kvRow('挂载端口', span('rc-mono', port ? String(port) : '--')), winTitle ? kvRow('桌面窗口', span('', winTitle)) : null, kvRow('本机账号', span('', String(acct?.email || acct?.displayName || acct?.accountId || '未登录/未知'))), kvRow('能力支持', capPills)),
    actions);
}

function countProjectThreads(proj, threads) {
  if (Number.isInteger(proj?.threadCount)) return proj.threadCount;
  const pid = String(proj?.id || ''), roots = isArr(proj?.roots) ? proj.roots.map((r) => normSlash(r?.path || r).toLowerCase()).filter(Boolean) : proj?.path ? [normSlash(proj.path).toLowerCase()] : [];
  let n = 0;
  for (const t of threads) {
    if (!t) continue;
    if (pid && t.projectId === pid) { n += 1; continue; }
    const cwd = normSlash(t.cwd).toLowerCase();
    if (cwd && roots.some((rt) => cwd === rt || cwd.startsWith(`${rt}/`))) n += 1;
  }
  return n;
}

function renderProjectsCard(cs, onSelectProject) {
  const projects = isArr(cs?.projects) ? cs.projects : [], threads = isArr(cs?.threads) ? cs.threads : [], selId = String(cs?.selectedProjectId || '');
  const card = ovCard(`Codex 项目目录 (${projects.length})`, selId ? btnSm('', '清除筛选', () => onSelectProject?.('')) : null);
  if (!projects.length) { card.appendChild(div('rc-convo-meta', '暂未注册 Codex 项目目录。')); return card; }
  card.appendChild(div('rc-ov-proj-list', ...projects.filter(Boolean).map((p) => {
    const pid = String(p.id || ''), isSel = Boolean(selId && pid && selId === pid);
    const rawPath = p.shortPath || p.path || (isArr(p.roots) ? p.roots[0]?.path || p.roots[0] : ''), pick = () => onSelectProject?.(isSel ? '' : pid);
    return el('div', { className: 'rc-ov-proj-item', 'data-selected': isSel ? 'true' : 'false', onClick: pick },
      div('rc-convo-top', span('rc-ov-proj-name', String(p.name || shortenPath(rawPath) || '未命名项目')), div('rc-dock-group', pill(`${countProjectThreads(p, threads)} 会话`), btnSm('', isSel ? '取消' : '筛选', (ev) => { ev?.stopPropagation?.(); pick(); }))),
      rawPath ? div('rc-mono rc-ov-muted', shortenPath(rawPath)) : null);
  })));
  return card;
}

function renderActiveTodoCard(cs, onSelectThread) {
  const threads = isArr(cs?.threads) ? cs.threads : [], qMap = cs?.queuesByThread || {}, pendingBy = Object.create(null);
  for (const it of isArr(cs?.inbox?.items) ? cs.inbox.items : []) if (it?.state === 'pending' && it.threadId) pendingBy[it.threadId] = (pendingBy[it.threadId] || 0) + 1;
  const rows = [];
  for (const t of threads) {
    if (!t?.id) continue;
    const isRun = Boolean(t.turnActive || t.activeTurnId || String(t.status || '').toUpperCase() === 'RUNNING');
    const waiting = Math.max(Number(t.waitingCount || 0), pendingBy[t.id] || 0), queued = isArr(qMap[t.id]) ? qMap[t.id].length : Number(t.queuedCount || 0);
    if (isRun || t.backgroundRunning || waiting || queued) rows.push({ t, isRun, waiting, queued });
  }
  const card = ovCard('运行中与待办汇总', pill(`${rows.length} 项`, rows.length ? 'info' : 'neutral'));
  if (!rows.length) { card.appendChild(div('rc-convo-meta', '当前没有运行中、待办或排队中的 Codex 会话。')); return card; }
  card.appendChild(div('rc-ov-proj-list', ...rows.map(({ t, isRun, waiting, queued }) =>
    el('div', { className: 'rc-ov-proj-item', onClick: () => onSelectThread?.(t.id) },
      div('rc-convo-top', span('rc-ov-proj-name', String(t.title || t.preview || t.id)), btnSm('', '进入', (ev) => { ev?.stopPropagation?.(); onSelectThread?.(t.id); })),
      div('rc-studio-pills', isRun ? pill('运行中', 'info') : null, t.backgroundRunning ? pill('后台', 'info') : null, waiting > 0 ? pill(`待办 ${waiting}`, 'danger') : null, queued > 0 ? pill(`排队 ${queued}`, 'warn') : null)))));
  return card;
}

export function renderCodexOverviewPanel(container, { codexState = null, role = 'observe', onRefresh = null, onReconnect = null, onRestart = null, onSelectProject = null, onSelectThread = null } = {}) {
  if (!container) return;
  clearNode(container);
  container.appendChild(div('rc-overview-body', renderQuotaCard(codexState?.overview || null, onRefresh, Boolean(codexState?.overviewRefreshing)), renderServiceStatusCard(codexState, role, onReconnect || onRestart), renderProjectsCard(codexState, onSelectProject), renderActiveTodoCard(codexState, onSelectThread)));
}
