/**
 * AGY Studio v2.0 — Zero-LLM, Zero-CoT Decision & Landing Inbox Aggregator (`InboxItemV1`)
 *
 * Architecture (Two-Layer Design):
 * - Fast Layer (uncached, rebuilt per call from sanitized live/disk snapshot + opus-gate + bg-task-status):
 *     1. `lock`       (prio 100): Verified `.agents/locks.json` speed-bump confirmation (anti-spoofing).
 *     2. `approval`   (prio  90): Cross-conversation pending command/file approvals (+2 subagent bubble-up).
 *     3. `question`   (prio  85): Pending `ask_question` prompts (+2 subagent bubble-up).
 *     4. `swarm_alert`(prio  72): Stalled background subagent/command tasks (`bg-task-status`, excludes `timer`).
 *     5. `review`     (prio  65): Pending `opus-gate` checkpoint proposals & unresolved REVISE/HOLD verdicts.
 * - Git Layer (daemon-wide 20s cache via `inbox-git-scan.mjs`, concurrency cap = 4, `--no-optional-locks`):
 *     4. `swarm_alert`(prio  78): Multi-worktree overlapping file collisions in the same repository.
 *     6. `landable`   (prio  50): Clean, non-protected linked worktrees (`ahead > 0`) with `receiptSummary`.
 *
 * Security Invariants:
 * - Zero LLM calls; NEVER reads `thinking` / `rawThinking` / `m20.3` (Invariant I12).
 * - Never trusts `repoRoot`/`worktreePath`/`projectId` from untrusted renderer `liveConversations` payloads.
 * - `sanitizeInboxForRemote()` rebuilds every item from scratch via explicit allowlist, strips absolute paths,
 *   redacts secrets/commands/sensitive filenames, and NEVER exposes `land` or `dismiss` actions (Invariant I11).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ANTIGRAVITY_BRAIN_DIR,
  HOME,
  NATIVE_PROJECTS_DIR,
  OPUS_GATE_PROPOSALS_DIR,
  STATE_DIR,
  readJsonOrFallback,
} from '../../core/daemon/env.mjs';
import {
  normalizeWaitingStepsWithSha,
  readConversationListFromDisk,
} from '../../core/daemon/remote/disk-fallback.mjs';
import { isSensitiveRepoPath } from '../../core/daemon/remote/git-bridge.mjs';
import {
  CONV_WORKTREES_DIR,
  SAFE_CID_RE,
  loadConversationWorktreeMap,
  normalizeRealPath,
} from '../../core/daemon/worktrees.mjs';
import { inspectConversationBgState, redactCommandPreview } from './bg-task-status.mjs';
import {
  invalidateInboxGitCache,
  readAuthorizedProjectCatalog,
  resetInboxGitCache,
  scanInboxGitLayerAsync,
  sha1Short,
  verifyWaitingStepAgainstLocks,
} from './inbox-git-scan.mjs';
import {
  isSubagentConversationFromDb,
  loadQuotaState,
  resolveReviewerSpec,
} from './opus-gate-service.mjs';
import { formatRemoteSafePath, redactCommandText, sanitizeInline } from './receipt-transcript.mjs';

export { invalidateInboxGitCache, resetInboxGitCache };

export const INBOX_SCHEMA_VERSION = 1;
export const BLOCKING_INBOX_KINDS = new Set(['lock', 'approval', 'question']);
export const VALID_INBOX_KINDS = new Set(['lock', 'approval', 'question', 'swarm_alert', 'review', 'landable', 'mission']);

const VALID_MISSION_INBOX_STATES = new Set(['TRIPPED', 'STALLED', 'LANDABLE', 'RUNNING', 'PAUSED', 'RESTING']);
const REMOTE_MISSION_ACTIONS = new Set(['mission_pause', 'mission_kill', 'mission_steer', 'jump', 'receipt']);
const MAX_MISSION_FILES = 64;

const MAX_LIVE_CONVERSATIONS = 200;
const MAX_RAW_LIVE_SCAN = 2000;
const MAX_WAITING_PER_CONVO = 12;
const MAX_STALL_INSPECTIONS = 24;
const MAX_PROPOSAL_FILES = 32;
const OPUS_PROPOSAL_TTL_MS = 30 * 60 * 1000;
const VERDICT_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_STALL_THRESHOLD_MS = 10 * 60 * 1000;
const MAX_EFFECTIVE_STALL_THRESHOLD_MS = 300_000;
const UNBOUND_WORKTREE_COOLDOWN_MS = 60 * 1000;
const DISMISSAL_TTL_MS = 24 * 60 * 60 * 1000;
const SAFE_ITEM_ID_RE = /^[A-Za-z0-9._:-]{4,160}$/;

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 1e11) return Math.floor(n);
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return 0;
}

function scrubEmbeddedHostPaths(rawText, homeDir = HOME) {
  let out = String(rawText || '');
  if (!out) return '';
  const home = String(homeDir || HOME || '').trim();
  if (home) {
    const homeFwd = home.replace(/\\/g, '/').replace(/\/+$/, '');
    const homeBack = home.replace(/\//g, '\\').replace(/\\+$/, '');
    if (homeFwd.length > 2) out = out.split(homeFwd).join('~');
    if (homeBack.length > 2 && homeBack !== homeFwd) out = out.split(homeBack).join('~');
  }
  out = out
    .replace(/(?:^|[\s"'(=])\/(?:Users|home)\/[^/\s"'`]+/g, (m) => `${m.startsWith('/') ? '' : m[0]}~`)
    .replace(/(?:^|[\s"'(=])[A-Za-z]:\\Users\\[^\\\s"'`]+/gi, (m) => `${/^[A-Za-z]:/.test(m) ? '' : m[0]}~`);
  return out;
}

function sanitizeSafeSummary(rawText, maxLen = 180) {
  return redactCommandText(sanitizeInline(rawText, maxLen + 40), maxLen);
}

function sanitizeRemoteSafeText(rawText, homeDir = HOME, maxLen = 180) {
  const redacted = redactCommandPreview(redactCommandText(String(rawText || ''), maxLen + 60), maxLen + 40);
  const scrubbed = scrubEmbeddedHostPaths(redacted, homeDir);
  return sanitizeInline(scrubbed, maxLen);
}

/* ---- Dismissal Ledger (Atomic JSON in stateDir) ---- */

function getDismissalsFile(opts = {}) {
  return path.join(opts.stateDir || STATE_DIR, 'inbox-dismissals.json');
}

const VALID_COLLISION_MODES = new Set(['live_dirty', 'merge_conflict', 'mixed']);

function sanitizeSuppressedFiles(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of rawList) {
    if (typeof raw !== 'string') continue;
    const p = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').slice(0, 200);
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= 64) break;
  }
  return out;
}

function formatCollisionBranchesSummary(branches = []) {
  if (!Array.isArray(branches) || branches.length === 0) return '';
  if (branches.length <= 2) return branches.join(' ↔ ');
  if (branches.length === 3) return branches.join(', ');
  return `${branches.slice(0, 3).join(', ')} +${branches.length - 3}`;
}

export function loadInboxDismissals(opts = {}) {
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const filePath = getDismissalsFile(opts);
  const raw = readJsonOrFallback(filePath, null);
  const entries = raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object' ? raw.entries : {};
  const alive = {};
  for (const [id, rec] of Object.entries(entries)) {
    if (!SAFE_ITEM_ID_RE.test(id) || !rec || typeof rec !== 'object') continue;
    const dismissedAt = Number(rec.dismissedAt || 0);
    if (!dismissedAt || now - dismissedAt > DISMISSAL_TTL_MS) continue;
    const suppressedFiles = sanitizeSuppressedFiles(rec.suppressedFiles);
    alive[id] = {
      dismissedAt,
      fingerprint: typeof rec.fingerprint === 'string' ? rec.fingerprint.slice(0, 64) : '',
      kind: typeof rec.kind === 'string' ? rec.kind.slice(0, 32) : '',
      ...(suppressedFiles.length > 0 ? { suppressedFiles } : {}),
    };
  }
  return alive;
}

