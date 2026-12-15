/**
 * Cross-platform `.tar.gz` helper for AGY Studio packaging & tests.
 *
 * On POSIX (macOS/Linux), delegates to native `tar` for full filesystem fidelity.
 * On Windows (`win32`), uses a zero-dependency pure-Node POSIX ustar + PAX
 * implementation backed by `node:zlib` because Windows' built-in `tar.exe`
 * (bsdtar) parses argv through the ANSI codepage and corrupts non-ASCII paths
 * (e.g. Chinese user profiles on English Windows locales -> `??`).
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

const BLOCK_SIZE = 512;
const ZERO_BLOCK = Buffer.alloc(BLOCK_SIZE);

function formatOctal(num, width) {
  const safe = Math.max(0, Math.floor(Number(num) || 0)), str = safe.toString(8);
  const padded = str.length >= width ? str.slice(-width) : str.padStart(width, '0');
  return `${padded}\0`;
}

function parseOctal(buf, start, end) {
  // Handle GNU base-256 high-bit size encoding just in case
  if ((buf[start] & 0x80) !== 0) {
    let val = 0;
    for (let i = start + 1; i < end; i += 1) {
      val = val * 256 + buf[i];
    }
    return val;
  }
  const raw = buf.subarray(start, end).toString('ascii').replace(/\0.*$/, '').trim();
  if (!raw) return 0;
  const parsed = parseInt(raw, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

function readAsciiZ(buf, start, end) {
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop += 1;
  return buf.subarray(start, stop).toString('utf8');
}

function toAsciiFallback(str, maxBytes) {
  const ascii = String(str || '').replace(/[^\x20-\x7E]/g, '_');
  return ascii.length > maxBytes ? ascii.slice(ascii.length - maxBytes) : ascii;
}

function formatPaxRecord(key, value) {
  const rest = ` ${key}=${value}\n`, restBytes = Buffer.byteLength(rest, 'utf8');
  let len = restBytes + 1;
  while (String(len).length + restBytes !== len) {
    len = String(len).length + restBytes;
  }
  return Buffer.from(`${len}${rest}`, 'utf8');
}

function buildUstarHeader({ name, mode = 0o644, size = 0, mtimeSec = 0, typeflag = '0', linkname = '' }) {
  const hdr = Buffer.alloc(BLOCK_SIZE, 0);
  hdr.write(toAsciiFallback(name, 100), 0, 100, 'ascii');
  hdr.write(formatOctal(mode & 0o7777, 7), 100, 8, 'ascii');
  hdr.write('0000000\0', 108, 8, 'ascii');
  hdr.write('0000000\0', 116, 8, 'ascii');
  hdr.write(formatOctal(size, 11), 124, 12, 'ascii');
  hdr.write(formatOctal(mtimeSec, 11), 136, 12, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr[156] = String(typeflag).charCodeAt(0);
  if (linkname) hdr.write(toAsciiFallback(linkname, 100), 157, 100, 'ascii');
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');
  hdr.write('0000000\0', 329, 8, 'ascii');
  hdr.write('0000000\0', 337, 8, 'ascii');

  let sum = 0;
  for (let i = 0; i < BLOCK_SIZE; i += 1) sum += hdr[i];
  const chk = `${sum.toString(8).padStart(6, '0')}\0 `;
  hdr.write(chk, 148, 8, 'ascii');
  return hdr;
}

function padToBlock(buf) {
  const rem = buf.length % BLOCK_SIZE;
  if (rem === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(BLOCK_SIZE - rem, 0)]);
}

function parsePaxRecords(buf) {
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos);
    if (sp < 0) break;
    const len = parseInt(buf.subarray(pos, sp).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > buf.length) break;
    const rec = buf.subarray(sp + 1, pos + len).toString('utf8');
    const clean = rec.endsWith('\n') ? rec.slice(0, -1) : rec, eq = clean.indexOf('=');
    if (eq > 0) out[clean.slice(0, eq)] = clean.slice(eq + 1);
    pos += len;
  }
  return out;
}

function isZeroBlock(buf, offset) {
  for (let i = 0; i < BLOCK_SIZE; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

function parseTarBuffer(tarBuf) {
  const entries = [];
  let offset = 0, pendingPax = null, pendingGnuName = null;
  let pendingGnuLink = null;

  while (offset + BLOCK_SIZE <= tarBuf.length) {
    if (isZeroBlock(tarBuf, offset)) {
      if (offset + BLOCK_SIZE * 2 <= tarBuf.length && isZeroBlock(tarBuf, offset + BLOCK_SIZE)) break;
      offset += BLOCK_SIZE;
      continue;
    }

    const hdr = tarBuf.subarray(offset, offset + BLOCK_SIZE), rawName = readAsciiZ(hdr, 0, 100);
    const mode = parseOctal(hdr, 100, 108), headerSize = parseOctal(hdr, 124, 136);
    const typeChar = hdr[156] === 0 ? '0' : String.fromCharCode(hdr[156]);
    const rawLink = readAsciiZ(hdr, 157, 257), prefix = readAsciiZ(hdr, 345, 500);

    const effectiveSize =
      pendingPax && pendingPax.size !== undefined && typeChar !== 'x' && typeChar !== 'g'
        ? Number(pendingPax.size)
        : headerSize;
    const dataStart = offset + BLOCK_SIZE;
    const dataEnd = Math.min(tarBuf.length, dataStart + effectiveSize);
    const payload = tarBuf.subarray(dataStart, dataEnd);
    const paddedSize = Math.ceil(effectiveSize / BLOCK_SIZE) * BLOCK_SIZE;
    offset = dataStart + paddedSize;

    if (typeChar === 'x') { pendingPax = parsePaxRecords(payload); continue; }
    if (typeChar === 'g') continue;
    if (typeChar === 'L') {
      pendingGnuName = payload.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeChar === 'K') {
      pendingGnuLink = payload.toString('utf8').replace(/\0+$/, '');
      continue;
    }

    const baseName = prefix ? `${prefix}/${rawName}` : rawName;
    const entryName = (pendingPax?.path ?? pendingGnuName ?? baseName).replace(/^\.\//, '');
    const linkName = pendingPax?.linkpath ?? pendingGnuLink ?? rawLink;
    pendingPax = null;
    pendingGnuName = null;
    pendingGnuLink = null;

    if (!entryName) continue;
    entries.push({ name: entryName, type: typeChar, mode, size: effectiveSize, linkname: linkName, data: payload });
  }

  return entries;
}

export function writeTarGzPure(stageParent, rootName, archivePath) {
  const rootDisk = path.join(stageParent, rootName);
  const rootTar = String(rootName).replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''), chunks = [];
  let paxSeq = 0;

  const pushEntry = ({ tarPath, typeflag, mode, mtimeSec, data = Buffer.alloc(0), linkname = '' }) => {
    const needsPaxPath = Buffer.byteLength(tarPath, 'utf8') > 100 || /[^\x20-\x7E]/.test(tarPath);
    const needsPaxLink = linkname && (Buffer.byteLength(linkname, 'utf8') > 100 || /[^\x20-\x7E]/.test(linkname));
    if (needsPaxPath || needsPaxLink) {
      const paxRecords = [];
      if (needsPaxPath) paxRecords.push(formatPaxRecord('path', tarPath));
      if (needsPaxLink) paxRecords.push(formatPaxRecord('linkpath', linkname));
      const paxPayload = Buffer.concat(paxRecords);
      paxSeq += 1;
      chunks.push(
        buildUstarHeader({
          name: `PaxHeaders/${paxSeq}`, mode: 0o644, size: paxPayload.length, mtimeSec, typeflag: 'x',
        })
      );
      chunks.push(padToBlock(paxPayload));
    }

    chunks.push(buildUstarHeader({ name: tarPath, mode, size: data.length, mtimeSec, typeflag, linkname }));
    if (data.length > 0) chunks.push(padToBlock(data));
  };

  const walk = (diskPath, tarPath) => {
    const st = lstatSync(diskPath), mtimeSec = Math.floor((st.mtimeMs || Date.now()) / 1000);

    if (st.isSymbolicLink()) {
      const target = readlinkSync(diskPath);
      pushEntry({ tarPath, typeflag: '2', mode: 0o777, mtimeSec, linkname: target });
      return;
    }

    if (st.isDirectory()) {
      const dirTar = tarPath.endsWith('/') ? tarPath : `${tarPath}/`;
      pushEntry({ tarPath: dirTar, typeflag: '5', mode: 0o755, mtimeSec });
      const names = readdirSync(diskPath).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const name of names) {
        walk(path.join(diskPath, name), `${tarPath}/${name}`);
      }
      return;
    }

    if (st.isFile()) {
      const data = readFileSync(diskPath);
      const isExec = (st.mode & 0o111) !== 0 || tarPath.endsWith('.sh');
      pushEntry({ tarPath, typeflag: '0', mode: isExec ? 0o755 : 0o644, mtimeSec, data });
    }
  };

  walk(rootDisk, rootTar);
  chunks.push(ZERO_BLOCK, ZERO_BLOCK);

  const tarBuf = Buffer.concat(chunks), gzBuf = gzipSync(tarBuf, { level: 6 });
  mkdirSync(path.dirname(archivePath), { recursive: true });
  writeFileSync(archivePath, gzBuf);
}

export function listTarGzEntriesPure(archivePath) {
  const tarBuf = gunzipSync(readFileSync(archivePath));
  return parseTarBuffer(tarBuf).map((e) => e.name);
}

export function extractTarGzPure(archivePath, destDir) {
  const destAbs = path.resolve(destDir);
  mkdirSync(destAbs, { recursive: true });
  const tarBuf = gunzipSync(readFileSync(archivePath)), entries = parseTarBuffer(tarBuf);

  for (const ent of entries) {
    const cleanRel = ent.name.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || /^[A-Za-z]:/.test(cleanRel)) throw new Error(`Unsafe tar entry path: ${ent.name}`);
    const target = path.resolve(destAbs, cleanRel), relCheck = path.relative(destAbs, target);
    if (relCheck === '..' || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) {
      throw new Error(`Tar path traversal blocked: ${ent.name}`);
    }

    if (ent.type === '5' || ent.name.endsWith('/')) {
      mkdirSync(target, { recursive: true });
      continue;
    }

    if (ent.type === '2') {
      mkdirSync(path.dirname(target), { recursive: true });
      rmSync(target, { force: true });
      symlinkSync(ent.linkname, target);
      continue;
    }

    if (ent.type === '0') {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, ent.data);
      if (process.platform !== 'win32' && (ent.mode & 0o111) !== 0) {
        try { chmodSync(target, ent.mode & 0o777); } catch {}
      }
    }
  }
}

export function createTarGzArchive(stageParent, rootName, archivePath, { platform = process.platform } = {}) {
  if (platform === 'win32') { writeTarGzPure(stageParent, rootName, archivePath); return; }
  execFileSync('tar', ['-czf', archivePath, '-C', stageParent, rootName], { stdio: ['ignore', 'pipe', 'pipe'] });
}

export function listTarGzEntries(archivePath, { platform = process.platform } = {}) {
  if (platform === 'win32') return listTarGzEntriesPure(archivePath);
  const out = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' });
  return out.split(/\r?\n/).filter(Boolean);
}

export function extractTarGzArchive(archivePath, destDir, { platform = process.platform } = {}) {
  if (platform === 'win32') { extractTarGzPure(archivePath, destDir); return; }
  execFileSync('tar', ['-xzf', archivePath, '-C', destDir], { stdio: ['ignore', 'pipe', 'pipe'] });
}
