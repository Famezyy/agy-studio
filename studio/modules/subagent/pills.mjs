/**
 * Pure Formatting, Main-Footer Capsule/Menu & Side-Panel Pill DOM Renderers for Subagents.
 */
import { setAttr } from '../../core/dom.mjs';
import { isZhUi, L } from '../../core/env.mjs';
import { fragmentWithDoc, h, svgEl } from '../../shared/dom-kit.mjs';
import { computeLiveTaskState, getSubagentDisplayMeta, isSubagentChildActive } from './state.mjs';

const RING_C = 2 * Math.PI * 7;
const lang = () => (isZhUi() ? 'zh' : 'en');

function createBotSvg(doc) {
  return svgEl(
    'svg',
    {
      doc,
      className: 'agy-sub-ico',
      width: '12.5',
      height: '12.5',
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.45',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    svgEl('rect', { doc, x: '3', y: '5', width: '10', height: '8', rx: '2' }),
    svgEl('path', { doc, d: 'M8 2.5V5M6.2 8.8h.01M9.8 8.8h.01M6.2 11h3.6' })
  );
}

export function fmtTok(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 10e6 ? 0 : 1).replace(/\.0$/, '')}M`;
  return v >= 1e3 ? `${(v / 1e3).toFixed(1)}k` : String(Math.round(v));
}

export function fmtElapsed(ms) {
  const sec = Math.max(0, Math.floor(Number(ms || 0) / 1000)) || 0;
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const pad2 = (x) => String(x).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad2(mins)}:${pad2(sec % 60)}` : `${mins}:${pad2(sec % 60)}`;
}

export const getSubagentLabel = (ch) => getSubagentDisplayMeta(ch).primary;

function commitPill(el, sig, attrs, title, buildNodes) {
  if (el.getAttribute('data-sig') === sig) return;
  setAttr(el, 'data-sig', sig);
  for (const [k, v] of attrs) setAttr(el, k, v);
  if (el.title !== title) el.title = title;
  const nodes = buildNodes(el.ownerDocument).filter(Boolean);
  el.replaceChildren(...nodes);
}

export function renderMainSubagentPill(pill, { relevant = [], active = [], historyCount = 0, auxOpen = false, activeTabId = '' } = {}) {
  const list = relevant.length ? relevant : active;
  if (!pill || !list.length) return;
  const multi = list.length > 1;
  const liveList = active.length ? active : list;
  const alert = liveList.some((c) => c.needsAttention || c.stale);
  const run = liveList.some((c) => !c.bgRunning && !c.stale && (c.running || c.state === 'running'));
  const bg = liveList.some((c) => c.bgRunning || c.state === 'bg-running');
  const open = Boolean(auxOpen && activeTabId && list.some((c) => c.id === activeTabId));
  const subState = alert ? 'stale' : run ? 'running' : bg ? 'bg-running' : 'running';
  const label = L('子代理', 'Subagents');
  const desc = alert ? L('需关注', 'Needs attention') : run ? L('运行中', 'Working') : L('后台任务运行中', 'Background task running');
  const names = list.slice(0, 4).map((c) => getSubagentDisplayMeta(c).full).join(', ');
  const hint = multi ? L('点击选择子代理', 'Click to choose subagent') : open ? L('点击收起分屏', 'Click to close split pane') : L('点击打开分屏', 'Click to open split pane');
  const tip = `${L('子代理', 'Subagent')}: ${names} · ${desc} · ${hint}${historyCount > 0 && !multi ? ` · ${L('右键查看历史', 'Right-click for history')}` : ''}`;
  const sig = `${lang()}|${label}|${list.length}|${liveList.length}|${historyCount}|${subState}|${open ? 1 : 0}`;
  commitPill(
    pill,
    sig,
    [['data-agy-sub-state', subState], ['data-active', open ? 'true' : 'false'], ['data-has-count', '1']],
    tip,
    (doc) => [
      h('span', { className: 'agy-sub-live-dot', 'aria-hidden': 'true', doc }),
      createBotSvg(doc),
      h('span', { className: 'agy-sub-name', doc }, label),
      h('span', { className: 'agy-sub-count', doc }, String(list.length)),
    ]
  );
}

