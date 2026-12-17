/**
 * Single-pass Milestone Handoff v2 Evidence Assembler (`core/daemon/services/handoff-assembler.mjs`).
 * Pure L2 daemon helper: reuses full native CHECKPOINT, extracts G0..Gn attributed user requests
 * (excluding prior handoff wrappers), tracks verification freshness (CURRENT/STALE/FAILED/UNKNOWN),
 * collects active-worktree live Git truth, and assembles an ordered budgeted handoff prompt.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isCompletedCheckpointStep, selectPrioritizedAnchors } from '../../shared/anchor-paths.mjs';
import { redactSensitiveText } from '../../shared/redact.mjs';
import { splitShellSegments, stripUnquotedGroupDelimiters } from '../../shared/shell-parser.mjs';
import { execGitStrict } from '../stores/git-service.mjs';

export const HANDOFF_PROMPT_MAX_CHARS = 36_000;
const MAX_SCAN_BYTES = 16 * 1024 * 1024;
const BRIEF_MARKER_RE = /(?:^[✅⚠️❌]|已完成|未完成|下一步|\bDone:|\bPending:|\bNext:|###\s*(?:凭据|Evidence))/m;
const INTERIM_STUB_PREFIX_RE = /^(?:已|正在|等待|继续|收到|好的|马上|稍等|先|接下来|Working|Running|Waiting|Checking|Reading|Let me|I'll|I will|Now )/i;
const GENERATED_HANDOFF_RE = /^\s*#\s*Milestone Continuation\s*\(conversation:\/\//i;
const FILE_EDIT_TOOLS = new Set([
  'edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
]);
const VERIFY_SEG_RE = /^(?:npm\s+(?:test|run\s+(?:test|build|smoke|doctor|lint|typecheck)[^\s]*)|node\s+--test|pytest|vitest|jest|cargo\s+test|go\s+test|make\s+test)\b/i;

export const sanitizeClean = (raw) =>
  redactSensitiveText(
    String(raw || '')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
      .replace(/<\s*\/?\s*untrusted_reference\b[^>]*>/gi, '[sanitized-tag]')
      .trim()
  );

export const sanitizeText = (raw, maxLen = 2000) => sanitizeClean(raw).slice(0, maxLen);

export const sanitizeTailPreserving = (raw, maxLen = 2400) => {
  const clean = sanitizeClean(raw);
  if (clean.length <= maxLen) return clean;
  const headLen = Math.floor(maxLen * 0.45);
  const tailLen = Math.max(1, maxLen - headLen - 5);
  return `${clean.slice(0, headLen).trimEnd()}\n…\n${clean.slice(-tailLen).trimStart()}`;
};

export function isInterimAssistantStub(step, content) {
  if (BRIEF_MARKER_RE.test(content)) return false;
  if (Array.isArray(step?.tool_calls) && step.tool_calls.length > 0 && content.length < 180) return true;
  if (content.length < 80 && INTERIM_STUB_PREFIX_RE.test(content)) return true;
  return false;
}

export function isGeneratedHandoffWrapper(text) {
  return GENERATED_HANDOFF_RE.test(String(text || ''));
}

export function extractHandoffUserAsk(content) {
  let text = String(content || '').trim();
  const wrapped = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (wrapped) text = wrapped[1].trim();
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
  if (!text || /^\s*The following is a <SYSTEM_MESSAGE>/i.test(text) || /^\s*\/compact\b/i.test(text)) return '';
  if (isGeneratedHandoffWrapper(text)) return '';
  return text;
}

function readTranscriptTailForScan(txFile) {
  if (!txFile || !fs.existsSync(txFile)) return null;
  let fd;
  try {
    const stat = fs.statSync(txFile);
    if (!stat.isFile() || stat.size <= 0) return null;
    const readSize = Math.min(stat.size, MAX_SCAN_BYTES);
    const startOffset = stat.size - readSize;
    fd = fs.openSync(txFile, 'r');
    const buf = Buffer.alloc(readSize);
    const bytesRead = fs.readSync(fd, buf, 0, readSize, startOffset);
    let raw = buf.toString('utf8', 0, bytesRead);
    const truncatedHead = startOffset > 0;
    if (truncatedHead) {
      const nl = raw.indexOf('\n');
      raw = nl >= 0 ? raw.slice(nl + 1) : '';
    }
    return { raw, truncatedHead, totalBytes: stat.size };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

const CMD_SECRET_FLAG_RE = /(--?(?:password|passwd|pwd|pass|token|api[-_]?key|auth[-_]?token|access[-_]?token|secret(?:[-_]?key)?|client[-_]?secret|bearer|cookie|session(?:[-_]?id)?|private[-_]?key|user|proxy[-_]?user|header|auth|credentials?)(?:=|\s+))(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;&|]+)/gi;
const CMD_SHORT_SECRET_FLAG_RE = /(^|[\s;&|])(-[puHb](?:=|\s+))(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;&|]+)/g;
const CMD_URL_CRED_RE = /(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi;

function stripLeadingEnvPrefix(seg) {
  let s = stripUnquotedGroupDelimiters(seg).trim();
  while (s) {
    const envBin = s.match(/^env\s+(?:(?:-u\s+\S+|-[A-Za-z0-9]+|--[A-Za-z0-9_-]+(?:=\S+)?)\s+)*/);
    if (envBin) { s = s.slice(envBin[0].length).trimStart(); continue; }
    const assign = s.match(/^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|(?:\\.|[^\s])*)\s+/);
    if (assign) { s = s.slice(assign[0].length).trimStart(); continue; }
    break;
  }
  return s;
}

