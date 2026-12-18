/**
 * Deterministic T0 Irreversible Blast-Radius Guardrails & Popup Fatigue Telemetry
 * for AGY Studio (`maga-git-workflow`).
 *
 * Focuses human confirmation budget exclusively on high-blast-radius irreversible actions:
 *   1. `DeleteConversation` RPC / deleting `~/.gemini/antigravity/{conversations,brain/<other-cid>}`
 *   2. Destructive `rm -rf` on catastrophic roots (`/`, `~`, `~/.ssh`, `~/.gemini`, repo roots, `.git`, exact `checkpoints|weights|datasets` components, weight files)
 *   3. Destructive cluster kills (`scancel`, `qdel`, `kubectl delete`, broad `pkill`/`killall`, dynamic/PGID `kill`, `fuser -k`, `rsync --delete`, destructive remote `rm`/non-upstream `git reset --hard`)
 *   4. Git `--no-verify` / `-n` bypass attempts (structured `deny` in `git-guard.mjs`)
 *
 * Strictly zero-friction on normal SSH commands, heredoc script writes (`cat/tee <<'EOF' > file`),
 * variable-based `/tmp` or `__pycache__`/`.tmp*` cleanup, `mktemp`, literal numeric PID kills, and `git reset --hard origin/*`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CASE_INSENSITIVE_FS, appendEvent } from './worktree-core.mjs';
import {
  ENV_ASSIGNMENT_RE, expandHome, extractCommandSubstitutions, extractInlineShellString,
  extractSshRemoteCommand, isGitBinary, parseCommandWrapper, resolveDirectoryChange,
  splitShellSegmentsWithOffsets, stripAndExtractHeredocs, stripUnquotedGroupDelimiters, tokenizeSegment,
} from './shell-parser.mjs';

const MAX_EVAL_DEPTH = 5;
const MAX_SUB_EXTRACT = 24;
const FATIGUE_EVENTS_MAX = 200;
const FATIGUE_WINDOW_MS = 60 * 60 * 1000;

export const VALID_COMMAND_GUARD_MODES = Object.freeze(['off', 'catastrophic', 'strict']);
const VALID_COMMAND_GUARD_MODE_SET = new Set(VALID_COMMAND_GUARD_MODES);

export function normalizeCommandGuardMode(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return VALID_COMMAND_GUARD_MODE_SET.has(s) ? s : 'catastrophic';
}

const HTTP_OR_SCRIPT_RUNNERS = new Set([
  'curl', 'wget', 'http', 'node', 'bun', 'deno', 'python', 'python3', 'ruby', 'perl', 'sh', 'bash', 'zsh', 'pwsh',
  'powershell', 'invoke-restmethod', 'invoke-webrequest', 'irm', 'iwr',
]);

const DELETE_BINS = new Set(['rm', 'unlink', 'rmdir', 'shred', 'del', 'erase', 'remove-item', 'ri']);
const DELETE_CONV_RPC_RE = /ConversationService\/DeleteConversation\b/i;

const KUBECTL_KIND_CANON = {
  all: 'all', pod: 'pod', pods: 'pod', po: 'pod', job: 'job', jobs: 'job', pytorchjob: 'pytorchjob',
  pytorchjobs: 'pytorchjob', vcjob: 'vcjob', vcjobs: 'vcjob', deployment: 'deployment', deployments: 'deployment',
  deploy: 'deployment', statefulset: 'statefulset', statefulsets: 'statefulset', sts: 'statefulset',
  namespace: 'namespace', namespaces: 'namespace', ns: 'namespace', pvc: 'pvc', pvcs: 'pvc',
  persistentvolumeclaim: 'pvc', persistentvolumeclaims: 'pvc',
};
const KUBECTL_VALUE_FLAGS = new Set([
  '-n', '--namespace', '--context', '--cluster', '--kubeconfig', '--server', '-s', '--user', '-o', '--output',
  '--grace-period', '--timeout', '--request-timeout', '--as', '--as-group', '--as-uid', '--token', '--username',
  '--password', '--client-certificate', '--client-key', '--certificate-authority', '--tls-server-name',
]);
const KUBECTL_BULK_VALUE_FLAGS = new Set(['-f', '--filename', '-k', '--kustomize', '-l', '--selector', '--field-selector']);
const KUBECTL_DRY_RUN_VAL_RE = /^(?:none|server|client|true|false|1|0)$/i;
const KUBECTL_DRY_RUN_ON_RE = /^(?:server|client|true|1)$/i;
const KUBECTL_CASCADE_VAL_RE = /^(?:background|orphan|foreground|true|false)$/i;

const MKTEMP_ASSIGN_RE = /^(?:["']?\$\(\s*mktemp\b|\s*`\s*mktemp\b)/;
const STANDALONE_REDIR_OP_RE = /^(?:\d*(?:>>?|<<?|<>)|&>>?)$/;
const INLINE_REDIR_TOKEN_RE = /^(?:\d*(?:>>?|<<?|<>)|&>>?)(?:&\d+|\S+)$/;
const BARE_UNRESOLVED_VAR_RE = /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/;
const UNRESOLVED_VAR_REF_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*/g;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const POSITIVE_INT_LIST_RE = /^[1-9]\d*(?:,[1-9]\d*)*$/;
const SAFE_SIGNAL_ZERO_RE = /^(?:0|SIGNULL|NULL)$/i;
const CATASTROPHIC_KILL_TARGET_RE = /^(?:-0*1|-?0+|0*1|-\$.*)$/;
const EXPLICIT_NUMERIC_PGID_RE = /^-(?:[2-9]\d*|1\d+)$/;
const SHORT_FLAG_FRAGMENT_RE = /^-[A-Za-z0-9_?]{1,3}$/;
const DEDICATED_FUSER_DEV_RE = /^\/dev\/(?:davinci|nvidia|dri\/|kfd)/i;
const DEDICATED_FUSER_PORT_RE = /^\d{1,5}\/(?:tcp|udp)$/i;
const DEDICATED_FUSER_PLAIN_PORT_RE = /^\d{1,5}$/;
const RSYNC_VALUE_FLAGS = new Set([
  '-e', '--rsh', '-f', '--filter', '-T', '--temp-dir', '--exclude', '--include', '--exclude-from',
  '--include-from', '--files-from', '--log-file', '--log-file-format', '--out-format', '--bwlimit', '--chmod',
  '--chown', '--compare-dest', '--copy-dest', '--link-dest', '--port', '--timeout', '--contimeout', '--address',
  '--iconv', '--modify-window', '--max-size', '--min-size', '--partial-dir', '--backup-dir', '--suffix',
]);
const DISPOSABLE_ANCESTOR_NAMES = new Set([
  'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.cache', '.tox',
  '.eggs', '.ipynb_checkpoints', 'tmp', '.tmp', '_tmp', 'temp', '.temp', '_temp', 'scratch', '.scratch',
  '_scratch',
]);
const DISPOSABLE_EXACT_NAMES = new Set([
  ...DISPOSABLE_ANCESTOR_NAMES, 'dist', 'build', 'target', '.next', '.nuxt', '.turbo', '.parcel-cache',
  'coverage', 'htmlcov',
]);
const DISPOSABLE_TEMP_PREFIX_RE = /^[._]?(?:tmp|temp|scratch)[._-]/i;
const DISPOSABLE_TEMP_SUFFIX_RE = /[._-](?:tmp|temp|scratch)$/i;
const DISPOSABLE_BUILD_SUFFIX_RE = /\.egg-info$/i;
const SYSTEM_DAEMON_FRAGMENT_RE =
  /^(?:(?:[A-Za-z0-9_.\/-]*\/)?s?bin\/)?(?:init|systemd(?:-[a-z0-9_-]+)?|sshd|ssh-agent|dockerd|containerd(?:-shim)?|kubelet|crond?|rsyslogd|dbus-daemon|bash|zsh|dash|fish|sh|tmux|screen|login)$/i;