export function buildSubagentMenu({ active = [], history = [], auxOpen = false, activeTabId = '', showHistory = false, doc } = {}) {
  const prefix = 'agy-sub-menu';
  const buildMenuRow = (ch) => {
    const meta = getSubagentDisplayMeta(ch);
    const cur = Boolean(auxOpen && ch.id === activeTabId);
    const act = isSubagentChildActive(ch);
    const isSilent = Boolean(!ch.killed && !ch.needsAttention && (ch.silent || ch.state === 'silent'));
    const dot = ch.killed ? 'is-killed' : ch.needsAttention || ch.stale ? 'is-alert' : ch.bgRunning ? 'is-bg' : act ? 'is-run' : 'is-ready';
    const sm = Math.max(1, Math.round(Number(ch.silentMs || 0) / 60_000));
    const statusText = ch.killed ? L('已终止', 'Cancelled') : ch.needsAttention ? L('待确认', 'Attention') : ch.stale || isSilent ? L(`静默 ${sm}m`, `Silent ${sm}m`) : ch.bgRunning ? `${L('后台', 'BG')} ${fmtElapsed(ch.elapsedMs)}` : act ? L('运行中', 'Working') : L('已完成', 'Done');

    return h(
      'div',
      { className: `${prefix}-item${cur ? ' is-active' : ''}`, doc },
      h(
        'button',
        {
          doc,
          type: 'button',
          className: `${prefix}-row`,
          'data-agy-open-sub': ch.id,
          'data-agy-sub-label': meta.primary,
          title: meta.full,
        },
        h(
          'span',
          { className: `${prefix}-left`, doc },
          h('span', { className: `${prefix}-dot ${dot}`, doc }),
          h('span', { className: `${prefix}-name`, doc }, meta.primary),
          meta.tag ? h('span', { className: `${prefix}-tag`, doc }, meta.tag) : null
        ),
        h('span', { className: `${prefix}-meta`, doc }, `${statusText}${cur ? ' ✓' : ''}`)
      )
    );
  };

  const listChildren = [];
  if (active.length) {
    for (const c of active) listChildren.push(buildMenuRow(c));
  }
  if (history.length) {
    listChildren.push(
      h(
        'button',
        {
          doc,
          type: 'button',
          className: `${prefix}-hist-toggle`,
          'data-agy-toggle-sub-history': '1',
          'aria-expanded': showHistory ? 'true' : 'false',
        },
        `${showHistory ? '▾' : '▸'} ${L(`历史会话 (${history.length})`, `History (${history.length})`)}`
      )
    );
    if (showHistory) {
      for (const c of history) listChildren.push(buildMenuRow(c));
    }
  }

  const hdrTitle = `${L('子代理', 'Subagents')} · ${active.length > 0 ? active.length : history.length}`;

  return fragmentWithDoc(
    doc,
    h('div', { className: `${prefix}-hdr`, doc }, h('span', { doc }, hdrTitle)),
    h('div', { className: `${prefix}-list`, doc }, listChildren)
  );
}

export function renderSubagentMenu(el, opts = {}) {
  if (!el) return;
  el.replaceChildren(buildSubagentMenu({ ...opts, doc: opts.doc || el.ownerDocument }));
}

export function renderSubModelPill(el, data, { motionThemes, shortenModelName, shortenEffortBadge }) {
  const zh = isZhUi();
  const full = data.modelName || L('子代理', 'Subagent');
  const short = typeof shortenModelName === 'function' ? shortenModelName(full, zh) : full;
  let accent = '#7c5ce6';
  try { accent = motionThemes().dotColorFor(full) || accent; } catch {}
  if (el.style.getPropertyValue('--agy-model-accent') !== accent) el.style.setProperty('--agy-model-accent', accent);
  const rawEff = String(data.effort || '').trim();
  const eff = rawEff ? (typeof shortenEffortBadge === 'function' ? shortenEffortBadge(rawEff) : rawEff) : '';
  const sig = `${zh ? 'zh' : 'en'}|${full}|${short}|${eff}|${accent}`;
  commitPill(
    el,
    sig,
    [['data-has-effort', eff ? '1' : '0']],
    `${full}${rawEff ? ` · ${rawEff}` : ''}`,
    (doc) => [
      h('span', { className: 'agy-sub-mdot', 'aria-hidden': 'true', doc }),
      h('span', { className: 'agy-sub-mname agy-sub-mname-full', doc }, full),
      h('span', { className: 'agy-sub-mname agy-sub-mname-short', doc }, short),
      eff ? h('span', { className: 'agy-sub-effort', doc }, eff) : null,
    ]
  );
}

export function renderSubCtxPill(el, data) {
  const max = Number(data.maxContextTokens || 0);
  const used = Number(data.contextTokens || 0);
  const has = max > 0 || used > 0;
  const pct = has && Number.isFinite(data.pct) ? Math.max(0, Math.min(100, Math.round(data.pct))) : 0;
  const tier = has ? (pct < 60 ? 'cool' : pct >= 75 ? 'crit' : 'warn') : 'cool';
  const ratio = has ? `${fmtTok(used)} / ${fmtTok(max)}` : '';
  const pctTxt = has ? `${pct}%` : '';
  const dash = has ? Math.max(0, RING_C * (1 - pct / 100)) : RING_C;
  const tip = has ? `${L('子代理上下文', 'Subagent context')} ${ratio} (${pct}%)` : L('子代理暂无上下文消耗', 'No subagent context usage yet');
  commitPill(
    el,
    `${lang()}|${has ? 1 : 0}|${ratio}|${pctTxt}|${tier}`,
    [['data-agy-has-ratio', has ? 'true' : null], ['data-agy-ctx-tier', tier]],
    tip,
    (doc) => [
      svgEl(
        'svg',
        { doc, width: '14', height: '14', viewBox: '0 0 20 20', 'aria-hidden': 'true' },
        svgEl('circle', { doc, className: 'agy-sub-ring-track', cx: '10', cy: '10', r: '7', fill: 'none', 'stroke-width': '2.15' }),
        svgEl('circle', {
          doc,
          className: 'agy-sub-ring-arc',
          cx: '10',
          cy: '10',
          r: '7',
          fill: 'none',
          'stroke-width': '2.15',
          'stroke-linecap': 'round',
          'stroke-dasharray': RING_C.toFixed(2),
          'stroke-dashoffset': dash.toFixed(2),
          'stroke-opacity': has && pct > 0 ? '1' : '0',
        })
      ),
      has ? h('span', { className: 'agy-sub-ctx-txt agy-sub-ctx-full', doc }, ratio) : null,
      has ? h('span', { className: 'agy-sub-ctx-txt agy-sub-ctx-pct', doc }, pctTxt) : null,
    ]
  );
}