function isItemDismissed(dismissals, item) {
  if (!item || BLOCKING_INBOX_KINDS.has(item.kind)) return false;
  const rec = dismissals[item.id];
  if (!rec) return false;
  // For collision clusters, stay dismissed as long as every current colliding file
  // was already acknowledged (so resolving a file doesn't re-alert, while a new file resurfaces).
  if (
    item.kind === 'swarm_alert' &&
    item.meta?.alertType === 'collision' &&
    Array.isArray(rec.suppressedFiles) &&
    rec.suppressedFiles.length > 0 &&
    Array.isArray(item.meta?.collisionFiles) &&
    item.meta.collisionFiles.length > 0
  ) {
    const suppressed = new Set(rec.suppressedFiles);
    return item.meta.collisionFiles.every((f) => suppressed.has(f));
  }
  if (!rec.fingerprint || !item.fingerprint) return true;
  return rec.fingerprint === item.fingerprint;
}

/* ---- Untrusted Live Conversation Sanitizer (P1-2 + P2-1) ---- */

function sanitizeWaitingStepInput(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const questions = Array.isArray(raw.questions)
    ? raw.questions.slice(0, 6).map((q) => ({
        question: sanitizeInline(q?.question || q?.title || '', 140),
      }))
    : [];
  return {
    stepIndex: Number.isFinite(Number(raw.stepIndex)) ? Math.max(0, Math.floor(Number(raw.stepIndex))) : 0,
    toolName: sanitizeInline(raw.toolName || '', 64),
    action: sanitizeSafeSummary(raw.action || '', 220),
    commandLine: redactCommandText(raw.commandLine || '', 240),
    trajectoryId: sanitizeInline(raw.trajectoryId || '', 96),
    interactionCase: sanitizeInline(raw.interactionCase || '', 48),
    ...(typeof raw.targetPath === 'string' && raw.targetPath.trim()
      ? { targetPath: sanitizeInline(raw.targetPath, 220) }
      : {}),
    ...(questions.length > 0 ? { questions } : {}),
  };
}

function isConversationActiveRecord(c) {
  if (!c || typeof c !== 'object') return false;
  const st = String(c.status || '').trim().toUpperCase();
  return (
    st === 'RUNNING' ||
    st === 'WAITING' ||
    Boolean(c.notFullyIdle) ||
    Number(c.backgroundTaskCount || 0) > 0 ||
    Boolean(c.hasRunningSubagents) ||
    Boolean(c.hasActiveChildren) ||
    (Array.isArray(c.waitingSteps) && c.waitingSteps.length > 0) ||
    (Array.isArray(c.waitingSubagents) && c.waitingSubagents.length > 0)
  );
}

/**
 * Strictly strips untrusted filesystem paths (`repoRoot`, `worktreePath`, `projectId`)
 * from renderer-provided `liveConversations`, prioritizes active/waiting chats before
 * capping at 200, validates CIDs, and normalizes waiting steps with deterministic SHA hashes (P1-2 & P2-1).
 */
export function sanitizeLiveConversationsInput(rawList) {
  if (!Array.isArray(rawList)) return [];
  const candidates = [];
  const seen = new Set();

  const scanCap = Math.min(rawList.length, MAX_RAW_LIVE_SCAN);
  for (let i = 0; i < scanCap; i += 1) {
    const raw = rawList[i];
    if (!raw || typeof raw !== 'object') continue;
    const id =
      typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim()
        : typeof raw.cascadeId === 'string' && raw.cascadeId.trim()
          ? raw.cascadeId.trim()
          : '';
    if (!id || !SAFE_CID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);

    const rawParent = typeof raw.parentConversationId === 'string' ? raw.parentConversationId.trim() : '';
    const parentConversationId = rawParent && SAFE_CID_RE.test(rawParent) && rawParent !== id ? rawParent : '';

    const rawSteps = Array.isArray(raw.waitingSteps) ? raw.waitingSteps.slice(0, MAX_WAITING_PER_CONVO) : [];
    const cleanedSteps = rawSteps.map(sanitizeWaitingStepInput).filter(Boolean);
    const normalizedSteps = normalizeWaitingStepsWithSha(id, cleanedSteps).map((norm, idx) => ({
      ...norm,
      ...(cleanedSteps[idx]?.targetPath ? { targetPath: cleanedSteps[idx].targetPath } : {}),
    }));

    const rawWaitingSubs = Array.isArray(raw.waitingSubagents) ? raw.waitingSubagents.slice(0, 16) : [];
    const waitingSubagents = [];
    for (const sub of rawWaitingSubs) {
      if (!sub || typeof sub !== 'object') continue;
      const subId = typeof sub.id === 'string' ? sub.id.trim() : '';
      if (!subId || !SAFE_CID_RE.test(subId) || subId === id) continue;
      const subCleaned = (Array.isArray(sub.waitingSteps) ? sub.waitingSteps.slice(0, MAX_WAITING_PER_CONVO) : [])
        .map(sanitizeWaitingStepInput)
        .filter(Boolean);
      if (subCleaned.length === 0) continue;
      const subNorm = normalizeWaitingStepsWithSha(subId, subCleaned).map((norm, idx) => ({
        ...norm,
        ...(subCleaned[idx]?.targetPath ? { targetPath: subCleaned[idx].targetPath } : {}),
      }));
      waitingSubagents.push({
        id: subId,
        title: sanitizeSafeSummary(sub.title || subId.slice(0, 8), 120),
        waitingSteps: subNorm,
      });
    }

    candidates.push({
      id,
      title: sanitizeSafeSummary(raw.title || raw.summary || id.slice(0, 8), 120),
      status: sanitizeInline(raw.status || 'IDLE', 32).toUpperCase(),
      lastModifiedTime: parseTimestampMs(raw.lastModifiedTime),
      parentConversationId,
      notFullyIdle: Boolean(raw.notFullyIdle),
      backgroundTaskCount: Number.isFinite(Number(raw.backgroundTaskCount)) ? Math.max(0, Math.floor(Number(raw.backgroundTaskCount))) : 0,
      hasRunningSubagents: Boolean(raw.hasRunningSubagents),
      hasActiveChildren: Boolean(raw.hasActiveChildren),
      waitingSteps: normalizedSteps,
      waitingSubagents,
      _origIdx: candidates.length,
    });
  }

  if (candidates.length > MAX_LIVE_CONVERSATIONS) {
    candidates.sort((a, b) => {
      const actDiff = (isConversationActiveRecord(b) ? 1 : 0) - (isConversationActiveRecord(a) ? 1 : 0);
      if (actDiff !== 0) return actDiff;
      const tsDiff = (b.lastModifiedTime || 0) - (a.lastModifiedTime || 0);
      if (tsDiff !== 0) return tsDiff;
      return a._origIdx - b._origIdx;
    });
  }

  return candidates.slice(0, MAX_LIVE_CONVERSATIONS).map(({ _origIdx, ...rec }) => rec);
}

function resolveAuthorizedBindingForCid(cid, convWtMap, catalog) {
  const empty = { repoRoot: '', worktreePath: '', branch: '', project: '', projectId: '' };
  if (!cid || !SAFE_CID_RE.test(cid)) return empty;
  const rec = convWtMap?.entries?.[cid];
  if (!rec || typeof rec !== 'object') return empty;

  const rawRepo = typeof rec.repoRoot === 'string' ? rec.repoRoot.trim() : '';
  const rawWt = typeof rec.worktreePath === 'string' ? rec.worktreePath.trim() : '';
  const repoNorm = rawRepo ? normalizeRealPath(rawRepo) : '';
  if (!repoNorm) return empty;

  const projEntry = catalog.byNorm.get(repoNorm) || null;
  if (!projEntry) return empty; // Fail-closed: only expose daemon-authorized repositories

  return {
    repoRoot: projEntry.dirPath,
    worktreePath: rawWt || projEntry.dirPath,
    branch: sanitizeInline(rec.branch || '', 96),
    project: projEntry.name,
    projectId: projEntry.id,
  };
}

function walkRootConversationId(cid, parentByCid) {
  let cur = cid;
  const visited = new Set([cur]);
  while (cur && parentByCid.has(cur)) {
    const next = parentByCid.get(cur);
    if (!next || visited.has(next)) break;
    visited.add(next);
    cur = next;
  }
  return cur;
}

