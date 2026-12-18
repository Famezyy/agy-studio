import fs from 'node:fs';
import { PENDING_HOST_SEED_FILE } from '../../env.mjs';
import { collectOverviewSnapshotAsync } from '../../overview-catalog.mjs';
import { loadStudioPrefs, saveStudioPrefsAsync, saveUiPrefsAsync } from '../../prefs-bundle.mjs';
import { conversationOptions, defineRpc, defineLazyService } from '../registry.mjs';

defineRpc('studio.uiPrefs.save', { handler: async (payload) => await saveUiPrefsAsync(payload), effects: ['bundle:reinject'] });
defineRpc('studio.hostSeed.clear', {
  handler: () => {
    try {
      fs.rmSync(PENDING_HOST_SEED_FILE, { force: true });
    } catch {}
    return { ok: true };
  },
  effects: ['bundle'],
});
defineRpc('studio.prefs.get', { handler: () => ({ ok: true, prefs: loadStudioPrefs() }) });
defineRpc('studio.prefs.save', { handler: async (payload) => await saveStudioPrefsAsync(payload), effects: ['bundle:reinject'] });
defineRpc('studio.overview.get', { handler: (payload) => collectOverviewSnapshotAsync(payload) });

function desktopInboxItem(item, isRemote) {
  const { id, kind, cid, title, summary, meta } = item;
  const eligible = (action) => !isRemote && item.actions.some(({ id }) => id === action);
  return {
    id, kind, cid, rootCid: meta.rootCid || item.parentCid || cid,
    projectId: isRemote ? '' : meta.projectId || '',
    remoteHostId: isRemote ? item.hostId : '', isRemote, readOnly: isRemote,
    title, summary, waitingStepSha: meta.waitingStepHash || '',
    ...(!isRemote ? { worktreePath: item.worktreePath, branch: item.branch } : {}),
    actionEligibility: {
      jump: eligible('jump'), receipt: eligible('receipt'), review: eligible('review'),
      land: eligible('land'), dismiss: eligible('dismiss'),
    },
  };
}

defineRpc('studio.inbox.get', {
  handler: async (payload, caller) => {
    const { buildDecisionInbox, VALID_INBOX_KINDS } = await import('../../services/inbox-service.mjs');
    const inbox = await buildDecisionInbox({
      force: false, projectId: payload?.projectId, liveConversations: payload?.liveConversations,
    }, conversationOptions(caller));
    if (!inbox.ok) return inbox;

    // Remote running indicators belong to the UDS feed only. Local counts retain their original meaning.
    const remote = inbox.remoteItems.filter(item => VALID_INBOX_KINDS.has(item.kind));
    return {
      ok: true, schemaVersion: inbox.schema, generatedAt: inbox.generatedAt,
      items: [
        ...inbox.items.map(item => desktopInboxItem(item, false)),
        ...remote.map(item => desktopInboxItem(item, true)),
      ],
      counts: inbox.counts, coverage: { ...inbox.coverage, remoteCount: remote.length },
    };
  },
});

defineRpc('studio.usage.get', {
  handler: async (payload) => {
    const { collectUsageStatsAsync } = await import('../../services/usage-service.mjs');
    return collectUsageStatsAsync(payload);
  },
});

defineLazyService(
  ['studio.version.get', 'studio.update.check', 'studio.update.start', 'studio.update.get'],
  () => import('../../services/update-service.mjs'), 'handleStudioUpdateRpc'
);

defineLazyService(
  ['studio.appearance.get', 'studio.appearance.upload', 'studio.appearance.clear'],
  () => import('../../services/appearance-service.mjs'), 'handleAppearanceRpc'
);

defineLazyService(['studio.fastIo.sync'], () => import('../../services/fast-io-service.mjs'), 'handleFastIoRpc');

defineLazyService(
  ['studio.guidelines.get', 'studio.guidelines.save', 'studio.guidelines.undo', 'studio.guidelines.dismiss'],
  () => import('../../services/memory-rules-service.mjs'), 'handleWorkingGuidelinesRpc'
);
