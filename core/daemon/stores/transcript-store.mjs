import fs from 'node:fs';
import { readTranscriptSnapshotSync, transcriptPaths } from '../../shared/transcript.mjs';
import { setBounded } from '../env.mjs';

export { transcriptPaths };

const tails = new Map();

function unchanged(a, b) {
  return b?.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

// Cache only bounded, privacy-filtered tails. Evidence reads bypass the cache.
// Consumers treat the returned rows as read-only.
export function readTranscriptSnapshot(file, {
  maxBytes = 512 * 1024, maxLines, fullBelowBytes = 0, completeLinesOnly = false, indexRows = false, lineFilter, fresh = false,
} = {}) {
  const cacheable = !fresh && !lineFilter && Math.max(maxBytes, fullBelowBytes) <= 1024 * 1024;
  const key = JSON.stringify([file, maxBytes, maxLines, fullBelowBytes, completeLinesOnly, indexRows]);
  const cached = cacheable && tails.get(key);
  if (cached) {
    try {
      if (unchanged(cached.stat, fs.statSync(file, { throwIfNoEntry: false }))) return cached;
    } catch {}
    tails.delete(key);
  }
  const snapshot = readTranscriptSnapshotSync(file, { maxBytes, maxLines, fullBelowBytes, completeLinesOnly, indexRows, lineFilter });
  if (cacheable && snapshot) setBounded(tails, key, snapshot, 16);
  return snapshot;
}

export function readTranscriptTailMap(file, maxBytes) {
  const map = new Map();
  for (const row of readTranscriptSnapshot(file, { maxBytes })?.entries ?? []) {
    if (Number.isInteger(row.step_index)) map.set(row.step_index, row);
  }
  return map;
}
