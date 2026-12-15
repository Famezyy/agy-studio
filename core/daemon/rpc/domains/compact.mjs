import { defineLazyService } from '../registry.mjs';

defineLazyService([
  'compact.status.get',
  'compact.request.claim',
  'compact.request.commit',
  'compact.request.release',
  'compact.request.dismiss',
  'compact.plugin.sync',
], () => import('../../services/auto-compact-service.mjs'), 'handleAutoCompactRpc');
