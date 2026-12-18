import { defineLazyService } from '../registry.mjs';

defineLazyService(
  ['anchors.status.get', 'anchors.handoff.create', 'anchors.plugin.sync',
    'anchors.candidates.get', 'anchors.candidate.dismiss', 'anchors.candidate.promote'],
  () => import('../../services/memory-rules-service.mjs'), 'handleAnchorsRpc'
);
