import fs from 'node:fs';

export function printJson(value) { console.log(JSON.stringify(value, null, 2)); }

// Plan flags prefer a separate argument. Remote flags take the first spelling encountered.
export function flagValue(args, flag, preferSeparate = false) {
  if (preferSeparate) {
    const index = args.indexOf(flag);
    if (index >= 0 && index + 1 < args.length) return args[index + 1];
  }
  for (const [index, token] of args.entries()) {
    if (token === flag && index + 1 < args.length) return args[index + 1];
    if (typeof token === 'string' && token.startsWith(flag + '=')) return token.slice(flag.length + 1);
  }
  return null;
}

// Consume the following argument only when a recognized flag requires a value.
export function* probeFlags(argv) {
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const raw = String(args[i] ?? '');
    const eqIdx = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const takeValue = () => (eqIdx > 0 ? raw.slice(eqIdx + 1) : i + 1 < args.length ? String(args[++i] ?? '') : '');
    yield { flag, takeValue };
  }
}

export async function runProbeCli(label, parse, run) {
  try {
    const report = await run(parse(process.argv.slice(2)));
    printJson(report);
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    console.error(`[AGY Studio probe:${label}]`, err?.message || err);
    process.exit(1);
  }
}

export function isPlainObject(v) { return Boolean(v && typeof v === 'object' && !Array.isArray(v)); }

export function clampInt(raw, fallback, min, max) {
  const n = parseInt(String(raw ?? ''), 10);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

export function parseJsonObj(raw) {
  let obj = raw;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return null; }
  }
  return isPlainObject(obj) ? obj : null;
}

const TRANSCRIPT_TAIL_BYTES = 512 * 1024;
export function readBoundedTailLines(filePath) {
  let fd = null;
  try {
    const st = filePath ? fs.statSync(filePath, { throwIfNoEntry: false }) : null;
    if (!st || !st.isFile() || st.size <= 0) return null;
    fd = fs.openSync(filePath, 'r');
    const start = Math.max(0, st.size - TRANSCRIPT_TAIL_BYTES);
    const len = st.size - start;
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    let text = buf.subarray(0, n).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return text.split(/\r?\n/).filter(Boolean);
  } catch {
    return null;
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
  }
}
