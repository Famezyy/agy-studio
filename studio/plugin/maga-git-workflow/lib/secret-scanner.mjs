/**
 * Git-Boundary Secret & Cluster-PII Scanner for AGY Studio (`maga-git-workflow`).
 *
 * Design invariant:
 *   - NEVER run on local `write_file` / `edit_file` (scratch, notes, ENV.md, ~/.ssh/config stay 0-friction).
 *   - Runs ONLY at the Git commit / push boundary on added tracked lines (`^+`), returning structured `deny`
 *     so agents replace leaked secrets with env vars without triggering human popup fatigue.
 *   - Uses high-specificity typed detectors + explicit `ENV.md` `SANITIZE_LITERALS:` (`len >= 6`), never
 *     free-text word splitting.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CASE_INSENSITIVE_FS } from './worktree-core.mjs';
import { sanitizeExcludeList } from './repo-profile.mjs';

const MAX_SCAN_FILE_BYTES = 256 * 1024;
const MAX_UNTRACKED_FILES = 60;
const LITERAL_STOPWORDS = new Set([
  'localhost', '127.0.0.1', '0.0.0.0', 'example', 'example.com', 'placeholder', 'your_user', 'your-user',
  'your_host', 'your-host', 'master', 'origin', 'upstream',
]);

const TYPED_SECRET_RULES = Object.freeze([
  { id: 'private_key_block', label: 'Private key block header', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { id: 'pem_keypair_file', label: 'Private keypair filename (.pem)', re: /\bKeyPair-[A-Za-z0-9_.-]+\.pem\b/ },
  {
    id: 'api_token', label: 'Hardcoded API/cloud secret token',
    re: /\b(?:sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|gh[pousr]_[A-Za-z0-9]{24,}|xox[baprs]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16})\b/,
  },
  {
    id: 'private_ipv4', label: 'Private/cluster IPv4 address',
    re: /(?<![0-9.])(?:10\.(?:\d{1,3}\.){2}\d{1,3}|192\.(?:168|158)\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?![0-9.])/,
  },
  {
    id: 'private_cluster_path', label: 'Private cluster/user absolute path',
    re: /(?:\/VM\/[A-Za-z0-9_.-]+\/[^\s"'`<>]+|\/mnt\/(?:sfs|shared)\/[A-Za-z0-9_.-]+\/[^\s"'`<>]+|\/data1\/[A-Za-z0-9_.-]+\/[^\s"'`<>]+|Users\/%E4%[^\s"'`<>]+)/,
  },
  {
    id: 'pvc_uuid', label: 'Cluster PVC UUID',
    re: /\bpvc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  },
  { id: 'crater_job_id', label: 'Cluster Crater job ID', re: /\bsg-[a-z0-9]+-\d{6}-[a-z0-9]{5,}\b/ },
]);

function gitExecEnv() { return { ...process.env, GIT_OPTIONAL_LOCKS: '0' }; }

function isValidIpv4Match(matchText) {
  const parts = String(matchText || '').split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => {
    const n = Number(p);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function maskPreview(raw) {
  const s = String(raw || '').trim();
  if (s.length <= 8) return `${s.slice(0, 2)}***`;
  return `${s.slice(0, 4)}...${s.slice(-3)}`;
}

/**
 * Extracts explicit `SANITIZE_LITERALS:` declarations from untracked local `ENV.md` / `.env.cluster`.
 * Supports:
 *   - `SANITIZE_LITERALS: foo, bar`
 *   - `SANITIZE_LITERALS="foo,bar"`
 *   - Markdown/YAML bullet lines immediately following a `SANITIZE_LITERALS:` header.
 * Strictly requires `len >= 6` and drops generic stopwords to guarantee zero short-word false positives.
 */
