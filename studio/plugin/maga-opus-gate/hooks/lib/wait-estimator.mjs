/**
 * Foreground shell sleep/wait duration estimator for subagent bounded-wait & poll guards.
 * Standalone hook helper (imports `./escalation.mjs` only).
 */
import { tokenizeSimpleShell } from './escalation.mjs';
export const MAX_SUBAGENT_WAIT_SEC = 120;
const EXEC_HEREDOC_BINS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ssh',
  'python',
  'python3',
  'node',
  'perl',
  'ruby',
  'eval',
  'source',
]);
const DATA_HEREDOC_BINS = new Set(['cat', 'tee']);
const WAIT_SSH_VALUE_FLAGS = new Set([
  '-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J',
  '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w',
]);
const WAIT_DOCKER_EXEC_VALUE_FLAGS = new Set([
  '-e', '--env', '--env-file', '-w', '--workdir', '-u', '--user', '--detach-keys',
]);
const WAIT_SHELL_PREFIX_WORDS = new Set(['if', 'then', 'elif', 'else', 'fi', '!', 'time', 'coproc']);
export const WAIT_ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WAIT_REDIR_OP_ONLY_RE = /^(?:\d*(?:>>?|<<?|<>|<<<)|&>>?)$/;
const WAIT_REDIR_TOKEN_RE = /^(?:\d*(?:>>?&?-?|<<?-?|<>|<<<)|&>>?)/;
const WAIT_SLEEP_ARG_RE = /^(\d+(?:\.\d+)?)([smhd]?)$/i;
const UNBOUNDED_WHILE_COND_RE = /^(?:true|:|1|\[\s*1\s*\]|\[\[\s*1\s*\]\]|test\s+1)$/i;

export function extractBinBase(raw) {
  return String(raw || '')
    .replace(/^['"]|['"]$/g, '')
    .split(/[\\/]/)
    .pop()
    .replace(/\.(?:exe|cmd|bat|ps1)$/i, '')
    .toLowerCase();
}

function stripLeadingWrappersForWait(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const val = typeof tokens[idx] === 'string' ? tokens[idx] : tokens[idx].value;
    const raw = typeof tokens[idx] === 'string' ? tokens[idx] : tokens[idx].raw;
    if (WAIT_ENV_ASSIGN_RE.test(val)) {
      idx += 1;
      continue;
    }
    if (WAIT_REDIR_TOKEN_RE.test(raw)) {
      const opOnly = WAIT_REDIR_OP_ONLY_RE.test(raw);
      idx += 1;
      if (opOnly && idx < tokens.length) idx += 1;
      continue;
    }
    const b = extractBinBase(val);
    if (b === 'env' || b === 'command' || b === 'nohup' || b === 'time' || b === 'setsid' || b === 'exec') {
      idx += 1;
      while (idx < tokens.length) {
        const tv = typeof tokens[idx] === 'string' ? tokens[idx] : tokens[idx].value;
        if (!tv.startsWith('-') && !WAIT_ENV_ASSIGN_RE.test(tv)) break;
        idx += 1;
        if (tv === '--') break;
        if (b === 'env' && (tv === '-u' || tv === '--unset' || tv === '-C' || tv === '--chdir') && idx < tokens.length) {
          idx += 1;
        }
      }
      continue;
    }
    if (b === 'sudo' || b === 'nice' || b === 'stdbuf' || b === 'timeout' || b === 'gtimeout') {
      const valFlags =
        b === 'sudo'
          ? new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '-r', '-t', '-U', '-T'])
          : b === 'nice'
            ? new Set(['-n', '--adjustment'])
            : b === 'stdbuf'
              ? new Set(['-i', '--input', '-o', '--output', '-e', '--error'])
              : new Set(['-s', '--signal', '-k', '--kill-after']);
      idx += 1;
      while (idx < tokens.length) {
        const tv = typeof tokens[idx] === 'string' ? tokens[idx] : tokens[idx].value;
        if (!tv.startsWith('-')) break;
        idx += 1;
        if (tv === '--') break;
        if (!tv.includes('=') && valFlags.has(tv) && idx < tokens.length) idx += 1;
      }
      if ((b === 'timeout' || b === 'gtimeout') && idx < tokens.length) idx += 1;
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

function splitUnquotedSpans(line, splitPipe = false) {
  const spans = [];
  let start = 0;
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < line.length) i += 1;
      else if (ch === '"') quote = '';
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (!splitPipe && ((ch === '&' && line[i + 1] === '&') || (ch === '|' && line[i + 1] === '|'))) {
      spans.push({ start, end: i, text: line.slice(start, i) });
      i += 1;
      start = i + 1;
      continue;
    }
    if (!splitPipe && ch === ';') {
      spans.push({ start, end: i, text: line.slice(start, i) });
      start = i + 1;
      continue;
    }
    if (splitPipe && ch === '|' && line[i + 1] !== '|' && line[i - 1] !== '|') {
      spans.push({ start, end: i, text: line.slice(start, i) });
      start = i + 1;
    }
  }
  spans.push({ start, end: line.length, text: line.slice(start) });
  return spans;
}

