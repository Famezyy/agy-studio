import { defineServiceRpc } from '../registry.mjs';

async function handleAction(action, payload) {
  const { handleAutoCompactRpc } = await import('../../services/auto-compact-service.mjs');
  return handleAutoCompactRpc(action, payload);
}

for (const name of [
  'compact.status.get',
  'compact.request.claim',
  'compact.request.commit',
  'compact.request.release',
  'compact.request.dismiss',
  'compact.plugin.sync',
]) {
  defineServiceRpc(name, handleAction);
}
