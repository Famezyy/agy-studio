/**
 * Continuous Mission Standalone Hook Guard (`Stop` telemetry, `PreInvocation` post-compaction
 * contract re-anchor + ack, and `PreToolUse` fail-closed write fence).
 *
 * Pure Node built-ins (`node:fs`, `node:path`) only — zero external dependencies (Law 2 & Law 3).
 */
import fs from 'node:fs';
import path from 'node:path';

const SAFE_CID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

const READ_ONLY_OR_REST_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'grep_search',
  'find_by_name',
  'list_dir',
  'schedule',
  'swarm_wait',
  'read_board',
  'update_focus',
  'update_steps',
  'search_web',
  'list_resources',
  'read_resource',
]);

const OBSERVED_STOP_STATES = new Set(['ARMED', 'RUNNING', 'RESTING']);

const WRITE_FENCE_DENY_REASON =
  'Post-compaction mission contract re-anchor has not yet been acknowledged in PreInvocation. Use read_file or schedule only until the next invocation injects the contract.';

function sanitizeCid(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return SAFE_CID_RE.test(s) ? s : '';
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeAtomicJsonFile(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
      try {
        fs.copyFileSync(tmpPath, filePath);
        fs.unlinkSync(tmpPath);
        return;
      } catch {}
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function recordMissionStopObservation(cid, payload, paths, opts = {}) {
  const safeCid = sanitizeCid(cid);
  const stateDir = paths?.stateDir;
  if (!safeCid || !stateDir) return {};

  const mission = readJsonFile(path.join(stateDir, 'missions', `${safeCid}.json`));
  if (!mission || typeof mission !== 'object' || !OBSERVED_STOP_STATES.has(mission.state)) {
    return {};
  }

  const ts = Number(opts?.now) > 0 ? Number(opts.now) : Date.now();
  try {
    writeAtomicJsonFile(path.join(stateDir, 'missions', 'stop-events', `${safeCid}.json`), {
      schema: 1,
      cid: safeCid,
      terminationReason: String(payload?.terminationReason || ''),
      continuationActive: Boolean(payload?.continuationActive),
      executionNum: Number(payload?.executionNum || 0),
      ts,
    });
  } catch {}

  return {};
}

export function evaluateMissionPreInvocationReanchor(cid, paths, state, opts = {}) {
  const safeCid = sanitizeCid(cid);
  const stateDir = paths?.stateDir;
  if (!safeCid || !stateDir) return { step: null, dirty: false };

  const missionsDir = path.join(stateDir, 'missions');
  const mission = readJsonFile(path.join(missionsDir, `${safeCid}.json`));
  const packet = readJsonFile(path.join(missionsDir, 'reanchor-packets', `${safeCid}.json`));
  const packetEpoch = Number(packet?.epoch || 0);
  if (!mission || !OBSERVED_STOP_STATES.has(mission.state) || !packet || !(packetEpoch > 0)) {
    return { step: null, dirty: false };
  }

  const ackPath = path.join(missionsDir, 'reanchor-acks', `${safeCid}.json`);
  const ack = readJsonFile(ackPath);
  if (
    Number(ack?.ackedEpoch || 0) >= packetEpoch &&
    Number(state?.lastMissionReanchorEpoch || 0) >= packetEpoch
  ) {
    return { step: null, dirty: false };
  }

  const currentSprint = Number(packet.currentSprint ?? mission.currentSprint ?? 0);
  const maxSprints = Number(packet.maxSprints ?? mission.maxSprints ?? 0);
  const goal = String(packet.goal ?? mission.goal ?? '').trim();
  const ownedList = Array.isArray(packet.ownedFiles)
    ? packet.ownedFiles
    : Array.isArray(mission.ownedFiles)
      ? mission.ownedFiles
      : [];
  const verifyCommand = String(packet.verifyCommand ?? mission.verifyCommand ?? '').trim();
  const worktreePath = String(packet.worktreePath ?? mission.worktreePath ?? '').trim();
  const branch = String(packet.branch ?? mission.branch ?? '').trim();
  const cp = packet.contextPacket && typeof packet.contextPacket === 'object'
    ? packet.contextPacket
    : mission.contextPacket && typeof mission.contextPacket === 'object'
      ? mission.contextPacket
      : null;
  const lines = [
    `[Continuous Mission · Re-Anchor Contract]`,
    `Sprint ${currentSprint}/${maxSprints}`,
    `Goal: ${goal}`,
  ];
  if (worktreePath) lines.push(`Worktree: ${worktreePath}${branch ? ` (${branch})` : ''}`);
  lines.push(`Owned files: ${ownedList.join(', ')}`);
  lines.push(`Verify command: ${verifyCommand}`);
  if (cp) {
    const cleanLine = (v, cap = 320) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, cap);
    const fmtList = (arr, cap = 6) => (Array.isArray(arr) ? arr.map((s) => cleanLine(s, 180)).filter(Boolean).slice(0, cap) : []);
    const plan = cleanLine(cp.planSummary, 600);
    const decisions = fmtList(cp.decisions, 6);
    const rejected = fmtList(cp.rejectedOptions, 4);
    const constraints = fmtList(cp.constraints, 6);
    const criteria = fmtList(cp.acceptanceCriteria, 4);
    if (plan) lines.push(`Plan: ${plan}`);
    if (decisions.length) lines.push(`Decisions: ${decisions.join(' | ')}`);
    if (rejected.length) lines.push(`Rejected: ${rejected.join(' | ')}`);
    if (constraints.length) lines.push(`Constraints: ${constraints.join(' | ')}`);
    if (criteria.length) lines.push(`Acceptance Criteria: ${criteria.join(' | ')}`);
  }
  const msg = lines.join('\n');

  const ts = Number(opts?.now) > 0 ? Number(opts.now) : Date.now();
  try {
    writeAtomicJsonFile(ackPath, {
      schema: 1,
      cid: safeCid,
      ackedEpoch: packetEpoch,
      ts,
    });
  } catch {}

  if (state && typeof state === 'object') {
    state.lastMissionReanchorEpoch = packetEpoch;
  }

  return {
    step: { systemMessage: { systemMessage: msg } },
    dirty: true,
  };
}

export function evaluateMissionPreToolUseWriteFence(cid, payload, paths) {
  const safeCid = sanitizeCid(cid);
  const stateDir = paths?.stateDir;
  if (!safeCid || !stateDir) return null;

  const missionsDir = path.join(stateDir, 'missions');
  const mission = readJsonFile(path.join(missionsDir, `${safeCid}.json`));
  if (!mission || !OBSERVED_STOP_STATES.has(mission.state)) return null;

  const reqEpoch = Number(mission.reanchorRequiredEpoch || 0);
  if (!(reqEpoch > 0)) return null;

  const ack = readJsonFile(path.join(missionsDir, 'reanchor-acks', `${safeCid}.json`));
  if (Number(ack?.ackedEpoch || 0) >= reqEpoch) return null;

  const rawTool = String(payload?.toolCall?.name || '').trim().toLowerCase();
  const toolName = rawTool.startsWith('default_api:') ? rawTool.slice('default_api:'.length) : rawTool;
  if (!toolName || !READ_ONLY_OR_REST_TOOLS.has(toolName)) {
    return {
      decision: 'deny',
      reason: WRITE_FENCE_DENY_REASON,
    };
  }
  return null;
}