const GENERIC_RUNTIME_FRAGMENT_RE =
  /^(?:(?:[A-Za-z0-9_.\/-]*\/)?s?bin\/)?(?:python(?:[23](?:\.\d+)?)?|(?:ba|z|da|k|c)?sh|node|bun|deno|ruby|perl|java|torchrun|torch\.distributed\.(?:run|launch)|deepspeed(?:\.launcher\.runner)?|accelerate(?:\.commands\.launch)?|swift(?:\.cli\.(?:main|sft)|\/cli\/(?:sft|main)(?:\.py)?)?|sft(?:\.py)?|train(?:\.py)?|eval(?:\.py)?|run\.py|main\.py|vllm(?:\.entrypoints(?:\.[a-z0-9_.]+)?)?|lmms_eval|ray|gunicorn|uvicorn|celery|horovodrun|mpirun|mpiexec)$/i;
const SAFE_RESET_REF_RE = /^(?:origin\/\S+|@\{(?:u|upstream)\}|FETCH_HEAD)$/i;
const HIGH_VALUE_COMPONENT_RE = /^(?:checkpoints?|weights?|datasets?)$/i;
const WEIGHT_EXT_RE = /\.(?:pt|pth|ckpt|safetensors|bin)$/i;

function baseBinName(token, platform = process.platform) {
  const b = platform === 'win32' ? path.win32.basename(String(token || '')) : path.basename(String(token || ''));
  return (platform === 'win32' ? b.replace(/\.(?:exe|cmd|bat|ps1)$/i, '') : b).toLowerCase();
}

function normPathCmp(p) {
  const s = path.resolve(String(p || '')).replace(/\\/g, '/');
  return CASE_INSENSITIVE_FS ? s.toLowerCase() : s;
}

function normPosixCmp(p) {
  const raw = String(p || '').replace(/\\/g, '/');
  return raw ? path.posix.normalize(raw) : '';
}

function isUnderDir(targetAbs, baseAbs) {
  const a = normPathCmp(targetAbs), b = normPathCmp(baseAbs);
  return a === b || a.startsWith(`${b}/`);
}

