export const DEFAULT_CODEX_SNAPSHOT_MAX_BYTES = 260_000;
const PROTECTED_ARG_KEYS = new Set([
  'path', 'filePath', 'Path', 'TargetFile', 'AbsolutePath', 'cwd', 'command', 'CommandLine', 'commandLine',
  'query', 'kind', 'server', 'tool', 'name', 'savedPath', 'exitCode', 'StartLine', 'EndLine', 'startLine', 'endLine',
]);

function snapshotJsonBytes(val) {
  try { return Buffer.byteLength(JSON.stringify(val), 'utf8'); } catch { return 0; }
}

function truncateSnapshotText(raw, maxChars, headChars = null, tailChars = null) {
  const s = typeof raw === 'string' ? raw : String(raw ?? '');
  if (!Number.isFinite(maxChars) || maxChars <= 0 || s.length <= maxChars) return s;
  let h = Number.isFinite(headChars) && headChars > 0 ? Math.floor(headChars) : Math.max(1, Math.floor(Math.max(1, maxChars - 36) * 0.65));
  let t = Number.isFinite(tailChars) && tailChars >= 0 ? Math.floor(tailChars) : Math.max(0, Math.max(0, maxChars - 36) - h);
  if (h + t >= s.length) {
    h = Math.max(1, Math.floor(Math.max(1, maxChars - 36) * 0.65));
    t = Math.max(0, Math.max(0, maxChars - 36) - h);
  }
  const omitted = Math.max(1, s.length - h - t), notice = `\n… (输出已省略 ${omitted} 字符)`;
  return t > 0 ? `${s.slice(0, h)}${notice}\n${s.slice(s.length - t)}` : `${s.slice(0, h)}${notice}`;
}

function capSnapshotValue(val, maxChars, headChars = null, tailChars = null) {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return truncateSnapshotText(val, maxChars, headChars, tailChars);
  try {
    const json = JSON.stringify(val);
    if (typeof json === 'string' && json.length > maxChars) return truncateSnapshotText(json, maxChars, headChars, tailChars);
  } catch { return truncateSnapshotText(String(val), maxChars, headChars, tailChars); }
  return val;
}

const userTypes = new Set(['USER_INPUT', '14', 'userMessage']);
const protectedTypes = new Set([...userTypes, 'PLANNER_RESPONSE', '15', 'agentMessage', 'plan', 'userInputResponse',
  'CHECKPOINT', '23', 'contextCompaction', 'enteredReviewMode', 'exitedReviewMode']);
const attachments = ['images', 'waitingSteps', 'pendingRequests', 'questions', 'codexAnsweredQuestions'];
const isProtectedSnapshotStep = step => !step || typeof step !== 'object' || protectedTypes.has(String(step.type)) ||
  step.isPlan === true || step.codexKind === 'userInputResponse';

function trimChangesArray(changes, maxArgsChars, maxDiffChars) {
  if (!Array.isArray(changes)) return changes;
  const head = maxDiffChars >= 4000 ? 2400 : null, tail = maxDiffChars >= 4000 ? 1200 : null;
  let next = changes.map((c) => {
    if (!c || typeof c !== 'object') return c;
    const diff = typeof c.diff === 'string' && c.diff.length > maxDiffChars ? truncateSnapshotText(c.diff, maxDiffChars, head, tail) : c.diff;
    return diff !== c.diff ? { ...c, diff } : { ...c };
  });
  let ser = '';
  try { ser = JSON.stringify(next); } catch { ser = ''; }
  if (!ser || ser.length <= maxArgsChars) return next;
  const pathMeta = next.map((c) => ({ path: String(c?.path || ''), ...(c?.kind !== undefined ? { kind: c.kind } : {}) }));
  const baseLen = JSON.stringify(pathMeta).length;
  const diffEntries = next.filter((c) => c && typeof c.diff === 'string' && c.diff.length > 0);
  if (diffEntries.length > 0) {
    const budgetPerDiff = Math.floor((maxArgsChars - baseLen - 40 * diffEntries.length) / diffEntries.length);
    next = next.map((c) => {
      if (!c || typeof c.diff !== 'string' || !c.diff) return c;
      const nextDiff = budgetPerDiff >= 120 ? truncateSnapshotText(c.diff, budgetPerDiff) : '… (diff 已省略，请在资料抽屉查看)';
      return { ...c, diff: nextDiff };
    });
    try {
      if (JSON.stringify(next).length > maxArgsChars) {
        next = next.map((c) => (c && typeof c.diff === 'string' && c.diff ? { ...c, diff: '… (diff 已省略)' } : c));
      }
    } catch {}
  }
  return next;
}

