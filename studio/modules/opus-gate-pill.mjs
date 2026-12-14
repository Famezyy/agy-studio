/**
 * Headless MAGA Review Gate Controller:
 * - Single-observer MagaKernel citizen supplying active review status, pending proposals,
 *   and live per-pool quota state to `#agy-autonomy-pill` (Opus High, Carbon & Codex CLI).
 */
import {
  createDismissedStore,
  createGenerationRpcGuard,
  createTimerBag,
  extractWorkspaceRootFromSummary,
  findAgentHandleSubmit,
  findComposerSendButton,
  getMainComposerBox,
  insertComposerText,
  isComposerEditorEmpty,
} from '../core/composer-dom.mjs';
import { findLiveTrajectoryStore, getActiveRouteCid, isComposerRunning, isConversationBusy, isZhUi, L } from '../core/env.mjs';
import { bindWindowEvent, createSignalEmitter, dispatchWindowCustomEvent } from '../core/ui-helpers.mjs';
import { desktopRpc } from '../shared/rpc-client.mjs';
import { dispatchNativeBoostSlash, hasNativeBoostSlashCommand } from './boost-escalate-card.mjs';

export const REVIEWER_META = Object.freeze({
  opus: Object.freeze({
    key: 'opus',
    modelId: 'claude-opus-5-5-high',
    workerName: 'review-opus',
    label: 'Claude Opus 5.5 (High)',
    shortLabel: 'Opus High',
    pool: 'claude',
    poolLabel: 'Claude',
  }),
  carbon: Object.freeze({
    key: 'carbon',
    modelId: 'gemini-4-carbon-high',
    workerName: 'review-carbon',
    label: 'Gemini 4 Carbon (High)',
    shortLabel: 'Carbon',
    pool: 'gemini',
    poolLabel: 'Gemini',
  }),
  codex: Object.freeze({
    key: 'codex',
    modelId: 'codex-cli',
    workerName: 'codex_review',
    label: 'Codex CLI (Read-Only)',
    shortLabel: 'Codex',
    pool: 'codex',
    poolLabel: 'Codex',
  }),
});

const SPLIT_CODEX_RE = /^(?:risk|debug|diff|release|code_audit)$/;
const SPLIT_OPUS_RE = /^(?:plan|brainstorm|architect|ui-review)$/;
const SPLIT_SUB_RE = /^(?:risk|diff|release|code_audit)$/;
const UI_ONLY_EXT_RE = /\.(?:css|scss|sass|less|styl|tsx|jsx|vue|svelte|html)$/i;

const isCodexAuthoredProp = (prop) => Boolean(prop && (prop.authorOverride === 'codex_authored' || prop.codexAuthored === true));

export function normalizeReviewerModel(raw, fallback = 'opus') {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return s === 'codex' ? 'codex' : s === 'opus' || s === 'carbon' ? 'opus' : fallback === 'codex' ? 'codex' : 'opus';
}

export function normalizeConcreteReviewerModel(raw) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return Object.hasOwn(REVIEWER_META, s) ? s : '';
}

const normConcrete = normalizeConcreteReviewerModel;

export function resolveAlternateReviewerModel(modelKey, prop = null) {
  const cur = normConcrete(modelKey) || 'opus';
  if (cur === 'carbon' || cur === 'codex') return 'opus';
  return isCodexAuthoredProp(prop) ? null : 'codex';
}

