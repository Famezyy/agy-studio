import fs from 'node:fs';
import path from 'node:path';
import { NATIVE_PROJECTS_DIR } from '../../env.mjs';
import { readProjectWorkspaceStatusAsync } from '../../project-workspace.mjs';
import {
  deleteProjectScheduledTask,
  isPathInsideDir,
  readProjectContext,
  saveProjectContext,
  saveProjectScheduledTask,
} from '../../projects.mjs';
import { defineRpc, defineLazyService } from '../registry.mjs';

function listContexts(payload) {
  const paths = Array.isArray(payload.paths) ? payload.paths.slice(0, 80) : [];
  const projectIds = Array.isArray(payload.projectIds) ? payload.projectIds.slice(0, 120) : [];
  const contexts = {};
  for (const raw of paths) {
    const res = readProjectContext(raw);
    if (res.ok) contexts[raw] = res;
  }
  const projectMtimes = {};
  for (const rawId of projectIds) {
    const id = String(rawId || '').trim();
    if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) continue;
    const projFile = path.join(NATIVE_PROJECTS_DIR, `${id}.json`);
    if (!isPathInsideDir(NATIVE_PROJECTS_DIR, projFile)) continue;
    try {
      const st = fs.statSync(projFile, { throwIfNoEntry: false });
      if (st?.isFile()) projectMtimes[id] = Math.floor(st.mtimeMs);
    } catch {}
  }
  return { ok: true, contexts, projectMtimes };
}

defineRpc('project.context.list', { handler: listContexts });
defineRpc('project.context.read', { handler: ({ dirPath }) => readProjectContext(dirPath) });
defineRpc('project.context.save', { handler: (payload) => saveProjectContext(payload) });
defineRpc('project.map.read', {
  handler: async ({ dirPath, conversations }) => {
    const { readProjectMap } = await import('../../services/project-map.mjs');
    return readProjectMap({ dirPath, conversations });
  },
});
defineRpc('project.workspace.read', {
  handler: ({ dirPath, force, worktreePath }) => readProjectWorkspaceStatusAsync(dirPath, {
    force: Boolean(force),
    worktreePath: typeof worktreePath === 'string' ? worktreePath : '',
  }),
});
defineRpc('project.task.save', { handler: (payload) => saveProjectScheduledTask(payload) });
defineRpc('project.task.delete', { handler: (payload) => deleteProjectScheduledTask(payload) });

defineLazyService(
  ['project.map.synthesize'],
  () => import('../../services/project-map-synthesis.mjs'), 'handleProjectMapSynthesisRpc'
);

defineLazyService(
  ['project.suggestions.get', 'project.suggestionsConfig.get', 'project.suggestionsConfig.save', 'project.suggestionsConfig.test'],
  () => import('../../services/project-suggestions.mjs'), 'handleProjectSuggestionsRpc', { readWorkspaceStatus: readProjectWorkspaceStatusAsync }
);
