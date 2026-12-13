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
import { CASE_INSENSITIVE_FS, SAFE_CID_RE, writeAtomicUtf8 } from './worktree-core.mjs';
import {
  ENV_ASSIGNMENT_RE,
  expandHome,
  extractCommandSubstitutions,
  extractInlineShellString,
  extractSshRemoteCommand,
  isGitBinary,
  parseCommandWrapper,
  resolveDirectoryChange,
  splitShellSegmentsWithOps,
  stripAndExtractHeredocs,
  stripUnquotedGroupDelimiters,
  tokenizeSegment,
} from './shell-parser.mjs';

const FATIGUE_EVENTS_MAX = 200;
const FATIGUE_WINDOW_MS = 60 * 60 * 1000;
const MAX_EVAL_DEPTH = 5;
export const T0_CONSENT_TTL_MS = 10 * 60 * 1000;
const T0_CONSENT_MAX_ENTRIES = 32;
const T0_CONSENT_SKEW_MS = 60 * 1000;

const HTTP_OR_SCRIPT_RUNNERS = new Set([
  'curl', 'wget', 'http', 'node', 'bun', 'deno', 'python', 'python3', 'ruby', 'perl',
  'sh', 'bash', 'zsh', 'pwsh', 'powershell', 'invoke-restmethod', 'invoke-webrequest', 'irm', 'iwr',
]);

const DELETE_BINS = new Set(['rm', 'unlink', 'rmdir', 'shred', 'del', 'erase', 'remove-item', 'ri']);
const DELETE_CONV_RPC_RE = /ConversationService\/DeleteConversation\b/i;