function classifyWaitingStep(step, binding) {
  const isAsk =
    step.interactionCase === 'askQuestion' ||
    step.toolName === 'ask_question' ||
    step.toolName === 'askQuestion' ||
    (Array.isArray(step.questions) && step.questions.length > 0);
  if (isAsk) {
    const firstQ = step.questions?.[0]?.question || step.action || 'Waiting for your answer';
    return {
      kind: 'question',
      priority: 85,
      summary: sanitizeSafeSummary(firstQ, 180),
      lockSource: '',
    };
  }

  // Anti-spoofing (P1-2): Only promote to `lock` (priority 100) if verified against primary checkout `.agents/locks.json`
  if (binding?.repoRoot) {
    const lockMatch = verifyWaitingStepAgainstLocks(step, binding.repoRoot, {
      worktreePath: binding.worktreePath,
    });
    if (lockMatch.matched) {
      return {
        kind: 'lock',
        priority: 100,
        summary: sanitizeSafeSummary(`${lockMatch.label}: ${lockMatch.quote}`, 180),
        lockSource: lockMatch.source || '.agents/locks.json',
      };
    }
  }

  // Strip forged `[AGY Studio Lock Guard]` prefixes if locks.json did NOT verify them
  const rawAction = String(step.action || '').replace(/^\[AGY Studio (?:Lock|File|Tombstone) Guard\]\s*/i, '');
  const preview = step.commandLine || rawAction || step.toolName || 'Approval required';
  return {
    kind: 'approval',
    priority: 90,
    summary: sanitizeSafeSummary(preview, 180),
    lockSource: '',
  };
}

function collectBlockingItems(conversations, convWtMap, catalog, now) {
  const items = [];
  const dedupKeys = new Set();
  const convoById = new Map(conversations.map((c) => [c.id, c]));
  const parentByCid = new Map();
  for (const c of conversations) {
    if (c.parentConversationId) parentByCid.set(c.id, c.parentConversationId);
    for (const sub of c.waitingSubagents || []) {
      if (!parentByCid.has(sub.id)) parentByCid.set(sub.id, c.id);
    }
  }

  const pushWaiting = (targetCid, title, parentCid, step, updatedAt) => {
    const hash = String(step.waitingStepHash || '').trim() || `step-${step.stepIndex}`;
    const dedupKey = `${targetCid}:${hash}`;
    if (dedupKeys.has(dedupKey)) return;
    dedupKeys.add(dedupKey);

    const rootCid = parentCid ? walkRootConversationId(parentCid, parentByCid) : '';
    const binding =
      resolveAuthorizedBindingForCid(targetCid, convWtMap, catalog) ||
      (rootCid ? resolveAuthorizedBindingForCid(rootCid, convWtMap, catalog) : null);
    const effectiveBinding = binding?.repoRoot
      ? binding
      : rootCid
        ? resolveAuthorizedBindingForCid(rootCid, convWtMap, catalog)
        : { repoRoot: '', worktreePath: '', branch: '', project: '', projectId: '' };

    const cls = classifyWaitingStep(step, effectiveBinding);
    const isSubagent = Boolean(parentCid);
    const parentConvo = parentCid ? convoById.get(parentCid) : null;
    const priority = cls.priority + (isSubagent ? 2 : 0);

    items.push({
      schema: INBOX_SCHEMA_VERSION,
      id: `${cls.kind}:${targetCid}:${hash}`,
      fingerprint: hash,
      kind: cls.kind,
      priority,
      cid: targetCid,
      parentCid: parentCid || '',
      title: title || targetCid.slice(0, 8),
      project: effectiveBinding.project,
      repoRoot: effectiveBinding.repoRoot,
      worktreePath: effectiveBinding.worktreePath,
      branch: effectiveBinding.branch,
      summary: cls.summary,
      receiptSummary: null,
      updatedAt: updatedAt || now,
      actions: [{ id: 'jump', label: 'Jump & Act', shortcut: 'Enter' }],
      meta: {
        isSubagent,
        ...(parentCid ? { rootCid: rootCid || parentCid } : {}),
        ...(parentConvo?.title ? { parentTitle: parentConvo.title } : {}),
        ...(step.toolName ? { toolName: step.toolName } : {}),
        stepIndex: Number(step.stepIndex || 0),
        waitingStepHash: hash,
        ...(step.interactionCase ? { interactionCase: step.interactionCase } : {}),
        ...(Array.isArray(step.questions) && step.questions.length > 0 ? { questionCount: step.questions.length } : {}),
        ...(cls.lockSource ? { lockSource: cls.lockSource } : {}),
        ...(effectiveBinding.projectId ? { projectId: effectiveBinding.projectId } : {}),
      },
    });
  };

  for (const c of conversations) {
    for (const step of c.waitingSteps || []) {
      pushWaiting(c.id, c.title, c.parentConversationId, step, c.lastModifiedTime);
    }
    for (const sub of c.waitingSubagents || []) {
      for (const step of sub.waitingSteps || []) {
        pushWaiting(sub.id, sub.title, c.id, step, c.lastModifiedTime);
      }
    }
  }
  return items;
}

/* ---- Active Conversation & Worktree State Maps (Fast Layer, Uncached) ---- */

function buildActiveStateMaps(conversations, blockingCids, convWtMap) {
  const parentByCid = new Map();
  const childrenByParent = new Map();
  for (const c of conversations) {
    if (!c?.id) continue;
    if (c.parentConversationId) {
      parentByCid.set(c.id, c.parentConversationId);
      let kids = childrenByParent.get(c.parentConversationId);
      if (!kids) {
        kids = [];
        childrenByParent.set(c.parentConversationId, kids);
      }
      kids.push(c);
    }
  }

  const activeConversationCids = new Set();
  const activeChildrenByParent = new Map();
  for (const c of conversations) {
    if (!c?.id) continue;
    const isActive = isConversationActiveRecord(c) || blockingCids.has(c.id);
    if (!isActive) continue;
    if (c.parentConversationId) {
      let activeKids = activeChildrenByParent.get(c.parentConversationId);
      if (!activeKids) {
        activeKids = [];
        activeChildrenByParent.set(c.parentConversationId, activeKids);
      }
      activeKids.push(c.id);
    }
    let cur = c.id;
    const visited = new Set();
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      activeConversationCids.add(cur);
      cur = parentByCid.get(cur) || '';
    }
  }

  const activeWorktreeNorms = new Set();
  if (convWtMap?.entries && typeof convWtMap.entries === 'object') {
    for (const [entryCid, rec] of Object.entries(convWtMap.entries)) {
      if (!activeConversationCids.has(entryCid) || !rec || typeof rec !== 'object') continue;
      const wtNorm = normalizeRealPath(rec.worktreePath || '');
      if (wtNorm) activeWorktreeNorms.add(wtNorm);
    }
  }

  return { activeConversationCids, activeChildrenByParent, childrenByParent, parentByCid, activeWorktreeNorms };
}

/* ---- Opus Gate Pending Proposals & Unresolved REVISE/HOLD Verdicts ---- */

