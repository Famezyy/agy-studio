/**
 * Single-Arbiter Hard-Problem Escalation Ladder for `maga-opus-gate`.
 *
 * State machine (within an active episode):
 * - Failures 1..2: silent (no interruption)
 * - Rung 1 (3x same errorSig, OR 3x failures in same unwrapped cmdFamily within 15m, OR 3x edit(X)->run->fail loop):
 *   queue one-shot `PreInvocation` subagent offload hint (`runner` / `scout` / `verifier`, explicit execution license)
 * - Rung 2 (>= Rung1+2 or >= 5 same-signature fallback): emit `debug` proposal with `recommendBoost: true`
 * - Benign read-only inspection commands (including unwrapped `ssh:ls`, `ssh:npu-smi`, `ps`, ...) preserve counts
 * - Matching unwrapped command-family success (or unprefixed test-suite pass / clearGateState) resolves the episode
 */
import fs from 'node:fs';
import {
  MAX_UNWRAP_DEPTH, extractBinBase, inlineShellCommand, remoteExecCommand,
  splitPipelineStages, splitTopStatements, stripShellWrappers, tokenizeSimpleShell,
} from './core.gen.mjs';
export { extractRemoteSubcommands, splitTopStatements, tokenizeSimpleShell } from './core.gen.mjs';
import { matchesLongRunning, sanitizePromptText, sha1Short } from './git-landing.mjs';