function isDataOnlyHeredocHeader(line, heredocOffset) {
  const stmts = splitUnquotedSpans(line, false);
  const stmt = stmts.find((s) => heredocOffset >= s.start && heredocOffset <= s.end) || { start: 0, text: line };
  const stages = splitUnquotedSpans(stmt.text, true);
  const relOff = heredocOffset - stmt.start;
  let stageIdx = stages.findIndex((s) => relOff >= s.start && relOff <= s.end);
  if (stageIdx < 0) stageIdx = 0;

  const firstTokens = stripLeadingWrappersForWait(tokenizeSimpleShell(stages[stageIdx].text));
  if (!firstTokens.length) return false;
  const bin = extractBinBase(firstTokens[0]);
  if (!DATA_HEREDOC_BINS.has(bin)) return false;

  for (let i = stageIdx + 1; i < stages.length; i += 1) {
    const nextTokens = stripLeadingWrappersForWait(tokenizeSimpleShell(stages[i].text));
    if (!nextTokens.length) continue;
    const nextBin = extractBinBase(nextTokens[0]);
    if (EXEC_HEREDOC_BINS.has(nextBin) || /^python3?(?:\.\d+)?$/.test(nextBin)) {
      return false;
    }
  }
  return true;
}

function stripDataOnlyHeredocs(src, depth = 0) {
  const text = String(src || '');
  if (!text.includes('<<') || depth > 3) return text;
  const lines = text.split(/\r?\n/);
  const out = [];
  const pending = [];

  for (const line of lines) {
    if (pending.length > 0) {
      const cur = pending[0];
      const check = cur.stripTabs ? line.replace(/^\t+/, '') : line;
      if (check === cur.delim) {
        pending.shift();
        if (!cur.dropBody && cur.bodyLines.length > 0) {
          const body = stripDataOnlyHeredocs(cur.bodyLines.join('\n'), depth + 1);
          out.push(cur.isBg ? `(\n${body}\n) &` : body);
        }
      } else if (!cur.dropBody) {
        cur.bodyLines.push(line);
      }
      continue;
    }

    let cleaned = '';
    let quote = '';
    const linePendingStart = pending.length;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quote === "'") {
        cleaned += ch;
        if (ch === "'") quote = '';
        continue;
      }
      if (quote === '"') {
        cleaned += ch;
        if (ch === '\\' && i + 1 < line.length) cleaned += line[++i];
        else if (ch === '"') quote = '';
        continue;
      }
      if (ch === '\\' && i + 1 < line.length) {
        cleaned += ch + line[++i];
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        cleaned += ch;
        continue;
      }
      if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
        cleaned += line.slice(i);
        break;
      }
      if (ch === '<' && line[i + 1] === '<' && line[i + 2] !== '<' && line[i - 1] !== '<') {
        const m = /^<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_-]*))/.exec(line.slice(i));
        if (m) {
          const delim = m[2] || m[3] || m[4] || '';
          if (delim) {
            pending.push({
              delim,
              stripTabs: m[1] === '-',
              dropBody: isDataOnlyHeredocHeader(line, i),
              bodyLines: [],
            });
            cleaned += ' ';
            i += m[0].length - 1;
            continue;
          }
        }
      }
      cleaned += ch;
    }
    if (pending.length > linePendingStart) {
      const noComment = cleaned.replace(/(?:^|\s)#.*$/, '').trimEnd();
      const headerBg = /(?:^|[^&<>])&$/.test(noComment);
      if (headerBg) {
        for (let k = linePendingStart; k < pending.length; k += 1) pending[k].isBg = true;
      }
    }
    out.push(cleaned);
  }

  for (const rem of pending) {
    if (!rem.dropBody && rem.bodyLines.length > 0) {
      const body = stripDataOnlyHeredocs(rem.bodyLines.join('\n'), depth + 1);
      out.push(rem.isBg ? `(\n${body}\n) &` : body);
    }
  }
  return out.join('\n');
}

export function scanBalancedDollarParen(src, startIdx) {
  let i = startIdx + 2;
  let depth = 1;
  let quote = '';
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < src.length) i += 2;
      else {
        if (ch === '"') quote = '';
        i += 1;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    i += 1;
  }
  return i;
}

