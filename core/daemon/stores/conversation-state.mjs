import fs from 'node:fs';
import path from 'node:path';
import { getSafeCid } from '../../shared/cid.mjs';
import { readJsonOrFallback, writeJsonAtomic } from '../env.mjs';

function prune(dir, maxAge, limit, now) {
  try {
    if (!dir || !fs.existsSync(dir)) return;
    const alive = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > maxAge) {
          fs.rmSync(full, { force: true });
        } else {
          alive.push({ full, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
    if (alive.length > limit) {
      alive.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of alive.slice(0, alive.length - limit)) {
        try {
          fs.rmSync(item.full, { force: true });
        } catch {}
      }
    }
  } catch {}
}

// One file per conversation. Only the writer's directory is eligible for pruning.
export function conversationStore(directory, maxAge, limit, clock = () => Date.now()) {
  function fileFor(cid, opts = {}) {
    const safe = getSafeCid(cid);
    return safe ? path.join(directory(opts), `${path.basename(safe)}.json`) : '';
  }

  function read(cid, opts) {
    const file = fileFor(cid, opts);
    if (!file) return null;
    const raw = readJsonOrFallback(file, null);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  }

  function write(cid, value, opts = {}) {
    const file = fileFor(cid, opts);
    if (!file || !value || typeof value !== 'object') return false;
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(file, value);
    prune(dir, maxAge, limit, clock(opts));
    return true;
  }

  return { fileFor, read, write };
}