function resolveAgRoot(opts = {}) {
  if (opts.agRoot) return path.resolve(opts.agRoot);
  if (opts.stateDir) return path.dirname(path.resolve(opts.stateDir));
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

function isDisposableName(name, exact = false) {
  if (!name) return false;
  const names = exact ? DISPOSABLE_EXACT_NAMES : DISPOSABLE_ANCESTOR_NAMES;
  return names.has(name.toLowerCase()) || DISPOSABLE_TEMP_PREFIX_RE.test(name) ||
    DISPOSABLE_TEMP_SUFFIX_RE.test(name) || (exact && DISPOSABLE_BUILD_SUFFIX_RE.test(name));
}

function collectRootPrefixes(dirs) {
  const realpath = fs.realpathSync.native || fs.realpathSync, set = new Set();
  for (const d of dirs) {
    if (!d) continue;
    const norm = normPathCmp(d).replace(/\/+$/, '');
    if (norm && norm !== '/') set.add(norm);
    try {
      const realNorm = normPathCmp(realpath(d)).replace(/\/+$/, '');
      if (realNorm && realNorm !== '/') set.add(realNorm);
    } catch {}
  }
  return [...set].sort((a, b) => b.length - a.length);
}

function isSafeDisposableRmPath(resolvedPath, { isRemote = false, ownBrainDir = '' } = {}) {
  const cmp = isRemote ? normPosixCmp(resolvedPath) : normPathCmp(resolvedPath);
  const low = cmp.toLowerCase();
  const inTemp = ['/tmp/', '/private/tmp/', '/var/tmp/', '/dev/shm/'].some(dir => low.startsWith(dir));
  if (!isRemote && ownBrainDir && isUnderDir(resolvedPath, path.join(ownBrainDir, 'scratch'))) return true;
  const cleanTrimmed = cmp.replace(/\/+$/, '');
  let segSource = cleanTrimmed;
  if (!isRemote) {
    const homePrefixes = collectRootPrefixes([os.homedir()]);
    const tmpPrefixes = collectRootPrefixes([os.tmpdir()]);
    if (homePrefixes.includes(cleanTrimmed) || tmpPrefixes.includes(cleanTrimmed)) return false;
    const underHome = homePrefixes.some((p) => cleanTrimmed.startsWith(`${p}/`));
    if (!underHome && inTemp) return true;
    const rootPrefix = [...homePrefixes, ...tmpPrefixes].sort((a, b) => b.length - a.length)
      .find((p) => cleanTrimmed.startsWith(`${p}/`));
    if (rootPrefix) segSource = cleanTrimmed.slice(rootPrefix.length + 1);
  } else if (inTemp) return true;
  const base = path.posix.basename(cleanTrimmed);
  if (isDisposableName(base, true)) return true;
  const segs = segSource.split('/').filter(Boolean);
  if (segs.some(seg => isDisposableName(seg))) return true;
  if (!isRemote && /-wt\/[^/]+$/i.test(cleanTrimmed)) return true;
  return false;
}

function hasHighValuePathComponent(cleanPosixPath, rawTarget, { allowWeightFiles = false } = {}) {
  const trimmed = String(cleanPosixPath || '').replace(/\/+$/, '');
  const segs = trimmed.split('/').filter(Boolean);
  if (segs.length === 0) return false;
  const lastSeg = segs[segs.length - 1];
  if (lastSeg === '.git' || segs.includes('.git')) return true;
  if (HIGH_VALUE_COMPONENT_RE.test(lastSeg)) return true;
  if (lastSeg.toLowerCase() === 'work_dirs') return true;
  if (!allowWeightFiles && (WEIGHT_EXT_RE.test(String(rawTarget || '').trim()) || WEIGHT_EXT_RE.test(lastSeg))) {
    return true;
  }
  return false;
}

function isCatastrophicClusterMount(absPosixLower) {
  const segs = absPosixLower.replace(/\/+$/, '').split('/').filter(Boolean);
  if (segs.length === 0) return false;
  if (segs[0] === 'vm' && segs.length <= 2) return true;
  if (segs[0] === 'data1' && segs.length <= 2) return true;
  if (segs[0] === 'mnt' && (segs[1] === 'sfs' || segs[1] === 'shared') && segs.length <= 3) return true;
  return false;
}

function isCatastrophicLocalRmTarget(rawTarget, absPath) {
  const raw = String(rawTarget || '').trim(), cmp = normPathCmp(absPath).replace(/\/+$/, '') || '/';
  const cmpLow = cmp.toLowerCase();
  const homeCmp = (normPathCmp(os.homedir()).replace(/\/+$/, '') || '/').toLowerCase();

  if (raw === '/' || raw === '~' || raw === '$HOME' || raw === '${HOME}' || cmp === '/' || cmpLow === homeCmp) {
    return true;
  }
  if (/^[a-z]:\/?$/i.test(cmp)) return true;
  if (cmpLow === `${homeCmp}/.ssh` || cmpLow.startsWith(`${homeCmp}/.ssh/`)) return true;
  const protectedDirs = ['.gemini', '.gemini/antigravity', '.gemini/config', 'library', 'documents', 'desktop'];
  if (protectedDirs.some(dir => cmpLow === homeCmp + '/' + dir)) return true;
  if (cmpLow === `${homeCmp}/developer` || cmpLow.startsWith(`${homeCmp}/developer/`)) {
    const relDev = cmpLow.slice(`${homeCmp}/developer`.length).replace(/^\/+/, '');
    if (!relDev || !relDev.includes('/')) return true;
  }
  if (cmpLow === `${homeCmp}/research` || cmpLow.startsWith(`${homeCmp}/research/`)) {
    const relRes = cmpLow.slice(`${homeCmp}/research`.length).replace(/^\/+/, '');
    const segs = relRes ? relRes.split('/').filter(Boolean) : [];
    if (segs.length <= 1) return true;
    if (segs.length === 2 && ['code', 'notes', 'writing', 'papers'].includes(segs[0])) return true;
  }
  if (isCatastrophicClusterMount(cmpLow)) return true;
  const segs = cmp.split('/').filter(Boolean);
  if (segs.length > 0 && (segs[segs.length - 1] === '.git' || segs.includes('.git'))) return true;
  try {
    const st = fs.lstatSync(path.join(absPath, '.git'), { throwIfNoEntry: false });
    if (st && (st.isDirectory() || st.isFile())) return true;
  } catch {}
  return false;
}

function isHighValueLocalRmTarget(rawTarget, absPath, { allowWeightFiles = false } = {}) {
  if (isCatastrophicLocalRmTarget(rawTarget, absPath)) return true;
  const cmp = normPathCmp(absPath).replace(/\/+$/, '') || '/';
  if (hasHighValuePathComponent(cmp, rawTarget, { allowWeightFiles })) return true;
  return false;
}

function isHighValueRemoteRmTarget(rawTarget, resolvedRemote, { allowWeightFiles = false } = {}) {
  const raw = String(rawTarget || '').trim();
  const clean = normPosixCmp(resolvedRemote || raw).replace(/\/+$/, '') || (raw.startsWith('/') ? '/' : '');
  const low = clean.toLowerCase();

  if (['/', '~', '~/', '$HOME', '${HOME}'].includes(raw) || clean === '/' || clean === '~') return true;
  if (low.startsWith('/')) {
    const segs = low.split('/').filter(Boolean);
    if (segs.length === 0) return true;
    if (segs[0] === 'root' && segs.length === 1) return true;
    if (segs[0] === 'home' && segs.length <= 2) return true;
    if (isCatastrophicClusterMount(low)) return true;
  }
  if (hasHighValuePathComponent(clean, raw, { allowWeightFiles })) return true;
  return false;
}

function stripTrailingGlob(rawTarget, currentDir, isRemote) {
  const s = String(rawTarget || '').trim();
  if (s === '*' || s === '**') return { normalizedRaw: s, useCwd: true };
  if (/\/\*+(?:\.\*)?$/.test(s)) {
    const stripped = s.replace(/\/\*+(?:\.\*)?$/, '');
    return { normalizedRaw: stripped || '/', useCwd: false };
  }
  if (isRemote && s === '.') return { normalizedRaw: currentDir || '.', useCwd: Boolean(currentDir) };
  return { normalizedRaw: s, useCwd: false };
}

function resolveRemoteTargetPath(rawTarget, remoteCwd) {
  const s = String(rawTarget || '').trim();
  if (!s) return '';
  if (s === '~' || s === '~/' || s === '$HOME' || s === '${HOME}') return '~';
  if (s.startsWith('~/') || s.startsWith('$HOME/') || s.startsWith('${HOME}/')) {
    const sub = s.replace(/^(?:~|\$HOME|\$\{HOME\})\/+/, '');
    return `~/${path.posix.normalize(sub)}`;
  }
  if (s.startsWith('/')) return path.posix.normalize(s);
  if (remoteCwd === '~' || remoteCwd.startsWith('~/')) {
    const base = remoteCwd === '~' ? '' : remoteCwd.slice(2);
    const joined = path.posix.normalize(base ? `${base}/${s}` : s);
    return joined === '.' ? '~' : `~/${joined.replace(/^\/+/, '')}`;
  }
  if (remoteCwd && remoteCwd.startsWith('/')) return path.posix.resolve(remoteCwd, s);
  return path.posix.normalize(s);
}

function expandUnknownAsEmpty(token) {
  return token.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (full, braced, bare) => (braced || bare) === 'HOME' ? full : '');
}

