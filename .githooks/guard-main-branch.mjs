#!/usr/bin/env node
/**
 * MAGA Repository Guardrail Thin Wrapper.
 * Delegates directly to `<repo>/studio/plugin/maga-git-workflow/hooks/git-guard.mjs`
 * with MAGA's strict worktree-only defaults (`protect-main` + primary worktree lock + `--tags` block).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  PROTECTED_BRANCHES,
  evaluateHookPayload as baseEvaluateHookPayload,
  evaluateHookPayloadDetailed as baseEvaluateHookPayloadDetailed,
  extractGitInvocations,
  isInsideDir,
  recordConversationWorktree,
  resolveGitContext,
  runGuardCli,
  splitShellSegments,
  tokenizeSegment,
} from '../studio/plugin/maga-git-workflow/hooks/git-guard.mjs';

export const MAGA_FORCED_POLICY = {
  mode: 'worktree-only',
  blockForcePushProtected: true,
  blockPushTags: true,
  localOnlyPaths: ['docs/DEVELOPMENT_HISTORY.md', '.agents/skills'],
};

const WRAPPER_OPTS = {
  isLocalRepoHook: true,
  forcedPolicy: MAGA_FORCED_POLICY,
};

export {
  PROTECTED_BRANCHES,
  extractGitInvocations,
  isInsideDir,
  recordConversationWorktree,
  resolveGitContext,
  splitShellSegments,
  tokenizeSegment,
};

export function evaluateHookPayload(payload) {
  return baseEvaluateHookPayload(payload, WRAPPER_OPTS);
}

export function evaluateHookPayloadDetailed(payload) {
  return baseEvaluateHookPayloadDetailed(payload, WRAPPER_OPTS);
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  const realpathNative = fs.realpathSync.native || fs.realpathSync;
  const norm = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
  const canon = (p) => {
    try {
      return norm(realpathNative(p));
    } catch {
      return norm(path.resolve(p));
    }
  };
  try {
    return canon(fileURLToPath(import.meta.url)) === canon(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  runGuardCli(WRAPPER_OPTS);
}