function collectReviewItems(convoById, convWtMap, catalog, opts = {}) {
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const stateDir = opts.stateDir || STATE_DIR;
  const conversationsDir =
    opts.conversationsDir ||
    process.env.ANTI_CLAUDE_CONVERSATIONS_DIR ||
    path.join(HOME, '.gemini', 'antigravity', 'conversations');
  const proposalsDir = opts.proposalsDir || path.join(stateDir, 'opus-gate-proposals') || OPUS_GATE_PROPOSALS_DIR;
  const pluginDataDir = opts.pluginDataDir || path.join(stateDir, 'opus-gate-data');
  const activeChildrenByParent = opts.activeChildrenByParent || new Map();
  const parentByCid = opts.parentByCid || new Map();
  const quotaState = (opts.loadQuotaState || loadQuotaState)(opts.quotaStateFile ? { quotaStateFile: opts.quotaStateFile } : {});
  const items = [];
  const cidsWithProposal = new Set();

  // Subagent / child conversations report to their parent coordinator and must never
  // appear as standalone "Review" items (even after they finish and transition to IDLE).
  const isSubagentCid = (cid, convo) => {
    if (convo?.parentConversationId) return true;
    if (parentByCid.has(cid)) return true;
    return isSubagentConversationFromDb(cid, { conversationsDir });
  };

  // 1. Active proposals (suppress subagents, and suppress while chat is RUNNING or an active child reviewer is already in flight)
  try {
    if (proposalsDir && fs.existsSync(proposalsDir)) {
      const ents = fs.readdirSync(proposalsDir, { withFileTypes: true }).slice(0, MAX_PROPOSAL_FILES * 2);
      for (const ent of ents) {
        if (items.length >= MAX_PROPOSAL_FILES) break;
        if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
        const cid = ent.name.slice(0, -'.json'.length);
        if (!SAFE_CID_RE.test(cid)) continue;
        const prop = readJsonOrFallback(path.join(proposalsDir, ent.name), null);
        if (!prop || typeof prop !== 'object' || prop.dismissed === true) continue;
        const ts = Number(prop.ts || prop.createdAt || 0);
        if (!ts || now - ts >= OPUS_PROPOSAL_TTL_MS) continue;

        const convo = convoById.get(cid);
        if (isSubagentCid(cid, convo)) {
          cidsWithProposal.add(cid);
          continue;
        }
        const hasActiveChild = (activeChildrenByParent.get(cid)?.length || 0) > 0;
        if (convo?.status === 'RUNNING' || convo?.hasRunningSubagents || hasActiveChild) {
          cidsWithProposal.add(cid);
          continue;
        }

        cidsWithProposal.add(cid);
        const binding = resolveAuthorizedBindingForCid(cid, convWtMap, catalog);
        const rawModelHint =
          prop.reviewerModel ||
          (String(prop.recommendedModelId || '').toLowerCase().includes('codex') ? 'codex' : 'opus');
        const spec = resolveReviewerSpec(rawModelHint);
        const diffHash = sanitizeInline(prop.diffHash || '', 64);
        const keyPart = diffHash || `ts-${ts}`;
        const propKind = sanitizeInline(prop.kind || 'review', 32);
        const reason = sanitizeSafeSummary(prop.reason || prop.summary || `Pending ${propKind} review`, 180);

        items.push({
          schema: INBOX_SCHEMA_VERSION,
          id: `review:proposal:${cid}:${sha1Short(keyPart, 12)}`,
          fingerprint: `${diffHash}:${ts}`,
          kind: 'review',
          priority: 66,
          cid,
          parentCid: convo?.parentConversationId || '',
          title: convo?.title || `Review · ${cid.slice(0, 8)}`,
          project: binding.project,
          repoRoot: binding.repoRoot,
          worktreePath: binding.worktreePath,
          branch: binding.branch,
          summary: `[${propKind}] ${reason}`,
          receiptSummary: null,
          updatedAt: ts,
          actions: [
            { id: 'review', label: 'Review', shortcut: 'r' },
            { id: 'jump', label: 'Open Chat', shortcut: 'Enter' },
            { id: 'dismiss', label: 'Dismiss', shortcut: 'd' },
          ],
          meta: {
            proposalKind: propKind,
            proposalDiffHash: diffHash,
            proposalTs: ts,
            reviewerModel: spec.key,
            quotaBlocked: Boolean(prop.quotaBlocked || (spec.pool === 'claude' && quotaState?.claude?.fiveHourRemainingPct === 0)),
            ...(binding.projectId ? { projectId: binding.projectId } : {}),
          },
        });
      }
    }
  } catch {}

  // 2. Unresolved REVISE / HOLD verdicts from opus-gate-data (drop stale verdicts when linked worktree was landed/deleted)
  try {
    if (pluginDataDir && fs.existsSync(pluginDataDir)) {
      const ents = fs.readdirSync(pluginDataDir, { withFileTypes: true }).slice(0, MAX_PROPOSAL_FILES * 2);
      for (const ent of ents) {
        if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
        const cid = ent.name.slice(0, -'.json'.length);
        if (!SAFE_CID_RE.test(cid) || cidsWithProposal.has(cid)) continue;
        const rec = readJsonOrFallback(path.join(pluginDataDir, ent.name), null);
        if (!rec || typeof rec !== 'object') continue;
        const verdict = String(rec.lastVerdict || '').trim().toUpperCase();
        if (verdict !== 'REVISE' && verdict !== 'HOLD') continue;
        const auditedAt = Number(rec.lastAuditedAt || 0);
        if (!auditedAt || now - auditedAt > VERDICT_WINDOW_MS) continue;

        const hasActiveChild = (activeChildrenByParent.get(cid)?.length || 0) > 0;
        if (hasActiveChild) continue;

        const rawBind = convWtMap?.entries?.[cid];
        if (rawBind && typeof rawBind === 'object') {
          const rawWt = typeof rawBind.worktreePath === 'string' ? rawBind.worktreePath.trim() : '';
          const rawRepo = typeof rawBind.repoRoot === 'string' ? rawBind.repoRoot.trim() : '';
          const isLinkedWt = Boolean(rawWt && rawRepo && normalizeRealPath(rawWt) !== normalizeRealPath(rawRepo));
          if (isLinkedWt && !fs.existsSync(rawWt)) continue;
        }

        const convo = convoById.get(cid);
        if (isSubagentCid(cid, convo)) continue;
        const binding = resolveAuthorizedBindingForCid(cid, convWtMap, catalog);
        const reviewer = sanitizeInline(rec.lastReviewerModel || 'opus', 64);

        items.push({
          schema: INBOX_SCHEMA_VERSION,
          id: `review:verdict:${cid}:${verdict.toLowerCase()}`,
          fingerprint: `${verdict}:${auditedAt}`,
          kind: 'review',
          priority: verdict === 'HOLD' ? 68 : 64,
          cid,
          parentCid: convo?.parentConversationId || '',
          title: convo?.title || `Audit ${verdict} · ${cid.slice(0, 8)}`,
          project: binding.project,
          repoRoot: binding.repoRoot,
          worktreePath: binding.worktreePath,
          branch: binding.branch,
          summary: `${verdict} verdict (${reviewer}) — action needed`,
          receiptSummary: null,
          updatedAt: auditedAt,
          actions: [
            { id: 'receipt', label: 'Receipt', shortcut: 'r' },
            { id: 'jump', label: 'Open Chat', shortcut: 'Enter' },
            { id: 'dismiss', label: 'Dismiss', shortcut: 'd' },
          ],
          meta: {
            verdict,
            reviewerModel: reviewer,
            ...(binding.projectId ? { projectId: binding.projectId } : {}),
          },
        });
      }
    }
  } catch {}

  return items;
}

/* ---- Stalled Background Tasks / Swarm Workers (Fast Layer) ---- */

function readConversationLastActivityMs(cid, conversationsDir, fallbackMs = 0) {
  if (!cid || !SAFE_CID_RE.test(cid) || !conversationsDir) return fallbackMs;
  const dbPath = path.join(conversationsDir, `${cid}.db`);
  let latest = fallbackMs;
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try {
      const st = fs.statSync(p, { throwIfNoEntry: false });
      if (st?.isFile() && st.mtimeMs > latest) latest = Math.floor(st.mtimeMs);
    } catch {}
  }
  return latest;
}

function readLatestTaskLogMtimeMs(cid, brainDir) {
  if (!cid || !SAFE_CID_RE.test(cid) || !brainDir) return 0;
  const tasksDir = path.join(brainDir, cid, '.system_generated', 'tasks');
  let latest = 0;
  try {
    if (!fs.existsSync(tasksDir)) return 0;
    const names = fs.readdirSync(tasksDir).slice(0, 32);
    for (const name of names) {
      if (!name.endsWith('.log')) continue;
      const st = fs.statSync(path.join(tasksDir, name), { throwIfNoEntry: false });
      if (st?.isFile() && st.mtimeMs > latest) latest = Math.floor(st.mtimeMs);
    }
  } catch {}
  return latest;
}

function resolveEffectiveStallThresholdMs(bg, thresholdMs) {
  if (bg?.kind !== 'command') return thresholdMs;
  const timeoutSec = Number(bg.notificationTimeoutSec || 0);
  const timeoutMs = Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec * 1000 : 0;
  return Math.min(Math.max(thresholdMs, timeoutMs), MAX_EFFECTIVE_STALL_THRESHOLD_MS);
}

function extractInspectableBgTasks(bg) {
  if (!bg || bg.degraded) return [];
  if (Array.isArray(bg.tasks) && bg.tasks.length > 0) {
    return bg.tasks.filter(
      (t) =>
        t &&
        t.isDaemon !== true &&
        t.kind !== 'timer' &&
        (t.kind === 'subagent' || t.kind === 'command' || t.kind === 'bg-wait')
    );
  }
  if (bg.isDaemon === true || bg.kind === 'timer') return [];
  if (bg.kind !== 'subagent' && bg.kind !== 'command' && bg.kind !== 'bg-wait') return [];
  return [bg];
}

function isConversationWaitingOrRunningBg(c) {
  return Boolean(c && (c.status === 'RUNNING' || c.notFullyIdle || c.backgroundTaskCount > 0));
}

