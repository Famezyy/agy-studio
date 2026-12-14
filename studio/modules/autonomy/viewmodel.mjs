/**
 * Pure priority & view-model resolver for on-demand `#agy-autonomy-pill` and legacy DOM cleanup.
 * Acyclic leaf imported by `studio/modules/autonomy-pill.mjs`.
 */
import { resolveAutonomyProfileState } from '../../shared/prefs-schema.mjs';
import {
  REVIEWER_META,
  computeReviewerPoolState,
  normalizeConcreteReviewerModel,
  normalizeReviewerModel,
  resolveAlternateReviewerModel,
  resolveProposalReviewerModel,
} from '../opus-gate-pill.mjs';

export const AUTONOMY_PILL_ID = 'agy-autonomy-pill';

export const LEGACY_ROW1_NODE_IDS = Object.freeze([
  'agy-resume-pill',
  'agy-opus-gate-pill',
  'agy-opus-gate-menu',
  'agy-auto-compact-pill',
  'agy-anchors-pill',
  'agy-anchors-menu',
  'agy-autonomy-menu',
  'agy-handoff-lineage-bar',
  'agy-ov-digest-card',
]);

export function cleanupLegacyRow1Pills(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc || typeof doc.getElementById !== 'function') return 0;
  let removed = 0;
  for (const id of LEGACY_ROW1_NODE_IDS) {
    const el = doc.getElementById(id);
    if (el) {
      try {
        el.remove();
        removed += 1;
      } catch {}
    }
  }
  return removed;
}

export function getProfileDisplayLabel(profile, isZh = false) {
  if (profile === 'solo') return isZh ? '专注' : 'Solo';
  if (profile === 'fleet') return isZh ? '舰队' : 'Fleet';
  return isZh ? '护航' : 'Guarded';
}

/**
 * Pure priority & presentation resolver for on-demand `#agy-autonomy-pill`.
 * Priority: reviewing > resume > boost > mission_proposal > review > compact > handed_off > handoff > mission > idle (hidden).
 */
