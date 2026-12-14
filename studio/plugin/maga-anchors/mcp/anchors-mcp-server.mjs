import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSensitiveText, sha1Short } from './../hooks/lib/anchor-paths.mjs';

const kinds = ['veto', 'dead_end', 'quant'];
const topicPattern = /^[a-z0-9][a-z0-9_-]{1,39}$/;
// Antigravity compiles tool patterns with RE2. Each dot must precede a non-dot.
const targetPattern = /^(AGENTS\.md|GEMINI\.md|\.agents\/rules\/[a-z0-9](\.?[a-z0-9_-])*\.md)$/;
const targetMaxLength = '.agents/rules/'.length + 64 + '.md'.length;
const string = maxLength => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S' });

const MISSION_ENGINES = ['auto', 'codex', 'host'];
const MISSION_PROPOSE_ALLOWED_KEYS = new Set([
  'goal', 'verify_command', 'owned_files', 'read_only_test_paths', 'worktree_path',
  'engine', 'max_sprints', 'max_sprint_tokens', 'allow_persistent',
  'plan_summary', 'decisions', 'rejected_options', 'constraints', 'acceptance_criteria', 'toolSummary',
]);

function tool(name, description, properties, required = Object.keys(properties)) {
  return { name, description, inputSchema: {
    type: 'object', properties, required, additionalProperties: false,
  } };
}

export const MCP_TOOLS = [
  tool('anchor', 'Preserve a veto, failed approach or quantitative constraint across session compactions.', {
    kind: { type: 'string', enum: kinds }, text: string(500),
  }),
  tool('memory_note', 'Save a durable project note under a topic. Limit three notes per session.', {
    topic: { type: 'string', pattern: topicPattern.source }, text: string(500),
  }),
  tool('rule_propose', 'Queue a rule change for review without editing the target.', {
    target: { type: 'string', pattern: targetPattern.source, maxLength: targetMaxLength },
    diff: string(1200), why: string(240),
  }),
  tool(
    'mission_propose',
    'Propose a Continuous Mission contract and distilled context packet for 1-click Desktop Arm confirmation (never auto-arms; daemon verifies primary chat, baseline tests, and worktree isolation).',
    {
      goal: { type: 'string', maxLength: 500, description: 'Clear end-state objective for the continuous mission.' },
      verify_command: { type: 'string', maxLength: 500, description: 'Deterministic shell command running real test assertions.' },
      owned_files: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', maxLength: 260 }, description: 'Repo-relative paths or trailing-slash prefixes editable by this mission.' },
      read_only_test_paths: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 260 }, description: 'Optional repo-relative test files pinned read-only by SHA-256.' },
      worktree_path: { type: 'string', maxLength: 500, description: 'Optional absolute workspace or worktree path.' },
      engine: { type: 'string', enum: MISSION_ENGINES, description: 'Preferred execution engine (default auto).' },
      max_sprints: { type: 'integer', minimum: 1, maximum: 24, description: 'Maximum sprint waves (1-24, default 4).' },
      max_sprint_tokens: { type: 'integer', minimum: 10000, maximum: 100000000, description: 'Optional per-sprint Codex effective token budget cap (excludes cached input tokens).' },
      allow_persistent: { type: 'boolean', description: 'Optional opt-in for bounded Codex persistent reasoning.' },
      plan_summary: { type: 'string', maxLength: 1200, description: 'Distilled implementation plan carried across sprints and compactions.' },
      decisions: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 240 }, description: 'Locked design decisions.' },
      rejected_options: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 240 }, description: 'Explicitly ruled-out approaches.' },
      constraints: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 240 }, description: 'Hard invariants or scope constraints.' },
      acceptance_criteria: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 240 }, description: 'Observable acceptance criteria.' },
      toolSummary: { type: 'string', maxLength: 80, description: 'Optional brief 2-5 word summary.' },
    },
    ['goal', 'verify_command', 'owned_files']
  ),
];

function clean(value, max, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(`Expected non-empty ${field} up to ${max} characters`);
  }
  return redactSensitiveText(value.trim());
}

function normalizeRelContractPath(raw, filesOnly = false) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) return '';
  const rel = trimmed.replaceAll('\\', '/');
  if (rel.startsWith('/') || /^[a-z]:/i.test(rel) || rel.split('/').includes('..')) return '';
  const normalized = path.posix.normalize(rel);
  if (!normalized || normalized === '..' || normalized.startsWith('../')) return '';
  if (/(?:^|\/)(?:\.git|\.githooks|\.agents)(?:\/|$)/i.test(normalized)) return '';
  if (/(?:^|\/)(?:AGENTS|GEMINI)\.md\/?$/i.test(normalized)) return '';
  if (filesOnly && (normalized === '.' || normalized.endsWith('/'))) return '';
  return normalized === './' ? '.' : normalized;
}