function collectStalledBgAlerts(conversations, blockingCids, convWtMap, catalog, opts = {}) {
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const thresholdMs =
    Number(opts.stallThresholdMs) > 0 ? Number(opts.stallThresholdMs) : DEFAULT_STALL_THRESHOLD_MS;
  const conversationsDir = opts.conversationsDir || path.join(HOME, '.gemini', 'antigravity', 'conversations');
  const brainDir = opts.brainDir || ANTIGRAVITY_BRAIN_DIR;
  const childrenByParent = opts.childrenByParent || new Map();
  const inspectFn = opts.inspectBgState || inspectConversationBgState;
  const items = [];
  const reportedChildCids = new Set();
  let inspected = 0;

  // Process parent/top-level conversations first so child silence alerts attribute to parents and never duplicate.
  const orderedConversations = [
    ...conversations.filter((c) => c && !c.parentConversationId),
    ...conversations.filter((c) => c && c.parentConversationId),
  ];

  for (const c of orderedConversations) {
    if (inspected >= MAX_STALL_INSPECTIONS) break;
    if (!c || !SAFE_CID_RE.test(c.id)) continue;
    if (blockingCids.has(c.id)) continue;
    if (c.parentConversationId && reportedChildCids.has(c.id)) continue;

    const isActiveBg = isConversationWaitingOrRunningBg(c);
    const rawChildren = !c.parentConversationId ? childrenByParent.get(c.id) || [] : [];
    const activeChildren = rawChildren.filter(
      (ch) => ch && SAFE_CID_RE.test(ch.id) && !blockingCids.has(ch.id) && isConversationWaitingOrRunningBg(ch)
    );
    if (!isActiveBg && activeChildren.length === 0) continue;

    let emittedChildAlertForParent = false;
    let latestChildActivityMs = 0;

    for (const child of activeChildren) {
      if (inspected >= MAX_STALL_INSPECTIONS) break;
      inspected += 1;
      reportedChildCids.add(child.id);

      let childBg = null;
      try {
        childBg = inspectFn(child.id, { conversationsDir });
      } catch {
        childBg = null;
      }

      const childActivityMs = Math.max(
        readConversationLastActivityMs(child.id, conversationsDir, child.lastModifiedTime || 0),
        readLatestTaskLogMtimeMs(child.id, brainDir)
      );
      if (childActivityMs > latestChildActivityMs) latestChildActivityMs = childActivityMs;
      if (!childActivityMs) continue;

      const candidateTasks = extractInspectableBgTasks(childBg);
      if (candidateTasks.length === 0) continue;

      const childLabel = sanitizeInline(child.title || child.id.slice(0, 8), 48) || child.id.slice(0, 8);
      const seenStepKeys = new Set();

      for (const taskBg of candidateTasks) {
        const effectiveThresholdMs = resolveEffectiveStallThresholdMs(taskBg, thresholdMs);
        const stallDurationMs = now - childActivityMs;
        if (stallDurationMs < effectiveThresholdMs) continue;

        const toolName = sanitizeInline(taskBg.toolName || taskBg.kind, 48);
        const stepKey = Number.isInteger(taskBg.stepIdx)
          ? String(taskBg.stepIdx)
          : sha1Short(toolName || taskBg.kind, 8);
        if (seenStepKeys.has(stepKey)) continue;
        seenStepKeys.add(stepKey);

        const binding = resolveAuthorizedBindingForCid(c.id, convWtMap, catalog);
        const detail = redactCommandPreview(taskBg.detail || '', 96);
        const mins = Math.max(1, Math.round(stallDurationMs / 60_000));
        const baseSummary = `Subagent ${childLabel} ${taskBg.kind === 'command' ? 'command ' : ''}silent ${mins}m`;

        items.push({
          schema: INBOX_SCHEMA_VERSION,
          id: `swarm_alert:stall:${c.id}:${child.id}:${stepKey}`,
          fingerprint: `${child.id}:${taskBg.stepIdx ?? 0}:${toolName}`,
          kind: 'swarm_alert',
          priority: 72,
          cid: c.id,
          parentCid: '',
          title: c.title || c.id.slice(0, 8),
          project: binding.project,
          repoRoot: binding.repoRoot,
          worktreePath: binding.worktreePath,
          branch: binding.branch,
          summary: detail ? `${baseSummary} · ${detail}` : baseSummary,
          receiptSummary: null,
          updatedAt: childActivityMs,
          actions: [
            { id: 'jump', label: 'Inspect', shortcut: 'Enter' },
            { id: 'dismiss', label: 'Dismiss', shortcut: 'd' },
          ],
          meta: {
            alertType: 'stall',
            bgKind: taskBg.kind,
            toolName,
            stallDurationMs,
            childCid: child.id,
            ...(Number.isInteger(taskBg.stepIdx) ? { stepIdx: taskBg.stepIdx } : {}),
            ...(binding.projectId ? { projectId: binding.projectId } : {}),
          },
        });
        emittedChildAlertForParent = true;
      }
    }

    if (!isActiveBg || inspected >= MAX_STALL_INSPECTIONS) continue;
    inspected += 1;

    let bg = null;
    try {
      bg = inspectFn(c.id, { conversationsDir });
    } catch {
      bg = null;
    }
    if (!bg || bg.degraded || bg.kind === 'timer' || bg.isDaemon === true) continue; // Scheduled timers & daemons intentionally wait
    if (bg.kind !== 'subagent' && bg.kind !== 'command' && bg.kind !== 'bg-wait') continue;
    if (bg.kind === 'subagent' && emittedChildAlertForParent) continue;

    let lastActivityMs = readConversationLastActivityMs(c.id, conversationsDir, c.lastModifiedTime || 0);
    if (bg.kind === 'subagent') {
      if (latestChildActivityMs > lastActivityMs) lastActivityMs = latestChildActivityMs;
      for (const child of rawChildren) {
        const childAct = readConversationLastActivityMs(child.id, conversationsDir, child.lastModifiedTime || 0);
        if (childAct > lastActivityMs) lastActivityMs = childAct;
      }
    } else if (bg.kind === 'command' || bg.kind === 'bg-wait') {
      const logAct = readLatestTaskLogMtimeMs(c.id, brainDir);
      if (logAct > lastActivityMs) lastActivityMs = logAct;
    }
    if (!lastActivityMs) continue;

    const effectiveThresholdMs = resolveEffectiveStallThresholdMs(bg, thresholdMs);
    const stallDurationMs = now - lastActivityMs;
    if (stallDurationMs < effectiveThresholdMs) continue;

    const binding = resolveAuthorizedBindingForCid(c.id, convWtMap, catalog);
    const toolName = sanitizeInline(bg.toolName || bg.kind, 48);
    const detail = redactCommandPreview(bg.detail || '', 96);
    const mins = Math.max(1, Math.round(stallDurationMs / 60_000));
    const kindLabel = bg.kind === 'subagent' ? 'Subagent/Swarm' : bg.kind === 'command' ? 'Command' : 'Background task';

    items.push({
      schema: INBOX_SCHEMA_VERSION,
      id: `swarm_alert:stall:${c.id}:${sha1Short(toolName || bg.kind, 8)}`,
      fingerprint: `${c.id}:${toolName}:${bg.count || 0}`,
      kind: 'swarm_alert',
      priority: 72,
      cid: c.id,
      parentCid: c.parentConversationId || '',
      title: c.title || c.id.slice(0, 8),
      project: binding.project,
      repoRoot: binding.repoRoot,
      worktreePath: binding.worktreePath,
      branch: binding.branch,
      summary: detail ? `${kindLabel} silent ${mins}m · ${detail}` : `${kindLabel} silent ${mins}m`,
      receiptSummary: null,
      updatedAt: lastActivityMs,
      actions: [
        { id: 'jump', label: 'Inspect', shortcut: 'Enter' },
        { id: 'dismiss', label: 'Dismiss', shortcut: 'd' },
      ],
      meta: {
        alertType: 'stall',
        bgKind: bg.kind,
        toolName,
        stallDurationMs,
        ...(binding.projectId ? { projectId: binding.projectId } : {}),
      },
    });
  }
  return items;
}

/* ---- Git Layer Projection (Collisions + Landables) ---- */

