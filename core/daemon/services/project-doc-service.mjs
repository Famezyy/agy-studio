/**
 * Strictly sandboxed project document read/save and explicit pure-MD memory index mounting.
 * AGENTS.md remains single-owned by project.context.{read,save}; this service handles only
 * .agents/rules/<slug>.md and .agents/memory/<slug>.md under mainRoot.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from '../../shared/state-paths.mjs';
import { writeAtomicUtf8, writeJsonAtomic } from '../../shared/fs-atomic.mjs';
import { CASE_INSENSITIVE_FS, findGitRootsNoSpawn, isInsideDir } from '../../shared/git-paths.mjs';

const MAX_DOC_SNAPSHOTS = 40;
const MAX_DOC_BYTES = 64 * 1024;
const ALLOWED_REL_RE = /^\.agents\/(rules|memory)\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\.md$/;
const MEMORY_INDEX_RULE_REL = '.agents/rules/local-memory-index.md';
const MEMORY_INDEX_RULE_CONTENT = [
  '---',
  'trigger: always_on',
  'description: 本项目踩坑记忆目录索引（按需阅读对应主题卡）',
  '---',
  '',
  '# 项目记忆索引',
  '',
  '遇到对应主题任务时，按需阅读 `.agents/memory/` 下的对应主题文件：',
  '',
  '@[Project Memory](../memory/MEMORY.md)',
  '',
  '记忆仅作线索，采纳前先核查提及的文件或符号在当前仓库是否仍存在；若已过时顺手清理或更新。',
  '严禁将已从 MEMORY.md 读到的既有条目重复写回 anchor 或 memory_note。',
  '',
].join('\n');

const normalizeLf = (raw) => String(raw ?? '').replace(/\r\n?/g, '\n');
const sha1Hex = (text) => crypto.createHash('sha1').update(text, 'utf8').digest('hex');

function resolveMainAndCommon(rawRepoRoot) {
  const trimmed = String(rawRepoRoot || '').trim();
  if (!trimmed) return { mainRoot: '', commonDir: '' };
  const roots = findGitRootsNoSpawn(trimmed);
  const mainRoot = roots?.mainRoot || path.resolve(trimmed);
  const commonDir = roots?.commonDir || '';
  try {
    if (!fs.statSync(mainRoot).isDirectory()) return { mainRoot: '', commonDir: '' };
  } catch {
    return { mainRoot: '', commonDir: '' };
  }
  return { mainRoot, commonDir };
}

function validateAllowedRelPath(rawRel) {
  const norm = String(rawRel || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm || norm.includes('..') || norm.startsWith('/') || norm.includes('\0')) {
    return { ok: false, error: 'invalid_doc_path' };
  }
  if (/^(?:AGENTS|GEMINI)\.md$/i.test(norm)) {
    return { ok: false, error: 'use_project_context_rpc' };
  }
  const match = ALLOWED_REL_RE.exec(norm);
  if (!match) return { ok: false, error: 'disallowed_doc_path' };
  return { ok: true, relPath: norm, bucket: match[1], slug: match[2] };
}

function resolveSafeTarget(mainRoot, relPath) {
  let realMain;
  try {
    realMain = fs.realpathSync(mainRoot);
  } catch {
    return { ok: false, error: 'missing_repo_root' };
  }
  const parts = relPath.split('/');
  const absPath = path.join(realMain, ...parts);
  const dotAgents = path.join(realMain, '.agents');
  const bucketDir = path.join(dotAgents, parts[1]);
  for (const candidate of [dotAgents, bucketDir, absPath]) {
    const lst = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (lst?.isSymbolicLink()) return { ok: false, error: 'symlink_target_forbidden' };
    if (candidate !== absPath && lst && !lst.isDirectory()) return { ok: false, error: 'invalid_doc_parent' };
    if (candidate === absPath && lst && !lst.isFile()) return { ok: false, error: 'invalid_doc_target' };
  }
  // Check deepest existing ancestor realpath containment.
  let probe = path.dirname(absPath);
  while (probe && !fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const realProbe = fs.realpathSync(probe);
    if (!isInsideDir(realProbe, realMain)) return { ok: false, error: 'path_outside_repo' };
  } catch {
    return { ok: false, error: 'path_outside_repo' };
  }
  return { ok: true, mainRoot: realMain, absPath };
}

export function findMountedMemoryIndexRule(mainRoot) {
  if (!mainRoot) return '';
  const rootFiles = ['AGENTS.md', 'GEMINI.md'];
  for (const name of rootFiles) {
    const abs = path.join(mainRoot, name);
    try {
      const lst = fs.lstatSync(abs, { throwIfNoEntry: false });
      if (lst && !lst.isSymbolicLink() && lst.isFile() && /memory\.md/i.test(fs.readFileSync(abs, 'utf8'))) {
        return name;
      }
    } catch {}
  }
  const rulesDir = path.join(mainRoot, '.agents', 'rules');
  try {
    const lst = fs.lstatSync(rulesDir, { throwIfNoEntry: false });
    if (lst && !lst.isSymbolicLink() && lst.isDirectory()) {
      for (const ent of fs.readdirSync(rulesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!ent.isFile() || !/\.md$/i.test(ent.name)) continue;
        const abs = path.join(rulesDir, ent.name);
        try {
          if (/memory\.md/i.test(fs.readFileSync(abs, 'utf8'))) return `.agents/rules/${ent.name}`;
        } catch {}
      }
    }
  } catch {}
  return '';
}

export function readProjectDoc(payload = {}) {
  const { mainRoot } = resolveMainAndCommon(payload.repoRoot || payload.dirPath);
  if (!mainRoot) return { ok: false, error: 'missing_repo_root' };
  const valid = validateAllowedRelPath(payload.relPath);
  if (!valid.ok) return valid;
  const safe = resolveSafeTarget(mainRoot, valid.relPath);
  if (!safe.ok) return safe;
  const exists = fs.existsSync(safe.absPath);
  const content = exists ? normalizeLf(fs.readFileSync(safe.absPath, 'utf8')) : '';
  const bytes = Buffer.byteLength(content, 'utf8');
  return {
    ok: true,
    repoRoot: safe.mainRoot,
    relPath: valid.relPath,
    absPath: safe.absPath,
    exists,
    content,
    hash: sha1Hex(content),
    lineCount: content ? content.split('\n').length : 0,
    bytes,
  };
}

function pruneDocSnapshots(dir) {
  // Why-Pin also writes here. Only consider regular document snapshots.
  try {
    if (!fs.lstatSync(dir).isDirectory()) return;
    const snapshots = fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.startsWith('doc-') && entry.name.endsWith('.json'));
    if (snapshots.length <= MAX_DOC_SNAPSHOTS) return;
    const dated = snapshots.map(({ name }) => {
      const file = path.join(dir, name);
      const timestamp = name.match(/-(\d+)\.json$/)?.[1];
      return { file, time: timestamp ? Number(timestamp) : fs.statSync(file).mtimeMs };
    });
    dated.sort((a, b) => b.time - a.time || b.file.localeCompare(a.file));
    for (const { file } of dated.slice(MAX_DOC_SNAPSHOTS)) {
      try { fs.unlinkSync(file); } catch { /* Retry on the next save. */ }
    }
  } catch { /* Cleanup must not block a document save. */ }
}