const KUBECTL_KIND_CANON = {
  pod: 'pod', pods: 'pod', po: 'pod',
  job: 'job', jobs: 'job',
  pytorchjob: 'pytorchjob', pytorchjobs: 'pytorchjob',
  vcjob: 'vcjob', vcjobs: 'vcjob',
  deployment: 'deployment', deployments: 'deployment', deploy: 'deployment',
  statefulset: 'statefulset', statefulsets: 'statefulset', sts: 'statefulset',
  namespace: 'namespace', namespaces: 'namespace', ns: 'namespace',
  pvc: 'pvc', persistentvolumeclaim: 'pvc',
};
const SSH_VALUE_FLAGS = new Set([
  '-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J',
  '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w',
]);
const SCANCEL_BROAD_FLAGS = new Set([
  '-u', '--user', '--me', '-n', '--name', '-p', '--partition',
  '-A', '--account', '-q', '--qos', '-t', '--state', '-w', '--nodelist',
  '-R', '--reservation', '--wckey',
]);
const SCANCEL_VALUE_FLAGS = new Set([
  '-s', '--signal', '-M', '--clusters', '-c', '--ctld', ...SCANCEL_BROAD_FLAGS,
]);
const QDEL_VALUE_FLAGS = new Set(['-W', '-m', '-t', '-u']);
const CONCRETE_JOB_ID_RE = /^\d+(?:[._-][A-Za-z0-9._\[\]-]+|\[\d*(?:-\d+)?(?:,\d+(?:-\d+)?)*\])?$/;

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
  '-e', '--rsh', '-f', '--filter', '-T', '--temp-dir', '--exclude', '--include',
  '--exclude-from', '--include-from', '--files-from', '--log-file', '--log-file-format',
  '--out-format', '--bwlimit', '--chmod', '--chown', '--compare-dest', '--copy-dest',
  '--link-dest', '--port', '--timeout', '--contimeout', '--address', '--iconv',
  '--modify-window', '--max-size', '--min-size', '--partial-dir', '--backup-dir', '--suffix',
]);
const DISPOSABLE_ANCESTOR_NAMES = new Set([
  'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache',
  '.ruff_cache', '.cache', '.tox', '.eggs', '.ipynb_checkpoints',
  'tmp', '.tmp', '_tmp', 'temp', '.temp', '_temp', 'scratch', '.scratch', '_scratch',
]);
const DISPOSABLE_EXACT_NAMES = new Set([
  ...DISPOSABLE_ANCESTOR_NAMES,
  'dist', 'build', 'target', '.next', '.nuxt', '.turbo', '.parcel-cache', 'coverage', 'htmlcov',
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
  if (!raw) return '';
  if (raw.startsWith('/')) return path.posix.normalize(raw);
  return path.posix.normalize(raw);
}

function isUnderDir(targetAbs, baseAbs) {
  const a = normPathCmp(targetAbs);
  const b = normPathCmp(baseAbs);
  return a === b || a.startsWith(`${b}/`);
}

function resolveAgRoot(opts = {}) {
  if (opts.agRoot) return path.resolve(opts.agRoot);
  if (opts.stateDir) return path.dirname(path.resolve(opts.stateDir));
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

function isDisposableBasename(base) {
  if (!base) return false;
  const low = base.toLowerCase();
  if (DISPOSABLE_EXACT_NAMES.has(low)) return true;
  return (
    DISPOSABLE_TEMP_PREFIX_RE.test(base) ||
    DISPOSABLE_TEMP_SUFFIX_RE.test(base) ||
    DISPOSABLE_BUILD_SUFFIX_RE.test(base)
  );
}

function isDisposableAncestorSegment(seg) {
  if (!seg) return false;
  const low = seg.toLowerCase();
  if (DISPOSABLE_ANCESTOR_NAMES.has(low)) return true;
  return DISPOSABLE_TEMP_PREFIX_RE.test(seg) || DISPOSABLE_TEMP_SUFFIX_RE.test(seg);
}

function collectRootPrefixes(dirs) {
  const realpath = fs.realpathSync.native || fs.realpathSync;
  const set = new Set();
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
  if (!isRemote && ownBrainDir && isUnderDir(resolvedPath, path.join(ownBrainDir, 'scratch'))) {
    return true;
  }
  const cleanTrimmed = cmp.replace(/\/+$/, '');
  let segSource = cleanTrimmed;
  if (!isRemote) {
    const homePrefixes = collectRootPrefixes([os.homedir()]);
    const tmpPrefixes = collectRootPrefixes([os.tmpdir()]);
    if (homePrefixes.includes(cleanTrimmed) || tmpPrefixes.includes(cleanTrimmed)) {
      return false;
    }
    const underHome = homePrefixes.some((p) => cleanTrimmed.startsWith(`${p}/`));
    if (
      !underHome &&
      (low.startsWith('/tmp/') ||
        low.startsWith('/private/tmp/') ||
        low.startsWith('/var/tmp/') ||
        low.startsWith('/dev/shm/'))
    ) {
      return true;
    }
    const rootPrefix = [...homePrefixes, ...tmpPrefixes]
      .sort((a, b) => b.length - a.length)
      .find((p) => cleanTrimmed.startsWith(`${p}/`));
    if (rootPrefix) {
      segSource = cleanTrimmed.slice(rootPrefix.length + 1);
    }
  } else if (
    low.startsWith('/tmp/') ||
    low.startsWith('/private/tmp/') ||
    low.startsWith('/var/tmp/') ||
    low.startsWith('/dev/shm/')
  ) {
    return true;
  }
  const base = path.posix.basename(cleanTrimmed);
  if (isDisposableBasename(base)) return true;
  const segs = segSource.split('/').filter(Boolean);
  if (segs.some(isDisposableAncestorSegment)) return true;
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

function isHighValueLocalRmTarget(rawTarget, absPath, { allowWeightFiles = false } = {}) {
  const raw = String(rawTarget || '').trim();
  const cmp = normPathCmp(absPath).replace(/\/+$/, '') || '/';
  const cmpLow = cmp.toLowerCase();
  const homeCmp = (normPathCmp(os.homedir()).replace(/\/+$/, '') || '/').toLowerCase();

  if (raw === '/' || raw === '~' || raw === '$HOME' || raw === '${HOME}' || cmp === '/' || cmpLow === homeCmp) {
    return true;
  }
  if (/^[a-z]:\/?$/i.test(cmp)) return true;
  if (cmpLow === `${homeCmp}/.ssh` || cmpLow.startsWith(`${homeCmp}/.ssh/`)) return true;
  if (
    cmpLow === `${homeCmp}/.gemini` ||
    cmpLow === `${homeCmp}/.gemini/antigravity` ||
    cmpLow === `${homeCmp}/.gemini/config` ||
    cmpLow === `${homeCmp}/library` ||
    cmpLow === `${homeCmp}/documents` ||
    cmpLow === `${homeCmp}/desktop`
  ) {
    return true;
  }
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
  if (hasHighValuePathComponent(cmp, raw, { allowWeightFiles })) return true;
  return false;
}

function isHighValueRemoteRmTarget(rawTarget, resolvedRemote, { allowWeightFiles = false } = {}) {
  const raw = String(rawTarget || '').trim();
  const clean = normPosixCmp(resolvedRemote || raw).replace(/\/+$/, '') || (raw.startsWith('/') ? '/' : '');
  const low = clean.toLowerCase();

  if (
    raw === '/' ||
    raw === '~' ||
    raw === '~/' ||
    raw === '$HOME' ||
    raw === '${HOME}' ||
    clean === '/' ||
    clean === '~'
  ) {
    return true;
  }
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
  if (s === '*' || s === '**') {
    return { normalizedRaw: s, useCwd: true };
  }
  if (/\/\*+(?:\.\*)?$/.test(s)) {
    const stripped = s.replace(/\/\*+(?:\.\*)?$/, '');
    return { normalizedRaw: stripped || '/', useCwd: false };
  }
  if (isRemote && s === '.') {
    return { normalizedRaw: currentDir || '.', useCwd: Boolean(currentDir) };
  }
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
  if (remoteCwd && remoteCwd.startsWith('/')) {
    return path.posix.resolve(remoteCwd, s);
  }
  return path.posix.normalize(s);
}

function parseRmTargets(cmdTokens, bin, currentDir, { isRemote = false, mktempVars = new Set() } = {}) {
  let recursive = false;
  let force = false;
  const targets = [];
  let afterDD = false;

  const pushTarget = (rawTok) => {
    const raw = String(rawTok || '').trim();
    if (!raw) return;

    // 1. Check mktemp-derived variables (`$TMPV`, `${TMPV}`, `${TMPV}/sub`)
    const mkMatch = raw.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(?:\/|$)/);
    if (mkMatch && mktempVars.has(mkMatch[1])) {
      targets.push({ raw, resolved: raw, disposable: true, bareUnresolved: false });
      return;
    }

    // 2. Bare unresolved `$VAR` with no slash -> allow (`"$BASE_CACHE"`, `"$out_path"`, `"$SMK"`)
    if (BARE_UNRESOLVED_VAR_RE.test(raw)) {
      targets.push({ raw, resolved: raw, disposable: false, bareUnresolved: true });
      return;
    }

    // 3. Unresolved `$VAR` mixed with slashes (`"$X"/*`, `$X/`, `${X}/foo`, `"$X/$Y"`):
    //    simulate empty expansion for unresolved vars (while preserving `$HOME`).
    let evalToken = raw;
    if (UNRESOLVED_VAR_REF_RE.test(evalToken)) {
      evalToken = evalToken.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, b, bare) => {
        const name = b || bare;
        return name === 'HOME' ? full : '';
      });
      if (!evalToken) {
        targets.push({ raw, resolved: '', disposable: false, bareUnresolved: true });
        return;
      }
      if (!evalToken.includes('/') && !isRemote) {
        targets.push({ raw, resolved: evalToken, disposable: false, bareUnresolved: true });
        return;
      }
    }

    const { normalizedRaw, useCwd } = stripTrailingGlob(evalToken, currentDir, isRemote);
    if (isRemote) {
      const resolved = useCwd ? currentDir || '.' : resolveRemoteTargetPath(normalizedRaw, currentDir);
      targets.push({ raw, resolved, disposable: false, bareUnresolved: false });
    } else {
      const resolved = useCwd ? currentDir : path.resolve(currentDir, expandHome(normalizedRaw));
      targets.push({ raw, resolved, disposable: false, bareUnresolved: false });
    }
  };

  for (let i = 1; i < cmdTokens.length; i += 1) {
    const tok = String(cmdTokens[i] || '');
    if (!tok) continue;

    if (!afterDD) {
      if (STANDALONE_REDIR_OP_RE.test(tok)) {
        i += 1;
        continue;
      }
      if (INLINE_REDIR_TOKEN_RE.test(tok)) {
        continue;
      }
      if (tok === '--') {
        afterDD = true;
        continue;
      }
      if (bin === 'remove-item' || bin === 'ri') {
        if (/^-recurse$/i.test(tok)) {
          recursive = true;
          continue;
        }
        if (/^-force$/i.test(tok)) {
          force = true;
          continue;
        }
        if (tok.startsWith('-')) continue;
      } else if (tok.startsWith('--')) {
        if (tok === '--recursive') recursive = true;
        else if (tok === '--force') force = true;
        continue;
      } else if (tok.startsWith('-') && tok.length > 1) {
        if (/[rR]/.test(tok)) recursive = true;
        if (/f/.test(tok)) force = true;
        continue;
      }
    }
    pushTarget(tok);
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
    if (tok === '--') {
      i += 1;
      break;
    }
    if (!tok.startsWith('-') || tok === '-') break;
    if (valueFlags.has(tok) && i + 1 < cmdTokens.length) {
      i += 2;
      continue;
    }
    i += 1;
  }
  const subcommand = String(cmdTokens[i] || '').toLowerCase();
  const subArgs = subcommand ? cmdTokens.slice(i + 1) : [];
  return { subcommand, subArgs };
}

