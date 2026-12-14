import { defineServiceRpc } from '../registry.mjs';

async function handleOpus(action, payload) {
  const { handleOpusGateRpc } = await import('../../../../studio/daemon/opus-gate-service.mjs');
  return handleOpusGateRpc(action, payload);
}

for (const name of [
  'opus.quota.save', 'opus.status.get', 'opus.proposal.dismiss', 'opus.handoff.build',
  'opus.boostHandoff.build', 'opus.plugin.sync',
]) {
  defineServiceRpc(name, handleOpus);
}

defineServiceRpc('fleet.plugin.sync', async (action, payload) => {
  const { handleFleetRpc } = await import('../../../../studio/daemon/fleet-service.mjs');
  return handleFleetRpc(action, payload);
});

async function handleCodex(action, payload) {
  const { handleCodexRpc } = await import('../../../../studio/daemon/codex-service.mjs');
  return handleCodexRpc(action, payload);
}

defineServiceRpc('codex.plugin.sync', handleCodex);
defineServiceRpc('codex.status', handleCodex);
defineServiceRpc('codex.config.save', handleCodex);
defineServiceRpc('codex.login.start', handleCodex);

async function handleMission(action, payload) {
  let mod;
  try {
    mod = await import('../../../../studio/daemon/mission-service.mjs');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') return { ok: false, code: 'mission_service_unavailable' };
    throw err;
  }
  return mod.handleMissionRpc(action, payload);
}

for (const name of [
  'mission.status.get',
  'mission.contract.draft',
  'mission.contract.arm',
  'mission.control.pause',
  'mission.control.kill',
  'mission.control.steer',
]) {
  defineServiceRpc(name, handleMission);
}