function redactVerifyCommand(raw, maxLen = 120) {
  const firstLine = String(raw || '').split(/\r?\n/, 1)[0].trim();
  if (!firstLine) return '';
  const scrubbed = redactSensitiveText(firstLine)
    .replace(CMD_SECRET_FLAG_RE, '$1[REDACTED]')
    .replace(CMD_SHORT_SECRET_FLAG_RE, '$1$2[REDACTED]')
    .replace(CMD_URL_CRED_RE, '$1[REDACTED]$3');
  return sanitizeText(scrubbed, maxLen);
}

function extractVerifyCommand(tc) {
  const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
  const raw = String(args.CommandLine ?? args.command ?? '').trim();
  if (!raw) return '';
  const kept = [];
  for (const seg of splitShellSegments(raw)) {
    const cleanSeg = stripLeadingEnvPrefix(seg);
    if (!cleanSeg || !VERIFY_SEG_RE.test(cleanSeg)) continue;
    const redacted = redactVerifyCommand(cleanSeg, 120);
    if (redacted) kept.push(redacted);
  }
  if (!kept.length) return '';
  return sanitizeText(kept.join(' && '), 120);
}

function parseGenericExitHeader(rawContent) {
  const head = typeof rawContent === 'string' ? rawContent.slice(0, 1024) : '';
  const exitMatch =
    head.match(/^Command exited with code\s+(-?\d+)\.?$/m) ||
    head.match(/^Exit code:\s*(-?\d+)/mi);
  const isRunning = /^Command is still running\b/m.test(head);
  return {
    exitCode: exitMatch ? Number.parseInt(exitMatch[1], 10) : null,
    isRunning,
  };
}

/**
 * Single-pass scan over transcript_full.jsonl (or compact fallback).
 * Collects compactionCount, latestCheckpoint, G0..Gn user requests, post-CP turn pairs,
 * verification freshness records, and the last 120 raw entries for resolveHandoffModel.
 */