function hasBalancedOuterParens(s) {
  if (!s.startsWith('(') || !s.endsWith(')')) return false;
  let depth = 0;
  let inBracket = false;
  let bracketStart = -1;
  let escaped = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inBracket) {
      if (ch === ']') {
        const afterOpen = i === bracketStart + 1 || (s[bracketStart + 1] === '^' && i === bracketStart + 2);
        if (!afterOpen) inBracket = false;
      }
      continue;
    }
    if (ch === '[') {
      inBracket = true;
      bracketStart = i;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i === s.length - 1;
    }
  }
  return false;
}

function splitTopLevelAlternation(pattern, depth = 0) {
  const raw = String(pattern || '').trim();
  if (!raw) return [''];
  if (depth >= 3) return [raw];
  const branches = [];
  let buf = '';
  let parenDepth = 0;
  let inBracket = false;
  let bracketStart = -1;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      buf += ch;
      escaped = true;
      continue;
    }
    if (inBracket) {
      buf += ch;
      if (ch === ']') {
        const afterOpen = i === bracketStart + 1 || (raw[bracketStart + 1] === '^' && i === bracketStart + 2);
        if (!afterOpen) inBracket = false;
      }
      continue;
    }
    if (ch === '[') {
      inBracket = true;
      bracketStart = i;
      buf += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      buf += ch;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      buf += ch;
      continue;
    }
    if (ch === '|' && parenDepth === 0) {
      branches.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  branches.push(buf);
  if (branches.length === 1) {
    const stripped = branches[0].trim().replace(/^(?:\^|\\b|\\<)+/, '').replace(/(?:\$|\\b|\\>)+$/, '');
    if (hasBalancedOuterParens(stripped)) {
      return splitTopLevelAlternation(stripped.slice(1, -1), depth + 1);
    }
  }
  return branches;
}

function stripOuterPkillAnchors(branch) {
  return String(branch || '')
    .trim()
    .replace(/^(?:\^|\\b|\\<)+/, '')
    .replace(/(?:\$|\\b|\\>)+$/, '');
}

function replaceSingleCharBrackets(s) {
  return String(s || '').replace(/\[([^\^\[\]\\])\]/g, '$1');
}

function normalizePkillBranch(branch) {
  return replaceSingleCharBrackets(stripOuterPkillAnchors(branch)).replace(/\\([./\-_:])/g, '$1');
}

function getLiteralDiscriminatorLength(branch) {
  const noAnchors = replaceSingleCharBrackets(stripOuterPkillAnchors(branch));
  const stripped = noAnchors
    .replace(/\\[sSwWdD][+*?]?/g, '')
    .replace(/\.\*|\.\+|\.\?/g, '')
    .replace(/\[[^\]]*\][+*?]?/g, '')
    .replace(/\{\d+(?:,\d*)?\}/g, '')
    .replace(/[+*?^$|()\\]/g, '')
    .replace(/\s+/g, '');
  return stripped.length;
}

