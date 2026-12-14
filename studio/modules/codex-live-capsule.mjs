import { detectComposerWorkspaceRoot as det, getMainComposerBox as box, makeOwnEl as E } from '../core/composer-dom.mjs';
import { getActiveRouteCid as cid, isComposerRunning as run, isZhUi, L } from '../core/env.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';

const PILL_ID = 'agy-codex-live-pill', DRAWER_ID = 'agy-codex-live-drawer', EV = ['visibilitychange', 'click', 'keydown'];
const act = (j) => !!(j && !j.finishedAt && !/done|succ|comp|fail|err|cancel|inter|abort|time/i.test(j.status || ''));
const nrm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const ts = (j) => +(j?.finishedAt || j?.updatedAt || j?.startedAt || 0);

export function selectRelevantCodexJob(jobs, { activeCwd = '', now = Date.now(), recentTtlMs = 9e4, dismissed } = {}) {
 if (!Array.isArray(jobs)) return null;
 const a = nrm(activeCwd), r = (j, c = nrm(j.cwd)) => (a && c ? (c === a) + (c === a || c.startsWith(a + '/') || a.startsWith(c + '/')) : 0);
 const s = (l) => l.sort((x, y) => r(y) - r(x) || (y.scopeClean === false) - (x.scopeClean === false) || ts(y) - ts(x))[0];
 return s(jobs.filter(act)) || s(jobs.filter((j) => j && !act(j) && !j.ephemeral && !dismissed?.has?.(j.jobId) && ts(j) > 0 && now - ts(j) <= recentTtlMs)) || null;
}

export function formatCodexJobViewModel(j, { isZh = isZhUi(), now = Date.now() } = {}) {
 if (!j) return null;
 const t = (z, e) => (isZh ? z : e), active = act(j), scopeClean = j.scopeClean !== false;
 const s = Math.max(0, (((active ? now : ts(j) || now) - +(j.startedAt || now)) / 1e3) | 0);
 const el = s < 60 ? s + 's' : ((s / 60) | 0) + 'm' + (s % 60) + 's', warm = /warm|app/i.test(j.engine || ''), tf = j.touchedFiles || [];
 return {
  active, scopeClean, warm, engine: warm ? t('热引擎', 'Warm') : 'Fallback',
  pillText: 'Codex · ' + (!scopeClean ? t('越界告警', 'Scope Alert') : active ? t('运行 ' + el, 'Running ' + el) : /fail|err|time/i.test(j.status || '') ? t('失败', 'Failed') : t('已完成', 'Done')),
  title: (j.model || 'Codex') + (j.effort ? ' · ' + j.effort : '') + ' · ' + el,
  note: t('盘后 Git 审计为准', 'Post-audit authoritative'),
  files: tf.length ? tf.map((f) => ({ path: f.path || '', scope: f.protectedViolation || f.inScope === false ? 'violation' : 'ok' })) : (j.ownedFiles || []).map((path) => ({ path, scope: 'waiting' })),
  cmd: (j.lastCommand || '').trim().slice(0, 44) || '—',
  meta: (j.commandsCount | 0) + 'c · ' + (j.steerCount | 0) + 's',
  canSteer: !!j.canSteer, canInterrupt: !!j.canInterrupt, canOpenTui: !!j.canOpenTui,
  tuiTip: j.canOpenTui ? t('终端接力', 'Native TUI') : t('写锁占用中', 'Lease locked while write turn active'),
 };
}

