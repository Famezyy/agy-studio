import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HOME, STATE_DIR } from '../../core/shared/state-paths.mjs';
import {
  createRepoWorktreeAsync, loadConversationWorktreeMap, setConversationWorktreeBindingAsync,
} from '../../core/daemon/worktrees.mjs';
import { getSafeCid } from '../../core/shared/cid.mjs';
import { evaluateRepoAccess } from '../../core/shared/codex-core.mjs';
import { execGitAsyncWithRaw } from '../../core/shared/git-paths.mjs';
import { parseProtoFields, readUtf8 } from '../../core/shared/proto-wire.mjs';
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import { inspectSqliteFiles, withReadOnlyDb } from '../../core/shared/sqlite.mjs';
import { parseTranscriptLine, readTranscriptTailSync, transcriptPaths } from '../../core/shared/transcript.mjs';
import { probeCodexAppServerCapabilities } from './mission-app-supervisor.mjs';
import {
  isMissionPathAllowed, snapshotContractFileHashes, verifyPinnedFileHashes,
} from './mission-predicate.mjs';
import { loadQuotaState } from './opus-gate-service.mjs';
import { sanitizeInline } from './receipt-transcript.mjs';

function cleanText(value, limit) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/<\s*(think(?:ing)?|rawThinking|thought|reasoning|analysis)\b[^>]*>[\s\S]*?(?:<\/\s*\1\s*>|$)/gi, '');
  return sanitizeInline(redactSensitiveText(text), limit);
}

export function sanitizeContextPacket(raw, cid) {
  const list = (items) => Array.isArray(items)
    ? items.slice(0, 12).map((item) => cleanText(item, 320)).filter(Boolean) : [];
  return {
    planSummary: cleanText(raw?.planSummary ?? raw?.plan_summary, 1200),
    decisions: list(raw?.decisions),
    rejectedOptions: list(raw?.rejectedOptions ?? raw?.rejected_options),
    constraints: list(raw?.constraints),
    acceptanceCriteria: list(raw?.acceptanceCriteria ?? raw?.acceptance_criteria),
    sourceCid: getSafeCid(cid),
    lineageRefs: list(raw?.lineageRefs ?? raw?.lineage_refs),
  };
}

const proposalCache = new Map();

function primaryMetadata(cid, opts) {
  const dir = opts.conversationsDir || opts.paths?.conversationsDir || process.env.ANTI_CLAUDE_CONVERSATIONS_DIR ||
    path.join(opts.homeDir || HOME, '.gemini', 'antigravity', 'conversations');
  const dbPath = path.join(dir, cid + '.db');
  const meta = inspectSqliteFiles(dbPath);
  if (meta) return { dbPath, meta, shared: false };
  const shared = opts.stateDbPath || path.join(dir, 'state.vscdb');
  return { dbPath: shared, meta: inspectSqliteFiles(shared), shared: true };
}

function primaryChat(cid, { dbPath, meta, shared }) {
  // A shared database must identify the conversation in the query itself.
  const row = withReadOnlyDb(dbPath, (db) => shared
    ? db.prepare('SELECT data FROM trajectory_metadata_blob WHERE cid = ? LIMIT 1').get(cid)
    : db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get(),
  { meta, timeoutMs: 40, walTolerant: true });
  if (!(row?.data instanceof Uint8Array)) return false;
  const fields = parseProtoFields(row.data);
  if (!fields.size) return false;
  const parent = fields.get(5)?.at(-1);
  const root = fields.get(6)?.at(-1);
  if ([parent, root].some((v) => v !== undefined && !(v instanceof Uint8Array))) return false;
  const rootId = readUtf8(root).trim();
  return !readUtf8(parent).trim() && (!rootId || rootId === cid);
}