export function renderSubSpeedPill(el, data) {
  const tps = Number(data.tps);
  const hasTps = Number.isFinite(tps) && tps > 0;
  const llm = data.state === 'silent' ? false : Boolean(data.llmRunning ?? data.running);
  const tier = !hasTps ? 'unknown' : tps >= 25 ? 'fast' : tps >= 10 ? 'mid' : 'slow';
  const motion = llm ? 'active' : 'idle';
  const ttft = Number.isFinite(data.ttft) ? `${data.isHold ? 'Hold' : 'TTFT'} ${data.ttft.toFixed(1)}s` : '';
  const tip = [hasTps ? `${Math.round(tps)} tok/s` : '', ttft].filter(Boolean).join(' · ') || (llm ? L('生成中…', 'Working…') : '');
  if (!tip) { el.hidden = true; return; }
  el.hidden = false;
  const prefix = 'agy-sub-spd';
  const full = hasTps ? `${Math.round(tps)} tok/s` : llm ? L('生成中…', 'Working…') : '';
  const tight = hasTps ? `${Math.round(tps)}` : llm ? '…' : '';
  commitPill(
    el,
    `${lang()}|${full ? 1 : 0}|${full}|${tight}|${ttft}|${tier}|${motion}`,
    [['data-has-spd-num', full ? '1' : '0'], ['data-agy-speed-tier', tier], ['data-agy-motion', motion]],
    tip,
    (doc) => {
      const txtParts = [];
      if (full) {
        txtParts.push(h('span', { className: `${prefix}-num ${prefix}-full`, doc }, full));
        txtParts.push(h('span', { className: `${prefix}-num ${prefix}-tight`, doc }, tight));
        if (ttft) {
          txtParts.push(h('span', { className: `${prefix}-sep`, doc }, '·'));
          txtParts.push(h('span', { className: `${prefix}-ttft`, doc }, ttft));
        }
      } else if (ttft) {
        txtParts.push(h('span', { className: `${prefix}-ttft`, doc }, ttft));
      }
      return [
        h('span', { className: 'agy-sub-sdot', 'aria-hidden': 'true', doc }),
        txtParts.length ? h('span', { className: 'agy-sub-stxt', doc }, txtParts) : null,
      ];
    }
  );
}

export function renderSubTaskPill(el, data, { liveDeltaMs = 0 } = {}) {
  const count = Number(data?.activeBgCount || 0);
  if (!data || !(count > 0)) { el.hidden = true; return; }
  el.hidden = false;
  const { primary, elapsedMs, silentMs, isStale } = computeLiveTaskState(data, liveDeltaMs);
  const taskState = isStale ? 'stale' : 'running';
  const timeStr = fmtElapsed(elapsedMs);
  const prefix = 'agy-sub-task';
  const pv = String(primary?.detail || primary?.toolName || '').trim();
  const title = [
    ...(count > 1 ? [L(`${count} 个后台任务`, `${count} background tasks`)] : []),
    pv || (isStale ? L('后台任务静默中', 'Background task silent') : L('后台任务运行中', 'Background task running')),
    `${L('已运行', 'Elapsed')} ${timeStr}`,
    `${L('静默', 'Silent')} ${fmtElapsed(silentMs)}`,
  ].join(' · ');
  commitPill(
    el,
    `${lang()}|${taskState}|${count}|${timeStr}|${title}`,
    [['data-agy-task-state', taskState], ['data-has-task-cnt', count > 1 ? '1' : '0']],
    title,
    (doc) => [
      h('span', { className: `${prefix}-ico`, 'aria-hidden': 'true', doc }, isStale ? '⚠' : '⏱'),
      count > 1 ? h('span', { className: `${prefix}-cnt`, doc }, String(count)) : null,
      count > 1 ? h('span', { className: `${prefix}-sep`, 'aria-hidden': 'true', doc }, '·') : null,
      h('span', { className: `${prefix}-time`, doc }, timeStr),
    ]
  );
}