const MAX_TRACKED_SIGNATURES = 12;
const MAX_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const EPISODE_WINDOW_MS = 15 * 60 * 1000;
const IN_FLIGHT_STATUSES = new Set(['RUNNING', 'PENDING', 'WAITING']);
const ERROR_SIGNAL_RE = /\b(?:error|err_[a-z0-9_]+|fail(?:ed|ure)?|assertionerror|typeerror|syntaxerror|referenceerror|exception|fatal|panic|traceback)\b/i;
const NODE_WARNING_LINE_RE = /^\(node:\d+\)\s+(?:\[[A-Z0-9_]+\]\s+)?(?:ExperimentalWarning|DeprecationWarning|Warning):/i;
const NODE_TRACE_WARNING_LINE_RE = /^\(Use\s+[`']?node\s+--trace-(?:warnings|deprecation)\b/i;
const RUN_META_LINE_RE = /^(?:Created At:|Completed At:|Command exited with code \d+\.)/i;

const PLAN_EDIT_PATH_RE =
  /(?:^|[\\/])(?:implementation_plan|plan|design|architecture|rfc|spec)(?:[._-][^\\/]*)?\.md$/i;
const FILE_EDIT_TOOLS_SET = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const BENIGN_READONLY_FAMILIES = new Set([
  'ls',
  'dir',
  'pwd',
  'echo',
  'printf',
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'wc',
  'stat',
  'du',
  'df',
  'which',
  'where',
  'command',
  'type',
  'find',
  'fd',
  'rg',
  'grep',
  'ag',
  'diff',
  'ps',
  'pgrep',
  'nvidia-smi',
  'npu-smi',
  'top',
  'free',
  'uptime',
  'uname',
  'hostname',
  'date',
  'env',
  'printenv',
  'git status',
  'git diff',
  'git log',
  'git show',
  'git branch',
  'git rev-parse',
  'git ls-files',
]);

const TEST_RUNNER_FAMILIES = new Set([
  'node --test',
  'npm test',
  'pnpm test',
  'yarn test',
  'pytest',
  'cargo test',
  'go test',
  'vitest',
  'jest',
  'mocha',
]);

const SETUP_ONLY_BINS = new Set(['cd', 'pushd', 'popd', 'export', 'unset', 'set', 'source', '.', 'true', ':']);
const PYTHON_VALUE_FLAGS = new Set(['-W', '-X', '--check-hash-based-pycs']);
const NODE_VALUE_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--env-file', '-C', '--conditions']);

function extractScriptBasename(tokens, valueFlags, scriptRe) {
  for (let i = 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === '--') {
      const next = tokens[i + 1] || '';
      const base = next.split(/[\\/]/).pop().toLowerCase();
      return scriptRe.test(base) ? base : '';
    }
    if (t === '-e' || t === '--eval' || t === '-p' || t === '--print' || t === '-c') return '';
    if (t.startsWith('-')) {
      if (!t.includes('=') && valueFlags.has(t) && i + 1 < tokens.length) i += 1;
      continue;
    }
    const base = t.split(/[\\/]/).pop().toLowerCase();
    return scriptRe.test(base) ? base : '';
  }
  return '';
}

function normalizeBaseFamily(tokens) {
  if (!tokens.length) return '';
  let bin = extractBinBase(tokens[0]);
  if (!bin) return '';
  if (/^python3?(?:\.\d+)?$/.test(bin)) bin = 'python';
  const t1 = (tokens[1] || '').toLowerCase();
  const t2 = (tokens[2] || '').toLowerCase();
  if (bin === 'node') {
    if (tokens.slice(1, 4).some((t) => t === '--test')) return 'node --test';
    const script = extractScriptBasename(tokens, NODE_VALUE_FLAGS, /\.(?:m?js|cjs|mts|ts)$/);
    return script ? `node:${script}` : 'node';
  }
  if ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn') && (t1 === 'test' || t1 === 't' || (t1 === 'run' && /^test/.test(t2)))) {
    return t1 === 'run' && t2 ? `${bin} ${t2}` : `${bin} test`;
  }
  if (bin === 'python') {
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (t === '-m' && typeof tokens[i + 1] === 'string') {
        const mod = tokens[i + 1].toLowerCase();
        return mod === 'pytest' || mod === 'py.test' ? 'pytest' : `python:${mod}`;
      }
      if (t === '-c') return 'python';
      if (t.startsWith('-')) {
        if (!t.includes('=') && PYTHON_VALUE_FLAGS.has(t) && i + 1 < tokens.length) i += 1;
        continue;
      }
      const script = t.split(/[\\/]/).pop().toLowerCase();
      return /\.py$/.test(script) ? `python:${script}` : 'python';
    }
    return 'python';
  }
  if (bin === 'pytest' || bin === 'py.test') return 'pytest';
  if (bin === 'cargo' && t1 === 'test') return 'cargo test';
  if (bin === 'go' && t1 === 'test') return 'go test';
  if (bin === 'git' && t1) return `git ${t1}`;
  if (bin === 'npx' && t1) return t1;
  if (bin === 'sh' || bin === 'bash' || bin === 'zsh') {
    const script = extractScriptBasename(tokens, new Set(), /\.(?:sh|bash|zsh)$/);
    return script ? `sh:${script}` : bin;
  }
  return bin;
}

export function stripWrapperPrefixes(fam) {
  return String(fam || '').replace(/^(?:(?:ssh|docker|launcher):)+/, '');
}

function resolveStatementFamily(tokens, depth, repoPolicy) {
  if (!tokens.length) return '';
  const bin = extractBinBase(tokens[0]);
  if (!bin || SETUP_ONLY_BINS.has(bin)) return '';
  if (depth < MAX_UNWRAP_DEPTH) {
    if (bin === 'ssh') {
      const remoteCmd = remoteExecCommand(tokens);
      if (remoteCmd.trim()) {
        const inner = extractCmdFamily(remoteCmd, depth + 1, repoPolicy);
        if (inner) return `ssh:${inner}`;
      }
      return 'ssh';
    }
    if (bin === 'docker' && (tokens[1] || '').toLowerCase() === 'exec') {
      const innerCmd = remoteExecCommand(tokens, { docker: true });
      if (innerCmd.trim()) {
        const inner = extractCmdFamily(innerCmd, depth + 1, repoPolicy);
        if (inner) return `docker:${inner}`;
      }
      return 'docker';
    }
    const launcherSeparator = tokens.indexOf('--');
    if (launcherSeparator > 0 && matchesLongRunning(tokens.slice(0, launcherSeparator).join(' '), repoPolicy)) {
      const command = tokens.slice(launcherSeparator + 1).join(' ');
      const inner = extractCmdFamily(command, depth + 1, repoPolicy);
      if (inner) return `launcher:${inner}`;
    }
    const inlineShell = inlineShellCommand(tokens);
    if (inlineShell.trim()) {
      const inner = extractCmdFamily(inlineShell, depth + 1, repoPolicy);
      if (inner) return inner;
    }
  }
  return normalizeBaseFamily(tokens);
}

export function extractCmdFamily(cmdLine, depth = 0, repoPolicy) {
  const src = String(cmdLine || '').trim();
  if (!src) return '';

  const statements = splitTopStatements(src);
  let lastPrimary = '';
  let firstBenign = '';
  let setupFallback = '';

  for (const stmt of statements) {
    const firstStage = splitPipelineStages(stmt)[0] || '';
    const rawTokens = tokenizeSimpleShell(firstStage);
    const tokens = stripShellWrappers(rawTokens);
    if (!tokens.length) continue;

    const bin = extractBinBase(tokens[0]);
    if (!bin) continue;
    if (SETUP_ONLY_BINS.has(bin)) {
      if (!setupFallback) setupFallback = bin;
      continue;
    }

    const fam = resolveStatementFamily(tokens, depth, repoPolicy);
    if (!fam) continue;
    if (BENIGN_READONLY_FAMILIES.has(stripWrapperPrefixes(fam))) {
      if (!firstBenign) firstBenign = fam;
    } else {
      lastPrimary = fam;
    }
  }
  return lastPrimary || firstBenign || setupFallback;
}

export function isBenignReadOnlyCommand(cmdLine) {
  const fam = extractCmdFamily(cmdLine);
  if (!fam) return false;
  return BENIGN_READONLY_FAMILIES.has(stripWrapperPrefixes(fam));
}

export function selectPrimaryErrorLine(errText, fallbackLine = 'command failed') {
  const lines = String(errText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !RUN_META_LINE_RE.test(l) &&
        !NODE_WARNING_LINE_RE.test(l) &&
        !NODE_TRACE_WARNING_LINE_RE.test(l)
    );
  if (!lines.length) return fallbackLine;
  return lines.find((l) => ERROR_SIGNAL_RE.test(l)) || lines[0];
}

export function normalizeErrorSignature(errText, cmdLine = '', repoPolicy) {
  const cmdFamily = extractCmdFamily(cmdLine, 0, repoPolicy);
  const firstLine = selectPrimaryErrorLine(errText);
  const sigLabel = sanitizePromptText(firstLine, 160) || 'command failed';
  const core = sigLabel
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?/gi, 'TS')
    .replace(/:\d+(?::\d+)?/g, ':N')
    .replace(/\bline\s+\d+\b/gi, 'line N')
    .replace(/\b0x[0-9a-f]+\b/gi, '0xHEX')
    .replace(/\b\d+ms\b/gi, 'Nms')
    .replace(/\b\d+\b/g, 'N')
    .replace(/\s+/g, ' ')
    .trim();
  const sigHash = sha1Short(`${cmdFamily}|${core}`);
  return { sigHash, sigLabel, cmdFamily };
}

function normalizeEditRunFail(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    pendingFile: String(src.pendingFile || '').slice(0, 220),
    activeFile: String(src.activeFile || '').slice(0, 220),
    runFamily: String(src.runFamily || '').slice(0, 64),
    count: Math.max(0, Math.floor(Number(src.count) || 0)),
    firstAt: Number(src.firstAt) || 0,
    lastAt: Number(src.lastAt) || 0,
    rung1Injected: Boolean(src.rung1Injected),
  };
}

export function ensureEscalationState(conv) {
  const src = conv?.escalation && typeof conv.escalation === 'object' ? conv.escalation : {};
  const rawCounts = src.errorCounts && typeof src.errorCounts === 'object' && !Array.isArray(src.errorCounts)
    ? src.errorCounts
    : {};
  const errorCounts = {};
  const entries = Object.entries(rawCounts)
    .filter(([k, v]) => k && v && typeof v === 'object' && Number(v.count) > 0)
    .sort((a, b) => Number(b[1].lastAt || 0) - Number(a[1].lastAt || 0))
    .slice(0, MAX_TRACKED_SIGNATURES);
  for (const [k, v] of entries) {
    errorCounts[k] = {
      sigHash: k,
      sigLabel: sanitizePromptText(v.sigLabel || '', 160),
      cmdFamily: String(v.cmdFamily || '').slice(0, 64),
      count: Math.max(0, Math.floor(Number(v.count) || 0)),
      rung1Injected: Boolean(v.rung1Injected),
      rung1AtCount: Math.max(0, Math.floor(Number(v.rung1AtCount) || 0)),
      rung2Emitted: Boolean(v.rung2Emitted),
      rung2DiffHash: String(v.rung2DiffHash || ''),
      lastAt: Number(v.lastAt) || 0,
    };
  }

  const rawEpisodes = src.familyEpisodes && typeof src.familyEpisodes === 'object' && !Array.isArray(src.familyEpisodes)
    ? src.familyEpisodes
    : {};
  const familyEpisodes = {};
  for (const [famKey, ep] of Object.entries(rawEpisodes)
    .filter(([k, v]) => k && v && typeof v === 'object' && Number(v.count) > 0)
    .sort((a, b) => Number(b[1].lastAt || 0) - Number(a[1].lastAt || 0))
    .slice(0, MAX_TRACKED_SIGNATURES)) {
    familyEpisodes[famKey] = {
      cmdFamily: String(ep.cmdFamily || famKey).slice(0, 64),
      count: Math.max(0, Math.floor(Number(ep.count) || 0)),
      firstAt: Number(ep.firstAt) || Number(ep.lastAt) || 0,
      lastAt: Number(ep.lastAt) || 0,
      rung1Injected: Boolean(ep.rung1Injected),
      lastSigLabel: sanitizePromptText(ep.lastSigLabel || '', 160),
    };
  }

  const pendingHintSig = typeof src.pendingHintSig === 'string' && errorCounts[src.pendingHintSig] ? src.pendingHintSig : '';
  const rawHintKind = String(src.pendingHintKind || '');
  const pendingHintKind =
    pendingHintSig
      ? 'sig'
      : rawHintKind === 'episode' || rawHintKind === 'edit_loop'
        ? rawHintKind
        : '';
  const rawMeta = src.pendingHintMeta && typeof src.pendingHintMeta === 'object' ? src.pendingHintMeta : {};
  const pendingHintMeta = pendingHintKind
    ? {
        count: Math.max(0, Math.floor(Number(rawMeta.count) || 0)),
        label: sanitizePromptText(rawMeta.label || '', 160),
        cmdFamily: String(rawMeta.cmdFamily || '').slice(0, 64),
        file: sanitizePromptText(String(rawMeta.file || '').slice(-160), 160),
      }
    : { count: 0, label: '', cmdFamily: '', file: '' };

  const escalation = {
    errorCounts,
    familyEpisodes,
    editRunFail: normalizeEditRunFail(src.editRunFail),
    pendingHintSig,
    pendingHintKind,
    pendingHintMeta,
    lastClearedAt: Number(src.lastClearedAt) || 0,
    lastTranscriptStepIdx: Number.isInteger(src.lastTranscriptStepIdx) ? src.lastTranscriptStepIdx : -1,
  };
  if (conv && typeof conv === 'object') conv.escalation = escalation;
  return escalation;
}

export function recordFileEditForEscalation(conv, filePath, { now = Date.now(), isPlan = false } = {}) {
  if (!conv || typeof conv !== 'object' || isPlan) return;
  const raw = String(filePath || '').trim().replace(/\\/g, '/');
  if (!raw || PLAN_EDIT_PATH_RE.test(raw)) return;
  const st = ensureEscalationState(conv);
  st.editRunFail.pendingFile = sanitizePromptText(raw.length > 200 ? raw.slice(-200) : raw, 220);
  if (!st.editRunFail.lastAt) st.editRunFail.lastAt = now;
}

export function recordCommandFailure(conv, { errText = '', cmdLine = '', now = Date.now(), episodeOnly = false, repoPolicy } = {}) {
  const st = ensureEscalationState(conv);
  const { sigHash, sigLabel, cmdFamily } = normalizeErrorSignature(errText, cmdLine, repoPolicy);
  const isBenign = Boolean(cmdFamily && BENIGN_READONLY_FAMILIES.has(stripWrapperPrefixes(cmdFamily)));

  let ep = null;
  if (cmdFamily && !isBenign) {
    const prevEp = st.familyEpisodes[cmdFamily];
    const withinWindow = prevEp && now - (prevEp.firstAt || prevEp.lastAt || 0) <= EPISODE_WINDOW_MS;
    ep = withinWindow
      ? { ...prevEp, count: prevEp.count + 1, lastAt: now, lastSigLabel: sigLabel }
      : { cmdFamily, count: 1, firstAt: now, lastAt: now, rung1Injected: false, lastSigLabel: sigLabel };
    st.familyEpisodes[cmdFamily] = ep;
  }

  if (episodeOnly) {
    if (!st.pendingHintSig && !st.pendingHintKind && ep && ep.count >= 3 && !ep.rung1Injected) {
      st.pendingHintKind = 'episode';
      st.pendingHintMeta = { count: ep.count, label: sigLabel, cmdFamily, file: '' };
      return { rung: 1, sigHash, sigLabel, cmdFamily, count: ep.count, emitProposal: false, diffHash: '' };
    }
    return { rung: 0, sigHash, sigLabel, cmdFamily, count: ep?.count || 0, emitProposal: false, diffHash: '' };
  }

  conv.consecutiveErrors = Math.max(0, Number(conv.consecutiveErrors) || 0) + 1;
  conv.lastErrorSig = sigLabel;

  const prev = st.errorCounts[sigHash];
  st.errorCounts[sigHash] = prev
    ? { ...prev, sigLabel, cmdFamily: cmdFamily || prev.cmdFamily, count: prev.count + 1, lastAt: now }
    : {
        sigHash,
        sigLabel,
        cmdFamily,
        count: 1,
        rung1Injected: false,
        rung1AtCount: 0,
        rung2Emitted: false,
        rung2DiffHash: '',
        lastAt: now,
      };
  const refreshed = ensureEscalationState(conv);
  const cur = refreshed.errorCounts[sigHash];

  const erf = refreshed.editRunFail;
  if (erf.pendingFile && !isBenign) {
    const editedFile = erf.pendingFile;
    erf.pendingFile = '';
    const sameFile = erf.activeFile === editedFile && now - (erf.firstAt || erf.lastAt || 0) <= EPISODE_WINDOW_MS;
    if (sameFile) {
      erf.count += 1;
      erf.lastAt = now;
      if (cmdFamily) erf.runFamily = cmdFamily;
    } else {
      erf.activeFile = editedFile;
      erf.runFamily = cmdFamily || '';
      erf.count = 1;
      erf.firstAt = now;
      erf.lastAt = now;
      erf.rung1Injected = false;
    }
  }

  if (cur.count >= 3 && !cur.rung1Injected && !cur.rung1AtCount) {
    cur.rung1AtCount = cur.count;
    refreshed.pendingHintSig = sigHash;
    refreshed.pendingHintKind = 'sig';
    refreshed.pendingHintMeta = { count: cur.count, label: sigLabel, cmdFamily, file: '' };
    if (ep) ep.rung1Injected = true;
    return { rung: 1, sigHash, sigLabel, cmdFamily, count: cur.count, emitProposal: false, diffHash: '' };
  }

  const rung2Threshold = cur.rung1Injected ? Math.max(5, (cur.rung1AtCount || 3) + 2) : 5;
  if (!cur.rung2Emitted && cur.count >= rung2Threshold) {
    const diffHash = sha1Short(`debug:${sigHash}:r2`);
    cur.rung2Emitted = true;
    cur.rung2DiffHash = diffHash;
    if (refreshed.pendingHintSig === sigHash) {
      refreshed.pendingHintSig = '';
      refreshed.pendingHintKind = '';
      refreshed.pendingHintMeta = { count: 0, label: '', cmdFamily: '', file: '' };
    }
    return { rung: 2, sigHash, sigLabel, cmdFamily, count: cur.count, emitProposal: true, diffHash };
  }

  if (!refreshed.pendingHintSig && !refreshed.pendingHintKind && !isBenign) {
    if (erf.count >= 3 && !erf.rung1Injected && erf.activeFile) {
      refreshed.pendingHintKind = 'edit_loop';
      refreshed.pendingHintMeta = { count: erf.count, label: sigLabel, cmdFamily, file: erf.activeFile };
      return { rung: 1, sigHash, sigLabel, cmdFamily, count: erf.count, emitProposal: false, diffHash: '' };
    }
    if (ep && ep.count >= 3 && !ep.rung1Injected) {
      refreshed.pendingHintKind = 'episode';
      refreshed.pendingHintMeta = { count: ep.count, label: sigLabel, cmdFamily, file: '' };
      return { rung: 1, sigHash, sigLabel, cmdFamily, count: ep.count, emitProposal: false, diffHash: '' };
    }
  }

  return { rung: 0, sigHash, sigLabel, cmdFamily, count: cur.count, emitProposal: false, diffHash: cur.rung2DiffHash || '' };
}

export function recordCommandSuccess(conv, { cmdLine = '', now = Date.now(), repoPolicy } = {}) {
  const esc = ensureEscalationState(conv);
  conv.consecutiveErrors = 0;
  conv.lastErrorSig = '';

  if (isBenignReadOnlyCommand(cmdLine)) {
    const remainingRung2 = Object.values(esc.errorCounts).some((e) => e.rung2Emitted);
    return { preserved: true, shouldDismissDebug: false, hasActiveRung2: remainingRung2 };
  }

  const fam = extractCmdFamily(cmdLine, 0, repoPolicy);

  if (!fam || TEST_RUNNER_FAMILIES.has(fam)) {
    esc.errorCounts = {};
    esc.familyEpisodes = {};
    esc.editRunFail = normalizeEditRunFail(null);
    esc.pendingHintSig = '';
    esc.pendingHintKind = '';
    esc.pendingHintMeta = { count: 0, label: '', cmdFamily: '', file: '' };
    esc.lastClearedAt = now;
    return { preserved: false, shouldDismissDebug: true, hasActiveRung2: false };
  }

  const matchesEditLoopRun =
    (esc.editRunFail.runFamily && fam === esc.editRunFail.runFamily) ||
    (esc.editRunFail.count > 0 && !esc.editRunFail.runFamily);
  if (matchesEditLoopRun) {
    esc.editRunFail = normalizeEditRunFail(null);
    if (esc.pendingHintKind === 'edit_loop') {
      esc.pendingHintKind = '';
      esc.pendingHintMeta = { count: 0, label: '', cmdFamily: '', file: '' };
    }
  }

  delete esc.familyEpisodes[fam];
  if (esc.pendingHintKind === 'episode' && esc.pendingHintMeta?.cmdFamily === fam) {
    esc.pendingHintKind = '';
    esc.pendingHintMeta = { count: 0, label: '', cmdFamily: '', file: '' };
  }
  for (const [k, entry] of Object.entries(esc.errorCounts)) {
    if (!entry.cmdFamily || entry.cmdFamily === fam) {
      delete esc.errorCounts[k];
      if (esc.pendingHintSig === k) {
        esc.pendingHintSig = '';
        if (esc.pendingHintKind === 'sig') {
          esc.pendingHintKind = '';
          esc.pendingHintMeta = { count: 0, label: '', cmdFamily: '', file: '' };
        }
      }
    }
  }
  const hasActiveRung2 = Object.values(esc.errorCounts).some((e) => e.rung2Emitted);
  if (!hasActiveRung2) esc.lastClearedAt = now;
  return { preserved: false, shouldDismissDebug: !hasActiveRung2, hasActiveRung2 };
}

export function consumePreInvocationEscalationHint(conv) {
  const esc = ensureEscalationState(conv);
  const sig = esc.pendingHintSig;
  const kind = esc.pendingHintKind;
  const meta = esc.pendingHintMeta;
  esc.pendingHintSig = '';
  esc.pendingHintKind = '';
  esc.pendingHintMeta = { count: 0, label: '', cmdFamily: '', file: '' };

  if (sig) {
    const entry = esc.errorCounts[sig];
    if (!entry || entry.rung1Injected || entry.rung2Emitted) return null;
    entry.rung1Injected = true;
    if (!entry.rung1AtCount) entry.rung1AtCount = entry.count;
    if (entry.cmdFamily && esc.familyEpisodes[entry.cmdFamily]) {
      esc.familyEpisodes[entry.cmdFamily].rung1Injected = true;
    }
    const safeErr = sanitizePromptText(entry.sigLabel || 'command failure', 120);
    const isLoopCmd = /^(?:ssh:|docker:|launcher:|python|pytest|cargo|go|npm|pnpm|yarn|node)/.test(entry.cmdFamily || '');
    const roleHint = isLoopCmd ? '`runner` (or `scout`/`verifier` if read-only)' : '`scout`, `runner`, or `verifier`';
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              `[MAGA Escalation · Rung 1] Repeated failure (${entry.count}x: ${safeErr}). ` +
              `Offload this iterative run->fix loop or root-cause trace to ${roleHint} via \`invoke_subagent\` with the exact error and relevant file paths before retrying inline. ` +
              'Delegating this step to a subagent via `invoke_subagent` IS executing the plan (not improvising past it).',
          },
        },
      ],
    };
  }

  if (kind === 'edit_loop' && meta?.file) {
    if (esc.editRunFail.rung1Injected) return null;
    esc.editRunFail.rung1Injected = true;
    const safeFile = sanitizePromptText(meta.file.slice(-120), 120);
    const safeErr = sanitizePromptText(meta.label || 'command failure', 110);
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              `[MAGA Escalation · Rung 1] Iterative edit-run-fail loop (${meta.count || esc.editRunFail.count}x on ${safeFile}; latest: ${safeErr}). ` +
              'Offload the run->fix loop to a `runner` subagent via `invoke_subagent` (restrict editable files to the harness/script and pass env gotchas) instead of burning main context. ' +
              'Delegating this step to a subagent via `invoke_subagent` IS executing the plan (not improvising past it).',
          },
        },
      ],
    };
  }

  if (kind === 'episode' && meta?.cmdFamily) {
    const ep = esc.familyEpisodes[meta.cmdFamily];
    if (!ep || ep.rung1Injected) return null;
    ep.rung1Injected = true;
    const safeFam = sanitizePromptText(meta.cmdFamily, 48);
    const safeErr = sanitizePromptText(meta.label || ep.lastSigLabel || 'command failure', 110);
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              `[MAGA Escalation · Rung 1] Repeated command-family failures (${ep.count}x \`${safeFam}\` within 15m; latest: ${safeErr}). ` +
              'Offload this debug/smoke loop to a `runner` subagent via `invoke_subagent` (or `scout` for read-only trace) so the main context stays clean. ' +
              'Delegating this step to a subagent via `invoke_subagent` IS executing the plan (not improvising past it).',
          },
        },
      ],
    };
  }

  return null;
}