function buildGitLayerItems(gitScan, convoById, { activeConversationCids = new Set(), activeWorktreeNorms = new Set(), now = Date.now() } = {}) {
  const items = [];

  for (const col of gitScan?.collisions || []) {
    const branches = Array.isArray(col.collisionBranches) ? col.collisionBranches : [];
    const shown = col.collisionFiles.slice(0, 4);
    const more = col.collisionFiles.length > 4 ? ` +${col.collisionFiles.length - 4}` : '';
    const branchesTxt = formatCollisionBranchesSummary(branches);
    const colBoundCids = Array.isArray(col.boundCids) ? col.boundCids : [];
    const activeColCid = colBoundCids.find((id) => activeConversationCids.has(id)) || '';
    const resolvedCid = activeColCid || col.cid || colBoundCids[0] || '';
    const convo = resolvedCid ? convoById.get(resolvedCid) : null;
    const titleSuffix = branches.length > 2 ? ` (${branches.length} branches)` : '';
    items.push({
      schema: INBOX_SCHEMA_VERSION,
      id: col.id,
      fingerprint: col.fingerprint,
      kind: 'swarm_alert',
      priority: 78,
      cid: resolvedCid,
      parentCid: convo?.parentConversationId || '',
      title: `${col.project || 'Repo'} · Worktree Collision${titleSuffix}`,
      project: col.project || '',
      repoRoot: col.repoRoot || '',
      worktreePath: col.worktreePath || '',
      branch: col.branch || '',
      summary: `${branchesTxt} overlap on ${shown.join(', ')}${more}`,
      receiptSummary: null,
      updatedAt: col.updatedAt || now,
      actions: [
        ...(resolvedCid ? [{ id: 'jump', label: 'Open Chat', shortcut: 'Enter' }] : []),
        { id: 'receipt', label: 'Receipt', shortcut: 'r' },
        { id: 'dismiss', label: 'Dismiss', shortcut: 'd' },
      ],
      meta: {
        alertType: 'collision',
        collisionBranches: branches.slice(0, 12),
        collisionFiles: col.collisionFiles.slice(0, 16),
        ...(Number(col.collisionPairCount) > 0 ? { collisionPairCount: Number(col.collisionPairCount) } : {}),
        ...(Array.isArray(col.collisionPairs) && col.collisionPairs.length > 0
          ? { collisionPairs: col.collisionPairs.slice(0, 8) }
          : {}),
        ...(VALID_COLLISION_MODES.has(col.collisionMode) ? { collisionMode: col.collisionMode } : {}),
        ...(col.projectId ? { projectId: col.projectId } : {}),
      },
    });
  }

  for (const land of gitScan?.landables || []) {
    // Fast-layer active guard (uncached): never surface a worktree as landable while any bound chat/subagent is active
    const allBoundCids = Array.from(
      new Set([...(Array.isArray(land.boundCids) ? land.boundCids : []), ...(land.cid ? [land.cid] : [])])
    );
    const wtNorm = normalizeRealPath(land.worktreePath || '');
    const isBoundActive =
      allBoundCids.some((id) => activeConversationCids.has(id)) || (wtNorm && activeWorktreeNorms.has(wtNorm));
    if (isBoundActive) continue;

    // CLI-created unbound worktree cooldown: avoid promoting a branch that was just mutated within 60s
    if (allBoundCids.length === 0 && Number(land.recentWriteMs || 0) > 0 && now - Number(land.recentWriteMs) < UNBOUND_WORKTREE_COOLDOWN_MS) {
      continue;
    }

    const rs = {
      ...land.receiptSummary,
      scannedAt: Number(gitScan?.scannedAt || now),
    };
    const verBonus =
      rs.verificationState === 'passed' ? 4 : rs.verificationState === 'failed' ? -4 : rs.verificationState === 'unverified_after_edit' ? -2 : 0;
    const convo = land.cid ? convoById.get(land.cid) : null;
    const realUpdatedAt =
      Math.max(Number(land.updatedAt || 0), Number(rs.headCommitTs || 0), Number(convo?.lastModifiedTime || 0)) ||
      Number(gitScan?.scannedAt || now);
    items.push({
      schema: INBOX_SCHEMA_VERSION,
      id: land.id,
      fingerprint: land.fingerprint,
      kind: 'landable',
      priority: 50 + verBonus,
      cid: land.cid || '',
      parentCid: convo?.parentConversationId || '',
      title: convo?.title || `${land.branch} → ${rs.baseBranch}`,
      project: land.project || '',
      repoRoot: land.repoRoot || '',
      worktreePath: land.worktreePath || '',
      branch: land.branch || rs.branch,
      summary: `${rs.ahead} ahead · ${rs.filesChanged} files (+${rs.added}/-${rs.deleted}) · ${rs.verificationState}`,
      receiptSummary: rs,
      updatedAt: realUpdatedAt,
      actions: [
        { id: 'land', label: `Land → ${rs.baseBranch}`, shortcut: 'm' },
        { id: 'receipt', label: 'Receipt', shortcut: 'r' },
        ...(land.cid ? [{ id: 'jump', label: 'Open Chat', shortcut: 'Enter' }] : []),
        { id: 'dismiss', label: 'Dismiss', shortcut: 'd' },
      ],
      meta: {
        ...(land.projectId ? { projectId: land.projectId } : {}),
      },
    });
  }

  return items;
}

/* ---- Continuous Mission Projection ---- */

function collectMissionItems(convoById, convWtMap, catalog, opts = {}) {
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const stateDir = opts.stateDir || STATE_DIR;
  const missionsDir = opts.missionsDir || path.join(stateDir, 'missions');
  const items = [];

  try {
    if (!missionsDir || !fs.existsSync(missionsDir)) return items;
    const ents = fs.readdirSync(missionsDir, { withFileTypes: true }).slice(0, MAX_MISSION_FILES * 2);
    for (const ent of ents) {
      if (items.length >= MAX_MISSION_FILES) break;
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const fileCid = ent.name.slice(0, -'.json'.length);
      if (!SAFE_CID_RE.test(fileCid)) continue;
      const m = readJsonOrFallback(path.join(missionsDir, ent.name), null);
      if (!m || typeof m !== 'object' || m.dismissed === true) continue;
      const cid = typeof m.cid === 'string' && SAFE_CID_RE.test(m.cid.trim()) ? m.cid.trim() : fileCid;
      const state = typeof m.state === 'string' ? m.state.trim().toUpperCase() : '';
      if (!VALID_MISSION_INBOX_STATES.has(state)) continue;

      const convo = convoById.get(cid) || null;
      const binding = resolveAuthorizedBindingForCid(cid, convWtMap, catalog);
      const isAlert = state === 'TRIPPED' || state === 'STALLED';
      const priority = isAlert ? 82 : state === 'LANDABLE' ? 68 : 45;
      const rev = Math.max(1, Math.floor(Number(m.revision) || 1));
      const currentSprint = Math.max(0, Math.floor(Number(m.currentSprint) || 0));
      const maxSprints = Math.max(0, Math.floor(Number(m.maxSprints) || 0));
      const missionEngine = m.engine === 'codex' ? 'codex' : 'host';
      const budgetPct = Number.isFinite(m?.liveUsage?.pct) ? Number(m.liveUsage.pct) : null;
      const degradedToBoundedExec = Boolean(m?.degradedToBoundedExec);
      const reason = String(m.tripReason || m.pauseReason || '').trim();
      const summary = sanitizeSafeSummary(
        `Sprint ${currentSprint}/${maxSprints} · ${state}${reason ? ` (${reason})` : ''}`,
        180
      );
      const title = sanitizeSafeSummary(convo?.title || m.title || m.goal || `Mission ${cid.slice(0, 8)}`, 120);
      const actions =
        state === 'RUNNING' || state === 'RESTING'
          ? ['mission_pause', 'mission_steer', 'mission_kill', 'jump']
          : state === 'PAUSED'
            ? ['mission_steer', 'mission_kill', 'jump']
            : isAlert
              ? ['mission_kill', 'jump', 'dismiss']
              : ['land', 'receipt', 'jump', 'dismiss'];

      items.push({
        schema: INBOX_SCHEMA_VERSION,
        id: `mission:${cid}:${rev}`,
        fingerprint: `${state}:${currentSprint}:${rev}:${reason}`,
        kind: 'mission',
        priority,
        blocking: isAlert,
        cid,
        cascadeId: cid,
        parentCid: convo?.parentConversationId || '',
        title,
        project: binding.project,
        repoRoot: binding.repoRoot,
        worktreePath: binding.worktreePath,
        branch: binding.branch || sanitizeInline(m.branch || '', 96),
        summary,
        receiptSummary: null,
        missionState: state,
        missionEngine,
        budgetPct,
        degradedToBoundedExec,
        currentSprint,
        maxSprints,
        updatedAt:
          parseTimestampMs(m.updatedAt) ||
          parseTimestampMs(m.armedAt) ||
          parseTimestampMs(m.createdAt) ||
          Number(convo?.lastModifiedTime || 0) ||
          now,
        actions,
        meta: {
          ...(reason ? { reason: sanitizeInline(reason, 96) } : {}),
          ...(binding.projectId ? { projectId: binding.projectId } : {}),
        },
      });
    }
  } catch {}

  return items;
}

