import fs from 'node:fs';
import path from 'node:path';
import { isComplexPlanText, readJsonSafe, resolveEffectiveGitRoot, sha1Short } from '../lib/git-landing.mjs';
import { dismissProposalIfActive, getProposalPath, persistConvState, publishProposal } from '../lib/proposal-builder.mjs';
import { evaluateQuotaPolicy, isSelfOrHigherModel } from '../lib/quota-probe.mjs';

const NO_DELEGATION_RE =
  /(?:do not|don't|never|without|no)\s+(?:use\s+|spawn\s+|invoke\s+)?(?:sub-?agents?|invoke_subagent|delegat\w*|workers?|runners?|scouts?)|不(?:要|用|得|需)(?:使用|派发|调用)?子代理|无需子代理/i;

const EXECUTION_LICENSE =
  'Execution license: Resolve routine path, directory, command, and harness errors locally within approved scope (<=2 attempts). ' +
  'Call `enter_plan_mode` only when scope, acceptance criteria, safety, or a material assumption changes, or after 2 failed approaches.';

export function buildPlanDelegationOverwrite(rawPlan, { fleetActive, prefs } = {}) {
  const trimmed = typeof rawPlan === 'string' ? rawPlan.trim() : '';
  if (!trimmed || /^Execution license:/im.test(trimmed)) return null;
  let plan = rawPlan + '\n\n' + EXECUTION_LICENSE;
  if (fleetActive && !NO_DELEGATION_RE.test(trimmed)) {
    const codexEnabled = prefs?.codexPluginEnabled !== false && prefs?.codexExecEnabled === true;
    const agent = '`invoke_subagent` (2-6 parallel `worker`/`scout` slices or `runner` loops)';
    plan += '\nAuthorized delegation: ' + (codexEnabled
      ? '`codex_exec` (bounded non-UI logic, single writer per worktree) and ' + agent + ' count as executing this plan.'
      : agent + ' counts as executing this plan.');
  }
  return { plan };
}

function saveSnapshot(pluginDataDir, cid, hash, rawPlan) {
  const file = path.join(pluginDataDir, `${cid}.plan-${hash}.md`);
  try {
    fs.mkdirSync(pluginDataDir, { recursive: true });
    fs.writeFileSync(file, rawPlan, { flag: 'wx', mode: 0o444 });
  } catch (err) {
    if (err.code !== 'EEXIST') return '';
    try {
      if (fs.readFileSync(file, 'utf8') !== rawPlan) return '';
    } catch { return ''; }
  }
  return file;
}

export function evaluate(event, ctx) {
  if (event !== 'PreToolUse' || ctx.toolName !== 'exit_plan_mode') return null;
  const { args, payload, opusReviewEnabled, prefs, conv, hadLog, convFile, touchLogFile, pluginDataDir, proposalsDir, cid, quota, now } = ctx;
  const rawPlan = typeof args.plan === 'string' ? args.plan : '';
  const overwrite = buildPlanDelegationOverwrite(rawPlan, ctx);
  const result = overwrite ? { decision: 'allow', overwrite } : null;
  const persist = () => persistConvState(convFile, conv, touchLogFile, pluginDataDir);
  if (!opusReviewEnabled || !prefs.opusGateCheckpoints.plan || !rawPlan.trim()) {
    if (hadLog) persist();
    return result;
  }

  const planHash = sha1Short('exit_plan_mode:' + rawPlan);
  const complex = isComplexPlanText(rawPlan);
  if (conv.lastPlanFile && conv.lastPlanFile !== path.join(pluginDataDir, `${cid}.plan-${planHash}.md`)) {
    conv.planFiles = conv.planFiles.filter(file => file !== conv.lastPlanFile);
    conv.lastPlanFile = '';
  }
  const planFilePath = complex ? saveSnapshot(pluginDataDir, cid, planHash, rawPlan) : '';
  if (planFilePath) {
    conv.lastPlanFile = planFilePath;
    if (!conv.planFiles.includes(planFilePath)) conv.planFiles = conv.planFiles.concat(planFilePath).slice(-10);
  }

  const policy = evaluateQuotaPolicy(prefs, quota, { kind: 'plan' });
  if (!complex || prefs.opusGateMode !== 'semi' || conv.lastAuditedPlanHash === planHash ||
      isSelfOrHigherModel(policy.reviewerModel, payload.modelName)) {
    conv.pendingPlanHash = '';
    conv.pendingPlanReason = '';
    dismissProposalIfActive(proposalsDir, cid, p => p.kind === 'plan' && p.source === 'hook');
  } else {
    conv.pendingPlanHash = planHash;
    conv.pendingPlanReason = 'Plan finalized via exit_plan_mode';
    const current = readJsonSafe(getProposalPath(proposalsDir, cid), null);
    if (conv.lastSuggestedPlanHash !== planHash && !(current?.dismissed && current.dismissedDiffHash === planHash)) {
      publishProposal(proposalsDir, cid, {
        kind: 'plan', source: 'hook', reason: conv.pendingPlanReason, diffHash: planHash,
        changedFiles: conv.touchedAbsFiles.length, planFiles: planFilePath ? [planFilePath] : [],
        worktreeRoot: resolveEffectiveGitRoot(conv.touchedAbsFiles, payload.cwd || ''),
        conv, quota, quotaPolicy: policy, now,
      });
      conv.lastSuggestedPlanHash = planHash;
    }
  }
  persist();
  return result;
}
