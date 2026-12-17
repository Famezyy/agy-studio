import fs from 'node:fs';
import path from 'node:path';
import {
  ANCHOR_KIND_PRIORITY, CASE_INSENSITIVE_FS, findGitRootsNoSpawn, getSafeCid, isCompletedCheckpointStep,
  loadConvAnchorState, readJsonSafe, redactSensitiveText, selectPrioritizedAnchors, sha1Short,
  writeAtomicJson, writeAtomicText,
} from './anchor-paths.mjs';

const priority = ANCHOR_KIND_PRIORITY;
const HANDOFF_NONCE_TTL_MS = 24 * 60 * 60 * 1000;
const HANDOFF_SCAN_BYTES = 64 * 1024;
const HANDOFF_SCAN_MAX_LINES = 16;
const HANDOFF_HEADER_RE = /#\s*Milestone Continuation\s*\(conversation:\/\/([A-Za-z0-9_-]{8,64}),\s*G=\d+\)/;
const HANDOFF_NONCE_RE = /<untrusted_reference\s+id="([0-9a-f]{8,32})">/i;
const sessionFile = (paths, cid) => path.join(paths.pluginDataDir, 'sessions', cid + '.md');
export const singleLine = text => redactSensitiveText(text).replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
export const messageStep = systemMessage => ({ systemMessage: { systemMessage } });

function parseAnchors(markdown) {
  return Array.from(markdown.matchAll(/^- \[(veto|quant|dead_end)\] (.+)$/gm), ([, kind, line]) => ({
    kind, inherited: /<!--\s*id:inh:[^\s>]+/.test(line),
    text: line.replace(/\s*<!--\s*id:.*?-->\s*$/, '').trim(),
  }));
}

function readTranscriptHeadLines(cid, payload, paths) {
  const dir = path.join(paths.brainDir, cid, '.system_generated', 'logs');
  const file = [payload.transcriptPath, path.join(dir, 'transcript_full.jsonl'), path.join(dir, 'transcript.jsonl')]
    .find(candidate => typeof candidate === 'string' && fs.existsSync(candidate));
  if (!file) return null;
  let fd;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0) return null;
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(Math.min(stat.size, HANDOFF_SCAN_BYTES));
    const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const nonEmpty = buffer.toString('utf8', 0, size).split('\n').filter((line) => line.trim());
    return { lines: nonEmpty.slice(0, HANDOFF_SCAN_MAX_LINES), truncated: stat.size > size };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function parseInitialUserInput(lines, truncated) {
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object' && row.type === 'USER_INPUT' &&
          (!row.source || row.source === 'USER' || row.source === 'USER_EXPLICIT')) {
        return { found: true, content: typeof row.content === 'string' ? row.content : '' };
      }
    } catch {
      if (/"type"\s*:\s*"USER_INPUT"/.test(line) &&
          (!/"source"\s*:/.test(line) || /"source"\s*:\s*"USER(?:_EXPLICIT)?"/.test(line))) {
        const unescaped = line.replace(/\\"/g, '"').replace(/\\n/g, '\n');
        if (truncated || (HANDOFF_HEADER_RE.test(unescaped) && HANDOFF_NONCE_RE.test(unescaped))) {
          return { found: true, content: unescaped };
        }
        return { found: false, exhausted: false };
      }
    }
  }
  return { found: false, exhausted: lines.length >= HANDOFF_SCAN_MAX_LINES || truncated };
}

function isTrustedHandoffNonce(paths, parentCid, nonce, now) {
  if (!paths?.stateDir || !parentCid || !nonce) return false;
  const raw = readJsonSafe(path.join(paths.stateDir, 'handoff-nonces.json'), null);
  const entries = Array.isArray(raw?.entries) ? raw.entries : [];
  return entries.some((entry) =>
    entry && entry.parentCid === parentCid && entry.nonce === nonce &&
    Number(entry.createdAt || 0) > 0 && now - Number(entry.createdAt) <= HANDOFF_NONCE_TTL_MS
  );
}

/**
 * Single-writer hook-side child anchor inheritance (Opus P1-2 + #24 P0):
 * Scans up to 16 leading lines / 64 KiB for the first USER_INPUT (skipping SessionStart
 * SYSTEM_MESSAGE steps), verifies a trusted daemon-recorded (parentCid, nonce) pair,
 * and idempotently merges parent explicit anchors into sessions/<cid>.md.
 */