function trimArgsObject(obj, maxArgsChars, maxDiffChars) {
  const head = maxDiffChars >= 4000 ? 2400 : null, tail = maxDiffChars >= 4000 ? 1200 : null, next = { ...obj };
  for (const key of ['diff', 'patch']) {
    if (typeof next[key] === 'string') next[key] = truncateSnapshotText(next[key], maxDiffChars, head, tail);
  }
  if (Array.isArray(next.changes)) next.changes = trimChangesArray(next.changes, maxArgsChars, maxDiffChars);
  let ser = '';
  try { ser = JSON.stringify(next); } catch { return next; }
  if (ser.length <= maxArgsChars) return next;
  const heavyFirst = ['diff', 'patch', 'Content', 'Replacement', 'Target', 'content', 'prompt', 'body', 'text', 'input', 'raw', 'data', 'output'];
  const keys = [...heavyFirst.filter((k) => Object.prototype.hasOwnProperty.call(next, k)), ...Object.keys(next).filter((k) => !heavyFirst.includes(k))];
  const fieldCap = Math.max(120, Math.floor(maxArgsChars / 3));
  for (const k of keys) {
    if (k === 'changes' || PROTECTED_ARG_KEYS.has(k)) continue;
    next[k] = capSnapshotValue(next[k], fieldCap);
    try { if (JSON.stringify(next).length <= maxArgsChars) return next; } catch {}
  }
  if (Array.isArray(next.changes)) {
    try {
      const shellLen = JSON.stringify({ ...next, changes: [] }).length, changesBudget = Math.max(120, maxArgsChars - shellLen);
      next.changes = trimChangesArray(next.changes, changesBudget, Math.min(maxDiffChars, changesBudget));
    } catch {}
  }
  for (const k of ['command', 'CommandLine', 'commandLine', 'prompt']) {
    if (typeof next[k] === 'string' && next[k].length > fieldCap) {
      next[k] = truncateSnapshotText(next[k], Math.max(240, Math.floor(maxArgsChars * 0.55)));
    }
  }
  return next;
}

function trimToolArgs(rawArgs, { maxArgsChars = 2000, maxDiffChars = 4000 } = {}) {
  if (rawArgs === null || rawArgs === undefined) return rawArgs;
  if (typeof rawArgs === 'string') {
    if (rawArgs.length <= maxArgsChars && rawArgs.length <= maxDiffChars) return rawArgs;
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const outObj = trimArgsObject(parsed, maxArgsChars, maxDiffChars), outStr = JSON.stringify(outObj);
          return outStr.length <= maxArgsChars ? outStr : truncateSnapshotText(outStr, maxArgsChars);
        }
      } catch {}
    }
    return truncateSnapshotText(rawArgs, maxArgsChars);
  }
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return trimArgsObject(rawArgs, maxArgsChars, maxDiffChars);
  return capSnapshotValue(rawArgs, maxArgsChars);
}

