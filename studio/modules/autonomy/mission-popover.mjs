/**
 * Pure-DOM Continuous Mission Contract Popover & Per-Conversation Status Controller (`#agy-mission-popover`).
 * - Single-observer MagaKernel citizen (Pure-DOM CSSOM primitives via dom-kit).
 * - Desktop-only Contract Draft & Arm (disabled in Solo profile); runtime Steer / Pause / Resume / Kill.
 */
import { markOwn } from '../../core/dom.mjs';
import { getActiveRouteCid, L, resolveActiveWorkspacePath } from '../../core/env.mjs';
import { clear, h } from '../../shared/dom-kit.mjs';
import { resolveAutonomyProfileState } from '../../shared/prefs-schema.mjs';
import { desktopRpc } from '../../shared/rpc-client.mjs';

export const MISSION_POPOVER_ID = 'agy-mission-popover';

const EDITABLE_STATES = new Set(['DRAFTED', 'STALLED', 'TRIPPED', 'KILLED']);
const ACTIVE_STATES = new Set(['ARMED', 'RUNNING', 'RESTING', 'PAUSED']);
const splitCsv = (raw) => String(raw || '').split(/[,\n]+/).map((s) => s.trim()).filter(Boolean);
const clampSprints = (raw) => Math.max(1, Math.min(6, Math.round(Number(raw)) || 4));
const statusTone = (st) =>
  st === 'TRIPPED' || st === 'STALLED' || st === 'KILLED' ? 'err' : st === 'PAUSED' ? 'warn' : st && st !== 'DRAFTED' ? 'ok' : 'muted';