function failMission(error, message) {
  return { ok: false, received: false, error, message };
}

export function handleMissionProposeCall(rawArgs = {}, opts = {}) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return failMission('invalid_arguments', 'Arguments must be a JSON object.');
  }
  for (const key of Object.keys(rawArgs)) {
    if (!MISSION_PROPOSE_ALLOWED_KEYS.has(key)) {
      return failMission('unexpected_parameter', `Unsupported parameter '${key}'.`);
    }
  }
  if (typeof rawArgs.goal !== 'string' || !rawArgs.goal.trim()) {
    return failMission('missing_goal', 'goal is required and cannot be blank.');
  }
  const goal = redactSensitiveText(rawArgs.goal.trim().slice(0, 500));
  if (typeof rawArgs.verify_command !== 'string' || !rawArgs.verify_command.trim()) {
    return failMission('missing_verify_command', 'verify_command is required and cannot be blank.');
  }
  const verifyCommand = redactSensitiveText(rawArgs.verify_command.trim().slice(0, 500));

  if (!Array.isArray(rawArgs.owned_files) || rawArgs.owned_files.length === 0 || rawArgs.owned_files.length > 20) {
    return failMission('invalid_owned_files', 'owned_files must be a non-empty array of 1-20 repo-relative paths.');
  }
  const ownedFiles = [];
  for (const entry of rawArgs.owned_files) {
    const norm = normalizeRelContractPath(entry, false);
    if (!norm) return failMission('invalid_owned_files', `Invalid owned_files entry '${String(entry)}'.`);
    if (!ownedFiles.includes(norm)) ownedFiles.push(norm);
  }

  const readOnlyTestPaths = [];
  if (rawArgs.read_only_test_paths !== undefined) {
    if (!Array.isArray(rawArgs.read_only_test_paths) || rawArgs.read_only_test_paths.length > 12) {
      return failMission('invalid_read_only_test_paths', 'read_only_test_paths must be an array of at most 12 file paths.');
    }
    for (const entry of rawArgs.read_only_test_paths) {
      const norm = normalizeRelContractPath(entry, true);
      if (!norm) return failMission('invalid_read_only_test_paths', `Invalid read_only_test_paths entry '${String(entry)}'.`);
      if (!readOnlyTestPaths.includes(norm)) readOnlyTestPaths.push(norm);
    }
  }

  if (rawArgs.worktree_path !== undefined) {
    if (typeof rawArgs.worktree_path !== 'string' || rawArgs.worktree_path.includes('\0')) {
      return failMission('invalid_worktree_path', 'worktree_path must be a valid string.');
    }
    const wt = rawArgs.worktree_path.trim().slice(0, 500);
    if (wt && !path.isAbsolute(wt)) return failMission('invalid_worktree_path', 'worktree_path must be absolute.');
  }

  const engine = rawArgs.engine === undefined ? 'auto' : String(rawArgs.engine);
  if (!MISSION_ENGINES.includes(engine)) return failMission('invalid_engine', 'engine must be auto, codex, or host.');
  if (rawArgs.max_sprints !== undefined && (!Number.isInteger(rawArgs.max_sprints) || rawArgs.max_sprints < 1 || rawArgs.max_sprints > 24)) {
    return failMission('invalid_max_sprints', 'max_sprints must be an integer between 1 and 24.');
  }
  if (rawArgs.max_sprint_tokens !== undefined && (!Number.isInteger(rawArgs.max_sprint_tokens) || rawArgs.max_sprint_tokens < 10_000 || rawArgs.max_sprint_tokens > 100_000_000)) {
    return failMission('invalid_max_sprint_tokens', 'max_sprint_tokens must be between 10000 and 100000000.');
  }
  if (rawArgs.allow_persistent !== undefined && typeof rawArgs.allow_persistent !== 'boolean') {
    return failMission('invalid_type', 'allow_persistent must be a boolean.');
  }
  for (const field of ['plan_summary', 'toolSummary']) {
    if (rawArgs[field] !== undefined && typeof rawArgs[field] !== 'string') {
      return failMission('invalid_type', `${field} must be a string.`);
    }
  }
  for (const [key, maxItems] of [['decisions', 12], ['rejected_options', 8], ['constraints', 12], ['acceptance_criteria', 8]]) {
    const val = rawArgs[key];
    if (val === undefined) continue;
    if (!Array.isArray(val) || val.length > maxItems || val.some((x) => typeof x !== 'string')) {
      return failMission('invalid_type', `${key} must be an array of up to ${maxItems} strings.`);
    }
  }

  const proposalId = 'mp:' + sha1Short(`${goal}|${verifyCommand}|${ownedFiles.join(',')}|${opts.now ?? ''}`, 12).slice(0, 12);
  return {
    ok: true,
    received: true,
    proposalId,
    goal,
    verifyCommand,
    ownedFilesCount: ownedFiles.length,
    readOnlyTestCount: readOnlyTestPaths.length,
    engine,
    note: 'Mission proposal received; daemon verifies primary-chat authority, probes baseline, and surfaces a Desktop Arm card for 1-click user confirmation.',
  };
}