function extractNonTrivialFragments(normalizedBranch) {
  return normalizedBranch
    .split(/(?:\.\*|\.\+|\.\?|\\s[+*?]?|\\S[+*?]?|\s+)+/)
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

function hasDynamicShellExpr(value) {
  const s = String(value || '');
  return s.includes('$') || s.includes('`');
}

function extractSshTarget(cmdTokens) {
  if (!Array.isArray(cmdTokens) || cmdTokens.length < 2) return '';
  let i = 1;
  let explicitUser = '';
  let explicitPort = '';
  let explicitJump = '';
  while (i < cmdTokens.length) {
    const tok = String(cmdTokens[i] || '');
    if (!tok) { i += 1; continue; }
    if (STANDALONE_REDIR_OP_RE.test(tok)) { i += 2; continue; }
    if (INLINE_REDIR_TOKEN_RE.test(tok)) { i += 1; continue; }
    if (tok === '--') { i += 1; break; }
    if (SSH_VALUE_FLAGS.has(tok)) {
      const val = String(cmdTokens[i + 1] || '');
      if (tok === '-l') explicitUser = val;
      else if (tok === '-p') explicitPort = val;
      else if (tok === '-J') explicitJump = val;
      i += 2;
      continue;
    }
    if (tok.startsWith('-') && tok.length > 2 && SSH_VALUE_FLAGS.has(tok.slice(0, 2))) {
      const flag = tok.slice(0, 2);
      const val = tok.slice(2);
      if (flag === '-l') explicitUser = val;
      else if (flag === '-p') explicitPort = val;
      else if (flag === '-J') explicitJump = val;
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) { i += 1; continue; }
    break;
  }
  const host = String(cmdTokens[i] || '').trim().toLowerCase();
  if (!host || hasDynamicShellExpr(host) || hasDynamicShellExpr(explicitUser) || hasDynamicShellExpr(explicitPort) || hasDynamicShellExpr(explicitJump)) {
    return '';
  }
  const userPrefix = explicitUser && !host.includes('@') ? `${explicitUser.toLowerCase()}@` : '';
  const portSuffix = explicitPort ? `:${explicitPort}` : '';
  const jumpPrefix = explicitJump ? `${explicitJump.toLowerCase()}->` : '';
  return `${jumpPrefix}${userPrefix}${host}${portSuffix}`;
}

function extractSshTargetFromText(segText, platform) {
  const cleaned = stripUnquotedGroupDelimiters(String(segText || ''));
  const rawTokens = tokenizeSegment(cleaned, null, platform);
  if (rawTokens.length === 0) return '';
  const { cmdTokens: wrapped } = parseCommandWrapper(rawTokens, platform);
  const cmdTokens = stripLeadingShellControlTokens(wrapped);
  if (cmdTokens.length === 0 || baseBinName(cmdTokens[0], platform) !== 'ssh') return '';
  return extractSshTarget(cmdTokens);
}

function combineRemoteHost(parentHost, target, parentIsRemote) {
  if (!target) return '';
  if (!parentIsRemote) return target;
  return parentHost ? `${parentHost}>${target}` : '';
}

function evaluateRemoteProcessKiller(bin, cmdTokens, inPipeline, { remoteKillMode = 'guarded', remoteHost = '' } = {}) {
  const isDedicated = remoteKillMode === 'dedicated';

  if (bin === 'kill') {
    const targets = [];
    let afterDD = false;
    let consumedSignal = false;
    let signalSpec = '';
    for (let i = 1; i < cmdTokens.length; i += 1) {
      const tok = String(cmdTokens[i] || '');
      if (!tok) continue;
      if (STANDALONE_REDIR_OP_RE.test(tok)) {
        i += 1;
        continue;
      }
      if (INLINE_REDIR_TOKEN_RE.test(tok)) continue;
      if (afterDD) {
        targets.push(tok);
        continue;
      }
      if (tok === '--') {
        afterDD = true;
        continue;
      }
      if ((tok === '-s' || tok === '--signal') && i + 1 < cmdTokens.length) {
        consumedSignal = true;
        signalSpec = String(cmdTokens[i + 1] || '');
        i += 1;
        continue;
      }
      if (tok.startsWith('--signal=')) {
        consumedSignal = true;
        signalSpec = tok.slice('--signal='.length);
        continue;
      }
      if (
        !consumedSignal &&
        tok.startsWith('-') &&
        (i + 1 < cmdTokens.length || inPipeline) &&
        /^-(?:[A-Za-z]+|\d+)$/.test(tok)
      ) {
        consumedSignal = true;
        signalSpec = tok.slice(1);
        continue;
      }
      targets.push(tok);
    }
    if (SAFE_SIGNAL_ZERO_RE.test(signalSpec.trim())) {
      return null;
    }
    if (targets.some((t) => CATASTROPHIC_KILL_TARGET_RE.test(String(t || '').trim()))) {
      return {
        ruleId: 't0_cluster_kill',
        decision: 'force_ask',
        reason: `[AGY Studio T0 Safety Guard] Remote \`kill\` targeting broadcast or system PID (${targets.join(' ')}) may affect critical processes. Confirm before approving.`,
      };
    }
    if (isDedicated) {
      return null;
    }
    if (inPipeline) {
      return {
        ruleId: 't0_cluster_kill',
        decision: 'force_ask',
        reason: `[AGY Studio T0 Safety Guard] Piped remote \`kill\` command (dynamic PID list) may terminate co-tenant processes. Verify target before approving.`,
      };
    }
    const hasUnsafeTarget = targets.some((t) => {
      const trimmed = String(t || '').trim();
      return EXPLICIT_NUMERIC_PGID_RE.test(trimmed) || !POSITIVE_INT_RE.test(trimmed);
    });
    if (hasUnsafeTarget) {
      return {
        ruleId: 't0_cluster_kill',
        decision: 'force_ask',
        reason: `[AGY Studio T0 Safety Guard] Remote \`kill\` with non-literal or process-group PID (${targets.join(' ')}) may hit shared jobs. Confirm before approving.`,
      };
    }
    return null;
  }

  if (bin === 'pkill') {
    const valueFlags = new Set(['-P', '--parent', '-u', '--euid', '-U', '--uid', '-g', '--pgroup', '-G', '--group', '-s', '--session', '-t', '--terminal', '-F', '--pidfile', '--signal']);
    let hasUserFlag = false;
    let hasParentDigitsOnly = false;
    let hasFullFlag = false;
    let hasForceNine = false;
    const patterns = [];

    for (let i = 1; i < cmdTokens.length; i += 1) {
      const tok = String(cmdTokens[i] || '');
      if (!tok) continue;
      if (STANDALONE_REDIR_OP_RE.test(tok)) {
        i += 1;
        continue;
      }
      if (INLINE_REDIR_TOKEN_RE.test(tok)) continue;
      if (tok === '--') {
        patterns.push(...cmdTokens.slice(i + 1));
        break;
      }
      if (tok === '-u' || tok === '-U' || tok === '--uid' || tok === '--euid') {
        hasUserFlag = true;
        i += 1;
        continue;
      }
      if (tok === '-P' || tok === '--parent') {
        const val = String(cmdTokens[i + 1] || '');
        if (POSITIVE_INT_LIST_RE.test(val)) hasParentDigitsOnly = true;
        i += 1;
        continue;
      }
      if (valueFlags.has(tok)) {
        i += 1;
        continue;
      }
      if (tok.startsWith('-')) {
        if (/f/.test(tok) || tok === '--full') hasFullFlag = true;
        if (/9|KILL/i.test(tok)) hasForceNine = true;
        continue;
      }
      patterns.push(tok);
    }

    if (hasUserFlag) {
      return {
        ruleId: 't0_cluster_kill',
        decision: 'force_ask',
        reason: `[AGY Studio T0 Safety Guard] User-scoped remote \`pkill -u\` may terminate unrelated sessions. Confirm before approving.`,
      };
    }
    if (hasParentDigitsOnly && patterns.length === 0 && !hasFullFlag) {
      return null;
    }
    if (patterns.some((p) => isCatastrophicPkillPattern(p)) || (hasForceNine && patterns.length === 0)) {
      return {
        ruleId: 't0_cluster_kill',
        decision: 'force_ask',
        reason: `[AGY Studio T0 Safety Guard] Broad or system-level remote \`pkill\` pattern (${patterns.join(' ') || 'broad'}) may terminate critical processes. Verify host and pattern before approving.`,
      };
    }
    if (!isDedicated && patterns.some((p) => isBroadPkillPattern(p))) {
      const sorted = [...new Set(patterns.map((p) => String(p || '').trim()).filter(Boolean))].sort();
      const consentScope =
        remoteHost && sorted.length > 0 && !sorted.some(hasDynamicShellExpr)
          ? `remote_pkill:${remoteHost}:pkill:${sorted.join(',')}`
          : undefined;
      return {
        ruleId: 't0_cluster_kill',
        decision: 'force_ask',
        reason: `[AGY Studio T0 Safety Guard] Broad remote \`pkill\` pattern (${patterns.join(' ') || 'broad'}) may kill co-tenant compute. Verify host and pattern before approving.`,
        ...(consentScope ? { consentScope } : {}),
      };
    }
    return null;
  }

  if (bin === 'killall') {
    let hasUser = false;
    const targets = [];
    for (let i = 1; i < cmdTokens.length; i += 1) {
      const tok = String(cmdTokens[i] || '');
      if (STANDALONE_REDIR_OP_RE.test(tok)) {
        i += 1;
        continue;
      }
      if (INLINE_REDIR_TOKEN_RE.test(tok)) continue;
      if (tok === '-u' || tok === '--user') {
        hasUser = true;
        i += 1;
        continue;
      }
      if (tok.startsWith('-')) continue;
      targets.push(tok);
    }
    if (hasUser || targets.some((p) => isCatastrophicPkillPattern(p))) {
      return {
        ruleId: 't0_cluster_kill',
        decision: 'force_ask',
        reason: `[AGY Studio T0 Safety Guard] Broad or system-level remote \`killall\` (${targets.join(' ') || '-u'}) may terminate critical processes. Confirm before approving.`,
      };
    }
    if (!isDedicated && targets.some((p) => isBroadPkillPattern(p))) {
      const sorted = [...new Set(targets.map((p) => String(p || '').trim()).filter(Boolean))].sort();
      const consentScope =
        remoteHost && sorted.length > 0 && !sorted.some(hasDynamicShellExpr)
          ? `remote_pkill:${remoteHost}:killall:${sorted.join(',')}`
          : undefined;
      return {
        ruleId: 't0_cluster_kill',
        decision: 'force_ask',
        reason: `[AGY Studio T0 Safety Guard] Broad remote \`killall\` (${targets.join(' ') || '-u'}) may kill co-tenant jobs. Confirm before approving.`,
        ...(consentScope ? { consentScope } : {}),
      };
    }
    return null;
  }

  if (bin === 'fuser') {
    const hasKill = cmdTokens.slice(1).some((t) => t === '--kill' || /^-[a-zA-Z]*k/.test(t));
    if (hasKill) {
      if (isDedicated) {
        const targets = [];
        let afterDD = false;
        let namespace = '';
        for (let i = 1; i < cmdTokens.length; i += 1) {
          const tok = String(cmdTokens[i] || '');
          if (!tok) continue;
          if (STANDALONE_REDIR_OP_RE.test(tok)) {
            i += 1;
            continue;
          }
          if (INLINE_REDIR_TOKEN_RE.test(tok)) continue;
          if (tok === '--') {
            afterDD = true;
            continue;
          }
          if (!afterDD) {
            if ((tok === '-n' || tok === '--namespace') && i + 1 < cmdTokens.length) {
              namespace = String(cmdTokens[i + 1] || '').toLowerCase();
              i += 1;
              continue;
            }
            if (tok.startsWith('--namespace=')) {
              namespace = tok.slice('--namespace='.length).toLowerCase();
              continue;
            }
            if (tok.startsWith('-')) continue;
          }
          targets.push(tok);
        }
        const isNetNs = namespace === 'tcp' || namespace === 'udp';
        if (
          targets.length > 0 &&
          targets.every(
            (t) =>
              DEDICATED_FUSER_DEV_RE.test(t) ||
              DEDICATED_FUSER_PORT_RE.test(t) ||
              (isNetNs && DEDICATED_FUSER_PLAIN_PORT_RE.test(t))
          )
        ) {
          return null;
        }
      }
      return {
        ruleId: 't0_cluster_kill',
        decision: 'force_ask',
        reason: `[AGY Studio T0 Safety Guard] Remote \`fuser -k\` will forcefully kill processes holding the target resource. Confirm before approving.`,
      };
    }
  }
  return null;
}

function extractRsyncDestTarget(cmdTokens, currentDir) {
  const positionals = [];
  let afterDD = false;
  for (let i = 1; i < cmdTokens.length; i += 1) {
    const tok = String(cmdTokens[i] || '');
    if (!tok) continue;
    if (STANDALONE_REDIR_OP_RE.test(tok)) {
      i += 1;
      continue;
    }
    if (INLINE_REDIR_TOKEN_RE.test(tok)) continue;
    if (!afterDD) {
      if (tok === '--') {
        afterDD = true;
        continue;
      }
      if (RSYNC_VALUE_FLAGS.has(tok) && i + 1 < cmdTokens.length) {
        i += 1;
        continue;
      }
      if (tok.startsWith('-')) continue;
    }
    positionals.push(tok);
  }
  if (positionals.length === 0) {
    return { rawDest: '', destPath: '', resolvedDest: '', unresolvedToRoot: false };
  }
  const rawDest = positionals[positionals.length - 1];
  const hostMatch = rawDest.match(/^[^/:\s]+:(.*)$/);
  const destPath = hostMatch ? hostMatch[1] || '~' : rawDest;
  let evalDest = destPath;
  let unresolvedToRoot = false;
  if (BARE_UNRESOLVED_VAR_RE.test(destPath) && destPath !== '$HOME' && destPath !== '${HOME}') {
    unresolvedToRoot = true;
  } else if (UNRESOLVED_VAR_REF_RE.test(destPath)) {
    evalDest = destPath.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, b, bare) => {
      const name = b || bare;
      return name === 'HOME' ? full : '';
    });
    if (!evalDest || evalDest === '/') unresolvedToRoot = true;
  }
  const { normalizedRaw, useCwd } = stripTrailingGlob(evalDest, currentDir, true);
  const resolvedDest = useCwd ? currentDir || '.' : resolveRemoteTargetPath(normalizedRaw, currentDir);
  return { rawDest, destPath, resolvedDest, unresolvedToRoot };
}

