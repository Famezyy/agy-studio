import { formatContextTokens, resolveContextLimit, toSafeTokenCount } from '../../studio/shared/context-limit.mjs';
import { pageElements } from './dom.mjs';
import { visitHostFibers } from './env.mjs';

export function findTrajectorySlice(curCid, { requireCidMatch = false } = {}) {
  for (const viewport of pageElements('[data-testid="autoscroll-viewport"], .overflow-y-auto')) {
    const slice = visitHostFibers(35, fiber => {
      const value = fiber.memoizedProps?.trajectorySlice;
      if (!Array.isArray(value?.stepsInSlice)) return;
      const cid = value.conversationId || value.cascadeId;
      if ((cid && cid === curCid) || (!requireCidMatch && (!curCid || !cid))) return value;
    }, viewport, { ancestors: true });
    if (slice) return slice;
  }
  return null;
}

const sliceStart = slice => toSafeTokenCount(slice.startIndex ?? slice.stepOffset);

export function isTrajectorySliceAtTail(slice) {
  const steps = slice?.stepsInSlice;
  if (!Array.isArray(steps) || !steps.length || slice.hasMoreAfter === true || slice.isTail === false || slice.isAtTail === false) return false;
  const total = toSafeTokenCount(slice.totalStepCount ?? slice.numTotalSteps ?? slice.totalSteps);
  if (!total) return true;
  const start = sliceStart(slice);
  if (start !== null) return start + steps.length >= total;
  const end = toSafeTokenCount(slice.endIndex);
  return end === null || end >= total || (end === total - 1 && steps.length >= total);
}

function generatorFor(slice, executionId, stepIndex, absolute) {
  const entries = slice.generatorMetadatasInSlice;
  if (!Array.isArray(entries)) return;
  let indexed;
  for (const gm of entries) {
    if (!gm) continue;
    const id = gm.executionId || gm.metadata?.executionId;
    if (id && executionId) {
      if (id === executionId) return gm;
      continue;
    }
    const matches = value => {
      const index = toSafeTokenCount(value);
      return index === stepIndex || index === absolute;
    };
    if (matches(gm.stepIndex) || matches(gm.lastStepIndex) || gm.stepIndices?.some?.(matches)) indexed = gm;
  }
  return indexed;
}

export function readLiveTrajectoryContext(cid, { contextLimitOverride = 0, activeModelLabel = '', envKey = '', exactModelLimits } = {}) {
  if (!cid) return null;
  const slice = findTrajectorySlice(cid, { requireCidMatch: true });
  if (!isTrajectorySliceAtTail(slice)) return null;
  for (let i = slice.stepsInSlice.length - 1; i >= 0; i--) {
    const step = slice.stepsInSlice[i], meta = step?.metadata, usage = meta?.modelUsage;
    if (!usage || step.type === 23 || step.step?.case === 'checkpoint' ||
        meta.isSubagent || meta.subagentCascadeId || (meta.cascadeId && meta.cascadeId !== cid)) continue;
    const inputTokens = toSafeTokenCount(usage.inputTokens ?? 0);
    const cacheReadTokens = toSafeTokenCount(usage.cacheReadTokens ?? 0);
    if (inputTokens === null || cacheReadTokens === null) continue;
    const ctxTokens = toSafeTokenCount(inputTokens + cacheReadTokens);
    if (ctxTokens === null || (!ctxTokens && (step.status !== 3 || (usage.inputTokens ?? usage.cacheReadTokens) == null))) continue;

    const absolute = (sliceStart(slice) ?? 0) + i, stepIndex = toSafeTokenCount(step.stepIndex) ?? absolute;
    const executionId = meta.executionId || step.executionId || '';
    const gm = generatorFor(slice, executionId, stepIndex, absolute), planner = gm?.plannerConfig;
    const modelName = planner?.modelName || usage.model || gm?.modelName || '';
    const planModel = planner?.planModel || gm?.planModel || '';
    const verifiedCallLimit = [gm?.contextWindow?.maxTokens, gm?.maxContextTokens, planner?.truncationThresholdTokens]
      .map(toSafeTokenCount).find(Boolean);
    // Compare picker text only to invalidate a static mapping, never to select one.
    const normalize = label => String(label).trim().toLowerCase().replace(/^models\//, '').replace(/[^a-z0-9]/g, '');
    const active = normalize(activeModelLabel).replace(/(low|medium|high|thinking)$/, '');
    const switched = active && ![modelName, planModel].some(id => {
      const name = normalize(id);
      return name && (name === active || name.startsWith(active) && !/\d/.test(active));
    });
    const { limit, source, limitLabel } = resolveContextLimit({
      contextLimitOverride, verifiedCallLimit, modelName, planModel, exactModelLimits: switched ? {} : exactModelLimits,
    });
    const usedLabel = formatContextTokens(ctxTokens), responseOutputTokens = toSafeTokenCount(usage.responseOutputTokens);
    const outputTokens = toSafeTokenCount(usage.outputTokens) || responseOutputTokens || 0;
    return {
      cascadeId: cid, envKey, source: 'trajectory-fallback', hasData: true, hasLimit: Boolean(limit),
      ctxTokens, inputTokens, cacheReadTokens, outputTokens, responseOutputTokens,
      thinkingOutputTokens: toSafeTokenCount(usage.thinkingOutputTokens), cacheWriteTokens: toSafeTokenCount(usage.cacheWriteTokens),
      limitTokens: limit, limitSource: source, limitLabel, usedLabel,
      pct: limit ? Math.min(100, Math.round(ctxTokens / limit * 100)) : null,
      ratioText: limit ? usedLabel + ' / ' + limitLabel : usedLabel + ' tokens',
      outText: outputTokens ? 'Out ' + formatContextTokens(outputTokens) : '',
      modelName, planModel, stepIndex, executionId,
    };
  }
  return null;
}
