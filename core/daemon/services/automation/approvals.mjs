/**
 * Automation Broker — One-Shot Digest-Bound Approval Store.
 * 60s TTL, atomic single consumption, taskGen & navigation/target invalidation.
 * `allowForTask` honored strictly for AMBER_ROUTINE only.
 * L2 Daemon module: pure Node built-ins + L1 protocol constants only.
 */
import crypto from 'node:crypto';
import {
  APPROVAL_CLASSES,
  APPROVAL_TTL_MS,
  computeApprovalDigest,
} from '../../../shared/automation-protocol.mjs';

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export function createApprovalStore({
  now = () => Date.now(),
  defaultTtlMs = APPROVAL_TTL_MS,
} = {}) {
  const approvals = new Map();

  function snapshot(rec) {
    if (!rec) return null;
    return {
      approvalId: rec.approvalId,
      taskId: rec.taskId,
      taskGen: rec.taskGen,
      brokerEpoch: rec.brokerEpoch,
      cls: rec.cls,
      action: rec.action,
      digest: rec.digest,
      docRev: rec.docRev,
      policyRev: rec.policyRev,
      origin: rec.origin,
      tabKey: rec.tabKey,
      scopeKey: rec.scopeKey,
      scopeType: rec.scopeType,
      scopeValue: rec.scopeValue,
      reason: rec.reason,
      status: rec.status,
      allowForTask: rec.allowForTask,
      allowForTaskEligible: rec.cls === APPROVAL_CLASSES.AMBER_ROUTINE,
      consumed: rec.consumed,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
      decidedAt: rec.decidedAt,
      consumedAt: rec.consumedAt,
      invalidationReason: rec.invalidationReason,
    };
  }

  function createApproval({
    taskId,
    taskGen,
    brokerEpoch = '',
    cls,
    action,
    arguments: args = {},
    target = {},
    docRev = '',
    policyRev = '',
    origin = '',
    tabKey = '',
    scopeKey = '',
    scopeType = '',
    scopeValue = '',
    reason = '',
    ttlMs = defaultTtlMs,
  } = {}) {
    if (cls === APPROVAL_CLASSES.RED) {
      return { ok: false, error: 'red_requires_takeover', message: 'RED actions require mandatory takeover, not approval' };
    }
    if (cls !== APPROVAL_CLASSES.AMBER_ROUTINE && cls !== APPROVAL_CLASSES.AMBER_CONSEQUENTIAL) {
      return { ok: false, error: 'invalid_approval_class', message: `Class ${String(cls)} does not create approvals` };
    }
    const digest = computeApprovalDigest({
      brokerEpoch,
      taskId,
      taskGen,
      action,
      arguments: args,
      target,
      docRev,
      policyRev,
    });
    const ts = now();
    const effectiveTtl = Math.max(1, Math.min(Number(ttlMs) || defaultTtlMs, APPROVAL_TTL_MS));
    const approvalId = `apr_${crypto.randomBytes(12).toString('hex')}`;
    const record = {
      approvalId,
      taskId: String(taskId || ''),
      taskGen: Number(taskGen) || 0,
      brokerEpoch: String(brokerEpoch || ''),
      cls,
      action: String(action || ''),
      digest,
      docRev: String(docRev || ''),
      policyRev: String(policyRev || ''),
      origin: String(origin || ''),
      tabKey: String(tabKey || ''),
      scopeKey: String(scopeKey || ''),
      scopeType: String(scopeType || ''),
      scopeValue: String(scopeValue || ''),
      reason: String(reason || ''),
      status: 'pending',
      allowForTask: false,
      consumed: false,
      createdAt: ts,
      expiresAt: ts + effectiveTtl,
      decidedAt: null,
      consumedAt: null,
      invalidationReason: null,
    };
    approvals.set(approvalId, record);
    return { ok: true, approval: snapshot(record) };
  }

  function decideApproval({ approvalId, decision, allowForTask = false } = {}) {
    const rec = approvals.get(approvalId);
    if (!rec) return { ok: false, error: 'approval_not_found' };
    if (rec.status === 'invalidated') {
      return { ok: false, error: 'approval_invalidated', reason: rec.invalidationReason };
    }
    if (rec.consumed || rec.status === 'consumed') {
      return { ok: false, error: 'approval_already_consumed' };
    }
    if (rec.status !== 'pending') {
      return { ok: false, error: 'approval_already_decided', status: rec.status };
    }
    const ts = now();
    if (ts >= rec.expiresAt) {
      rec.status = 'expired';
      return { ok: false, error: 'approval_expired' };
    }
    const normDecision = String(decision || '').toLowerCase();
    if (normDecision === 'allow' || normDecision === 'approve' || normDecision === 'approved') {
      const requestedTaskGrant = Boolean(allowForTask);
      const grantedForTask = requestedTaskGrant && rec.cls === APPROVAL_CLASSES.AMBER_ROUTINE;
      const allowForTaskIgnored = requestedTaskGrant && !grantedForTask;
      rec.status = 'approved';
      rec.allowForTask = grantedForTask;
      rec.decidedAt = ts;
      return {
        ok: true,
        decision: 'approved',
        allowForTask: grantedForTask,
        allowForTaskIgnored,
        approval: snapshot(rec),
      };
    }
    if (normDecision === 'deny' || normDecision === 'reject' || normDecision === 'denied') {
      rec.status = 'denied';
      rec.allowForTask = false;
      rec.decidedAt = ts;
      return {
        ok: true,
        decision: 'denied',
        allowForTask: false,
        allowForTaskIgnored: false,
        approval: snapshot(rec),
      };
    }
    return { ok: false, error: 'invalid_decision', message: 'Decision must be allow or deny' };
  }

  function consumeApproval({ approvalId, taskId, expectedDigest, taskGen } = {}) {
    const rec = approvals.get(approvalId);
    if (!rec) return { ok: false, error: 'approval_not_found' };
    if (rec.status === 'invalidated') {
      return { ok: false, error: 'approval_invalidated', reason: rec.invalidationReason };
    }
    if (rec.consumed || rec.status === 'consumed') {
      return { ok: false, error: 'approval_already_consumed' };
    }
    const ts = now();
    if (ts >= rec.expiresAt) {
      rec.status = 'expired';
      return { ok: false, error: 'approval_expired' };
    }
    if (rec.status !== 'approved') {
      return { ok: false, error: 'approval_not_approved', status: rec.status };
    }
    if (rec.taskId !== String(taskId || '')) {
      return {
        ok: false,
        error: 'approval_task_mismatch',
        code: 'approval_task_mismatch',
        message: 'Approval is bound to a different task',
      };
    }
    if (taskGen !== undefined && Number(taskGen) !== rec.taskGen) {
      rec.status = 'invalidated';
      rec.invalidationReason = 'task_gen_mismatch';
      return { ok: false, error: 'approval_stale', reason: 'task_gen_mismatch' };
    }
    if (!timingSafeHexEqual(expectedDigest, rec.digest)) {
      return { ok: false, error: 'approval_digest_mismatch', message: 'Approval digest does not match current action/target' };
    }
    rec.consumed = true;
    rec.status = 'consumed';
    rec.consumedAt = ts;
    return { ok: true, approval: snapshot(rec) };
  }

  function invalidateTaskApprovals(taskId, reason = 'task_changed') {
    const invalidatedIds = [];
    for (const rec of approvals.values()) {
      if (rec.taskId === taskId && (rec.status === 'pending' || rec.status === 'approved')) {
        rec.status = 'invalidated';
        rec.invalidationReason = String(reason || 'task_changed');
        invalidatedIds.push(rec.approvalId);
      }
    }
    return invalidatedIds;
  }

  function invalidateAllApprovals(reason = 'stop_all') {
    const invalidatedIds = [];
    for (const rec of approvals.values()) {
      if (rec.status === 'pending' || rec.status === 'approved') {
        rec.status = 'invalidated';
        rec.invalidationReason = String(reason || 'stop_all');
        invalidatedIds.push(rec.approvalId);
      }
    }
    return invalidatedIds;
  }

  function invalidateByTarget(taskId, { origin, docRev, tabKey, reason = 'target_changed' } = {}) {
    const invalidatedIds = [];
    for (const rec of approvals.values()) {
      if (rec.taskId !== taskId) continue;
      if (rec.status !== 'pending' && rec.status !== 'approved') continue;
      const originChanged = origin !== undefined && rec.origin && rec.origin !== origin;
      const docRevChanged = docRev !== undefined && rec.docRev && rec.docRev !== docRev;
      const tabChanged = tabKey !== undefined && rec.tabKey && rec.tabKey !== tabKey;
      if (originChanged || docRevChanged || tabChanged) {
        rec.status = 'invalidated';
        rec.invalidationReason = reason;
        invalidatedIds.push(rec.approvalId);
      }
    }
    return invalidatedIds;
  }

  function getApproval(approvalId) {
    const rec = approvals.get(approvalId);
    if (!rec) return null;
    if ((rec.status === 'pending' || rec.status === 'approved') && now() >= rec.expiresAt) {
      rec.status = 'expired';
    }
    return snapshot(rec);
  }

  function listApprovals(taskId = null) {
    const out = [];
    const ts = now();
    for (const rec of approvals.values()) {
      if (taskId && rec.taskId !== taskId) continue;
      if ((rec.status === 'pending' || rec.status === 'approved') && ts >= rec.expiresAt) {
        rec.status = 'expired';
      }
      out.push(snapshot(rec));
    }
    return out;
  }

  function hasPendingApprovals(taskId) {
    const ts = now();
    for (const rec of approvals.values()) {
      if (rec.taskId !== taskId) continue;
      if (rec.status === 'pending') {
        if (ts >= rec.expiresAt) {
          rec.status = 'expired';
        } else {
          return true;
        }
      }
    }
    return false;
  }

  return {
    createApproval,
    decideApproval,
    consumeApproval,
    invalidateTaskApprovals,
    invalidateAllApprovals,
    invalidateByTarget,
    getApproval,
    listApprovals,
    hasPendingApprovals,
  };
}
