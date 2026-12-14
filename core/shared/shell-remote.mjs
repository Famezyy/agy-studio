/** Parse remote command evidence without executing or expanding any input. */
import { SSH_VALUE_FLAGS, splitTopStatements, splitPipelineStages, tokenizeSimpleShell } from './shell-parser.mjs';

export const MAX_UNWRAP_DEPTH = 4;
const DOCKER_EXEC_VALUE_FLAGS = new Set([
  '-e', '--env', '--env-file', '-w', '--workdir', '-u', '--user', '--detach-keys',
]);
const PDSH_VALUE_FLAGS = new Set(['-w', '-x', '-R', '-f', '-l', '-t', '-u', '-g', '-X', '-o']);
const XARGS_VALUE_FLAGS = new Set([
  '-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-J', '-L',
  '--max-lines', '-n', '--max-args', '-P', '--max-procs', '-R', '-S',
  '-s', '--max-chars', '--process-slot-var',
]);
const TIMEOUT_VALUE_FLAGS = new Set(['-s', '--signal', '-k', '--kill-after']);
const STDBUF_VALUE_FLAGS = new Set(['-i', '--input', '-o', '--output', '-e', '--error']);
const NICE_VALUE_FLAGS = new Set(['-n', '--adjustment']);
const REMOTE_EXEC_BINS = new Set(['ssh', 'pdsh', 'clush']);

const ENV_FLAGS = new Set(['-u', '--unset', '-C', '--chdir']);
const SUDO_FLAGS = new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '-r', '-t', '-U', '-T']);
const SIMPLE_WRAPPERS = new Set(['env', 'command', 'nohup', 'time', 'setsid']);
export const SHELL_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
export const REDIRECT_OPERATOR_RE = /^(?:\d*(?:>>?|<<?|<>|<<<)|&>>?)$/;
export const REDIRECT_TOKEN_RE = /^(?:\d*(?:>>?&?-?|<<?-?|<>|<<<)|&>>?)/;

function valueOfWord(word) {
  return typeof word === 'string' ? word : word.value;
}

export function skipOptions(words, start, valueFlags, allowAssignments = false) {
  let i = start;
  while (i < words.length) {
    const flag = valueOfWord(words[i]);
    if (!flag.startsWith('-') && !(allowAssignments && SHELL_ASSIGN_RE.test(flag))) break;
    i += 1;
    if (flag === '--') break;
    if (valueFlags?.has(flag) && i < words.length) i += 1;
  }
  return i;
}

// Wait analysis also tracks raw redirects and exec. Keep the original words
// so quoted arguments and substitutions survive unwrapping.
export function stripShellWrappers(words, { forWait = false } = {}) {
  let i = 0;
  while (i < words.length) {
    const value = valueOfWord(words[i]);
    const raw = typeof words[i] === 'string' ? value : words[i].raw;
    if (SHELL_ASSIGN_RE.test(value)) {
      i += 1;
      continue;
    }
    if (forWait && REDIRECT_TOKEN_RE.test(raw)) {
      i += REDIRECT_OPERATOR_RE.test(raw) ? 2 : 1;
      continue;
    }
    const bin = forWait ? extractBinBase(value) : shellBasename(value);
    if (SIMPLE_WRAPPERS.has(bin) || (forWait && bin === 'exec')) {
      i = skipOptions(words, i + 1, bin === 'env' ? ENV_FLAGS : null, true);
    } else if (bin === 'timeout' || bin === 'gtimeout') {
      i = skipOptions(words, i + 1, TIMEOUT_VALUE_FLAGS) + 1; // duration
    } else if (bin === 'sudo' || bin === 'nice' || bin === 'stdbuf') {
      const flags = bin === 'sudo' ? SUDO_FLAGS : bin === 'nice' ? NICE_VALUE_FLAGS : STDBUF_VALUE_FLAGS;
      i = skipOptions(words, i + 1, flags);
    } else break;
  }
  return words.slice(i);
}

