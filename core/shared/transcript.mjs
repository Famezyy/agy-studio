import fs from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { getSafeCid } from './cid.mjs';

const PRIVATE_FIELDS = new Set(['thinking', 'rawthinking', 'thought']);

export function transcriptPaths(cid, { brainDir } = {}) {
  const safeCid = getSafeCid(cid);
  if (!safeCid) return null;
  const brain = brainDir || process.env.ANTI_CLAUDE_BRAIN_DIR || path.join(
    process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR || path.join(os.homedir(), '.gemini', 'antigravity'),
    'brain',
  );
  const logs = path.join(brain, safeCid, '.system_generated', 'logs');
  return { compact: path.join(logs, 'transcript.jsonl'), full: path.join(logs, 'transcript_full.jsonl') };
}

export function stripThinking(entry) {
  if (Array.isArray(entry)) return entry.map(stripThinking);
  if (!entry || typeof entry !== 'object') return entry;
  return Object.fromEntries(Object.entries(entry)
    .filter(([key]) => !PRIVATE_FIELDS.has(key.toLowerCase()))
    .map(([key, value]) => [key, stripThinking(value)]));
}

export function parseTranscriptLine(line) {
  try {
    const entry = JSON.parse(line);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    if (typeof entry.type === 'string' && PRIVATE_FIELDS.has(entry.type.toLowerCase())) return null;
    return stripThinking(entry);
  } catch {
    return null;
  }
}

function tailReadSpec(size, maxBytes) {
  // Read one extra byte when clipped so we can recognize an exact line boundary.
  const start = Math.max(0, size - maxBytes);
  const position = Math.max(0, start - 1);
  return { position, buffer: Buffer.alloc(size - position), clipped: start > 0 };
}

function tailEntries({ buffer, clipped }, bytesRead, maxLines, { completeLinesOnly, lineFilter, indexRows } = {}) {
  const start = clipped ? buffer.subarray(0, bytesRead).indexOf(10) + 1 : 0;
  if (clipped && !start) return [];
  // A writer may still be appending the last evidence row.
  const lastLf = completeLinesOnly ? buffer.subarray(start, bytesRead).lastIndexOf(10) : -1;
  const end = completeLinesOnly ? (lastLf >= 0 ? start + lastLf + 1 : start) : bytesRead;
  const entries = [];
  let index = 0;
  for (const line of buffer.toString('utf8', start, end).split(/\r?\n/)) {
    if (!line) continue;
    const row = index++;
    if (lineFilter && !lineFilter(line)) continue;
    const entry = parseTranscriptLine(line);
    if (!entry) continue;
    if (indexRows && !Number.isInteger(entry.step_index)) entry.step_index = row;
    entries.push(entry);
  }
  if (maxLines === undefined) return entries;
  const limit = Math.floor(maxLines);
  return limit > 0 ? entries.slice(-limit) : [];
}

// Return metadata from the open descriptor so a rotated file cannot be cached
// under the identity of its replacement. Callers choose their own cache policy.
export function readTranscriptSnapshotSync(file, {
  maxBytes = 2 << 20, maxLines, fullBelowBytes = 0, ...options
} = {}) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const limit = stat.size <= fullBelowBytes ? stat.size : Math.floor(maxBytes);
    const spec = tailReadSpec(stat.size, limit);
    let bytesRead = 0;
    while (bytesRead < spec.buffer.length) {
      const n = fs.readSync(fd, spec.buffer, bytesRead, spec.buffer.length - bytesRead, spec.position + bytesRead);
      if (!n) return null;
      bytesRead += n;
    }
    return { stat, entries: tailEntries(spec, bytesRead, maxLines, options) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function readTranscriptTailSync(file, options = {}) {
  const { maxBytes = 2 << 20, maxLines } = options;
  if (!(maxBytes > 0) || (maxLines !== undefined && !(maxLines > 0))) return [];
  return readTranscriptSnapshotSync(file, options)?.entries ?? [];
}

export async function readTranscriptTail(file, { maxBytes = 2 << 20, maxLines } = {}) {
  if (!(maxBytes > 0) || (maxLines !== undefined && !(maxLines > 0))) return [];
  let handle;
  try {
    handle = await open(file, 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) return [];
    const spec = tailReadSpec(stat.size, Math.floor(maxBytes));
    const { bytesRead } = await handle.read(spec.buffer, 0, spec.buffer.length, spec.position);
    return tailEntries(spec, bytesRead, maxLines);
  } catch {
    return [];
  } finally {
    await handle?.close();
  }
}

export async function* iterateTranscript(file, { fromByte = 0, signal } = {}) {
  signal?.throwIfAborted();
  const start = Number.isSafeInteger(fromByte) && fromByte > 0 ? fromByte : 0;
  let handle;
  let stream;
  let lines;
  try {
    handle = await open(file, 'r');
    if (!(await handle.stat()).isFile()) return;
    let skipFirst = false;
    if (start > 0) {
      const previous = Buffer.alloc(1);
      const { bytesRead } = await handle.read(previous, 0, 1, start - 1);
      if (!bytesRead) return;
      skipFirst = previous[0] !== 10;
    }
    stream = handle.createReadStream({ start, encoding: 'utf8', autoClose: false, signal });
    lines = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of lines) {
      signal?.throwIfAborted();
      if (skipFirst) {
        skipFirst = false;
        continue;
      }
      const entry = parseTranscriptLine(line);
      if (entry) yield entry;
    }
    signal?.throwIfAborted();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    lines?.close();
    stream?.destroy();
    await handle?.close();
  }
}
