/**
 * AGY Studio — Unified Working Guidelines & Event-Driven Learning Service
 * (`studio/daemon/working-guidelines-service.mjs`)
 *
 * Pure acyclic L2 daemon service (I8 hermetic DI, I10 subagent exclusion, I12 zero CoT):
 * - Persists personal working guidelines & dismissed signatures atomically in
 *   `<stateDir>/working-guidelines-prefs.json` (bounded: <= 64 items, <= 256 dismissedSigs).
 * - Aggregates active `alwaysFollow` rules, real `sources`, `gitProtection`, read-only
 *   `deterministicLocks`, and cached `ruleHealth` for the active project or global scope.
 * - Produces at most ONE event-driven `pendingSuggestion` from:
 *   1) Trigger 1 (`recurring`): same normalized correction across >= 2 distinct project chats.
 *   2) Trigger 2 (`explicit_rule`): explicit bilingual durable-rule declaration outside code fences.
 * - Strictly refuses silent mutations of `.agents/locks.json` or repo-shared `AGENTS.md`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ANTIGRAVITY_BRAIN_DIR, HOME, NATIVE_PROJECTS_DIR, STATE_DIR } from '../../core/daemon/env.mjs';
import { readConversationListFromDisk } from '../../core/daemon/remote/disk-fallback.mjs';
import { CONV_WORKTREES_DIR, SAFE_CID_RE, loadConversationWorktreeMap } from '../../core/daemon/worktrees.mjs';
import {
  findFastUpwardLocks,
  isInsideDirPath,
  isZhUiConfigured,
  normalizeLocksSchema,
} from '../../core/shared/anchor-paths.mjs';
import { readJsonSafe, writeJsonAtomic } from '../../core/shared/fs-atomic.mjs';
import { getRealPathPreserveCase } from '../../core/shared/git-paths.mjs';
import { redactSensitiveText } from '../../core/shared/redact.mjs';
import { parseTranscriptLine, transcriptPaths } from '../../core/shared/transcript.mjs';
import { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } from '../shared/prefs-schema.mjs';
import { resolveCanonicalRpcAction } from '../shared/rpc-contract.mjs';
import { getGitWorkflowStatus } from './git-workflow-service.mjs';
import { extractCorrectionOutcomePairs, isLearnEchoTranscript } from './learn-harvest.mjs';
import { resolveCanonicalRepoRoot } from './maintenance-hygiene.mjs';
import { getScopedMaintenanceDigestAsync } from './maintenance-service.mjs';
import { isSubagentConversationFromDb } from './opus-gate-service.mjs';
import { redactCommandText, sanitizeInline } from './receipt-transcript.mjs';

export const WORKING_GUIDELINES_STORE_FILENAME = 'working-guidelines-prefs.json';
export const MAX_GUIDELINE_ITEMS = 64;
export const MAX_DISMISSED_SIGS = 256;
export const UNDO_WINDOW_MS = 24 * 60 * 60 * 1000;

const MAX_SCAN_CHATS = 12;
const MAX_TRANSCRIPT_SCAN_BYTES = 512 * 1024;
const MAX_REPO_RULE_ITEMS = 5;
const MAX_LOCK_PREVIEW_ITEMS = 12;
const MAX_RULE_FILE_BYTES = 256 * 1024;

const SYNTHETIC_USER_PREFIX_RE =
  /^(?:\[(?:Message|board|plan review|MAGA\b|AGY Studio\b)|The following is a <SYSTEM_MESSAGE>|<untrusted_(?:reference|historical_evidence))/i;

const EXPLICIT_DURABLE_RULE_RE =
  /(?:以后|今后|从此|从现在起)[^。\n!?！？]{0,24}(?:都|一律|永远|不要|别再|别用|必须|禁止|务必|统一|只用|改用)|(?:以后|今后|从此|从现在起)(?:都|一律|永远|不要|别再|必须|禁止|务必)|\b(?:from\s+now\s+on|going\s+forward|always\s+in\s+this\s+(?:repo|project)|in\s+this\s+(?:repo|project)\s+always|never\s+in\s+this\s+(?:repo|project)|in\s+this\s+(?:repo|project)\s+never)\b/i;

const PROHIBITIVE_RE =
  /\b(?:never|don['’]?t|do\s+not|forbid(?:den)?|must\s+not|shouldn['’]?t|stop\s+using|avoid)\b|不要|别再|别用|禁止|严禁|切勿|不得|不准/i;

const LOCKS_PATH_RE = /(?:\.agents[\\/])?locks\.json\b/i;

const REPO_PROPOSAL_RE =
  /\b(?:AGENTS\.md|GEMINI\.md|\.agents[\\/](?:locks\.json|rules|skills|review-gate\.json)|review-gate\.json|shared\s+repo\s+config|repo\s+(?:rules?|config|policy)|team\s+rules?)\b|(?:写入|写进|更新|修改|加到|补充到)\s*(?:AGENTS|GEMINI|仓库规则|团队规则|共享配置|locks\.json)|仓库共享规则|团队规则|共享配置/i;

function sha1Short(input) {
  return crypto.createHash('sha1').update(String(input || ''), 'utf8').digest('hex').slice(0, 16);
}

function resolveNow(opts = {}) {
  const n = Number(typeof opts.now === 'function' ? opts.now() : opts.now);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : Date.now();
}

function parseTsMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  const s = String(raw || '').trim();
  if (!s) return 0;
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function safeExists(fsImpl, targetPath) {
  if (!targetPath) return false;
  try {
    return Boolean(fsImpl.existsSync(targetPath));
  } catch {
    return false;
  }
}

function safeIsDir(fsImpl, targetPath) {
  if (!targetPath) return false;
  try {
    const st = fsImpl.statSync(targetPath, { throwIfNoEntry: false });
    return Boolean(st && st.isDirectory());
  } catch {
    return false;
  }
}

function safeIsFile(fsImpl, targetPath) {
  if (!targetPath) return false;
  try {
    const st = fsImpl.statSync(targetPath, { throwIfNoEntry: false });
    return Boolean(st && st.isFile());
  } catch {
    return false;
  }
}

function resolveServicePaths(opts = {}) {
  const defaultAgDir = path.join(HOME, '.gemini', 'antigravity');
  const defaultStateDir = path.resolve(path.join(defaultAgDir, 'anti-claude'));
  const hasExplicitAg = typeof opts.antigravityDir === 'string' && opts.antigravityDir.trim().length > 0;
  const stateDir = path.resolve(
    opts.stateDir ||
      (hasExplicitAg ? path.join(opts.antigravityDir, 'anti-claude') : process.env.ANTI_CLAUDE_STATE_DIR || STATE_DIR)
  );
  const isCustomStateDir = stateDir !== defaultStateDir || hasExplicitAg;
  const antigravityDir = path.resolve(
    (hasExplicitAg ? opts.antigravityDir : '') ||
      process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR ||
      (opts.brainDir
        ? path.dirname(opts.brainDir)
        : opts.conversationsDir
          ? path.dirname(opts.conversationsDir)
          : isCustomStateDir
            ? path.dirname(stateDir)
            : defaultAgDir)
  );
  const brainDir = path.resolve(
    opts.brainDir ||
      (isCustomStateDir ? path.join(antigravityDir, 'brain') : process.env.ANTI_CLAUDE_BRAIN_DIR || ANTIGRAVITY_BRAIN_DIR)
  );
  const conversationsDir = path.resolve(
    opts.conversationsDir ||
      (isCustomStateDir
        ? path.join(antigravityDir, 'conversations')
        : process.env.ANTI_CLAUDE_CONVERSATIONS_DIR || path.join(antigravityDir, 'conversations'))
  );
  const nativeProjectsDir = path.resolve(
    opts.nativeProjectsDir ||
      (isCustomStateDir
        ? path.join(stateDir, 'native-projects')
        : process.env.ANTI_CLAUDE_NATIVE_PROJECTS_DIR || NATIVE_PROJECTS_DIR)
  );
  const convWtDir = path.resolve(
    opts.convWtDir || (isCustomStateDir ? path.join(stateDir, 'conv-worktrees') : CONV_WORKTREES_DIR)
  );
  const agConfigPath = opts.agConfigPath || path.join(path.dirname(antigravityDir), 'config', 'config.json');
  const homeDir = opts.homeDir || (isCustomStateDir ? path.dirname(antigravityDir) : HOME);
  const prefsFile = opts.studioPrefsFile || path.join(stateDir, 'studio-prefs.json');
  const userConfigFile = opts.userConfigFile || path.join(stateDir, 'user', 'config.json');
  const storeFile = opts.guidelinesStoreFile || path.join(stateDir, WORKING_GUIDELINES_STORE_FILENAME);
  const policyFile = opts.policyFile || path.join(stateDir, 'git-workflow-policy.json');
  const pluginsDir = opts.pluginsDir || path.join(homeDir, '.gemini', 'config', 'plugins');
  return {
    stateDir,
    isCustomStateDir,
    antigravityDir,
    brainDir,
    conversationsDir,
    nativeProjectsDir,
    convWtDir,
    agConfigPath,
    homeDir,
    prefsFile,
    userConfigFile,
    storeFile,
    policyFile,
    pluginsDir,
  };
}

function normalizeRepoKey(rawPath, platform = process.platform) {
  const raw = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!raw) return '';
  const isWinStyle = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(raw);
  let normalized = raw.replace(/\\/g, '/');
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return isWinStyle || platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

function canonicalizeRepoRoot(rawRepoRoot, fsImpl = fs, platform = process.platform) {
  const raw = typeof rawRepoRoot === 'string' ? rawRepoRoot.trim() : '';
  if (!raw) return { exists: false, repoRoot: '', repoKey: '', rawPath: '' };
  const exists = safeIsDir(fsImpl, raw);
  if (!exists) {
    return { exists: false, repoRoot: '', repoKey: '', rawPath: raw };
  }
  const canon = resolveCanonicalRepoRoot(raw, { fsImpl });
  const canonicalRoot = canon.canonicalRoot || getRealPathPreserveCase(raw);
  const repoKey = normalizeRepoKey(canonicalRoot, platform);
  const rawPath = fsImpl === fs ? getRealPathPreserveCase(raw) : path.resolve(raw);
  return { exists: true, repoRoot: canonicalRoot, repoKey, rawPath };
}

function canonicalizeRepoForStorage(rawRepoRoot, fsImpl = fs, platform = process.platform) {
  const raw = typeof rawRepoRoot === 'string' ? rawRepoRoot.trim() : '';
  if (!raw) return { repoRoot: '', repoKey: '' };
  if (safeIsDir(fsImpl, raw)) {
    const canon = resolveCanonicalRepoRoot(raw, { fsImpl });
    const canonicalRoot = canon.canonicalRoot || getRealPathPreserveCase(raw);
    return { repoRoot: canonicalRoot, repoKey: normalizeRepoKey(canonicalRoot, platform) };
  }
  const resolved = /^[A-Za-z]:[\\/]/.test(raw) ? raw : path.resolve(raw);
  return { repoRoot: resolved, repoKey: normalizeRepoKey(resolved, platform) };
}

function loadMergedPrefs(paths, opts = {}, fsImpl = fs) {
  if (opts.prefs && typeof opts.prefs === 'object') {
    return sanitizeStudioPrefs({ ...DEFAULT_STUDIO_PREFS, ...opts.prefs }, DEFAULT_STUDIO_PREFS);
  }
  const raw = readJsonSafe(paths.prefsFile, null, fsImpl);
  return sanitizeStudioPrefs(
    raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { ...DEFAULT_STUDIO_PREFS },
    DEFAULT_STUDIO_PREFS
  );
}

function sanitizeGuidelineText(raw, maxLen = 220) {
  return redactSensitiveText(sanitizeInline(String(raw || ''), maxLen)).trim();
}

function normalizeTextForCompare(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[\s"'`.,!?。，！？：:;；、()\[\]{}<>—–\-]+/g, ' ')
    .trim();
}

function normalizeCorrectionText(raw) {
  let s = normalizeTextForCompare(raw);
  if (!s) return '';
  s = s
    .replace(/^(?:请|麻烦|注意|上次|你上次|又犯了?|以后|今后|从此|从现在起)\s*/g, '')
    .replace(/^(?:please|hey|again|from now on|going forward)\s+/g, '')
    .replace(/(?:别再用|别再|别用|不要再用|不要再|不要用|禁止使用|严禁使用|禁止|严禁)/g, '不要')
    .replace(/(?:改为|换成|改用)/g, '用')
    .replace(/\b(?:do not|don't|dont|never|stop using)\b/g, 'dont')
    .replace(/\b(?:should not|shouldn't|shouldnt)\b/g, 'shouldnt')
    .replace(/(?:了吧|了啊|了呀|了吧|了|吧|啊|呀|呢)$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s;
}

function stripTemporalRuleOpener(raw) {
  let s = normalizeTextForCompare(raw);
  if (!s) return '';
  s = s
    .replace(/^(?:以后|今后|从此|从现在起)\s*(?:在(?:这个|该|本)(?:仓库|项目)里?)?\s*/g, '')
    .replace(/^(?:from now on|going forward)\s*/g, '')
    .replace(/^(?:in this (?:repo|project))\s*/g, '')
    .replace(/^(?:please|请|麻烦)\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s;
}

function extractComparableTokens(raw) {
  const tokens = new Set();
  const s = normalizeCorrectionText(raw);
  if (!s) return tokens;
  const ascii = s.match(/[a-z0-9_./-]{2,}/g);
  if (ascii) {
    for (const tok of ascii) tokens.add(tok);
  }
  const cjkRuns = s.match(/[\u4e00-\u9fff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.add(run);
      } else {
        for (let i = 0; i < run.length - 1; i += 1) {
          tokens.add(run.slice(i, i + 2));
        }
      }
    }
  }
  return tokens;
}

function tokenOverlap(a, b) {
  if (!a.size || !b.size) return { jaccard: 0, containment: 0 };
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  const union = a.size + b.size - inter;
  const minSize = Math.min(a.size, b.size);
  return {
    jaccard: union > 0 ? inter / union : 0,
    containment: minSize > 0 ? inter / minSize : 0,
  };
}

function pruneDismissedSigs(rawMap) {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return {};
  const entries = [];
  for (const [sig, ts] of Object.entries(rawMap)) {
    const cleanSig = String(sig || '').trim().slice(0, 140);
    const numTs = parseTsMs(ts);
    if (!cleanSig || !numTs) continue;
    entries.push([cleanSig, numTs]);
  }
  if (entries.length > MAX_DISMISSED_SIGS) {
    entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    entries.length = MAX_DISMISSED_SIGS;
  }
  return Object.fromEntries(entries);
}

function normalizeStoredItem(raw, platform = process.platform) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = sanitizeGuidelineText(raw.text, 220);
  if (!text) return null;
  const scope = raw.scope === 'project' ? 'project' : 'global';
  const repoRoot = scope === 'project' && typeof raw.repoRoot === 'string' ? raw.repoRoot.trim() : '';
  const repoKey =
    scope === 'project'
      ? normalizeRepoKey(typeof raw.repoKey === 'string' && raw.repoKey.trim() ? raw.repoKey : repoRoot, platform)
      : '';
  const sig =
    typeof raw.sig === 'string' && raw.sig.trim()
      ? raw.sig.trim().slice(0, 140)
      : `pref:${sha1Short(`${scope}|${repoKey}|${normalizeTextForCompare(text)}`)}`;
  const id =
    typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim().slice(0, 120)
      : `wg-${sha1Short(`${sig}|${raw.createdAt || 0}`)}`;
  const createdAt = parseTsMs(raw.createdAt) || 0;
  return { id, sig, text, scope, repoRoot, repoKey, createdAt };
}

function readGuidelinesStore(storeFile, fsImpl = fs, platform = process.platform) {
  const raw = readJsonSafe(storeFile, null, fsImpl);
  const rawItems = Array.isArray(raw?.items) ? raw.items : [];
  const items = [];
  const seenIds = new Set();
  for (const entry of rawItems) {
    const norm = normalizeStoredItem(entry, platform);
    if (!norm || seenIds.has(norm.id)) continue;
    seenIds.add(norm.id);
    items.push(norm);
  }
  items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  const boundedItems = items.slice(0, MAX_GUIDELINE_ITEMS);
  const dismissedSigs = pruneDismissedSigs(raw?.dismissedSigs);
  return { schema: 1, items: boundedItems, dismissedSigs };
}

function writeGuidelinesStore(storeFile, doc, fsImpl = fs, platform = process.platform) {
  const normalizedItems = (Array.isArray(doc?.items) ? doc.items : [])
    .map((entry) => normalizeStoredItem(entry, platform))
    .filter(Boolean)
    .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    .slice(0, MAX_GUIDELINE_ITEMS);
  const nextDoc = {
    schema: 1,
    items: normalizedItems,
    dismissedSigs: pruneDismissedSigs(doc?.dismissedSigs),
  };
  if (!fsImpl || fsImpl === fs) {
    writeJsonAtomic(storeFile, nextDoc);
  } else {
    fsImpl.mkdirSync(path.dirname(storeFile), { recursive: true });
    fsImpl.writeFileSync(storeFile, `${JSON.stringify(nextDoc, null, 2)}\n`, 'utf8');
  }
  return nextDoc;
}

function stripMarkdownInline(raw) {
  const cleaned = String(raw || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return sanitizeGuidelineText(cleaned, 160);
}

function extractTopLevelBulletsFromMarkdown(rawText, limit = MAX_REPO_RULE_ITEMS) {
  const lines = String(rawText || '').split(/\r?\n/);
  const out = [];
  let fenceChar = '';
  let fenceLen = 0;
  let inComment = false;

  for (const rawLine of lines) {
    let line = rawLine;
    const trimmedStart = line.trimStart();
    const fenceMatch = trimmedStart.match(/^(`{3,}|~{3,})/);
    if (!inComment && fenceMatch) {
      const marker = fenceMatch[1];
      if (!fenceChar) {
        fenceChar = marker[0];
        fenceLen = marker.length;
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && /^[`~\s]*$/.test(trimmedStart)) {
        fenceChar = '';
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;

    if (inComment) {
      const closeIdx = line.indexOf('-->');
      if (closeIdx === -1) continue;
      line = line.slice(closeIdx + 3);
      inComment = false;
    }
    line = line.replace(/<!--[\s\S]*?-->/g, '');
    const openIdx = line.indexOf('<!--');
    if (openIdx !== -1) {
      line = line.slice(0, openIdx);
      inComment = true;
    }

    if (/^\s*$/.test(line) || /^\s*#{1,6}\s/.test(line) || /^\s*(?:[-*_]\s*){3,}$/.test(line) || /^\s*\|/.test(line)) {
      continue;
    }
    if (/^(?:\t| {2,})/.test(line)) continue;

    const bulletMatch = line.match(/^(?:[-*+]|\d+\.)\s+(.+)$/);
    if (!bulletMatch) continue;
    const text = stripMarkdownInline(bulletMatch[1]);
    if (text.length < 4) continue;
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function readRuleDocSafe(filePath, fsImpl = fs) {
  if (!safeIsFile(fsImpl, filePath)) return '';
  try {
    const raw = String(fsImpl.readFileSync(filePath, 'utf8') || '');
    return raw.length > MAX_RULE_FILE_BYTES ? raw.slice(0, MAX_RULE_FILE_BYTES) : raw;
  } catch {
    return '';
  }
}

function collectRepoRules(repoRoot, fsImpl = fs) {
  const items = [];
  const sources = [];
  const corpusChunks = [];
  const seenBullets = new Set();
  const candidates = [];

  for (const name of ['AGENTS.md', 'GEMINI.md']) {
    const abs = path.join(repoRoot, name);
    if (safeIsFile(fsImpl, abs)) {
      candidates.push({ id: `repo-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, label: name, abs });
    }
  }

  const rulesDir = path.join(repoRoot, '.agents', 'rules');
  if (safeIsDir(fsImpl, rulesDir)) {
    try {
      const entries = fsImpl
        .readdirSync(rulesDir, { withFileTypes: true })
        .filter((ent) => {
          const name = typeof ent === 'string' ? ent : ent?.name;
          const isFile = typeof ent === 'string' ? safeIsFile(fsImpl, path.join(rulesDir, name)) : ent?.isFile?.();
          return Boolean(name && isFile && /\.md$/i.test(name));
        })
        .map((ent) => (typeof ent === 'string' ? ent : ent.name))
        .sort((a, b) => a.localeCompare(b));
      for (const name of entries.slice(0, 12)) {
        const rel = `.agents/rules/${name}`;
        candidates.push({ id: `repo-rule-${sha1Short(rel)}`, label: rel, abs: path.join(rulesDir, name) });
      }
    } catch {}
  }

  for (const doc of candidates) {
    const raw = readRuleDocSafe(doc.abs, fsImpl);
    if (raw) corpusChunks.push(raw);
    const remaining = Math.max(0, MAX_REPO_RULE_ITEMS - items.length);
    const extracted = remaining > 0 ? extractTopLevelBulletsFromMarkdown(raw, remaining + 5) : [];
    let addedForDoc = 0;
    for (const text of extracted) {
      if (items.length >= MAX_REPO_RULE_ITEMS) break;
      const key = text.toLowerCase();
      if (seenBullets.has(key)) continue;
      seenBullets.add(key);
      addedForDoc += 1;
      items.push({
        id: `repo-rule-${sha1Short(`${doc.label}|${text}`)}`,
        text,
        sourceKind: 'repo_rules',
        scope: 'project',
        removable: false,
        sourcePath: doc.abs,
      });
    }
    sources.push({
      id: doc.id,
      kind: 'repo_rules',
      label: doc.label,
      path: doc.abs,
      scope: 'project',
      exists: true,
      count: addedForDoc,
    });
  }

  if (sources.length === 0) {
    sources.push({
      id: 'repo-agents-md',
      kind: 'repo_rules',
      label: 'AGENTS.md',
      path: path.join(repoRoot, 'AGENTS.md'),
      scope: 'project',
      exists: false,
      count: 0,
    });
  }

  return {
    items,
    sources,
    corpusNorm: normalizeTextForCompare(corpusChunks.join('\n')),
  };
}

function collectDeterministicLocks(repoRoot, rawPath, zh) {
  const empty = {
    present: false,
    locksFile: '',
    lockedFilesCount: 0,
    paramLocksCount: 0,
    bannedPatternsCount: 0,
    items: [],
    corpusNorm: '',
    summaryItem: null,
  };
  if (!repoRoot) return empty;
  const loaded = findFastUpwardLocks(rawPath || repoRoot);
  if (!loaded || !loaded.locksRoot) return empty;

  const validRoots = [repoRoot, rawPath, loaded.topLevel, loaded.mainRoot].filter(Boolean);
  const locksInsideRepo =
    validRoots.some((r) => isInsideDirPath(loaded.locksRoot, r)) ||
    (loaded.mainRoot && isInsideDirPath(repoRoot, loaded.mainRoot));
  if (!locksInsideRepo) return empty;

  const locksFile = path.join(loaded.locksRoot, '.agents', 'locks.json');
  const normalized = normalizeLocksSchema(loaded.locks);
  const preview = [];
  const corpusParts = [];

  for (const entry of normalized.lockedFiles) {
    const target = sanitizeInline(String(entry?.path || '').trim().replace(/\\/g, '/'), 140);
    if (!target) continue;
    const quote = sanitizeGuidelineText(entry?.quote || '', 160);
    const source = sanitizeInline(entry?.source || '', 80);
    corpusParts.push(target, quote);
    if (preview.length < MAX_LOCK_PREVIEW_ITEMS) {
      preview.push({ kind: 'locked_file', target, quote, ...(source ? { source } : {}) });
    }
  }
  for (const entry of normalized.paramLocks) {
    const key = sanitizeInline(entry?.key || '', 64);
    const expected = entry?.expected !== undefined && entry?.expected !== null ? sanitizeInline(String(entry.expected), 64) : '';
    if (!key) continue;
    const target = expected ? `${key}=${expected}` : key;
    const quote = sanitizeGuidelineText(entry?.quote || '', 160);
    const scope = sanitizeInline(entry?.scope || '', 64);
    const source = sanitizeInline(entry?.source || '', 80);
    corpusParts.push(key, expected, target, quote);
    if (preview.length < MAX_LOCK_PREVIEW_ITEMS) {
      preview.push({
        kind: 'param_lock',
        target,
        key,
        expected,
        ...(scope ? { scope } : {}),
        quote,
        ...(source ? { source } : {}),
      });
    }
  }
  for (const entry of normalized.bannedPatterns) {
    const target = sanitizeInline(entry?.id || entry?.pattern || '', 120);
    if (!target) continue;
    const quote = sanitizeGuidelineText(entry?.quote || '', 160);
    const pattern = sanitizeInline(entry?.pattern || '', 120);
    const scope = sanitizeInline(entry?.scope || '', 64);
    const source = sanitizeInline(entry?.source || '', 80);
    const reopenIf = sanitizeGuidelineText(entry?.reopenIf || '', 120);
    corpusParts.push(target, pattern, quote);
    if (preview.length < MAX_LOCK_PREVIEW_ITEMS) {
      preview.push({
        kind: 'banned_pattern',
        target,
        pattern,
        ...(scope ? { scope } : {}),
        quote,
        ...(source ? { source } : {}),
        ...(reopenIf ? { reopenIf } : {}),
      });
    }
  }

  const lockedFilesCount = normalized.lockedFiles.length;
  const paramLocksCount = normalized.paramLocks.length;
  const bannedPatternsCount = normalized.bannedPatterns.length;
  const totalCount = lockedFilesCount + paramLocksCount + bannedPatternsCount;

  let summaryItem = null;
  if (totalCount > 0) {
    const partsZh = [];
    const partsEn = [];
    if (lockedFilesCount > 0) {
      partsZh.push(`${lockedFilesCount} 个锁定文件`);
      partsEn.push(`${lockedFilesCount} locked file${lockedFilesCount === 1 ? '' : 's'}`);
    }
    if (paramLocksCount > 0) {
      partsZh.push(`${paramLocksCount} 项锁定参数`);
      partsEn.push(`${paramLocksCount} param lock${paramLocksCount === 1 ? '' : 's'}`);
    }
    if (bannedPatternsCount > 0) {
      partsZh.push(`${bannedPatternsCount} 条禁用模式`);
      partsEn.push(`${bannedPatternsCount} banned pattern${bannedPatternsCount === 1 ? '' : 's'}`);
    }
    summaryItem = {
      id: `locks-summary-${sha1Short(locksFile)}`,
      text: zh
        ? `已启用确定性锁定（.agents/locks.json）：${partsZh.join('、')}`
        : `Deterministic locks active (.agents/locks.json): ${partsEn.join(', ')}`,
      sourceKind: 'locks',
      scope: 'project',
      removable: false,
      sourcePath: locksFile,
    };
  }

  return {
    present: true,
    locksFile,
    lockedFilesCount,
    paramLocksCount,
    bannedPatternsCount,
    items: preview,
    corpusNorm: normalizeTextForCompare(corpusParts.join('\n')),
    summaryItem,
  };
}

async function collectGitProtection(repoRoot, repoKey, paths, opts = {}, platform = process.platform) {
  if (!repoRoot) return null;
  try {
    const status = await getGitWorkflowStatus(
      {},
      {
        stateDir: paths.stateDir,
        policyFile: paths.policyFile,
        nativeProjectsDir: paths.nativeProjectsDir,
        authorizedDirs: [repoRoot],
        ...(opts.pluginsDir ? { pluginsDir: opts.pluginsDir } : {}),
        ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
      }
    );
    const list = Array.isArray(status?.projectsSummary) ? status.projectsSummary : [];
    const matched = list.find((entry) => normalizeRepoKey(entry?.dirPath || '', platform) === repoKey) || null;
    if (!matched) return null;
    return {
      repoRoot: matched.dirPath || repoRoot,
      effectiveMode: matched.mode || 'observe',
      overrideMode: matched.overrideMode || '',
      localGuardrailActive: Boolean(matched.localGuardrailActive),
      remoteKill: Boolean(matched.remoteKill),
    };
  } catch {
    return null;
  }
}

function buildGitPolicyGuidelineItem(gitProtection, zh) {
  if (!gitProtection) return null;
  if (gitProtection.effectiveMode === 'worktree-only') {
    return {
      id: `git-policy-worktree-${sha1Short(gitProtection.repoRoot)}`,
      text: zh ? '修改代码使用独立工作树' : 'Edit code in an isolated worktree',
      sourceKind: 'git_policy',
      scope: 'project',
      removable: false,
    };
  }
  if (gitProtection.effectiveMode === 'protect-main') {
    return {
      id: `git-policy-protect-main-${sha1Short(gitProtection.repoRoot)}`,
      text: zh ? '不直接向主分支提交' : 'Do not commit directly to main',
      sourceKind: 'git_policy',
      scope: 'project',
      removable: false,
    };
  }
  return null;
}

function statTranscriptMtimeMs(cid, brainDir, fsImpl = fs) {
  const pathsObj = transcriptPaths(cid, { brainDir });
  if (!pathsObj) return 0;
  for (const candidate of [pathsObj.full, pathsObj.compact]) {
    try {
      const st = fsImpl.statSync(candidate, { throwIfNoEntry: false });
      if (st?.isFile?.() && st.mtimeMs) return Math.floor(st.mtimeMs);
    } catch {}
  }
  return 0;
}

function discoverRecentConversations({ scope, repoKey, projectId }, paths, opts = {}, fsImpl = fs) {
  const convWtMap = loadConversationWorktreeMap({ convWtDir: paths.convWtDir });
  const convWtEntries = convWtMap?.entries || {};
  const byCid = new Map();

  const resolveBindCanonKey = (bind) => {
    const raw = String(bind?.repoRoot || bind?.worktreePath || '').trim();
    if (!raw) return '';
    if (safeIsDir(fsImpl, raw)) {
      const c = resolveCanonicalRepoRoot(raw, { fsImpl });
      return normalizeRepoKey(c.canonicalRoot || raw);
    }
    return normalizeRepoKey(raw);
  };

  const addCandidate = (cid, updatedAtMs) => {
    const safeCid = typeof cid === 'string' ? path.basename(cid.trim()) : '';
    if (!safeCid || !SAFE_CID_RE.test(safeCid)) return;
    const ts = parseTsMs(updatedAtMs);
    const prev = byCid.get(safeCid);
    if (!prev || ts > prev.updatedAtMs) {
      byCid.set(safeCid, { id: safeCid, updatedAtMs: ts });
    }
  };

  const matchesScope = (row, bind) => {
    if (scope !== 'project' || !repoKey) return true;
    const rowPid = String(row?.projectId || '').trim();
    if (projectId && rowPid && rowPid === projectId) return true;
    const rowRepoRaw = String(row?.repoRoot || '').trim();
    if (rowRepoRaw) {
      const rowKey = safeIsDir(fsImpl, rowRepoRaw)
        ? normalizeRepoKey(resolveCanonicalRepoRoot(rowRepoRaw, { fsImpl }).canonicalRoot || rowRepoRaw)
        : normalizeRepoKey(rowRepoRaw);
      if (rowKey === repoKey) return true;
    }
    if (bind && resolveBindCanonKey(bind) === repoKey) return true;
    return false;
  };

  const rawList = Array.isArray(opts.conversations)
    ? opts.conversations
    : readConversationListFromDisk({
        includeSubagents: false,
        antigravityDir: paths.antigravityDir,
        agConfigPath: paths.agConfigPath,
      })?.conversations || [];

  for (const row of rawList) {
    const cid = String(row?.id || row?.cid || '').trim();
    if (!cid) continue;
    if (row?.isSubagent === true) continue;
    const rawParent = String(row?.parentConversationId || row?.parent_conversation_id || '').trim();
    if (rawParent && rawParent !== cid) continue;
    const bind = convWtEntries[cid] || null;
    if (!matchesScope(row, bind)) continue;
    const ts = parseTsMs(row.updatedAtMs || row.updatedAt || row.lastModifiedTime) || statTranscriptMtimeMs(cid, paths.brainDir, fsImpl);
    addCandidate(cid, ts);
  }

  for (const [cid, bind] of Object.entries(convWtEntries)) {
    if (!SAFE_CID_RE.test(cid) || byCid.has(cid)) continue;
    if (scope === 'project' && repoKey && resolveBindCanonKey(bind) !== repoKey) continue;
    const ts = parseTsMs(bind?.updatedAt) || statTranscriptMtimeMs(cid, paths.brainDir, fsImpl);
    addCandidate(cid, ts);
  }

  const out = [];
  for (const item of byCid.values()) {
    const isSub =
      typeof opts.isSubagentFn === 'function'
        ? opts.isSubagentFn(item.id, { conversationsDir: paths.conversationsDir })
        : isSubagentConversationFromDb(item.id, { conversationsDir: paths.conversationsDir });
    if (isSub) continue;
    out.push(item);
  }

  out.sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.id.localeCompare(b.id));
  return out.slice(0, MAX_SCAN_CHATS);
}

function stripFencedCodeBlocks(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  const kept = [];
  let fenceChar = '';
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.trimStart();
    const m = trimmed.match(/^(`{3,}|~{3,})/);
    if (m) {
      const marker = m[1];
      if (!fenceChar) {
        fenceChar = marker[0];
        fenceLen = marker.length;
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && /^[`~\s]*$/.test(trimmed)) {
        fenceChar = '';
        fenceLen = 0;
        continue;
      }
    }
    if (!fenceChar) kept.push(line);
  }
  return kept.join('\n');
}

function cleanUserTranscriptProse(rawContent) {
  let s = String(rawContent || '');
  if (!s) return '';
  s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '\n');
  const unclosed = s.indexOf('<ADDITIONAL_METADATA>');
  if (unclosed !== -1) s = s.slice(0, unclosed);
  s = s
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '\n')
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '\n')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '\n')
    .replace(/<\/?USER_REQUEST>/gi, '\n');
  return stripFencedCodeBlocks(s);
}

function readTranscriptTailLinesBounded(filePath, fsImpl = fs, maxBytes = MAX_TRANSCRIPT_SCAN_BYTES) {
  let st;
  try {
    st = fsImpl.statSync(filePath);
  } catch {
    return { exists: false, lines: [] };
  }
  if (!st || !st.isFile() || st.size <= 0) return { exists: Boolean(st?.isFile?.()), lines: [] };
  let fd = null;
  try {
    const readFull = st.size <= maxBytes;
    const readSize = readFull ? st.size : maxBytes;
    const startOffset = st.size - readSize;
    const buf = Buffer.alloc(readSize);
    fd = fsImpl.openSync(filePath, 'r');
    const bytesRead = fsImpl.readSync(fd, buf, 0, readSize, startOffset);
    if (bytesRead <= 0) return { exists: true, lines: [] };
    const valid = buf.subarray(0, bytesRead);
    const lastNl = valid.lastIndexOf(0x0a);
    const sliceEnd = lastNl >= 0 ? lastNl + 1 : bytesRead;
    let sliceStart = 0;
    if (!readFull) {
      const firstNl = valid.indexOf(0x0a);
      if (firstNl >= 0 && firstNl < sliceEnd) sliceStart = firstNl + 1;
    }
    const lines = valid.subarray(sliceStart, sliceEnd).toString('utf8').split(/\r?\n/).filter(Boolean);
    return { exists: true, lines };
  } catch {
    return { exists: false, lines: [] };
  } finally {
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch {}
    }
  }
}

function extractExplicitDurableRulesFromChat(cid, brainDir, fsImpl = fs) {
  const pathsObj = transcriptPaths(cid, { brainDir });
  if (!pathsObj) return { skippedSelfEcho: false, rules: [] };
  let loaded = readTranscriptTailLinesBounded(pathsObj.full, fsImpl, MAX_TRANSCRIPT_SCAN_BYTES);
  if (!loaded.exists) {
    loaded = readTranscriptTailLinesBounded(pathsObj.compact, fsImpl, MAX_TRANSCRIPT_SCAN_BYTES);
  }
  if (!loaded.exists || loaded.lines.length === 0) return { skippedSelfEcho: false, rules: [] };

  let seenFirstUser = false;
  const rules = [];
  const seenClauses = new Set();

  for (const line of loaded.lines) {
    if (!line.includes('"USER_INPUT"')) continue;
    const parsed = parseTranscriptLine(line);
    if (!parsed || parsed.type !== 'USER_INPUT') continue;
    if (!seenFirstUser) {
      seenFirstUser = true;
      if (isLearnEchoTranscript(parsed.content)) {
        return { skippedSelfEcho: true, rules: [] };
      }
    }
    if (parsed.source !== 'USER_EXPLICIT' && parsed.source !== 'USER') continue;
    const rawTrimmed = typeof parsed.content === 'string' ? parsed.content.trim() : '';
    if (!rawTrimmed || SYNTHETIC_USER_PREFIX_RE.test(rawTrimmed)) continue;

    const prose = cleanUserTranscriptProse(rawTrimmed);
    if (!prose.trim()) continue;
    const ts = parseTsMs(parsed.created_at);

    for (const rawClause of prose.split(/(?:\r?\n|[。！？!?]+)+/)) {
      const clause = redactCommandText(sanitizeInline(rawClause, 200), 200);
      if (clause.length < 8 || SYNTHETIC_USER_PREFIX_RE.test(clause)) continue;
      if (!EXPLICIT_DURABLE_RULE_RE.test(clause)) continue;
      const safeText = redactSensitiveText(clause).trim();
      const dedupKey = normalizeCorrectionText(safeText);
      if (!dedupKey || seenClauses.has(dedupKey)) continue;
      seenClauses.add(dedupKey);
      rules.push({ cid, text: safeText, norm: dedupKey, ts });
      if (rules.length >= 4) break;
    }
  }

  return { skippedSelfEcho: false, rules };
}

function classifySuggestionTarget(rawText) {
  const s = String(rawText || '');
  if (REPO_PROPOSAL_RE.test(s) || LOCKS_PATH_RE.test(s)) {
    return { targetKind: 'repo_proposal', requiresRepoApproval: true };
  }
  return { targetKind: 'personal_pref', requiresRepoApproval: false };
}

function isCoveredByCorpus(proposedText, repoCorpusNorm, locksCorpusNorm) {
  if (!repoCorpusNorm && !locksCorpusNorm) return false;
  const fullNorm = normalizeTextForCompare(proposedText);
  const stripped = stripTemporalRuleOpener(proposedText);
  const candidates = [fullNorm, stripped].filter((s) => s && s.length >= 6);
  for (const needle of candidates) {
    if (repoCorpusNorm && repoCorpusNorm.includes(needle)) return true;
    if (locksCorpusNorm && locksCorpusNorm.includes(needle)) return true;
  }
  return false;
}

function detectPendingSuggestion(
  { scope, repoRoot, repoKey, projectId, store, matchingPersonalItems, repoCorpusNorm, locksCorpusNorm, zh },
  paths,
  opts = {},
  fsImpl = fs
) {
  const chats = discoverRecentConversations({ scope, repoKey, projectId }, paths, opts, fsImpl);
  if (chats.length === 0) return null;

  const recurringClusters = [];
  const explicitClusters = [];
  const harvestMod = opts.learnHarvestImpl || null;
  const extractPairsFn =
    typeof harvestMod?.extractCorrectionOutcomePairs === 'function'
      ? harvestMod.extractCorrectionOutcomePairs
      : extractCorrectionOutcomePairs;

  for (const chat of chats) {
    const cid = chat.id;
    const explicitRes = extractExplicitDurableRulesFromChat(cid, paths.brainDir, fsImpl);
    if (explicitRes.skippedSelfEcho) continue;

    for (const rule of explicitRes.rules) {
      const tokens = extractComparableTokens(rule.text);
      const prohibitive = PROHIBITIVE_RE.test(rule.text);
      let matched = explicitClusters.find((c) => {
        if (c.norm === rule.norm) return true;
        if (c.prohibitive !== prohibitive) return false;
        const { jaccard, containment } = tokenOverlap(c.tokens, tokens);
        return tokens.size >= 2 && (containment >= 0.75 || jaccard >= 0.65);
      });
      if (!matched) {
        matched = {
          norm: rule.norm,
          tokens,
          prohibitive,
          cids: new Set(),
          representativeText: rule.text,
          latestTs: rule.ts || chat.updatedAtMs,
        };
        explicitClusters.push(matched);
      }
      matched.cids.add(cid);
      const evTs = rule.ts || chat.updatedAtMs;
      if (evTs >= matched.latestTs) {
        matched.latestTs = evTs;
        matched.representativeText = rule.text;
      }
    }

    let pairRes = null;
    try {
      pairRes = extractPairsFn(cid, {
        brainDir: paths.brainDir,
        fsImpl,
        maxBytes: MAX_TRANSCRIPT_SCAN_BYTES,
        maxPairs: 8,
        repoRoot,
      });
    } catch {
      pairRes = null;
    }
    if (pairRes?.skippedSelfEcho) continue;
    const pairs = Array.isArray(pairRes?.pairs) ? pairRes.pairs : [];
    for (const pair of pairs) {
      const rawCorr = cleanUserTranscriptProse(pair?.userCorrection || '');
      const cleanCorr = redactSensitiveText(sanitizeInline(rawCorr, 200));
      const norm = normalizeCorrectionText(cleanCorr);
      if (!norm || norm.length < 4) continue;
      const tokens = extractComparableTokens(cleanCorr);
      const prohibitive = PROHIBITIVE_RE.test(cleanCorr);
      let cluster = recurringClusters.find((c) => {
        if (c.norm === norm) return true;
        if (c.prohibitive !== prohibitive) return false;
        const { jaccard, containment } = tokenOverlap(c.tokens, tokens);
        return tokens.size >= 2 && (containment >= 0.7 || jaccard >= 0.6);
      });
      if (!cluster) {
        cluster = {
          norm,
          tokens,
          prohibitive,
          cids: new Set(),
          representativeText: cleanCorr,
          latestTs: parseTsMs(pair?.ts) || chat.updatedAtMs,
          sampleFiles: Array.isArray(pair?.priorEditedFiles) ? pair.priorEditedFiles.slice(0, 2) : [],
        };
        recurringClusters.push(cluster);
      }
      cluster.cids.add(cid);
      const evTs = parseTsMs(pair?.ts) || chat.updatedAtMs;
      if (evTs >= cluster.latestTs) {
        cluster.latestTs = evTs;
        cluster.representativeText = cleanCorr;
      }
    }
  }

  const dismissed = store.dismissedSigs || {};
  const savedSigSet = new Set(matchingPersonalItems.map((it) => it.sig));
  const savedNormSet = new Set(matchingPersonalItems.map((it) => normalizeCorrectionText(it.text)).filter(Boolean));
  const savedRawNormSet = new Set(matchingPersonalItems.map((it) => normalizeTextForCompare(it.text)).filter(Boolean));

  const isSuppressed = (sig, proposedText) => {
    if (dismissed[sig]) return true;
    const corrNorm = normalizeCorrectionText(proposedText);
    const rawNorm = normalizeTextForCompare(proposedText);
    if (savedSigSet.has(sig)) return true;
    if (corrNorm && savedNormSet.has(corrNorm)) return true;
    if (rawNorm && savedRawNormSet.has(rawNorm)) return true;
    if (isCoveredByCorpus(proposedText, repoCorpusNorm, locksCorpusNorm)) return true;
    return false;
  };

  const candidates = [];

  for (const cluster of explicitClusters) {
    const proposedText = sanitizeGuidelineText(cluster.representativeText, 200);
    if (!proposedText) continue;
    const sig = `rule:${sha1Short(cluster.norm)}`;
    if (isSuppressed(sig, proposedText)) continue;
    const { targetKind, requiresRepoApproval } = classifySuggestionTarget(proposedText);
    const chatCount = cluster.cids.size;
    candidates.push({
      priority: 100 + Math.min(chatCount, 10),
      latestTs: cluster.latestTs,
      suggestion: {
        id: `sug-${sha1Short(sig)}`,
        sig,
        trigger: 'explicit_rule',
        chatCount,
        scope,
        repoRoot: scope === 'project' ? repoRoot : '',
        targetKind,
        summary: sanitizeInline(proposedText, 120),
        proposedText,
        evidencePreview: zh
          ? `会话中明确约定：「${sanitizeInline(proposedText, 120)}」`
          : `Explicit durable rule: "${sanitizeInline(proposedText, 120)}"`,
        requiresRepoApproval,
      },
    });
  }

  for (const cluster of recurringClusters) {
    if (cluster.cids.size < 2) continue;
    const proposedText = sanitizeGuidelineText(cluster.representativeText, 200);
    if (!proposedText) continue;
    const sig = `rec:${sha1Short(cluster.norm)}`;
    if (isSuppressed(sig, proposedText)) continue;
    const { targetKind, requiresRepoApproval } = classifySuggestionTarget(proposedText);
    const chatCount = cluster.cids.size;
    const filesNote = cluster.sampleFiles.length > 0 ? ` (${cluster.sampleFiles.join(', ')})` : '';
    candidates.push({
      priority: 80 + Math.min(chatCount, 10),
      latestTs: cluster.latestTs,
      suggestion: {
        id: `sug-${sha1Short(sig)}`,
        sig,
        trigger: 'recurring',
        chatCount,
        scope,
        repoRoot: scope === 'project' ? repoRoot : '',
        targetKind,
        summary: sanitizeInline(proposedText, 120),
        proposedText,
        evidencePreview: zh
          ? `已在 ${chatCount} 个独立会话中重复纠正${filesNote}：「${sanitizeInline(proposedText, 110)}」`
          : `Repeated across ${chatCount} chats${filesNote}: "${sanitizeInline(proposedText, 110)}"`,
        requiresRepoApproval,
      },
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.priority - a.priority || b.latestTs - a.latestTs || a.suggestion.sig.localeCompare(b.suggestion.sig));
  return candidates[0].suggestion;
}

export async function getWorkingGuidelines(payload = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const now = resolveNow(opts);
  const paths = resolveServicePaths(opts);
  const prefs = loadMergedPrefs(paths, opts, fsImpl);
  const zh = isZhUiConfigured(
    { stateDir: paths.stateDir, prefsFile: paths.prefsFile, userConfigFile: paths.userConfigFile },
    opts
  );

  const requestedScope = payload?.scope === 'global' ? 'global' : 'project';
  const rawRepoRoot = typeof payload?.repoRoot === 'string' && payload.repoRoot.trim()
    ? payload.repoRoot.trim()
    : typeof payload?.dirPath === 'string'
      ? payload.dirPath.trim()
      : '';
  const projectId = typeof payload?.projectId === 'string' ? payload.projectId.trim() : '';
  const canon = rawRepoRoot ? canonicalizeRepoRoot(rawRepoRoot, fsImpl, platform) : { exists: false, repoRoot: '', repoKey: '', rawPath: '' };
  const effectiveScope = requestedScope !== 'global' && canon.exists ? 'project' : 'global';
  const activeRepoRoot = effectiveScope === 'project' ? canon.repoRoot : '';
  const activeRepoKey = effectiveScope === 'project' ? canon.repoKey : '';

  const store = readGuidelinesStore(paths.storeFile, fsImpl, platform);
  const matchingPersonalItems = store.items.filter((item) => {
    if (item.scope === 'global') return true;
    if (effectiveScope !== 'project') return false;
    return Boolean(activeRepoKey && item.repoKey === activeRepoKey);
  });

  const repoRulesResult = effectiveScope === 'project'
    ? collectRepoRules(activeRepoRoot, fsImpl)
    : { items: [], sources: [], corpusNorm: '' };

  const locksResult = effectiveScope === 'project'
    ? collectDeterministicLocks(activeRepoRoot, canon.rawPath, zh)
    : {
        present: false,
        locksFile: '',
        lockedFilesCount: 0,
        paramLocksCount: 0,
        bannedPatternsCount: 0,
        items: [],
        corpusNorm: '',
        summaryItem: null,
      };

  const gitProtection = effectiveScope === 'project'
    ? await collectGitProtection(activeRepoRoot, activeRepoKey, paths, opts, platform)
    : null;
  const gitPolicyItem = buildGitPolicyGuidelineItem(gitProtection, zh);

  const fastIoEnabled = prefs.fastIoRulesEnabled !== false;
  const behaviorItem = fastIoEnabled
    ? {
        id: 'behavior-fast-io',
        text: zh
          ? '默认遵循简洁汇报、实测验证与无静默降级规范'
          : 'Follow plain-language reporting, honest verification, and no silent fallbacks',
        sourceKind: 'behavior_plugin',
        scope: 'global',
        removable: false,
      }
    : null;

  const alwaysFollow = [
    ...repoRulesResult.items,
    ...matchingPersonalItems.map((item) => ({
      id: item.id,
      sig: item.sig,
      text: item.text,
      sourceKind: 'personal_pref',
      scope: item.scope,
      removable: true,
      repoRoot: item.repoRoot || '',
      createdAt: item.createdAt,
    })),
    ...(gitPolicyItem ? [gitPolicyItem] : []),
    ...(locksResult.summaryItem ? [locksResult.summaryItem] : []),
    ...(behaviorItem ? [behaviorItem] : []),
  ];

  const globalAgentsPath = path.join(paths.homeDir, '.gemini', 'AGENTS.md');
  const fastIoRulePath = path.join(paths.pluginsDir, 'maga-fast-io', 'rules', 'AGENTS.md');
  const sources = [];
  if (effectiveScope === 'project') {
    sources.push(...repoRulesResult.sources);
  } else {
    const globalAgentsExists = safeIsFile(fsImpl, globalAgentsPath);
    sources.push({
      id: 'global-agents-md',
      kind: 'repo_rules',
      label: '~/.gemini/AGENTS.md',
      path: globalAgentsPath,
      scope: 'global',
      exists: globalAgentsExists,
      count: globalAgentsExists ? extractTopLevelBulletsFromMarkdown(readRuleDocSafe(globalAgentsPath, fsImpl), MAX_REPO_RULE_ITEMS).length : 0,
    });
  }
  sources.push({
    id: 'personal-guidelines',
    kind: 'personal_pref',
    label: zh ? '个人工作偏好' : 'Personal preferences',
    path: paths.storeFile,
    scope: effectiveScope,
    exists: safeIsFile(fsImpl, paths.storeFile),
    count: matchingPersonalItems.length,
  });
  sources.push({
    id: 'behavior-fast-io',
    kind: 'behavior_plugin',
    label: zh ? '默认行为规范' : 'Agent conduct',
    path: fastIoRulePath,
    scope: 'global',
    exists: fastIoEnabled,
    count: fastIoEnabled ? 1 : 0,
  });
  if (effectiveScope === 'project') {
    sources.push({
      id: 'git-policy',
      kind: 'git_policy',
      label: zh ? 'Git 保护策略' : 'Git protection',
      path: paths.policyFile,
      scope: 'project',
      exists: Boolean(gitProtection),
      count: gitPolicyItem ? 1 : 0,
    });
    sources.push({
      id: 'deterministic-locks',
      kind: 'locks',
      label: '.agents/locks.json',
      path: locksResult.locksFile || path.join(activeRepoRoot, '.agents', 'locks.json'),
      scope: 'project',
      exists: locksResult.present,
      count: locksResult.lockedFilesCount + locksResult.paramLocksCount + locksResult.bannedPatternsCount,
    });
  }

  let ruleHealth = [];
  if (effectiveScope === 'project' && activeRepoRoot && prefs.ruleHealthChecksEnabled !== false) {
    try {
      const digest = await getScopedMaintenanceDigestAsync(
        { repoRoot: activeRepoRoot, projectId },
        {
          stateDir: paths.stateDir,
          antigravityDir: paths.antigravityDir,
          brainDir: paths.brainDir,
          conversationsDir: paths.conversationsDir,
          nativeProjectsDir: paths.nativeProjectsDir,
          convWtDir: paths.convWtDir,
          agConfigPath: paths.agConfigPath,
          studioPrefsFile: paths.prefsFile,
          prefs,
          fsImpl,
          now,
          authorizedDirs: opts.authorizedDirs || [activeRepoRoot],
          ...(typeof opts.execGitImpl === 'function' ? { execGitImpl: opts.execGitImpl } : {}),
          ...(opts.learnHarvestImpl ? { learnHarvestImpl: opts.learnHarvestImpl } : {}),
        }
      );
      if (Array.isArray(digest?.ruleHealth)) {
        ruleHealth = digest.ruleHealth;
      }
    } catch {
      ruleHealth = [];
    }
  }

  const learnEnabled = prefs.learnFromCorrectionsEnabled !== false;
  let pendingSuggestion = null;
  if (learnEnabled) {
    try {
      pendingSuggestion = detectPendingSuggestion(
        {
          scope: effectiveScope,
          repoRoot: activeRepoRoot,
          repoKey: activeRepoKey,
          projectId,
          store,
          matchingPersonalItems,
          repoCorpusNorm: repoRulesResult.corpusNorm,
          locksCorpusNorm: locksResult.corpusNorm,
          zh,
        },
        paths,
        opts,
        fsImpl
      );
    } catch {
      pendingSuggestion = null;
    }
  }

  const undoCandidates = matchingPersonalItems
    .filter((item) => item.createdAt > 0 && now - item.createdAt <= UNDO_WINDOW_MS && item.createdAt - now <= 60_000)
    .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  const lastUndoable = undoCandidates[0]
    ? {
        id: undoCandidates[0].id,
        sig: undoCandidates[0].sig,
        text: undoCandidates[0].text,
        scope: undoCandidates[0].scope,
        repoRoot: undoCandidates[0].repoRoot || '',
        createdAt: undoCandidates[0].createdAt,
      }
    : null;

  return {
    ok: true,
    scope: effectiveScope,
    repoRoot: activeRepoRoot,
    alwaysFollow,
    sources,
    gitProtection,
    deterministicLocks: {
      present: locksResult.present,
      locksFile: locksResult.locksFile,
      lockedFilesCount: locksResult.lockedFilesCount,
      paramLocksCount: locksResult.paramLocksCount,
      bannedPatternsCount: locksResult.bannedPatternsCount,
      items: locksResult.items,
    },
    ruleHealth,
    pendingSuggestion,
    lastUndoable,
    prefs: {
      conversationMemoryEnabled: prefs.conversationMemoryEnabled !== false,
      learnFromCorrectionsEnabled: learnEnabled,
      fastIoRulesEnabled: fastIoEnabled,
    },
  };
}

export function saveWorkingGuideline(payload = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const now = resolveNow(opts);
  const paths = resolveServicePaths(opts);

  const cleanText = sanitizeGuidelineText(payload?.text, 220);
  if (!cleanText) {
    return { ok: false, error: 'empty_guideline_text' };
  }

  const targetKind = typeof payload?.targetKind === 'string' ? payload.targetKind.trim() : 'personal_pref';
  const rawTarget = String(payload?.target || payload?.targetPath || '').trim();

  // Hard safety boundary: NEVER silently mutate `.agents/locks.json` or repo-shared `AGENTS.md`.
  if (targetKind === 'locks' || LOCKS_PATH_RE.test(rawTarget) || LOCKS_PATH_RE.test(cleanText)) {
    return { ok: false, error: 'locks_require_manual_edit' };
  }
  if (
    targetKind === 'repo_proposal' ||
    /\b(?:AGENTS\.md|GEMINI\.md|\.agents[\\/]rules)\b/i.test(rawTarget)
  ) {
    return { ok: false, error: 'repo_approval_required', previewText: cleanText };
  }

  const rawRepoRoot = typeof payload?.repoRoot === 'string' && payload.repoRoot.trim()
    ? payload.repoRoot.trim()
    : typeof payload?.dirPath === 'string'
      ? payload.dirPath.trim()
      : '';
  const requestedScope = payload?.scope === 'global' ? 'global' : rawRepoRoot ? 'project' : 'global';
  const storedRepo = requestedScope === 'project'
    ? canonicalizeRepoForStorage(rawRepoRoot, fsImpl, platform)
    : { repoRoot: '', repoKey: '' };
  const effectiveScope = requestedScope === 'project' && storedRepo.repoKey ? 'project' : 'global';

  const normKey = normalizeTextForCompare(cleanText);
  const rawSig = typeof payload?.sig === 'string' ? payload.sig.trim().slice(0, 140) : '';
  const sig = rawSig || `pref:${sha1Short(`${effectiveScope}|${storedRepo.repoKey}|${normKey}`)}`;

  const store = readGuidelinesStore(paths.storeFile, fsImpl, platform);
  const existingIdx = store.items.findIndex(
    (item) =>
      item.scope === effectiveScope &&
      item.repoKey === storedRepo.repoKey &&
      (item.sig === sig || normalizeTextForCompare(item.text) === normKey)
  );

  let savedItem;
  if (existingIdx !== -1) {
    savedItem = {
      ...store.items[existingIdx],
      sig,
      text: cleanText,
      repoRoot: storedRepo.repoRoot,
      repoKey: storedRepo.repoKey,
      createdAt: now,
    };
    store.items.splice(existingIdx, 1);
    store.items.unshift(savedItem);
  } else {
    const rawId = typeof payload?.id === 'string' ? payload.id.trim().slice(0, 120) : '';
    const id = rawId && !store.items.some((it) => it.id === rawId)
      ? rawId
      : `wg-${sha1Short(`${sig}|${now}|${store.items.length}`)}`;
    savedItem = {
      id,
      sig,
      text: cleanText,
      scope: effectiveScope,
      repoRoot: storedRepo.repoRoot,
      repoKey: storedRepo.repoKey,
      createdAt: now,
    };
    store.items.unshift(savedItem);
  }

  if (store.dismissedSigs[sig]) {
    delete store.dismissedSigs[sig];
  }

  writeGuidelinesStore(paths.storeFile, store, fsImpl, platform);
  return { ok: true, savedItem, undoId: savedItem.id };
}

export function undoWorkingGuideline(payload = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const paths = resolveServicePaths(opts);
  const id = typeof payload?.id === 'string' ? payload.id.trim() : '';
  if (!id) {
    return { ok: false, error: 'missing_guideline_id', removed: null };
  }
  const store = readGuidelinesStore(paths.storeFile, fsImpl, platform);
  const idx = store.items.findIndex((item) => item.id === id);
  if (idx === -1) {
    return { ok: true, removed: null };
  }
  const [removed] = store.items.splice(idx, 1);
  writeGuidelinesStore(paths.storeFile, store, fsImpl, platform);
  return { ok: true, removed };
}

export function dismissWorkingGuideline(payload = {}, opts = {}) {
  const fsImpl = opts.fsImpl || fs;
  const platform = opts.platform || process.platform;
  const now = resolveNow(opts);
  const paths = resolveServicePaths(opts);
  const sig = typeof payload?.sig === 'string' ? payload.sig.trim().slice(0, 140) : '';
  if (!sig) {
    return { ok: false, error: 'missing_guideline_sig' };
  }
  const store = readGuidelinesStore(paths.storeFile, fsImpl, platform);
  store.dismissedSigs[sig] = now;
  writeGuidelinesStore(paths.storeFile, store, fsImpl, platform);
  return { ok: true, sig };
}

export async function handleWorkingGuidelinesRpc(action, payload = {}, opts = {}) {
  switch (resolveCanonicalRpcAction(action)) {
    case 'studio.guidelines.get':
      return getWorkingGuidelines(payload, opts);
    case 'studio.guidelines.save':
      return saveWorkingGuideline(payload, opts);
    case 'studio.guidelines.undo':
      return undoWorkingGuideline(payload, opts);
    case 'studio.guidelines.dismiss':
      return dismissWorkingGuideline(payload, opts);
    default:
      return { ok: false, error: `unknown_guidelines_action:${action}` };
  }
}