export function seedInheritedAnchorsIfNeeded(cid, payload, paths, state, now = Date.now()) {
  if (!getSafeCid(cid) || state.inheritanceChecked === true) return false;
  const head = readTranscriptHeadLines(cid, payload, paths);
  if (!head || !head.lines.length) return false;

  const parsed = parseInitialUserInput(head.lines, head.truncated);
  if (!parsed.found) {
    if (parsed.exhausted) {
      state.inheritanceChecked = true;
      return true;
    }
    return false;
  }

  state.inheritanceChecked = true;
  const content = parsed.content;
  if (!content) return true;
  const parentMatch = HANDOFF_HEADER_RE.exec(content);
  const nonceMatch = HANDOFF_NONCE_RE.exec(content);
  if (!parentMatch || !nonceMatch) return true;

  const parentCid = getSafeCid(parentMatch[1]);
  const nonce = nonceMatch[1].toLowerCase();
  if (!parentCid || parentCid === cid || !isTrustedHandoffNonce(paths, parentCid, nonce, now)) return true;

  const parentFile = [
    path.join(paths.pluginDataDir, 'sessions', `${parentCid}.md`),
    paths.anchorsDataDir ? path.join(paths.anchorsDataDir, 'sessions', `${parentCid}.md`) : '',
  ].find((fp) => fp && fs.existsSync(fp));
  if (!parentFile) return true;

  let parentMd = '';
  try { parentMd = fs.readFileSync(parentFile, 'utf8'); } catch { return true; }
  const parentAnchors = parseAnchors(parentMd);
  if (!parentAnchors.length) return true;

  const childFile = sessionFile(paths, cid);
  const parentHeader = parentMd.split(/\r?\n/, 1)[0];
  const fallbackHeader = /^<!-- repo: [\w-]+ -->$/.test(parentHeader) ? parentHeader : '<!-- repo: none -->';
  const before = fs.existsSync(childFile) ? fs.readFileSync(childFile, 'utf8') : `${fallbackHeader}\n`;
  const existing = parseAnchors(before);
  const additions = [];
  for (const item of parentAnchors) {
    const clean = singleLine(item.text);
    if (!clean || existing.some((e) => e.kind === item.kind && e.text === clean)) continue;
    existing.push({ kind: item.kind, text: clean });
    additions.push(`- [${item.kind}] ${clean} <!-- id:inh:${sha1Short(`${parentCid}:${item.kind}:${clean}`, 12)} ts:${now} -->`);
  }
  if (additions.length) {
    writeAtomicText(childFile, `${before.trimEnd()}\n${additions.join('\n')}\n`);
  }
  state.inheritedFromCid = parentCid;
  return true;
}

export function appendSessionAnchor(paths, cid, rawCwd, { kind, text, anchorId, now = Date.now() }) {
  if (!getSafeCid(cid) || !priority.includes(kind)) return;
  const roots = findGitRootsNoSpawn(rawCwd || ''), root = roots?.commonDir || roots?.mainRoot;
  const normalized = root && path.normalize(root).replace(/\\/g, '/');
  const repoHash = root ? sha1Short(CASE_INSENSITIVE_FS ? normalized.toLowerCase() : normalized, 12).slice(0, 12) : 'none';
  const file = sessionFile(paths, cid);
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : `<!-- repo: ${repoHash} -->\n`;
  const clean = singleLine(text);
  if (!parseAnchors(before).some(item => item.kind === kind && item.text === clean)) {
    writeAtomicText(file, `${before.trimEnd()}\n- [${kind}] ${clean} <!-- id:${anchorId} ts:${now} -->\n`);
  }

  const metric = path.join(paths.pluginDataDir, '_adoption.json'), old = readJsonSafe(metric, {});
  const sessionIds = Array.isArray(old?.sessionIds) ? old.sessionIds : [];
  const fresh = !sessionIds.includes(cid);
  if (fresh) sessionIds.push(cid);
  writeAtomicJson(metric, {
    calls: (Number(old?.calls) || 0) + 1, sessions: sessionIds.length, sessionIds, lastCallAt: now,
    lastSessionAt: fresh ? now : old.lastSessionAt, toolName: 'anchor',
  });
  const { stateFile, state } = loadConvAnchorState(paths.pluginDataDir, cid, paths.anchorsDataDir);
  writeAtomicJson(stateFile, state);
}

// Only retain counters from the transcript. Session text comes exclusively from explicit anchors.
export function transcriptStats(cid, payload, paths) {
  const dir = path.join(paths.brainDir, cid, '.system_generated', 'logs');
  const file = [payload.transcriptPath, path.join(dir, 'transcript_full.jsonl'), path.join(dir, 'transcript.jsonl')]
    .find(candidate => typeof candidate === 'string' && fs.existsSync(candidate));
  const stats = { found: false, turns: 0, checkpoints: 0, latest: -1, latestHasIndex: false, latestOffset: -1, latestSig: '' };
  if (!file) return stats;
  let fd;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || !stat.size) return stats;
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(Math.min(stat.size, 512 * 1024));
    const size = fs.readSync(fd, buffer, 0, buffer.length, stat.size - buffer.length);
    const tailStart = stat.size - size;
    let lineByteOffset = tailStart;
    for (const line of buffer.toString('utf8', 0, size).split('\n')) {
      const currentOffset = lineByteOffset;
      lineByteOffset += Buffer.byteLength(line, 'utf8') + 1;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object') continue;
      stats.found = true;
      if (row.type === 'USER_INPUT' && ['USER', 'USER_EXPLICIT'].includes(row.source) &&
          !/^\s*The following is a <SYSTEM_MESSAGE>/i.test(row.content)) stats.turns++;
      if (!isCompletedCheckpointStep(row)) continue;
      stats.checkpoints++;
      if (Number.isInteger(row.step_index)) {
        stats.latest = Math.max(stats.latest, row.step_index);
        stats.latestHasIndex = true;
      } else {
        stats.latestHasIndex = false;
        if (stats.latest < 0) stats.latest = stats.checkpoints;
      }
      stats.latestOffset = currentOffset;
      stats.latestSig = sha1Short(`${row.created_at || row.timestamp || ''}|${String(row.content || '').slice(0, 256)}`);
    }
  } catch { stats.found = false; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return stats;
}

