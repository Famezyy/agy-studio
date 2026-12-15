import path from 'node:path';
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
    if (!raw || typeof raw !== 'object' || !VALID_INBOX_KINDS.has(raw.kind)) continue;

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
  };
}
