import fs from 'node:fs';
import path from 'node:path';
import {
  CASE_INSENSITIVE_FS, findGitRootsNoSpawn, getSafeCid, loadConvAnchorState, readJsonSafe,
  redactSensitiveText, sha1Short, writeAtomicJson, writeAtomicText,
} from './anchor-paths.mjs';

const priority = ['veto', 'quant', 'dead_end'];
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
  const stats = { found: false, turns: 0, checkpoints: 0, latest: -1 };
  if (!file) return stats;
  let fd;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || !stat.size) return stats;
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(Math.min(stat.size, 512 * 1024));
    const size = fs.readSync(fd, buffer, 0, buffer.length, stat.size - buffer.length);
    for (const line of buffer.toString('utf8', 0, size).split('\n')) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object') continue;
      stats.found = true;
      if (row.type === 'USER_INPUT' && ['USER', 'USER_EXPLICIT'].includes(row.source) &&
          !/^\s*The following is a <SYSTEM_MESSAGE>/i.test(row.content)) stats.turns++;
      if (row.step_type !== 23 && row.type !== 'CHECKPOINT') continue;
      if (!['DONE', 'COMPLETED', 'COMPLETE', 'SUCCESS', 3].includes(row.status)) continue;
      stats.checkpoints++;
      stats.latest = Math.max(stats.latest, Number.isInteger(row.step_index) ? row.step_index : stats.checkpoints);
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
  const { latest } = transcriptStats(cid, payload, paths);
  if (latest >= 0 && Number(state.lastReanchoredCheckpointStep ?? -1) < latest) {
    state.lastReanchoredCheckpointStep = latest;
    result.dirty = true;
    result.checkpointAdvanced = true;
  }
  const file = sessionFile(paths, cid);
  if (!fs.existsSync(file)) return result;
  const markdown = fs.readFileSync(file, 'utf8'), anchors = parseAnchors(markdown);
  if (result.dirty && anchors.length) {
    let text = '[AGY Studio · Session Re-Anchor]\nActive session constraints preserved across compaction:';
    anchors.sort((a, b) => priority.indexOf(a.kind) - priority.indexOf(b.kind));
    for (const item of anchors.slice(0, 12)) {
      const bullet = `\n- [${item.kind}] ${item.text}`;
      if (text.length + bullet.length > 2200) break;
      text += bullet;
    }
    result.step = messageStep(text);
  }
  const nudge = recurrence(file, markdown, anchors, state);
  if (nudge) {
    result.dirty = true;
    if (result.step) result.nudge = nudge;
    else result.step = nudge;
  }
  return result;
}