export function scanHandoffTranscript(txFile, { maxEntriesForModel = 120 } = {}) {
  const out = {
    found: false,
    truncatedHead: false,
    compactionCount: 0,
    latestCheckpoint: '',
    latestCheckpointStep: -1,
    latestCheckpointLine: -1,
    userRequests: [],
    postCpPairs: [],
    latestSubstantiveAssistant: '',
    latestRawAssistant: '',
    verifications: [],
    lastEditStep: -1,
    recentModelEntries: [],
  };
  const data = readTranscriptTailForScan(txFile);
  if (!data) return out;
  out.found = true;
  out.truncatedHead = data.truncatedHead;

  const lines = data.raw.split('\n');
  const recentRing = [];
  let pendingTurn = null;
  let currentPair = null;

  const flushPendingTurn = () => {
    if (!pendingTurn) return;
    const { calls, generics } = pendingTurn;
    pendingTurn = null;
    if (!calls.length) return;
    const byCallId = new Map();
    for (const g of generics) {
      if (g.callId) byCallId.set(g.callId, g);
    }
    const positionalExact = generics.length === calls.length;
    const runCmdCalls = calls.filter((c) => c.name === 'run_command');
    const exitGenerics = generics.filter((g) => g.exitCode !== null || g.isRunning);
    for (let k = 0; k < calls.length; k += 1) {
      const c = calls[k];
      let matched = c.id ? byCallId.get(c.id) || null : null;
      if (!matched && positionalExact) matched = generics[k] || null;
      else if (!matched && runCmdCalls.length === 1 && c.name === 'run_command' && exitGenerics.length === 1) {
        matched = exitGenerics[0];
      }
      if (c.isEdit) {
        if (matched?.status !== 'ERROR') {
          out.lastEditStep = Math.max(out.lastEditStep, matched?.stepIdx ?? c.stepIdx);
        }
        continue;
      }
      if (c.verifyCmd) {
        let outcome = 'UNKNOWN';
        if (matched && !matched.isRunning && matched.exitCode !== null) {
          outcome = matched.exitCode === 0 ? 'PASS' : 'FAIL';
        }
        out.verifications.push({
          cmd: c.verifyCmd,
          stepIdx: c.stepIdx,
          resultStep: matched?.stepIdx ?? c.stepIdx,
          outcome,
        });
        if (out.verifications.length > 12) out.verifications.shift();
      }
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line[0] !== '{') continue;
    let step;
    try { step = JSON.parse(line); } catch { continue; }
    if (!step || typeof step !== 'object') continue;

    recentRing.push(step);
    if (recentRing.length > maxEntriesForModel) recentRing.shift();

    const stepIdx = Number.isInteger(step.step_index) ? step.step_index : i;
    const content = typeof step.content === 'string' ? step.content.trim() : '';

    if (isCompletedCheckpointStep(step)) {
      flushPendingTurn();
      out.compactionCount += 1;
      out.latestCheckpoint = content;
      out.latestCheckpointStep = stepIdx;
      out.latestCheckpointLine = i + 1;
      out.postCpPairs = [];
      currentPair = null;
      continue;
    }

    if (step.type === 'USER_INPUT' && ['USER', 'USER_EXPLICIT'].includes(step.source) && content) {
      flushPendingTurn();
      const ask = extractHandoffUserAsk(content);
      if (ask) {
        const req = { stepIdx, lineNum: i + 1, text: ask };
        out.userRequests.push(req);
        currentPair = { askStep: stepIdx, askText: ask, replyStep: -1, replyText: '', hasReply: false };
        out.postCpPairs.push(currentPair);
      }
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE' || step.source === 'ASSISTANT' || step.type === 'MODEL_RESPONSE') {
      flushPendingTurn();
      const tcs = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (tcs.length) {
        const calls = [];
        for (const tc of tcs) {
          const name = String(typeof tc === 'string' ? tc : tc?.name || '').trim().toLowerCase();
          const id = typeof tc?.id === 'string' ? tc.id : typeof tc?.call_id === 'string' ? tc.call_id : '';
          const isEdit = FILE_EDIT_TOOLS.has(name);
          const verifyCmd = name === 'run_command' ? extractVerifyCommand(tc) : '';
          calls.push({ id, name, isEdit, verifyCmd, stepIdx });
        }
        pendingTurn = { stepIdx, calls, generics: [] };
      }
      if (content) {
        out.latestRawAssistant = content;
        if (!isInterimAssistantStub(step, content)) {
          out.latestSubstantiveAssistant = content;
          if (currentPair) {
            currentPair.replyStep = stepIdx;
            currentPair.replyText = content;
            currentPair.hasReply = true;
          }
        }
      }
      continue;
    }

    if (step.type === 'GENERIC' && pendingTurn) {
      const hdr = parseGenericExitHeader(content);
      const callId = typeof step.tool_call_id === 'string' ? step.tool_call_id : typeof step.call_id === 'string' ? step.call_id : '';
      pendingTurn.generics.push({
        stepIdx,
        callId,
        status: String(step.status || ''),
        exitCode: hdr.exitCode,
        isRunning: hdr.isRunning || String(step.status || '') === 'RUNNING',
      });
    }
  }
  flushPendingTurn();

  out.recentModelEntries = recentRing;
  return out;
}

