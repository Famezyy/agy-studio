import fs from 'node:fs';
import path from 'node:path';
import { buildPlanDelegationOverwrite } from '../lib/fleet-p0.mjs';
import { isComplexPlanText, readJsonSafe, resolveEffectiveGitRoot, sanitizePathDisplay, sha1Short } from '../lib/git-landing.mjs';
import { dismissProposalIfActive, getProposalPath, persistConvState, publishProposal, removeProposalFile } from '../lib/proposal-builder.mjs';
import { evaluateQuotaPolicy, isSelfOrHigherModel } from '../lib/quota-probe.mjs';

export function evaluate(event, ctx) {
  if (event !== 'PreToolUse' || ctx.toolName !== 'exit_plan_mode') return null;
  const { args, payload, fleetActive, opusReviewEnabled, prefs, conv, hadLog, convFile, touchLogFile, pluginDataDir, proposalsDir, cid, quota, now, repoPolicy } = ctx;
  const allowWithExitPlanLicense = (rawPlan, exitCalls) => {
    const overwrite = buildPlanDelegationOverwrite(rawPlan, exitCalls, repoPolicy, { prefs, quota, now, fleetActive });
    return overwrite ? { decision: 'allow', overwrite } : null;
  };

  const rawPlan = typeof args.plan === 'string' ? args.plan : '';
  const quotaPolicy = evaluateQuotaPolicy(prefs, quota, { kind: 'plan', currentModelName: payload.modelName });
  if (!opusReviewEnabled || isSelfOrHigherModel(quotaPolicy.reviewerModel, payload.modelName)) {
    const res = allowWithExitPlanLicense(rawPlan, conv.exitPlanCalls);
    conv.exitPlanCalls += 1;
    persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return res;
  }
  if (!prefs.opusGateCheckpoints.plan || !rawPlan.trim()) {
    const res = rawPlan.trim() ? allowWithExitPlanLicense(rawPlan, conv.exitPlanCalls) : null;
    if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return res;
  }
  const planHash = sha1Short(`exit_plan_mode:${rawPlan.slice(0, 8000)}`);
  const auto = prefs.opusGateMode === 'auto';
  const sameEpoch = auto && conv.planGateDeniedEpoch === conv.execEpoch;
  const clearPending = () => {
    if (conv.pendingPlanHash && conv.pendingPlanHash !== planHash &&
        conv.lastPlanFile === path.join(pluginDataDir, `${cid}.plan-${conv.pendingPlanHash}.md`)) {
      conv.planFiles = conv.planFiles.filter(file => file !== conv.lastPlanFile);
      conv.lastPlanFile = '';
    }
    conv.blockingPlanHash = '';
    conv.pendingPlanHash = '';
    conv.pendingPlanReason = '';
  };
  // Clearing the block consumes the retry. Keep the epoch closed until a real edit,
  // including across a return to planning. Only a review receipt can advance audit state.
  if (sameEpoch || conv.lastAuditedPlanHash === planHash || conv.acknowledgedPlanHash === planHash) {
    const effCalls = sameEpoch ? 0 : conv.exitPlanCalls;
    clearPending();
    conv.acknowledgedPlanHash = planHash;
    conv.exitPlanCalls += 1;
    dismissProposalIfActive(proposalsDir, cid, (p) => p.kind === 'plan');
    persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return allowWithExitPlanLicense(rawPlan, effCalls);
  }

  const revisingSuggestion = !auto && Boolean(conv.pendingPlanHash);
  const exitCalls = revisingSuggestion ? 0 : conv.exitPlanCalls;
  if (!isComplexPlanText(rawPlan, exitCalls)) {
    if (!auto) {
      clearPending();
      dismissProposalIfActive(proposalsDir, cid, (p) => p.kind === 'plan');
    }
    if (hadLog || !auto) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return allowWithExitPlanLicense(rawPlan, exitCalls);
  }
  if (revisingSuggestion && conv.pendingPlanHash === planHash && conv.lastSuggestedPlanHash === planHash) {
    if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return allowWithExitPlanLicense(rawPlan, exitCalls);
  }
  clearPending();
  let planFilePath = '';
  try {
    fs.mkdirSync(pluginDataDir, { recursive: true });
    const candidatePath = path.join(pluginDataDir, `${cid}.plan-${planHash}.md`);
    fs.writeFileSync(candidatePath, rawPlan, 'utf8');
    planFilePath = candidatePath;
    conv.lastPlanFile = planFilePath;
    if (!conv.planFiles.includes(planFilePath)) conv.planFiles = conv.planFiles.concat(planFilePath).slice(-10);
  } catch {}

  if (auto && quotaPolicy.healthy && conv.autoCalls < prefs.opusGateMaxAutoPerSession) {
    conv.autoCalls += 1;
    conv.exitPlanCalls += 1;
    conv.planGateDeniedEpoch = conv.execEpoch;
    conv.pendingPlanHash = planHash;
    conv.pendingPlanReason = 'Plan finalized via exit_plan_mode';
    conv.blockingPlanHash = planHash;
    removeProposalFile(proposalsDir, cid);
    persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    const dispatchInstr =
      quotaPolicy.reviewerModel === 'codex'
        ? `Invoke the read-only \`codex_review\` MCP tool from \`maga-codex\` (do NOT call \`swarm\`) to review this plan before implementing; if \`codex_review\` errors (missing binary, relay allowlist block, timeout, or invalid schema), treat the gate as NOT passed (fail-closed — never silently approve; rerun or invoke \`review-opus\` manually).`
        : `Load the \`opus-gate\` skill and invoke \`swarm\` with one read-only ${quotaPolicy.label} worker \`${quotaPolicy.workerName}\` (\`model: "${quotaPolicy.recommendedModelId}"\`) to review this plan before implementing. Omit fork. Cap to <= 3 batched read/verify turns + 1 \`post_message\` turn (forbid \`npm test\`, \`node --test\`, \`/tmp\` probes, or file writes — coordinator supplies test evidence). Keep \`${quotaPolicy.workerName}\` alive in \`waiting\` state across \`REVISE\`/\`HOLD\` or mid-task checkpoints (never \`kill\` on \`HOLD\`/\`REVISE\`; \`kill\` does NOT approve).`;
    return {
      decision: 'deny',
      reason:
        `[MAGA Review Gate · plan] Complex plan detected before execution.` +
        (planFilePath ? ` Plan saved to: ${sanitizePathDisplay(planFilePath)}.` : '') +
        ` ${dispatchInstr}` +
        ` Ask the reviewer to verify <=3 user-observable ACs (including 1 empty/cold-start/dirty-real case), their real-environment observation method, and the riskiest unverified external-boundary assumption before execution.` +
        ` After applying review feedback (or to proceed without review), re-call \`exit_plan_mode\` — it will be allowed through.`,
    };
  }

  conv.exitPlanCalls += 1;
  conv.pendingPlanHash = planHash;
  conv.pendingPlanReason = 'Plan finalized via exit_plan_mode';
  if (auto) conv.acknowledgedPlanHash = planHash;
  const curProp = readJsonSafe(getProposalPath(proposalsDir, cid), null);
  if (
    conv.lastSuggestedPlanHash !== planHash &&
    !(curProp?.dismissed === true && curProp?.dismissedDiffHash === planHash)
  ) {
    const effectiveGitRoot = resolveEffectiveGitRoot(conv.touchedAbsFiles, payload.cwd || '');
    publishProposal(proposalsDir, cid, {
      kind: 'plan', source: 'hook', reason: 'Plan finalized via exit_plan_mode', diffHash: planHash,
      changedFiles: conv.touchedAbsFiles.length,
      planFiles: planFilePath ? [planFilePath] : [], worktreeRoot: effectiveGitRoot, conv, quota, quotaPolicy,
      now,
    });
    conv.lastSuggestedPlanHash = planHash;
  }
  persistConvState(convFile, conv, touchLogFile, pluginDataDir);
  return allowWithExitPlanLicense(rawPlan, exitCalls);
}