export function createCodexLiveCapsuleRuntime({ rpcClient = desktopRpc, getActiveCwd, onLayoutChange, now = Date.now } = {}) {
 const cwd = getActiveCwd || (() => det(cid()) || ''), M = rpcClient.codex.mcpJobs, dis = new Set(), D = () => globalThis.document;
 const N = (t, c, ...k) => { const e = E(t, c); e.append(...k); return e; };
 let dead = 0, open = 0, inf = 0, bsy = 0, tid = 0, jobs = [], actN = 0, cur = null, jid = '', p, w, tEl, gEl, nEl, lEl, cEl, mt, inp, snd, mEl, st, tu, msg = '', tn = '';
 const delay = () => (dead || D()?.hidden ? 0 : actN > 0 || act(cur) || open ? 1200 : run() ? 2500 : 12e3);
 const sch = () => { clearTimeout(tid); const m = delay(); tid = m ? setTimeout(poll, m) : 0; };
 const go = async (k, text) => {
  if (bsy || !cur) return; bsy = 1; syn();
  const { instanceId: i, jobId: j, threadId: t, turnId: u, cwd: c } = cur;
  try {
   const q = await (k ? (k > 1 ? M.openTui({ jobId: j, threadId: t, cwd: c }) : M.interrupt({ instanceId: i, jobId: j, reason: 'user_interrupt' })) : M.steer({ instanceId: i, jobId: j, threadId: t, expectedTurnId: u, text }));
   if (q?.ok && !k) inp.value = '';
   const m = (q?.error || q?.code) === 'turn_id_mismatch';
   msg = q?.ok ? L('已发送', 'Sent') : m ? L('当前步骤已切换，请重试', 'Turn advanced, retry') : q?.message || q?.error || 'Error';
   tn = q?.ok ? '' : m ? 'warn' : 'err';
  } finally { bsy = 0; if (!dead) void poll(1); }
 };
 function syn(bx) {
  const d = D(); if (dead || !d?.body) return;
  if (!(cur = selectRelevantCodexJob(jobs, { activeCwd: cwd(), now: now(), dismissed: dis }))) {
   open = 0; const f = p?.parentElement && !p.className; p?.remove(); w?.remove(); p = w = null; if (f) onLayoutChange?.(); return;
  }
  if (cur.jobId !== jid) { jid = cur.jobId; msg = ''; }
  const v = formatCodexJobViewModel(cur, { isZh: isZhUi(), now: now() }), l = (bx || box(d))?.querySelector?.('.agy-composer-footer')?.children?.[0];
  if (!p?.isConnected) { p = E('button', '', '', { id: PILL_ID }); p.onclick = (e) => { e.stopPropagation(); open = !open; syn(); if (open) void poll(1); else sch(); }; }
  p.className = l ? '' : 'cxl-flt'; p.dataset.scope = v.scopeClean ? 'ok' : 'violation'; p.textContent = v.pillText;
  const h = l || d.body; if (p.parentElement !== h) { h.appendChild(p); if (l) onLayoutChange?.(); }
  if (!open) { if (w) w.hidden = true; return; }
  if (!w?.isConnected) {
   tEl = E('span', 'cxl-t'); gEl = E('span'); nEl = E('div', 'cxl-mut'); lEl = E('div', 'cxl-l'); cEl = E('code'); mt = E('span', 'cxl-mut');
   const x = E('button', 'cxl-x', '×'); x.onclick = () => { if (!act(cur)) dis.add(cur.jobId); open = 0; syn(); sch(); };
   inp = E('input', '', null, { placeholder: L('插话纠偏…', 'Steer…') }); snd = E('button', 'cxl-b cxl-p', L('纠偏', 'Steer'), { type: 'submit' });
   const fm = N('form', '', inp, snd); fm.onsubmit = (e) => { e.preventDefault(); const tx = inp.value.trim(); if (tx && cur?.canSteer) void go(0, tx); };
   mEl = E('div'); st = E('button', 'cxl-b', L('急停', 'Interrupt')); tu = E('button', 'cxl-b', L('终端接力', 'Native TUI'));
   st.onclick = () => go(1); tu.onclick = () => go(2);
   w = N('div', 'cxl-d', N('div', 'cxl-r', tEl, gEl, x), nEl, lEl, N('div', 'cxl-r cxl-c', cEl, mt), fm, mEl, N('div', 'cxl-r cxl-a', st, tu));
   w.id = DRAWER_ID; d.body.appendChild(w);
  }
  w.hidden = false; const r = p.getBoundingClientRect?.(); if (r?.width) { w.style.left = Math.max(12, Math.min(r.left | 0, (innerWidth || 999) - 316)) + 'px'; w.style.bottom = Math.max(12, ((innerHeight || 800) - r.top + 8) | 0) + 'px'; }
  tEl.textContent = v.title; gEl.className = v.warm ? 'cxl-g warm' : 'cxl-g'; gEl.textContent = v.engine;
  nEl.textContent = v.note; cEl.textContent = v.cmd; mt.textContent = v.meta;
  lEl.replaceChildren(...(v.files.length ? v.files.map((f) => N('div', 'cxl-r', E('span', 'cxl-fp', f.path), E('span', 'cxl-g', f.scope[0] === 'v' ? 'OUT' : f.scope[0] === 'o' ? 'OK' : '…', { 'data-scope': f.scope }))) : [E('div', 'cxl-mut', '—')]));
  inp.disabled = snd.disabled = !v.canSteer || !!bsy;
  mEl.hidden = !msg; mEl.className = 'cxl-m ' + tn; mEl.textContent = msg;
  st.disabled = !v.canInterrupt || !!bsy; if (v.scopeClean) st.removeAttribute('data-alert'); else st.dataset.alert = '1';
  tu.disabled = !v.canOpenTui || !!bsy; tu.title = v.tuiTip;
 }
 async function poll(f) {
  if (dead || (!f && D()?.hidden)) return void clearTimeout(tid);
  if (inf) return sch(); inf = 1;
  try { const q = await M.list({ cwd: cwd(), includeRecent: true }); if (!dead && q?.ok) { jobs = q.jobs || []; actN = q.activeCount | 0; syn(); } }
  finally { inf = 0; if (!dead) sch(); }
 }
 const ev = (e) => (e.type[0] === 'v' ? (D()?.hidden ? clearTimeout(tid) : void poll()) : open && (e.key === 'Escape' || (e.type[0] === 'c' && !w?.contains(e.target) && !p?.contains(e.target))) && ((open = 0), syn(), sch()));
 for (const k of EV) D()?.addEventListener?.(k, ev, true);
 const write = (s) => { if (!dead) { if (cur) syn(s?.mainBox); if (!tid && !inf) void poll(); else sch(); } };
 return { topics: ['composer', 'route'], write, poll, computePollDelayMs: delay, dispose: () => { if (!dead) { dead = 1; clearTimeout(tid); for (const k of EV) D()?.removeEventListener?.(k, ev, true); jobs = []; syn(); } } };
}