export function saveProjectDoc(payload = {}, opts = {}) {
  const { mainRoot } = resolveMainAndCommon(payload.repoRoot || payload.dirPath);
  if (!mainRoot) return { ok: false, error: 'missing_repo_root' };
  const valid = validateAllowedRelPath(payload.relPath);
  if (!valid.ok) return valid;
  if (typeof payload.content !== 'string') return { ok: false, error: 'invalid_doc_content' };
  const normalized = normalizeLf(payload.content);
  const bytes = Buffer.byteLength(normalized, 'utf8');
  if (bytes > MAX_DOC_BYTES) return { ok: false, error: 'doc_too_large', maxBytes: MAX_DOC_BYTES, bytes };

  const safe = resolveSafeTarget(mainRoot, valid.relPath);
  if (!safe.ok) return safe;
  const existed = fs.existsSync(safe.absPath);
  const prevContent = existed ? normalizeLf(fs.readFileSync(safe.absPath, 'utf8')) : '';
  const currentHash = sha1Hex(prevContent);
  const baseHash = typeof payload.baseHash === 'string' ? payload.baseHash.trim() : '';
  if (!baseHash || baseHash !== currentHash) {
    return { ok: false, error: 'conflict_stale_hash', currentHash };
  }

  const nowMs = typeof opts.now === 'number' ? opts.now : Date.now();
  const stateDir = opts.stateDir || STATE_DIR;
  const snapshotsDir = path.join(stateDir, 'rule-snapshots');
  const snapName = `doc-${valid.bucket}-${valid.slug.replace(/[^A-Za-z0-9._-]/g, '_')}-${nowMs}.json`;
  writeJsonAtomic(path.join(snapshotsDir, snapName), {
    kind: 'project_doc',
    relPath: valid.relPath,
    absPath: safe.absPath,
    repoRoot: safe.mainRoot,
    existed,
    prevContent,
    prevHash: currentHash,
    createdAt: nowMs,
  });

  pruneDocSnapshots(snapshotsDir);
  writeAtomicUtf8(safe.absPath, normalized);
  return {
    ok: true,
    repoRoot: safe.mainRoot,
    relPath: valid.relPath,
    absPath: safe.absPath,
    exists: true,
    hash: sha1Hex(normalized),
    lineCount: normalized ? normalized.split('\n').length : 0,
    bytes,
  };
}