/* ---- Main Aggregator ---- */

export async function buildDecisionInbox(params = {}, opts = {}) {
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const nativeProjectsDir = opts.nativeProjectsDir || NATIVE_PROJECTS_DIR;
  const convWtDir = opts.convWtDir || CONV_WORKTREES_DIR;
  const catalog = readAuthorizedProjectCatalog({
    authorizedDirs: opts.authorizedDirs,
    nativeProjectsDir,
  });

  // Validate projectId filter strictly if provided (P1-3 fail-closed)
  const filterProjectId = typeof params?.projectId === 'string' ? params.projectId.trim() : '';
  if (filterProjectId && !catalog.byProjectId.has(filterProjectId)) {
    return { ok: false, error: 'unknown_project' };
  }

  const convWtMap = loadConversationWorktreeMap({ convWtDir });

  // Fast Layer conversations: prefer caller-provided liveConversations (sanitized!), else disk fallback
  let rawConversations = Array.isArray(params?.liveConversations)
    ? params.liveConversations
    : Array.isArray(opts.liveConversations)
      ? opts.liveConversations
      : null;
  if (!rawConversations) {
    try {
      const diskRes = (opts.readConversationListFromDisk || readConversationListFromDisk)({
        includeSubagents: true,
        ...(opts.antigravityDir ? { antigravityDir: opts.antigravityDir } : {}),
      });
      rawConversations = Array.isArray(diskRes?.conversations) ? diskRes.conversations : [];
    } catch {
      rawConversations = [];
    }
  }
  const conversations = sanitizeLiveConversationsInput(rawConversations);
  const convoById = new Map(conversations.map((c) => [c.id, c]));

  // Fast Layer (uncached — never collides across Desktop & Remote snapshots)
  const blockingItems = collectBlockingItems(conversations, convWtMap, catalog, now);
  const blockingCids = new Set(blockingItems.map((it) => it.cid).filter(Boolean));
  const { activeConversationCids, activeChildrenByParent, childrenByParent, parentByCid, activeWorktreeNorms } =
    buildActiveStateMaps(conversations, blockingCids, convWtMap);
  const reviewItems = collectReviewItems(convoById, convWtMap, catalog, {
    ...opts,
    activeChildrenByParent,
    parentByCid,
    now,
  });
  const stallItems = collectStalledBgAlerts(conversations, blockingCids, convWtMap, catalog, {
    ...opts,
    childrenByParent,
    now,
  });
  const missionItems = collectMissionItems(convoById, convWtMap, catalog, {
    ...opts,
    now,
  });

  // Git Layer (daemon-wide 20s cache + concurrency cap = 4)
  let gitScan = { collisions: [], landables: [], scannedAt: now, fromCache: false };
  if (opts.skipGitScan !== true) {
    try {
      gitScan = await (opts.scanGitLayer || scanInboxGitLayerAsync)({
        ...opts,
        projectCatalog: catalog,
        force: Boolean(params?.force),
        fastOnly: Boolean(params?.fastOnly),
        now,
      });
    } catch {
      gitScan = { collisions: [], landables: [], scannedAt: now, fromCache: false };
    }
  }
  const gitItems = buildGitLayerItems(gitScan, convoById, {
    activeConversationCids,
    activeWorktreeNorms,
    now,
  });

  const dismissals = loadInboxDismissals({ ...opts, now });

  let merged = [...blockingItems, ...missionItems, ...reviewItems, ...stallItems, ...gitItems].filter(
    (item) => !isItemDismissed(dismissals, item)
  );

  if (filterProjectId) {
    merged = merged.filter((item) => item.meta?.projectId === filterProjectId);
  }

  merged.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if ((b.updatedAt || 0) !== (a.updatedAt || 0)) return (b.updatedAt || 0) - (a.updatedAt || 0);
    return String(a.id).localeCompare(String(b.id));
  });

  const counts = {
    total: merged.length,
    lock: 0,
    approval: 0,
    question: 0,
    swarm_alert: 0,
    review: 0,
    landable: 0,
    mission: 0,
    blocking: 0,
  };
  for (const item of merged) {
    if (item.kind in counts) counts[item.kind] += 1;
    if (BLOCKING_INBOX_KINDS.has(item.kind) || item.blocking === true) counts.blocking += 1;
  }

  return {
    ok: true,
    schema: INBOX_SCHEMA_VERSION,
    generatedAt: now,
    gitScannedAt: gitScan.scannedAt || now,
    gitFromCache: Boolean(gitScan.fromCache),
    counts,
    items: merged,
  };
}

/* ---- Strict Allowlist Remote Sanitizer (Invariant I11 + I12, P1-3) ---- */

function redactRemotePathEntry(filePath) {
  const s = String(filePath || '').trim().replace(/\\/g, '/');
  if (!s) return '';
  if (isSensitiveRepoPath(s)) {
    return `[sensitive:${path.basename(s)}]`;
  }
  return sanitizeInline(s, 140);
}

/**
 * Explicit allowlist projection for Remote PWA (`studio.inbox`).
 * - Rebuilds every item, `receiptSummary`, and `meta` from scratch (ZERO spread cloning).
 * - Strips raw absolute host paths, secrets, and sensitive filenames.
 * - NEVER includes `land` or `dismiss` actions, and omits full `headSha`.
 */
