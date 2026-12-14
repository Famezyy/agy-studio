import { findGitRootSync, inspectGitSummary, pruneDirFiles, resolveEffectiveGateMode, resolveEffectiveGitRoot, sanitizePathDisplay, sanitizePromptText, sha1Short } from './git-landing.mjs';
import { evaluateQuotaPolicy, isCodexDeadlock, isSelfOrHigherModel, loadPrefs, resolvePaths, resolveQuotaSnapshot } from './quota-probe.mjs';
import { applyAuditBaselineSnapshot, buildProposalRecord, computeAttribution, detectCodexAuthoredOverlap, persistConvState, recordNonOpusRevise, removeProposalFile, writeProposalFile } from './proposal-builder.mjs';
import { getSafeCid, loadConvState } from './conversation-state.mjs';

const VALID_KINDS = new Set([
  'plan',
  'risk',
  'debug',
  'stop',
  'review',
  'brainstorm',
  'architect',
  'ui-review',
  'diff',
  'release',
  'code_audit',
]);
const PLAN_LIKE_KINDS = new Set(['plan', 'brainstorm', 'architect']);

function isCheckpointKindEnabled(prefs, kind) {
  if (kind === 'review') return prefs.opusGateCheckpoints.stop !== false;
  if (kind === 'brainstorm' || kind === 'architect' || kind === 'ui-review') {
    return prefs.opusGateCheckpoints.plan !== false;
  }
  if (kind === 'diff' || kind === 'release' || kind === 'code_audit') {
    return prefs.opusGateCheckpoints.risk !== false;
  }
  return prefs.opusGateCheckpoints[kind] !== false;
}

/**
 * Evaluate a model-initiated semantic checkpoint request before calling `swarm`.
 * Enforces user mode (`off`/`semi`/`auto`), checkpoint switches, quota thresholds & per-session auto cap.
 */
