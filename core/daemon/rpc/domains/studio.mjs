import fs from 'node:fs';
import { PENDING_HOST_SEED_FILE } from '../../env.mjs';
import { collectOverviewSnapshotAsync } from '../../overview-catalog.mjs';
import { loadStudioPrefs, saveStudioPrefsAsync, saveUiPrefsAsync } from '../../prefs-bundle.mjs';
import { defineRpc, defineLazyService } from '../registry.mjs';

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
