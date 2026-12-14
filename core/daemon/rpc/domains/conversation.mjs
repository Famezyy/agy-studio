import { isCascadeWriteActiveOrRecent } from '../../remote/cascade-lock.mjs';
import { defineRpc } from '../registry.mjs';

defineRpc('conversation.subagentMetrics.get', {
  handler: async (payload) => {
    const { collectSubagentMetrics } = await import('../../services/subagent-metrics.mjs');
    return collectSubagentMetrics(payload);
  },
});
defineRpc('conversation.resumeState.get', {
  handler: async (payload) => {
    const cid = typeof payload.cascadeId === 'string' ? payload.cascadeId.trim() : '';
    if (cid && isCascadeWriteActiveOrRecent(cid)) {
      return { ok: true, cascadeId: cid, interrupted: false, active: true, reason: 'remote_write_active' };
    }
    const { collectResumeState } = await import('../../services/resume-detector.mjs');
    return collectResumeState(payload);
  },
});
defineRpc('conversation.backgroundTasks.get', {
  handler: async (payload, callerEntry) => {
    const { collectBackgroundTaskStates } = await import('../../services/bg-task-status.mjs');
    const conversationsDir = callerEntry?.endpoint?.conversationsDir;
    return collectBackgroundTaskStates(payload, conversationsDir ? { conversationsDir } : {});
  },
});
