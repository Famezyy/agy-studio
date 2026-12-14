// Public overview API. RPC domains import the services directly so they
// never depend on this request adapter or on the dispatcher it loads.
export { normalizeNumstatPath, parseNumstatZ, readOverviewGitStatusAsync } from './git-exec.mjs';
export {
  collectOverviewSnapshot, collectOverviewSnapshotAsync, createLocalAgent, createLocalSkill, sanitizeSkillFolderName,
} from './overview-catalog.mjs';
export {
  invalidateProjectWorkspaceCache, readGitCommitDetailAsync, readProjectWorkspaceStatusAsync,
} from './project-workspace.mjs';

export async function handleProjectRpcRequest(rawPayload, callerEntry = null) {
  let req;
  try {
    req = JSON.parse(String(rawPayload || '{}'));
  } catch {
    return null;
  }
  if (!req?.reqId || !req.action) return null;
  const { dispatchRpc } = await import('./rpc/dispatch.mjs');
  return dispatchRpc(req, callerEntry);
}