export function resolveProposalReviewerModel(cfgRaw, prop = null, kindOverride = '', preferProp = false) {
  const cfg = typeof cfgRaw === 'string' ? cfgRaw.trim().toLowerCase() : '';
  const ko = typeof kindOverride === 'string' ? kindOverride.trim().toLowerCase() : '';
  const pk = String(prop?.kind || '').trim().toLowerCase();
  const sameKind = (!ko || ko === pk) && Boolean(prop);
  const kind = ko || pk || 'review';
  const deadlock = Boolean(sameKind && (prop.codexEscalationRequired === true || Number(prop.consecutiveCodexRevises || 0) >= 2));
  const uiOnlyRisk = Boolean(
    sameKind &&
    kind === 'risk' &&
    Array.isArray(prop.changedRelPaths) &&
    prop.changedRelPaths.length > 0 &&
    prop.changedRelPaths.every((p) => UI_ONLY_EXT_RE.test(String(p || '').trim()))
  );
  const propModel = sameKind
    ? normConcrete(prop.reviewerModel) || normConcrete(prop.effectiveModel) || normConcrete(prop.model)
    : '';
  if (preferProp && propModel) {
    if (cfg === 'split') {
      if (deadlock || SPLIT_OPUS_RE.test(kind) || uiOnlyRisk) return 'opus';
      if (prop.authorOverride === 'codex_authored') return 'carbon';
      return propModel;
    }
    if (propModel === 'carbon') {
      return !cfg && !SPLIT_OPUS_RE.test(kind) && !deadlock && !uiOnlyRisk ? 'carbon' : 'opus';
    }
    return propModel;
  }
  if (cfg !== 'split') return cfg === 'codex' ? 'codex' : 'opus';
  if (deadlock || SPLIT_OPUS_RE.test(kind) || uiOnlyRisk) return 'opus';
  if (sameKind && prop.authorOverride === 'codex_authored') return 'carbon';
  if (propModel) return propModel;
  const codexAuthored = Boolean(sameKind && isCodexAuthoredProp(prop));
  if (SPLIT_CODEX_RE.test(kind)) return codexAuthored ? 'carbon' : 'codex';
  const sub = String(prop?.auditSubtype || '').trim().toLowerCase();
  if ((!kind || kind === 'review' || kind === 'stop') && SPLIT_SUB_RE.test(sub)) {
    return codexAuthored ? 'carbon' : 'codex';
  }
  return 'opus';
}

export function computeReviewerPoolState(modelKey, quotaState = null, prop = null, prefs = null, zh = isZhUi()) {
  const rawKey = String(modelKey || '').trim().toLowerCase();
  const key = rawKey === 'split'
    ? resolveProposalReviewerModel('split', prop)
    : normConcrete(rawKey) || normalizeReviewerModel(rawKey, 'opus');
  const spec = REVIEWER_META[key] || REVIEWER_META.opus;
  const isCodex = key === 'codex';
  const pool = quotaState?.[spec.pool] || null;
  const inferredPropPool =
    prop?.quotaPool || REVIEWER_META[normConcrete(prop?.reviewerModel || prop?.effectiveModel || prop?.model)]?.pool || 'claude';
  const samePool = Boolean(prop) && inferredPropPool === spec.pool;
  const h5 = (pool?.fiveHourRemainingPct ?? null) ?? (samePool ? prop?.pool5hPct : null) ?? prop?.[`${spec.pool}5hPct`] ?? null;
  const wk = (pool?.weeklyRemainingPct ?? null) ?? (samePool ? prop?.poolWeeklyPct : null) ?? prop?.[`${spec.pool}WeeklyPct`] ?? null;
  const p = isCodex ? null : (prefs || {});
  const quotaBlocked =
    h5 !== null || wk !== null
      ? isCodex
        ? (h5 !== null && Number(h5) <= 0) || (wk !== null && Number(wk) <= 0)
        : (h5 !== null && Number(h5) < Number(p.opusGateMinQuota5hPct ?? 20)) || (wk !== null && Number(wk) < Number(p.opusGateMinQuotaWeeklyPct ?? 15))
      : samePool && Boolean(prop?.quotaBlocked);
  const parts = [];
  if (h5 != null) parts.push(`5h ${Math.round(h5)}%`);
  if (wk != null) parts.push(`${zh ? '周' : 'Wk'} ${Math.round(wk)}%`);
  return {
    spec,
    fiveHourPct: h5,
    weeklyPct: wk,
    quotaBlocked,
    quotaText: parts.length ? `${spec.poolLabel} ${parts.join(' · ')}` : isCodex ? 'Codex CLI' : spec.shortLabel,
  };
}

const KIND_COPY = {
  debug: ['连续报错排障', 'Debug Escalation'],
  risk: ['高风险变更', 'High-Risk Diff'],
  stop: ['收尾终审', 'Final Audit'],
  plan: ['方案定型', 'Plan Review'],
};