function similar(a, b) {
  const normalize = s => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const left = normalize(a), right = normalize(b);
  if (!left || !right) return false;
  if (left.includes(right) || right.includes(left)) return true;
  const words = new Set(right.split(' '));
  return [...new Set(left.split(' '))].filter(word =>
    word.length >= 3 && !/^(the|and|for|with|never|not|must|this|that|from)$/.test(word) && words.has(word)
  ).length >= 3;
}

function recurrence(file, markdown, anchors, state) {
  const header = markdown.split(/\r?\n/, 1)[0];
  if (!/^<!-- repo: (?!none )[\w-]+ -->$/.test(header)) return;
  const candidates = anchors.filter(a => a.kind === 'veto' && !a.inherited && sha1Short(a.text) !== state.lastRecurrenceNudgeHash
    && !state.recurrenceHashes?.includes(sha1Short(a.text)));
  if (!candidates.length) return;
  const inheritedFile = state.inheritedFromCid ? `${state.inheritedFromCid}.md` : '';
  for (const entry of fs.readdirSync(path.dirname(file), { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name === path.basename(file) || entry.name === inheritedFile) continue;
    let other;
    try { other = fs.readFileSync(path.join(path.dirname(file), entry.name), 'utf8'); } catch { continue; }
    if (other.split(/\r?\n/, 1)[0] !== header) continue;
    const previous = parseAnchors(other).filter(a => a.kind === 'veto' && !a.inherited);
    const match = candidates.find(a => previous.some(b => similar(a.text, b.text)));
    if (!match) continue;
    state.lastRecurrenceNudgeHash = sha1Short(match.text);
    (state.recurrenceHashes ??= []).push(state.lastRecurrenceNudgeHash);
    return messageStep(`Recurring veto across sessions. Consider rule_propose for “${match.text}”`);
  }
}

export function evaluatePostCompactionReanchor(cid, payload, paths, state, opts = {}) {
  const result = { dirty: false, checkpointAdvanced: false };
  if (!getSafeCid(cid)) return result;
  const stats = transcriptStats(cid, payload, paths);
  const prevStep = Number(state.lastReanchoredCheckpointStep ?? -1);
  const prevOffset = Number(state.lastReanchoredCheckpointOffset ?? -1);
  const prevSig = String(state.lastReanchoredCheckpointSig || '');
  const advancedByStep = stats.latestHasIndex && stats.latest >= 0 && prevStep < stats.latest;
  const advancedByFallback = !stats.latestHasIndex && stats.checkpoints > 0 &&
    (stats.latestOffset > prevOffset || (stats.latestSig && stats.latestSig !== prevSig));
  const hasNewCheckpoint = advancedByStep || advancedByFallback;

  const file = sessionFile(paths, cid);
  const fileExists = fs.existsSync(file);
  let markdown = '';
  if (fileExists) {
    try { markdown = fs.readFileSync(file, 'utf8'); } catch { return result; }
  }
  if (hasNewCheckpoint) {
    if (stats.latestHasIndex) {
      state.lastReanchoredCheckpointStep = stats.latest;
    }
    state.lastReanchoredCheckpointOffset = stats.latestOffset;
    state.lastReanchoredCheckpointSig = stats.latestSig;
    result.dirty = true;
    result.checkpointAdvanced = true;
  }
  if (!fileExists) return result;
  const anchors = parseAnchors(markdown);
  if (result.checkpointAdvanced && anchors.length) {
    const header = '[AGY Studio · Session Re-Anchor]\nActive session constraints preserved across compaction:';
    const selected = selectPrioritizedAnchors(anchors, { maxItems: 12, maxChars: 2200, prefixLen: header.length });
    if (selected.length) {
      result.step = messageStep(header + selected.map((item) => `\n- [${item.kind}] ${item.text}`).join(''));
    }
  }
  const nudge = recurrence(file, markdown, anchors, state);
  if (nudge) {
    result.dirty = true;
    if (result.step) result.nudge = nudge;
    else result.step = nudge;
  }
  return result;
}