function evaluateJobSchedulerKill(bin, cmdTokens, scopeHost) {
  const valueFlags = bin === 'scancel' ? SCANCEL_VALUE_FLAGS : QDEL_VALUE_FLAGS;
  let hasBroadSelector = false;
  let clusterSpec = '';
  const targets = [];
  let afterDD = false;
  for (let i = 1; i < cmdTokens.length; i += 1) {
    const tok = String(cmdTokens[i] || '');
    if (!tok) continue;
    if (STANDALONE_REDIR_OP_RE.test(tok)) { i += 1; continue; }
    if (INLINE_REDIR_TOKEN_RE.test(tok)) continue;
    if (!afterDD) {
      if (tok === '--') { afterDD = true; continue; }
      const eqIdx = tok.startsWith('-') ? tok.indexOf('=') : -1;
      const flag = eqIdx > 0 ? tok.slice(0, eqIdx) : tok;
      if (bin === 'scancel' && SCANCEL_BROAD_FLAGS.has(flag)) {
        hasBroadSelector = true;
        if (eqIdx < 0 && flag !== '--me') i += 1;
        continue;
      }
      if (bin === 'qdel' && flag === '-u') {
        hasBroadSelector = true;
        if (eqIdx < 0) i += 1;
        continue;
      }
      if (bin === 'scancel' && (flag === '-M' || flag === '--clusters')) {
        clusterSpec = eqIdx > 0 ? tok.slice(eqIdx + 1) : String(cmdTokens[++i] || '');
        continue;
      }
      if (eqIdx < 0 && valueFlags.has(tok)) { i += 1; continue; }
      if (tok.startsWith('-')) continue;
    }
    targets.push(tok.trim());
  }
  const allConcrete =
    targets.length > 0 && targets.every((t) => !hasDynamicShellExpr(t) && CONCRETE_JOB_ID_RE.test(t));
  const hostKey =
    scopeHost && (!clusterSpec || !hasDynamicShellExpr(clusterSpec))
      ? clusterSpec
        ? `${scopeHost}@${clusterSpec.toLowerCase()}`
        : scopeHost
      : '';
  const consentScope =
    !hasBroadSelector && allConcrete && hostKey ? `${bin}:${hostKey}:${[...new Set(targets)].sort().join(',')}` : undefined;
  return {
    ruleId: 't0_cluster_kill',
    decision: 'force_ask',
    reason: `[AGY Studio T0 Safety Guard] Cluster job termination (\`${bin}\`) will kill active compute. Confirm target job ID before approving.`,
    ...(consentScope ? { consentScope } : {}),
  };
}

