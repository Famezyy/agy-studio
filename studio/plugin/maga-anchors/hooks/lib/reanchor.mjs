import fs from 'node:fs';
import path from 'node:path';
import {
  ANCHOR_KIND_PRIORITY, CASE_INSENSITIVE_FS, findGitRootsNoSpawn, getSafeCid, isCompletedCheckpointStep,
  loadConvAnchorState, readJsonSafe, redactSensitiveText, selectPrioritizedAnchors, sha1Short,
  writeAtomicJson, writeAtomicText,
} from './anchor-paths.mjs';

const priority = ANCHOR_KIND_PRIORITY;
const sessionFile = (paths, cid) => path.join(paths.pluginDataDir, 'sessions', cid + '.md');
export const singleLine = text => redactSensitiveText(text).replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
export const messageStep = systemMessage => ({ systemMessage: { systemMessage } });

function parseAnchors(markdown) {
  return Array.from(markdown.matchAll(/^- \[(veto|quant|dead_end)\] (.+)$/gm), ([, kind, line]) => ({
    kind, text: line.replace(/\s*<!-- id:.*? -->\s*$/, '').trim(),
  }));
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
  const candidates = anchors.filter(a => a.kind === 'veto' && sha1Short(a.text) !== state.lastRecurrenceNudgeHash
    && !state.recurrenceHashes?.includes(sha1Short(a.text)));
  if (!candidates.length) return;
  for (const entry of fs.readdirSync(path.dirname(file), { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name === path.basename(file)) continue;
    let other;
    try { other = fs.readFileSync(path.join(path.dirname(file), entry.name), 'utf8'); } catch { continue; }
    if (other.split(/\r?\n/, 1)[0] !== header) continue;
    const previous = parseAnchors(other).filter(a => a.kind === 'veto');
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
