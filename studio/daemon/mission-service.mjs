import fs from 'node:fs';
import path from 'node:path';
import { validateCascadeFence, withCascadeWriteLock } from '../../core/daemon/cascade-lease.mjs';
import { STATE_DIR, STUDIO_PREFS_FILE, readJsonOrFallback, writeAtomicUtf8 } from '../../core/daemon/env.mjs';
import { inspectCascadeHostPresence, invokeTapOnHost } from '../../core/daemon/host-tap.mjs';
import {
  loadConversationWorktreeMap, resolveConversationWorktreeAsync, setConversationWorktreeBindingAsync,
} from '../../core/daemon/worktrees.mjs';
import { getSafeCid } from '../../core/shared/cid.mjs';
import { evaluateRepoAccess, evaluateWorktreeIsolation } from '../../core/shared/codex-core.mjs';
import { resolveCommonGitDir } from '../../core/shared/git-paths.mjs';
import { clampInt, resolveAutonomyProfileState } from '../shared/prefs-schema.mjs';
import {
  AUTO_COMPACT_REQUEST_TTL_MS,
  isCompactionCheckpointObserved,
  readAutoCompactRequest,
  verifyCommittedCompaction,
} from './auto-compact-service.mjs';
import { createMissionAppSupervisor } from './mission-app-supervisor.mjs';
import {
  evaluateMissionDonePredicate,
  inspectMissionWorktree,
  isMissionPathAllowed,
  normalizeMissionPath,
  probeMissionBaseline,
  snapshotContractFileHashes,
} from './mission-predicate.mjs';
import {
  extractLatestMissionProposalFromTranscript,
  missionPolicyOptions,
  provisionMissionWorktreeFromProtected,
  quotaBelowFloor,
  recommendMissionEngine,
  sanitizeContextPacket,
} from './mission-proposal.mjs';
import { sanitizeInline } from './receipt-transcript.mjs';
import { collectResumeState } from './resume-detector.mjs';

export const MISSION_TURN_START_GRACE_MS = 30_000;
export const MISSION_IN_PROGRESS_STEP_GRACE_MS = 45_000;
export const MISSION_POST_STOP_SETTLE_MS = 3800;

const RUNNABLE = new Set(['ARMED', 'RUNNING', 'RESTING']);
const ACTIVE_IMMUTABLE = new Set(['ARMED', 'RUNNING', 'RESTING', 'PAUSED']);
const arming = new Set();
const ingesting = new Set();
let defaultAppSupervisor;

function nowMs(opts) {
  const now = typeof opts.now === 'function' ? opts.now() : opts.now;
  return Number.isFinite(now) ? now : Date.now();
}

function failure(code) {
  return { ok: false, code, error: code };
}

function missionPath(opts, ...parts) {
  return path.join(opts.stateDir || STATE_DIR, 'missions', ...parts);
}

function writeRecord(file, record) {
  writeAtomicUtf8(file, JSON.stringify(record, null, 2) + '\n');
}

function save(mission, opts, now = nowMs(opts)) {
  mission.updatedAt = now;
  writeRecord(missionPath(opts, mission.cid + '.json'), mission);
  return { ok: true, cid: mission.cid, mission };
}

export function getMissionStatus({ cid: rawCid } = {}, opts = {}) {
  const cid = getSafeCid(rawCid);
  if (!cid) return failure('invalid_cid');
  const record = readJsonOrFallback(missionPath(opts, cid + '.json'), null);
  if (record?.cid !== cid) return { ok: true, cid, mission: null };
  const activeTurnId = (opts.appSupervisor || defaultAppSupervisor)?.getActiveSession?.(cid)?.turnId || '';
  if (record.liveUsage && typeof record.liveUsage === 'object') {
    record.liveUsage = { ...record.liveUsage, activeTurnId };
  } else if (activeTurnId) {
    record.liveUsage = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      maxSprintTokens: Number(record.maxSprintTokens) || 1_500_000,
      pct: 0,
      softInterrupted: false,
      hardKilled: false,
      activeTurnId,
    };
  }
  return { ok: true, cid, mission: record };
}