function lexShellForWait(src) {
  const tokens = [];
  const len = src.length;
  let i = 0;

  while (i < len) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t') {
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      tokens.push({ type: 'sep', value: '\n', raw: ch });
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < len && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === ';') {
      if (src[i + 1] === ';') i += 1;
      tokens.push({ type: 'sep', value: ';', raw: ';' });
      i += 1;
      continue;
    }
    if (ch === '&' && src[i + 1] === '&') {
      tokens.push({ type: 'sep', value: '&&', raw: '&&' });
      i += 2;
      continue;
    }
    if (ch === '|' && src[i + 1] === '|') {
      tokens.push({ type: 'sep', value: '||', raw: '||' });
      i += 2;
      continue;
    }
    if (ch === '|') {
      const step = src[i + 1] === '&' ? 2 : 1;
      tokens.push({ type: 'sep', value: '|', raw: src.slice(i, i + step) });
      i += step;
      continue;
    }
    if (ch === '&' && src[i + 1] !== '>') {
      tokens.push({ type: 'sep', value: '&', raw: '&' });
      i += 1;
      continue;
    }
    if (ch === '(' && src[i + 1] === '(') {
      const start = i;
      let j = i + 2;
      let pDepth = 0;
      while (j < len) {
        if (src[j] === '(') pDepth += 1;
        else if (src[j] === ')') {
          if (pDepth === 0 && src[j + 1] === ')') {
            j += 2;
            break;
          }
          if (pDepth > 0) pDepth -= 1;
        }
        j += 1;
      }
      const raw = src.slice(start, j);
      tokens.push({ type: 'arith', value: raw, raw, quoted: false });
      i = j;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen', value: '(', raw: '(' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen', value: ')', raw: ')' });
      i += 1;
      continue;
    }
    if (ch === '{' && (i + 1 >= len || /[\s\r\n;]/.test(src[i + 1]))) {
      tokens.push({ type: 'lbrace', value: '{', raw: '{' });
      i += 1;
      continue;
    }
    if (ch === '}' && (i + 1 >= len || /[\s\r\n;&|)><]/.test(src[i + 1]))) {
      tokens.push({ type: 'rbrace', value: '}', raw: '}' });
      i += 1;
      continue;
    }

    let value = '';
    let raw = '';
    let quoted = false;
    while (i < len) {
      const c = src[i];
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === ';' || c === '|' || c === ')') break;
      if (c === '(') {
        const prev = i > 0 ? src[i - 1] : '';
        if (prev !== '$' && prev !== '<' && prev !== '>' && prev !== '=') break;
      }
      if (c === '&') {
        const prev = i > 0 ? src[i - 1] : '';
        const next = src[i + 1] || '';
        const isRedirAmp = prev === '>' || prev === '<' || (raw === '' && next === '>');
        if (!isRedirAmp) break;
      }
      if (c === '$' && src[i + 1] === '(') {
        const end = scanBalancedDollarParen(src, i);
        const sub = src.slice(i, end);
        value += sub;
        raw += sub;
        i = end;
        continue;
      }
      if (c === '\\' && src[i + 1] === '$' && src[i + 2] === '(') {
        const end = scanBalancedDollarParen(src, i + 1);
        const sub = src.slice(i + 1, end);
        value += sub;
        raw += src.slice(i, end);
        i = end;
        continue;
      }
      if (c === '`') {
        const start = i;
        i += 1;
        while (i < len && src[i] !== '`') {
          if (src[i] === '\\' && i + 1 < len) i += 2;
          else i += 1;
        }
        if (i < len) i += 1;
        const sub = src.slice(start, i);
        value += sub;
        raw += sub;
        continue;
      }
      if (c === "'") {
        quoted = true;
        raw += c;
        i += 1;
        while (i < len && src[i] !== "'") {
          value += src[i];
          raw += src[i];
          i += 1;
        }
        if (i < len) {
          raw += "'";
          i += 1;
        }
        continue;
      }
      if (c === '"') {
        quoted = true;
        raw += c;
        i += 1;
        while (i < len && src[i] !== '"') {
          if (src[i] === '\\' && i + 1 < len) {
            const nxt = src[i + 1];
            raw += src[i] + nxt;
            if (nxt === '"' || nxt === '\\' || nxt === '$' || nxt === '`' || nxt === '\n') value += nxt;
            else value += src[i] + nxt;
            i += 2;
            continue;
          }
          value += src[i];
          raw += src[i];
          i += 1;
        }
        if (i < len) {
          raw += '"';
          i += 1;
        }
        continue;
      }
      if (c === '\\' && i + 1 < len) {
        raw += c + src[i + 1];
        value += src[i + 1];
        i += 2;
        continue;
      }
      value += c;
      raw += c;
      i += 1;
    }
    if (raw) tokens.push({ type: 'word', value, raw, quoted });
  }
  return tokens;
}

