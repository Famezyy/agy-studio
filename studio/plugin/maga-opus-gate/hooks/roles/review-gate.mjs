import fs from 'node:fs';
import path from 'node:path';
import { detectLandingAction, findGitRootSync, inspectGitSummary, isVersionOnlyPackageJsonDiff, normalizeRelPath, readJsonSafe, resolveAbsPath, resolveEffectiveGitRoot, resolveLandingGitRoot, sanitizePathDisplay, sanitizePromptText, sha1Short } from '../lib/git-landing.mjs';
import { getActiveRung2Escalation } from '../lib/escalation.mjs';
import { detectDiscussPendingMarker } from '../lib/conversation-state.mjs';
import { applyAuditBaselineSnapshot, computeAttribution, computeAttributionHash, detectCodexAuthoredOverlap, dismissProposalIfActive, evaluateCodexCompletion, extractCodexExecTouchedAbsFiles, getProposalPath, persistConvState, publishProposal, removeProposalFile } from '../lib/proposal-builder.mjs';
import { evaluateQuotaPolicy, isCodexDeadlock, isSelfOrHigherModel } from '../lib/quota-probe.mjs';
import { syncTranscriptEscalation } from './escalation.mjs';

function resolveMcpName(toolName, args) {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  if (name !== 'call_mcp_tool') return name;
  const wrapped = args?.ToolName || args?.tool_name || args?.name;
  return typeof wrapped === 'string' ? wrapped.trim() : '';
}

export function isCodexWriteDelegationTool(toolName, args) {
  return /(?:^|[_:/.-])codex_(?:exec|resume)$/i.test(resolveMcpName(toolName, args));
}

const PLAN_PATH_RE =
  /(?:^|[\\/])(?:implementation_plan|plan|design|architecture|rfc|spec)(?:[._-][^\\/]*)?\.md$/i;
const FILE_EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

function shouldSuppressVersionOnlyPackageJson(attr, gitRoot, repoPolicy, opts, diffOpts = {}) {
  if (attr.highRiskRel.length !== 1 || attr.stopFiles !== 1 || attr.stopLines <= 0 || attr.stopLines > 5) {
    return false;
  }
  const targetRel = attr.highRiskRel[0];
  if (path.basename(targetRel) !== 'package.json') return false;
  const hasInjectedDiff = typeof opts?.packageJsonDiff === 'string';
  if (opts?.gitSummary && !hasInjectedDiff) return false;
  return isVersionOnlyPackageJsonDiff(gitRoot, targetRel, {
    ...diffOpts,
    repoPolicy,
    ...(hasInjectedDiff ? { diffText: opts.packageJsonDiff } : {}),
  });
}

