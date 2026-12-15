import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { redactSensitiveText, sha1Short } from './../hooks/lib/anchor-paths.mjs';

const kinds = ['veto', 'dead_end', 'quant'];
const topicPattern = /^[a-z0-9][a-z0-9_-]{1,39}$/;
// Antigravity compiles tool patterns with RE2. Each dot must precede a non-dot.
const targetPattern = /^(AGENTS\.md|GEMINI\.md|\.agents\/rules\/[a-z0-9](\.?[a-z0-9_-])*\.md)$/;
const targetMaxLength = '.agents/rules/'.length + 64 + '.md'.length;
const limits = { text: 500, diff: 1200, why: 240 };
const string = maxLength => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S' });

function tool(name, description, properties, required = Object.keys(properties)) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

export const MCP_TOOLS = [
  tool('anchor', 'Preserve a veto, failed approach or quantitative constraint across session compactions.', {
    kind: { type: 'string', enum: kinds }, text: string(limits.text),
  }),
  tool('memory_note', 'Save a durable project note under a topic. Limit three notes per session.', {
    topic: { type: 'string', pattern: topicPattern.source }, text: string(limits.text),
  }),
  tool('rule_propose', 'Queue a rule change for review without editing the target.', {
    target: { type: 'string', pattern: targetPattern.source, maxLength: targetMaxLength },
    diff: string(limits.diff), why: string(limits.why),
  }),
];

function clean(value, field) {
  const max = limits[field];
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(`Expected non-empty ${field} up to ${max} characters`);
  }
  return redactSensitiveText(value.trim());
}

// The hook repeats validation before any persistence, including wrapped MCP calls.
export function validateCall(name, args) {
  const { kind, text, topic, target, diff, why } = args ?? {};
  const id = value => sha1Short(value, 12).slice(0, 12);
  switch (name) {
    case 'anchor': {
      if (!kinds.includes(kind)) throw new Error('Invalid kind');
      const cleanText = clean(text, 'text');
      return { ok: true, anchorId: 'anc:' + id(kind + ':' + text), kind, text: cleanText };
    }
    case 'memory_note': {
      if (typeof topic !== 'string' || !topicPattern.test(topic)) throw new Error('Invalid topic');
      const cleanText = clean(text, 'text');
      return { ok: true, noteId: 'mem:' + id(topic + ':' + text), topic,
        relPath: `.agents/memory/${topic}.md`, text: cleanText };
    }
    case 'rule_propose': {
      if (typeof target !== 'string' || target.length > targetMaxLength || !targetPattern.test(target)) {
        throw new Error('Invalid rule target');
      }
      const cleanDiff = clean(diff, 'diff'), cleanWhy = clean(why, 'why');
      return { ok: true, proposalId: 'prop:' + id(target + ':' + diff + ':' + why), target, diff: cleanDiff, why: cleanWhy, status: 'pending' };
    }
    default: throw new Error('Unknown tool');
  }
}

export function handleToolCall(name, rawArgs) {
  let result;
  try { result = validateCall(name, rawArgs); } catch (error) { result = { ok: false, error: error.message }; }
  return { isError: !result.ok, content: [{ type: 'text', text: JSON.stringify(result) }] };
}

const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

export function dispatchJsonRpcMessage(msg) {
  if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') return failure(null, -32600, 'Invalid Request');
  const { id, method, params } = msg;
  if (id === undefined || method === 'notifications/initialized') return null;
  let result;
  switch (method) {
    case 'initialize':
      result = { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'maga-anchors', version: '1.0.0' } };
      break;
    case 'ping': result = {}; break;
    case 'tools/list': result = { tools: MCP_TOOLS }; break;
    case 'tools/call':
      if (typeof params?.name !== 'string') return failure(id, -32602, 'Invalid params');
      result = handleToolCall(params.name, params.arguments);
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
        const start = separator.index + separator[0].length, end = start + Number(header[1]);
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
  try { return canonical(process.argv[1]) === canonical(fileURLToPath(moduleUrl)); } catch { return false; }
}

if (isDirectEntryExecution(import.meta.url)) startStdioMcpServer();