function evaluateKubectlKill(cmdTokens, scopeHost) {
  const valueFlags = new Set(['-n', '--namespace', '--context', '--kubeconfig', '--cluster', '--user', '-l', '--selector', '-f', '--filename', '-o', '--output']);
  const positional = [];
  let namespace = 'default';
  let allNamespaces = false;
  let contextName = '';
  let clusterName = '';
  let kubeconfig = '';
  let afterDD = false;
  for (let i = 1; i < cmdTokens.length; i += 1) {
    const tok = String(cmdTokens[i] || '');
    if (!tok) continue;
    if (STANDALONE_REDIR_OP_RE.test(tok)) { i += 1; continue; }
    if (INLINE_REDIR_TOKEN_RE.test(tok)) continue;
    if (!afterDD) {
      if (tok === '--') { afterDD = true; continue; }
      if (tok === '-A' || tok === '--all-namespaces' || tok === '--all-namespaces=true') {
        allNamespaces = true;
        continue;
      }
      if ((tok === '-n' || tok === '--namespace') && i + 1 < cmdTokens.length) {
        namespace = String(cmdTokens[++i] || '').trim();
        continue;
      }
      if (tok.startsWith('--namespace=')) { namespace = tok.slice('--namespace='.length).trim(); continue; }
      if (tok.startsWith('-n=')) { namespace = tok.slice(3).trim(); continue; }
      if (tok === '--context' && i + 1 < cmdTokens.length) { contextName = String(cmdTokens[++i] || '').trim(); continue; }
      if (tok.startsWith('--context=')) { contextName = tok.slice('--context='.length).trim(); continue; }
      if (tok === '--cluster' && i + 1 < cmdTokens.length) { clusterName = String(cmdTokens[++i] || '').trim(); continue; }
      if (tok.startsWith('--cluster=')) { clusterName = tok.slice('--cluster='.length).trim(); continue; }
      if (tok === '--kubeconfig' && i + 1 < cmdTokens.length) { kubeconfig = String(cmdTokens[++i] || '').trim(); continue; }
      if (tok.startsWith('--kubeconfig=')) { kubeconfig = tok.slice('--kubeconfig='.length).trim(); continue; }
      if (valueFlags.has(tok)) { i += 1; continue; }
      if (tok.startsWith('-')) continue;
    }
    positional.push(tok.toLowerCase());
  }
  const sub = positional[0] || '';
  const rawKind = (positional[1] || '').split('/')[0];
  const canonKind = KUBECTL_KIND_CANON[rawKind] || '';
  if (sub === 'delete' && canonKind) {
    const extraTarget = [contextName, clusterName, kubeconfig].filter(Boolean).join('|');
    const dynamicMeta = hasDynamicShellExpr(namespace) || hasDynamicShellExpr(extraTarget);
    const hostKey = scopeHost ? (extraTarget ? `${scopeHost}@${extraTarget.toLowerCase()}` : scopeHost) : '';
    const safeNs = (namespace || 'default').toLowerCase();
    const consentScope =
      !allNamespaces && !dynamicMeta && hostKey && canonKind !== 'namespace'
        ? `kubectl:delete:${hostKey}:${safeNs}:${canonKind}`
        : undefined;
    return {
      ruleId: 't0_cluster_kill',
      decision: 'force_ask',
      reason: `[AGY Studio T0 Safety Guard] \`kubectl delete ${rawKind}\` will terminate live cluster resources. Confirm target before approving.`,
      ...(consentScope ? { consentScope } : {}),
    };
  }
  return null;
}

