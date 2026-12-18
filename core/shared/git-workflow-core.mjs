import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveExistingPrefixRealpath, isInsideDir, CASE_INSENSITIVE_FS, DEFAULT_PROTECTED_BRANCHES, getProtectedBranchesForRepo, getRealPathPreserveCase, normalizePolicyKey } from './git-paths.mjs';
import { VALID_WORKFLOW_MODES, findMatchingProjectEntry, resolveProjectMode, sanitizeExcludeList } from './repo-profile.mjs';
import { expandHome, parseCommandWrapper, tokenizeSegment } from './shell-parser.mjs';

export { VALID_WORKFLOW_MODES, resolveExistingPrefixRealpath, isInsideDir };
export const PROTECTED_BRANCHES = DEFAULT_PROTECTED_BRANCHES;
const VALID_MODE_SET = new Set(VALID_WORKFLOW_MODES);
const ENGINE_MARKER_RE = /studio[\\/]plugin[\\/]maga-git-workflow[\\/]hooks[\\/]git-guard\.mjs|\.githooks[\\/]guard-main-branch\.mjs/;

export function gitExecEnv() {
  return { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
}

export function getDefaultStateDir(explicit) {
  return path.resolve(
    explicit || process.env.ANTI_CLAUDE_STATE_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude')
  );
}

const realpathNative = fs.realpathSync.native || fs.realpathSync;

export function findNearestGitCandidateDir(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') {
    return { existingDir: '', hasGitHint: false, gitHintRoot: '', isBareHint: false };
  }
  let cur = path.resolve(expandHome(dirPath));
  while (true) {
    try {
      const st = fs.statSync(cur, { throwIfNoEntry: false });
      if (st && st.isDirectory()) break;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) {
      return { existingDir: '', hasGitHint: false, gitHintRoot: '', isBareHint: false };
    }
    cur = parent;
  }

  let probe = cur;
  while (true) {
    try {
      const gitEntry = fs.lstatSync(path.join(probe, '.git'), { throwIfNoEntry: false });
      if (gitEntry) return { existingDir: cur, hasGitHint: true, gitHintRoot: probe, isBareHint: false };
      const headEntry = fs.lstatSync(path.join(probe, 'HEAD'), { throwIfNoEntry: false });
      const objEntry = fs.lstatSync(path.join(probe, 'objects'), { throwIfNoEntry: false });
      if (headEntry && objEntry && objEntry.isDirectory()) {
        return { existingDir: cur, hasGitHint: true, gitHintRoot: probe, isBareHint: true };
      }
    } catch {}
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  return { existingDir: cur, hasGitHint: false, gitHintRoot: '', isBareHint: false };
}

export function resolveGitContextDetailed(dirPath) {
  const { existingDir, hasGitHint, gitHintRoot, isBareHint } = findNearestGitCandidateDir(dirPath);
  if (!existingDir || !hasGitHint) {
    return { ctx: null, error: null, hasGitHint: false, gitHintRoot: '', isBareHint: false };
  }

  let topAndGit = '';
  try {
    topAndGit = execFileSync('git', ['-C', existingDir, 'rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      env: gitExecEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const timedOut = Boolean(err?.killed && err?.signal === 'SIGTERM');
    return {
      ctx: null,
      error: timedOut ? 'git rev-parse timed out' : `git rev-parse failed (${String(err?.message || 'error').split('\n')[0]})`,
      hasGitHint: true,
      gitHintRoot,
      isBareHint,
    };
  }

  const lines = topAndGit.trim().split(/\r?\n/);
  if (lines.length < 3) {
    return { ctx: null, error: null, hasGitHint: true, gitHintRoot, isBareHint };
  }

  const topLevel = getRealPathPreserveCase(lines[0].trim());
  const gitDir = getRealPathPreserveCase(path.resolve(existingDir, lines[1].trim()));
  const commonDir = getRealPathPreserveCase(path.resolve(existingDir, lines[2].trim()));
  const commonDirKey = normalizePolicyKey(commonDir);
  const isLinkedWorktree = normalizePolicyKey(gitDir) !== commonDirKey;
  const mainRoot = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : topLevel;

  let branch = null;
  let detached = false;
  try {
    const out = execFileSync('git', ['-C', existingDir, 'symbolic-ref', '--short', 'HEAD'], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      env: gitExecEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    branch = out || null;
  } catch {
    branch = null;
    detached = true;
  }

  const merging = fs.existsSync(path.join(gitDir, 'MERGE_HEAD'));
  return {
    ctx: {
      topLevel,
      gitDir,
      commonDir,
      commonDirKey,
      mainRoot,
      branch,
      detached,
      merging,
      isLinkedWorktree,
    },
    error: null,
    hasGitHint: true,
  };
}

export function resolveGitContext(dirPath) {
  return resolveGitContextDetailed(dirPath).ctx;
}

export function readWorkflowPolicy({ stateDir = '', policyFile = '' } = {}) {
  const target = policyFile || path.join(getDefaultStateDir(stateDir), 'git-workflow-policy.json');
  const defaults = {
    schema: 1,
    defaultMode: 'observe',
    blockForcePushProtected: true,
    projects: {},
  };
  try {
    if (!fs.existsSync(target)) return defaults;
    const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
    const defaultMode = VALID_MODE_SET.has(raw.defaultMode) ? raw.defaultMode : 'observe';
    const projects = raw.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects) ? raw.projects : {};
    return {
      schema: 1,
      defaultMode,
      blockForcePushProtected: raw.blockForcePushProtected !== false,
      ...(typeof raw.blockPushTags === 'boolean' ? { blockPushTags: raw.blockPushTags } : {}),
      projects,
    };
  } catch {
    return defaults;
  }
}

const LOCAL_AGENTS_HOOK_PATH_RE = /(?:^|[\\/])\.agents[\\/]hooks[\\/]/i;

export function resolveLocalHookCommonDirKey(opts = {}) {
  if (!opts?.isLocalRepoHook) return '';
  if (typeof opts._resolvedLocalHookCommonDirKey === 'string') {
    return opts._resolvedLocalHookCommonDirKey;
  }
  if (typeof opts.localRepoCommonDir === 'string' && opts.localRepoCommonDir.trim()) {
    return normalizePolicyKey(opts.localRepoCommonDir.trim());
  }
  let candidateDir =
    typeof opts.localRepoRoot === 'string' && opts.localRepoRoot.trim() ? opts.localRepoRoot.trim() : '';
  if (!candidateDir && typeof opts.hookScriptPath === 'string' && LOCAL_AGENTS_HOOK_PATH_RE.test(opts.hookScriptPath)) {
    candidateDir = path.dirname(path.resolve(opts.hookScriptPath));
  }
  if (!candidateDir) return '';
  const ctx = resolveGitContext(candidateDir);
  return ctx?.commonDirKey || '';
}

export function isForeignRepoForLocalHook(ctx, opts = {}) {
  const localKey = resolveLocalHookCommonDirKey(opts);
  if (!localKey || !ctx) return false;
  if (ctx.commonDirKey) return ctx.commonDirKey !== localKey;
  if (ctx.mainRoot) return normalizePolicyKey(path.join(ctx.mainRoot, '.git')) !== localKey;
  return false;
}

// Preserve an omitted setting until the project's effective mode is known.
function resolveBlockPushTags(mode, entry, policy) {
  if (typeof entry?.blockPushTags === 'boolean') return entry.blockPushTags;
  if (typeof policy?.blockPushTags === 'boolean') return policy.blockPushTags;
  return mode === 'worktree-only';
}

export function resolveEffectiveProjectPolicy(ctx, policy, opts = {}) {
  const forced = opts?.forcedPolicy;
  if (forced && typeof forced === 'object' && !isForeignRepoForLocalHook(ctx, opts)) {
    const mode = VALID_MODE_SET.has(forced.mode) ? forced.mode : 'worktree-only';
    const prot = getProtectedBranchesForRepo(ctx?.commonDir || '', forced.protectedBranches || null);
    return {
      mode,
      blockForcePushProtected: forced.blockForcePushProtected !== false,
      blockPushTags: resolveBlockPushTags(mode, forced),
      protectedBranches: prot,
      localOnlyPaths: Array.isArray(forced.localOnlyPaths) ? forced.localOnlyPaths : [],
      source: 'local-guardrail',
      entry: null,
    };
  }

  const projects = policy?.projects || {};
  const { entry: matchedEntry, source } = findMatchingProjectEntry(projects, {
    commonDirKey: ctx?.commonDirKey || '',
    mainRoot: ctx?.mainRoot || '',
  });

  const fallbackMode = VALID_MODE_SET.has(policy?.defaultMode) ? policy.defaultMode : 'observe';
  const mode = resolveProjectMode(matchedEntry, fallbackMode);
  const prot = getProtectedBranchesForRepo(ctx?.commonDir || '', source === 'project' ? matchedEntry?.protectedBranches || null : null);
  return {
    mode,
    blockForcePushProtected: policy?.blockForcePushProtected !== false,
    blockPushTags: resolveBlockPushTags(mode, matchedEntry, policy),
    protectedBranches: prot,
    localOnlyPaths: source === 'project' && Array.isArray(matchedEntry?.localOnlyPaths) ? matchedEntry.localOnlyPaths : [],
    sanitizeExclude: source === 'project' ? sanitizeExcludeList(matchedEntry?.sanitizeExclude) : [],
    source,
    entry: matchedEntry,
  };
}

function extractCommandTargetsFromHookDef(rawCmd) {
  const tokens = tokenizeSegment(String(rawCmd || '').trim());
  if (tokens.length === 0) return '';
  const { cmdTokens } = parseCommandWrapper(tokens);
  if (cmdTokens.length === 0) return '';
  const exe = path.basename(cmdTokens[0]).toLowerCase();
  if (exe === 'node' || exe === 'node.exe' || exe === 'bun' || exe === 'deno') {
    for (let i = 1; i < cmdTokens.length; i += 1) {
      if (!cmdTokens[i].startsWith('-')) return cmdTokens[i];
    }
    return '';
  }
  return cmdTokens[0];
}

export function hasValidLocalGuardrail(mainRoot) {
  if (!mainRoot) return false;
  try {
    const realMain = realpathNative(mainRoot);
    const agentsDir = path.join(realMain, '.agents');
    const hooksDir = path.join(agentsDir, 'hooks');
    const hooksJsonPath = path.join(agentsDir, 'hooks.json');
    if (!fs.existsSync(hooksJsonPath)) return false;

    const parsed = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
    const guardCfg = parsed && typeof parsed === 'object' ? parsed['maga-git-guardrail'] : null;
    if (!guardCfg || typeof guardCfg !== 'object') return false;

    const preHandlers = Array.isArray(guardCfg.PreToolUse) ? guardCfg.PreToolUse : [];
    if (preHandlers.length === 0) return false;

    const commands = [];
    for (const entry of preHandlers) {
      if (entry && typeof entry.command === 'string') commands.push(entry.command);
      if (Array.isArray(entry?.hooks)) {
        for (const sub of entry.hooks) {
          if (sub && typeof sub.command === 'string') commands.push(sub.command);
        }
      }
    }
    if (commands.length === 0) return false;

    for (const cmd of commands) {
      const rawScript = extractCommandTargetsFromHookDef(cmd);
      if (!rawScript) return false;
      const absScript = path.resolve(agentsDir, expandHome(rawScript));
      if (!fs.existsSync(absScript)) return false;
      const realScript = realpathNative(absScript);
      const realHooksDir = fs.existsSync(hooksDir) ? realpathNative(hooksDir) : hooksDir;
      if (!isInsideDir(realScript, realHooksDir)) return false;
      const a = CASE_INSENSITIVE_FS ? realScript.toLowerCase() : realScript;
      const b = CASE_INSENSITIVE_FS ? realHooksDir.toLowerCase() : realHooksDir;
      if (a === b) return false;

      const body = fs.readFileSync(realScript, 'utf8');
      if (!ENGINE_MARKER_RE.test(body)) return false;
    }
    return true;
  } catch {
    return false;
  }
}
