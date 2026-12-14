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

const EDITABLE_STATES = new Set(['PROPOSED', 'DRAFTED', 'STALLED', 'TRIPPED', 'KILLED', 'DISMISSED']);
const ACTIVE_STATES = new Set(['ARMED', 'RUNNING', 'RESTING', 'PAUSED']);
const HIDDEN_PILL_STATES = new Set(['KILLED', 'DISMISSED']);
const POLL_INTERVAL_MS = 3500;
const splitCsv = (raw) => String(raw || '').split(/[,\n]+/).map((s) => s.trim()).filter(Boolean);
const clampSprints = (raw) => Math.max(1, Math.min(24, Math.round(Number(raw)) || 4));
const DEFAULT_SPRINT_TOKENS = 1_500_000;
const clampSprintTokens = (raw) => {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_SPRINT_TOKENS;
  const n = Math.round(Number(raw));
  return Number.isFinite(n) ? Math.max(10_000, Math.min(100_000_000, n)) : DEFAULT_SPRINT_TOKENS;
};
const statusTone = (st) =>
  st === 'TRIPPED' || st === 'STALLED' || st === 'KILLED'
    ? 'err'
    : st === 'PAUSED' || st === 'PROPOSED'
      ? 'warn'
      : st && st !== 'DRAFTED' && st !== 'DISMISSED'
        ? 'ok'
        : 'muted';