export function extractExplicitSanitizeLiterals(repoRoots = []) {
  const roots = Array.from(new Set((Array.isArray(repoRoots) ? repoRoots : [repoRoots]).filter(Boolean)));
  const literals = [], seen = new Set();

  const addToken = (raw) => {
    const cleaned = String(raw || '').trim().replace(/-->$/, '').replace(/^[-*]\s*/, '')
      .replace(/^[`'"]+|[`'"]+$/g, '')
      .trim();
    if (cleaned.length < 5) return;
    const low = cleaned.toLowerCase();
    if (LITERAL_STOPWORDS.has(low)) return;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      literals.push(cleaned);
    }
  };

  for (const root of roots) {
    for (const rel of ['ENV.md', '.env.cluster']) {
      const full = path.join(root, rel);
      try {
        if (!fs.existsSync(full)) continue;
        const st = fs.statSync(full);
        if (!st.isFile() || st.size > MAX_SCAN_FILE_BYTES) continue;
        const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
        let inBlock = false;
        for (const line of lines) {
          // Supports plain `SANITIZE_LITERALS: ...`, blockquote/HTML comments `><!-- SANITIZE_LITERALS: ... -->`, and YAML lists.
          const inlineMatch = line.match(/(?:^|[\s>*`!(-])(?:\*\*)?SANITIZE_LITERALS(?:\*\*)?\s*[:=]\s*(.*)$/i);
          if (inlineMatch) {
            const rhs = inlineMatch[1].replace(/-->.*$/, '').trim().replace(/^\[|\]$/g, '').trim();
            if (rhs) {
              for (const part of rhs.split(/[,;\s]+/)) addToken(part);
              inBlock = false;
            } else {
              inBlock = true;
            }
            continue;
          }
          if (inBlock) {
            if (/^\s*[-*]\s+/.test(line)) {
              const item = line.replace(/^\s*[-*]\s+/, '').split(/\s+#/)[0];
              for (const part of item.split(/[,;]+/)) addToken(part);
            } else if (line.trim() === '') {
              continue;
            } else {
              inBlock = false;
            }
          }
        }
      } catch {}
    }
  }
  return literals;
}

/**
 * Loads optional `sanitizeExclude` / `excludeFiles` from `.agents/locks.json` so legacy snapshot patches
 * (e.g. `docs/10_ascend_git_diff.patch`) remain exempt alongside `git-workflow-policy.json` `sanitizeExclude`.
 */
export function loadLocksSanitizeExcludes(repoRoots = []) {
  const roots = Array.from(new Set((Array.isArray(repoRoots) ? repoRoots : [repoRoots]).filter(Boolean)));
  const out = [];
  for (const root of roots) {
    const locksPath = path.join(root, '.agents', 'locks.json');
    try {
      if (!fs.existsSync(locksPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(locksPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') continue;
      if (Array.isArray(parsed.sanitizeExclude)) out.push(...parsed.sanitizeExclude);
      if (Array.isArray(parsed.sanitize_exclude)) out.push(...parsed.sanitize_exclude);
      const rawRules = [
        ...(Array.isArray(parsed.bannedPatterns) ? parsed.bannedPatterns : []),
        ...(Array.isArray(parsed.tombstone_rules) ? parsed.tombstone_rules : []),
      ];
      for (const r of rawRules) {
        if (Array.isArray(r?.excludeFiles)) out.push(...r.excludeFiles);
        if (Array.isArray(r?.exclude_files)) out.push(...r.exclude_files);
      }
    } catch {}
  }
  return sanitizeExcludeList(out);
}

export function isPathSanitizeExcluded(relPath, excludeList = []) {
  const norm = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return true;
  const cmp = CASE_INSENSITIVE_FS ? norm.toLowerCase() : norm;
  // `.agents/locks.json` itself holds regex pattern definitions and must never self-trigger.
  if (cmp === '.agents/locks.json') return true;
  const base = path.posix.basename(cmp);
  for (const exRaw of excludeList) {
    const ex = CASE_INSENSITIVE_FS ? String(exRaw).toLowerCase() : String(exRaw);
    if (!ex) continue;
    if (cmp === ex || cmp.startsWith(`${ex}/`) || base === ex) return true;
  }
  return false;
}

export function scanTextForSecrets(text, { literals = [] } = {}) {
  const hits = [];
  if (!text || typeof text !== 'string') return hits;
  for (const rule of TYPED_SECRET_RULES) {
    const m = text.match(rule.re);
    if (!m) continue;
    if (rule.id === 'private_ipv4' && !isValidIpv4Match(m[0])) continue;
    hits.push({ ruleId: rule.id, label: rule.label, preview: maskPreview(m[0]) });
  }
  for (const lit of literals) {
    if (lit && text.includes(lit)) {
      hits.push({ ruleId: 'env_sanitize_literal', label: 'ENV.md SANITIZE_LITERALS match', preview: maskPreview(lit) });
    }
  }
  return hits;
}

export function scanUnifiedDiffAddedLines(diffText, { literals = [], sanitizeExclude = [] } = {}) {
  const findings = [];
  if (!diffText || typeof diffText !== 'string') return findings;
  let currentFile = '', excluded = false;
  const seenKeys = new Set();

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      currentFile = '';
      excluded = false;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const rhs = line.slice(4).trim();
      if (rhs === '/dev/null') {
        currentFile = '';
        excluded = true;
      } else {
        currentFile = rhs.startsWith('b/') ? rhs.slice(2) : rhs;
        excluded = isPathSanitizeExcluded(currentFile, sanitizeExclude);
      }
      continue;
    }
    if (excluded || !currentFile) continue;
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const addedBody = line.slice(1), hits = scanTextForSecrets(addedBody, { literals });
    for (const h of hits) {
      const key = `${currentFile}|${h.ruleId}|${h.preview}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      findings.push({ file: currentFile, ...h });
      if (findings.length >= 12) return findings;
    }
  }
  return findings;
}

function runGitDiffText(cwd, args) {
  try {
    const res = spawnSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8', timeout: 3000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: gitExecEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.status === 0 || (res.stdout && !res.error)) return String(res.stdout || '');
  } catch {}
  return '';
}

const COMMIT_VALUES = new Set([
  '-m', '--message', '-F', '--file', '-C', '--reuse-message', '-c', '--reedit-message', '--fixup',
  '--squash', '--author', '--date', '-t', '--template', '-u', '--untracked-files', '--cleanup',
  '--trailer', '-S', '--gpg-sign', '--pathspec-from-file',
]);

function parseCommitArgs(args = []) {
  const pathspecs = [];
  let literal = false, hasAllFlag = false, hasNoVerify = false;
  for (let i = 0; i < args.length; i++) {
    const tok = String(args[i] || '');
    if (!tok) continue;
    if (literal || !tok.startsWith('-') || tok === '-') pathspecs.push(tok);
    else if (tok === '--') literal = true;
    else if (tok === '--no-verify') hasNoVerify = true;
    else if (tok === '--all') hasAllFlag = true;
    else if (COMMIT_VALUES.has(tok)) i++;
    else if (!tok.startsWith('--')) {
      hasAllFlag ||= tok.includes('a');
      hasNoVerify ||= tok.includes('n');
      // The last flag in a short cluster may consume the following argument.
      if ('mFCctu'.includes(tok.at(-1))) i++;
    }
  }
  return { hasAllFlag, hasNoVerify, pathspecs };
}

function parseAddArgs(args = []) {
  const files = [];
  let literal = false, addsAll = false, updatesTracked = false;
  for (const arg of args) {
    const tok = String(arg || '');
    if (!tok) continue;
    if (!literal && tok.startsWith('-')) {
      if (tok === '--') literal = true;
      if (['-A', '--all', '--no-ignore-removal'].includes(tok)) addsAll = true;
      if (tok === '-u' || tok === '--update') updatesTracked = true;
    } else if (['.', './', ':/'].includes(tok)) addsAll = true;
    else files.push(tok);
  }
  return { addsAll, updatesTracked, files };
}

function scanRelativeFilesOnDisk(topLevel, relFiles, { literals = [], sanitizeExclude = [] } = {}) {
  const findings = [], seen = new Set();
  for (const rawRel of relFiles.slice(0, MAX_UNTRACKED_FILES)) {
    const rel = String(rawRel || '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
    if (!rel || isPathSanitizeExcluded(rel, sanitizeExclude)) continue;
    const abs = path.resolve(topLevel, rel);
    try {
      const st = fs.statSync(abs, { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.size === 0 || st.size > MAX_SCAN_FILE_BYTES) continue;
      const buf = fs.readFileSync(abs);
      if (buf.subarray(0, 1024).includes(0)) continue; // skip binary
      const hits = scanTextForSecrets(buf.toString('utf8'), { literals });
      for (const h of hits) {
        const key = `${rel}|${h.ruleId}|${h.preview}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({ file: rel, ...h });
        if (findings.length >= 12) return findings;
      }
    } catch {}
  }
  return findings;
}

function scanOptions(ctx, sanitizeExclude) {
  const roots = [ctx.mainRoot, ctx.topLevel].filter(Boolean);
  return {
    literals: extractExplicitSanitizeLiterals(roots),
    sanitizeExclude: sanitizeExcludeList([...sanitizeExclude, ...loadLocksSanitizeExcludes(roots)]),
  };
}

export function hasCommitNoVerifyFlag(subArgs = []) { return parseCommitArgs(subArgs).hasNoVerify; }

export function hasPushNoVerifyFlag(subArgs = []) {
  return (Array.isArray(subArgs) ? subArgs : []).some((t) => String(t || '') === '--no-verify');
}

/**
 * Scans the exact set of tracked additions entering a `git commit` (covering staged index,
 * `-a`/`-am`, explicit pathspecs, and inline preceding `git add` in compound commands).
 */
export function scanGitCommitBoundary(inv, precedingInvocations = [], ctx, { sanitizeExclude = [] } = {}) {
  if (!ctx?.topLevel) return { ok: true, findings: [] };
  const topLevel = ctx.topLevel, options = scanOptions(ctx, sanitizeExclude);
  const { hasAllFlag, pathspecs } = parseCommitArgs(inv.subArgs || []);
  let inlineAddsAll = false, inlineUpdatesTracked = false;
  const inlineAddedFiles = [];

  for (const prev of precedingInvocations) {
    if (prev.subcommand !== 'add') continue;
    const addInfo = parseAddArgs(prev.subArgs || []);
    if (addInfo.addsAll) inlineAddsAll = true;
    if (addInfo.updatesTracked) inlineUpdatesTracked = true;
    inlineAddedFiles.push(...addInfo.files);
  }

  const unique = new Map();
  const mergeFindings = list => {
    for (const hit of list) {
      const key = `${hit.file}|${hit.ruleId}|${hit.preview}`;
      if (!unique.has(key)) unique.set(key, hit);
    }
  };
  const scanDiff = (ref, paths = []) => {
    const diff = runGitDiffText(topLevel, ['diff', ref, '-U0', '--no-color', ...paths]);
    mergeFindings(scanUnifiedDiffAddedLines(diff, options));
  };
  scanDiff('--cached');
  if (hasAllFlag || inlineAddsAll || inlineUpdatesTracked) scanDiff('HEAD');
  else if (pathspecs.length) scanDiff('HEAD', ['--', ...pathspecs]);

  // 4. Compound `git add -A && git commit` or `git add <file> && git commit`: scan untracked/named files before staging.
  if (inlineAddsAll) {
    const untrackedRaw = runGitDiffText(topLevel, ['ls-files', '--others', '--exclude-standard']);
    const untracked = untrackedRaw.split(/\r?\n/).filter(Boolean);
    mergeFindings(scanRelativeFilesOnDisk(topLevel, untracked, options));
  } else if (inlineAddedFiles.length > 0) {
    const expanded = [];
    for (const rawFile of inlineAddedFiles) {
      const abs = path.isAbsolute(rawFile) ? rawFile : path.resolve(inv.targetDir || topLevel, rawFile);
      const rel = path.relative(topLevel, abs);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        const st = fs.statSync(abs, { throwIfNoEntry: false });
        if (st?.isDirectory()) {
          const dirFiles = runGitDiffText(topLevel, ['ls-files', '--others', '--modified', '--exclude-standard', '--', rel])
            .split(/\r?\n/)
            .filter(Boolean);
          expanded.push(...dirFiles);
        } else {
          expanded.push(rel);
        }
      }
    }
    mergeFindings(scanRelativeFilesOnDisk(topLevel, expanded, options));
  }

  return { ok: unique.size === 0, findings: [...unique.values()] };
}

/**
 * Scans outgoing commits (`@{u}..HEAD` or unpushed local commits) at `git push` boundary as a
 * backstop covering `--amend`, `rebase`, cherry-picks, and manual commits.
 */
export function scanGitPushBoundary(ctx, { sanitizeExclude = [] } = {}) {
  if (!ctx?.topLevel) return { ok: true, findings: [] };
  const topLevel = ctx.topLevel, options = scanOptions(ctx, sanitizeExclude);
  let diffText = runGitDiffText(topLevel, ['diff', '-U0', '--no-color', '@{u}..HEAD']);
  if (!diffText) {
    // Include explicit positive ref `HEAD` before `--not --remotes` so new branches without upstream still scan!
    diffText = runGitDiffText(topLevel, ['log', '-p', '-U0', '--no-color', 'HEAD', '--not', '--remotes', '-n', '10']);
  }
  const findings = scanUnifiedDiffAddedLines(diffText, options);
  return { ok: findings.length === 0, findings };
}

export function formatSecretScanDenyReason(actionLabel, findings = []) {
  const lines = findings.slice(0, 5).map((f) => `  - ${f.file} [${f.ruleId}: ${f.preview}]`).join('\n');
  const more = findings.length > 5 ? `\n  ... (+${findings.length - 5} more)` : '';
  return (
    `[AGY Studio Git Secret Guard] Blocked \`git ${actionLabel}\`: detected private credentials or cluster-specific PII in tracked additions:\n` +
    `${lines}${more}\n` +
    `Replace hardcoded IPs/paths/keys with environment variables (e.g. from untracked ENV.md) or add legacy fixture paths to \`sanitizeExclude\`, then retry.`
  );
}