function trimToolStep(step, { maxOutputChars, maxArgsChars, maxDiffChars, maxThinkingChars = Infinity, aggressive = false } = {}) {
  if (!step || typeof step !== 'object' || isProtectedSnapshotStep(step)) return step;
  const cap = (val, max) => max >= 4000 ? capSnapshotValue(val, max, 2400, 1200) : capSnapshotValue(val, max);
  const output = val => aggressive ? '… (历史输出已省略)' : cap(val, maxOutputChars);
  const args = val => trimToolArgs(val, { maxArgsChars, maxDiffChars }), next = { ...step };
  if (Array.isArray(step.toolCalls) && step.toolCalls.length) {
    next.toolCalls = step.toolCalls.map(call => {
      if (!call || typeof call !== 'object') return call;
      const copy = { ...call };
      if (call.output != null) copy.output = output(call.output);
      for (const key of ['args', 'arguments']) if (call[key] !== undefined) copy[key] = args(call[key]);
      return copy;
    });
  }
  if (typeof step.output === 'string') next.output = output(step.output);
  if (step.type === 'TOOL_CALL' && typeof step.text === 'string') next.text = output(step.text);
  if (typeof step.codexDiff === 'string')
    next.codexDiff = aggressive ? '… (diff 已省略，请在资料抽屉查看)' : cap(step.codexDiff, maxDiffChars);
  if (step.type === 'commandExecution') {
    if (typeof step.aggregatedOutput === 'string') next.aggregatedOutput = output(step.aggregatedOutput);
    if (typeof step.command === 'string') next.command = truncateSnapshotText(step.command, maxArgsChars);
    if (Array.isArray(step.commandActions) && (aggressive || snapshotJsonBytes(step.commandActions) > maxArgsChars)) next.commandActions = [];
  } else if (step.type === 'fileChange' && Array.isArray(step.changes)) {
    next.changes = trimChangesArray(step.changes, maxArgsChars, maxDiffChars);
  } else if (step.type === 'mcpToolCall' || step.type === 'dynamicToolCall') {
    const dynamic = step.type === 'dynamicToolCall';
    if (dynamic && step.output !== undefined) next.output = output(step.output);
    if (step.result != null || (dynamic && step.result === null))
      next.result = aggressive ? '… (历史结果已省略)' : cap(step.result, maxOutputChars);
    if (step.error != null) next.error = cap(step.error, maxOutputChars);
    if (step.arguments != null) next.arguments = args(step.arguments);
    if (dynamic && Array.isArray(step.contentItems) && step.contentItems.length &&
        (aggressive || snapshotJsonBytes(step.contentItems) > maxOutputChars))
      next.contentItems = [{ type: 'text', text: output(JSON.stringify(step.contentItems)) }];
  } else if (step.type === 'webSearch') {
    if (Array.isArray(step.results) && step.results.length > 0) {
      if (aggressive) {
        next.results = [];
      } else if (snapshotJsonBytes(step.results) > maxArgsChars) {
        const compactResults = [];
        for (const r of step.results.slice(0, 3)) {
          if (!r || typeof r !== 'object') continue;
          compactResults.push({
            ...(r.title ? { title: truncateSnapshotText(String(r.title), 140) } : {}),
            ...(r.url ? { url: String(r.url).slice(0, 240) } : {}),
          });
        }
        next.results = snapshotJsonBytes(compactResults) <= maxArgsChars ? compactResults : [];
      }
    }
    if (step.action && typeof step.action === 'object' && snapshotJsonBytes(step.action) > maxArgsChars) {
      next.action = { type: step.action.type || 'search', query: truncateSnapshotText(String(step.action.query || step.query || ''), 240) };
    }
  } else if (step.type === 'collabAgentToolCall') {
    if (typeof step.prompt === 'string' && step.prompt.length > maxArgsChars) next.prompt = truncateSnapshotText(step.prompt, maxArgsChars);
    if (step.agentsStates && snapshotJsonBytes(step.agentsStates) > maxArgsChars) next.agentsStates = {};
  } else if (step.role === 'system' && step.raw !== undefined && snapshotJsonBytes(step.raw) > maxArgsChars) {
    next.raw = capSnapshotValue(step.raw, maxArgsChars);
  }
  if (Number.isFinite(maxThinkingChars)) {
    if (typeof step.thinking === 'string' && (aggressive || step.thinking.length > maxThinkingChars)) {
      next.thinking = aggressive ? '' : truncateSnapshotText(step.thinking, maxThinkingChars);
    }
    if (step.type === 'reasoning') {
      if (aggressive) {
        next.summary = [];
        next.content = [];
        next.text = '';
      } else {
        if (typeof step.text === 'string') next.text = truncateSnapshotText(step.text, maxThinkingChars);
        for (const key of ['content', 'summary']) {
          if (!Array.isArray(step[key])) continue;
          const joined = step[key].join('\n');
          if (joined.length > maxThinkingChars) next[key] = [truncateSnapshotText(joined, maxThinkingChars)];
        }
      }
    }
  }
  return next;
}

/**
 * Pure snapshot byte-budget trimmer.
 * Strictly preserves USER_INPUT/userMessage, PLANNER_RESPONSE/agentMessage/plan, step.images, waitingSteps & pendingRequests.
 */
export function applyCodexSnapshotByteBudget(steps, maxBytes = DEFAULT_CODEX_SNAPSHOT_MAX_BYTES) {
  if (!Array.isArray(steps) || steps.length === 0) return Array.isArray(steps) ? [] : steps;
  const budget = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : DEFAULT_CODEX_SNAPSHOT_MAX_BYTES;
  const lastId = String(steps.at(-1)?.turnId || '').trim();
  const user = steps.findLastIndex(step => userTypes.has(String(step?.type))), over = snapshotJsonBytes(steps) > budget;
  const older = [], current = [], first = { maxOutputChars: 4000, maxArgsChars: 2000, maxDiffChars: 4000 };
  const out = steps.map((step, index) => {
    if (isProtectedSnapshotStep(step)) return step;
    const recent = lastId && step.turnId ? String(step.turnId) === lastId : index >= (user < 0 ? steps.length - 1 : user);
    (recent ? current : older).push(index);
    return over || !recent ? trimToolStep(step, first) : step;
  });
  // Keep the current turn readable for as long as possible. Measure UTF-8 bytes, not character counts.
  const order = older.concat(current);
  let bytes = snapshotJsonBytes(out);
  for (const limits of [
    { maxOutputChars: 500, maxArgsChars: 1000, maxDiffChars: 300, maxThinkingChars: 1000 },
    { maxOutputChars: 120, maxArgsChars: 400, maxDiffChars: 120, maxThinkingChars: 200, aggressive: true },
  ]) {
    for (const i of order) {
      if (bytes <= budget) return out;
      const next = trimToolStep(out[i], limits), saved = snapshotJsonBytes(out[i]) - snapshotJsonBytes(next);
      if (saved <= 0) continue;
      out[i] = next;
      bytes -= saved;
    }
  }
  if (bytes <= budget) return out;
  for (const i of order) {
    if (bytes <= budget) break;
    if (attachments.some(key => Array.isArray(out[i][key]) && out[i][key].length)) continue;
    bytes -= snapshotJsonBytes(out[i]) + 1;
    out[i] = null;
  }
  return out.filter(Boolean);
}