// The hook repeats validation before any persistence, including wrapped MCP calls.
export function validateCall(name, args, opts = {}) {
  const { kind, text, topic, target, diff, why } = args ?? {};
  const id = value => sha1Short(value, 12).slice(0, 12);
  switch (name) {
    case 'anchor': {
      if (!kinds.includes(kind)) throw new Error('Invalid kind');
      const cleanText = clean(text, 500, 'text');
      return { ok: true, anchorId: 'anc:' + id(kind + ':' + text), kind, text: cleanText };
    }
    case 'memory_note': {
      if (typeof topic !== 'string' || !topicPattern.test(topic)) throw new Error('Invalid topic');
      const cleanText = clean(text, 500, 'text');
      return { ok: true, noteId: 'mem:' + id(topic + ':' + text), topic,
        relPath: `.agents/memory/${topic}.md`, text: cleanText };
    }
    case 'rule_propose': {
      if (typeof target !== 'string' || target.length > targetMaxLength || !targetPattern.test(target)) {
        throw new Error('Invalid rule target');
      }
      const cleanDiff = clean(diff, 1200, 'diff');
      const cleanWhy = clean(why, 240, 'why');
      return { ok: true, proposalId: 'prop:' + id(target + ':' + diff + ':' + why),
        target, diff: cleanDiff, why: cleanWhy, status: 'pending' };
    }
    case 'mission_propose':
      return handleMissionProposeCall(args, opts);
    default: throw new Error('Unknown tool');
  }
}

export function handleToolCall(name, rawArgs, opts = {}) {
  let result;
  try { result = validateCall(name, rawArgs, opts); }
  catch (error) { result = { ok: false, error: error.message }; }
  return { isError: !result.ok, content: [{ type: 'text', text: JSON.stringify(result) }] };
}

const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

export function dispatchJsonRpcMessage(msg, opts = {}) {
  if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') return failure(null, -32600, 'Invalid Request');
  const { id, method, params } = msg;
  if (id === undefined || method === 'notifications/initialized') return null;
  let result;
  switch (method) {
    case 'initialize':
      result = { protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} }, serverInfo: { name: 'maga-anchors', version: '1.0.0' } };
      break;
    case 'ping': result = {}; break;
    case 'tools/list': result = { tools: MCP_TOOLS }; break;
    case 'tools/call':
      if (typeof params?.name !== 'string') return failure(id, -32602, 'Invalid params');
      result = handleToolCall(params.name, params.arguments, opts);
      break;
    default: return failure(id, -32601, 'Method not found');
  }
  return { jsonrpc: '2.0', id, result };
}

export function startStdioMcpServer() {
  let pending = Buffer.alloc(0);
  process.stdin.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length) {
      const newline = pending.indexOf(10);
      if (newline < 0) return;
      const line = pending.toString('utf8', 0, newline).trim();
      const header = /^Content-Length:\s*(\d+)$/i.exec(line);
      let body = line;
      if (header) {
        const separator = /\r?\n\r?\n/.exec(pending.toString('latin1'));
        if (!separator) return;
        const start = separator.index + separator[0].length;
        const end = start + Number(header[1]);
        if (pending.length < end) return;
        body = pending.toString('utf8', start, end);
        pending = pending.subarray(end);
      } else {
        pending = pending.subarray(newline + 1);
        if (!line) continue;
      }
      let response;
      try { response = dispatchJsonRpcMessage(JSON.parse(body)); }
      catch { response = failure(null, -32700, 'Parse error'); }
      if (!response) continue;
      const json = JSON.stringify(response);
      process.stdout.write(header ? `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}` : json + '\n');
    }
  });
}

export function isDirectEntryExecution(moduleUrl) {
  if (!process.argv[1]) return false;
  const canonical = file => {
    const real = fs.realpathSync.native(file);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  try { return canonical(process.argv[1]) === canonical(fileURLToPath(moduleUrl)); }
  catch { return false; }
}

if (isDirectEntryExecution(import.meta.url)) startStdioMcpServer();
