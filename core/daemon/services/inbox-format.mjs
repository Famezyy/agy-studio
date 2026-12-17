import path from 'node:path';
import { clampNonNegInt } from '../../shared/sanitize.mjs';
import { isReadOnlyRemoteEntry, parseRemoteConversationRef, REMOTE_READONLY_CAPABILITIES } from '../../../remote/shared/protocol.mjs';
import { normalizeWaitingStepsWithSha } from '../remote/disk-fallback.mjs';
import { HOME } from '../env.mjs';
import { WORKTREE_CID_RE as SAFE_CID_RE } from '../../shared/git-paths.mjs';
import { isSensitiveRepoPath } from '../remote/git-bridge.mjs';
import { redactCommandPreview } from './bg-task-status.mjs';
import { formatRemoteSafePath, redactCommandText, sanitizeInline } from './receipt-transcript.mjs';

export const INBOX_SCHEMA_VERSION = 1;
export const VALID_INBOX_KINDS = new Set(['lock', 'approval', 'question', 'swarm_alert', 'review', 'landable']);
export const VALID_COLLISION_MODES = new Set(['live_dirty', 'merge_conflict', 'mixed']);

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

function sanitizeRemoteSafeText(rawText, homeDir = HOME, maxLen = 180) {
  const redacted = redactCommandPreview(redactCommandText(String(rawText || ''), maxLen + 60), maxLen + 40);
  const scrubbed = scrubEmbeddedHostPaths(redacted, homeDir);
  return sanitizeInline(scrubbed, maxLen);
}

export const MAX_RAW_LIVE_SCAN = 5000;
const MAX_REMOTE_CONVERSATIONS = 200;
const MAX_REMOTE_ITEMS = 60;
const rows = list => Array.isArray(list) ? list : [];

function relatedRef(raw, owner) {
  const other = parseRemoteConversationRef(raw);
  return other?.hostId === owner.hostId && other.ref !== owner.ref ? other.ref : '';
}

function remoteTime(value) {
  const ms = Number(value) || (typeof value === 'string' ? Date.parse(value) : 0);
  return ms > 0 && ms <= 8640000000000000 ? Math.floor(ms) : 0;
}

