/**
 * Pure priority & view-model resolver for `#agy-autonomy-pill` and legacy Row-1 pill cleanup.
 * Acyclic leaf imported by `studio/modules/autonomy-pill.mjs` and `studio/modules/autonomy/menu.mjs`.
 */
import { resolveAutonomyProfileState } from '../../shared/prefs-schema.mjs';
import { normalizeReviewerModel, resolveProposalReviewerModel } from '../opus-gate-pill.mjs';

export const AUTONOMY_PILL_ID = 'agy-autonomy-pill';
export const AUTONOMY_MENU_ID = 'agy-autonomy-menu';

export const LEGACY_ROW1_NODE_IDS = Object.freeze([
  'agy-resume-pill',
  'agy-opus-gate-pill',
  'agy-opus-gate-menu',
  'agy-auto-compact-pill',
  'agy-anchors-pill',
  'agy-anchors-menu',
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
 * Pure priority & presentation resolver for `#agy-autonomy-pill`.
 * Priority: reviewing > resume > review > verify_land > compact > handoff (G >= 2) > handed_off > idle.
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
  const verifyLandSig = !isBusy && cid && input.verifyLand?.active ? input.verifyLand : null;
  const compactAvail = Boolean(!isHandoffBlocked && cid && input.compact?.available && input.compact?.request);
  const handoffGen = Math.max(0, Number(input.handoff?.compactionCount || 0));
  const handoffTargetCid = String(input.handoff?.handoffTarget?.cid || '');
  const handoffTargetTitle = String(input.handoff?.handoffTarget?.title || '');
  const handedOff = Boolean(cid && input.handoff?.enabled && input.handoff?.handedOff && handoffTargetCid);
  const handoffRec = Boolean(
    !isHandoffBlocked &&
      cid &&
      input.handoff?.enabled &&
      (input.handoff?.recommended !== undefined ? input.handoff.recommended : handoffGen >= 2) &&
      !handedOff
  );

  const readyActionCount =
    (resumeAvail ? 1 : 0) +
    (reviewProp ? 1 : 0) +
    (verifyLandSig ? 1 : 0) +
    (compactAvail ? 1 : 0) +
    (handoffRec ? 1 : 0);

  const configuredReviewerModel = input.prefs?.opusGateModel || input.review?.configuredModel || input.review?.defaultModel || 'opus';
  const defaultReviewerModel = normalizeReviewerModel(input.review?.defaultModel, 'opus');
  const profileLbl = getProfileDisplayLabel(profile, isZh);
  const customSuffix = isCustom ? (isZh ? ' · 自定义覆盖' : ' · Custom overrides') : '';

  if (activeReview) {
    const revModel = normalizeReviewerModel(activeReview.model, 'opus');
    const short = revModel === 'codex' ? 'Codex' : 'Opus';
    const label = tr(`${short} 审查中`, `${short} Reviewing`);
    return {
      cid,
      state: 'reviewing',
      tone: 'reviewing',
      profile,
      isCustom,
      icon: '✦',
      iconKind: 'reviewing',
      label,
      tightLabel: short,
      badgeText: '',
      tip: activeReview.tip || label,
      canDismiss: false,
      dismissTarget: '',
      reviewing: true,
      reviewerModel: revModel,
      quotaBlocked: false,
      linkedOpen: Boolean(activeReview.linkedOpen),
      readyActionCount,
    };
  }

  if (resumeAvail) {
    const extra = Math.max(0, readyActionCount - 1);
    return {
      cid,
      state: 'resume',
      tone: 'warn',
      profile,
      isCustom,
      icon: '▶',
      iconKind: 'resume',
      label: tr('继续任务', 'Resume'),
      tightLabel: tr('续跑', 'Resume'),
      badgeText: extra > 0 ? `+${extra}` : '',
      tip: input.resume.tip || tr('检测到未完成任务，点击展开操作', 'Unfinished task detected'),
      canDismiss: true,
      dismissTarget: 'resume',
      dismissPayload: input.resume?.lastIdx ?? null,
      reviewing: false,
      reviewerModel: defaultReviewerModel,
      quotaBlocked: false,
      linkedOpen: false,
      readyActionCount,
    };
  }

  if (reviewProp) {
    const extra = Math.max(0, readyActionCount - 1);
    const revModel = resolveProposalReviewerModel(configuredReviewerModel, reviewProp, '', true);
    if (reviewProp.recommendBoost && input.review?.boostAvailable) {
      return {
        cid,
        state: 'boost',
        tone: 'warn',
        profile,
        isCustom,
        icon: '⚡',
        iconKind: 'compact',
        label: tr('建议 /boost', 'Try /boost'),
        tightLabel: 'Boost',
        badgeText: extra > 0 ? `+${extra}` : '',
        tip: reviewProp.tip || tr('连续报错未解，点击预览并一键开启 /boost', 'Persistent failure — click to preview & launch /boost'),
        canDismiss: true,
        dismissTarget: 'review',
        dismissPayload: reviewProp,
        reviewing: false,
        reviewerModel: revModel,
        quotaBlocked: false,
        linkedOpen: false,
        readyActionCount,
      };
    }
    const quotaBlocked = Boolean(reviewProp.quotaBlocked);
    return {
      cid,
      state: 'review',
      tone: quotaBlocked ? 'danger' : 'review',
      profile,
      isCustom,
      icon: '✦',
      iconKind: 'review',
      label: quotaBlocked ? tr('审查配额紧', 'Review · Low Quota') : tr('请求审查', 'Review'),
      tightLabel: tr('审查', 'Review'),
      badgeText: extra > 0 ? `+${extra}` : '',
      tip: reviewProp.tip || tr('有待确认的审查建议', 'Review checkpoint ready'),
      canDismiss: true,
      dismissTarget: 'review',
      dismissPayload: reviewProp,
      reviewing: false,
      reviewerModel: revModel,
      quotaBlocked,
      linkedOpen: false,
      readyActionCount,
    };
  }

  if (verifyLandSig) {
    const extra = Math.max(0, readyActionCount - 1);
    const tone = verifyLandSig.statusKind === 'ready' ? 'ready' : verifyLandSig.hasConflict ? 'danger' : 'warn';
    return {
      cid,
      state: 'verify_land',
      tone,
      profile,
      isCustom,
      icon: '⎇',
      iconKind: 'verify_land',
      label: verifyLandSig.pillLabel || tr('可合入', 'Ready to land'),
      tightLabel: verifyLandSig.badgeText || tr('合入', 'Land'),
      badgeText: extra > 0 ? `+${extra}` : '',
      tip: verifyLandSig.headline || verifyLandSig.summary || tr('工作树验收状态就绪', 'Worktree verify status ready'),
      canDismiss: true,
      dismissTarget: 'verify_land',
      dismissPayload: verifyLandSig,
      reviewing: false,
      reviewerModel: defaultReviewerModel,
      quotaBlocked: false,
      linkedOpen: false,
      readyActionCount,
    };
  }

  if (compactAvail) {
    const extra = Math.max(0, readyActionCount - 1);
    const pct = Number(input.compact?.ctxPct || input.compact?.request?.ctxPct || 0);
    return {
      cid,
      state: 'compact',
      tone: 'compact',
      profile,
      isCustom,
      icon: '⚡',
      iconKind: 'compact',
      label: pct > 0 ? tr(`建议压缩 (${pct}%)`, `Compact (${pct}%)`) : tr('建议压缩', 'Compact'),
      tightLabel: pct > 0 ? `${pct}%` : tr('压缩', 'Compact'),
      badgeText: extra > 0 ? `+${extra}` : '',
      tip: input.compact.tip || tr('建议趁热执行 /compact', 'Suggested /compact while cache is warm'),
      canDismiss: true,
      dismissTarget: 'compact',
      dismissPayload: input.compact?.request || null,
      reviewing: false,
      reviewerModel: defaultReviewerModel,
      quotaBlocked: false,
      linkedOpen: false,
      readyActionCount,
    };
  }

  if (handoffRec) {
    return {
      cid,
      state: 'handoff',
      tone: 'warn',
      profile,
      isCustom,
      icon: '⚓',
      iconKind: 'handoff',
      label: tr(`G${handoffGen} · 建议换窗`, `G${handoffGen} · Handoff`),
      tightLabel: `G${handoffGen}`,
      badgeText: '',
      tip: tr(
        `当前会话已历经 G=${handoffGen} 次压缩，点击打开无损里程碑交接`,
        `Compaction G=${handoffGen}; click to open Milestone Handoff`
      ),
      canDismiss: false,
      dismissTarget: '',
      reviewing: false,
      reviewerModel: defaultReviewerModel,
      quotaBlocked: false,
      linkedOpen: false,
      readyActionCount,
    };
  }

  if (handedOff) {
    const tgtName = handoffTargetTitle || handoffTargetCid.slice(0, 8);
    return {
      cid,
      state: 'handed_off',
      tone: 'lineage',
      profile,
      isCustom,
      icon: '↪',
      iconKind: 'handed_off',
      label: tr('已交接', 'Handed off'),
      tightLabel: tr('交接', 'Moved'),
      badgeText: '',
      tip: tr(
        `本会话已在「${tgtName}」中继续，点击打开交接面板`,
        `Continued in "${tgtName}" — click to open handoff panel`
      ),
      canDismiss: false,
      dismissTarget: '',
      reviewing: false,
      reviewerModel: defaultReviewerModel,
      quotaBlocked: false,
      linkedOpen: false,
      readyActionCount,
    };
  }

  const idleIcon = profile === 'fleet' ? '◈' : profile === 'solo' ? '○' : '◉';
  return {
    cid,
    state: 'idle',
    tone: 'neutral',
    profile,
    isCustom,
    icon: idleIcon,
    iconKind: profile,
    label: profileLbl,
    tightLabel: profileLbl,
    badgeText: '',
    tip: `${tr('自治档位', 'Autonomy Profile')}: ${profileLbl}${customSuffix}`,
    canDismiss: false,
    dismissTarget: '',
    reviewing: false,
    reviewerModel: defaultReviewerModel,
    quotaBlocked: false,
    linkedOpen: false,
    readyActionCount: 0,
  };
}