export function createMissionController({ studioPrefs, onChange } = {}) {
  let disposed = false, prevCid = '', openCid = '', isOpen = false, busy = false, msg = null, formCid = '', form = null, keyBound = false, seq = 0;
  let editDetailsMode = false, confirmAlreadyGreen = false, pollTimer = null;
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
      engine: m?.engine === 'codex' ? 'codex' : 'host',
      allowPersistent: Boolean(m?.allowPersistent),
      maxSprintTokens: String(clampSprintTokens(m?.maxSprintTokens)),
      planSummary: String(m?.contextPacket?.planSummary || ''),
      steer: String(form?.steer || ''),
    };
  }

  function setCached(cid, mission) {
    if (!cid) return;
    const prev = cache.get(cid);
    const changed = JSON.stringify(prev?.mission || null) !== JSON.stringify(mission || null);
    if (prev?.mission?.revision !== mission?.revision) confirmAlreadyGreen = false;
    cache.set(cid, { mission: mission || null, ts: Date.now(), inFlight: false, seq: prev?.seq || 0 });
    if (changed) {
      if (isOpen && openCid === cid) {
        if (!editDetailsMode) syncForm(cid, mission);
        if (String(mission?.state || '').toUpperCase() !== 'PROPOSED') editDetailsMode = false;
      }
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
      const ws = String(resolveActiveWorkspacePath(id) || '').trim();
      const res = await desktopRpc.mission.status.get({ cid: id, ...(ws ? { workspacePath: ws } : {}) });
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

  async function dismissProposal(cid = getActiveRouteCid(), expectedRevision = null) {
    const id = String(cid || '').trim();
    if (disposed || !id || !desktopRpc.isAvailable()) return false;
    const cur = getMission(id);
    const rev = expectedRevision ?? cur?.revision ?? undefined;
    try {
      const res = await desktopRpc.mission.proposal.dismiss({ cid: id, ...(rev != null ? { expectedRevision: rev } : {}) });
      if (disposed || !res || res.ok === false) return false;
      if (res.mission) setCached(id, res.mission);
      else await refreshStatus(id, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  function ensurePollTimer() {
    if (disposed || pollTimer || typeof setInterval !== 'function') return;
    pollTimer = setInterval(() => {
      if (disposed) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      const cid = String(prevCid || getActiveRouteCid() || '').trim();
      if (cid) void refreshStatus(cid);
    }, POLL_INTERVAL_MS);
    pollTimer?.unref?.();
  }

  function getSignal(cid = getActiveRouteCid()) {
    const m = getMission(String(cid || '').trim());
    const st = String(m?.state || '').toUpperCase();
    return m ? { active: Boolean(m && !HIDDEN_PILL_STATES.has(st)), mission: m } : null;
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
    const engine = form?.engine === 'codex' ? 'codex' : 'host';
    const planSummary = String(form?.planSummary || '').trim();
    const nextContext =
      planSummary || m?.contextPacket
        ? { ...(m?.contextPacket && typeof m.contextPacket === 'object' ? m.contextPacket : {}), ...(planSummary ? { planSummary } : {}) }
        : undefined;
    return {
      cid,
      goal: String(form?.goal || '').trim(),
      verifyCommand: String(form?.verifyCommand || '').trim(),
      ...(wt ? { worktreePath: wt } : {}),
      ownedFiles: splitCsv(form?.ownedFiles),
      readOnlyTestPaths: splitCsv(form?.readOnlyTestPaths),
      maxSprints: clampSprints(form?.maxSprints),
      engine,
      allowPersistent: engine === 'codex' && Boolean(form?.allowPersistent),
      maxSprintTokens: clampSprintTokens(form?.maxSprintTokens),
      ...(nextContext ? { contextPacket: nextContext } : {}),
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
        const errCode = String(res?.code || res?.error || '');
        const friendly = errCode === 'arming_in_progress'
          ? L('正在校验基线并点火中，请稍候（无需重复点击）', 'Arming and baseline probe in progress — please wait')
          : String(res?.message || res?.error || res?.code || L('操作失败', 'Action failed'));
        msg = { tone: errCode === 'arming_in_progress' ? 'warn' : 'err', text: friendly };
        return false;
      }
      if (res.mission) setCached(cid, res.mission);
      const okStr = typeof okText === 'function' ? okText(res) : okText;
      msg = okStr ? { tone: 'ok', text: okStr } : null;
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

    const mkField = (label, key, tag, props, wrapStyle) =>
      h('div', { className: 'agy-ms-field', style: { padding: '0', gap: 'var(--agy-space-1)', borderTop: 'none', ...wrapStyle } },
        h('div', { className: 'agy-ms-row-title' }, label),
        h(tag, {
          className: 'agy-ms-input', 'data-mission-field': key, disabled: !editable || busy,
          value: form[key], onInput: (ev) => { form[key] = ev.target.value; }, ...props,
        })
      );

    const toneColor = (t) => (t === 'ok' ? 'var(--ms-ok)' : t === 'warn' ? 'var(--ms-warn)' : t === 'err' ? 'var(--ms-danger)' : 'var(--ms-muted)');
    const statusLine = (tone, attr, text) =>
      text ? h('div', { className: 'agy-ms-status-line', 'data-tone': tone, [attr]: '1', style: { color: toneColor(tone) } }, text) : null;

    const isCodexForm = form.engine === 'codex';
    const liveSteer = m?.engine === 'codex' && Boolean(m?.liveUsage?.activeTurnId);
    const lu = m?.liveUsage && typeof m.liveUsage === 'object' ? m.liveUsage : null;
    const showBudget = Boolean(lu || m?.degradedToBoundedExec);
    const totalTokens = Math.max(0, Math.round(Number(lu?.totalTokens) || 0));
    const effectiveTokens = Math.max(0, Math.round(Number(lu?.effectiveTokens ?? lu?.totalTokens) || 0));
    const cachedTokens = Math.max(0, Math.round(Number(lu?.cachedInputTokens) || 0));
    const cap = Math.max(1, Math.round(Number(lu?.maxSprintTokens || m?.maxSprintTokens) || clampSprintTokens(form?.maxSprintTokens)));
    const pct = Number.isFinite(Number(lu?.pct)) ? Math.max(0, Math.round(Number(lu.pct))) : Math.round((effectiveTokens / cap) * 100);
    const barTone = lu?.softInterrupted || lu?.hardKilled ? 'danger' : pct >= 80 ? 'warn' : 'ok';
    const fillColor = barTone === 'danger' ? 'var(--ms-danger)' : barTone === 'warn' ? 'var(--ms-warn)' : 'var(--ms-accent)';
    const btnStyle = { minHeight: '32px' };

    const mkEngineBtn = (val, label) =>
      h('button', {
        type: 'button', role: 'radio', className: 'agy-ms-seg-btn', 'data-mission-engine': val,
        'aria-checked': String((val === 'codex') === isCodexForm), disabled: !editable || busy,
        style: { minHeight: '32px' },
        onClick: () => { if (!editable || busy) return; form.engine = val; render(); },
      }, label);

    const isProposalCard = st === 'PROPOSED' && !editDetailsMode;
    const baseline = m?.baseline && typeof m.baseline === 'object' ? m.baseline : null;
    const baselineTier = String(baseline?.tier || '').toLowerCase();
    const zeroTestsBlocked = baselineTier === 'zero_tests';
    const alreadyGreenNeedConfirm = baselineTier === 'already_green' && !confirmAlreadyGreen;
    const lockProposalArm = Boolean(!cid || isSolo || busy || zeroTestsBlocked || alreadyGreenNeedConfirm);
    const engineRec = m?.engineRecommendation && typeof m.engineRecommendation === 'object' ? m.engineRecommendation : null;
    const cp = m?.contextPacket && typeof m.contextPacket === 'object' ? m.contextPacket : null;
    const hasContextPacket = Boolean(
      cp && (cp.planSummary || cp.decisions?.length || cp.rejectedOptions?.length || cp.constraints?.length || cp.acceptanceCriteria?.length)
    );

    const mkDigestRow = (title, value, extra = null) =>
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
        h('div', { className: 'agy-ms-row-desc', style: { fontWeight: '600', margin: '0' } }, title),
        h('div', { style: { fontSize: '12.5px', color: 'var(--ms-fg)', wordBreak: 'break-word', lineHeight: '1.4' } }, value),
        extra
      );

    const baselineBanner = isProposalCard && baseline
      ? h('div', {
          'data-mission-baseline-banner': '1',
          'data-baseline-tier': baselineTier || 'unknown',
          style: {
            display: 'flex', flexDirection: 'column', gap: 'var(--agy-space-1)',
            padding: 'var(--agy-space-2) var(--agy-space-3)', borderRadius: 'var(--agy-radius-lg)',
            background: 'var(--ms-subtle)', border: '1px solid var(--ms-border)',
          },
        },
          h('div', {
            style: {
              fontSize: '12.5px', fontWeight: '600', lineHeight: '1.35',
              color: toneColor(baselineTier === 'zero_tests' ? 'err' : baselineTier === 'already_green' ? 'warn' : 'ok'),
            },
          },
            baselineTier === 'zero_tests'
              ? L('未检测到有效测试断言 (0 tests) — 已禁止点火，请点击「编辑详情」完善验收命令', '0 recognized tests detected — Arm blocked; edit verify command first')
              : baselineTier === 'already_green'
                ? L(`基线已全绿 (✓${baseline.passCount || 0} 通过) — 需二次确认方可点火，且波次上限锁定 ≤ 2`, `Baseline already green (✓${baseline.passCount || 0}) — confirm to proceed (max sprints capped ≤ 2)`)
                : L(`红态基线已验证 (✕${baseline.failCount || 0} 失败 / ✓${baseline.passCount || 0} 通过)${baseline.failureSignature ? ` · ${baseline.failureSignature}` : ''}`, `Red baseline verified (✕${baseline.failCount || 0} fail / ✓${baseline.passCount || 0} pass)${baseline.failureSignature ? ` · ${baseline.failureSignature}` : ''}`)
          ),
          baselineTier === 'already_green'
            ? h('label', {
                style: {
                  display: 'flex', alignItems: 'center', gap: 'var(--agy-space-2)', minHeight: '32px',
                  cursor: busy ? 'default' : 'pointer', color: 'var(--ms-fg)', fontSize: '12.5px',
                },
              },
                h('input', {
                  type: 'checkbox', 'data-mission-confirm-green': '1', checked: Boolean(confirmAlreadyGreen), disabled: busy,
                  style: { width: '16px', height: '16px', flexShrink: '0', accentColor: 'var(--ms-accent)' },
                  onChange: (ev) => { confirmAlreadyGreen = Boolean(ev.target.checked); render(); },
                }),
                h('span', null, L('我确认基线已全绿，仍要执行受限波次任务', 'Confirm arming on an already-green baseline (≤ 2 sprints)'))
              )
            : null
        )
      : null;

    const proposalCardBody = isProposalCard
      ? h('div', { 'data-mission-proposal-card': '1', style: { display: 'flex', flexDirection: 'column', gap: 'var(--agy-space-2)' } },
          baselineBanner,
          h('div', {
            style: {
              display: 'flex', flexDirection: 'column', gap: 'var(--agy-space-2)',
              padding: 'var(--agy-space-3)', borderRadius: 'var(--agy-radius-lg)',
              background: 'var(--ms-subtle)', border: '1px solid var(--ms-border)',
            },
          },
            mkDigestRow(L('任务目标 (Goal)', 'Goal'), String(m?.goal || '')),
            mkDigestRow(
              L('工作目录 (Worktree)', 'Worktree'),
              String(m?.worktreePath || resolveActiveWorkspacePath(cid) || '-'),
              m?.autoProvisionWorktree
                ? h('span', { className: 'agy-ms-remote-pill', 'data-tone': 'ok', 'data-mission-auto-wt': '1', style: { alignSelf: 'flex-start', marginTop: '4px' } }, L('点火时自动创建隔离工作树', 'Auto-provisions isolated linked worktree on Arm'))
                : null
            ),
            mkDigestRow(
              L('推荐执行引擎 (Engine)', 'Recommended Engine'),
              `${m?.engine === 'codex' ? 'Astra 实时监管 (Codex)' : '宿主对话 (Host Chat)'}${engineRec?.reasonText ? ` · ${engineRec.reasonText}` : ''}`,
              h('span', { 'data-mission-engine-rec': '1', 'data-engine': m?.engine || 'host', style: { display: 'none' } }, m?.engine || 'host')
            ),
            mkDigestRow(L('授权文件白名单 (Owned Files)', 'Owned Files'), Array.isArray(m?.ownedFiles) && m.ownedFiles.length ? m.ownedFiles.join(', ') : '-'),
            mkDigestRow(L('🔒 只读测试锁 (Read-Only Tests)', '🔒 Read-Only Tests'), Array.isArray(m?.readOnlyTestPaths) && m.readOnlyTestPaths.length ? m.readOnlyTestPaths.join(', ') : L('无', 'None')),
            mkDigestRow(
              L('预算与波次上限 (Budget & Sprints)', 'Budget & Sprints'),
              `${clampSprints(m?.maxSprints)} ${L('波', 'sprints')}${m?.engine === 'codex' ? ` · ${clampSprintTokens(m?.maxSprintTokens).toLocaleString()} ${L('有效 tok/波', 'effective tok/sprint')}` : ''}`
            ),
            mkDigestRow(L('验收命令 (Verify Command)', 'Verify Command'), h('span', { style: { fontFamily: 'var(--agy-font-mono)', fontSize: '12px' } }, String(m?.verifyCommand || '')))
          ),
          hasContextPacket
            ? h('div', {
                'data-mission-context-packet': '1',
                style: {
                  display: 'flex', flexDirection: 'column', gap: '4px',
                  padding: 'var(--agy-space-2) var(--agy-space-3)', borderRadius: 'var(--agy-radius-lg)',
                  background: 'var(--ms-subtle)', border: '1px solid var(--ms-border)', fontSize: '12px', color: 'var(--ms-fg)',
                },
              },
                h('div', { className: 'agy-ms-row-desc', style: { fontWeight: '600', margin: '0' } }, L('交接上下文包 (Context Packet)', 'Handoff Context Packet')),
                cp.planSummary ? h('div', null, `${L('方案', 'Plan')}: ${cp.planSummary}`) : null,
                cp.decisions?.length ? h('div', null, `${L('已锁定决策', 'Decisions')}: ${cp.decisions.join(' · ')}`) : null,
                cp.rejectedOptions?.length ? h('div', null, `${L('已排除方案', 'Rejected')}: ${cp.rejectedOptions.join(' · ')}`) : null,
                cp.constraints?.length ? h('div', null, `${L('约束条件', 'Constraints')}: ${cp.constraints.join(' · ')}`) : null,
                cp.acceptanceCriteria?.length ? h('div', null, `${L('验收标准', 'Acceptance')}: ${cp.acceptanceCriteria.join(' · ')}`) : null
              )
            : null,
          h('div', { className: 'agy-ms-tools', style: { padding: 'var(--agy-space-1) 0 0', flexWrap: 'wrap' } },
            h('button', {
              type: 'button', className: 'agy-ms-btn is-primary', 'data-mission-action': 'arm', disabled: lockProposalArm, style: btnStyle,
              onClick: () => void act(cid, () => desktopRpc.mission.contract.arm({
                cid,
                expectedRevision: m.revision,
                ...(baselineTier === 'already_green' ? { confirmAlreadyGreen: true } : {}),
              }), L('已在桌面点火启动', 'Mission armed')),
            }, '桌面点火执行 (Arm Mission)'),
            h('button', {
              type: 'button', className: 'agy-ms-btn', 'data-mission-action': 'edit-details', disabled: busy, style: btnStyle,
              onClick: () => { syncForm(cid, m, true); editDetailsMode = true; render(); },
            }, '编辑详情 (Edit Details)'),
            h('button', {
              type: 'button', className: 'agy-ms-btn', 'data-mission-action': 'dismiss-proposal', disabled: busy, style: btnStyle,
              onClick: () => void act(cid, async () => {
                const res = await desktopRpc.mission.proposal.dismiss({ cid, expectedRevision: m.revision });
                if (res?.ok !== false) closePopover();
                return res;
              }, L('已忽略提案', 'Proposal dismissed')),
            }, '忽略提案 (Dismiss)')
          )
        )
      : null;

    const editableFormBody = !isProposalCard
      ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 'var(--agy-space-2)' } },
          h('div', { className: 'agy-ms-field', style: { padding: '0', gap: 'var(--agy-space-1)', borderTop: 'none' } },
            h('div', { className: 'agy-ms-row-title' }, L('执行引擎 (Execution Engine)', 'Execution Engine')),
            h('div', { className: 'agy-ms-seg is-wrap', role: 'radiogroup', 'aria-label': 'Execution Engine' },
              mkEngineBtn('host', '宿主对话 (Host Chat)'),
              mkEngineBtn('codex', 'Astra 实时监管 (Codex App-Server)')
            )
          ),
          isCodexForm
            ? h('label', {
                style: {
                  display: 'flex', alignItems: 'center', gap: 'var(--agy-space-2)', minHeight: '32px',
                  cursor: !editable || busy ? 'default' : 'pointer', color: 'var(--ms-fg)', fontSize: '12.5px', lineHeight: '1.35',
                },
              },
                h('input', {
                  type: 'checkbox', 'data-mission-field': 'allowPersistent', checked: Boolean(form.allowPersistent), disabled: !editable || busy,
                  style: { width: '16px', height: '16px', flexShrink: '0', accentColor: 'var(--ms-accent)' },
                  onChange: (ev) => { form.allowPersistent = Boolean(ev.target.checked); },
                }),
                h('span', null, '受控 Persistent 长推理 (仅限签名预算信封内 / Controlled Persistent)')
              )
            : null,
          mkField('目标 (Goal)', 'goal', 'textarea', { rows: '2', style: { resize: 'vertical', minHeight: '46px', padding: '6px 10px' } }),
          mkField('验收命令 (Verify Command, e.g. npm test)', 'verifyCommand', 'input', { type: 'text', placeholder: 'npm test' }),
          mkField('授权文件白名单 (Owned Files, comma-separated)', 'ownedFiles', 'input', { type: 'text', placeholder: 'src/feature.mjs' }),
          mkField('只读测试锁 (Read-Only Test Paths, optional)', 'readOnlyTestPaths', 'input', { type: 'text', placeholder: 'test/feature.test.mjs' }),
          mkField('交接上下文摘要 (Plan Summary, optional)', 'planSummary', 'textarea', { rows: '2', style: { resize: 'vertical', minHeight: '44px', padding: '6px 10px' }, placeholder: L('跨波次 / 压缩后持续携带的方案摘要', 'Distilled plan summary carried across sprints') }),
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 'var(--agy-space-3)' } },
            mkField('最大冲刺波次 (Max Sprints 1–24)', 'maxSprints', 'input', { type: 'number', min: '1', max: '24', style: { maxWidth: '112px' } }, { flex: '0 1 auto' }),
            isCodexForm
              ? mkField('单波有效 Token 上限 / Sprint Effective Cap', 'maxSprintTokens', 'input', { type: 'number', min: '10000', max: '100000000', step: '100000', style: { maxWidth: '180px' } }, { flex: '1 1 200px' })
              : null
          ),
          baselineTier === 'already_green' && st !== 'PROPOSED'
            ? h('label', {
                style: {
                  display: 'flex', alignItems: 'center', gap: 'var(--agy-space-2)', minHeight: '32px',
                  cursor: busy ? 'default' : 'pointer', color: 'var(--ms-fg)', fontSize: '12.5px',
                },
              },
                h('input', {
                  type: 'checkbox', 'data-mission-confirm-green': '1', checked: Boolean(confirmAlreadyGreen), disabled: busy,
                  style: { width: '16px', height: '16px', flexShrink: '0', accentColor: 'var(--ms-accent)' },
                  onChange: (ev) => { confirmAlreadyGreen = Boolean(ev.target.checked); render(); },
                }),
                h('span', null, L('基线已全绿，确认以受限波次（≤ 2）继续点火', 'Confirm arming on an already-green baseline (≤ 2 sprints)'))
              )
            : null,
          h('div', { className: 'agy-ms-tools', style: { padding: 'var(--agy-space-1) 0 0', flexWrap: 'wrap' } },
            st === 'PROPOSED'
              ? h('button', {
                  type: 'button', className: 'agy-ms-btn', 'data-mission-action': 'back-proposal', disabled: busy, style: btnStyle,
                  onClick: () => { editDetailsMode = false; render(); },
                }, '返回确认卡片 (Back)')
              : null,
            h('button', {
              type: 'button', className: 'agy-ms-btn', 'data-mission-action': 'draft', disabled: lockArm, style: btnStyle,
              onClick: () => void act(cid, async () => {
                if (st === 'PROPOSED') {
                  const p = await desktopRpc.mission.contract.propose(draftPayload(cid, m));
                  if (p?.ok !== false) editDetailsMode = false;
                  return p;
                }
                return desktopRpc.mission.contract.draft(draftPayload(cid, m));
              }, st === 'PROPOSED' ? L('提案已更新并重检基线', 'Proposal re-probed') : L('草稿已保存', 'Draft saved')),
            }, st === 'PROPOSED' ? '保存并重检 (Re-Probe)' : '保存草稿 (Draft)'),
            h('button', {
              type: 'button', className: 'agy-ms-btn is-primary', 'data-mission-action': 'arm', disabled: lockArm, style: btnStyle,
              onClick: () => void act(cid, async () => {
                if (st === 'PROPOSED') {
                  const p = await desktopRpc.mission.contract.propose(draftPayload(cid, m));
                  if (!p || p.ok === false) return p;
                  const nextTier = String(p.mission?.baseline?.tier || '').toLowerCase();
                  if (nextTier === 'zero_tests' || (nextTier === 'already_green' && !confirmAlreadyGreen)) {
                    editDetailsMode = false;
                    return { ok: true, mission: p.mission, _needsReview: true };
                  }
                  return desktopRpc.mission.contract.arm({
                    cid,
                    ...(p.mission?.revision != null ? { expectedRevision: p.mission.revision } : {}),
                    ...(nextTier === 'already_green' ? { confirmAlreadyGreen: true } : {}),
                  });
                }
                const d = await desktopRpc.mission.contract.draft(draftPayload(cid, m));
                return !d || d.ok === false ? d : desktopRpc.mission.contract.arm({
                  cid,
                  ...(d.mission?.revision != null ? { expectedRevision: d.mission.revision } : {}),
                  ...(baselineTier === 'already_green' && confirmAlreadyGreen ? { confirmAlreadyGreen: true } : {}),
                });
              }, (res) => (res?._needsReview
                ? L('已重新校验基线，请在确认卡片核对后点火', 'Baseline re-probed — review banner before arming')
                : L('已在桌面点火启动', 'Mission armed'))),
            }, '桌面点火启动 (Arm Mission)')
          )
        )
      : null;

    const card = h(
      'div',
      {
        className: 'agy-ms-card', 'data-ms-root': '1', role: 'dialog', 'aria-modal': 'true',
        'aria-label': '∞ 持续任务契约 / Continuous Mission',
        style: {
          width: 'min(520px, calc(100vw - 32px))', maxHeight: 'min(90vh, 800px)', overflowY: 'auto',
          padding: 'var(--agy-space-4)', borderRadius: 'var(--agy-radius-2xl)', boxShadow: 'var(--agy-shadow-lg)',
          display: 'flex', flexDirection: 'column', gap: 'var(--agy-space-2)',
        },
      },
      h('div', { className: 'agy-ms-header' },
        h('div', { className: 'agy-ms-header-left', style: { flexWrap: 'wrap' } },
          h('strong', { className: 'agy-ms-title', style: { whiteSpace: 'normal' } }, '∞ 持续任务契约 / Continuous Mission'),
          h('span', { className: 'agy-ms-remote-pill', 'data-tone': statusTone(st), 'data-mission-status': badge }, h('span', { className: 'agy-ms-remote-dot' }), badge),
          h('span', { className: 'agy-ms-row-desc', 'data-mission-sprint-counter': '1', style: { fontFamily: 'var(--agy-font-mono)' } }, `Sprint ${Number(m?.currentSprint || 0)}/${clampSprints(m?.maxSprints ?? form.maxSprints)}`)
        ),
        h('button', {
          type: 'button', className: 'agy-ms-close', 'data-mission-action': 'close', 'aria-label': L('关闭', 'Close'),
          style: { minWidth: '32px', minHeight: '32px', width: '32px', height: '32px', fontSize: '18px' }, onClick: closePopover,
        }, '×')
      ),
      statusLine('warn', 'data-mission-no-cid', !cid ? L('请先打开具体对话后再配置或点火持续任务。', 'Open a conversation first to draft or arm a mission.') : ''),
      statusLine(paused ? 'warn' : 'err', 'data-mission-reason', m?.tripReason || m?.pauseReason ? `${st}: ${m.tripReason || m.pauseReason}` : ''),
      statusLine('warn', 'data-mission-solo-warn', isSolo ? L('当前为「专注 (Solo)」档位，持续任务点火已禁用；请切换至「护航」或「并行」。', 'Disabled in Solo profile — switch to Guarded or Fleet to draft & arm.') : ''),
      showBudget
        ? h('div', {
            'data-mission-budget-bar': '1', 'data-tone': barTone,
            style: {
              display: 'flex', flexDirection: 'column', gap: 'var(--agy-space-1)',
              padding: 'var(--agy-space-2) var(--agy-space-3)', borderRadius: 'var(--agy-radius-lg)',
              background: 'var(--ms-subtle)', border: '1px solid var(--ms-border)',
            },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 'var(--agy-space-2)' } },
              h('span', { className: 'agy-ms-row-desc', style: { margin: '0', fontWeight: '600', color: 'var(--ms-fg)' } }, L('单波 Token 实时预算', 'Live Sprint Token Budget')),
              h('span', {
                className: 'agy-ms-row-desc', 'data-mission-budget-text': '1',
                style: { margin: '0', fontFamily: 'var(--agy-font-mono)', color: barTone === 'danger' ? 'var(--ms-danger)' : barTone === 'warn' ? 'var(--ms-warn)' : 'var(--ms-fg)' },
              }, cachedTokens > 0
                ? `${effectiveTokens.toLocaleString()} / ${cap.toLocaleString()} tok (${pct}% · +${cachedTokens.toLocaleString()} cached)`
                : `${totalTokens.toLocaleString()} / ${cap.toLocaleString()} tok (${pct}%)`)
            ),
            h('div', { className: 'agy-ms-upd-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.min(100, pct)), 'aria-label': 'Sprint token budget' },
              h('div', { className: 'agy-ms-upd-bar-fill', 'data-mission-budget-fill': '1', 'data-tone': barTone, style: { width: `${Math.max(0, Math.min(100, pct))}%`, background: fillColor } })
            ),
            m?.degradedToBoundedExec === true
              ? h('div', { className: 'agy-ms-remote-pill', 'data-tone': 'warn', 'data-mission-degraded': '1', style: { alignSelf: 'flex-start' } }, '已自动降级为有界 exec (禁用 persistent)')
              : null
          )
        : null,
      active
        ? h('div', { 'data-mission-runtime-controls': '1', style: { display: 'flex', flexDirection: 'column', gap: 'var(--agy-space-2)', padding: 'var(--agy-space-2) 0', borderTop: '1px solid var(--ms-border)', borderBottom: '1px solid var(--ms-border)' } },
            h('div', { className: 'agy-ms-input-row' },
              h('input', {
                type: 'text', className: 'agy-ms-input', 'data-mission-field': 'steer', disabled: busy,
                placeholder: liveSteer ? L('输入实时转向指令…', 'Live active-turn steering…') : L('输入下一波转向提示…', 'Next-sprint steering…'),
                value: form.steer, style: { flex: '1 1 auto' }, onInput: (ev) => { form.steer = ev.target.value; },
              }),
              h('button', {
                type: 'button', className: 'agy-ms-btn', 'data-mission-action': 'steer', disabled: busy, style: btnStyle,
                onClick: () => {
                  const text = String(form.steer || '').trim();
                  if (!text) { msg = { tone: 'warn', text: L('请输入转向指令', 'Enter steering text') }; render(); return; }
                  void act(cid, async () => {
                    const r = await desktopRpc.mission.control.steer({ cid, text });
                    if (r?.ok !== false) form.steer = '';
                    return r;
                  }, (res) => (res?.deliveredLive === true || (res?.deliveredLive !== false && liveSteer)
                    ? '已实时送达当前回合 (Delivered live to active turn)'
                    : L('转向已入队', 'Steer queued')));
                },
              }, liveSteer ? '实时转向 (Live Steer)' : '注入下一波转向 (Queue Steer)')
            ),
            h('div', { className: 'agy-ms-tools', style: { padding: '0' } },
              h('button', {
                type: 'button', className: 'agy-ms-btn', 'data-mission-action': 'pause', disabled: busy, style: btnStyle,
                onClick: () => void act(cid, () => desktopRpc.mission.control.pause({ cid, resume: paused }), paused ? L('已恢复', 'Resumed') : L('已暂停', 'Paused')),
              }, paused ? '恢复 (Resume)' : '暂停 (Pause)'),
              h('button', {
                type: 'button', className: 'agy-ms-btn is-danger', 'data-mission-action': 'kill', disabled: busy, style: btnStyle,
                onClick: () => void act(cid, () => desktopRpc.mission.control.kill({ cid }), L('已终止', 'Terminated')),
              }, '终止 (Kill)')
            )
          )
        : null,
      statusLine(msg?.tone || 'muted', 'data-mission-feedback', msg?.text || ''),
      proposalCardBody,
      editableFormBody,
      h('div', { 'data-mission-ledger': '1', style: { display: 'flex', flexDirection: 'column', gap: 'var(--agy-space-1)', paddingTop: 'var(--agy-space-2)', borderTop: '1px solid var(--ms-border)' } },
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
    editDetailsMode = false;
    confirmAlreadyGreen = false;
    msg = null;
    setKeyWatch(true);
    render();
    if (next) void refreshStatus(next, { force: true });
    return true;
  }

  function closePopover() {
    isOpen = false;
    editDetailsMode = false;
    confirmAlreadyGreen = false;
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
      if (cid) {
        ensurePollTimer();
        void refreshStatus(cid);
      }
    } else if (cid) {
      ensurePollTimer();
      if (!cache.has(cid)) void refreshStatus(cid);
    }
    return false;
  };
  const sync = () => (disposed ? false : write(null, read(null)));

  const api = { open: (c) => openPopover(c), close: () => closePopover() };
  if (typeof window !== 'undefined') window.__agyMissionPopover = api;

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    closePopover();
    offPrefs?.();
    cache.clear();
    form = null;
    if (typeof window !== 'undefined' && window.__agyMissionPopover === api) delete window.__agyMissionPopover;
  }

  return { topics: ['route', 'composer', 'prefs'], read, write, sync, dispose, refreshStatus, dismissProposal, getSignal, openPopover, closePopover, isOpen: () => isOpen };
}