export function getActiveRung2Escalation(conv) {
  const esc = ensureEscalationState(conv);
  let best = null;
  for (const entry of Object.values(esc.errorCounts)) {
    if (!entry.rung2Emitted) continue;
    if (!best || entry.lastAt > best.lastAt || (entry.lastAt === best.lastAt && entry.count > best.count)) {
      best = entry;
    }
  }
  return best;
}

export function clearEscalationState(conv, now = Date.now()) {
  if (!conv || typeof conv !== 'object') return;
  const prevIdx = Number.isInteger(conv?.escalation?.lastTranscriptStepIdx) ? conv.escalation.lastTranscriptStepIdx : -1;
  conv.consecutiveErrors = 0;
  conv.lastErrorSig = '';
  conv.escalation = {
    errorCounts: {},
    familyEpisodes: {},
    editRunFail: normalizeEditRunFail(null),
    pendingHintSig: '',
    pendingHintKind: '',
    pendingHintMeta: { count: 0, label: '', cmdFamily: '', file: '' },
    lastClearedAt: now,
    lastTranscriptStepIdx: prevIdx,
  };
}

function parseTranscriptArgString(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return raw;
}

export function readTranscriptTailUtf8(transcriptPath, fsModule = fs) {
  const st = fsModule.statSync(transcriptPath);
  if (st.size <= MAX_TRANSCRIPT_TAIL_BYTES) {
    return fsModule.readFileSync(transcriptPath, 'utf8');
  }
  const offset = st.size - MAX_TRANSCRIPT_TAIL_BYTES;
  const buf = Buffer.allocUnsafe(MAX_TRANSCRIPT_TAIL_BYTES);
  const fd = fsModule.openSync(transcriptPath, 'r');
  try {
    const bytesRead = fsModule.readSync(fd, buf, 0, MAX_TRANSCRIPT_TAIL_BYTES, offset);
    const slice = buf.subarray(0, bytesRead);
    const firstNl = slice.indexOf(0x0a);
    return (firstNl >= 0 ? slice.subarray(firstNl + 1) : slice).toString('utf8');
  } finally {
    fsModule.closeSync(fd);
  }
}

