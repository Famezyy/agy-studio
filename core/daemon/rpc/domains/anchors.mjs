import { defineServiceRpc } from '../registry.mjs';

async function handleAction(action, payload) {
  const { handleAnchorsRpc } = await import('../../../../studio/daemon/memory-rules-service.mjs');
  return handleAnchorsRpc(action, payload);
}

for (const name of ['anchors.status.get', 'anchors.handoff.create', 'anchors.plugin.sync']) {
  defineServiceRpc(name, handleAction);
}