export function resolveAutonomyPillViewModel(input = {}) {
  const isZh = Boolean(input.isZh);
  const tr = (zh, en) => (isZh ? zh : en);
  const cid = String(input.cid || '');
  const profileState =
    input.profileState ||
    resolveAutonomyProfileState(input.prefs || { autonomyProfile: input.profile || 'guarded' });
  const profile = profileState.baseProfile || 'guarded';
  const isCustom = Boolean(profileState.isCustom);

  const isBusy = Boolean(input.isBusy || input.isRunning);
  const isHandoffBlocked =
    input.isHandoffBusy !== undefined ? Boolean(input.isHandoffBusy || input.isRunning) : isBusy;
  const activeReview = input.review?.activeReview || null;
  const resumeAvail = Boolean(!isBusy && cid && input.resume?.available);
  const reviewProp = !isBusy && cid && !activeReview ? input.review?.proposal || null : null;
  const compactAvail = Boolean(!isHandoffBlocked && cid && input.compact?.available && input.compact?.request);
  const anchorsAllowed =
    (input.prefs?.anchorsMode || 'semi') !== 'off' &&
    Boolean(input.handoff && input.handoff.enabled !== false);
  const handoffGen = Math.max(0, Number(input.handoff?.compactionCount || 0));
  const handoffTargetCid = String(input.handoff?.handoffTarget?.cid || '');
  const handoffTargetTitle = String(input.handoff?.handoffTarget?.title || '');
  const handedOff = Boolean(cid && anchorsAllowed && input.handoff?.handedOff && handoffTargetCid);
  const handoffRec = Boolean(
    !isHandoffBlocked &&
      cid &&
      anchorsAllowed &&
      input.handoff?.recommended &&
      !input.handoff?.dismissed &&
      !handedOff
  );
  const rawMission = input.mission?.active && input.mission?.mission ? input.mission.mission : null;
  const rawMissionState = rawMission ? String(rawMission.state || 'DRAFTED').toUpperCase() : '';
  const missionProposal =
    cid && rawMission && rawMissionState === 'PROPOSED' ? rawMission : null;

  const readyActionCount =
    (resumeAvail ? 1 : 0) +
    (missionProposal ? 1 : 0) +
    (reviewProp ? 1 : 0) +
    (compactAvail ? 1 : 0) +
    (handedOff ? 1 : 0) +
    (handoffRec ? 1 : 0);

  const configuredReviewerModel = input.prefs?.opusGateModel || input.review?.configuredModel || input.review?.defaultModel || '';
  const defaultReviewerModel = normalizeReviewerModel(input.review?.defaultModel, 'opus');

  const base = {
    cid,
    visible: true,
    profile,
    isCustom,
    badgeText: '',
    canDismiss: false,
    dismissTarget: '',
    reviewing: false,
    reviewerModel: defaultReviewerModel,
    quotaBlocked: false,
    linkedOpen: false,
    readyActionCount,
  };

  if (activeReview) {
    const revModel = normalizeConcreteReviewerModel(activeReview.model) || normalizeReviewerModel(activeReview.model, 'opus');
    const short = revModel === 'codex' ? 'Codex' : revModel === 'carbon' ? 'Carbon' : 'Opus';
    const label = tr(`${short} 审查中`, `${short} Reviewing`);
    return {
      ...base,
      state: 'reviewing',
      tone: 'reviewing',
      icon: '✦',
      iconKind: 'reviewing',
      label,
      tightLabel: short,
      tip: activeReview.tip || label,
      reviewing: true,
      reviewerModel: revModel,
      reviewerLabel: REVIEWER_META[revModel]?.shortLabel || short,
      linkedOpen: Boolean(activeReview.linkedOpen),
    };
  }

  if (resumeAvail) {
    return {
      ...base,
      state: 'resume',
      tone: 'warn',
      icon: '▶',
      iconKind: 'resume',
      label: tr('继续任务', 'Resume'),
      tightLabel: tr('继续', 'Resume'),
      tip: input.resume.tip || tr('检测到未完成任务，点击继续', 'Unfinished task detected — click to resume'),
      canDismiss: true,
      dismissTarget: 'resume',
      dismissPayload: input.resume?.lastIdx ?? null,
    };
  }

  if (reviewProp && reviewProp.recommendBoost && input.review?.boostAvailable) {
    const revModel = resolveProposalReviewerModel(configuredReviewerModel, reviewProp, '', true);
    const spec = REVIEWER_META[revModel] || REVIEWER_META.opus;
    const altModel = resolveAlternateReviewerModel(revModel, reviewProp);
    return {
      ...base,
      state: 'boost',
      tone: 'warn',
      icon: '⚡',
      iconKind: 'compact',
      label: tr('建议 /boost', 'Try /boost'),
      tightLabel: 'Boost',
      tip: reviewProp.tip || tr('连续报错未解，点击直接运行 /boost', 'Persistent failure — click to run /boost'),
      canDismiss: true,
      dismissTarget: 'review',
      dismissPayload: reviewProp,
      reviewerModel: revModel,
      reviewerLabel: spec.shortLabel,
      alternateReviewerModel: altModel,
    };
  }

  if (missionProposal) {
    const tier = String(missionProposal.baseline?.tier || '').toLowerCase();
    const tone = tier === 'zero_tests' ? 'danger' : tier === 'already_green' ? 'warn' : 'review';
    const badgeText =
      tier === 'zero_tests' ? '0 TEST' : tier === 'already_green' ? 'GREEN' : tier === 'red' ? 'RED' : 'NEW';
    const goalPart = missionProposal.goal ? ` · ${String(missionProposal.goal).slice(0, 48)}` : '';
    const tierTip =
      tier === 'zero_tests'
        ? tr('基线未检测到有效测试（已禁止点火）', 'Baseline has 0 tests (Arm blocked)')
        : tier === 'already_green'
          ? tr('基线已全绿（需二次确认）', 'Baseline already green (confirmation required)')
          : tier === 'red'
            ? tr('红态基线已验证，点击一键桌面点火', 'Red baseline verified — click to review & arm')
            : tr('待点火校验基线，点击核对并启动', 'Pending baseline check — click to review & arm');
    return {
      ...base,
      state: 'mission_proposal',
      tone,
      icon: '∞',
      iconKind: profile,
      badgeText,
      label: tr('∞ 待点火契约', '∞ Mission Ready'),
      tightLabel: '∞',
      tip: `${tierTip}${goalPart}`,
      canDismiss: true,
      dismissTarget: 'mission_proposal',
      dismissPayload: missionProposal.revision ?? null,
    };
  }

  if (reviewProp) {
    const revModel = resolveProposalReviewerModel(configuredReviewerModel, reviewProp, '', true);
    const spec = REVIEWER_META[revModel] || REVIEWER_META.opus;
    const altModel = resolveAlternateReviewerModel(revModel, reviewProp);
    const samePoolProp = !reviewProp.quotaPool || reviewProp.quotaPool === spec.pool;
    const hasPrecomputedPool = samePoolProp && Boolean(reviewProp.quotaText) && reviewProp.quotaBlocked !== undefined;
    const live = hasPrecomputedPool
      ? null
      : computeReviewerPoolState(revModel, input.review?.quotaState || null, reviewProp, input.prefs || null, isZh);
    const quotaBlocked = live ? live.quotaBlocked : Boolean(reviewProp.quotaBlocked);
    const quotaText = (samePoolProp && reviewProp.quotaText) || live?.quotaText || spec.shortLabel;
    const tipParts = [reviewProp.formattedReason || reviewProp.reason || tr('点击发起审查', 'Click to start review'), spec.shortLabel];
    if (quotaText && quotaText !== spec.shortLabel) tipParts.push(quotaText);
    return {
      ...base,
      state: 'review',
      tone: quotaBlocked ? 'danger' : 'review',
      icon: '✦',
      iconKind: 'review',
      label: quotaBlocked ? tr('审查配额紧', 'Review · Low Quota') : tr('请求审查', 'Review'),
      tightLabel: tr('审查', 'Review'),
      tip: reviewProp.tip || tipParts.join(' · '),
      canDismiss: true,
      dismissTarget: 'review',
      dismissPayload: reviewProp,
      reviewerModel: revModel,
      reviewerLabel: spec.shortLabel,
      quotaPool: spec.pool,
      quotaText,
      alternateReviewerModel: altModel,
      quotaBlocked,
    };
  }

  if (compactAvail) {
    const pct = Number(input.compact?.ctxPct || input.compact?.request?.ctxPct || 0);
    return {
      ...base,
      state: 'compact',
      tone: 'compact',
      icon: '⚡',
      iconKind: 'compact',
      label: pct > 0 ? tr(`建议压缩 (${pct}%)`, `Compact (${pct}%)`) : tr('建议压缩', 'Compact'),
      tightLabel: pct > 0 ? `${pct}%` : tr('压缩', 'Compact'),
      tip: input.compact.tip || tr('点击执行 /compact 压缩上下文', 'Click to run /compact'),
      canDismiss: true,
      dismissTarget: 'compact',
      dismissPayload: input.compact?.request || null,
    };
  }

  if (handedOff) {
    const tgtName = handoffTargetTitle || handoffTargetCid.slice(0, 8);
    return {
      ...base,
      state: 'handed_off',
      tone: 'lineage',
      icon: '↪',
      iconKind: 'handed_off',
      label: tr('打开新对话', 'Open new chat'),
      tightLabel: tr('新对话', 'New chat'),
      tip: tr(`本对话已在「${tgtName}」中继续，点击打开`, `Continued in "${tgtName}" — click to open`),
      targetCid: handoffTargetCid,
    };
  }

  if (handoffRec) {
    return {
      ...base,
      state: 'handoff',
      tone: 'warn',
      icon: '⚓',
      iconKind: 'handoff',
      label: tr('在新对话继续', 'Continue in new chat'),
      tightLabel: handoffGen > 0 ? `G${handoffGen}` : tr('新对话', 'New chat'),
      tip: tr(
        `当前对话已压缩 ${handoffGen} 次，点击总结上下文并在新对话继续`,
        `Compacted ${handoffGen} times — click to summarize and continue in a new chat`
      ),
      canDismiss: true,
      dismissTarget: 'handoff',
      dismissPayload: handoffGen,
    };
  }

  if (rawMission && rawMissionState !== 'KILLED' && rawMissionState !== 'DISMISSED') {
    const m = rawMission;
    const mState = rawMissionState;
    const badgeText = `${m.currentSprint || 0}/${m.maxSprints || 4}`;
    const tone =
      mState === 'TRIPPED' || mState === 'STALLED'
        ? 'danger'
        : mState === 'LANDABLE'
          ? 'review'
          : 'compact';
    const stateLabels = {
      DRAFTED: tr('∞ 任务草稿', '∞ Drafted'),
      ARMED: tr('∞ 已点火', '∞ Armed'),
      RUNNING: tr('∞ 持续冲刺', '∞ Mission'),
      RESTING: tr('∞ 波次休整', '∞ Resting'),
      PAUSED: tr('∞ 已暂停', '∞ Paused'),
      STALLED: tr('∞ 停滞熔断', '∞ Stalled'),
      TRIPPED: tr('∞ 护栏熔断', '∞ Tripped'),
      LANDABLE: tr('∞ 验收就绪', '∞ Landable'),
    };
    const label = stateLabels[mState] || tr('∞ 持续任务', '∞ Mission');
    const reasonPart = m.tripReason || m.pauseReason ? ` · ${m.tripReason || m.pauseReason}` : '';
    const goalPart = m.goal ? ` · ${String(m.goal).slice(0, 48)}` : '';
    return {
      ...base,
      state: 'mission',
      tone,
      icon: '∞',
      iconKind: profile,
      badgeText,
      label,
      tightLabel: '∞',
      tip: tr(
        `持续任务 [${mState}] 波次 ${badgeText}${reasonPart}${goalPart}（点击打开任务面板）`,
        `Continuous Mission [${mState}] Sprint ${badgeText}${reasonPart}${goalPart} — click to open`
      ),
    };
  }

  return {
    ...base,
    visible: false,
    state: 'idle',
    tone: 'neutral',
    icon: '',
    iconKind: profile,
    label: '',
    tightLabel: '',
    tip: '',
    readyActionCount: 0,
  };
}