export function evaluatePreflight(params, opts, isChildConversation) {
  const rawKind = String(params?.kind || '').trim().toLowerCase();
  const kind = VALID_KINDS.has(rawKind) ? rawKind : 'review';

  const { stateDir, conversationsDir, prefsFile, quotaFile, proposalsDir, pluginDataDir } = resolvePaths(opts);
  const basePrefs = loadPrefs(prefsFile);
  if (basePrefs.opusGateMode === 'off') {
    return { action: 'skip', reason: 'mode_off', mode: 'off' };
  }
  const effectiveCwd = params?.cwd || opts?.cwd || '';
  const effectiveGate = resolveEffectiveGateMode(basePrefs, effectiveCwd, stateDir);
  if (effectiveGate.mode === 'off') {
    return {
      action: 'skip',
      reason: effectiveGate.source === 'project' ? 'project_mode_off' : 'mode_off',
      mode: 'off',
    };
  }
  const prefs =
    effectiveGate.mode !== basePrefs.opusGateMode ? { ...basePrefs, opusGateMode: effectiveGate.mode } : basePrefs;

  const fullFileList = (Array.isArray(params?.files) ? params.files : String(params?.files || '').split(','))
    .map((s) => sanitizePathDisplay(s))
    .filter(Boolean);
  const cid = getSafeCid(params?.cid);
  const { convFile, touchLogFile, conv, hadLog } = loadConvState(pluginDataDir, cid);
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const preGitRoot = effectiveCwd ? (findGitRootSync(effectiveCwd) || effectiveCwd) : '';
  const codexOverlap =
    prefs.opusGateModel === 'split' && fullFileList.length > 0 && preGitRoot
      ? detectCodexAuthoredOverlap({ stateDir, gitRoot: preGitRoot, changedRelPaths: fullFileList, now })
      : { matched: false, matchedFiles: [], jobIds: [] };
  const quota = resolveQuotaSnapshot(quotaFile);
  const quotaPolicy = evaluateQuotaPolicy(prefs, quota, {
    kind,
    changedRelPaths: fullFileList,
    auditSubtype: params?.auditSubtype,
    overrideModel: prefs.opusGateModel === 'split' && isCodexDeadlock(conv) ? 'opus' : params?.overrideModel,
    currentModelName: params?.model,
    codexAuthored: codexOverlap.matched,
    codexAuthoredFiles: codexOverlap.matchedFiles,
  });

  if (isSelfOrHigherModel(quotaPolicy.reviewerModel, params?.model)) {
    return { action: 'skip', reason: 'already_self_or_higher', reviewerModel: quotaPolicy.reviewerModel };
  }

  const effectiveKind = quotaPolicy.effectiveKind || kind;
  if (!isCheckpointKindEnabled(prefs, kind)) {
    return { action: 'skip', reason: 'checkpoint_disabled', kind, mode: prefs.opusGateMode };
  }

  if (cid && isChildConversation(cid, params, { conversationsDir })) {
    return { action: 'skip', reason: 'subagent_conversation', kind, mode: prefs.opusGateMode };
  }

  const fileList = fullFileList.slice(0, 10);
  const reasonText = sanitizePromptText(params?.reason || '', 220) || `Semantic ${effectiveKind} checkpoint`;
  // A deadlock can change the reviewer without changing the files or the reason.
  const reviewerScope = prefs.opusGateModel === 'split' ? `${quotaPolicy.reviewerModel}|` : '';
  const semanticHash = sha1Short(`${reviewerScope}${effectiveKind}|${reasonText}|${fileList.join(',')}`);
  const recommendedModelId = quotaPolicy.recommendedModelId;
  const proposalPublished = Boolean(cid);
  const explicitGitRoot = params?.cwd ? findGitRootSync(effectiveCwd) : '';
  const effectiveGitRoot = explicitGitRoot || resolveEffectiveGitRoot(conv.touchedAbsFiles, effectiveCwd);

  const writeSemanticProposal = () => {
    if (!cid) return;
    writeProposalFile(
      proposalsDir,
      cid,
      buildProposalRecord({
        kind: effectiveKind,
        source: 'semantic',
        reason: reasonText,
        diffHash: semanticHash,
        changedFiles: conv.touchedAbsFiles.length,
        highRiskFiles: PLAN_LIKE_KINDS.has(effectiveKind) ? [] : fileList,
        planFiles: PLAN_LIKE_KINDS.has(effectiveKind) ? fileList : [],
        worktreeRoot: effectiveGitRoot,
        conv,
        quota,
        quotaPolicy,
        now,
      })
    );
  };

  const preflightBase = () => ({
    kind: effectiveKind,
    configuredModel: quotaPolicy.configuredModel || prefs.opusGateModel,
    reviewerModel: quotaPolicy.reviewerModel,
    effectiveModel: quotaPolicy.effectiveModel || quotaPolicy.reviewerModel,
    workerName: quotaPolicy.workerName,
    quotaPool: quotaPolicy.quotaPool,
    recommendedTier: 'high',
    recommendedModelId,
    dispatchTool: quotaPolicy.dispatchTool || (quotaPolicy.reviewerModel === 'codex' ? 'codex_review' : 'swarm'),
    ...(quotaPolicy.reviewerModel === 'codex'
      ? { dispatchGuidance: 'Invoke the read-only codex_review MCP tool from maga-codex (do NOT call swarm).' }
      : {}),
    useFallback: false,
    downgradedTo: null,
    fallbackAvailable: false,
    fallbackModel: null,
    fallbackModelId: '',
    pool5hPct: quotaPolicy.pool5hPct,
    poolWeeklyPct: quotaPolicy.poolWeeklyPct,
    claude5hPct: quota.claude5hPct,
    claudeWeeklyPct: quota.claudeWeeklyPct,
    gemini5hPct: quota.gemini5hPct,
    geminiWeeklyPct: quota.geminiWeeklyPct,
    codex5hPct: quota.codex5hPct ?? quota.codexFiveHourPct ?? null,
    codexWeeklyPct: quota.codexWeeklyPct ?? null,
    ...(quotaPolicy.reason ? { quotaReason: quotaPolicy.reason } : {}),
    ...(quotaPolicy.authorOverride ? { authorOverride: quotaPolicy.authorOverride } : {}),
    ...(quotaPolicy.codexAuthored === true || quotaPolicy.authorOverride === 'codex_authored'
      ? { codexAuthored: true, codexAuthoredFiles: quotaPolicy.codexAuthoredFiles || [] }
      : {}),
  });

  if (prefs.opusGateMode === 'auto') {
    if (cid && conv.lastAutoSemanticHash === semanticHash) {
      if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return { action: 'skip', reason: 'already_audited', mode: 'auto', kind: effectiveKind };
    }
    if (quotaPolicy.healthy && conv.autoCalls < prefs.opusGateMaxAutoPerSession) {
      conv.autoCalls += 1;
      conv.lastAutoSemanticHash = semanticHash;
      persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      if (cid) removeProposalFile(proposalsDir, cid);
      return {
        action: 'run_swarm',
        mode: 'auto',
        ...preflightBase(),
        fallbackFrom: '',
        fallbackReason: '',
        autoCallsUsed: conv.autoCalls,
        autoCallsMax: prefs.opusGateMaxAutoPerSession,
      };
    }

    const downgradedReason = !quotaPolicy.healthy
      ? (quotaPolicy.quotaBlocked ? 'quota_blocked' : quotaPolicy.reason || 'quota_blocked')
      : 'auto_cap_reached';
    writeSemanticProposal();
    conv.lastSuggestedSemanticHash = semanticHash;
    persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return {
      action: 'propose',
      mode: 'auto',
      downgradedReason,
      ...preflightBase(),
      quotaBlocked: Boolean(quotaPolicy.quotaBlocked),
      proposalPublished,
    };
  }

  if (cid && conv.lastSuggestedSemanticHash !== semanticHash) {
    writeSemanticProposal();
    conv.lastSuggestedSemanticHash = semanticHash;
    persistConvState(convFile, conv, touchLogFile, pluginDataDir);
  } else if (hadLog) {
    persistConvState(convFile, conv, touchLogFile, pluginDataDir);
  }
  return {
    action: 'propose',
    mode: 'semi',
    ...preflightBase(),
    quotaBlocked: Boolean(quotaPolicy.quotaBlocked),
    proposalPublished,
  };
}