export function createMissionController({ studioPrefs, onChange } = {}) {
  let disposed = false, prevCid = '', openCid = '', isOpen = false, busy = false, msg = null, formCid = '', form = null, keyBound = false, seq = 0;
  const cache = new Map();

  const getMission = (cid) => (cid ? cache.get(cid)?.mission || null : null);

  function syncForm(cid, m, force = false) {
    if (!force && formCid === cid && form && !m) return;
    formCid = cid;
    form = {
      goal: String(m?.goal || ''),
      verifyCommand: String(m?.verifyCommand || ''),
      ownedFiles: Array.isArray(m?.ownedFiles) ? m.ownedFiles.join(', ') : '',
      readOnlyTestPaths: Array.isArray(m?.readOnlyTestPaths) ? m.readOnlyTestPaths.join(', ') : '',
      maxSprints: String(clampSprints(m?.maxSprints)),
      steer: String(form?.steer || ''),
    };
  }

  function setCached(cid, mission) {
    if (!cid) return;
    const prev = cache.get(cid);
    const changed = JSON.stringify(prev?.mission || null) !== JSON.stringify(mission || null);
    cache.set(cid, { mission: mission || null, ts: Date.now(), inFlight: false, seq: prev?.seq || 0 });
    if (changed) {
      if (isOpen && openCid === cid) syncForm(cid, mission);
      if (!disposed) onChange?.();
    }
    if (isOpen && openCid === cid) render();
  }

  async function refreshStatus(cid = getActiveRouteCid(), { force = false } = {}) {
    const id = String(cid || '').trim();
    if (disposed || !id || !desktopRpc.isAvailable()) return null;
    const cur = cache.get(id);
    if (!force && cur && (cur.inFlight || Date.now() - cur.ts < 3000)) return cur.mission || null;
    const mySeq = ++seq;
    cache.set(id, { mission: cur?.mission || null, ts: cur?.ts || 0, inFlight: true, seq: mySeq });
    try {
      const res = await desktopRpc.mission.status.get({ cid: id });
      const latest = cache.get(id);
      if (disposed || !latest || latest.seq !== mySeq) return latest?.mission || null;
      if (res?.ok) {
        setCached(id, res.mission || null);
        return res.mission || null;
      }
      cache.set(id, { ...latest, ts: Date.now(), inFlight: false });
      return latest.mission || null;
    } catch {
      const latest = cache.get(id);
      if (latest && latest.seq === mySeq) cache.set(id, { ...latest, ts: Date.now(), inFlight: false });
      return latest?.mission || null;
    }
  }

  function getSignal(cid = getActiveRouteCid()) {
    const m = getMission(String(cid || '').trim());
    return m ? { active: Boolean(m && !['KILLED'].includes(m.state)), mission: m } : null;
  }

  const onKey = (ev) => {
    if (isOpen && ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closePopover();
    }
  };
  const setKeyWatch = (on) => {
    if (keyBound === on || typeof window === 'undefined') return;
    keyBound = on;
    window[on ? 'addEventListener' : 'removeEventListener']?.('keydown', onKey, true);
  };

  function draftPayload(cid, m) {
    const wt = String(m?.worktreePath || resolveActiveWorkspacePath(cid) || '').trim();
    return {
      cid,
      goal: String(form?.goal || '').trim(),
      verifyCommand: String(form?.verifyCommand || '').trim(),
      ...(wt ? { worktreePath: wt } : {}),
      ownedFiles: splitCsv(form?.ownedFiles),
      readOnlyTestPaths: splitCsv(form?.readOnlyTestPaths),
      maxSprints: clampSprints(form?.maxSprints),
    };
  }

  async function act(cid, fn, okText) {
    if (disposed || busy || !cid) return false;
    busy = true;
    msg = null;
    render();
    try {
      const res = await fn();
      if (disposed) return false;
      if (!res || res.ok === false) {
        msg = { tone: 'err', text: String(res?.message || res?.error || res?.code || L('操作失败', 'Action failed')) };
        return false;
      }
      if (res.mission) setCached(cid, res.mission);
      msg = okText ? { tone: 'ok', text: okText } : null;
      await refreshStatus(cid, { force: true });
      return true;
    } catch (err) {
      if (!disposed) msg = { tone: 'err', text: String(err?.message || err) };
      return false;
    } finally {
      busy = false;
      if (!disposed && isOpen) render();
    }
  }

  function render() {
    if (disposed || typeof document === 'undefined' || !document.body) return null;
    let host = document.getElementById(MISSION_POPOVER_ID);
    if (!isOpen) {
      host?.remove();
      return null;
    }
    if (!host) {
      host = h('div', {
        id: MISSION_POPOVER_ID,
        'data-ag-i18n-ignore': '1',
        style: {
          position: 'fixed', inset: '0', 'z-index': 'var(--agy-z-host-modal)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          padding: 'var(--agy-space-4)', background: 'rgba(15,15,14,0.45)', fontFamily: 'var(--agy-font-sans)',
        },
        onClick: (ev) => { if (ev.target === host) closePopover(); },
      });
      markOwn(host);
      document.body.appendChild(host);
    } else {
      markOwn(host);
    }

    const cid = openCid, m = getMission(cid);
    if (formCid !== cid || !form) syncForm(cid, m, true);
    const st = String(m?.state || '').toUpperCase(), badge = st || 'DRAFTED';
    const editable = !m || EDITABLE_STATES.has(st), active = Boolean(m && ACTIVE_STATES.has(st)), paused = st === 'PAUSED';
    const isSolo = resolveAutonomyProfileState(studioPrefs?.get?.()).baseProfile === 'solo';
    const lockArm = Boolean(!cid || !editable || isSolo || busy);
    const ledger = (Array.isArray(m?.ledger) ? m.ledger : Array.isArray(m?.sprintLedger) ? m.sprintLedger : Array.isArray(m?.sprints) ? m.sprints : []).slice(-3);

    const mkField = (label, key, tag, props) =>
      h('div', { className: 'agy-ms-field' },
        h('div', { className: 'agy-ms-row-title' }, label),
        h(tag, {
          className: 'agy-ms-input', 'data-mission-field': key, disabled: !editable || busy,
          value: form[key], onInput: (ev) => { form[key] = ev.target.value; }, ...props,
        })
      );

    const statusLine = (tone, attr, text) => text ? h('div', { className: 'agy-ms-status-line', 'data-tone': tone, [attr]: '1' }, text) : null;

    const card = h(
      'div',
      {
        className: 'agy-ms-card', 'data-ms-root': '1', role: 'dialog', 'aria-modal': 'true',
        'aria-label': '∞ 持续任务契约 / Continuous Mission',
        style: {
          width: 'min(500px, calc(100vw - 32px))', maxHeight: 'min(84vh, 700px)', overflowY: 'auto',
          padding: 'var(--agy-space-4)', borderRadius: 'var(--agy-radius-2xl)', boxShadow: 'var(--agy-shadow-lg)',
          display: 'flex', flexDirection: 'column', gap: 'var(--agy-space-3)',
        },
      },
      h('div', { className: 'agy-ms-header' },
        h('div', { className: 'agy-ms-header-left', style: { flexWrap: 'wrap' } },
          h('strong', { className: 'agy-ms-title' }, '∞ 持续任务契约 / Continuous Mission'),
          h('span', { className: 'agy-ms-remote-pill', 'data-tone': statusTone(st), 'data-mission-status': badge }, h('span', { className: 'agy-ms-remote-dot' }), badge),
          h('span', { className: 'agy-ms-row-desc', 'data-mission-sprint-counter': '1', style: { fontFamily: 'var(--agy-font-mono)' } }, `Sprint ${Number(m?.currentSprint || 0)}/${clampSprints(m?.maxSprints ?? form.maxSprints)}`)
        ),
        h('button', { type: 'button', className: 'agy-ms-close', 'data-mission-action': 'close', 'aria-label': L('关闭', 'Close'), onClick: closePopover }, '×')
      ),
      statusLine('warn', 'data-mission-no-cid', !cid ? L('请先打开具体对话后再配置或点火持续任务。', 'Open a conversation first to draft or arm a mission.') : ''),
      statusLine(paused ? 'warn' : 'err', 'data-mission-reason', m?.tripReason || m?.pauseReason ? `${st}: ${m.tripReason || m.pauseReason}` : ''),
      statusLine('warn', 'data-mission-solo-warn', isSolo ? L('当前为「专注 (Solo)」档位，持续任务点火已禁用；请切换至「护航」或「并行」。', 'Disabled in Solo profile — switch to Guarded or Fleet to draft & arm.') : ''),
      h('div', null,
        mkField('目标 (Goal)', 'goal', 'textarea', { rows: '2', style: { resize: 'vertical', minHeight: '50px' } }),
        mkField('验收命令 (Verify Command, e.g. npm test)', 'verifyCommand', 'input', { type: 'text', placeholder: 'npm test' }),
        mkField('授权文件白名单 (Owned Files, comma-separated)', 'ownedFiles', 'input', { type: 'text', placeholder: 'src/feature.mjs' }),
        mkField('只读测试锁 (Read-Only Test Paths, optional)', 'readOnlyTestPaths', 'input', { type: 'text', placeholder: 'test/feature.test.mjs' }),
        mkField('最大冲刺波次 (Max Sprints 1–6)', 'maxSprints', 'input', { type: 'number', min: '1', max: '6', style: { maxWidth: '96px' } })
      ),
      h('div', { className: 'agy-ms-tools' },
        h('button', {
          type: 'button', className: 'agy-ms-btn', 'data-mission-action': 'draft', disabled: lockArm,
          onClick: () => void act(cid, () => desktopRpc.mission.contract.draft(draftPayload(cid, m)), L('草稿已保存', 'Draft saved')),
        }, '保存草稿 (Draft)'),
        h('button', {
          type: 'button', className: 'agy-ms-btn is-primary', 'data-mission-action': 'arm', disabled: lockArm,
          onClick: () => void act(cid, async () => {
            const d = await desktopRpc.mission.contract.draft(draftPayload(cid, m));
            return !d || d.ok === false ? d : desktopRpc.mission.contract.arm({ cid });
          }, L('已在桌面点火启动', 'Mission armed')),
        }, '桌面点火启动 (Arm Mission)')
      ),
      active
        ? h('div', { 'data-mission-runtime-controls': '1', style: { display: 'flex', flexDirection: 'column', gap: 'var(--agy-space-2)', paddingTop: 'var(--agy-space-2)', borderTop: '1px solid var(--ms-border)' } },
            h('div', { className: 'agy-ms-input-row' },
              h('input', {
                type: 'text', className: 'agy-ms-input', 'data-mission-field': 'steer', disabled: busy,
                placeholder: L('输入下一波转向提示…', 'Next-sprint steering…'), value: form.steer,
                style: { flex: '1 1 auto' }, onInput: (ev) => { form.steer = ev.target.value; },
              }),
              h('button', {
                type: 'button', className: 'agy-ms-btn', 'data-mission-action': 'steer', disabled: busy,
                onClick: () => {
                  const text = String(form.steer || '').trim();
                  if (!text) { msg = { tone: 'warn', text: L('请输入转向指令', 'Enter steering text') }; render(); return; }
                  void act(cid, async () => {
                    const r = await desktopRpc.mission.control.steer({ cid, text });
                    if (r?.ok !== false) form.steer = '';
                    return r;
                  }, L('转向已入队', 'Steer queued'));
                },
              }, '注入下一波转向 (Queue Steer)')
            ),
            h('div', { className: 'agy-ms-tools' },
              h('button', {
                type: 'button', className: 'agy-ms-btn', 'data-mission-action': 'pause', disabled: busy,
                onClick: () => void act(cid, () => desktopRpc.mission.control.pause({ cid, resume: paused }), paused ? L('已恢复', 'Resumed') : L('已暂停', 'Paused')),
              }, paused ? '恢复 (Resume)' : '暂停 (Pause)'),
              h('button', {
                type: 'button', className: 'agy-ms-btn is-danger', 'data-mission-action': 'kill', disabled: busy,
                onClick: () => void act(cid, () => desktopRpc.mission.control.kill({ cid }), L('已终止', 'Terminated')),
              }, '终止 (Kill)')
            )
          )
        : null,
      statusLine(msg?.tone || 'muted', 'data-mission-feedback', msg?.text || ''),
      h('div', { 'data-mission-ledger': '1', style: { display: 'flex', flexDirection: 'column', gap: '4px', paddingTop: 'var(--agy-space-2)', borderTop: '1px solid var(--ms-border)' } },
        h('div', { className: 'agy-ms-row-desc', style: { fontWeight: '600' } }, L('最近冲刺台账 (Recent Sprint Ledger)', 'Recent Sprint Ledger')),
        ledger.length
          ? ledger.map((e, i) => {
              const num = e?.sprint ?? e?.sprintNum ?? e?.wave ?? i + 1;
              const out = String(e?.status || e?.outcome || e?.state || (e?.exitCode === 0 ? 'PASS' : e?.tripReason ? 'TRIPPED' : 'DONE')).toUpperCase();
              const cnt = Number.isFinite(e?.passCount) || Number.isFinite(e?.failCount) ? ` · ✓${e.passCount ?? 0}/✕${e.failCount ?? 0}` : '';
              const why = e?.tripReason || e?.failureSignature || e?.reason || '';
              return h('div', { className: 'agy-ms-row', 'data-mission-ledger-item': String(num), style: { padding: '5px 8px', fontSize: '12px', fontFamily: 'var(--agy-font-mono)' } },
                h('span', null, `#${num}`),
                h('span', { className: 'agy-ms-row-desc', style: { fontFamily: 'var(--agy-font-mono)' } }, `${out}${cnt}${why ? ` · ${why}` : ''}`)
              );
            })
          : h('div', { className: 'agy-ms-row-desc' }, L('暂无冲刺记录', 'No sprint records yet'))
      )
    );

    clear(host);
    host.appendChild(card);
    return host;
  }

  function openPopover(cidArg = getActiveRouteCid()) {
    if (disposed || typeof document === 'undefined' || !document.body) return false;
    const next = String(cidArg || getActiveRouteCid() || '').trim();
    if (next !== openCid) syncForm(next, getMission(next), true);
    openCid = next;
    isOpen = true;
    msg = null;
    setKeyWatch(true);
    render();
    if (next) void refreshStatus(next, { force: true });
    return true;
  }

  function closePopover() {
    isOpen = false;
    msg = null;
    setKeyWatch(false);
    if (typeof document !== 'undefined') document.getElementById(MISSION_POPOVER_ID)?.remove();
    return true;
  }

  const offPrefs = studioPrefs?.subscribe?.(() => { if (!disposed && isOpen) render(); });
  const read = (snap = null) => (disposed ? null : { cid: snap ? snap.cid : getActiveRouteCid() });
  const write = (snap = null, plan = read(snap)) => {
    if (disposed) return false;
    const cid = String(plan?.cid || '').trim();
    if (cid !== prevCid) {
      prevCid = cid;
      if (cid) void refreshStatus(cid);
    } else if (cid && !cache.has(cid)) {
      void refreshStatus(cid);
    }
    return false;
  };
  const sync = () => (disposed ? false : write(null, read(null)));

  const api = { open: (c) => openPopover(c), close: () => closePopover() };
  if (typeof window !== 'undefined') window.__agyMissionPopover = api;

  function dispose() {
    if (disposed) return;
    disposed = true;
    closePopover();
    offPrefs?.();
    cache.clear();
    form = null;
    if (typeof window !== 'undefined' && window.__agyMissionPopover === api) delete window.__agyMissionPopover;
  }

  return { topics: ['route', 'composer', 'prefs'], read, write, sync, dispose, refreshStatus, getSignal, openPopover, closePopover, isOpen: () => isOpen };
}