export function listMissions(opts = {}) {
  let entries;
  try {
    entries = fs.readdirSync(missionPath(opts), { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => getMissionStatus({ cid: entry.name.slice(0, -5) }, opts).mission)
    .filter(Boolean);
}

function contractPaths(paths, filesOnly = false) {
  if (!Array.isArray(paths)) return null;
  const normalized = paths.map(normalizeMissionPath);
  if (normalized.some((rel) => !isMissionPathAllowed(rel, ['.']) ||
      (filesOnly && (rel === '.' || rel.endsWith('/'))))) return null;
  return [...new Set(normalized)];
}

function requiredString(value) {
  return typeof value === 'string' && !value.includes('\0') ? value.trim() : '';
}

function mergeConsumedProposals(prev, extraCallId = '', extraStepIdx = -1) {
  const seen = [];
  for (const id of [
    ...(Array.isArray(prev?.consumedProposalCallIds) ? prev.consumedProposalCallIds : []),
    prev?.proposalCallId,
    prev?.lastDismissedCallId,
    extraCallId,
  ]) {
    const clean = sanitizeInline(id, 160);
    if (clean && !seen.includes(clean)) seen.push(clean);
  }
  const prevStep = Number.isInteger(prev?.lastConsumedProposalStepIdx) ? prev.lastConsumedProposalStepIdx : -1;
  const nextStep = Number.isInteger(extraStepIdx) ? extraStepIdx : -1;
  return {
    consumedProposalCallIds: seen.slice(-16),
    lastConsumedProposalStepIdx: Math.max(prevStep, nextStep),
  };
}

function sameBaselineInputs(prev, next) {
  if (!prev) return false;
  return (
    prev.verifyCommand === next.verifyCommand &&
    path.resolve(prev.worktreePath || '') === path.resolve(next.worktreePath || '') &&
    JSON.stringify(prev.ownedFiles || []) === JSON.stringify(next.ownedFiles || []) &&
    JSON.stringify(prev.readOnlyTestPaths || []) === JSON.stringify(next.readOnlyTestPaths || [])
  );
}

function buildDraft(payload, cid, prev, opts) {
  const goal = requiredString(payload.goal);
  const verifyCommand = requiredString(payload.verifyCommand);
  const worktreePath = requiredString(payload.worktreePath);
  const ownedFiles = contractPaths(payload.ownedFiles);
  const readOnlyTestPaths = contractPaths(payload.readOnlyTestPaths ?? [], true);
  if (!goal) return failure('invalid_goal');
  if (!verifyCommand) return failure('invalid_verify_command');
  try {
    if (!path.isAbsolute(worktreePath) || !fs.statSync(worktreePath).isDirectory()) {
      return failure('invalid_worktree_path');
    }
  } catch {
    return failure('invalid_worktree_path');
  }
  if (!ownedFiles?.length) return failure('invalid_owned_files');
  if (!readOnlyTestPaths) return failure('invalid_read_only_test_paths');

  const now = nowMs(opts);
  const editing = prev?.state === 'PROPOSED' || prev?.state === 'DRAFTED';
  const consumed = mergeConsumedProposals(prev, payload.proposalCallId, payload.proposalStepIdx);
  const mission = {
    schema: 1, cid, revision: (prev?.revision || 0) + 1,
    goal, verifyCommand, worktreePath: path.resolve(worktreePath), ownedFiles, readOnlyTestPaths,
    contextPacket: sanitizeContextPacket(payload.contextPacket ?? (editing ? prev.contextPacket : null), cid),
    lastDismissedCallId: prev?.lastDismissedCallId || '',
    ...consumed,
    engine: payload.engine === 'codex' ? 'codex' : 'host',
    allowPersistent: payload.engine === 'codex' && payload.allowPersistent === true,
    maxSprintTokens: clampInt(payload.maxSprintTokens ?? 1_500_000, 10_000, 100_000_000, 1_500_000),
    maxSprints: clampInt(payload.maxSprints ?? 4, 1, 24, 4),
    maxWallClockMinutes: clampInt(payload.maxWallClockMinutes ?? 480, 5, 1440, 480),
    minQuotaFloorPct: clampInt(payload.minQuotaFloorPct ?? 15, 5, 90, 15),
    verifyTimeoutMs: clampInt(payload.verifyTimeoutMs ?? 120_000, 1, 2_147_483_647, 120_000),
    state: 'DRAFTED', draftedAt: now, currentSprint: 0, queuedSteers: [], ledger: [],
  };
  return { ok: true, cid, mission };
}

export function draftMissionContract(payload = {}, opts = {}) {
  const status = getMissionStatus(payload, opts);
  if (!status.ok) return status;
  const { cid, mission: prev } = status;
  if (ACTIVE_IMMUTABLE.has(prev?.state)) return failure('mission_already_active');
  if (arming.has(missionPath(opts, cid))) return failure('mission_changed');
  const draft = buildDraft(payload, cid, prev, opts);
  if (!draft.ok) return draft;
  if (prev?.state === 'PROPOSED' || prev?.state === 'DRAFTED') {
    const { proposalSource, proposalCallId, baseline, engineRecommendation, autoProvisionWorktree } = prev;
    const validBaseline = sameBaselineInputs(prev, draft.mission) ? baseline : null;
    Object.assign(draft.mission, {
      proposalSource, proposalCallId, baseline: validBaseline, engineRecommendation, autoProvisionWorktree,
    });
  }
  return save(draft.mission, opts);
}

async function proposalWorktree(payload, cid, opts) {
  const explicit = requiredString(payload.worktreePath);
  if (explicit) return explicit;
  const workspace = requiredString(payload.workspacePath);
  const map = loadConversationWorktreeMap(opts);
  const binding = map.pinsByCid[cid] || map.hooksByCid[cid];
  const project = workspace || binding?.repoRoot || binding?.worktreePath;
  if (!project) return '';
  const resolved = await resolveConversationWorktreeAsync(project, cid, opts);
  return resolved.ok && resolved.source !== 'default' ? resolved.worktreePath : workspace;
}

export async function proposeMissionContract(payload = {}, opts = {}) {
  const status = getMissionStatus(payload, opts);
  if (!status.ok) return status;
  const { cid, mission: prev } = status;
  if (ACTIVE_IMMUTABLE.has(prev?.state)) return failure('mission_already_active');
  if (arming.has(missionPath(opts, cid))) return failure('mission_changed');
  const worktreePath = await proposalWorktree(payload, cid, opts);
  const draft = buildDraft({ ...payload, worktreePath }, cid, prev, opts);
  if (!draft.ok) return draft;
  const { mission } = draft;
  const repo = await inspectMissionWorktree(mission.worktreePath);
  if (!repo) return failure('invalid_worktree');
  mission.worktreePath = repo.worktreePath;
  const baseline = opts.skipBaselineProbe === true
    ? null
    : await probeMissionBaseline(mission, { ...opts, missionRepo: repo });
  const engineRecommendation = await recommendMissionEngine({ ...mission, ...repo }, opts);
  if (!payload.engine || payload.engine === 'auto') mission.engine = engineRecommendation.recommended;
  const current = getMissionStatus({ cid }, opts).mission;
  if (ACTIVE_IMMUTABLE.has(current?.state)) return failure('mission_already_active');
  if (current?.revision !== prev?.revision || current?.state !== prev?.state ||
      arming.has(missionPath(opts, cid))) return failure('mission_changed');
  return save({
    ...mission, state: 'PROPOSED', proposedAt: nowMs(opts),
    allowPersistent: mission.engine === 'codex' && payload.allowPersistent === true,
    branch: repo.branch, baseSha: repo.headSha, baseline, engineRecommendation,
    autoProvisionWorktree: repo.isProtectedBranch,
    proposalSource: payload.proposalSource === 'mcp' ? 'mcp' : 'desktop',
    proposalCallId: sanitizeInline(payload.proposalCallId, 160),
    ...mergeConsumedProposals(current || prev, payload.proposalCallId, payload.proposalStepIdx),
  }, opts);
}

export function dismissMissionProposal({ cid, expectedRevision } = {}, opts = {}) {
  const status = getMissionStatus({ cid }, opts);
  if (!status.ok) return status;
  const { mission } = status;
  if (!mission) return failure('mission_not_found');
  if (expectedRevision !== undefined && expectedRevision !== mission.revision) return failure('revision_mismatch');
  if (!['PROPOSED', 'DRAFTED'].includes(mission.state)) return failure('invalid_mission_state');
  if (arming.has(missionPath(opts, mission.cid))) return failure('mission_changed');
  return save({
    ...mission, state: 'DISMISSED', dismissedAt: nowMs(opts),
    lastDismissedCallId: mission.proposalCallId || mission.lastDismissedCallId || '',
    ...mergeConsumedProposals(mission, mission.proposalCallId),
  }, opts);
}

export async function ingestMissionProposalsForCid(rawCid, opts = {}) {
  const cid = getSafeCid(rawCid);
  if (!cid) return failure('invalid_cid');
  const skipped = { ok: true, ingested: false, cid };
  const proposal = extractLatestMissionProposalFromTranscript(cid, opts);
  if (!proposal) return skipped;
  const existing = getMissionStatus({ cid }, opts).mission;
  const { callId, args, stepIdx, createdAt } = proposal;
  const alreadyConsumed = Boolean(
    existing && (
      callId === existing.proposalCallId ||
      callId === existing.lastDismissedCallId ||
      (Array.isArray(existing.consumedProposalCallIds) && existing.consumedProposalCallIds.includes(callId)) ||
      (Number.isInteger(stepIdx) && Number.isInteger(existing.lastConsumedProposalStepIdx) &&
        stepIdx <= existing.lastConsumedProposalStepIdx)
    )
  );
  if (alreadyConsumed) return skipped;
  const key = missionPath(opts, cid);
  if (ingesting.has(key) || arming.has(key)) return skipped;
  const proposalTs = createdAt ? Date.parse(createdAt) || 0 : 0;
  const staleAgainstExisting = Boolean(
    existing && proposalTs > 0 && (
      (existing.state === 'LANDABLE' && existing.completedAt > 0 && proposalTs <= existing.completedAt) ||
      (existing.updatedAt > 0 && proposalTs <= existing.updatedAt &&
        ['DRAFTED', 'PROPOSED', 'DISMISSED', 'LANDABLE'].includes(existing.state))
    )
  );
  if (ACTIVE_IMMUTABLE.has(existing?.state) || staleAgainstExisting) {
    // Advance the consumed watermark without mutating state, revision, or ledger so
    // proposals emitted during an active/completed run never resurrect on later polls.
    writeRecord(missionPath(opts, cid + '.json'), {
      ...existing,
      ...mergeConsumedProposals(existing, callId, stepIdx),
    });
    return skipped;
  }
  const payload = {
    cid, proposalSource: 'mcp', proposalCallId: callId, proposalStepIdx: stepIdx, goal: args.goal, engine: args.engine,
    verifyCommand: args.verifyCommand ?? args.verify_command,
    worktreePath: args.worktreePath ?? args.worktree_path,
    workspacePath: args.workspacePath ?? args.workspace_path ?? opts.workspacePath,
    ownedFiles: args.ownedFiles ?? args.owned_files,
    readOnlyTestPaths: args.readOnlyTestPaths ?? args.read_only_test_paths,
    contextPacket: args.contextPacket ?? args.context_packet ?? args,
    allowPersistent: args.allowPersistent ?? args.allow_persistent,
    maxSprintTokens: args.maxSprintTokens ?? args.max_sprint_tokens,
    maxSprints: args.maxSprints ?? args.max_sprints,
    maxWallClockMinutes: args.maxWallClockMinutes ?? args.max_wall_clock_minutes,
    minQuotaFloorPct: args.minQuotaFloorPct ?? args.min_quota_floor_pct,
    verifyTimeoutMs: args.verifyTimeoutMs ?? args.verify_timeout_ms,
  };
  // Polls can overlap while a baseline command or capability probe is running.
  ingesting.add(key);
  try {
    const result = await proposeMissionContract(payload, opts);
    return { ...result, ingested: result.ok };
  } finally {
    ingesting.delete(key);
  }
}

export async function armMissionContract(payload = {}, opts = {}) {
  if (opts.source === 'remote') return failure('desktop_arm_required');
  const prefsFile = opts.studioPrefsFile ||
    (opts.stateDir ? path.join(opts.stateDir, 'studio-prefs.json') : STUDIO_PREFS_FILE);
  const prefs = opts.prefs || readJsonOrFallback(prefsFile, {});
  if (resolveAutonomyProfileState(prefs).baseProfile === 'solo') return failure('mission_disabled_on_solo');

  const status = getMissionStatus(payload, opts);
  if (!status.ok) return status;
  const { cid, mission: existing } = status;
  if ((payload.expectedRevision !== undefined || (existing?.state === 'PROPOSED' && payload.goal === undefined)) &&
      payload.expectedRevision !== existing?.revision) return failure('revision_mismatch');
  const draft = payload.goal !== undefined ? draftMissionContract(payload, opts) : status;
  if (!draft.ok) return draft;
  const { mission } = draft;
  if (!mission) return failure('mission_not_found');
  if (mission.state === 'DISMISSED') return failure('invalid_mission_state');
  if (ACTIVE_IMMUTABLE.has(mission.state)) return failure('mission_already_active');
  const gate = baselineGate(mission, payload);
  if (gate) return gate;

  const key = missionPath(opts, cid);
  if (arming.has(key)) return failure('arming_in_progress');
  arming.add(key);
  let migration;
  let armed = false;
  try {
    const repo = await inspectMissionWorktree(mission.worktreePath);
    if (!repo) return failure('invalid_worktree');
    if (opts.allowProtectedBranchForTest !== true) {
      if (!repo.branch) return failure('detached_head');
      if (repo.isProtectedBranch) {
        if (payload.autoProvisionWorktree === false) return failure('protected_branch');
        migration = await provisionMissionWorktreeFromProtected(repo.worktreePath, repo.branch, mission, opts);
        if (!migration.ok) return failure(migration.code);
      }
    }
    const result = await finishArming(mission, repo, migration, payload, opts);
    armed = result.ok;
    return result;
  } finally {
    arming.delete(key);
    if (!armed && migration?.ok) await migration.restoreBinding();
  }
}

function baselineGate(mission, payload) {
  if (mission.baseline?.tier === 'zero_tests') return failure('baseline_zero_tests');
  if (mission.baseline?.tier === 'already_green') {
    if (payload.confirmAlreadyGreen !== true) return failure('baseline_already_green');
    mission.maxSprints = Math.min(mission.maxSprints, 2);
  }
  return null;
}

async function finishArming(mission, repo, migration, payload, opts) {
  const { cid } = mission;
  const { worktreePath, branch, headSha } = migration || repo;
  if (mission.engine === 'codex') {
    const policyOpts = missionPolicyOptions(opts);
    const access = evaluateRepoAccess(worktreePath, policyOpts);
    if (!access.allowed) return failure(access.code || 'relay_repo_not_allowlisted');
    if (opts.allowProtectedBranchForTest !== true) {
      const iso = evaluateWorktreeIsolation({ cwd: worktreePath, ...policyOpts });
      if (!iso.allowed) return failure(iso.code || 'worktree_required');
    }
  }
  if (migration || (!mission.baseline && mission.proposalSource) || (mission.baseline && (mission.state === 'DRAFTED' ||
      mission.baseline.headSha !== headSha || mission.baseline.branch !== branch))) {
    const target = { worktreePath, branch, headSha, isProtectedBranch: !migration && repo.isProtectedBranch };
    mission.baseline = await probeMissionBaseline({ ...mission, worktreePath, branch, baseSha: headSha },
      { ...opts, missionRepo: target });
    const gate = baselineGate(mission, payload);
    if (gate) {
      const current = getMissionStatus({ cid }, opts).mission;
      if (current && current.revision === mission.revision && current.state === mission.state && !current.baseline) {
        save({ ...current, baseline: mission.baseline }, opts);
      }
      return gate;
    }
  }
  let pinnedTestHashes;
  try {
    pinnedTestHashes = snapshotContractFileHashes(worktreePath, mission.readOnlyTestPaths, opts);
  } catch {
    return failure('test_snapshot_failed');
  }
  if (Object.values(pinnedTestHashes).some((hash) => hash === 'MISSING' || hash === 'SYMLINK')) {
    return failure('missing_read_only_test_path');
  }
  if (migration) {
    const binding = await resolveConversationWorktreeAsync(repo.worktreePath, cid, opts);
    if (!binding.ok || binding.worktreePath !== worktreePath) {
      const pin = await setConversationWorktreeBindingAsync(repo.worktreePath, cid, worktreePath, opts);
      if (!pin.ok) return failure(pin.error || 'worktree_binding_failed');
    }
    const latest = getMissionStatus({ cid }, opts).mission;
    if (latest?.revision !== mission.revision || latest.state !== mission.state) return failure('mission_changed');
    try {
      await migration.cleanupSource();
    } catch {
      return failure('source_cleanup_failed');
    }
  }
  const current = getMissionStatus({ cid }, opts).mission;
  if (current?.revision !== mission.revision || current.state !== mission.state) return failure('mission_changed');
  const now = nowMs(opts);
  return save({
    ...current, worktreePath, repoRoot: resolveCommonGitDir(worktreePath)?.mainRoot || worktreePath,
    branch, baseSha: headSha, pinnedTestHashes, maxSprints: mission.maxSprints, baseline: mission.baseline,
    ...(migration && { provisionedFromBranch: repo.branch, migratedFiles: migration.migratedFiles }),
    state: 'ARMED', armedOn: 'desktop', armedAt: now, deadlineAt: now + mission.maxWallClockMinutes * 60_000,
    currentSprint: 0, zeroProgressStreak: 0, sameFailureStreak: 0, lastFailureSignature: '',
    codexThreadId: '', degradedToBoundedExec: false, liveUsage: null, lastEvaluatedSprint: 0,
    bestPassCount: -1, bestFailCount: null, tripReason: '', pauseReason: '', reanchorRequiredEpoch: 0,
    lastHandledCompactReqId: '', lastWaveAt: 0, lastDispatchedFence: 0, lastStopObservedAt: 0,
    lastDispatchedStepIdx: null, acknowledgedCancelStepIdx: null,
    completedAt: 0, killedAt: 0, killReason: '', ledger: [],
  }, opts, now);
}

function control(cid, opts, change) {
  const status = getMissionStatus({ cid }, opts);
  if (!status.ok) return status;
  if (!status.mission) return failure('mission_not_found');
  const now = nowMs(opts);
  const update = change(status.mission, now);
  if (!update) return failure('invalid_mission_state');
  return save({ ...status.mission, ...update }, opts, now);
}

export function pauseMission({ cid, reason = 'user_paused' } = {}, opts = {}) {
  const result = control(cid, opts, (mission) => RUNNABLE.has(mission.state) && {
    state: 'PAUSED', pauseReason: sanitizeInline(reason) || 'user_paused',
  });
  if (result.ok) (opts.appSupervisor || defaultAppSupervisor)?.interruptActiveSprint?.(result.cid, 'user_paused');
  return result;
}

export function resumePausedMission({ cid } = {}, opts = {}) {
  return control(cid, opts, (mission) => mission.state === 'PAUSED' && {
    state: mission.currentSprint === 0 ? 'ARMED' : 'RUNNING', pauseReason: '',
  });
}

export function killMission({ cid, reason = 'user_killed' } = {}, opts = {}) {
  const result = control(cid, opts, (_, now) => ({
    state: 'KILLED', killedAt: now, killReason: sanitizeInline(reason) || 'user_killed', queuedSteers: [],
  }));
  if (result.ok) (opts.appSupervisor || defaultAppSupervisor)?.killActiveSprint?.(result.cid, 'user_killed');
  return result;
}

export async function steerMission({ cid: rawCid, text, source = 'desktop' } = {}, opts = {}) {
  const clean = typeof text === 'string' ? sanitizeInline(text, 2000) : '';
  if (!clean) return failure('invalid_steer');
  const origin = (opts.source || source) === 'remote' ? 'remote' : 'desktop';
  const supervisor = opts.appSupervisor || defaultAppSupervisor;
  let deliveredLive = false;
  const cid = getSafeCid(rawCid);
  if (!cid) return failure('invalid_cid');
  if (supervisor?.getActiveSession?.(cid)?.turnId) {
    try {
      const delivery = await supervisor.steerActiveSprint(cid, clean);
      deliveredLive = delivery?.deliveredLive === true;
    } catch {
      // A turn can end before the steer is acknowledged. Queue it below.
    }
  }
  const result = control(cid, opts, (mission, ts) => deliveredLive ? {
    ledger: [...mission.ledger, { kind: 'steer_live', sprint: mission.currentSprint, source: origin, text: clean, ts }].slice(-24),
  } : {
    queuedSteers: [...mission.queuedSteers, { text: clean, source: origin, ts }].slice(-8),
  });
  return result.ok ? { ...result, deliveredLive, queued: !deliveredLive } : result;
}

function recordStop(mission, opts) {
  const event = readJsonOrFallback(missionPath(opts, 'stop-events', mission.cid + '.json'), null);
  const ts = Number(event?.ts || event?.observedAt || event?.updatedAt || event?.at);
  if (!Number.isFinite(ts) || ts <= mission.lastStopObservedAt) return false;
  mission.lastStopObservedAt = ts;
  mission.ledger.push({
    kind: 'stop', sprint: mission.currentSprint, ts,
    terminationReason: sanitizeInline(event.terminationReason, 100),
    continuationActive: event.continuationActive === true,
    executionNum: Number(event.executionNum || 0),
  });
  mission.ledger = mission.ledger.slice(-24);
  return true;
}

function applyEvaluation(mission, pred, now) {
  mission.ledger.push({ kind: 'evaluation', sprint: mission.currentSprint, ts: now, ...pred });
  mission.ledger = mission.ledger.slice(-24);
  if (pred.status === 'landable') {
    mission.state = 'LANDABLE';
    mission.completedAt = now;
    return;
  }
  if (pred.status === 'tripped') {
    mission.state = 'TRIPPED';
    mission.tripReason = pred.tripReason;
    return;
  }

  const improved = pred.failureSignature !== 'no_effective_changes' &&
    (mission.bestPassCount < 0 || pred.passCount > mission.bestPassCount ||
      (mission.bestFailCount !== null && pred.failCount < mission.bestFailCount));
  if (improved) {
    mission.bestPassCount = Math.max(mission.bestPassCount, pred.passCount);
    mission.bestFailCount = Math.min(mission.bestFailCount ?? Infinity, pred.failCount);
  }
  mission.zeroProgressStreak = improved ? 0 : mission.zeroProgressStreak + 1;
  const signature = pred.failureSignature || '';
  mission.sameFailureStreak = signature && signature === mission.lastFailureSignature
    ? mission.sameFailureStreak + 1 : (signature ? 1 : 0);
  mission.lastFailureSignature = signature;
  if (mission.zeroProgressStreak >= 2) mission.tripReason = 'zero_progress_2_sprints';
  else if (mission.sameFailureStreak >= 3) mission.tripReason = 'repeated_failure_signature_3x';
  else if (mission.currentSprint >= mission.maxSprints) mission.tripReason = 'max_sprints_reached';
  if (mission.tripReason) mission.state = 'STALLED';
}

function sprintPrompt(mission, sprint, pred) {
  const context = mission.contextPacket;
  return [
    '[Apsis ∞ Mission · Sprint ' + sprint + '/' + mission.maxSprints + ']',
    'Goal: ' + mission.goal,
    'Worktree: ' + mission.worktreePath + ' (' + mission.branch + ')',
    'Owned files: ' + mission.ownedFiles.join(', '),
    'Read-only tests: ' + (mission.readOnlyTestPaths.join(', ') || 'none'),
    'Verify command: ' + mission.verifyCommand,
    ...(context?.planSummary ? ['Plan: ' + context.planSummary] : []),
    ...(context?.decisions || []).map((text) => 'Decision: ' + text),
    ...(context?.rejectedOptions || []).map((text) => 'Rejected option: ' + text),
    ...(context?.constraints || []).map((text) => 'Constraint: ' + text),
    ...(context?.acceptanceCriteria || []).map((text) => 'Acceptance criterion: ' + text),
    ...(context?.sourceCid ? ['Source conversation: ' + context.sourceCid] : []),
    ...(context?.lineageRefs || []).map((text) => 'Lineage reference: ' + text),
    'Last verification: ' + (pred?.outputPreview || pred?.failureSignature || 'pending'),
    ...mission.queuedSteers.map((steer) => 'Steer (' + steer.source + '): ' + steer.text),
  ].join('\n');
}

async function defaultDispatchToHost(cid, text, checkFence) {
  const { host, owned, probeOk } = await inspectCascadeHostPresence(cid);
  if (!probeOk || !host || !owned) return failure('host_unavailable');
  const aborted = checkFence();
  if (aborted) return aborted;
  const res = await invokeTapOnHost(host, 'convo.send', { cascadeId: cid, text }, 10_000);
  if (!res.ok || !res.value?.ok) return failure(res.value?.error || res.error || 'send_failed');
  return res.value;
}

function defer(mission, reason) {
  return { ok: true, deferred: true, reason, mission };
}

async function runCodexSprint(mission, text, opts, checkFence, persist) {
  const access = evaluateRepoAccess(mission.worktreePath, missionPolicyOptions(opts));
  if (!access.allowed) {
    return persist({ state: 'TRIPPED', tripReason: access.code || 'relay_repo_not_allowlisted' });
  }
  const supervisor = opts.appSupervisor || (defaultAppSupervisor ??= createMissionAppSupervisor());
  const sprint = mission.currentSprint;
  const result = await supervisor.runSupervisedSprint(mission, text, {
    onUsageUpdate(liveUsage) {
      if (!checkFence(true)) persist({ liveUsage });
    },
  });
  const aborted = checkFence(true);
  if (aborted) return aborted;
  const rawUsage = result.liveUsage ?? mission.liveUsage;
  mission.codexThreadId = result.threadId || '';
  mission.degradedToBoundedExec = result.degradedToBoundedExec === true;
  mission.liveUsage = rawUsage ? { ...rawUsage, activeTurnId: '' } : null;
  if (mission.state === 'PAUSED') {
    return persist({
      codexThreadId: mission.codexThreadId,
      degradedToBoundedExec: mission.degradedToBoundedExec,
      liveUsage: mission.liveUsage,
    });
  }
  if (result.tripReason) return persist({ state: 'TRIPPED', tripReason: result.tripReason });

  const pred = await evaluateMissionDonePredicate(mission, opts);
  const superseded = checkFence(true);
  if (superseded) return superseded;
  applyEvaluation(mission, pred, nowMs(opts));
  return persist({ lastEvaluatedSprint: sprint });
}

async function runWave(mission, fenceToken, opts) {
  const { cid } = mission;
  const { stateDir } = opts;
  const now = nowMs(opts);
  const codex = mission.engine === 'codex';
  const persist = (patch = {}) => save(Object.assign(mission, patch), opts);
  // Controls can arrive while the host probe or verification is in flight.
  // Only carry forward steers from the same live contract and sprint.
  function checkFence(sent = false) {
    if (!validateCascadeFence(cid, fenceToken, { stateDir })) return { ok: false, code: 'stale_cascade_fence' };
    const current = getMissionStatus({ cid }, opts).mission;
    if (current?.revision !== mission.revision || current.armedAt !== mission.armedAt ||
        current.currentSprint !== mission.currentSprint) {
      return defer(current, 'mission_changed');
    }
    // A pause during a successful send must not replay that sprint on resume.
    if (!RUNNABLE.has(current.state) && !(sent && current.state === 'PAUSED')) {
      return defer(current, 'mission_changed');
    }
    mission.queuedSteers = current.queuedSteers;
    if (sent) {
      if (codex) mission.ledger = current.ledger;
      mission.state = current.state;
      mission.pauseReason = current.pauseReason;
    }
    return null;
  }

  const conversation = opts.checkConversationIdle
    ? await opts.checkConversationIdle(cid)
    : codex ? { idle: true } : collectResumeState({ cascadeId: cid }, opts);
  const interrupted = checkFence();
  if (interrupted) return interrupted;
  if (!conversation || conversation.ok === false) return defer(mission, 'conversation_unavailable');
  const observedStop = !codex && recordStop(mission, opts);
  const deferWithStop = (deferReason) => {
    if (observedStop) persist();
    return defer(mission, deferReason);
  };
  const hasDbIdx = Number.isFinite(conversation.lastIdx);
  const stepAdvanced = !hasDbIdx || !Number.isFinite(mission.lastDispatchedStepIdx) ||
    conversation.lastIdx > mission.lastDispatchedStepIdx;
  const hasStopSinceDispatch = mission.lastStopObservedAt > 0 &&
    mission.lastStopObservedAt >= mission.lastWaveAt;
  const reason = conversation.reason || conversation.state || conversation.status;
  if (conversation.active || conversation.running || reason === 'running' || reason === 'active') {
    return deferWithStop('conversation_active');
  }
  if (reason === 'waiting_user') return persist({ state: 'PAUSED', pauseReason: 'waiting_user' });
  if (conversation.waiting || ['waiting_timer', 'waiting_background', 'waiting_swarm'].includes(reason)) {
    return persist({ state: 'RESTING' });
  }
  if (conversation.idle === false) return deferWithStop('conversation_active');

  if (mission.currentSprint > 0) {
    if ((reason === 'canceled' || reason === 'interrupted') &&
        (stepAdvanced || hasStopSinceDispatch) &&
        (!hasDbIdx || conversation.lastIdx !== mission.acknowledgedCancelStepIdx)) {
      return persist({
        state: 'PAUSED',
        pauseReason: 'user_canceled',
        acknowledgedCancelStepIdx: hasDbIdx ? conversation.lastIdx : -1,
      });
    }
    if (!stepAdvanced && !hasStopSinceDispatch && mission.lastWaveAt > 0 &&
        now - mission.lastWaveAt < (opts.turnStartGraceMs ?? MISSION_TURN_START_GRACE_MS)) {
      return deferWithStop('awaiting_turn_start');
    }
    if (['unanswered', 'mid_tool', 'aborted'].includes(reason) && !hasStopSinceDispatch &&
        mission.lastWaveAt > 0 &&
        now - mission.lastWaveAt < (opts.inProgressGraceMs ?? MISSION_IN_PROGRESS_STEP_GRACE_MS)) {
      return deferWithStop('conversation_in_progress');
    }
    const postStopSettleMs = opts.postStopSettleMs ??
      (opts.checkConversationIdle || opts.dispatchWavePrompt ? 0 : MISSION_POST_STOP_SETTLE_MS);
    if (postStopSettleMs > 0 && mission.lastStopObservedAt > 0 &&
        now - mission.lastStopObservedAt < postStopSettleMs) {
      return deferWithStop('settling_after_stop');
    }
  }

  if (now > mission.deadlineAt) return persist({ state: 'TRIPPED', tripReason: 'wall_clock_exceeded' });
  if (quotaBelowFloor(mission.minQuotaFloorPct, opts)) {
    return persist({ state: 'TRIPPED', tripReason: 'quota_floor_reached' });
  }

  let req = readAutoCompactRequest(cid, opts);
  if (req && !req.consumed && !req.dismissed &&
      (!req.ts || now - req.ts < AUTO_COMPACT_REQUEST_TTL_MS || req.claimExpiresAt > now)) {
    return deferWithStop('waiting_compaction');
  }
  let compactionEpoch = 0;
  if (req?.consumed && req.id !== mission.lastHandledCompactReqId) {
    if (req.verified === false) {
      verifyCommittedCompaction(cid, { ...opts, now });
      req = readAutoCompactRequest(cid, opts);
      if (req?.verified === false && Number(req.verifyDeadlineAt) > now) {
        return deferWithStop('waiting_compaction');
      }
    }
    if (!isCompactionCheckpointObserved(req)) {
      return persist({ state: 'PAUSED', pauseReason: 'compaction_unconfirmed' });
    }
    mission.lastHandledCompactReqId = req.id;
    compactionEpoch = Math.max(1, Number(opts.observedCompactionEpoch || req.verifiedAt || now));
  }
  if (Number(opts.observedCompactionEpoch) > mission.reanchorRequiredEpoch) {
    compactionEpoch = Number(opts.observedCompactionEpoch);
  }

  let pred = mission.ledger.findLast((entry) => entry.kind === 'evaluation' && entry.sprint === mission.currentSprint);
  if (mission.currentSprint > 0 && (mission.lastEvaluatedSprint || 0) < mission.currentSprint) {
    pred = await evaluateMissionDonePredicate(mission, opts);
    const aborted = checkFence();
    if (aborted) return aborted;
    applyEvaluation(mission, pred, now);
    mission.lastEvaluatedSprint = mission.currentSprint;
    if (!RUNNABLE.has(mission.state)) return persist();
  }

  const aborted = checkFence();
  if (aborted) return aborted;
  const sprint = mission.currentSprint + 1;
  if (compactionEpoch > 0) {
    writeRecord(missionPath(opts, 'reanchor-packets', cid + '.json'), {
      schema: 1, cid, epoch: compactionEpoch, goal: mission.goal, verifyCommand: mission.verifyCommand,
      worktreePath: mission.worktreePath, branch: mission.branch, contextPacket: mission.contextPacket,
      ownedFiles: mission.ownedFiles, currentSprint: sprint, maxSprints: mission.maxSprints, updatedAt: now,
    });
    persist({ reanchorRequiredEpoch: compactionEpoch });
  }
  const text = sprintPrompt(mission, sprint, pred);
  if (codex) {
    // The prompt includes the entire queue. Consume it synchronously so new
    // steers arriving during startup or the turn belong to the next sprint.
    persist({
      currentSprint: sprint, state: 'RUNNING', queuedSteers: [], lastDispatchedFence: fenceToken,
      lastWaveAt: now, liveUsage: null, codexThreadId: '', degradedToBoundedExec: false,
    });
    return runCodexSprint(mission, text, opts, checkFence, persist);
  }
  const sentSteers = mission.queuedSteers;
  const result = opts.dispatchWavePrompt
    ? await opts.dispatchWavePrompt({ cid, sprint, text, fenceToken })
    : await defaultDispatchToHost(cid, text, checkFence);
  if (result?.ok === false || result?.deferred) return result;
  const superseded = checkFence(true);
  if (superseded) return superseded;
  // Keep input received after the prompt was built, even if the queue rolled over.
  const queuedSteers = mission.queuedSteers.filter((item) => !sentSteers.some((sent) =>
    sent.ts === item.ts && sent.text === item.text && sent.source === item.source));
  return persist({
    currentSprint: sprint, state: mission.state === 'PAUSED' ? 'PAUSED' : 'RUNNING',
    queuedSteers, lastDispatchedFence: fenceToken, lastWaveAt: now,
    lastDispatchedStepIdx: hasDbIdx ? conversation.lastIdx : null,
  });
}

export async function advanceMissionWave(payload = {}, opts = {}) {
  const status = getMissionStatus(payload, opts);
  if (!status.ok) return status;
  const { cid, mission } = status;
  if (!mission) return failure('mission_not_found');
  if (!RUNNABLE.has(mission.state)) return defer(mission, 'mission_inactive');
  const stateDir = opts.stateDir || STATE_DIR;
  const now = nowMs(opts);
  try {
    return await withCascadeWriteLock(cid, 'mission.wave', async ({ fenceToken }) => {
      return runWave(mission, fenceToken, { ...opts, stateDir });
    }, {
      stateDir, now, isPidAlive: opts.isPidAlive,
      staleMs: Math.max(60_000, (mission.verifyTimeoutMs || 120_000) + (mission.engine === 'codex' ? 5_430_000 : 30_000)),
    });
  } catch (err) {
    if (err.code === 'cascade_write_busy') return defer(mission, 'cascade_write_busy');
    throw err;
  }
}

export function createMissionRunner(opts = {}) {
  const daemonOptionsFile = opts.daemonOptionsFile || path.join(opts.stateDir || STATE_DIR, 'daemon-options.json');
  let timer = null;
  let sweeping = false;
  let generation = 0;
  async function sweep() {
    if (sweeping) return { ok: true, skipped: true, reason: 'sweep_busy' };
    const config = readJsonOrFallback(daemonOptionsFile, {});
    if (config?.paused || config?.safeMode?.active) {
      return { ok: true, skipped: true, reason: config.safeMode?.active ? 'safe_mode' : 'paused' };
    }
    sweeping = true;
    const started = generation;
    try {
      const results = [];
      for (const { cid, state } of listMissions(opts)) {
        if (generation !== started) break;
        if (!RUNNABLE.has(state)) continue;
        try {
          results.push(await advanceMissionWave({ cid }, opts));
        } catch (err) {
          results.push({ cid, ...failure(err.code || 'mission_wave_failed') });
        }
      }
      return { ok: results.every((result) => result.ok), results };
    } finally {
      sweeping = false;
    }
  }
  return {
    sweep,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        sweep().catch((err) => opts.onError?.(err));
      }, opts.sweepIntervalMs || 4000);
      timer.unref();
    },
    stop() {
      generation += 1;
      clearInterval(timer);
      timer = null;
      const supervisor = defaultAppSupervisor;
      defaultAppSupervisor = undefined;
      return supervisor?.shutdownAll();
    },
  };
}

export async function handleMissionRpc(action, payload = {}, opts = {}) {
  switch (action) {
    case 'mission.status.get':
      try {
        await ingestMissionProposalsForCid(payload.cid, {
          ...opts, workspacePath: payload.workspacePath ?? opts.workspacePath, skipBaselineProbe: true,
        });
      } catch (err) {
        opts.onError?.(err);
      }
      return getMissionStatus(payload, opts);
    case 'mission.contract.propose': return proposeMissionContract(payload, opts);
    case 'mission.proposal.dismiss': return dismissMissionProposal(payload, opts);
    case 'mission.contract.draft': return draftMissionContract(payload, opts);
    case 'mission.contract.arm': return armMissionContract(payload, opts);
    case 'mission.control.pause':
      return payload.resume === true ? resumePausedMission(payload, opts) : pauseMission(payload, opts);
    case 'mission.control.kill': return killMission(payload, opts);
    case 'mission.control.steer': return steerMission(payload, opts);
    case 'mission.pause': return pauseMission(payload, { ...opts, source: 'remote' });
    case 'mission.kill': return killMission(payload, { ...opts, source: 'remote' });
    case 'mission.steer': return steerMission(payload, { ...opts, source: 'remote' });
    default: return failure('unknown_mission_action');
  }
}