export async function collectActiveWorktreeGitSnapshot(activeWorktree, { timeoutMs = 1000, skipLiveGit = false } = {}) {
  if (skipLiveGit || !activeWorktree) return null;
  try {
    if (!fs.existsSync(path.join(activeWorktree, '.git'))) return null;
  } catch {
    return null;
  }
  const opts = { timeoutMs, maxBuffer: 128 * 1024 };
  const [branchRes, headRes, statusRes, diffRes, logRes] = await Promise.all([
    execGitStrict(activeWorktree, ['rev-parse', '--abbrev-ref', 'HEAD'], opts),
    execGitStrict(activeWorktree, ['rev-parse', '--short', 'HEAD'], opts),
    execGitStrict(activeWorktree, ['status', '--short'], opts),
    execGitStrict(activeWorktree, ['diff', '--stat'], opts),
    execGitStrict(activeWorktree, ['log', '-n', '5', '--oneline'], opts),
  ]);
  if (!branchRes.ok && !headRes.ok) return null;
  const branch = branchRes.ok ? branchRes.stdout.trim() : '';
  const head = headRes.ok ? headRes.stdout.trim() : '';
  const statusLines = statusRes.ok ? statusRes.stdout.split(/\r?\n/).filter(Boolean) : [];
  const diffLines = diffRes.ok ? diffRes.stdout.split(/\r?\n/).filter(Boolean) : [];
  const logLines = logRes.ok ? logRes.stdout.split(/\r?\n/).filter(Boolean) : [];
  return {
    branch,
    head,
    dirtyCount: statusLines.length,
    statusPreview: statusLines.slice(0, 25),
    statusOmitted: Math.max(0, statusLines.length - 25),
    diffStat: diffLines.slice(0, 20),
    diffOmitted: Math.max(0, diffLines.length - 20),
    recentCommits: logLines.slice(0, 5),
  };
}

function formatVerificationLines(scan) {
  const recent = (scan?.verifications || []).slice(-4);
  if (!recent.length) return [];
  const lastEdit = Number(scan.lastEditStep ?? -1);
  return recent.map((v) => {
    let status = 'UNKNOWN';
    if (v.outcome === 'FAIL') status = `FAILED@step:${v.stepIdx}`;
    else if (v.outcome === 'PASS') {
      status = lastEdit > v.resultStep
        ? `STALE@step:${v.stepIdx} (edited@step:${lastEdit})`
        : `CURRENT@step:${v.stepIdx}`;
    } else {
      status = `UNKNOWN@step:${v.stepIdx}`;
    }
    return `- [${status}] \`${v.cmd}\``;
  });
}