function argsObject(raw) {
  if (typeof raw === 'string') return parseTranscriptLine(raw);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

function proposalArgs(call) {
  const name = String(call?.name || '').trim();
  const direct = /(?:^|[_:/-])mission_propose$/i.test(name);
  if (!direct && !/(?:^|:)call_mcp_tool$/i.test(name)) return null;
  const args = argsObject(call?.args ?? call?.arguments);
  if (direct || !args) return args;
  const server = args.ServerName ?? args.serverName ?? args.server_name;
  const tool = args.ToolName ?? args.toolName ?? args.tool_name;
  if (!['maga-anchors', 'maga-anchors_maga-anchors'].includes(server) || tool !== 'mission_propose') return null;
  return argsObject(args.Arguments ?? args.arguments);
}

function rejected(result) {
  if (!result) return false;
  if (typeof result === 'string') {
    const obj = argsObject(result);
    return obj
      ? rejected(obj)
      : /"(?:ok|received)"\s*:\s*false|"(?:isError|is_error)"\s*:\s*true|^Error invalid tool call\b/im.test(result);
  }
  if (Array.isArray(result)) return result.some(rejected);
  if (typeof result !== 'object') return false;
  return result.ok === false || result.received === false || result.isError === true ||
    result.is_error === true || Boolean(result.error) || /^(ERROR|FAILED|REJECTED|INVALID)$/i.test(result.status) ||
    [result.content, result.output, result.result, result.text].some(rejected);
}

function latestProposal(steps) {
  const candidates = new Map();
  let pending = [];
  function resultFor(result, fallbackId) {
    const id = result?.tool_call_id || result?.call_id || result?.callId || fallbackId;
    if (id && rejected(result)) candidates.delete(String(id).trim());
  }
  for (const [idx, step] of steps.entries()) {
    if (step.type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls)) {
      const stepNo = step.step_index ?? idx;
      pending = step.tool_calls.map((call, callIdx) => {
        const rawId = String(call?.id || call?.call_id || call?.callId || '').trim();
        const callId = rawId || `step:${stepNo}:${callIdx}`;
        const args = proposalArgs(call);
        const owned = args?.ownedFiles ?? args?.owned_files;
        if (callId && callId.length <= 160 && args?.goal && (args.verifyCommand || args.verify_command) &&
            Array.isArray(owned) && owned.length) {
          candidates.set(callId, { callId, args, stepIdx: stepNo, createdAt: step.created_at || '' });
        }
        return callId;
      });
    } else if (step.type === 'TOOL_RESULT' || step.type === 'GENERIC') {
      resultFor(step, pending.shift());
    } else if (['PLANNER_RESPONSE', 'USER_INPUT', 'CHECKPOINT'].includes(step.type)) {
      pending = [];
    }
    if (Array.isArray(step.tool_results)) {
      for (const result of step.tool_results) resultFor(result, result?.id);
    }
  }
  return [...candidates.values()].at(-1) || null;
}