const ACT_ZH = { merge: '合并', push: '推送', deploy: '部署' };
const REASON_ZH_RULES = [
  [/^Pre-(merge|push|deploy) high-risk changes \((.+)\)$/i, (m) => `${ACT_ZH[m[1].toLowerCase()] || m[1]}前涉及高风险文件：${m[2]}`],
  [/^Pre-(merge|push|deploy) review \((\d+) files?, (\d+) lines?\)$/i, (m) => `${ACT_ZH[m[1].toLowerCase()] || m[1]}前待审 · ${m[2]} 个文件，约 ${m[3]} 行`],
  [/^Plan artifact pending review before coding \((.+)\)$/i, (m) => `方案文档待确认：${m[1]}`],
  [/^Substantial workspace diff \((\d+) files?, (\d+) lines?\)$/i, (m) => `工作区较大改动 · ${m[1]} 个文件，约 ${m[2]} 行`],
  [/^High-risk file changes \((.+)\)$/i, (m) => `涉及高风险文件：${m[1]}`],
  [/^Consecutive command failures \((\d+)\)$/i, (m) => `命令连续失败 ${m[1]} 次`],
  [/^Plan finalized via exit_plan_mode$/i, () => '执行计划已定型'],
  [/^Plan artifact updated \((.+)\)$/i, (m) => `方案文档已更新：${m[1]}`],
  [/^Plan artifact ready for review$/i, () => '方案已就绪'],
];