export function evaluate(event, ctx) {
  const { payload, toolName, args, opts, opusReviewEnabled, prefs, conv, hadLog, convFile, touchLogFile, pluginDataDir, proposalsDir, stateDir, cid, quota, now } = ctx;
  if (event === 'PreToolUse') {
    if (toolName === 'exit_plan_mode') return null;
    if (!opusReviewEnabled) {
      if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return null;
    }

    if (FILE_EDIT_TOOLS.has(toolName)) {
      const rawFile = args.Path || args.path || args.TargetFile || args.AbsolutePath || '';
      const absPath = resolveAbsPath(rawFile, payload.cwd || '');
      const isPlanTarget = Boolean(args.ArtifactMetadata?.RequestFeedback) || (absPath ? PLAN_PATH_RE.test(absPath) : false);
      if (!prefs.opusGateCheckpoints.plan || !conv.pendingPlanHash) {
        if (!isPlanTarget) dismissProposalIfActive(proposalsDir, cid, (p) => p.kind === 'plan');
        if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        return null;
      }
      if (isPlanTarget) {
        if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        return null;
      }
      // PreToolUse NEVER blocks coding after a plan write with `decision: 'deny'` in ANY mode.
      // Surface the non-blocking dock pill once if unacknowledged, then allow execution seamlessly.
      const planHash = conv.pendingPlanHash;
      const curProp = readJsonSafe(getProposalPath(proposalsDir, cid), null);
      const planQp = evaluateQuotaPolicy(prefs, quota, { kind: 'plan', currentModelName: payload.modelName });
      if (
        prefs.opusGateMode === 'auto' &&
        !isSelfOrHigherModel(planQp.reviewerModel, payload.modelName) &&
        conv.lastAuditedPlanHash !== planHash &&
        conv.acknowledgedPlanHash !== planHash &&
        !(curProp?.dismissed === true && curProp?.dismissedDiffHash === planHash)
      ) {
        const effectiveGitRoot = resolveEffectiveGitRoot(conv.touchedAbsFiles, payload.cwd || '');
        const planDisplayList = conv.planFiles
          .map((p) => sanitizePathDisplay(normalizeRelPath(p, effectiveGitRoot) || p))
          .filter(Boolean)
          .slice(-5);
        const planNames = planDisplayList.length ? planDisplayList.join(', ') : 'plan artifact';
        publishProposal(proposalsDir, cid, {
          kind: 'plan', source: 'hook',
          reason: `Plan artifact ready for optional review (${sanitizePromptText(planNames, 120)})`,
          diffHash: planHash, changedFiles: conv.touchedAbsFiles.length,
          planFiles: planDisplayList, worktreeRoot: effectiveGitRoot,
          conv, quota, quotaPolicy: planQp, now,
        });
      } else {
        dismissProposalIfActive(proposalsDir, cid, (p) => p.kind === 'plan');
      }
      conv.acknowledgedPlanHash = planHash;
      persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return null;
    }

    if (toolName === 'run_command') {
      const commandLine = String(args.CommandLine || args.command || '');
      const landing = detectLandingAction(commandLine, payload.cwd || '', process.platform, ctx.repoPolicy);
      if (!landing) {
        if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        return null;
      }
      // PreToolUse NEVER blocks reversible local `git merge`, `git push`, or `deploy` with `deny` in ANY mode.
      // In `auto` mode, optionally publish a non-blocking dock suggestion pill for unreviewed high-risk diffs.
      if (prefs.opusGateMode === 'auto' && (conv.touchedAbsFiles.length > 0 || opts.gitSummary)) {
        const effectiveGitRoot = resolveLandingGitRoot(conv.touchedAbsFiles, landing.repoDir, payload.cwd || '');
        const git =
          opts.gitSummary ||
          inspectGitSummary(effectiveGitRoot, {
            includeBranchDiff: true,
            mergeRepoDir: landing.repoDir,
            mergeSourceRef: landing.sourceRef,
            includeUpstreamOnMain: landing.action === 'push' || landing.action === 'deploy',
          });
        if (!git.gitRoot && effectiveGitRoot) git.gitRoot = effectiveGitRoot;
        const attr = computeAttribution(conv, git, { injectedSummary: Boolean(opts.gitSummary) });
        const suppressPkgBump = shouldSuppressVersionOnlyPackageJson(attr, effectiveGitRoot, ctx.repoPolicy, opts, {
          includeBranchDiff: true,
          mergeRepoDir: landing.repoDir,
          mergeSourceRef: landing.sourceRef,
          includeUpstreamOnMain: landing.action === 'push' || landing.action === 'deploy',
        });
        const riskHit = prefs.opusGateCheckpoints.risk && attr.stopFiles > 0 && attr.highRiskRel.length > 0 && !suppressPkgBump;
        const landingHash = riskHit ? computeAttributionHash(attr) : '';
        const curProp = readJsonSafe(getProposalPath(proposalsDir, cid), null);
        if (
          riskHit &&
          conv.lastAuditedLandingHash !== landingHash &&
          conv.acknowledgedLandingHash !== landingHash &&
          !(curProp?.dismissed === true && curProp?.dismissedDiffHash === landingHash)
        ) {
          const changedRelPaths = attr.attributedRel.length ? attr.attributedRel : attr.highRiskRel;
          const landingCodexOverlap =
            prefs.opusGateModel === 'split'
              ? detectCodexAuthoredOverlap({ stateDir, gitRoot: effectiveGitRoot || git.gitRoot || payload.cwd || '', changedRelPaths, now })
              : { matched: false, matchedFiles: [], jobIds: [] };
          const landingCodexLoopEscalate = prefs.opusGateModel === 'split' && isCodexDeadlock(conv);
          const quotaPolicy = evaluateQuotaPolicy(prefs, quota, {
            kind: 'risk',
            changedRelPaths,
            currentModelName: payload.modelName,
            codexAuthored: landingCodexOverlap.matched,
            codexAuthoredFiles: landingCodexOverlap.matchedFiles,
            ...(landingCodexLoopEscalate ? { overrideModel: 'opus' } : {}),
          });
          if (!isSelfOrHigherModel(quotaPolicy.reviewerModel, payload.modelName)) {
            const effKind = quotaPolicy.effectiveKind || 'risk';
            const authorNote =
              quotaPolicy.authorOverride === 'codex_authored'
                ? '; Codex-authored -> Carbon'
                : landingCodexLoopEscalate && effKind !== 'ui-review'
                  ? '; Codex loop -> Opus'
                  : '';
            const reason = `Optional pre-${landing.action} high-risk review (${attr.highRiskRel.slice(0, 3).join(', ')}${authorNote})`;
            publishProposal(proposalsDir, cid, {
              kind: effKind, source: 'hook', reason, diffHash: landingHash,
              changedFiles: attr.stopFiles, changedLines: attr.stopLines,
              highRiskFiles: attr.highRiskRel, worktreeRoot: effectiveGitRoot,
              conv, quota, quotaPolicy, now,
            });
            conv.acknowledgedLandingHash = landingHash;
            persistConvState(convFile, conv, touchLogFile, pluginDataDir);
            return null;
          }
        }
      }
      dismissProposalIfActive(proposalsDir, cid, (p) => p.kind === 'risk' || p.kind === 'ui-review' || p.kind === 'stop');
      if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return null;
    }

    if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return null;
  }
  if (event === 'PostToolUse') {
    if (toolName === 'swarm') {
      const errText = typeof payload.error === 'string' ? payload.error.trim() : '';
      if (errText) {
        if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        return null;
      }
      const action = String(args.action || '').trim().toLowerCase();
      if (!opusReviewEnabled) {
        if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        return null;
      }
      const name = String(args.name || '').trim();
      const isReviewName = /(?:^|[-_])(?:opus|review)(?:[-_]|$)/i.test(name);
      const isReviewAdd = action === 'add' && isReviewName;
      const isReviewKill =
        action === 'kill' && ((Boolean(conv.activeReviewWorker) && conv.activeReviewWorker === name) || isReviewName);

      if (!isReviewAdd && !isReviewKill) {
        if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        return null;
      }

      if (isReviewAdd) {
        conv.activeReviewWorker = name;
        const workerFamily = /^(?:review[-_])?carbon(?:[-_][a-z0-9_-]+)?$/i.test(name) || /carbon/i.test(String(args.model || ''))
          ? 'carbon'
          : /^(?:review[-_])?opus(?:[-_][a-z0-9_-]+)?$/i.test(name) || /opus/i.test(String(args.model || ''))
            ? 'opus'
            : '';
        if (workerFamily) conv.lastReviewerModel = workerFamily;
        conv.activeSwarmReviewSeq = (Number(conv.activeSwarmReviewSeq) || 0) + 1;
        conv.planGateDeniedEpoch = conv.execEpoch;
        removeProposalFile(proposalsDir, cid);
        persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        return null;
      }

      // Killing a review worker ONLY clears active tracking; it NEVER advances audit baselines.
      conv.activeReviewWorker = '';
      persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return null;
    }

    if (toolName === 'post_message') {
      const errText = typeof payload.error === 'string' ? payload.error.trim() : '';
      if (!errText && opusReviewEnabled) {
        const directTarget = String(args.to || args.recipient || '').trim();
        const msgBody = String(args.text || args.message || '');
        const mentionMatch = msgBody.match(/@((?:review[-_])?(?:carbon|opus)(?:[-_][a-z0-9_-]+)?)\b/i);
        const candidateName = directTarget || (mentionMatch ? mentionMatch[1] : '');
        const targetFamily = /^(?:review[-_])?carbon(?:[-_][a-z0-9_-]+)?$/i.test(candidateName)
          ? 'carbon'
          : /^(?:review[-_])?opus(?:[-_][a-z0-9_-]+)?$/i.test(candidateName)
            ? 'opus'
            : '';
        if (targetFamily) {
          conv.activeReviewWorker = candidateName;
          conv.lastReviewerModel = targetFamily;
          conv.activeSwarmReviewSeq = (Number(conv.activeSwarmReviewSeq) || 0) + 1;
          persistConvState(convFile, conv, touchLogFile, pluginDataDir);
          return null;
        }
      }
      if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return null;
    }

    const mcpArgs = payload.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
    const mcpName = resolveMcpName(toolName, mcpArgs);
    if (/(?:^|[_:/.-])codex_review$/i.test(mcpName)) {
      if (opusReviewEnabled) {
        const effectiveGitRoot = resolveEffectiveGitRoot(conv.touchedAbsFiles, payload.cwd || '');
        const receiptRoot = effectiveGitRoot || opts.gitSummary?.gitRoot || payload.cwd || '';
        const codexRes = evaluateCodexCompletion({ payload, stateDir, gitRoot: receiptRoot, conv, now, opts });
        if (codexRes.approved) {
          conv.activeReviewWorker = '';
          const git = opts.gitSummary || (effectiveGitRoot ? inspectGitSummary(effectiveGitRoot, { includeBranchDiff: true }) : null);
          if (git && !git.gitRoot && effectiveGitRoot) git.gitRoot = effectiveGitRoot;
          const attr = git ? computeAttribution(conv, git, { injectedSummary: Boolean(opts.gitSummary) }) : null;
          applyAuditBaselineSnapshot(conv, convFile, touchLogFile, pluginDataDir, proposalsDir, cid, effectiveGitRoot, git, attr);
        } else if (codexRes.escalate === 'review-opus') {
          if (prefs.opusGateModel === 'split') {
            conv.lastDispatchedRiskHash = '';
            conv.lastSuggestedRiskHash = '';
            conv.acknowledgedLandingHash = '';
          }
          persistConvState(convFile, conv, touchLogFile, pluginDataDir);
          return {
            systemMessage:
              '[MAGA Review Gate · Escalate] Codex review reached the convergence cap (>=2 consecutive REVISE or resume budget exhausted). Stop band-aid patching, keep P2s in backlog, and escalate the concise file:line delta to `review-opus` (Claude Opus 5.5) to decide architecture redesign vs. downgrade/approve.',
          };
        } else if (codexRes.source !== 'none' || hadLog) {
          persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        }
      } else if (hadLog) {
        persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      }
      return null;
    }

    if (isCodexWriteDelegationTool(mcpName)) {
      const absFiles = extractCodexExecTouchedAbsFiles(payload);
      if (absFiles.length > 0) {
        fs.mkdirSync(pluginDataDir, { recursive: true });
        const lines = absFiles.map((abs) =>
          JSON.stringify({ abs, isPlan: false, hasCodeEdit: true, planHash: '', planReason: '', suggestedPlanHash: '' })
        );
        fs.appendFileSync(touchLogFile, `${lines.join('\n')}\n`, 'utf8');
      } else if (hadLog) {
        persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      }
      return null;
    }

    if (FILE_EDIT_TOOLS.has(toolName)) {
      const args = payload.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
      const rawFile = args.Path || args.path || args.TargetFile || args.AbsolutePath || '';
      const absPath = resolveAbsPath(rawFile, payload.cwd || '');
      const isPlan = Boolean(args.ArtifactMetadata?.RequestFeedback) || (absPath ? PLAN_PATH_RE.test(absPath) : false);
      if (!absPath && !isPlan) return null;

      const planBody = isPlan
        ? String(
            args.Content ??
              args.CodeContent ??
              args.Replacement ??
              args.ReplacementContent ??
              (Array.isArray(args.ReplacementChunks) ? JSON.stringify(args.ReplacementChunks) : '')
          ).slice(0, 4000)
        : '';
      const planHash = isPlan ? sha1Short(`${absPath || 'plan'}:${planBody}`) : '';
      const planReason = isPlan
        ? absPath
          ? `Plan artifact updated (${sanitizePathDisplay(path.basename(absPath))})`
          : 'Plan artifact ready for review'
        : '';

      let suggestedPlanHash = '';
      if (opusReviewEnabled && isPlan && prefs.opusGateCheckpoints.plan && prefs.opusGateMode === 'semi') {
        const curProp = readJsonSafe(getProposalPath(proposalsDir, cid), null);
        if (curProp?.diffHash !== planHash && conv.lastSuggestedPlanHash !== planHash) {
          const qp = evaluateQuotaPolicy(prefs, quota, { kind: 'plan', currentModelName: payload.modelName });
          if (!isSelfOrHigherModel(qp.reviewerModel, payload.modelName)) {
            const gitRoot = findGitRootSync(absPath || payload.cwd || '');
            const dispPlan = absPath ? normalizeRelPath(absPath, gitRoot) || absPath : '';
            const planList = Array.from(
              new Set([
                ...conv.planFiles.map((p) => normalizeRelPath(p, gitRoot) || p),
                ...(dispPlan ? [dispPlan] : []),
              ])
            ).slice(-5);
            publishProposal(proposalsDir, cid, {
              kind: 'plan', source: 'hook', reason: planReason, diffHash: planHash,
              changedFiles: conv.touchedAbsFiles.length, planFiles: planList, worktreeRoot: gitRoot,
              conv, quota, quotaPolicy: qp, now,
            });
            suggestedPlanHash = planHash;
          }
        }
      }
      fs.mkdirSync(pluginDataDir, { recursive: true });
      fs.appendFileSync(
        touchLogFile,
        `${JSON.stringify({ abs: absPath, isPlan, hasCodeEdit: !isPlan, planHash, planReason, suggestedPlanHash })}\n`,
        'utf8'
      );
      return null;
    }
    return null;
  }
  if (event === 'Stop') {
    if (!opusReviewEnabled) return null;
    if (payload.terminationReason !== 'NO_TOOL_CALL' || payload.continuationActive === true) {
      if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return null;
    }

    let justPausedLanding = false;
    let justPausedPlan = false;
    if (conv.blockingLandingHash) {
      conv.acknowledgedLandingHash = conv.blockingLandingHash;
      conv.blockingLandingHash = '';
      justPausedLanding = true;
    }
    if (conv.blockingPlanHash) {
      conv.acknowledgedPlanHash = conv.blockingPlanHash;
      conv.blockingPlanHash = '';
      if (prefs.opusGateMode === 'semi') {
        conv.lastSuggestedPlanHash = conv.acknowledgedPlanHash;
      }
      justPausedPlan = true;
    }
    if (conv.pendingPlanHash) {
      conv.acknowledgedPlanHash = conv.pendingPlanHash;
    }

    const effectiveGitRoot = resolveEffectiveGitRoot(conv.touchedAbsFiles, payload.cwd || '');
    const git = opts.gitSummary || inspectGitSummary(effectiveGitRoot, { includeBranchDiff: true });
    if (!git.gitRoot && effectiveGitRoot) git.gitRoot = effectiveGitRoot;

    const attr = computeAttribution(conv, git, { injectedSummary: Boolean(opts.gitSummary) });
    const riskHash = attr.highRiskRel.length ? sha1Short(attr.highRiskRel.slice().sort().join('\n')) : '';

    // Reconcile any late-arriving Codex review receipt before computing Stop eligibility.
    const receiptRoot = effectiveGitRoot || git.gitRoot || payload.cwd || '';
    const codexStopRes = evaluateCodexCompletion({ payload: null, stateDir, gitRoot: receiptRoot, conv, now, opts });
    if (codexStopRes.approved) {
      conv.activeReviewWorker = '';
      applyAuditBaselineSnapshot(conv, convFile, touchLogFile, pluginDataDir, proposalsDir, cid, effectiveGitRoot, git, attr);
    } else if (codexStopRes.source === 'receipt') {
      if (codexStopRes.escalate === 'review-opus' && prefs.opusGateModel === 'split') {
        conv.lastDispatchedRiskHash = '';
        conv.lastSuggestedRiskHash = '';
        conv.acknowledgedLandingHash = '';
      }
      persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    }

    if (justPausedLanding || justPausedPlan) {
      if (justPausedLanding) {
        if (riskHash) conv.lastSuggestedRiskHash = riskHash;
        conv.lastSuggestedStopFiles = Math.max(conv.lastSuggestedStopFiles, attr.stopFiles);
        conv.lastSuggestedStopLines = Math.max(conv.lastSuggestedStopLines, attr.stopLines);
      }
      persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return null;
    }

    const discussMarker = prefs.opusGateCheckpoints.plan ? detectDiscussPendingMarker(stateDir, cid, conv) : null;
    const pendingPlanActive = Boolean(
      conv.pendingPlanHash &&
      conv.pendingPlanHash !== conv.lastAuditedPlanHash &&
      conv.pendingPlanHash !== conv.lastDispatchedPlanHash
    );
    let discussApplied = false;
    if (discussMarker && !pendingPlanActive) {
      conv.pendingPlanHash = discussMarker.hash;
      conv.pendingPlanReason = discussMarker.reason;
      discussApplied = true;
    }

    const planPending = Boolean(conv.pendingPlanHash);
    const existingSemiPlan =
      prefs.opusGateMode === 'semi' ? readJsonSafe(getProposalPath(proposalsDir, cid), null) : null;
    const planEligible =
      prefs.opusGateCheckpoints.plan &&
      planPending &&
      ((prefs.opusGateMode === 'auto' &&
        conv.lastAuditedPlanHash !== conv.pendingPlanHash &&
        conv.lastDispatchedPlanHash !== conv.pendingPlanHash) ||
        (prefs.opusGateMode === 'semi' &&
          conv.lastSuggestedPlanHash !== conv.pendingPlanHash &&
          existingSemiPlan?.diffHash !== conv.pendingPlanHash));

    const suppressPkgBump = shouldSuppressVersionOnlyPackageJson(attr, effectiveGitRoot, ctx.repoPolicy, opts, {
      includeBranchDiff: true,
    });
    const riskNotSeen =
      prefs.opusGateMode === 'auto'
        ? conv.lastAuditedRiskHash !== riskHash && conv.lastDispatchedRiskHash !== riskHash
        : conv.lastSuggestedRiskHash !== riskHash;
    const riskEligible =
      prefs.opusGateCheckpoints.risk && attr.stopFiles > 0 && attr.highRiskRel.length > 0 && !suppressPkgBump && riskNotSeen;

    syncTranscriptEscalation(ctx);
    const rung2Debug = prefs.opusGateCheckpoints.debug ? getActiveRung2Escalation(conv) : null;
    const curStopProp = rung2Debug ? readJsonSafe(getProposalPath(proposalsDir, cid), null) : null;
    const debugNotDismissed = Boolean(rung2Debug && !(curStopProp?.dismissed === true && curStopProp?.dismissedDiffHash === rung2Debug.rung2DiffHash));

    // Resolve each candidate's reviewer BEFORE applying self-skip & Stop priority (debug > plan > ui-review > risk).
    const riskChangedRel = attr.attributedRel.length ? attr.attributedRel : attr.highRiskRel;
    const stopCodexOverlap =
      prefs.opusGateModel === 'split' && (debugNotDismissed || riskEligible) && riskChangedRel.length > 0
        ? detectCodexAuthoredOverlap({ stateDir, gitRoot: receiptRoot, changedRelPaths: riskChangedRel, now })
        : { matched: false, matchedFiles: [], jobIds: [] };
    const stopCodexLoopEscalate = prefs.opusGateModel === 'split' && isCodexDeadlock(conv);
    const candidates = [];
    if (debugNotDismissed) {
      const qp = evaluateQuotaPolicy(prefs, quota, {
        kind: 'debug',
        currentModelName: payload.modelName,
        codexAuthored: stopCodexOverlap.matched,
        codexAuthoredFiles: stopCodexOverlap.matchedFiles,
        ...(stopCodexLoopEscalate ? { overrideModel: 'opus' } : {}),
      });
      if (!isSelfOrHigherModel(qp.reviewerModel, payload.modelName)) {
        const authorNote =
          qp.authorOverride === 'codex_authored'
            ? '; Codex-authored -> Carbon'
            : stopCodexLoopEscalate
              ? '; Codex loop -> Opus'
              : '';
        candidates.push({
          kind: 'debug',
          reason: `Repeated command failures (${rung2Debug.count}x: ${String(rung2Debug.sigLabel || '').slice(0, 80)}${authorNote})`,
          quotaPolicy: qp,
        });
      }
    }
    if (planEligible) {
      const qp = evaluateQuotaPolicy(prefs, quota, { kind: 'plan', currentModelName: payload.modelName });
      if (!isSelfOrHigherModel(qp.reviewerModel, payload.modelName)) {
        candidates.push({
          kind: 'plan',
          reason: conv.pendingPlanReason || 'Plan artifact ready for review',
          quotaPolicy: qp,
        });
      }
    }
    if (riskEligible) {
      const qp = evaluateQuotaPolicy(prefs, quota, {
        kind: 'risk',
        changedRelPaths: riskChangedRel,
        currentModelName: payload.modelName,
        codexAuthored: stopCodexOverlap.matched,
        codexAuthoredFiles: stopCodexOverlap.matchedFiles,
        ...(stopCodexLoopEscalate ? { overrideModel: 'opus' } : {}),
      });
      if (!isSelfOrHigherModel(qp.reviewerModel, payload.modelName)) {
        const effKind = qp.effectiveKind || 'risk';
        const authorNote =
          qp.authorOverride === 'codex_authored'
            ? '; Codex-authored -> Carbon'
            : stopCodexLoopEscalate && effKind !== 'ui-review'
              ? '; Codex loop -> Opus'
              : '';
        candidates.push({
          kind: effKind,
          reason:
            effKind === 'ui-review'
              ? `UI-only high-risk changes (${attr.highRiskRel.slice(0, 3).join(', ')})`
              : `High-risk file changes (${attr.highRiskRel.slice(0, 3).join(', ')}${authorNote})`,
          quotaPolicy: qp,
        });
      }
    }
    const chosen = candidates[0] || null;
    const kind = chosen?.kind || '';
    const reason = chosen?.reason || '';
    const quotaPolicy = chosen?.quotaPolicy || null;

    if (!kind) {
      dismissProposalIfActive(proposalsDir, cid, (p) => {
        if (p.source !== 'hook') return false;
        if (p.kind === 'risk' || p.kind === 'ui-review' || p.kind === 'stop') return true;
        if (p.kind === 'debug') return !rung2Debug;
        if (p.kind === 'plan') return !hadLog;
        return false;
      });
      if (hadLog || discussApplied) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return null;
    }

    const canAutoContinue =
      prefs.opusGateMode === 'auto' &&
      quotaPolicy.healthy &&
      conv.autoCalls < prefs.opusGateMaxAutoPerSession;

    const planDisplayList = conv.planFiles
      .map((p) => sanitizePathDisplay(normalizeRelPath(p, effectiveGitRoot) || p))
      .filter(Boolean)
      .slice(-5);

    if (canAutoContinue) {
      conv.autoCalls += 1;
      if (kind === 'plan') {
        conv.lastDispatchedPlanHash = conv.pendingPlanHash;
      } else {
        if (riskHash) conv.lastDispatchedRiskHash = riskHash;
        conv.lastSuggestedStopFiles = Math.max(conv.lastSuggestedStopFiles, attr.stopFiles);
        conv.lastSuggestedStopLines = Math.max(conv.lastSuggestedStopLines, attr.stopLines);
      }
      persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      removeProposalFile(proposalsDir, cid);

      const safeReason = sanitizePromptText(reason, 200);
      const wtNote = effectiveGitRoot ? ` Worktree: ${sanitizePathDisplay(effectiveGitRoot)}.` : '';
      const planNote = kind === 'plan' && planDisplayList.length ? ` Plan artifacts: ${planDisplayList.join(', ')}.` : '';
      const riskNote =
        kind !== 'plan' && attr.highRiskRel.length ? ` High-risk files: ${attr.highRiskRel.slice(0, 5).join(', ')}.` : '';
      const forkNote =
        kind === 'debug' ? ' You may use fork: "coordinator" if warm error context is needed.' : ' Omit fork to keep context compact.';
      const focusClause =
        ` Focus on what real observation would falsify the riskiest assumption, silent outside-diff host/data failures, and any live observation artifacts (not just diff + unit-test counts).`;
      const dispatchText =
        quotaPolicy.reviewerModel === 'codex'
          ? `Invoke the read-only \`codex_review\` MCP tool from \`maga-codex\` (not \`swarm\`) and report Verdict (APPROVE/REVISE/HOLD) and P0/P1/P2 findings.${focusClause} \`code_review\` defaults to resumable \`ephemeral: false\` — reuse the Turn-1 \`session_id\` on R2+ for Scope Lock, and keep P2s in backlog without mid-loop refactors. If \`codex_review\` fails (missing binary, relay allowlist block, timeout, or schema error), treat the gate as NOT passed (fail-closed — never silently approve; rerun or invoke \`review-opus\` manually). Escalate to warm \`review-opus\` (concise verified \`file:line\` delta only) on \`HOLD\`, \`codex_resume_budget_exceeded\`, \`>= 2\` consecutive \`REVISE\` verdicts, or architectural P0 disputes.`
          : `Load the \`opus-gate\` skill and invoke \`swarm\` with one read-only ${quotaPolicy.label} worker \`${quotaPolicy.workerName}\` (\`model: "${quotaPolicy.recommendedModelId}"\`).${forkNote} ` +
            `Cap exploration to <= 3 batched read/verify turns + 1 \`post_message\` turn (forbid \`npm test\`, \`node --test\`, \`/tmp\` probes, or file writes — coordinator supplies test evidence). ` +
            `Instruct it to post \`@coordinator [done]\` with Verdict (APPROVE/REVISE/HOLD) and P0/P1/P2 findings.${focusClause} ` +
            `Keep \`${quotaPolicy.workerName}\` alive in \`waiting\` state across \`REVISE\`/\`HOLD\` or mid-task checkpoints (never \`kill\` on \`HOLD\`/\`REVISE\`; \`kill\` does NOT approve — only run \`--clear --verdict APPROVE\` after genuine approval).`;
      return {
        decision: 'continue',
        reason: `[MAGA Review Gate · ${kind}] ${safeReason}.${wtNote}${planNote}${riskNote} ${dispatchText}`,
      };
    }

    const landingHash = attr.stopFiles > 0 ? computeAttributionHash(attr) : '';
    const diffHash = kind === 'plan' ? conv.pendingPlanHash : kind === 'debug' ? (rung2Debug?.rung2DiffHash || '') : landingHash || riskHash || git.diffHash || '';
    publishProposal(proposalsDir, cid, {
      kind, source: 'hook', reason, diffHash,
      changedFiles: attr.stopFiles, changedLines: attr.stopLines,
      highRiskFiles: attr.highRiskRel, planFiles: kind === 'plan' ? planDisplayList : [],
      worktreeRoot: effectiveGitRoot,
      ...(kind === 'debug' && rung2Debug ? { escalationRung: 2, recommendBoost: true, errorSig: rung2Debug.sigLabel, errorSigCount: rung2Debug.count } : {}),
      conv, quota, quotaPolicy, now,
    });

    if (kind === 'plan') {
      conv.lastSuggestedPlanHash = conv.pendingPlanHash;
    } else {
      if (riskHash) conv.lastSuggestedRiskHash = riskHash;
      conv.lastSuggestedStopFiles = Math.max(conv.lastSuggestedStopFiles, attr.stopFiles);
      conv.lastSuggestedStopLines = Math.max(conv.lastSuggestedStopLines, attr.stopLines);
      if (landingHash) conv.acknowledgedLandingHash = landingHash;
    }
    persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return null;
  }

  return null;
}