function evaluateScopedScript(commandLine, initialCwd, payload, opts, { isRemote = false, depth = 0, remoteHost = '', consentHits = null } = {}) {
  if (!commandLine || typeof commandLine !== 'string' || depth > MAX_EVAL_DEPTH) return null;
  const platform = isRemote ? 'linux' : (opts.platform || process.platform);
  const parsed = stripAndExtractHeredocs(commandLine, platform);
  const scopeHost = isRemote ? remoteHost : 'local';
  const recordHit = (hit) => {
    if (!hit) return null;
    if (hit.consentScope && consentHits) {
      if (consentHits.length < 16) consentHits.push(hit);
      return null;
    }
    return hit;
  };

  const agRoot = resolveAgRoot(opts);
  const convDir = path.join(agRoot, 'conversations');
  const brainDir = path.join(agRoot, 'brain');
  const ownCid = String(payload?.conversationId || '').trim();
  const ownBrainDir = ownCid ? path.join(brainDir, path.basename(ownCid)) : '';

  const remoteKillMode = opts?.remoteKillMode === 'dedicated' ? 'dedicated' : 'guarded';
  const isDedicated = remoteKillMode === 'dedicated';
  const segments = splitShellSegmentsWithOps(parsed.sanitizedCommand, platform);
  const shellVars = new Map();
  const mktempVars = new Set();
  let currentDir = isRemote ? '' : path.resolve(expandHome(initialCwd) || process.cwd());
  let prevDir = currentDir;

  for (const seg of segments) {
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
          platform,
          expandTarget: (raw) => expandHome(raw),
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
        const nested = evaluateScopedScript(inlineShell, currentDir, payload, opts, { isRemote, depth: depth + 1, remoteHost, consentHits });
        if (nested) return nested;
      }
    }

    const bin = baseBinName(cmdTokens[0], platform);

    // 1. DeleteConversation RPC guard (local scope only; ignores rg/grep/cat/echo/git reads)
    if (!isRemote && HTTP_OR_SCRIPT_RUNNERS.has(bin) && DELETE_CONV_RPC_RE.test(cleaned)) {
      const count = countMentionedConversationIds(commandLine);
      const countLabel = count > 1 ? ` (${count} conversations detected)` : '';
      return {
        ruleId: 't0_delete_conversation',
        decision: 'force_ask',
        reason:
          `[AGY Studio T0 Safety Guard] Permanent \`DeleteConversation\` call${countLabel} cannot be undone. ` +
          `If the user only asked to "clean up" chats, DENY this call and use reversible archive (\`UpdateConversation\` with \`archived: true\`) instead. Approve only for explicit permanent deletion.`,
      };
    }

    // 2. Physical deletion (`rm -rf` / `shred`) — local catastrophic roots or remote catastrophic roots
    if (DELETE_BINS.has(bin)) {
      const { recursive, force, targets } = parseRmTargets(cmdTokens, bin, currentDir, { isRemote, mktempVars });
      for (const t of targets) {
        if (!isRemote) {
          if (
            !t.bareUnresolved &&
            !t.disposable &&
            (isUnderDir(t.resolved, convDir) ||
              (isUnderDir(t.resolved, brainDir) && (!ownBrainDir || !isUnderDir(t.resolved, ownBrainDir))))
          ) {
            return {
              ruleId: 't0_delete_conversation',
              decision: 'force_ask',
              reason:
                `[AGY Studio T0 Safety Guard] Deleting Antigravity conversation storage (${t.raw}) is irreversible. ` +
                `Prefer archiving conversations via \`UpdateConversation\` unless permanent deletion was explicitly requested.`,
            };
          }
        }
        if ((recursive && force) || bin === 'shred') {
          if (t.disposable || t.bareUnresolved) continue;
          if (isSafeDisposableRmPath(t.resolved, { isRemote, ownBrainDir })) continue;
          if (isRemote) {
            if (isHighValueRemoteRmTarget(t.raw, t.resolved, { allowWeightFiles: isDedicated })) {
              return {
                ruleId: 't0_cluster_kill',
                decision: 'force_ask',
                reason: `[AGY Studio T0 Safety Guard] Destructive remote recursive delete on high-value path '${t.raw}'. Verify host and target before approving.`,
              };
            }
          } else if (isHighValueLocalRmTarget(t.raw, t.resolved, { allowWeightFiles: isDedicated })) {
            return {
              ruleId: 't0_destructive_rm',
              decision: 'force_ask',
              reason: `[AGY Studio T0 Safety Guard] Irreversible recursive delete on high-value path '${t.raw}'. Verify target before approving.`,
            };
          }
        }
      }
    }

    // 3. Direct cluster job killers (`scancel`, `qdel`, `kubectl delete pod/job/...`)
    if (bin === 'scancel' || bin === 'qdel') {
      const jHit = recordHit(evaluateJobSchedulerKill(bin, cmdTokens, scopeHost));
      if (jHit) return jHit;
    }
    if (bin === 'kubectl') {
      const kHit = recordHit(evaluateKubectlKill(cmdTokens, scopeHost));
      if (kHit) return kHit;
    }

    // 4. Remote-only guards: broad kills, rsync --delete, destructive git reset/clean
    if (isRemote) {
      const killHit = recordHit(evaluateRemoteProcessKiller(bin, cmdTokens, inPipeline, { remoteKillMode, remoteHost }));
      if (killHit) return killHit;

      if (bin === 'rsync' && cmdTokens.slice(1).some((t) => /^--delete(?:-[a-z-]+)?$/i.test(t))) {
        const { destPath, resolvedDest, unresolvedToRoot } = extractRsyncDestTarget(cmdTokens, currentDir);
        const disposableDest = Boolean(resolvedDest && isSafeDisposableRmPath(resolvedDest, { isRemote: true }));
        if (!disposableDest) {
          const isUnsafeDest =
            !destPath ||
            destPath === '.' ||
            unresolvedToRoot ||
            isHighValueRemoteRmTarget(destPath, resolvedDest, { allowWeightFiles: true });
          if (!isDedicated || isUnsafeDest) {
            return {
              ruleId: 't0_cluster_kill',
              decision: 'force_ask',
              reason: `[AGY Studio T0 Safety Guard] Remote \`rsync --delete\` removes destination files not present in source. Verify target before approving.`,
            };
          }
        }
      }

      if (!isDedicated && isGitBinary(cmdTokens[0], platform)) {
        const { subcommand, subArgs } = extractGitSubcommandAndArgs(cmdTokens);
        if (subcommand === 'reset' && subArgs.includes('--hard')) {
          const refs = subArgs.filter((a) => !a.startsWith('-'));
          if (!refs.some((r) => SAFE_RESET_REF_RE.test(r))) {
            return {
              ruleId: 't0_cluster_kill',
              decision: 'force_ask',
              reason: `[AGY Studio T0 Safety Guard] Remote \`git reset --hard\` (non-upstream sync) discards uncommitted changes. Confirm before approving.`,
            };
          }
        }
        if (subcommand === 'clean') {
          let hasF = false;
          let hasD = false;
          const pathspecs = [];
          let afterDD = false;
          for (const a of subArgs) {
            if (afterDD) {
              pathspecs.push(a);
              continue;
            }
            if (a === '--') {
              afterDD = true;
              continue;
            }
            if (a.startsWith('--')) {
              if (a === '--force') hasF = true;
              continue;
            }
            if (a.startsWith('-')) {
              if (/f/.test(a)) hasF = true;
              if (/d/.test(a)) hasD = true;
              continue;
            }
            pathspecs.push(a);
          }
          if (hasF && hasD) {
            const allDisposable =
              pathspecs.length > 0 && pathspecs.every((p) => isDisposableBasename(path.posix.basename(p.replace(/\/+$/, ''))));
            if (!allDisposable) {
              return {
                ruleId: 't0_cluster_kill',
                decision: 'force_ask',
                reason: `[AGY Studio T0 Safety Guard] Remote \`git clean -fd\` removes untracked files irreversibly. Confirm before approving.`,
              };
            }
          }
        }
      }
    }

    // 5. SSH inline remote invocation (`ssh host 'cmd'` or jump `ssh` inside remote script)
    if (bin === 'ssh' && depth < MAX_EVAL_DEPTH) {
      const inlineRemote = extractSshRemoteCommand(cmdTokens, platform);
      if (inlineRemote) {
        const nextHost = combineRemoteHost(remoteHost, extractSshTarget(cmdTokens), isRemote);
        const sshHit = evaluateScopedScript(inlineRemote, '', payload, opts, { isRemote: true, depth: depth + 1, remoteHost: nextHost, consentHits });
        if (sshHit) return sshHit;
      }
    }
  }

  // Evaluate command substitutions extracted from unquoted file-write heredocs in current scope
  for (const sub of parsed.inlineSubstitutions) {
    const subHit = evaluateScopedScript(sub, currentDir, payload, opts, { isRemote, depth: depth + 1, remoteHost, consentHits });
    if (subHit) return subHit;
  }

  // Evaluate SSH heredoc bodies in remote scope (plus local `$(...)` if outer heredoc was unquoted)
  for (const sshEntry of parsed.sshBodies) {
    if (!isRemote && !sshEntry.quoted) {
      const localSubs = extractCommandSubstitutions(sshEntry.body, platform);
      for (const sub of localSubs) {
        const subsHit = evaluateScopedScript(sub, currentDir, payload, opts, { isRemote: false, depth: depth + 1, remoteHost: '', consentHits });
        if (subsHit) return subsHit;
      }
    }
    let sshTarget = extractSshTargetFromText(sshEntry.headerText, platform);
    if (!sshTarget) {
      const hIdx = segments.findIndex((s) => s.text === sshEntry.headerText);
      if (hIdx >= 0 && hIdx + 1 < segments.length) {
        sshTarget = extractSshTargetFromText(segments[hIdx + 1].text, platform);
      }
    }
    const nextHost = combineRemoteHost(remoteHost, sshTarget, isRemote);
    const remoteHit = evaluateScopedScript(sshEntry.body, '', payload, opts, { isRemote: true, depth: depth + 1, remoteHost: nextHost, consentHits });
    if (remoteHit) return remoteHit;
  }

  return null;
}