export function extractLatestMissionProposalFromTranscript(rawCid, opts = {}) {
  const cid = getSafeCid(rawCid);
  if (!cid) return null;
  try {
    const tfPath = transcriptPaths(cid, { brainDir: opts.brainDir || opts.paths?.brainDir }).full;
    const stat = fs.statSync(tfPath, { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) return null;
    const watermark = stat.mtimeMs + ':' + stat.size + ':' + tfPath;
    const cached = proposalCache.get(cid);
    let primaryStamp = '';
    if (typeof opts.verifyPrimaryParentChat === 'function') {
      const result = opts.verifyPrimaryParentChat(cid, opts);
      if (result !== true && !(result?.ok === true && result.isPrimary === true)) return null;
    } else {
      const db = primaryMetadata(cid, opts);
      if (!db.meta) return null;
      primaryStamp = db.dbPath + ':' + db.meta.stamp;
      if (cached?.primaryStamp !== primaryStamp && !primaryChat(cid, db)) return null;
    }
    if (cached?.watermark === watermark && cached.primaryStamp === primaryStamp) return cached.proposal;
    const proposal = latestProposal(readTranscriptTailSync(tfPath));
    if (proposalCache.size >= 128) proposalCache.delete(proposalCache.keys().next().value);
    proposalCache.set(cid, { watermark, primaryStamp, proposal });
    return proposal;
  } catch {
    return null;
  }
}

let capabilityCache;
async function codexAvailable(opts) {
  try {
    if (typeof opts.probeCodexAvailability === 'function') {
      const result = await opts.probeCodexAvailability(opts);
      return result === true || result?.available === true;
    }
    const bin = opts.codexBin || opts.env?.CODEX_BIN || 'codex';
    if (capabilityCache?.bin !== bin || capabilityCache.expires <= Date.now()) {
      capabilityCache = { bin, expires: Date.now() + 60_000, probe: probeCodexAppServerCapabilities(opts) };
    }
    return (await capabilityCache.probe).compatible === true;
  } catch {
    return false;
  }
}

export function missionPolicyOptions(opts) {
  return { stateDir: opts.stateDir || STATE_DIR, homeDir: opts.homeDir, env: opts.env || process.env };
}

export function quotaBelowFloor(floor, opts, pools = ['gemini', 'claude', 'codex']) {
  const snapshot = opts.quotaSnapshot || loadQuotaState({
    quotaStateFile: opts.quotaStateFile || path.join(opts.stateDir || STATE_DIR, 'quota-state.json'),
  });
  return pools.some((pool) => [
    snapshot?.[pool + '5hPct'] ?? snapshot?.[pool]?.fiveHourRemainingPct,
    snapshot?.[pool + 'WeeklyPct'] ?? snapshot?.[pool]?.weeklyRemainingPct,
  ].some((pct) => Number.isFinite(pct) && pct < floor));
}

export async function recommendMissionEngine({
  worktreePath, ownedFiles = [], isProtectedBranch, minQuotaFloorPct = 15,
}, opts = {}) {
  const recommend = (reasonCode, reasonText, codexAvailable = false) => ({
    recommended: codexAvailable ? 'codex' : 'host', reasonCode, reasonText,
    codexAvailable, autoProvisionWorktree: Boolean(isProtectedBranch),
  });
  if (ownedFiles.some((file) => /\.(?:css|scss|html|svg|jsx|tsx)$/i.test(file) ||
      /(?:^|\/)(?:studio\/modules|remote\/pwa)\//i.test(file))) {
    return recommend('ui_scope_host', 'The host can inspect UI changes directly.');
  }
  if (ownedFiles.length > 8) return recommend('broad_scope_host', 'The scope spans more than eight paths.');
  if (!evaluateRepoAccess(worktreePath, missionPolicyOptions(opts)).allowed) {
    return recommend('codex_policy_blocked', 'Codex repository access is restricted.');
  }
  if (quotaBelowFloor(minQuotaFloorPct, opts, ['codex'])) {
    return recommend('codex_quota_low', 'Codex quota is below the mission floor.');
  }
  if (!await codexAvailable(opts)) return recommend('codex_unavailable', 'Codex app-server is unavailable.');
  return recommend('codex_bounded_isolated', 'Codex can work on this bounded scope in an isolated worktree.', true);
}

function missionSlug(mission) {
  const slug = cleanText(mission.goal, 120).toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .slice(0, 32).replace(/^-+|-+$/g, '') || 'task';
  return 'mission-' + slug + '-' + randomBytes(2).toString('hex');
}

async function git(cwd, ...args) {
  const result = await execGitAsyncWithRaw(cwd, ['--literal-pathspecs', ...args]);
  if (!result.ok) throw new Error('migration_git_failed');
  return result.stdout;
}

async function dirtyPaths(cwd) {
  const output = await git(cwd, 'status', '--porcelain', '-z', '--untracked-files=all', '--no-renames');
  return output.split('\0').filter(Boolean).map((row) => ({ status: row.slice(0, 2), file: row.slice(3) }));
}

export async function provisionMissionWorktreeFromProtected(sourceWorktreePath, sourceBranch, mission, opts = {}) {
  const { cid, ownedFiles, readOnlyTestPaths = [] } = mission;
  const scope = [...ownedFiles, ...readOnlyTestPaths];
  const sourceGit = (...args) => git(sourceWorktreePath, ...args);
  const previousPin = loadConversationWorktreeMap(opts).pinsByCid[cid];
  let created;
  async function restoreBinding() {
    if (!created?.ok || loadConversationWorktreeMap(opts).pinsByCid[cid]?.worktreePath !== created.worktreePath) return;
    await setConversationWorktreeBindingAsync(previousPin?.repoRoot || sourceWorktreePath, cid, previousPin?.worktreePath || '', opts);
  }
  try {
    const sourceHead = (await sourceGit('rev-parse', 'HEAD')).trim();
    const dirty = (await dirtyPaths(sourceWorktreePath)).filter(({ file }) => isMissionPathAllowed(file, scope));
    const migratedFiles = dirty.map(({ file }) => file);
    if (migratedFiles.some((file) => file.includes('\\')) || new Set(migratedFiles).size !== migratedFiles.length) {
      return { ok: false, code: 'ambiguous_migration_path' };
    }
    const hashes = snapshotContractFileHashes(sourceWorktreePath, migratedFiles);
    if (Object.values(hashes).includes('SYMLINK')) return { ok: false, code: 'symlink_in_migration' };
    // A working copy cannot preserve two different versions of a partially staged file.
    if (dirty.some(({ status }) => status !== '??' && !status.includes(' '))) {
      return { ok: false, code: 'conflicting_staged_changes' };
    }
    const trackedMigrated = dirty.filter(({ status }) => status !== '??').map(({ file }) => file);
    const untrackedMigrated = dirty.filter(({ status }) => status === '??').map(({ file }) => file);
    const added = dirty.filter(({ status }) => status.includes('A')).map(({ file }) => file);
    const restore = trackedMigrated.filter((file) => !added.includes(file));

    created = await createRepoWorktreeAsync(sourceWorktreePath, {
      type: 'feat', slug: missionSlug(mission), baseBranch: sourceBranch, cid,
      allowUnregistered: opts.allowUnregisteredWorktree ?? !Array.isArray(opts.authorizedDirs),
      authorizedDirs: opts.authorizedDirs, nativeProjectsDir: opts.nativeProjectsDir, convWtDir: opts.convWtDir,
    });
    if (!created.ok) return { ok: false, code: created.error || 'worktree_creation_failed' };
    const { worktreePath, branch } = created;
    if ((await git(worktreePath, 'rev-parse', 'HEAD')).trim() !== sourceHead) throw new Error('source_changed');
    if (Object.values(snapshotContractFileHashes(worktreePath, migratedFiles)).includes('SYMLINK')) {
      throw new Error('symlink_in_migration');
    }
    if (!verifyPinnedFileHashes(sourceWorktreePath, hashes).ok) throw new Error('source_changed');
    for (const file of migratedFiles) {
      const dest = path.join(worktreePath, file);
      if (hashes[file] === 'MISSING') fs.rmSync(dest, { force: true });
      else {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.join(sourceWorktreePath, file), dest);
      }
    }
    if (!verifyPinnedFileHashes(worktreePath, hashes).ok) throw new Error('migration_hash_mismatch');
    const tests = (await dirtyPaths(worktreePath)).map(({ file }) => file)
      .filter((file) => migratedFiles.includes(file) && readOnlyTestPaths.includes(file));
    if (tests.length) {
      await git(worktreePath, 'add', '--', ...tests);
      await git(worktreePath, 'commit', '-m', 'chore(mission): pin baseline tests', '--', ...tests);
    }
    const headSha = (await git(worktreePath, 'rev-parse', 'HEAD')).trim();

    async function cleanupSource() {
      if ((await git(worktreePath, 'rev-parse', 'HEAD')).trim() !== headSha ||
          (await git(worktreePath, 'symbolic-ref', '--short', 'HEAD')).trim() !== branch) {
        throw new Error('migration_changed');
      }
      if (!migratedFiles.length) return;
      const current = (await dirtyPaths(sourceWorktreePath)).filter(({ file }) => isMissionPathAllowed(file, scope));
      if ((await sourceGit('symbolic-ref', '--short', 'HEAD')).trim() !== sourceBranch ||
          (await sourceGit('rev-parse', 'HEAD')).trim() !== sourceHead ||
          JSON.stringify(current) !== JSON.stringify(dirty) ||
          !verifyPinnedFileHashes(sourceWorktreePath, hashes).ok ||
          !verifyPinnedFileHashes(worktreePath, hashes).ok) throw new Error('migration_changed');
      if (trackedMigrated.length) await sourceGit('reset', '-q', 'HEAD', '--', ...trackedMigrated);
      if (restore.length) await sourceGit('checkout', '--', ...restore);
      for (const file of [...untrackedMigrated, ...added]) fs.rmSync(path.join(sourceWorktreePath, file));
    }
    return { ok: true, worktreePath, branch, headSha, migratedFiles, trackedMigrated, untrackedMigrated,
      cleanupSource, restoreBinding };
  } catch (err) {
    await restoreBinding();
    return { ok: false, code: err.code || err.message || 'worktree_migration_failed' };
  }
}