export function parseRunCommandOutcome(content) {
  if (typeof content !== 'string' || !content) return null;
  const exitMatch = /Command exited with code (\d+)\./.exec(content);
  if (!exitMatch) return null;
  const exitCode = parseInt(exitMatch[1], 10);
  if (!Number.isFinite(exitCode)) return null;
  if (exitCode === 0) return { exitCode: 0, errText: '' };

  const marker = 'Command output:\n';
  const markerIdx = content.indexOf(marker);
  const body = markerIdx >= 0 ? content.slice(markerIdx + marker.length) : content;
  const errLine = selectPrimaryErrorLine(body, `exit status ${exitCode}`);
  return { exitCode, errText: errLine };
}

export function syncEscalationFromTranscript(conv, transcriptPath, { now = Date.now(), fsModule = fs, repoPolicy } = {}) {
  ensureEscalationState(conv);
  const empty = { processed: 0, cursorAdvanced: false, rung2Events: [], shouldDismissDebug: false };
  if (!transcriptPath || typeof transcriptPath !== 'string' || !fsModule.existsSync(transcriptPath)) {
    return empty;
  }
  let text = '';
  try {
    text = readTranscriptTailUtf8(transcriptPath, fsModule);
  } catch {
    return empty;
  }

  const rows = [];
  let lastGenericIdx = -1;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed);
      if (row && typeof row === 'object') {
        if (row.type === 'GENERIC') lastGenericIdx = rows.length;
        rows.push(row);
      }
    } catch {}
  }

  let pendingTools = [];
  let toolCursor = 0;
  let processed = 0;
  let cursorAdvanced = false;
  const rung2Events = [];
  let shouldDismissDebug = false;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.type === 'PLANNER_RESPONSE') {
      const tcs = Array.isArray(row.tool_calls) ? row.tool_calls : Array.isArray(row.toolCalls) ? row.toolCalls : [];
      pendingTools = tcs.map((tc) => {
        const name = String(tc?.name || '');
        const rawEditPath = tc?.args?.Path ?? tc?.args?.path ?? tc?.args?.TargetFile ?? tc?.args?.AbsolutePath ?? '';
        return {
          name,
          cmdLine: parseTranscriptArgString(tc?.args?.CommandLine ?? tc?.args?.command ?? ''),
          editPath: FILE_EDIT_TOOLS_SET.has(name) ? parseTranscriptArgString(rawEditPath) : '',
        };
      });
      toolCursor = 0;
      continue;
    }

    if (row.type === 'SYSTEM_MESSAGE') {
      const stepIdx = Number.isInteger(row.step_index) ? row.step_index : -1;
      if (stepIdx >= 0 && stepIdx > conv.escalation.lastTranscriptStepIdx) {
        const timeoutMatch = /Background command is still running after (\d+)s:\s*([^\r\n]+)/i.exec(
          String(row.content || '')
        );
        if (timeoutMatch) {
          const secsNum = parseInt(timeoutMatch[1], 10);
          const bgCmd = timeoutMatch[2].replace(/<\/SYSTEM_MESSAGE>.*$/i, '').trim();
          conv.escalation.lastTranscriptStepIdx = stepIdx;
          cursorAdvanced = true;
          if (Number.isFinite(secsNum) && secsNum <= 300) {
            processed += 1;
            recordCommandFailure(conv, {
              errText: `Background command timed out after ${secsNum}s`,
              cmdLine: bgCmd,
              now,
              episodeOnly: true,
              repoPolicy,
            });
            shouldDismissDebug = false;
          }
        }
      }
      continue;
    }

    if (row.type !== 'GENERIC') continue;
    const meta = toolCursor < pendingTools.length ? pendingTools[toolCursor++] : null;
    const stepIdx = Number.isInteger(row.step_index) ? row.step_index : -1;
    if (stepIdx < 0 || stepIdx <= conv.escalation.lastTranscriptStepIdx) continue;

    const statusUpper = String(row.status || '').toUpperCase();
    if (statusUpper && IN_FLIGHT_STATUSES.has(statusUpper)) {
      if (i === lastGenericIdx) break;
      conv.escalation.lastTranscriptStepIdx = stepIdx;
      cursorAdvanced = true;
      continue;
    }

    if (meta && FILE_EDIT_TOOLS_SET.has(meta.name) && meta.editPath) {
      recordFileEditForEscalation(conv, meta.editPath, { now });
      conv.escalation.lastTranscriptStepIdx = stepIdx;
      cursorAdvanced = true;
      continue;
    }

    const contentStr = String(row.content || '');
    const isMetaRunCmd = meta?.name === 'run_command';
    const isRunCmd = isMetaRunCmd || /Command exited with code \d+\./.test(contentStr);
    if (!isRunCmd) {
      conv.escalation.lastTranscriptStepIdx = stepIdx;
      cursorAdvanced = true;
      continue;
    }

    const outcome = parseRunCommandOutcome(contentStr);
    conv.escalation.lastTranscriptStepIdx = stepIdx;
    cursorAdvanced = true;
    if (!outcome) continue;

    processed += 1;
    const cmdLine = isMetaRunCmd ? meta?.cmdLine || '' : '';
    if (outcome.exitCode !== 0) {
      const res = recordCommandFailure(conv, { errText: outcome.errText, cmdLine, now, repoPolicy });
      if (res.emitProposal) rung2Events.push(res);
      shouldDismissDebug = false;
    } else {
      const okRes = recordCommandSuccess(conv, { cmdLine, now, repoPolicy });
      if (okRes.shouldDismissDebug) shouldDismissDebug = true;
    }
  }

  const activeRung2 = rung2Events.filter((e) => Boolean(conv.escalation?.errorCounts?.[e.sigHash]?.rung2Emitted));
  return { processed, cursorAdvanced, rung2Events: activeRung2, shouldDismissDebug };
}