export function evaluateT0CommandGuards(commandLine, initialCwd, payload = {}, opts = {}, depth = 0) {
  const consentHits = [];
  const hardHit = evaluateScopedScript(commandLine, initialCwd, payload, opts, { isRemote: false, depth, remoteHost: '', consentHits });
  if (hardHit) return hardHit;
  if (consentHits.length === 0) return null;
  const uniqueScopes = [...new Set(consentHits.map((h) => h.consentScope).filter(Boolean))];
  if (uniqueScopes.length <= 1) return consentHits[0];
  const { consentScope: _single, ...baseHit } = consentHits[0];
  return { ...baseHit, consentScopes: uniqueScopes };
}

function resolveT0ConsentFile(stateDir, cid) {
  const safeCid = String(cid || '').trim();
  if (!SAFE_CID_RE.test(safeCid)) return '';
  const dir = path.resolve(
    stateDir || process.env.ANTI_CLAUDE_STATE_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude')
  );
  return path.join(dir, 't0-guard-consent', `${safeCid}.json`);
}

export function hasValidT0Consent(stateDir, cid, consentScope, now = Date.now()) {
  try {
    const scope = String(consentScope || '').trim();
    if (!scope) return false;
    const file = resolveT0ConsentFile(stateDir, cid);
    if (!file || !fs.existsSync(file)) return false;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = parsed?.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries) ? parsed.entries : null;
    if (!entries || !Object.prototype.hasOwnProperty.call(entries, scope)) return false;
    const approvedAt = Number(entries[scope]);
    if (!(approvedAt > 0)) return false;
    const tsNow = Number(now) > 0 ? Number(now) : Date.now();
    const age = tsNow - approvedAt;
    return age >= -T0_CONSENT_SKEW_MS && age <= T0_CONSENT_TTL_MS;
  } catch {
    return false;
  }
}

export function recordT0Consent(stateDir, cid, consentScope, now = Date.now()) {
  try {
    const scope = String(consentScope || '').trim().slice(0, 256);
    if (!scope) return { ok: false, reason: 'empty_scope' };
    const file = resolveT0ConsentFile(stateDir, cid);
    if (!file) return { ok: false, reason: 'invalid_cid' };
    const tsNow = Number(now) > 0 ? Number(now) : Date.now();
    const fresh = [];
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const entries = parsed?.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries) ? parsed.entries : {};
        for (const [k, rawTs] of Object.entries(entries)) {
          if (!k || k === scope) continue;
          const ts = Number(rawTs);
          const age = tsNow - ts;
          if (ts > 0 && age >= -T0_CONSENT_SKEW_MS && age <= T0_CONSENT_TTL_MS) fresh.push([k, ts]);
        }
      }
    } catch {}
    fresh.push([scope, tsNow]);
    fresh.sort((a, b) => b[1] - a[1]);
    const bounded = {};
    for (const [k, ts] of fresh.slice(0, T0_CONSENT_MAX_ENTRIES)) bounded[k] = ts;
    writeAtomicUtf8(file, `${JSON.stringify({ schema: 1, cid: String(cid).trim(), updatedAt: tsNow, entries: bounded }, null, 2)}\n`);
    return { ok: true, file, scope, approvedAt: tsNow, count: Object.keys(bounded).length };
  } catch {
    return { ok: false };
  }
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
    let events = [];
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Array.isArray(parsed?.events)) events = parsed.events;
      }
    } catch {}
    const now = Number(event.ts) > 0 ? Number(event.ts) : Date.now();
    const cid = String(event.cid || '').slice(0, 64);
    const entry = {
      ts: now,
      cid,
      ruleId: String(event.ruleId || 'force_ask').slice(0, 64),
      tool: String(event.tool || '').slice(0, 32),
      repo: String(event.repo || '').slice(0, 120),
    };
    const next = [...events, entry].slice(-FATIGUE_EVENTS_MAX);
    writeAtomicUtf8(file, `${JSON.stringify({ schema: 1, updatedAt: now, events: next }, null, 2)}\n`);
    const cutoff = now - FATIGUE_WINDOW_MS;
    const count1h = cid ? next.filter((e) => e.cid === cid && Number(e.ts || 0) >= cutoff).length : 0;
    return { ok: true, count1h, fatigueAlert: count1h > 1 };
  } catch {
    return { ok: false, count1h: 0, fatigueAlert: false };
  }
}