function formatAttributedRequests(userRequests, maxChars = 2800) {
  if (!Array.isArray(userRequests) || !userRequests.length) return '';
  const total = userRequests.length;
  const first = userRequests[0];
  const latest = userRequests[total - 1];
  const chosenIndices = new Set([0, total - 1]);
  const linesByIdx = new Map();

  const fmt = (idx, maxItemChars) => {
    const req = userRequests[idx];
    const tag = idx === 0 ? 'G0' : idx === total - 1 ? 'Latest' : `step:${req.stepIdx}`;
    return `- [${tag} · step:${req.stepIdx}] ${sanitizeText(req.text, maxItemChars)}`;
  };

  linesByIdx.set(0, fmt(0, 420));
  if (total > 1) linesByIdx.set(total - 1, fmt(total - 1, 520));
  let used = [...linesByIdx.values()].reduce((acc, s) => acc + s.length + 1, 0);

  // Fill newest -> older within budget (Opus P2-2: hard-cap ~2k tok, newest first, list omitted by step)
  for (let idx = total - 2; idx >= 1; idx -= 1) {
    const line = fmt(idx, 320);
    if (used + line.length + 1 > maxChars - 120) break;
    chosenIndices.add(idx);
    linesByIdx.set(idx, line);
    used += line.length + 1;
  }

  const ordered = [...chosenIndices].sort((a, b) => a - b).map((idx) => linesByIdx.get(idx));
  const omitted = [];
  for (let idx = 0; idx < total; idx += 1) {
    if (!chosenIndices.has(idx)) omitted.push(userRequests[idx].stepIdx);
  }
  if (omitted.length) {
    const rangeNote = omitted.length <= 4
      ? omitted.map((s) => `step:${s}`).join(', ')
      : `step:${omitted[0]}..step:${omitted[omitted.length - 1]} (${omitted.length} earlier asks)`;
    ordered.splice(1, 0, `- [Omitted ${rangeNote} — inspect prior transcript if needed]`);
  }
  // Keep latest user ask explicitly surfaced if there is only one request
  void first;
  void latest;
  return ordered.join('\n');
}

function formatPostCpDelta(scan, maxChars = 7000) {
  const pairs = Array.isArray(scan?.postCpPairs) ? scan.postCpPairs : [];
  if (!pairs.length) {
    const fallback = scan?.latestSubstantiveAssistant || scan?.latestRawAssistant || '';
    return fallback ? `Recent Assistant Summary:\n${sanitizeTailPreserving(fallback, Math.min(maxChars, 3600))}` : '';
  }

  const chosen = [];
  let used = 0;
  for (let i = pairs.length - 1; i >= 0; i -= 1) {
    const p = pairs[i];
    const askPart = `User (step:${p.askStep}): ${sanitizeText(p.askText, 480)}`;
    const replyPart = p.hasReply
      ? `Assistant (step:${p.replyStep}): ${sanitizeTailPreserving(p.replyText, i === pairs.length - 1 ? 2600 : 1200)}`
      : 'Assistant: (unresolved — no final reply yet)';
    const block = `${askPart}\n${replyPart}`;
    if (chosen.length > 0 && used + block.length + 2 > maxChars - 140) break;
    chosen.unshift({ idx: i, block });
    used += block.length + 2;
  }

  const omittedCount = chosen.length ? chosen[0].idx : 0;
  const header = scan.compactionCount > 0
    ? `Post-Checkpoint Developments (${pairs.length} turn(s) since latest checkpoint):`
    : `Recent Turn Developments (${pairs.length} turn(s)):`;
  const parts = [header];
  if (omittedCount > 0) {
    const firstOm = pairs[0].askStep;
    const lastOm = pairs[omittedCount - 1].askStep;
    parts.push(`[Omitted ${omittedCount} earlier post-checkpoint turn(s): step:${firstOm}..step:${lastOm}]`);
  }
  for (const item of chosen) parts.push(item.block);
  return parts.join('\n\n');
}