function appendExcludeLine(commonDir, relEntry) {
  if (!commonDir) return false;
  const infoDir = path.join(commonDir, 'info');
  const excludeFile = path.join(infoDir, 'exclude');
  fs.mkdirSync(infoDir, { recursive: true });
  const existing = fs.existsSync(excludeFile) ? normalizeLf(fs.readFileSync(excludeFile, 'utf8')) : '';
  const normEntry = CASE_INSENSITIVE_FS ? relEntry.toLowerCase() : relEntry;
  const lines = existing.split('\n');
  const present = lines.some((l) => {
    const t = l.trim();
    return (CASE_INSENSITIVE_FS ? t.toLowerCase() : t) === normEntry;
  });
  if (!present) {
    const next = existing && !existing.endsWith('\n') ? `${existing}\n${relEntry}\n` : `${existing}${relEntry}\n`;
    writeAtomicUtf8(excludeFile, next);
  }
  return true;
}

export function mountProjectMemoryIndex(payload = {}) {
  const { mainRoot, commonDir } = resolveMainAndCommon(payload.repoRoot || payload.dirPath);
  if (!mainRoot) return { ok: false, error: 'missing_repo_root' };

  const existingMount = findMountedMemoryIndexRule(mainRoot);
  if (existingMount) {
    return { ok: true, alreadyMounted: true, memoryIndexMounted: true, relPath: existingMount, repoRoot: mainRoot };
  }

  const memSafe = resolveSafeTarget(mainRoot, '.agents/memory/MEMORY.md');
  if (!memSafe.ok) return memSafe;
  if (!fs.existsSync(memSafe.absPath)) {
    writeAtomicUtf8(memSafe.absPath, '# 项目记忆索引\n');
  }

  const ruleSafe = resolveSafeTarget(mainRoot, MEMORY_INDEX_RULE_REL);
  if (!ruleSafe.ok) return ruleSafe;
  writeAtomicUtf8(ruleSafe.absPath, MEMORY_INDEX_RULE_CONTENT);
  const excludedInGit = appendExcludeLine(commonDir, MEMORY_INDEX_RULE_REL);

  return {
    ok: true,
    mounted: true,
    memoryIndexMounted: true,
    relPath: MEMORY_INDEX_RULE_REL,
    absPath: ruleSafe.absPath,
    repoRoot: ruleSafe.mainRoot,
    excludedInGit,
  };
}

export async function handleProjectDocRpc(action, payload = {}, opts = {}) {
  if (action === 'project.doc.read') return readProjectDoc(payload);
  if (action === 'project.doc.save') return saveProjectDoc(payload, opts);
  if (action === 'project.doc.mountMemoryIndex') return mountProjectMemoryIndex(payload);
  return { ok: false, error: 'unknown_project_doc_action' };
}