function shellBasename(token) {
  return String(token || '').replace(/^['"]|['"]$/g, '').split(/[\\/]/).pop().toLowerCase();
}

export function extractBinBase(token) {
  return shellBasename(token).replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
}

function inlineStart(words, forWait) {
  if (!words.length) return -1;
  const name = valueOfWord(words[0]);
  const bin = forWait ? extractBinBase(name) : name.split(/[\\/]/).pop().replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
  if (!['sh', 'bash', 'zsh', 'dash'].includes(bin)) return -1;
  for (let i = 1; i < words.length; i += 1) {
    const flag = valueOfWord(words[i]);
    if (/^-[a-z]*c$/i.test(flag) && i + 1 < words.length) return i + 1;
    if (!flag.startsWith('-')) break;
  }
  return -1;
}

export function inlineShellCommand(tokens, { forWait = false } = {}) {
  const start = inlineStart(tokens, forWait);
  if (forWait) return start < 0 ? '' : tokens[start].value;
  return start < 0 ? '' : tokens.slice(start).join(' ');
}

// Both ssh and docker exec take one destination after options. Wait estimates
// use only the script passed to -c, while signatures include positional args.
export function remoteExecCommand(words, { docker = false, forWait = false } = {}) {
  const i = docker ? skipOptions(words, 2, DOCKER_EXEC_VALUE_FLAGS) : skipOptions(words, 1, SSH_VALUE_FLAGS);
  const remote = words.slice(i + 1);
  if (!forWait) return inlineShellCommand(remote) || remote.join(' ');
  if (remote.length === 1) return remote[0].value;
  const start = inlineStart(remote, true);
  return start < 0 ? remote.map(word => word.raw).join(' ') : remote[start].value;
}

function collectRemoteTokens(rawTokens, rawStage, out, depth) {
  if (depth > MAX_UNWRAP_DEPTH) return;
  const tokens = stripShellWrappers(rawTokens);
  if (!tokens.length) return;
  const bin = extractBinBase(tokens[0]);
  if (!bin) return;
  if (bin === 'xargs') {
    const innerTokens = tokens.slice(skipOptions(tokens, 1, XARGS_VALUE_FLAGS));
    if (innerTokens.length > 0 && depth < MAX_UNWRAP_DEPTH) {
      collectRemoteTokens(innerTokens, rawStage, out, depth + 1);
      return;
    }
  }
  if (bin === 'docker' && (tokens[1] || '').toLowerCase() === 'exec') {
    const inner = remoteExecCommand(tokens, { docker: true });
    if (inner) collectRemoteStatements(inner, out, depth + 1);
    return;
  }
  const inlineShell = inlineShellCommand(tokens);
  if (inlineShell) {
    collectRemoteStatements(inlineShell, out, depth + 1);
    return;
  }
  out.push({ bin, tokens, raw: rawStage });
}

function collectRemoteStatements(cmdStr, out, depth) {
  if (!cmdStr || !cmdStr.trim() || depth > MAX_UNWRAP_DEPTH) return;
  for (const stmt of splitTopStatements(cmdStr)) {
    for (const stage of splitPipelineStages(stmt)) {
      collectRemoteTokens(tokenizeSimpleShell(stage), stage, out, depth);
    }
  }
}

// The three analyses intentionally handle incomplete heredocs differently.
// Share only header recognition and offsets, leaving body policy to callers.
export function* shellHereInputs(line, mode) {
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && quote !== "'") {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (mode === 'wait' && ch === '#' && (!i || /\s/.test(line[i - 1]))) break;
    if (ch !== '<' || line[i + 1] !== '<' || (mode !== 'landing' && line[i - 1] === '<')) continue;
    if (line[i + 2] === '<') {
      if (mode === 'remote') yield { rhs: line.slice(i + 3).trim() };
      continue;
    }
    const match = /^<<(-?)\s*(?:'([^']+)'|"([^"]+)"|(\\?)([A-Za-z_][A-Za-z0-9_-]*))/.exec(line.slice(i));
    if (!match || (mode === 'landing' && match[4])) continue;
    const end = i + match[0].length;
    yield { start: i, end, delim: match[2] || match[3] || match[5], stripTabs: match[1] === '-' };
    if (mode !== 'remote') i = end - 1;
  }
}

function findUnquotedHeredocOrString(line, wantHereString = false) {
  for (const entry of shellHereInputs(line, 'remote')) {
    if (wantHereString && 'rhs' in entry) return entry.rhs;
    if (!wantHereString && entry.delim) return entry.delim;
  }
  return '';
}

function splitRemoteHeredocBodies(src) {
  const normalLines = [];
  const remoteBodies = [];
  let delim = '';
  let isRemote = false;
  let bodyLines = [];

  for (const line of String(src || '').split(/\r?\n/)) {
    if (delim) {
      if (line.trim() === delim) {
        if (isRemote && bodyLines.length) remoteBodies.push(bodyLines.join('\n'));
        delim = '';
        isRemote = false;
        bodyLines = [];
      } else {
        bodyLines.push(line);
      }
      continue;
    }
    normalLines.push(line);
    const openerDelim = findUnquotedHeredocOrString(line, false);
    if (openerDelim) {
      let lineIsRemote = false;
      for (const stmt of splitTopStatements(line)) {
        if (!findUnquotedHeredocOrString(stmt, false)) continue;
        for (const stage of splitPipelineStages(stmt)) {
          const tokens = stripShellWrappers(tokenizeSimpleShell(stage));
          if (tokens.length && REMOTE_EXEC_BINS.has(extractBinBase(tokens[0]))) {
            lineIsRemote = true;
            break;
          }
        }
        if (lineIsRemote) break;
      }
      delim = openerDelim;
      isRemote = lineIsRemote;
      bodyLines = [];
    }
  }
  if (delim && isRemote && bodyLines.length) {
    remoteBodies.push(bodyLines.join('\n'));
  }
  return { normalText: normalLines.join('\n'), remoteBodies };
}

export function extractRemoteSubcommands(cmdLine) {
  const out = [];
  const src = String(cmdLine || '').trim();
  if (!src) return out;
  const { normalText, remoteBodies } = splitRemoteHeredocBodies(src);
  for (const stmt of splitTopStatements(normalText)) {
    for (const stage of splitPipelineStages(stmt)) {
      const tokens = stripShellWrappers(tokenizeSimpleShell(stage));
      if (!tokens.length) continue;
      const bin = extractBinBase(tokens[0]);
      if (!REMOTE_EXEC_BINS.has(bin)) continue;
      const hereStringRhs = findUnquotedHeredocOrString(stage, true);
      if (hereStringRhs) {
        const rhsTokens = tokenizeSimpleShell(hereStringRhs);
        if (rhsTokens.length) collectRemoteStatements(rhsTokens.join(' '), out, 0);
        continue;
      }
      if (bin === 'ssh') {
        collectRemoteStatements(remoteExecCommand(tokens), out, 0);
      } else {
        const i = skipOptions(tokens, 1, PDSH_VALUE_FLAGS);
        collectRemoteStatements(tokens.slice(i).join(' '), out, 0);
      }
    }
  }
  for (const body of remoteBodies) {
    collectRemoteStatements(body, out, 0);
  }
  return out;
}
