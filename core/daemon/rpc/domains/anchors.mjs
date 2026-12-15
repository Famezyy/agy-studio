import { defineLazyService } from '../registry.mjs';

defineLazyService(
  ['anchors.status.get', 'anchors.handoff.create', 'anchors.plugin.sync'],
  () => import('../../services/memory-rules-service.mjs'), 'handleAnchorsRpc'
);