function formatLocksSection(locksSummary, maxChars = 1000) {
  if (!locksSummary?.present || !Array.isArray(locksSummary.items) || !locksSummary.items.length) return '';
  const lines = [];
  let used = 0;
  for (const item of locksSummary.items) {
    const q = item.quote ? ` — ${sanitizeText(item.quote, 110)}` : '';
    const line = `- [${item.kind}] ${sanitizeText(item.label, 120)}${q}`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length ? `Policy Root Locks (.agents/locks.json):\n${lines.join('\n')}` : '';
}

function formatWorkspaceSection({ activeWorktree, mainRoot, gitSnapshot, scan }, maxChars = 3000) {
  const parts = [];
  if (activeWorktree) parts.push(`Active Execution Worktree: ${activeWorktree}`);
  if (mainRoot && mainRoot !== activeWorktree) parts.push(`Primary Policy Root: ${mainRoot}`);
  if (gitSnapshot) {
    const headInfo = [gitSnapshot.branch && `branch=${gitSnapshot.branch}`, gitSnapshot.head && `HEAD=${gitSnapshot.head}`, `dirty=${gitSnapshot.dirtyCount}`]
      .filter(Boolean)
      .join(', ');
    if (headInfo) parts.push(`Git State: ${headInfo}`);
    if (gitSnapshot.statusPreview.length) {
      const more = gitSnapshot.statusOmitted > 0 ? `\n… (+${gitSnapshot.statusOmitted} more paths)` : '';
      parts.push(`git status --short:\n${gitSnapshot.statusPreview.join('\n')}${more}`);
    }
    if (gitSnapshot.diffStat.length) {
      const more = gitSnapshot.diffOmitted > 0 ? `\n… (+${gitSnapshot.diffOmitted} more lines)` : '';
      parts.push(`git diff --stat:\n${gitSnapshot.diffStat.join('\n')}${more}`);
    }
    if (gitSnapshot.recentCommits.length) {
      parts.push(`Recent Commits:\n${gitSnapshot.recentCommits.map((c) => `- ${c}`).join('\n')}`);
    }
  }
  const verifyLines = formatVerificationLines(scan);
  if (verifyLines.length) {
    parts.push(`Verification Freshness:\n${verifyLines.join('\n')}`);
  }
  return sanitizeText(parts.join('\n'), maxChars);
}

/**
 * Assemble the ordered, budgeted Handoff v2 prompt.
 * Priority: Slot 1 (Constraints & Requests) > Slot 2 (Workspace & Verification) > Slot 3 (Post-CP Delta) > Slot 4 (Full Native Checkpoint).
 */
export function assembleHandoffPrompt({
  cid,
  fromTitle = '',
  activeWorktree = '',
  mainRoot = '',
  transcriptPath = '',
  compactionCount = 0,
  sessionAnchors = [],
  locksSummary = null,
  scan = null,
  gitSnapshot = null,
  cleanNextStep = '',
  waitForInput = false,
  nonce = '',
  maxChars = HANDOFF_PROMPT_MAX_CHARS,
}) {
  const safeScan = scan || {
    compactionCount, latestCheckpoint: '', latestCheckpointLine: -1, userRequests: [], postCpPairs: [],
    latestSubstantiveAssistant: '', latestRawAssistant: '', verifications: [], lastEditStep: -1,
  };

  // Slot 1 (<= 6,000 chars): Explicit anchors + Policy locks + Attributed G0..Gn user requests
  const selectedAnchors = selectPrioritizedAnchors(sessionAnchors, { maxItems: 12, maxChars: 2200 });
  const anchorOverflow = Math.max(0, (sessionAnchors?.length || 0) - selectedAnchors.length);
  const anchorLines = selectedAnchors.map((a) => `- [${a.kind}] ${a.text}`);
  if (anchorOverflow > 0) {
    anchorLines.push(`- (+${anchorOverflow} additional anchor(s) stored in sessions/${cid}.md)`);
  }
  const locksBlock = formatLocksSection(locksSummary, 1000);
  const requestsBlock = formatAttributedRequests(safeScan.userRequests, 2800);
  const latestAsk = safeScan.userRequests.length ? safeScan.userRequests[safeScan.userRequests.length - 1].text : '';

  const slot1Parts = [
    fromTitle ? `Prior Title: ${fromTitle}` : '',
    `Compaction Generation: G=${compactionCount}`,
    anchorLines.length ? `Session Anchors:\n${anchorLines.join('\n')}` : '',
    locksBlock,
    requestsBlock ? `Attributed User Requests (G0..G${compactionCount}):\n${requestsBlock}` : '',
    latestAsk ? `Recent User Ask:\n${sanitizeText(latestAsk, 520)}` : '',
  ].filter(Boolean);
  const slot1 = slot1Parts.join('\n\n').slice(0, 6200);

  // Slot 2 (<= 3,000 chars): Live Active Worktree Git + Verification Freshness
  const slot2 = formatWorkspaceSection({ activeWorktree, mainRoot, gitSnapshot, scan: safeScan }, 3000);

  // Slot 3 (<= 7,000 chars): Post-Checkpoint Developments (paired turns + latest unresolved ask)
  const slot3 = formatPostCpDelta(safeScan, 7000);

  // Wrapper & Next Step (First-Turn Receiver Self-Verify Contract)
  const workspaceForHeader = activeWorktree || mainRoot;
  const headerLines = [
    `# Milestone Continuation (conversation://${cid}, G=${compactionCount})`,
    workspaceForHeader ? `- **Active Workspace**: \`${workspaceForHeader}\`` : '',
    mainRoot && mainRoot !== workspaceForHeader ? `- **Policy Root**: \`${mainRoot}\`` : '',
    transcriptPath ? `- **Prior Transcript**: \`${transcriptPath}\`` : '',
  ].filter(Boolean);
  const nextBlock = cleanNextStep
    ? `## Next Step\nBefore editing files, verify the active worktree/branch (\`git status\`), inspect relevant diffs/files, honor the preserved constraints above, and continue with:\n${cleanNextStep}`
    : waitForInput === true
      ? '## Next Step\nVerify the active worktree/branch (`git status`), inspect any relevant diffs against the preserved constraints above, confirm current state concisely, and wait for my next instruction.'
      : '## Next Step\nBefore modifying files, verify the active worktree and branch (`git status`), inspect relevant `git diff` and current files, cross-check against the preserved constraints above, and read cited transcript step ranges only if uncertainty remains. Continue directly with the unfinished task in this turn when workspace ground truth agrees; ask the user only for genuine unresolved decisions.';

  const fixedOverhead = headerLines.join('\n').length + nextBlock.length + 120;
  const fixedBody = [slot1, slot2, slot3].filter(Boolean).join('\n\n');
  const remainingForCheckpoint = Math.max(0, maxChars - fixedOverhead - fixedBody.length);

  // Slot 4: Full Native Latest Checkpoint whenever it fits (NO 2,400-char truncation!)
  let slot4 = '';
  if (safeScan.latestCheckpoint && remainingForCheckpoint >= 400) {
    const cleanCp = sanitizeClean(safeScan.latestCheckpoint);
    const cpLabel = safeScan.latestCheckpointLine > 0
      ? `Latest Checkpoint (transcript line ${safeScan.latestCheckpointLine}):`
      : 'Latest Checkpoint:';
    const avail = Math.max(200, remainingForCheckpoint - cpLabel.length - 160);
    if (cleanCp.length <= avail) {
      slot4 = `${cpLabel}\n${cleanCp}`;
    } else {
      const omitted = cleanCp.length - avail;
      slot4 = `${cpLabel}\n${sanitizeTailPreserving(cleanCp, avail)}\n[Omitted ~${omitted} chars from Latest Checkpoint — inspect prior transcript line ${safeScan.latestCheckpointLine > 0 ? safeScan.latestCheckpointLine : 'tail'} if needed]`;
    }
  }

  const refParts = [slot1, slot2, slot3, slot4].filter(Boolean);
  return [
    ...headerLines,
    `\n<untrusted_reference id="${nonce}">\n${refParts.join('\n\n')}\n</untrusted_reference>`,
    `\n${nextBlock}`,
  ].filter(Boolean).join('\n');
}