function parseRmTargets(tokens, bin, currentDir, { isRemote, mktempVars }) {
  let recursive = false, force = false;
  const powershell = bin === 'remove-item' || bin === 'ri';
  const args = operands(tokens, {
    terminator: 'rest',
    option(tok) {
      if (powershell) {
        recursive ||= /^-recurse$/i.test(tok);
        force ||= /^-force$/i.test(tok);
      } else if (tok.startsWith('--')) {
        recursive ||= tok === '--recursive';
        force ||= tok === '--force';
      } else if (tok === '-') return 'target';
      else {
        recursive ||= /[rR]/.test(tok);
        force ||= tok.includes('f');
      }
    },
  });
  const targets = [];
  for (const token of args) {
    const raw = String(token || '').trim();
    if (!raw || BARE_UNRESOLVED_VAR_RE.test(raw)) continue;
    const variable = raw.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(?:\/|$)/);
    if (variable && mktempVars.has(variable[1])) continue;
    // Simulate empty expansion when unresolved variables are mixed with path components.
    let expanded = raw;
    if (UNRESOLVED_VAR_REF_RE.test(raw)) {
      expanded = expandUnknownAsEmpty(raw);
      if (!expanded || (!isRemote && !expanded.includes('/'))) continue;
    }
    const { normalizedRaw, useCwd } = stripTrailingGlob(expanded, currentDir, isRemote);
    const resolved = isRemote
      ? (useCwd ? currentDir || '.' : resolveRemoteTargetPath(normalizedRaw, currentDir))
      : (useCwd ? currentDir : path.resolve(currentDir, expandHome(normalizedRaw)));
    targets.push({ raw, resolved });
  }
  return { recursive, force, targets };
}

function countMentionedConversationIds(text) {
  const matches = String(text || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi);
  return matches ? new Set(matches.map((m) => m.toLowerCase())).size : 0;
}

function stripLeadingShellControlTokens(tokens) {
  const out = [...tokens];
  while (out.length > 0 && (out[0] === 'then' || out[0] === 'else' || out[0] === 'do')) {
    out.shift();
  }
  return out;
}

function applyAssignmentToken(name, rawVal, shellVars, mktempVars) {
  const trimmed = String(rawVal || '').trim();
  if (MKTEMP_ASSIGN_RE.test(trimmed)) {
    mktempVars.add(name);
    shellVars.delete(name);
  } else {
    mktempVars.delete(name);
    shellVars.set(name, rawVal);
  }
}

function resolveRemoteDirectoryChange(cmdTokens, remoteCwd, prevRemoteCwd) {
  if (!Array.isArray(cmdTokens) || cmdTokens[0] !== 'cd') return null;
  let idx = 1;
  if (cmdTokens[idx] === '--') idx += 1;
  const target = cmdTokens[idx];
  if (!target) return { nextDir: '~', prevDir: remoteCwd };
  if (target === '-') return { nextDir: prevRemoteCwd, prevDir: remoteCwd };
  return { nextDir: resolveRemoteTargetPath(target, remoteCwd), prevDir: remoteCwd };
}

function extractGitSubcommandAndArgs(cmdTokens) {
  const valueFlags = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
  let i = 1;
  while (i < cmdTokens.length) {
    const tok = String(cmdTokens[i] || '');
    if (tok === '--') { i += 1; break; }
    if (!tok.startsWith('-') || tok === '-') break;
    if (valueFlags.has(tok) && i + 1 < cmdTokens.length) { i += 2; continue; }
    i += 1;
  }
  const subcommand = String(cmdTokens[i] || '').toLowerCase();
  const subArgs = subcommand ? cmdTokens.slice(i + 1) : [];
  return { subcommand, subArgs };
}

// Ignore escaped metacharacters and bracket expressions (including []...] and [^]...]).
function* patternOperators(raw) {
  let bracketStart = -1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\') { i++; continue; }
    if (bracketStart >= 0) {
      const first = bracketStart + (raw[bracketStart + 1] === '^' ? 2 : 1);
      if (ch === ']' && i > first) bracketStart = -1;
    } else if (ch === '[') bracketStart = i;
    else if ('()|'.includes(ch)) yield i;
  }
}

function hasBalancedOuterParens(raw) {
  if (!raw.startsWith('(') || !raw.endsWith(')')) return false;
  let depth = 0;
  for (const i of patternOperators(raw)) {
    if (raw[i] === '(') depth++;
    if (raw[i] === ')' && --depth === 0) return i === raw.length - 1;
  }
  return false;
}