function remoteText(value, limit, homeDir) {
  if (typeof value !== 'string') return '';
  return sanitizeRemoteSafeText(value.replace(/(?:[a-z]:)?[\\/]Users[\\/][^\\/\s"'`]+|\/home\/[^/\s"'`]+/gi, '~'), homeDir, limit);
}

// This is a display projection. Never resolve a project, path or UUID on this machine.
function remoteSummary(raw, ref, parent = null) {
  const { hostId, ref: id } = ref;
  const parentConversationId = relatedRef(raw.parentConversationId, ref) || parent?.ref || '';
  const steps = rows(raw.waitingSteps).slice(0, 12).filter(Boolean).map(step => ({
    stepIndex: clampNonNegInt(step.stepIndex), toolName: remoteText(step.toolName, 64),
    action: remoteText(step.action, 220), commandLine: remoteText(step.commandLine, 240),
    trajectoryId: remoteText(step.trajectoryId, 96), interactionCase: remoteText(step.interactionCase, 48),
    questions: rows(step.questions).slice(0, 6).map(q => ({ question: remoteText(q?.question || q?.title, 140) })),
  }));
  const children = list => {
    if (parent) return [];
    const result = [];
    for (const child of rows(list)) {
      const childRef = parseRemoteConversationRef(child?.id);
      if (childRef?.hostId !== hostId || childRef.ref === id) continue;
      result.push(remoteSummary(child, childRef, ref));
      if (result.length >= 16) break;
    }
    return result;
  };
  return {
    id, remoteRef: id, remoteHostId: hostId, isRemote: true, readOnly: true,
    capabilities: { ...REMOTE_READONLY_CAPABILITIES }, offlineCache: Boolean(raw.offlineCache || raw.offlineRemoteControlCache),
    title: remoteText(raw.title || raw.summary, 120) || id, summary: remoteText(raw.summary, 180),
    status: remoteText(raw.status, 32).toUpperCase() || 'IDLE', stepCount: clampNonNegInt(raw.stepCount),
    turnActive: Boolean(raw.turnActive), backgroundRunning: Boolean(raw.backgroundRunning || raw.notFullyIdle || raw.hasActiveChildren),
    hasRunningSubagents: Boolean(raw.hasRunningSubagents), backgroundTaskCount: clampNonNegInt(raw.backgroundTaskCount),
    parentConversationId, isSubagent: Boolean(parentConversationId || raw.isSubagent), subagentLabel: remoteText(raw.subagentLabel, 64),
    projectId: '', projectName: remoteText(raw.projectName, 80), remoteProjectPath: remoteText(raw.remoteProjectPath, 160),
    remoteProjectId: remoteText(raw.remoteProjectId, 128),
    createdTime: remoteTime(raw.createdTime), lastModifiedTime: remoteTime(raw.lastModifiedTime),
    waitingSteps: normalizeWaitingStepsWithSha(id, steps),
    waitingSubagents: children(raw.waitingSubagents), runningSubagents: children(raw.runningSubagents),
  };
}

function remotePriority(c) {
  if (c.waitingSteps.length || c.waitingSubagents.length || c.status === 'WAITING') return 2;
  if (/^(KILLED|CANCELED|COMPLETED)$/.test(c.status)) return 0;
  return Number(c.turnActive || c.backgroundRunning || c.hasRunningSubagents || c.backgroundTaskCount > 0 ||
    c.runningSubagents.length > 0 || /^(RUNNING|ACTIVE|IN_PROGRESS|BUSY)$/.test(c.status));
}

export function sanitizeRemoteConversationsInput(rawList) {
  const candidates = new Map();
  for (const raw of rows(rawList).slice(0, MAX_RAW_LIVE_SCAN)) {
    const ref = parseRemoteConversationRef(raw?.id || raw?.cascadeId);
    if (!ref || candidates.has(ref.ref) || raw.archived) continue;
    candidates.set(ref.ref, remoteSummary(raw, ref));
  }
  return [...candidates.values()].sort((a, b) => remotePriority(b) - remotePriority(a) ||
    b.lastModifiedTime - a.lastModifiedTime).slice(0, MAX_REMOTE_CONVERSATIONS);
}

// Both the aggregator and the wire boundary construct cards through this allowlist.
function projectRemoteItem(raw, homeDir) {
  const ref = parseRemoteConversationRef(raw?.cid);
  if (!ref || !['approval', 'question', 'running'].includes(raw.kind)) return null;
  const { hostId, ref: cid } = ref;
  const { kind } = raw, parentCid = relatedRef(raw.parentCid, ref);
  const text = (value, limit) => remoteText(value, limit, homeDir);
  const offlineCache = Boolean(raw.offlineCache), hasRunningSubagents = Boolean(raw.hasRunningSubagents);
  const backgroundTaskCount = clampNonNegInt(raw.backgroundTaskCount);
  const src = raw.meta || {};
  const meta = {
    isRemote: true, readOnly: true, hostId, offlineCache, isSubagent: Boolean(parentCid || src.isSubagent),
    backgroundTaskCount, hasRunningSubagents,
  };
  if (parentCid) {
    meta.rootCid = relatedRef(src.rootCid, ref) || parentCid;
    if (src.parentTitle) meta.parentTitle = text(src.parentTitle, 100);
  }
  for (const [key, limit] of Object.entries({ subagentLabel: 64, toolName: 64, interactionCase: 48 })) {
    if (src[key]) meta[key] = text(src[key], limit);
  }
  for (const key of ['stepIndex', 'questionCount', 'runningSubagentCount', 'waitingCount']) {
    if (Number.isSafeInteger(src[key]) && src[key] >= 0) meta[key] = src[key];
  }
  if (typeof src.waitingStepHash === 'string' && /^[a-f0-9]{16}$/i.test(src.waitingStepHash)) {
    meta.waitingStepHash = src.waitingStepHash;
  }
  const running = kind === 'running';
  return {
    schema: INBOX_SCHEMA_VERSION, id: `remote:${kind}:${cid}:${meta.waitingStepHash || (running ? 'active' : 'waiting')}`,
    kind, origin: 'remote', isRemote: true, readOnly: true, hostId, cid, remoteRef: cid, parentCid,
    title: text(raw.title, 120), project: text(raw.project, 80), remoteProjectPath: text(raw.remoteProjectPath, 160),
    status: text(raw.status, 32), waiting: !running, running, offlineCache, backgroundTaskCount, hasRunningSubagents,
    summary: text(raw.summary, 180), updatedAt: remoteTime(raw.updatedAt), createdAt: remoteTime(raw.createdAt),
    actions: [], capabilities: { ...REMOTE_READONLY_CAPABILITIES }, meta,
  };
}

export function collectRemoteInboxItems(conversations, now) {
  const byId = new Map(conversations.map(c => [c.id, c]));
  for (const parent of conversations) {
    for (const child of parent.waitingSubagents) {
      const direct = byId.get(child.id);
      if (!direct?.waitingSteps.length) byId.set(child.id, child);
      else if (!direct.parentConversationId) byId.set(child.id, { ...direct, parentConversationId: parent.id });
    }
  }
  const items = [], seen = new Set();
  for (const c of byId.values()) {
    if (!remotePriority(c)) continue;
    const parent = byId.get(c.parentConversationId);
    const steps = c.waitingSteps;
    if (!steps.length && c.waitingSubagents.length && c.status !== 'RUNNING' &&
        !c.backgroundRunning && !c.hasRunningSubagents && !c.backgroundTaskCount) continue;
    for (const step of steps.length ? steps : [null]) {
      if (step && seen.has(step.waitingStepHash)) continue;
      if (step) seen.add(step.waitingStepHash);
      const question = step && (step.questions?.length || step.interactionCase === 'askQuestion' || /^ask_?question$/i.test(step.toolName));
      const kind = question ? 'question' : step || c.status === 'WAITING' ? 'approval' : 'running';
      items.push(projectRemoteItem({
        cid: c.id, parentCid: c.parentConversationId, kind, title: c.title, status: c.status,
        project: c.projectName || parent?.projectName, remoteProjectPath: c.remoteProjectPath || parent?.remoteProjectPath,
        summary: step?.questions?.[0]?.question || step?.commandLine || step?.action || step?.toolName || c.summary,
        offlineCache: c.offlineCache || parent?.offlineCache, backgroundTaskCount: c.backgroundTaskCount,
        hasRunningSubagents: c.hasRunningSubagents || c.runningSubagents.length > 0,
        updatedAt: c.lastModifiedTime || parent?.lastModifiedTime || c.createdTime || now, createdAt: c.createdTime,
        meta: {
          isSubagent: c.isSubagent, subagentLabel: c.subagentLabel, parentTitle: parent?.title,
          rootCid: parent?.parentConversationId || c.parentConversationId,
          toolName: step?.toolName, stepIndex: step?.stepIndex, waitingStepHash: step?.waitingStepHash,
          interactionCase: step?.interactionCase, questionCount: step?.questions?.length,
          runningSubagentCount: c.runningSubagents.length, waitingCount: steps.length,
        },
      }));
    }
  }
  return items.sort((a, b) => Number(b.waiting) - Number(a.waiting) || b.updatedAt - a.updatedAt).slice(0, MAX_REMOTE_ITEMS);
}

export function remoteInboxFields(remoteItems) {
  const hosts = new Map();
  const remoteCounts = { total: remoteItems.length, waiting: 0, approval: 0, question: 0, running: 0, offline: 0, hosts: 0 };
  for (const item of remoteItems) {
    const { hostId } = item;
    const host = hosts.get(hostId) || { hostId, total: 0, waiting: 0, running: 0, offline: 0 };
    hosts.set(hostId, host);
    host.total++;
    remoteCounts[item.kind]++;
    if (item.waiting) { host.waiting++; remoteCounts.waiting++; }
    if (item.running) host.running++;
    if (item.offlineCache) { host.offline++; remoteCounts.offline++; }
  }
  remoteCounts.hosts = hosts.size;
  const remoteHosts = [...hosts.values()].sort((a, b) => a.hostId.localeCompare(b.hostId));
  return { remoteItems, remoteCounts, remoteHosts };
}

export function formatCollisionBranchesSummary(branches = []) {
  if (!Array.isArray(branches) || branches.length === 0) return '';
  if (branches.length <= 2) return branches.join(' ↔ ');
  if (branches.length === 3) return branches.join(', ');
  return `${branches.slice(0, 3).join(', ')} +${branches.length - 3}`;
}

/* ---- Strict Allowlist Remote Sanitizer (Invariant I11 + I12, P1-3) ---- */

function redactRemotePathEntry(filePath) {
  const s = String(filePath || '').trim().replace(/\\/g, '/');
  if (!s) return '';
  if (isSensitiveRepoPath(s)) return `[sensitive:${path.basename(s)}]`;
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
    if (!raw || typeof raw !== 'object' || !VALID_INBOX_KINDS.has(raw.kind) || isReadOnlyRemoteEntry(raw)) continue;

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
        ahead: Number(rawRs.ahead || 0), behind: Number(rawRs.behind || 0),
        dirtyCount: Number(rawRs.dirtyCount || 0), filesChanged: Number(rawRs.filesChanged || 0),
        added: Number(rawRs.added || 0), deleted: Number(rawRs.deleted || 0),
        verificationState: sanitizeInline(rawRs.verificationState || 'no_tests', 32),
        editedAfterLastTest: Boolean(rawRs.editedAfterLastTest),
        reviewStatus: sanitizeInline(rawRs.reviewStatus || 'none', 32),
        compactionGen: Number(rawRs.compactionGen || 0), canLand: Boolean(rawRs.canLand),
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
    const copyTextFields = (limits) => {
      for (const [key, limit] of Object.entries(limits)) {
        const value = rawMeta[key];
        if (typeof value === 'string' && value) meta[key] = sanitizeInline(value, limit);
      }
    };
    if (rawMeta.isSubagent) meta.isSubagent = true;
    if (typeof rawMeta.parentTitle === 'string' && rawMeta.parentTitle) {
      meta.parentTitle = sanitizeRemoteSafeText(rawMeta.parentTitle, homeDir, 100);
    }
    copyTextFields({ toolName: 64 });
    if (Number.isInteger(rawMeta.stepIndex)) meta.stepIndex = rawMeta.stepIndex;
    if (typeof rawMeta.waitingStepHash === 'string' && /^[0-9a-f]{16}$/i.test(rawMeta.waitingStepHash)) {
      meta.waitingStepHash = rawMeta.waitingStepHash;
    }
    copyTextFields({ interactionCase: 48 });
    if (Number.isInteger(rawMeta.questionCount) && rawMeta.questionCount > 0) {
      meta.questionCount = rawMeta.questionCount;
    }
    copyTextFields({ lockSource: 48, alertType: 32, bgKind: 32 });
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
    copyTextFields({ proposalKind: 32, reviewerModel: 32 });
    if (rawMeta.quotaBlocked) meta.quotaBlocked = true;
    copyTextFields({ verdict: 16, projectId: 128 });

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
      schema: INBOX_SCHEMA_VERSION, id: sanitizeInline(raw.id || '', 160), kind: raw.kind,
      priority: Number(raw.priority || 0),
      cid: typeof raw.cid === 'string' && SAFE_CID_RE.test(raw.cid) ? raw.cid : '',
      parentCid: typeof raw.parentCid === 'string' && SAFE_CID_RE.test(raw.parentCid) ? raw.parentCid : '',
      title: sanitizeRemoteSafeText(raw.title || '', homeDir, 120),
      project: sanitizeInline(raw.project || '', 80),
      repoRoot: formatRemoteSafePath(raw.repoRoot || '', homeDir),
      worktreePath: formatRemoteSafePath(raw.worktreePath || '', homeDir),
      branch: sanitizeInline(raw.branch || '', 96), summary: safeSummary, receiptSummary,
      updatedAt: Number(raw.updatedAt || 0), actions: safeActions, meta,
    });
  }

  const rawCounts = inbox.counts && typeof inbox.counts === 'object' ? inbox.counts : {};
  return {
    ok: true,
    schema: INBOX_SCHEMA_VERSION,
    generatedAt: Number(inbox.generatedAt || Date.now()),
    gitScannedAt: Number(inbox.gitScannedAt || inbox.generatedAt || Date.now()),
    counts: {
      total: items.length, lock: Number(rawCounts.lock || 0), approval: Number(rawCounts.approval || 0),
      question: Number(rawCounts.question || 0), swarm_alert: Number(rawCounts.swarm_alert || 0),
      review: Number(rawCounts.review || 0), landable: Number(rawCounts.landable || 0),
      blocking: Number(rawCounts.blocking || 0),
    },
    items,
    ...remoteInboxFields(rows(inbox.remoteItems).slice(0, MAX_REMOTE_ITEMS).map(item => projectRemoteItem(item, homeDir)).filter(Boolean)),
  };
}