export function createOpusGatePillRuntime({ studioPrefs, openSubagent, isSubagentOpen, onStateChange, onManualTrigger } = {}) {
  let disposed = false;
  let prevCid = '';
  let prevBusy = null;
  let lastQuotaState = null;
  const statusGuard = createGenerationRpcGuard({ maxSize: 48 });
  const timers = createTimerBag(() => disposed);
  const dismissed = createDismissedStore('agy_studio_opus_gate_dismissed_v1', 120);
  let boostBriefCache = { key: '', cid: '', brief: '', loading: false, error: '', ts: 0 };
  let manualTriggerHandler = typeof onManualTrigger === 'function' ? onManualTrigger : null;

  const cacheKeyForCid = (cid) => (typeof cid === 'string' ? cid : '') || '__global__';
  const getCachedEntry = (cid) => statusGuard.get(cacheKeyForCid(cid));

  function fmtCompactTok(n) {
    const v = Number(n || 0);
    if (!Number.isFinite(v) || v <= 0) return '';
    if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 10e6 ? 0 : 1).replace(/\.0$/, '')}M`;
    return v >= 1e3 ? `${(v / 1e3).toFixed(1)}k` : String(Math.round(v));
  }

  const getMode = () => {
    const m = studioPrefs?.get?.()?.opusGateMode;
    return m === 'off' || m === 'semi' || m === 'auto' ? m : 'semi';
  };
  const isEnabled = () => getMode() !== 'off';
  const getCfgModel = () => {
    const s = String(studioPrefs?.get?.()?.opusGateModel || '').trim().toLowerCase();
    return s === 'codex' || s === 'split' ? s : 'opus';
  };
  const getDefaultReviewerModel = () => normalizeReviewerModel(studioPrefs?.get?.()?.opusGateModel, 'opus');
  const proposalKey = (cid, prop) => (cid && prop ? `${cid}:${prop.kind || 'review'}:${prop.diffHash || prop.ts || 0}` : '');

  function computeSignalSig(sig) {
    if (!sig) return '';
    const ar = sig.activeReview;
    const prop = sig.proposal;
    const qs = sig.quotaState;
    const arSig = ar ? `${ar.id}|${ar.model}|${ar.calls}|${ar.outTok}|${ar.linkedOpen ? 1 : 0}` : '';
    const propSig = prop
      ? `${prop.key}|${prop.kind}|${prop.recommendBoost ? 1 : 0}|${prop.quotaBlocked ? 1 : 0}|${prop.quotaText}|${prop.model}|${prop.authorOverride || ''}|${prop.gemini5hPct ?? ''}/${prop.geminiWeeklyPct ?? ''}`
      : '';
    const qSig = qs
      ? `${qs.claude?.fiveHourRemainingPct ?? ''}/${qs.claude?.weeklyRemainingPct ?? ''}|${qs.gemini?.fiveHourRemainingPct ?? ''}/${qs.gemini?.weeklyRemainingPct ?? ''}|${qs.codex?.fiveHourRemainingPct ?? ''}/${qs.codex?.weeklyRemainingPct ?? ''}`
      : '';
    return `${sig.enabled ? 1 : 0}|${sig.mode}|${sig.cid}|${sig.configuredModel || sig.defaultModel}|${sig.defaultModel}|${sig.boostAvailable ? 1 : 0}|${arSig}|${propSig}|${qSig}|${isZhUi() ? 'zh' : 'en'}`;
  }

  const { emit: emitChange, syncSig } = createSignalEmitter({
    isDisposed: () => disposed,
    computeSig: () => computeSignalSig(getSignal()),
    onStateChange,
  });

  function resolveActiveDirPath() {
    const cid = getActiveRouteCid();
    return cid ? extractWorkspaceRootFromSummary(findLiveTrajectoryStore()?.getState?.()?.trajectorySummaries?.summaries?.[cid]) : '';
  }

  function submitPromptIntoBox(box, promptText) {
    const prompt = String(promptText || '').trim();
    if (!box || !prompt) return false;
    const handleSubmit = findAgentHandleSubmit(box);
    if (handleSubmit) {
      try {
        Promise.resolve(handleSubmit([{ chunk: { case: 'text', value: prompt } }], [], () => {})).catch(() => {});
        return true;
      } catch {}
    }
    if (!insertComposerText(box, prompt)) return false;
    timers.after(() => findComposerSendButton(box)?.click(), 60);
    return true;
  }

  function findActiveReviewChild(cid = getActiveRouteCid()) {
    const m = typeof window === 'object' ? window.__ag_last_metrics : null;
    if (!cid || !m || (m.cascadeId && m.cascadeId !== cid)) return null;
    const raw = Array.isArray(m?.stats?.children) ? m.stats.children : [];
    for (let i = raw.length - 1; i >= 0; i--) {
      const ch = raw[i];
      if (!ch?.id || ch.running !== true || ch.killed) continue;
      const rawName = String(ch.agentName || ch.role || ch.title || '').trim();
      if (!/(?:^|[\s@_-])(?:opus|carbon|codex|review)(?:[\s_-]|$)/i.test(rawName)) continue;
      const detectModel = (s) =>
        /carbon/i.test(s) ? 'carbon' : /codex/i.test(s) ? 'codex' : /opus|claude/i.test(s) ? 'opus' : '';
      const idHint = `${ch.agentName || ''} ${ch.role || ''} ${ch.modelName || ''} ${ch.model || ''}`.trim() || rawName;
      const model = detectModel(idHint) || detectModel(rawName) || getDefaultReviewerModel();
      const shortLabel = model === 'codex' ? 'Codex' : model === 'carbon' ? 'Carbon' : 'Opus';
      const calls = Number(ch.calls || 0);
      const outTok = Number(ch.outTok || 0);
      const linkedOpen = Boolean(typeof isSubagentOpen === 'function' && isSubagentOpen(ch.id));
      const tipParts = [rawName || REVIEWER_META[model]?.workerName || 'review-opus'];
      if (calls > 0) tipParts.push(L(`${calls} 次调用`, `${calls} calls`));
      const tokText = outTok > 0 ? fmtCompactTok(outTok) : '';
      if (tokText) tipParts.push(`${tokText} tok`);
      tipParts.push(linkedOpen ? L('点击收起审查侧栏', 'Click to close reviewer panel') : L('点击查看审查子代理进度', 'Click to view active reviewer'));
      return { id: ch.id, label: rawName, shortLabel, model, calls, outTok, linkedOpen, tip: tipParts.join(' · ') };
    }
    return null;
  }

  const kindLabel = (kind) => L(...(KIND_COPY[kind] || ['手动把关', 'On-Demand Check']));

  function formatReason(rawReason) {
    const raw = String(rawReason || '').trim();
    if (!raw) return L('对当前工作区发起只读审查', 'Run a focused read-only review');
    if (!isZhUi()) return raw;
    for (const [re, fmt] of REASON_ZH_RULES) {
      const m = raw.match(re);
      if (m) return fmt(m);
    }
    return raw;
  }

  function computeLivePoolState(modelKey, quotaState = getCachedEntry(getActiveRouteCid())?.data?.quotaState || lastQuotaState || null, prop = null) {
    return computeReviewerPoolState(modelKey, quotaState, prop, studioPrefs?.get?.() || {}, isZhUi());
  }

  const dispatchDecisionStateChanged = (action, cid = '') =>
    dispatchWindowCustomEvent('agy:decision-state-changed', { source: 'opus-gate-pill', action, cid: cid || '' });

  function dismissCurrent(cid = getActiveRouteCid(), propArg = null) {
    const cacheKey = cacheKeyForCid(cid);
    const curEntry = statusGuard.get(cacheKey);
    const prop = propArg || curEntry?.data?.proposal || null;
    if (!cid || !prop) return false;
    const key = proposalKey(cid, prop);
    const hadDismissed = Boolean(key && dismissed.has(key));
    if (key) dismissed.mark(key);
    const prevProposal = curEntry?.data?.proposal || null;
    statusGuard.patch(cacheKey, (cur) => (cur.data ? { ...cur, data: { ...cur.data, proposal: null } } : null));
    if (desktopRpc.isAvailable()) {
      const diffHash = typeof prop?.diffHash === 'string' ? prop.diffHash : '';
      const ts = Number(prop?.ts || prop?.createdAt || 0);
      desktopRpc.opus.proposal
        .dismiss({ cascadeId: cid, diffHash, ts, strictCas: Boolean(diffHash || ts > 0) })
        .then((res) => {
          if (disposed) return;
          if (!res?.ok) {
            if (key && !hadDismissed) { dismissed.delete(key); dismissed.persist(); }
            statusGuard.patch(cacheKey, (cur) => (cur.data && !cur.data.proposal && prevProposal ? { ...cur, data: { ...cur.data, proposal: prevProposal } } : null));
            emitChange(true);
            fetchStatus(cid, { force: true });
            return;
          }
          if (res.matched === false && res.currentPresent) fetchStatus(cid, { force: true });
          dispatchDecisionStateChanged('dismiss-review', cid);
        });
    } else {
      dispatchDecisionStateChanged('dismiss-review', cid);
    }
    emitChange();
    return true;
  }

  async function runReview(kind = 'review', modelOverride = null) {
    const cid = getActiveRouteCid();
    const curProp = getCachedEntry(cid)?.data?.proposal || null;
    const box = getMainComposerBox();
    if (!box || !desktopRpc.isAvailable()) return false;
    const configuredModel = getCfgModel();
    const concreteOverride = normConcrete(modelOverride);
    const sameKindProp = curProp && (!kind || kind === 'review' || kind === curProp.kind) ? curProp : null;
    let resolvedModel =
      concreteOverride ||
      (configuredModel === 'split'
        ? resolveProposalReviewerModel('split', curProp, kind && kind !== 'review' ? kind : '')
        : getDefaultReviewerModel());
    if (configuredModel === 'split' && resolvedModel === 'codex' && isCodexAuthoredProp(sameKindProp)) {
      resolvedModel = 'carbon';
    }
    const res = await desktopRpc.opus.handoff.build({
      cascadeId: cid,
      dirPath: resolveActiveDirPath(),
      kind: kind || curProp?.kind || 'review',
      model: resolvedModel,
      ...(sameKindProp?.authorOverride === 'codex_authored' ? { authorOverride: 'codex_authored' } : {}),
    });
    if (disposed || !res?.ok || !res.swarmPrompt) return false;
    const ok = submitPromptIntoBox(box, res.swarmPrompt);
    if (ok && cid) {
      if (curProp) dismissCurrent(cid, curProp);
      else dispatchDecisionStateChanged('run-review', cid);
    }
    return ok;
  }

  async function fetchBoostBrief(cid = getActiveRouteCid(), { force = false } = {}) {
    if (disposed || !cid || !desktopRpc.isAvailable()) return null;
    const curProp = getCachedEntry(cid)?.data?.proposal || null;
    const cacheKey = `${cid}:${curProp?.diffHash || curProp?.ts || 0}`;
    if (!force && boostBriefCache.key === cacheKey && (boostBriefCache.loading || boostBriefCache.brief)) return boostBriefCache;
    boostBriefCache = { key: cacheKey, cid, brief: '', loading: true, error: '', ts: Date.now() };
    const res = await desktopRpc.opus.boostHandoff.build({
      cascadeId: cid,
      dirPath: resolveActiveDirPath(),
      errorSig: curProp?.errorSig || curProp?.lastErrorSig || '',
      errorSigCount: curProp?.errorSigCount || curProp?.consecutiveErrors || 0,
    });
    if (disposed || boostBriefCache.key !== cacheKey) return null;
    boostBriefCache = { key: cacheKey, cid, brief: res?.ok && res.brief ? res.brief : '', loading: false, error: '', ts: Date.now() };
    if (!disposed) emitChange(true);
    return boostBriefCache;
  }

  async function runBoost(cidArg = getActiveRouteCid(), customBrief = '') {
    const cid = cidArg || getActiveRouteCid();
    const box = getMainComposerBox();
    if (!cid || !box || !hasNativeBoostSlashCommand(box)) return false;
    const curProp = getCachedEntry(cid)?.data?.proposal || null;
    let brief = String(customBrief || '').trim();
    if (!brief) {
      const cacheKey = `${cid}:${curProp?.diffHash || curProp?.ts || 0}`;
      if (boostBriefCache.key === cacheKey && boostBriefCache.brief) brief = boostBriefCache.brief;
      else if (desktopRpc.isAvailable()) {
        const res = await desktopRpc.opus.boostHandoff.build({ cascadeId: cid, dirPath: resolveActiveDirPath() });
        if (disposed) return false;
        if (res?.ok && res.brief) brief = res.brief;
      }
    }
    if (!brief) brief = `Investigate and fix this persistent failure: ${curProp?.errorSig || curProp?.lastErrorSig || curProp?.reason || 'persistent failure'}`;
    const ok = dispatchNativeBoostSlash(box, brief);
    if (ok) {
      if (curProp) dismissCurrent(cid, curProp);
      else dispatchDecisionStateChanged('run-boost', cid);
    }
    return ok;
  }

  function openActiveReview(cid = getActiveRouteCid()) {
    const liveRev = findActiveReviewChild(cid);
    if (!liveRev || typeof openSubagent !== 'function') return false;
    openSubagent(liveRev.id, liveRev.label);
    return true;
  }

  function openManualMenu(kind = 'manual') {
    if (disposed) return;
    fetchStatus(getActiveRouteCid() || '', { force: false });
    manualTriggerHandler?.({ kind, section: 'review' });
  }
  if (typeof window === 'object' && window) window.__agyOpusGateTrigger = openManualMenu;

  function fetchStatus(cid = '', { force = false } = {}) {
    if (disposed || !desktopRpc.isAvailable()) return;
    const normCid = typeof cid === 'string' ? cid : '';
    const cacheKey = normCid || '__global__';
    const myGen = statusGuard.begin(cacheKey, { force, ttlMs: normCid ? 4000 : 15000, extra: { key: cacheKey, cid: normCid } });
    if (!myGen) return;
    desktopRpc.opus.status
      .get({ cascadeId: normCid })
      .then((res) => {
        if (disposed || !statusGuard.isCurrent(cacheKey, myGen) || !res?.ok) return;
        if (res.quotaState) lastQuotaState = res.quotaState;
        statusGuard.finish(cacheKey, myGen, { ok: true, data: res });
      })
      .catch(() => {})
      .finally(() => {
        if (statusGuard.isCurrent(cacheKey, myGen) && statusGuard.get(cacheKey)?.inFlight) statusGuard.patch(cacheKey, { inFlight: false });
        if (!disposed) emitChange();
      });
  }

  function getSignal(cidArg = getActiveRouteCid(), plan = null) {
    const mode = getMode();
    const enabled = mode !== 'off';
    const cid = (plan ? plan.cid : cidArg) || '';
    const configuredModel = getCfgModel();
    const defaultModel = getDefaultReviewerModel();
    const entry = cid ? getCachedEntry(cid) : null;
    const quotaState = entry?.data?.quotaState || lastQuotaState;
    const box = plan ? plan.box : getMainComposerBox();
    const rawProp = cid ? entry?.data?.proposal || null : null;
    const base = {
      enabled, mode, cid, configuredModel, defaultModel, boostAvailable: hasNativeBoostSlashCommand(box),
      activeReview: null, proposal: null, boostBrief: null, quotaState,
      computePoolState: (modelKey) => computeLivePoolState(modelKey, quotaState, rawProp),
    };
    if (!cid) return base;

    const activeReview = findActiveReviewChild(cid);
    const running = plan ? plan.running : isComposerRunning();
    const busy = plan && plan.busy !== undefined ? Boolean(plan.busy || running) : isConversationBusy(cid, { isRunning: running });
    const editorEmpty = plan ? plan.editorEmpty : isComposerEditorEmpty(box);
    let proposal = null;
    if (enabled && !activeReview && !busy && editorEmpty && rawProp && !rawProp.dismissed) {
      const key = proposalKey(cid, rawProp);
      if (!dismissed.has(key)) {
        const propModel = resolveProposalReviewerModel(configuredModel, rawProp);
        const live = computeLivePoolState(propModel, quotaState, rawProp);
        const kLbl = kindLabel(rawProp.kind);
        proposal = {
          ...rawProp,
          key,
          kindLabel: kLbl,
          formattedReason: formatReason(rawProp.reason),
          quotaPool: live.spec.pool,
          quotaBlocked: live.quotaBlocked,
          quotaText: live.quotaText,
          reviewerModel: propModel,
          model: propModel,
          alternateReviewerModel: resolveAlternateReviewerModel(propModel, rawProp),
          tip: `${kLbl}: ${rawProp.reason || ''} · ${live.spec.shortLabel} · ${live.quotaText}`,
        };
      }
    }
    const briefKey = proposal ? `${cid}:${proposal.diffHash || proposal.ts || 0}` : '';
    return { ...base, activeReview, proposal, boostBrief: briefKey && boostBriefCache.key === briefKey ? boostBriefCache : null };
  }

  const offStudioPrefs = studioPrefs?.subscribe?.(() => { if (!disposed) emitChange(); });

  function read(snapshot = null) {
    if (disposed) return null;
    const cid = snapshot ? snapshot.cid : getActiveRouteCid();
    const box = snapshot ? snapshot.mainBox : getMainComposerBox();
    const running = snapshot ? snapshot.isRunning : isComposerRunning();
    return {
      enabled: isEnabled(),
      cid,
      box,
      running,
      busy: snapshot ? Boolean(snapshot.isBusy || running) : isConversationBusy(cid, { isRunning: running }),
      editorEmpty: cid ? isComposerEditorEmpty(box) : true,
    };
  }

  function write(snapshot = null, planArg = undefined) {
    if (disposed) return;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    const { cid, running } = plan;
    const busy = plan.busy !== undefined ? Boolean(plan.busy || running) : isConversationBusy(cid, { isRunning: running });
    if (cid !== prevCid) {
      prevCid = cid;
      timers.clear('settle');
      if (cid && !busy) fetchStatus(cid, { force: true });
      else if (!lastQuotaState) fetchStatus('', { force: false });
    } else if (prevBusy === true && !busy && cid) {
      timers.schedule('settle', () => { if (!isConversationBusy(cid) && getActiveRouteCid() === cid) fetchStatus(cid, { force: true }); }, 650);
    } else if (cid && !busy && !getCachedEntry(cid)?.data && !getCachedEntry(cid)?.inFlight) {
      fetchStatus(cid);
    } else if (!cid && !lastQuotaState && !statusGuard.get('__global__')?.inFlight) {
      fetchStatus('', { force: false });
    }
    prevBusy = busy;
    syncSig(computeSignalSig(getSignal(cid, { ...plan, busy })), Boolean(snapshot));
  }

  function sync() { if (!disposed) write(null, read(null)); }
  function setManualTriggerHandler(fn) { manualTriggerHandler = typeof fn === 'function' ? fn : null; }

  const offDecisionChanged = bindWindowEvent('agy:decision-state-changed', (ev) => {
    if (disposed || ev?.detail?.source === 'opus-gate-pill') return;
    const activeCid = getActiveRouteCid();
    const targetCid = typeof ev?.detail?.cid === 'string' ? ev.detail.cid.trim() : '';
    if (targetCid && activeCid && targetCid !== activeCid) return;
    const invalidateCid = targetCid || activeCid;
    if (invalidateCid) statusGuard.delete(cacheKeyForCid(invalidateCid));
    else statusGuard.clear();
    emitChange(true);
    if (activeCid && !isConversationBusy(activeCid)) fetchStatus(activeCid, { force: true });
  });

  function dispose() {
    if (disposed) return;
    disposed = true;
    statusGuard.clear();
    offStudioPrefs?.();
    offDecisionChanged();
    timers.clearAll();
    if (typeof window === 'object' && window.__agyOpusGateTrigger === openManualMenu) window.__agyOpusGateTrigger = null;
  }

  return {
    topics: ['composer', 'route', 'prefs', 'metrics', 'subagent'],
    read, write, sync, dispose, getSignal, fetchStatus, fetchBoostBrief,
    runBoost, runReview, dismissProposal: dismissCurrent, openActiveReview, setManualTriggerHandler,
  };
}