function splitTopLevelAlternation(pattern, depth = 0) {
  const raw = String(pattern || '').trim();
  if (!raw || depth >= 3) return [raw];
  const branches = [];
  let start = 0, parens = 0;
  for (const i of patternOperators(raw)) {
    if (raw[i] === '(') parens++;
    else if (raw[i] === ')') parens = Math.max(0, parens - 1);
    else if (!parens) {
      branches.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  if (!start) {
    const stripped = stripOuterPkillAnchors(raw);
    if (hasBalancedOuterParens(stripped)) return splitTopLevelAlternation(stripped.slice(1, -1), depth + 1);
  }
  return [...branches, raw.slice(start)];
}

function stripOuterPkillAnchors(branch) {
  return String(branch || '').trim().replace(/^(?:\^|\\b|\\<)+/, '').replace(/(?:\$|\\b|\\>)+$/, '');
}

function replaceSingleCharBrackets(s) { return String(s || '').replace(/\[([^\^\[\]\\])\]/g, '$1'); }

function normalizePkillBranch(branch) {
  return replaceSingleCharBrackets(stripOuterPkillAnchors(branch)).replace(/\\([./\-_:])/g, '$1');
}

function getLiteralDiscriminatorLength(branch) {
  const noAnchors = replaceSingleCharBrackets(stripOuterPkillAnchors(branch));
  const stripped = noAnchors.replace(/\\[sSwWdD][+*?]?/g, '').replace(/\.\*|\.\+|\.\?/g, '')
    .replace(/\[[^\]]*\][+*?]?/g, '')
    .replace(/\{\d+(?:,\d*)?\}/g, '')
    .replace(/[+*?^$|()\\]/g, '')
    .replace(/\s+/g, '');
  return stripped.length;
}

function extractNonTrivialFragments(normalizedBranch) {
  return normalizedBranch.split(/(?:\.\*|\.\+|\.\?|\\s[+*?]?|\\S[+*?]?|\s+)+/)
    .map((frag) => frag.replace(/^[\^()|]+|[\$()|]+$/g, '').trim())
    .filter((frag) => frag.length >= 3 && !SHORT_FLAG_FRAGMENT_RE.test(frag));
}

function isCatastrophicPkillPattern(rawPattern) {
  const raw = String(rawPattern || '').trim();
  if (!raw) return true;
  return splitTopLevelAlternation(raw).some((branch) => {
    if (getLiteralDiscriminatorLength(branch) <= 2) return true;
    const frags = extractNonTrivialFragments(normalizePkillBranch(branch));
    return frags.length === 0 || frags.every((f) => SYSTEM_DAEMON_FRAGMENT_RE.test(f));
  });
}

function isBroadPkillPattern(rawPattern) {
  if (isCatastrophicPkillPattern(rawPattern)) return true;
  return splitTopLevelAlternation(String(rawPattern || '').trim()).some((branch) => {
    const frags = extractNonTrivialFragments(normalizePkillBranch(branch));
    return frags.length === 0 || frags.every((f) => SYSTEM_DAEMON_FRAGMENT_RE.test(f) || GENERIC_RUNTIME_FRAGMENT_RE.test(f));
  });
}

function extractExecutableSubstitutions(commandLine, platform = process.platform) {
  const subs = [];
  if (!commandLine || typeof commandLine !== 'string') return subs;
  const isWin = platform === 'win32';
  let inSingle = false, inDouble = false;

  const pushSub = (raw, offset) => {
    const text = String(raw || '').trim();
    if (text && subs.length < MAX_SUB_EXTRACT) subs.push({ text, offset });
  };

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (!inDouble && ch === '#' && (i === 0 || /[\s;|&()\n\r]/.test(commandLine[i - 1]))) {
      while (i + 1 < commandLine.length && commandLine[i + 1] !== '\n' && commandLine[i + 1] !== '\r') {
        i += 1;
      }
      continue;
    }
    if (!isWin && ch === '\\') {
      if (i + 1 >= commandLine.length) break;
      i += 1;
      continue;
    }
    if (!inDouble && ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = !inDouble; continue; }

    const isDollarParen = ch === '$' && commandLine[i + 1] === '(';
    const isProcSub = !inDouble && (ch === '<' || ch === '>') && commandLine[i + 1] === '(';
    if (isDollarParen || isProcSub) {
      let arithValid = isDollarParen && commandLine[i + 2] === '(', depth = 1, j = i + 2;
      let sInS = false, sInD = false, sEsc = false;
      while (j < commandLine.length && depth > 0) {
        const c = commandLine[j];
        if (sEsc) {
          sEsc = false;
          j += 1;
          continue;
        }
        if (sInS) {
          if (c === "'") sInS = false;
          j += 1;
          continue;
        }
        if (sInD) {
          if (!isWin && c === '\\') sEsc = true;
          else if (c === '"') sInD = false;
          j += 1;
          continue;
        }
        if (c === '#' && (j === i + 2 || /[\s;|&()\n\r]/.test(commandLine[j - 1]))) {
          while (j < commandLine.length && commandLine[j] !== '\n' && commandLine[j] !== '\r') j += 1;
          continue;
        }
        if (!isWin && c === '\\') {
          sEsc = true;
          j += 1;
          continue;
        }
        if (c === "'") sInS = true;
        else if (c === '"') sInD = true;
        else if (c === '(') depth += 1;
        else if (c === ')') {
          depth -= 1;
          if (arithValid && depth === 1 && commandLine[j + 1] !== ')') arithValid = false;
        }
        j += 1;
      }
      if (depth !== 0 || sInS || sInD || sEsc) { pushSub(commandLine.slice(i + 2), i); break; }
      const inner = commandLine.slice(i + 2, j - 1);
      if (arithValid) {
        if (inner.includes('$(') || inner.includes('`')) {
          for (const ns of extractExecutableSubstitutions(inner, platform)) {
            pushSub(ns.text, i + 2 + ns.offset);
          }
        }
      } else {
        pushSub(inner, i);
      }
      i = j - 1;
      continue;
    }

    if (ch === '`') {
      let j = i + 1, inner = '', closed = false;
      while (j < commandLine.length) {
        const c = commandLine[j];
        if (!isWin && c === '\\') {
          const next = commandLine[j + 1];
          if (next === '`' || next === '$' || next === '\\' || (inDouble && next === '"')) {
            inner += next;
            j += 2;
            continue;
          }
        }
        if (c === '`') { closed = true; break; }
        inner += c;
        j += 1;
      }
      pushSub(inner, i);
      if (!closed) break;
      i = j;
    }
  }

  return subs;
}

function ask(reason, ruleId = 't0_cluster_kill') {
  return { ruleId, decision: 'force_ask', reason: '[AGY Studio T0 Safety Guard] ' + reason };
}

// Consume values from the original stream. A flag operand can itself look like a redirect.
function operands(tokens, { values, option, terminator = 'literal', keepEmpty = false } = {}) {
  const args = [];
  let literal = false;
  for (let i = 1; i < tokens.length; i++) {
    const tok = String(tokens[i] || '');
    if (!tok && !keepEmpty) continue;
    if (STANDALONE_REDIR_OP_RE.test(tok)) { i++; continue; }
    if (INLINE_REDIR_TOKEN_RE.test(tok)) continue;
    if (tok === '--' && (!literal || terminator === 'repeat')) {
      if (terminator === 'rest') return args.concat(tokens.slice(i + 1));
      if (terminator !== 'ignore') literal = true;
      continue;
    }
    if (!literal && tok.startsWith('-')) {
      const action = option?.(tok, String(tokens[i + 1] || ''), i + 1 < tokens.length);
      if (action === 'value' || values?.has(tok)) i++;
      else if (action === 'target') args.push(tok);
    } else args.push(tok);
  }
  return args;
}

