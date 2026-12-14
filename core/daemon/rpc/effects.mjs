import { attachedTargets } from '../env.mjs';
import { invalidateProjectWorkspaceCache } from '../project-workspace.mjs';
import { getBundleHash, rebuildBundleIfNeeded } from '../prefs-bundle.mjs';
import { invalidateWorktreeListCache } from '../worktrees.mjs';

export function createRpcEffects({
  targets = attachedTargets,
  rebuildBundle = rebuildBundleIfNeeded,
  bundleHash = getBundleHash,
  invalidateWorkspace = invalidateProjectWorkspaceCache,
  invalidateWorktrees = invalidateWorktreeListCache,
  invalidateInboxGit = async (repoRoot) => {
    const { invalidateInboxGitCache } = await import('../../../studio/daemon/inbox-git-scan.mjs');
    invalidateInboxGitCache(repoRoot);
  },
  invalidateVerifyLand = async (repoRoot) => {
    const { invalidateVerifyLandCache } = await import('../../../studio/daemon/verify-land-service.mjs');
    invalidateVerifyLandCache(repoRoot);
  },
} = {}) {
  async function updateBundle(callerEntry, reinject = false) {
    rebuildBundle();
    if (callerEntry?.hostConfirmed) {
      callerEntry.injectedBundleHash = bundleHash();
      await callerEntry.updateNewDocScript().catch(() => {});
    }
    // A sibling CDP connection can stall independently of the saving window.
    void Promise.allSettled([...targets.values()].map(async (other) => {
      if (other === callerEntry || !other.hostConfirmed) return;
      await other.updateNewDocScript().catch(() => {});
      if (reinject && other.hostConfirmed) await other.checkAndInject(true);
    }));
  }

  const handlers = {
    bundle: ({ callerEntry }) => updateBundle(callerEntry),
    'bundle:reinject': ({ callerEntry }) => updateBundle(callerEntry, true),
    'cache:projectWorkspace': ({ repoRoot }) => invalidateWorkspace(repoRoot),
    'cache:inboxGit': ({ repoRoot }) => invalidateInboxGit(repoRoot),
    'cache:verifyLand': ({ repoRoot }) => invalidateVerifyLand(repoRoot),
    'cache:worktrees': ({ repoRoot }) => invalidateWorktrees(repoRoot),
  };

  return async function runRpcEffects(effects, context) {
    const { result, payload } = context;
    const repoRoot = result?.repoRoot || payload?.dirPath || '';
    for (const effect of effects) {
      const { name, when } = typeof effect === 'string' ? { name: effect } : effect;
      if (when ? when(context) : result?.ok !== false) {
        await handlers[name]({ ...context, repoRoot });
      }
    }
  };
}

export const runRpcEffects = createRpcEffects();
