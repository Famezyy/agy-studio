import { defineLazyService } from '../registry.mjs';

defineLazyService([
  'opus.quota.save', 'opus.status.get', 'opus.proposal.dismiss', 'opus.handoff.build',
  'opus.boostHandoff.build', 'opus.plugin.sync',
], () => import('../../services/opus-gate-service.mjs'), 'handleOpusGateRpc');

defineLazyService([
  'opus.glmConfig.get', 'opus.glmConfig.save', 'opus.glmConfig.test',
], () => import('../../services/glm-review-service.mjs'), 'handleGlmReviewRpc');

defineLazyService(['fleet.plugin.sync'], () => import('../../services/fleet-service.mjs'), 'handleFleetRpc');

defineLazyService([
  'codex.plugin.sync', 'codex.status', 'codex.config.save', 'codex.login.start',
  'codex.mcpJobs.list', 'codex.mcpJobs.steer', 'codex.mcpJobs.interrupt', 'codex.mcpJobs.openTui',
], () => import('../../services/codex-service.mjs'), 'handleCodexRpc');