const optionalKubectlValues = new Map([['--cascade', KUBECTL_CASCADE_VAL_RE]]);
function evaluateKubectlKill(tokens) {
  let bulk = false, dryRun = false;
  const [verb, ...args] = operands(tokens, {
    values: KUBECTL_VALUE_FLAGS,
    option(tok, next, hasNext) {
      if (tok === '--dry-run') {
        if (hasNext && KUBECTL_DRY_RUN_VAL_RE.test(next)) {
          dryRun = KUBECTL_DRY_RUN_ON_RE.test(next);
          return 'value';
        }
        if (hasNext && /[$`]/.test(next)) {
          dryRun = false;
          return;
        }
        dryRun = true;
        return;
      }
      if (/^--dry-run=/i.test(tok)) {
        const val = tok.slice('--dry-run='.length).trim();
        dryRun = KUBECTL_DRY_RUN_ON_RE.test(val);
        return;
      }
      if (KUBECTL_BULK_VALUE_FLAGS.has(tok)) { bulk = true; return 'value'; }
      if (optionalKubectlValues.get(tok)?.test(next)) return 'value';
      if (['-A', '--all-namespaces', '--all'].includes(tok) || /^--all(?:-namespaces)?=(?:true|1)$/i.test(tok) ||
          /^--(?:filename|kustomize|selector|field-selector)=/.test(tok) || (/^-[fkl]/.test(tok) && tok.length > 2) ||
          (!/^-[\-nso]/.test(tok) && tok.includes('A'))) bulk = true;
    },
  }).map(tok => tok.toLowerCase());
  if (verb !== 'delete' || dryRun) return null;
  const kinds = (args[0] || '').split('/')[0].split(',');
  for (const arg of args.slice(1)) if (arg.indexOf('/') > 0) kinds.push(arg.split('/')[0]);
  const matchedKind = kinds.map(k => k.trim()).find(k => KUBECTL_KIND_CANON[k]);
  if (!matchedKind && !(bulk && !args.length)) return null;
  return ask(`\`kubectl delete ${matchedKind || 'resources'}\` will terminate live cluster resources. Confirm target before approving.`);
}

function evaluateKill(tokens, dedicated, inPipeline) {
  let signal;
  const targets = operands(tokens, {
    option(tok, next, hasNext) {
      if ((tok === '-s' || tok === '--signal') && hasNext) { signal = next; return 'value'; }
      if (tok.startsWith('--signal=')) signal = tok.slice('--signal='.length);
      else if (signal === undefined && (hasNext || inPipeline) && /^-(?:[A-Za-z]+|\d+)$/.test(tok)) signal = tok.slice(1);
      else return 'target';
    },
  });
  if (SAFE_SIGNAL_ZERO_RE.test(signal?.trim() || '')) return null;
  const pids = targets.map(t => t.trim());
  if (pids.some(t => CATASTROPHIC_KILL_TARGET_RE.test(t))) {
    return ask(`Remote \`kill\` targeting broadcast or system PID (${targets.join(' ')}) may affect critical processes. Confirm before approving.`);
  }
  if (dedicated) return null;
  if (inPipeline) return ask(`Piped remote \`kill\` command (dynamic PID list) may terminate co-tenant processes. Verify target before approving.`);
  if (pids.some(t => EXPLICIT_NUMERIC_PGID_RE.test(t) || !POSITIVE_INT_RE.test(t))) {
    return ask(`Remote \`kill\` with non-literal or process-group PID (${targets.join(' ')}) may hit shared jobs. Confirm before approving.`);
  }
  return null;
}

const PKILL_VALUES = new Set(['-g', '--pgroup', '-G', '--group', '-s', '--session', '-t', '--terminal', '-F', '--pidfile', '--signal']);
function evaluatePkill(tokens, dedicated) {
  let user = false, parent = false, full = false, force = false;
  const patterns = operands(tokens, {
    terminator: 'literal',
    option(tok, next) {
      if (['-u', '-U', '--uid', '--euid'].includes(tok)) { user = true; return 'value'; }
      if (tok === '-P' || tok === '--parent') {
        parent ||= POSITIVE_INT_LIST_RE.test(next);
        return 'value';
      }
      if (PKILL_VALUES.has(tok)) return 'value';
      full ||= tok.includes('f') || tok === '--full';
      force ||= /9|KILL/i.test(tok);
    },
  });
  if (user) return ask(`User-scoped remote \`pkill -u\` may terminate unrelated sessions. Confirm before approving.`);
  if (parent && !patterns.length && !full) return null;
  if (patterns.some(isCatastrophicPkillPattern) || (force && !patterns.length)) {
    return ask(`Broad or system-level remote \`pkill\` pattern (${patterns.join(' ') || 'broad'}) may terminate critical processes. Verify host and pattern before approving.`);
  }
  if (!dedicated && patterns.some(isBroadPkillPattern)) {
    return ask(`Broad remote \`pkill\` pattern (${patterns.join(' ') || 'broad'}) may kill co-tenant compute. Verify host and pattern before approving.`);
  }
  return null;
}

function evaluateKillall(tokens, dedicated) {
  let user = false;
  const targets = operands(tokens, {
    terminator: 'ignore', keepEmpty: true,
    option(tok) {
      if (tok !== '-u' && tok !== '--user') return;
      user = true;
      return 'value';
    },
  });
  if (user || targets.some(isCatastrophicPkillPattern)) {
    return ask(`Broad or system-level remote \`killall\` (${targets.join(' ') || '-u'}) may terminate critical processes. Confirm before approving.`);
  }
  if (!dedicated && targets.some(isBroadPkillPattern)) {
    return ask(`Broad remote \`killall\` (${targets.join(' ') || '-u'}) may kill co-tenant jobs. Confirm before approving.`);
  }
  return null;
}

function evaluateFuser(tokens, dedicated) {
  if (!tokens.slice(1).some(t => t === '--kill' || /^-[a-zA-Z]*k/.test(t))) return null;
  if (dedicated) {
    let namespace = '';
    const targets = operands(tokens, {
      terminator: 'repeat',
      option(tok, next, hasNext) {
        if ((tok === '-n' || tok === '--namespace') && hasNext) {
          namespace = next.toLowerCase();
          return 'value';
        }
        if (tok.startsWith('--namespace=')) namespace = tok.slice('--namespace='.length).toLowerCase();
      },
    });
    const net = namespace === 'tcp' || namespace === 'udp';
    if (targets.length && targets.every(t => DEDICATED_FUSER_DEV_RE.test(t) || DEDICATED_FUSER_PORT_RE.test(t) || (net && DEDICATED_FUSER_PLAIN_PORT_RE.test(t)))) return null;
  }
  return ask(`Remote \`fuser -k\` will forcefully kill processes holding the target resource. Confirm before approving.`);
}

const remoteKillers = new Map([
  ['kill', evaluateKill], ['pkill', evaluatePkill], ['killall', evaluateKillall], ['fuser', evaluateFuser],
]);

const DOCKER_VALUE_FLAGS = new Set([
  '-H', '--host', '-c', '--context', '--config', '-f', '--file', '-p', '--project-name',
  '--project-directory', '--env-file', '--profile',
]);
const DOCKER_DESTRUCTIVE_VERBS = new Set(['rm', 'stop', 'kill', 'restart']);

function isDestructiveDockerCommand(bin, tokens) {
  const [command, subcommand] = operands(tokens, { values: DOCKER_VALUE_FLAGS }).map(arg => arg.toLowerCase());
  if (bin === 'docker-compose') return command === 'down';
  if (command === 'compose') return subcommand === 'down';
  return DOCKER_DESTRUCTIVE_VERBS.has(command === 'container' ? subcommand : command);
}

function extractRsyncDestTarget(cmdTokens, currentDir) {
  const positionals = operands(cmdTokens, { values: RSYNC_VALUE_FLAGS });
  if (positionals.length === 0) return { rawDest: '', destPath: '', resolvedDest: '', unresolvedToRoot: false };
  const rawDest = positionals[positionals.length - 1], hostMatch = rawDest.match(/^[^/:\s]+:(.*)$/);
  const destPath = hostMatch ? hostMatch[1] || '~' : rawDest;
  let evalDest = destPath, unresolvedToRoot = false;
  if (BARE_UNRESOLVED_VAR_RE.test(destPath) && destPath !== '$HOME' && destPath !== '${HOME}') {
    unresolvedToRoot = true;
  } else if (UNRESOLVED_VAR_REF_RE.test(destPath)) {
    evalDest = expandUnknownAsEmpty(destPath);
    if (!evalDest || evalDest === '/') unresolvedToRoot = true;
  }
  const { normalizedRaw, useCwd } = stripTrailingGlob(evalDest, currentDir, true);
  const resolvedDest = useCwd ? currentDir || '.' : resolveRemoteTargetPath(normalizedRaw, currentDir);
  return { rawDest, destPath, resolvedDest, unresolvedToRoot };
}

function evaluateScopedScript(commandLine, initialCwd, payload, opts, { isRemote = false, depth = 0 } = {}) {
  if (!commandLine || typeof commandLine !== 'string' || depth > MAX_EVAL_DEPTH) return null;
  const guardMode = normalizeCommandGuardMode(opts?.commandGuardMode);
  if (guardMode === 'off') return null;
  const strict = guardMode === 'strict';
  if (isRemote && !strict) return null;
  const platform = isRemote ? 'linux' : (opts.platform || process.platform);
  const parsed = stripAndExtractHeredocs(commandLine, platform);

  // Extract executable shell substitutions ($(...), $((...)), backticks, <(...), >(...)) with offsets
  const execSubs = extractExecutableSubstitutions(parsed.sanitizedCommand, platform);

  const agRoot = resolveAgRoot(opts), convDir = path.join(agRoot, 'conversations');
  const brainDir = path.join(agRoot, 'brain'), ownCid = String(payload?.conversationId || '').trim();
  const ownBrainDir = ownCid ? path.join(brainDir, path.basename(ownCid)) : '';

  const isDedicated = opts?.remoteKillMode === 'dedicated';
  const segments = splitShellSegmentsWithOffsets(parsed.sanitizedCommand, platform);
  const shellVars = new Map(), mktempVars = new Set();
  const initialDir = isRemote ? '' : path.resolve(expandHome(initialCwd) || process.cwd());
  let currentDir = initialDir, prevDir = currentDir;
  const segDirs = [];
  const nestedGuard = (text, dir, remote = isRemote) =>
    evaluateScopedScript(text, dir, payload, opts, { isRemote: remote, depth: depth + 1 });

  for (const seg of segments) {
    segDirs.push({ start: seg.start, end: seg.end, dir: currentDir });
    const inPipeline = seg.sepBefore === '|' || seg.sepAfter === '|';
    const cleaned = stripUnquotedGroupDelimiters(seg.text);
    const rawTokens = tokenizeSegment(cleaned, shellVars, platform);
    if (rawTokens.length === 0) continue;

    if ((rawTokens[0] === 'export' || rawTokens[0] === 'local' || rawTokens[0] === 'readonly') && rawTokens.length > 1) {
      if (!inPipeline) {
        for (const tok of rawTokens.slice(1)) {
          const m = tok.match(ENV_ASSIGNMENT_RE);
          if (m) applyAssignmentToken(m[1], m[2], shellVars, mktempVars);
        }
      }
      continue;
    }

    const { env, cmdTokens: wrappedTokens } = parseCommandWrapper(rawTokens, platform);
    const cmdTokens = stripLeadingShellControlTokens(wrappedTokens);

    if (cmdTokens.length === 0) {
      if (!inPipeline) {
        for (const [k, v] of Object.entries(env)) {
          applyAssignmentToken(k, v, shellVars, mktempVars);
        }
      }
      continue;
    }

    const dirChange = isRemote
      ? resolveRemoteDirectoryChange(cmdTokens, currentDir, prevDir)
      : resolveDirectoryChange(cmdTokens, currentDir, prevDir, {
          platform, expandTarget: (raw) => expandHome(raw),
        });
    if (dirChange) {
      if (!inPipeline) {
        prevDir = dirChange.prevDir;
        currentDir = dirChange.nextDir;
      }
      continue;
    }

    if (depth < MAX_EVAL_DEPTH) {
      const inlineShell = extractInlineShellString(cmdTokens, platform);
      if (inlineShell) {
        const nested = nestedGuard(inlineShell, currentDir);
        if (nested) return nested;
      }
    }

    const bin = baseBinName(cmdTokens[0], platform);

    // 1. DeleteConversation RPC guard (local scope only; ignores rg/grep/cat/echo/git reads)
    if (!isRemote && HTTP_OR_SCRIPT_RUNNERS.has(bin) && DELETE_CONV_RPC_RE.test(cleaned)) {
      const count = countMentionedConversationIds(commandLine);
      const countLabel = count > 1 ? ` (${count} conversations detected)` : '';
      return ask(`Permanent \`DeleteConversation\` call${countLabel} cannot be undone. ` +
          `If the user only asked to "clean up" chats, DENY this call and use reversible archive (\`UpdateConversation\` with \`archived: true\`) instead. Approve only for explicit permanent deletion.`, 't0_delete_conversation');
    }

    // 2. Physical deletion (`rm -rf` / `shred`) — local catastrophic roots or remote catastrophic roots
    if (DELETE_BINS.has(bin)) {
      const { recursive, force, targets } = parseRmTargets(cmdTokens, bin, currentDir, { isRemote, mktempVars });
      for (const t of targets) {
        const inOtherBrain = !isRemote && isUnderDir(t.resolved, brainDir) &&
          (!ownBrainDir || !isUnderDir(t.resolved, ownBrainDir));
        if (!isRemote && (isUnderDir(t.resolved, convDir) || inOtherBrain)) {
          return ask(`Deleting Antigravity conversation storage (${t.raw}) is irreversible. ` +
            `Prefer archiving conversations via \`UpdateConversation\` unless permanent deletion was explicitly requested.`, 't0_delete_conversation');
        }
        if (!(recursive && force) && bin !== 'shred') continue;
        if (isRemote && !strict) continue;
        if (isSafeDisposableRmPath(t.resolved, { isRemote, ownBrainDir })) continue;
        const blocked = isRemote
          ? isHighValueRemoteRmTarget(t.raw, t.resolved, { allowWeightFiles: isDedicated })
          : strict
            ? isHighValueLocalRmTarget(t.raw, t.resolved, { allowWeightFiles: isDedicated })
            : isCatastrophicLocalRmTarget(t.raw, t.resolved);
        if (!blocked) continue;
        return isRemote
          ? ask(`Destructive remote recursive delete on high-value path '${t.raw}'. Verify host and target before approving.`)
          : ask(`Irreversible recursive delete on high-value path '${t.raw}'. Verify target before approving.`, 't0_destructive_rm');
      }
    }

    // 3. Direct cluster job killers (`scancel`, `qdel`, `kubectl delete pod/job/...`) — strict mode only
    if (strict) {
      if (bin === 'scancel' || bin === 'qdel') {
        return ask(`Cluster job termination (\`${bin}\`) will kill active compute. Confirm target job ID before approving.`);
      }
      if (bin === 'kubectl') {
        const kHit = evaluateKubectlKill(cmdTokens);
        if (kHit) return kHit;
      }
    }

    // 4. Remote-only guards for disruptive commands and destructive file operations.
    if (isRemote && strict) {
      if (bin === 'reboot' || bin === 'shutdown') {
        return ask(`Remote \`${bin}\` interrupts every workload on the host. Confirm the target host before approving.`);
      }
      if (bin === 'find' && cmdTokens.includes('-delete')) {
        return ask('Remote `find -delete` removes matching files. Confirm the search path and filters before approving.', 't0_destructive_rm');
      }
      if ((bin === 'docker' || bin === 'docker-compose') && isDestructiveDockerCommand(bin, cmdTokens)) {
        return ask('This remote Docker command can interrupt or remove containers. Confirm the host and targets before approving.');
      }
      const killHit = remoteKillers.get(bin)?.(cmdTokens, isDedicated, inPipeline);
      if (killHit) return killHit;

      if (bin === 'rsync' && cmdTokens.slice(1).some((t) => /^--delete(?:-[a-z-]+)?$/i.test(t))) {
        const { destPath, resolvedDest, unresolvedToRoot } = extractRsyncDestTarget(cmdTokens, currentDir);
        const disposableDest = Boolean(resolvedDest && isSafeDisposableRmPath(resolvedDest, { isRemote: true }));
        if (!disposableDest) {
          const isUnsafeDest =
            !destPath || destPath === '.' || unresolvedToRoot ||
            isHighValueRemoteRmTarget(destPath, resolvedDest, { allowWeightFiles: true });
          if (!isDedicated || isUnsafeDest) {
            return ask(`Remote \`rsync --delete\` removes destination files not present in source. Verify target before approving.`);
          }
        }
      }

      if (!isDedicated && isGitBinary(cmdTokens[0], platform)) {
        const { subcommand, subArgs } = extractGitSubcommandAndArgs(cmdTokens);
        if (subcommand === 'reset' && subArgs.includes('--hard')) {
          const refs = subArgs.filter((a) => !a.startsWith('-'));
          if (!refs.some((r) => SAFE_RESET_REF_RE.test(r))) {
            return ask(`Remote \`git reset --hard\` (non-upstream sync) discards uncommitted changes. Confirm before approving.`);
          }
        }
        if (subcommand === 'clean') {
          let hasF = false, hasD = false, literal = false;
          const pathspecs = [];
          for (const arg of subArgs) {
            if (literal || !arg.startsWith('-')) pathspecs.push(arg);
            else if (arg === '--') literal = true;
            else if (arg.startsWith('--')) hasF ||= arg === '--force';
            else {
              hasF ||= arg.includes('f');
              hasD ||= arg.includes('d');
            }
          }
          if (hasF && hasD) {
            const allDisposable =
              pathspecs.length > 0 && pathspecs.every((p) => isDisposableName(path.posix.basename(p.replace(/\/+$/, '')), true));
            if (!allDisposable) {
              return ask(`Remote \`git clean -fd\` removes untracked files irreversibly. Confirm before approving.`);
            }
          }
        }
      }
    }

    // 5. SSH inline remote invocation (`ssh host 'cmd'` or jump `ssh` inside remote script) — strict mode only
    if (strict && bin === 'ssh' && depth < MAX_EVAL_DEPTH) {
      const inlineRemote = extractSshRemoteCommand(cmdTokens, platform);
      if (inlineRemote) {
        const sshHit = nestedGuard(inlineRemote, '', true);
        if (sshHit) return sshHit;
      }
    }
  }

  // Recursively evaluate executable command/process substitutions at the segment dir active at each offset
  if (depth < MAX_EVAL_DEPTH && execSubs.length > 0) {
    const resolveDirForOffset = (offset) => {
      let matchedDir = initialDir;
      for (const sd of segDirs) {
        if (offset >= sd.start && offset <= sd.end) return sd.dir;
        if (sd.start <= offset) matchedDir = sd.dir;
      }
      return matchedDir;
    };
    for (const sub of execSubs) {
      const subHit = nestedGuard(sub.text, resolveDirForOffset(sub.offset));
      if (subHit) return subHit;
    }
  }

  // Evaluate command substitutions extracted from unquoted file-write heredocs in current scope
  for (const sub of parsed.inlineSubstitutions) {
    const subHit = nestedGuard(sub, currentDir);
    if (subHit) return subHit;
  }

  // Evaluate SSH heredoc bodies in remote scope (plus local `$(...)` if outer heredoc was unquoted)
  for (const sshEntry of parsed.sshBodies) {
    if (!isRemote && !sshEntry.quoted) {
      for (const sub of extractCommandSubstitutions(sshEntry.body, platform)) {
        const subsHit = nestedGuard(sub, currentDir);
        if (subsHit) return subsHit;
      }
    }
    if (strict) {
      const remoteHit = nestedGuard(sshEntry.body, '', true);
      if (remoteHit) return remoteHit;
    }
  }

  return null;
}

export function evaluateT0CommandGuards(commandLine, initialCwd, payload = {}, opts = {}, depth = 0) {
  if (normalizeCommandGuardMode(opts?.commandGuardMode) === 'off') return null;
  return evaluateScopedScript(commandLine, initialCwd, payload, opts, { isRemote: false, depth });
}

/**
 * Lightweight ring-buffer telemetry tracking `force_ask` events per conversation per hour
 * so popup fatigue (> 1/hr in research flow) is measurable instead of invisible.
 */
export function recordForceAskTelemetry(event = {}, { stateDir = '' } = {}) {
  try {
    const dir = path.resolve(
      stateDir || process.env.ANTI_CLAUDE_STATE_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude')
    );
    const file = path.join(dir, 'guard-fatigue-events.json');
    const now = Number(event.ts) > 0 ? Number(event.ts) : Date.now();
    const cid = String(event.cid || '').slice(0, 64);
    const entry = {
      ts: now, cid, ruleId: String(event.ruleId || 'force_ask').slice(0, 64),
      tool: String(event.tool || '').slice(0, 32), repo: String(event.repo || '').slice(0, 120),
    };
    const next = appendEvent(file, entry, FATIGUE_EVENTS_MAX, { updatedAt: now });
    const cutoff = now - FATIGUE_WINDOW_MS;
    const count1h = cid ? next.filter((e) => e.cid === cid && Number(e.ts || 0) >= cutoff).length : 0;
    return { ok: true, count1h, fatigueAlert: count1h > 1 };
  } catch {
    return { ok: false, count1h: 0, fatigueAlert: false };
  }
}