function normalizePidRef(raw) {
  const s = String(raw || '').trim().replace(/^['"]|['"]$/g, '');
  if (!s) return '';
  const brace = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(s);
  if (brace) return `$${brace[1]}`;
  return s;
}

function extractExecutableSubstitutions(raw) {
  const s = String(raw || '');
  if (!s.includes('$(') && !s.includes('`')) return [];
  const subs = [];
  let i = 0;
  let quote = '';
  while (i < s.length) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (ch === "'" && !quote) {
      quote = "'";
      i += 1;
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? '' : '"';
      i += 1;
      continue;
    }
    if (ch === '$' && s[i + 1] === '(') {
      const end = scanBalancedDollarParen(s, i);
      const inner = s.slice(i + 2, end > i + 2 && s[end - 1] === ')' ? end - 1 : end);
      if (inner.trim()) subs.push(inner);
      i = Math.max(end, i + 2);
      continue;
    }
    if (ch === '`') {
      const start = i + 1;
      i += 1;
      while (i < s.length && s[i] !== '`') {
        if (s[i] === '\\' && i + 1 < s.length) i += 2;
        else i += 1;
      }
      const inner = s.slice(start, i);
      if (inner.trim()) subs.push(inner);
      if (i < s.length) i += 1;
      continue;
    }
    i += 1;
  }
  return subs;
}

function consumeTrailingRedirsAndCheckBg(tokens, state) {
  while (state.idx < tokens.length && tokens[state.idx].type === 'word' && WAIT_REDIR_TOKEN_RE.test(tokens[state.idx].raw)) {
    const opOnly = WAIT_REDIR_OP_ONLY_RE.test(tokens[state.idx].raw);
    state.idx += 1;
    if (opOnly && state.idx < tokens.length && tokens[state.idx].type === 'word') {
      state.idx += 1;
    }
  }
  if (state.idx < tokens.length && tokens[state.idx].type === 'sep' && tokens[state.idx].value === '&') {
    state.idx += 1;
    return true;
  }
  return false;
}

function computeForLoopMultiplier(headerTokens) {
  if (!headerTokens.length) return 1;
  if (headerTokens[0].type === 'arith') {
    const expr = headerTokens[0].value;
    const condMatch = /^\(\(([^;]*);[^;<]*(<=|<)\s*(\d+)[^;]*;([^)]*)\)\)$/.exec(expr);
    if (condMatch) {
      const initMatch = /=\s*(\d+)/.exec(condMatch[1]);
      const op = condMatch[2];
      const limit = Number(condMatch[3]);
      const stepMatch = /\+=\s*(\d+)/.exec(condMatch[4]);
      const step = stepMatch ? Math.max(1, Number(stepMatch[1])) : 1;
      if (initMatch) {
        const start = Number(initMatch[1]);
        const end = op === '<' ? limit - 1 : limit;
        if (end >= start) return Math.max(1, Math.floor((end - start) / step) + 1);
      }
      return Math.max(1, op === '<' ? limit : limit + 1);
    }
    const fallbackMatch = /\(\([^;]*;[^;<]*(<=|<)\s*(\d+)[^)]*\)\)/.exec(expr);
    if (fallbackMatch) {
      const limit = Number(fallbackMatch[2]);
      return Math.max(1, fallbackMatch[1] === '<' ? limit : limit + 1);
    }
    return 1;
  }

  const inIdx = headerTokens.findIndex((t) => t.type === 'word' && !t.quoted && t.value === 'in');
  if (inIdx < 0) return 1;
  let totalItems = 0;
  for (let i = inIdx + 1; i < headerTokens.length; i += 1) {
    const t = headerTokens[i];
    if (t.type === 'sep') break;
    if (t.type !== 'word') continue;
    const seqMatch =
      /(?:\\?\$\(|`)\s*seq\s+(\d+)(?:\s+(\d+))?(?:\s+(\d+))?\s*(?:\)|`)/.exec(t.raw) ||
      /(?:\\?\$\(|`)\s*seq\s+(\d+)(?:\s+(\d+))?(?:\s+(\d+))?\s*(?:\)|`)/.exec(t.value);
    if (seqMatch) {
      const nums = [seqMatch[1], seqMatch[2], seqMatch[3]].filter(Boolean).map(Number);
      const [start, step, end] =
        nums.length === 1 ? [1, 1, nums[0]] : nums.length === 2 ? [nums[0], 1, nums[1]] : [nums[0], nums[1], nums[2]];
      totalItems += step > 0 && end >= start ? Math.floor((end - start) / step) + 1 : 1;
      continue;
    }
    const braceMatch = /\{(\d+)\.\.(\d+)(?:\.\.(\d+))?\}/.exec(t.raw);
    if (braceMatch) {
      const start = Number(braceMatch[1]);
      const end = Number(braceMatch[2]);
      const step = Math.max(1, Number(braceMatch[3] || 1));
      const span = Math.abs(end - start);
      totalItems += Math.floor(span / step) + 1;
      continue;
    }
    totalItems += 1;
  }
  return Math.max(1, totalItems);
}

function unwrapRemoteExecWait(words, valueFlags, startIdx, depth) {
  let i = startIdx;
  while (i < words.length) {
    const v = words[i].value;
    if (v === '--') {
      i += 1;
      break;
    }
    if (!v.startsWith('-')) break;
    if (valueFlags.has(v)) {
      i += 2;
      continue;
    }
    if (v.length > 2 && valueFlags.has(v.slice(0, 2))) {
      i += 1;
      continue;
    }
    i += 1;
  }
  const remoteWords = words.slice(i + 1);
  if (!remoteWords.length) return 0;
  if (remoteWords.length === 1) return estimateShellWaitSeconds(remoteWords[0].value, depth + 1);
  const firstBin = extractBinBase(remoteWords[0].value);
  if (firstBin === 'sh' || firstBin === 'bash' || firstBin === 'zsh' || firstBin === 'dash') {
    for (let k = 1; k < remoteWords.length; k += 1) {
      if (/^-[a-z]*c$/i.test(remoteWords[k].value) && remoteWords[k + 1]) {
        return estimateShellWaitSeconds(remoteWords[k + 1].value, depth + 1);
      }
      if (!remoteWords[k].value.startsWith('-')) break;
    }
  }
  return estimateShellWaitSeconds(remoteWords.map((w) => w.raw).join(' '), depth + 1);
}

function evaluateSimpleCommandTokens(cmdTokens, depth, scope = null) {
  const cleaned = [];
  let substSec = 0;
  for (let i = 0; i < cmdTokens.length; i += 1) {
    const t = cmdTokens[i];
    if (t.type !== 'word') continue;
    if (!t.quoted && WAIT_REDIR_TOKEN_RE.test(t.raw)) {
      if (WAIT_REDIR_OP_ONLY_RE.test(t.raw) && i + 1 < cmdTokens.length) i += 1;
      continue;
    }
    cleaned.push(t);
    if (depth < 4) {
      for (const inner of extractExecutableSubstitutions(t.raw)) {
        substSec += estimateShellWaitSeconds(inner, depth + 1);
      }
    }
  }

  const words = stripLeadingWrappersForWait(cleaned);
  if (!words.length) {
    // Only pure shell assignments (no trailing command) persist PID bindings into the current scope.
    if (scope) {
      for (const t of cleaned) {
        if (t.quoted) continue;
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=\$!$/.exec(t.value);
        if (m) {
          const varRef = `$${m[1]}`;
          scope.killedTargets.delete(varRef);
          for (const job of scope.bgJobs) {
            if (job.pidVar === varRef) job.pidVar = '';
          }
          if (scope.bgJobs.length > 0) {
            scope.bgJobs[scope.bgJobs.length - 1].pidVar = varRef;
          }
        }
      }
    }
    return substSec;
  }
  const bin = extractBinBase(words[0].value);
  if (!bin) return substSec;

  if (scope && bin === 'kill') {
    let isZeroProbe = false;
    let hasRealSig = false;
    const targets = [];
    for (let i = 1; i < words.length; i += 1) {
      const w = words[i].value;
      if (w === '--') {
        for (let j = i + 1; j < words.length; j += 1) targets.push(normalizePidRef(words[j].value));
        break;
      }
      if (w === '-0' || /^-(?:SIGNULL|NULL)$/i.test(w)) {
        isZeroProbe = true;
        continue;
      }
      if ((w === '-s' || w === '--signal') && i + 1 < words.length) {
        const sig = words[++i].value;
        if (/^(?:0|SIGNULL|NULL)$/i.test(sig)) isZeroProbe = true;
        else hasRealSig = true;
        continue;
      }
      if (w.startsWith('-')) {
        hasRealSig = true;
        continue;
      }
      targets.push(normalizePidRef(w));
    }
    if (!(isZeroProbe && !hasRealSig)) {
      for (const target of targets) {
        if (!target) continue;
        scope.killedTargets.add(target);
        for (const job of scope.bgJobs) {
          if (job.pidVar && job.pidVar === target) job.killed = true;
        }
      }
    }
    return substSec;
  }

  if (scope && bin === 'wait') {
    const args = [];
    for (let i = 1; i < words.length; i += 1) {
      const w = words[i].value;
      if (w === '--') continue;
      if (w.startsWith('-')) continue;
      args.push(normalizePidRef(w));
    }
    let waitSec = 0;
    if (!args.length) {
      for (const job of scope.bgJobs) {
        if (!job.killed) waitSec = Math.max(waitSec, job.sec);
      }
      scope.bgJobs.length = 0;
      return substSec + waitSec;
    }
    for (const ref of args) {
      if (!ref || scope.killedTargets.has(ref)) continue;
      if (ref === '$!') {
        for (let k = scope.bgJobs.length - 1; k >= 0; k -= 1) {
          const job = scope.bgJobs[k];
          if (!job.killed) {
            waitSec = Math.max(waitSec, job.sec);
            scope.bgJobs.splice(k, 1);
            break;
          }
        }
        continue;
      }
      const idx = scope.bgJobs.findIndex((j) => !j.killed && j.pidVar === ref);
      if (idx >= 0) {
        waitSec = Math.max(waitSec, scope.bgJobs[idx].sec);
        scope.bgJobs.splice(idx, 1);
      }
    }
    return substSec + waitSec;
  }

  if (bin === 'sleep') {
    let sec = 0;
    for (let i = 1; i < words.length; i += 1) {
      const arg = words[i].value;
      if (arg === '--') continue;
      const m = WAIT_SLEEP_ARG_RE.exec(arg);
      if (!m) continue;
      const n = Number(m[1]);
      const unit = (m[2] || 's').toLowerCase();
      const mult = unit === 'h' ? 3600 : unit === 'm' ? 60 : unit === 'd' ? 86400 : 1;
      if (Number.isFinite(n) && n > 0) sec += n * mult;
    }
    return substSec + sec;
  }

  if (depth >= 4) return substSec;
  if (bin === 'sh' || bin === 'bash' || bin === 'zsh' || bin === 'dash') {
    for (let i = 1; i < words.length; i += 1) {
      const arg = words[i].value;
      if (/^-[a-z]*c$/i.test(arg) && words[i + 1]) {
        return substSec + estimateShellWaitSeconds(words[i + 1].value, depth + 1);
      }
      if (!arg.startsWith('-')) break;
    }
    return substSec;
  }
  if (bin === 'ssh') {
    return substSec + unwrapRemoteExecWait(words, WAIT_SSH_VALUE_FLAGS, 1, depth);
  }
  if (bin === 'docker' && (words[1]?.value || '').toLowerCase() === 'exec') {
    return substSec + unwrapRemoteExecWait(words, WAIT_DOCKER_EXEC_VALUE_FLAGS, 2, depth);
  }
  if (bin === 'eval' && words.length > 1) {
    return substSec + estimateShellWaitSeconds(words.slice(1).map((w) => w.value).join(' '), depth + 1);
  }
  return substSec;
}

function parseSimpleCommand(tokens, state, depth, scope) {
  const cmdTokens = [];
  while (state.idx < tokens.length) {
    const t = tokens[state.idx];
    if (t.type === 'sep' || t.type === 'rparen' || t.type === 'rbrace') break;
    cmdTokens.push(t);
    state.idx += 1;
  }
  let isBg = false;
  if (state.idx < tokens.length && tokens[state.idx].type === 'sep' && tokens[state.idx].value === '&') {
    state.idx += 1;
    isBg = true;
  }
  if (!cmdTokens.length) return 0;
  const sec = evaluateSimpleCommandTokens(cmdTokens, depth, isBg ? null : scope);
  if (isBg) {
    if (scope) scope.bgJobs.push({ sec, pidVar: '', killed: false });
    return 0;
  }
  return sec;
}

function cloneWaitScope(scope) {
  return {
    bgJobs: scope ? scope.bgJobs.map((j) => ({ ...j })) : [],
    killedTargets: new Set(scope ? scope.killedTargets : []),
  };
}

function commitWaitScope(target, child) {
  if (!target || !child) return;
  target.bgJobs = child.bgJobs;
  target.killedTargets = child.killedTargets;
}

function parseForLoop(tokens, state, depth, scope) {
  state.idx += 1; // consume 'for'
  const header = [];
  let foundDo = false;
  let atCmdPos = false;
  let parenDepth = 0;
  let braceDepth = 0;
  while (state.idx < tokens.length) {
    const t = tokens[state.idx];
    if (t.type === 'lparen') {
      parenDepth += 1;
      atCmdPos = true;
      header.push(t);
      state.idx += 1;
      continue;
    }
    if (t.type === 'rparen') {
      if (parenDepth === 0) break;
      parenDepth -= 1;
      atCmdPos = false;
      header.push(t);
      state.idx += 1;
      continue;
    }
    if (t.type === 'lbrace') {
      braceDepth += 1;
      atCmdPos = true;
      header.push(t);
      state.idx += 1;
      continue;
    }
    if (t.type === 'rbrace') {
      if (braceDepth === 0) break;
      braceDepth -= 1;
      atCmdPos = false;
      header.push(t);
      state.idx += 1;
      continue;
    }
    if (t.type === 'sep') {
      atCmdPos = true;
      header.push(t);
      state.idx += 1;
      continue;
    }
    if (parenDepth === 0 && braceDepth === 0 && atCmdPos && t.type === 'word' && !t.quoted) {
      if (t.value === 'do') {
        foundDo = true;
        state.idx += 1;
        break;
      }
      if (t.value === 'done') break;
    }
    atCmdPos = false;
    header.push(t);
    state.idx += 1;
  }
  if (!foundDo) return 0;
  const mult = computeForLoopMultiplier(header);
  const bodyStartIdx = state.idx;
  let bodyScope = cloneWaitScope(scope);
  let body = parseWaitBlock(tokens, state, 'done', depth, bodyScope);
  const isBg = body.closed ? consumeTrailingRedirsAndCheckBg(tokens, state) : false;
  if (isBg && scope && scope.bgJobs.length > 0) {
    // Background loops execute in an isolated subshell and cannot wait on parent-owned jobs.
    const isoState = { idx: bodyStartIdx };
    bodyScope = cloneWaitScope(null);
    body = parseWaitBlock(tokens, isoState, 'done', depth, bodyScope);
  }
  const evalForLoopSec = () => {
    if (!body.closed) return body.sec;
    const touchesJobs =
      bodyScope.bgJobs.length > 0 ||
      bodyScope.killedTargets.size > 0 ||
      (!isBg && Boolean(scope && (scope.bgJobs.length > 0 || scope.killedTargets.size > 0)));
    if (mult <= 1 || !touchesJobs) return body.sec > 0 ? body.sec * mult : 0;
    const simLimit = Math.min(mult, 4);
    let totalSec = body.sec;
    let lastIterSec = body.sec;
    let lastAddedJobs = [];
    for (let iter = 2; iter <= simLimit; iter += 1) {
      const preLen = bodyScope.bgJobs.length;
      const iterState = { idx: bodyStartIdx };
      const iterRes = parseWaitBlock(tokens, iterState, 'done', depth, bodyScope);
      lastIterSec = iterRes.sec;
      totalSec += lastIterSec;
      lastAddedJobs = bodyScope.bgJobs.slice(preLen);
    }
    if (mult > simLimit) {
      if (lastIterSec > 0) totalSec += lastIterSec * (mult - simLimit);
      for (const job of lastAddedJobs) {
        if (!job.killed) bodyScope.bgJobs.push({ sec: job.sec, pidVar: '', killed: false });
      }
    }
    return totalSec;
  };
  const totalSec = evalForLoopSec();
  if (isBg) {
    if (scope) scope.bgJobs.push({ sec: totalSec, pidVar: '', killed: false });
    return 0;
  }
  commitWaitScope(scope, bodyScope);
  return totalSec;
}

function parseWhileLoop(tokens, state, depth, scope) {
  const kw = tokens[state.idx].value;
  state.idx += 1;
  const condTokens = [];
  let foundDo = false;
  let atCmdPos = true;
  let parenDepth = 0;
  let braceDepth = 0;
  while (state.idx < tokens.length) {
    const t = tokens[state.idx];
    if (t.type === 'lparen') {
      parenDepth += 1;
      atCmdPos = true;
      condTokens.push(t);
      state.idx += 1;
      continue;
    }
    if (t.type === 'rparen') {
      if (parenDepth === 0) break;
      parenDepth -= 1;
      atCmdPos = false;
      condTokens.push(t);
      state.idx += 1;
      continue;
    }
    if (t.type === 'lbrace') {
      braceDepth += 1;
      atCmdPos = true;
      condTokens.push(t);
      state.idx += 1;
      continue;
    }
    if (t.type === 'rbrace') {
      if (braceDepth === 0) break;
      braceDepth -= 1;
      atCmdPos = false;
      condTokens.push(t);
      state.idx += 1;
      continue;
    }
    if (t.type === 'sep') {
      atCmdPos = true;
      condTokens.push(t);
      state.idx += 1;
      continue;
    }
    if (parenDepth === 0 && braceDepth === 0 && atCmdPos && t.type === 'word' && !t.quoted) {
      if (t.value === 'do') {
        foundDo = true;
        state.idx += 1;
        break;
      }
      if (t.value === 'done') break;
      if (WAIT_SHELL_PREFIX_WORDS.has(t.value) || WAIT_ENV_ASSIGN_RE.test(t.value)) {
        condTokens.push(t);
        state.idx += 1;
        continue;
      }
    }
    atCmdPos = false;
    condTokens.push(t);
    state.idx += 1;
  }
  if (!foundDo) return 0;

  const bodyStartIdx = state.idx;
  let loopScope = cloneWaitScope(scope);
  let condSleepSec = parseWaitBlock(condTokens, { idx: 0 }, null, depth, loopScope).sec;
  const condWords = condTokens.filter((t) => t.type === 'word').map((t) => t.value);
  const isUnbounded = (cSec) =>
    kw === 'until'
      ? !(condWords.length === 1 && condWords[0] === 'true')
      : cSec > 0 || UNBOUNDED_WHILE_COND_RE.test(condWords.join(' ').trim());

  let body = parseWaitBlock(tokens, state, 'done', depth, loopScope);
  const isBg = body.closed ? consumeTrailingRedirsAndCheckBg(tokens, state) : false;
  if (isBg) {
    if (scope && scope.bgJobs.length > 0) {
      loopScope = cloneWaitScope(null);
      condSleepSec = parseWaitBlock(condTokens, { idx: 0 }, null, depth, loopScope).sec;
      body = parseWaitBlock(tokens, { idx: bodyStartIdx }, 'done', depth, loopScope);
    }
    const unbounded = isUnbounded(condSleepSec);
    const sec = !body.closed ? condSleepSec + body.sec : unbounded && (body.sec > 0 || condSleepSec > 0) ? Infinity : condSleepSec + body.sec;
    if (scope) scope.bgJobs.push({ sec, pidVar: '', killed: false });
    return 0;
  }
  const unbounded = isUnbounded(condSleepSec);
  const sec = !body.closed ? condSleepSec + body.sec : unbounded && (body.sec > 0 || condSleepSec > 0) ? Infinity : condSleepSec + body.sec;
  commitWaitScope(scope, loopScope);
  return sec;
}

function parseWaitBlock(tokens, state, stopOn, depth, scopeArg = null) {
  let total = 0;
  const scope = scopeArg || { bgJobs: [], killedTargets: new Set() };
  while (state.idx < tokens.length) {
    const tok = tokens[state.idx];
    if (tok.type === 'sep') {
      state.idx += 1;
      continue;
    }
    if (stopOn === 'rparen' && tok.type === 'rparen') {
      state.idx += 1;
      return { sec: total, closed: true };
    }
    if (stopOn === 'rbrace' && tok.type === 'rbrace') {
      state.idx += 1;
      return { sec: total, closed: true };
    }
    if (stopOn === 'done' && tok.type === 'word' && !tok.quoted && tok.value === 'done') {
      state.idx += 1;
      return { sec: total, closed: true };
    }
    if (tok.type === 'rparen' || tok.type === 'rbrace' || (tok.type === 'word' && !tok.quoted && tok.value === 'done')) {
      state.idx += 1;
      continue;
    }
    if (tok.type === 'word' && !tok.quoted && WAIT_SHELL_PREFIX_WORDS.has(tok.value)) {
      state.idx += 1;
      continue;
    }
    if (tok.type === 'lparen') {
      state.idx += 1;
      const inner = parseWaitBlock(tokens, state, 'rparen', depth);
      const isBg = inner.closed ? consumeTrailingRedirsAndCheckBg(tokens, state) : false;
      if (isBg) scope.bgJobs.push({ sec: inner.sec, pidVar: '', killed: false });
      else total += inner.sec;
      continue;
    }
    if (tok.type === 'lbrace') {
      state.idx += 1;
      const braceStartIdx = state.idx;
      let braceScope = cloneWaitScope(scope);
      let inner = parseWaitBlock(tokens, state, 'rbrace', depth, braceScope);
      const isBg = inner.closed ? consumeTrailingRedirsAndCheckBg(tokens, state) : false;
      if (isBg) {
        // Background brace groups run in a subshell and can wait only for their own jobs.
        if (scope.bgJobs.length > 0) {
          braceScope = cloneWaitScope(null);
          inner = parseWaitBlock(tokens, { idx: braceStartIdx }, 'rbrace', depth, braceScope);
        }
        scope.bgJobs.push({ sec: inner.sec, pidVar: '', killed: false });
      } else {
        total += inner.sec;
        commitWaitScope(scope, braceScope);
      }
      continue;
    }
    if (tok.type === 'word' && !tok.quoted && tok.value === 'for') {
      total += parseForLoop(tokens, state, depth, scope);
      continue;
    }
    if (tok.type === 'word' && !tok.quoted && (tok.value === 'while' || tok.value === 'until')) {
      total += parseWhileLoop(tokens, state, depth, scope);
      continue;
    }
    total += parseSimpleCommand(tokens, state, depth, scope);
  }
  return { sec: total, closed: stopOn === null };
}

function estimateShellWaitSeconds(cmdLine, depth = 0) {
  if (!cmdLine || depth > 4) return 0;
  const cleaned = stripDataOnlyHeredocs(cmdLine);
  const tokens = lexShellForWait(cleaned);
  if (!tokens.length) return 0;
  return parseWaitBlock(tokens, { idx: 0 }, null, depth).sec;
}

export function estimateWaitCommandSeconds(cmdLine) {
  return estimateShellWaitSeconds(String(cmdLine || ''), 0);
}