export function sanitizeInboxForRemote(inbox, { homeDir = HOME } = {}) {
  if (!inbox || typeof inbox !== 'object' || inbox.ok !== true) {
    return { ok: false, error: String(inbox?.error || 'inbox_unavailable') };
  }

  const rawItems = Array.isArray(inbox.items) ? inbox.items : [];
  const items = [];

  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object' || !VALID_INBOX_KINDS.has(raw.kind)) continue;

    if (raw.kind === 'mission') {
      const mCid =
        typeof raw.cascadeId === 'string' && SAFE_CID_RE.test(raw.cascadeId)
          ? raw.cascadeId
          : typeof raw.cid === 'string' && SAFE_CID_RE.test(raw.cid)
            ? raw.cid
            : '';
      const safeMissionActions = [];
      for (const act of Array.isArray(raw.actions) ? raw.actions : []) {
        const aid = typeof act === 'string' ? act : String(act?.id || '');
        if (REMOTE_MISSION_ACTIONS.has(aid) && !safeMissionActions.includes(aid)) {
          safeMissionActions.push(aid);
        }
      }
      const mState = VALID_MISSION_INBOX_STATES.has(raw.missionState) ? raw.missionState : 'RUNNING';
      const missionEngine = raw.missionEngine === 'codex' ? 'codex' : 'host';
      const budgetPct = Number.isFinite(raw.budgetPct) ? Number(raw.budgetPct) : null;
      const degradedToBoundedExec = Boolean(raw.degradedToBoundedExec);
      items.push({
        schema: INBOX_SCHEMA_VERSION,
        id: sanitizeInline(raw.id || '', 160),
        kind: 'mission',
        priority: Number(raw.priority || 45),
        blocking: Boolean(raw.blocking),
        cid: mCid,
        cascadeId: mCid,
        parentCid: typeof raw.parentCid === 'string' && SAFE_CID_RE.test(raw.parentCid) ? raw.parentCid : '',
        title: sanitizeRemoteSafeText(raw.title || '', homeDir, 120),
        project: sanitizeInline(raw.project || '', 80),
        branch: sanitizeInline(raw.branch || '', 96),
        summary: sanitizeRemoteSafeText(raw.summary || '', homeDir, 180),
        missionState: mState,
        missionEngine,
        budgetPct,
        degradedToBoundedExec,
        currentSprint: Math.max(0, Math.floor(Number(raw.currentSprint) || 0)),
        maxSprints: Math.max(0, Math.floor(Number(raw.maxSprints) || 0)),
        updatedAt: Number(raw.updatedAt || 0),
        actions: safeMissionActions,
        meta: raw.meta?.projectId ? { projectId: sanitizeInline(raw.meta.projectId, 128) } : {},
      });
      continue;
    }

    const safeActions = [];
    for (const act of Array.isArray(raw.actions) ? raw.actions : []) {
      const aid = String(act?.id || '');
      // Strictly forbid write/land/dismiss actions over Remote inbox feed
      if (aid === 'jump' || aid === 'receipt') {
        safeActions.push({
          id: aid,
          label: sanitizeInline(act?.label || (aid === 'jump' ? 'Open' : 'Receipt'), 40),
        });
      }
    }

    const rawRs = raw.receiptSummary && typeof raw.receiptSummary === 'object' ? raw.receiptSummary : null;
    const receiptSummary = rawRs
      ? {
          branch: sanitizeInline(rawRs.branch || '', 96),
          baseBranch: sanitizeInline(rawRs.baseBranch || '', 96),
          headShortSha: sanitizeInline(rawRs.headShortSha || String(rawRs.headSha || '').slice(0, 7), 12),
          ahead: Number(rawRs.ahead || 0),
          behind: Number(rawRs.behind || 0),
          dirtyCount: Number(rawRs.dirtyCount || 0),
          filesChanged: Number(rawRs.filesChanged || 0),
          added: Number(rawRs.added || 0),
          deleted: Number(rawRs.deleted || 0),
          verificationState: sanitizeInline(rawRs.verificationState || 'no_tests', 32),
          editedAfterLastTest: Boolean(rawRs.editedAfterLastTest),
          reviewStatus: sanitizeInline(rawRs.reviewStatus || 'none', 32),
          compactionGen: Number(rawRs.compactionGen || 0),
          canLand: Boolean(rawRs.canLand),
          recommendedMode: rawRs.recommendedMode === 'squash' ? 'squash' : 'merge',
        }
      : null;

    const rawMeta = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
    const safeCollisionFiles = Array.isArray(rawMeta.collisionFiles)
      ? rawMeta.collisionFiles.slice(0, 8).map(redactRemotePathEntry).filter(Boolean)
      : undefined;
    const safeCollisionBranches = Array.isArray(rawMeta.collisionBranches)
      ? rawMeta.collisionBranches.slice(0, 8).map((b) => sanitizeInline(b, 64)).filter(Boolean)
      : undefined;

    const meta = {};
    if (rawMeta.isSubagent) meta.isSubagent = true;
    if (typeof rawMeta.parentTitle === 'string' && rawMeta.parentTitle) {
      meta.parentTitle = sanitizeRemoteSafeText(rawMeta.parentTitle, homeDir, 100);
    }
    if (typeof rawMeta.toolName === 'string' && rawMeta.toolName) {
      meta.toolName = sanitizeInline(rawMeta.toolName, 64);
    }
    if (Number.isInteger(rawMeta.stepIndex)) meta.stepIndex = rawMeta.stepIndex;
    if (typeof rawMeta.waitingStepHash === 'string' && /^[0-9a-f]{16}$/i.test(rawMeta.waitingStepHash)) {
      meta.waitingStepHash = rawMeta.waitingStepHash;
    }
    if (typeof rawMeta.interactionCase === 'string' && rawMeta.interactionCase) {
      meta.interactionCase = sanitizeInline(rawMeta.interactionCase, 48);
    }
    if (Number.isInteger(rawMeta.questionCount) && rawMeta.questionCount > 0) {
      meta.questionCount = rawMeta.questionCount;
    }
    if (typeof rawMeta.lockSource === 'string' && rawMeta.lockSource) {
      meta.lockSource = sanitizeInline(rawMeta.lockSource, 48);
    }
    if (typeof rawMeta.alertType === 'string' && rawMeta.alertType) {
      meta.alertType = sanitizeInline(rawMeta.alertType, 32);
    }
    if (typeof rawMeta.bgKind === 'string' && rawMeta.bgKind) {
      meta.bgKind = sanitizeInline(rawMeta.bgKind, 32);
    }
    if (Number.isFinite(Number(rawMeta.stallDurationMs)) && Number(rawMeta.stallDurationMs) > 0) {
      meta.stallDurationMs = Math.floor(Number(rawMeta.stallDurationMs));
    }
    if (typeof rawMeta.childCid === 'string' && SAFE_CID_RE.test(rawMeta.childCid)) {
      meta.childCid = rawMeta.childCid;
    }
    if (Number.isInteger(rawMeta.stepIdx) && rawMeta.stepIdx >= 0) {
      meta.stepIdx = rawMeta.stepIdx;
    }
    if (safeCollisionBranches && safeCollisionBranches.length > 0) {
      meta.collisionBranches = safeCollisionBranches;
    }
    if (safeCollisionFiles && safeCollisionFiles.length > 0) {
      meta.collisionFiles = safeCollisionFiles;
    }
    if (Number.isInteger(rawMeta.collisionPairCount) && rawMeta.collisionPairCount > 0) {
      meta.collisionPairCount = Math.min(999, rawMeta.collisionPairCount);
    }
    if (typeof rawMeta.collisionMode === 'string' && VALID_COLLISION_MODES.has(rawMeta.collisionMode)) {
      meta.collisionMode = rawMeta.collisionMode;
    }
    if (typeof rawMeta.proposalKind === 'string' && rawMeta.proposalKind) {
      meta.proposalKind = sanitizeInline(rawMeta.proposalKind, 32);
    }
    if (typeof rawMeta.reviewerModel === 'string' && rawMeta.reviewerModel) {
      meta.reviewerModel = sanitizeInline(rawMeta.reviewerModel, 32);
    }
    if (rawMeta.quotaBlocked) meta.quotaBlocked = true;
    if (typeof rawMeta.verdict === 'string' && rawMeta.verdict) {
      meta.verdict = sanitizeInline(rawMeta.verdict, 16);
    }
    if (typeof rawMeta.projectId === 'string' && rawMeta.projectId) {
      meta.projectId = sanitizeInline(rawMeta.projectId, 128);
    }

    let safeSummary = sanitizeRemoteSafeText(raw.summary || '', homeDir, 180);
    if (raw.kind === 'swarm_alert' && rawMeta.alertType === 'collision' && safeCollisionFiles && safeCollisionBranches) {
      const shown = safeCollisionFiles.slice(0, 4);
      const more = safeCollisionFiles.length > 4 ? ` +${safeCollisionFiles.length - 4}` : '';
      safeSummary = sanitizeRemoteSafeText(
        `${formatCollisionBranchesSummary(safeCollisionBranches)} overlap on ${shown.join(', ')}${more}`,
        homeDir,
        180
      );
    }

    items.push({
      schema: INBOX_SCHEMA_VERSION,
      id: sanitizeInline(raw.id || '', 160),
      kind: raw.kind,
      priority: Number(raw.priority || 0),
      cid: typeof raw.cid === 'string' && SAFE_CID_RE.test(raw.cid) ? raw.cid : '',
      parentCid: typeof raw.parentCid === 'string' && SAFE_CID_RE.test(raw.parentCid) ? raw.parentCid : '',
      title: sanitizeRemoteSafeText(raw.title || '', homeDir, 120),
      project: sanitizeInline(raw.project || '', 80),
      repoRoot: formatRemoteSafePath(raw.repoRoot || '', homeDir),
      worktreePath: formatRemoteSafePath(raw.worktreePath || '', homeDir),
      branch: sanitizeInline(raw.branch || '', 96),
      summary: safeSummary,
      receiptSummary,
      updatedAt: Number(raw.updatedAt || 0),
      actions: safeActions,
      meta,
    });
  }

  const rawCounts = inbox.counts && typeof inbox.counts === 'object' ? inbox.counts : {};
  return {
    ok: true,
    schema: INBOX_SCHEMA_VERSION,
    generatedAt: Number(inbox.generatedAt || Date.now()),
    gitScannedAt: Number(inbox.gitScannedAt || inbox.generatedAt || Date.now()),
    counts: {
      total: items.length,
      lock: Number(rawCounts.lock || 0),
      approval: Number(rawCounts.approval || 0),
      question: Number(rawCounts.question || 0),
      swarm_alert: Number(rawCounts.swarm_alert || 0),
      review: Number(rawCounts.review || 0),
      landable: Number(rawCounts.landable || 0),
      mission: Number(rawCounts.mission || 0),
      blocking: Number(rawCounts.blocking || 0),
    },
    items,
  };
}