/**
 * Clear pending proposals & optionally snapshot current risk/stop baseline after review sign-off.
 * Only omitted, `APPROVE`, or `ALIGN` verdicts advance `lastAudited*` baselines;
 * `REVISE` / `HOLD` / `CHALLENGE` clear the active worker/pill while preserving unapproved status.
 */
export function classifyReviewWorkerFamily(rawName = '', rawModel = '') {
  const name = String(rawName || '').trim().toLowerCase();
  if (/^(?:review[-_])?carbon(?:[-_][a-z0-9_-]+)?$/i.test(name)) return 'carbon';
  if (/^(?:review[-_])?opus(?:[-_][a-z0-9_-]+)?$/i.test(name)) return 'opus';
  if (/^(?:codex|codex[-_]review)$/i.test(name)) return 'codex';
  const model = String(rawModel || '').trim().toLowerCase();
  if (model.includes('carbon')) return 'carbon';
  if (model.includes('opus')) return 'opus';
  return '';
}

export function clearGateState(params = {}, opts = {}) {
  const cid = getSafeCid(params?.cid);
  if (!cid) return { ok: false, error: 'invalid_cid' };

  const { proposalsDir, pluginDataDir } = resolvePaths(opts);
  const { convFile, touchLogFile, conv } = loadConvState(pluginDataDir, cid);
  const explicitFamily = classifyReviewWorkerFamily(params?.reviewer);
  const activeFamily = classifyReviewWorkerFamily(conv.activeReviewWorker);
  const fallbackFamily = !explicitFamily && !activeFamily && conv.lastReviewerModel === 'carbon' ? 'carbon' : '';
  const reviewerFamily = explicitFamily || activeFamily || fallbackFamily;
  if (explicitFamily || activeFamily) conv.lastReviewerModel = explicitFamily || activeFamily;
  conv.activeReviewWorker = '';

  const effectiveGitRoot = findGitRootSync(params?.dir || '') || resolveEffectiveGitRoot(conv.touchedAbsFiles, '');
  const rawVerdict = String(params?.verdict || '').trim().toUpperCase();
  const isApproving = !rawVerdict || rawVerdict === 'APPROVE' || rawVerdict === 'ALIGN';

  if (!isApproving) {
    let outcome = rawVerdict === 'HOLD' ? 'held' : 'needs_revision';
    const shouldCountRevise =
      rawVerdict === 'REVISE' &&
      (reviewerFamily === 'carbon' || (reviewerFamily === 'codex' && explicitFamily === 'codex'));
    if (shouldCountRevise) {
      const explicitRoundId = String(params?.reviewRoundId || '').trim();
      const autoRoundId = !explicitRoundId && conv.activeSwarmReviewSeq > 0 ? `swarm-seq:${conv.activeSwarmReviewSeq}` : '';
      const roundId = explicitRoundId || autoRoundId;
      const consumed = Array.isArray(conv.consumedReviewRoundIds) ? conv.consumedReviewRoundIds : [];
      const consumedCodex = Array.isArray(conv.consumedCodexReceiptIds) ? conv.consumedCodexReceiptIds : [];
      const duplicateById = Boolean(
        roundId && (consumed.includes(roundId) || (reviewerFamily === 'codex' && consumedCodex.includes(roundId)))
      );
      const duplicateBareFallback = Boolean(!roundId && !explicitFamily && !activeFamily && conv.lastReviewOutcome === 'needs_revision');
      if (!duplicateById && !duplicateBareFallback) {
        if (roundId) conv.consumedReviewRoundIds = consumed.concat(roundId).slice(-32);
        if (recordNonOpusRevise(conv, effectiveGitRoot)) outcome = 'escalate_opus';
      } else if (conv.codexEscalationRequired) {
        outcome = 'escalate_opus';
      }
    }
    removeProposalFile(proposalsDir, cid);
    conv.lastVerdict = rawVerdict;
    conv.lastReviewOutcome = outcome;
    conv.lastDispatchedRiskHash = '';
    conv.lastDispatchedPlanHash = '';
    persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    pruneDirFiles(proposalsDir);
    return {
      ok: true,
      cid,
      clearedProposal: true,
      worktreeRoot: effectiveGitRoot || '',
      verdict: rawVerdict,
      outcome,
      ...(outcome === 'escalate_opus' ? { escalate: 'review-opus', consecutiveRevises: conv.consecutiveCodexRevises } : {}),
      baselineAdvanced: false,
    };
  }

  const verdict = rawVerdict || 'APPROVE';
  conv.lastVerdict = verdict;
  conv.lastReviewOutcome = 'approved';
  const git =
    opts.gitSummary || (effectiveGitRoot ? inspectGitSummary(effectiveGitRoot, { includeBranchDiff: true }) : null);
  let attr = null;
  if (git) {
    if (!git.gitRoot && effectiveGitRoot) git.gitRoot = effectiveGitRoot;
    attr = computeAttribution(conv, git, { injectedSummary: Boolean(opts.gitSummary) });
  }
  applyAuditBaselineSnapshot(conv, convFile, touchLogFile, pluginDataDir, proposalsDir, cid, effectiveGitRoot, git, attr);
  pruneDirFiles(proposalsDir);
  return {
    ok: true,
    cid,
    clearedProposal: true,
    worktreeRoot: effectiveGitRoot || '',
    verdict,
    outcome: 'approved',
    baselineAdvanced: true,
  };
}
