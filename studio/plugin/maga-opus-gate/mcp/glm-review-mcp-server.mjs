#!/usr/bin/env node
/**
 * Read-only GLM / OpenAI-Compatible Review MCP Server (`maga-opus-gate`).
 * 100% self-contained (Node built-ins only; zero external or parent imports).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';
const DEFAULT_MODEL = 'glm-4.7';
const MAX_DIFF_CHARS = 36_000;
const REVIEW_KINDS = ['plan', 'risk', 'stop', 'review', 'debug', 'diff', 'release', 'code_audit'];
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const MCP_TOOLS = [
  {
    name: 'glm_review',
    description:
      'Run a read-only cross-model code or plan review via the user-configured GLM / OpenAI-compatible API endpoint. Returns Verdict (APPROVE | REVISE | HOLD) and prioritized P0/P1/P2 findings.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          minLength: 1,
          maxLength: 2000,
          pattern: '\\S',
          description: 'Concise review goal, changed scope, or key assumptions to verify.',
        },
        diff: {
          type: 'string',
          maxLength: 40000,
          description: 'Optional unified diff or plan text to review. If omitted and cwd is a Git repo, reads bounded `git diff HEAD`.',
        },
        cwd: {
          type: 'string',
          maxLength: 500,
          description: 'Optional repository working directory for read-only git diff fallback.',
        },
        kind: {
          type: 'string',
          enum: REVIEW_KINDS,
          description: 'Review checkpoint kind.',
        },
        focus: {
          type: 'string',
          maxLength: 1000,
          description: 'Optional focus constraints or specific questions.',
        },
      },
      required: ['goal'],
      additionalProperties: false,
    },
  },
];

function resolveStateDir(opts = {}) {
  return (
    opts.stateDir ||
    process.env.ANTI_CLAUDE_STATE_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude')
  );
}

export function loadGlmConfig(opts = {}) {
  const cfgPath = opts.configFile || path.join(resolveStateDir(opts), 'glm-review-config.json');
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const baseUrlRaw = typeof raw.baseUrl === 'string' && raw.baseUrl.trim() ? raw.baseUrl.trim() : DEFAULT_BASE_URL;
    const u = new URL(baseUrlRaw);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname.toLowerCase()))) return null;
    const baseUrl = `${u.origin}${u.pathname.replace(/\/chat\/completions\/?$/i, '').replace(/\/+$/, '')}`;
    const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : DEFAULT_MODEL;
    const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';
    return { baseUrl, model, apiKey };
  } catch {
    return null;
  }
}

function readGitDiffFallback(cwd) {
  if (!cwd || typeof cwd !== 'string' || !fs.existsSync(cwd)) return '';
  try {
    const out = execFileSync('git', ['-C', cwd, 'diff', 'HEAD', '-U3'], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (!out) return '';
    return out.length > MAX_DIFF_CHARS ? `${out.slice(0, MAX_DIFF_CHARS)}\n... [truncated]` : out;
  } catch {
    return '';
  }
}

export function parseReviewVerdict(text) {
  const s = String(text || '');
  const explicit = s.match(/\bverdict\s*[:：]\s*\*{0,2}(APPROVE|REVISE|HOLD)\*{0,2}\b/i);
  if (explicit) return explicit[1].toUpperCase();
  const head = s.slice(0, 300).match(/\b(APPROVE|REVISE|HOLD)\b/);
  return head ? head[1].toUpperCase() : 'UNKNOWN';
}

export async function runGlmReview(rawArgs = {}, opts = {}) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
  if (!goal) return { ok: false, error: 'missing_goal', message: 'goal is required' };
  const kind = REVIEW_KINDS.includes(args.kind) ? args.kind : 'review';
  const focus = typeof args.focus === 'string' ? args.focus.trim().slice(0, 1000) : '';
  let diff = typeof args.diff === 'string' ? args.diff.trim() : '';
  if (!diff && typeof args.cwd === 'string' && args.cwd.trim()) {
    diff = readGitDiffFallback(args.cwd.trim());
  }
  if (diff.length > MAX_DIFF_CHARS) diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n... [truncated]`;

  const cfg = opts.config || loadGlmConfig(opts);
  if (!cfg || !cfg.apiKey) {
    return {
      ok: false,
      error: 'glm_api_key_missing',
      message: 'GLM API Key is not configured. Open AGY Studio Settings -> Workflow & Automation -> Cross-review to set your API Key.',
    };
  }

  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'fetch_unavailable', message: 'Global fetch is unavailable in this Node runtime.' };
  }

  const systemPrompt = [
    'You are an independent, strictly read-only senior code & architecture reviewer.',
    'Start your response with `Verdict: APPROVE`, `Verdict: REVISE`, or `Verdict: HOLD`.',
    'Then list concise, concrete findings grouped by P0 (blocker/bug/security), P1 (material risk/edge case), and P2 (minor/backlog) with exact `file:line` references when visible in the diff.',
    'Do not suggest unrelated refactors or invent files not present in the context. Keep the response under 500 words.',
  ].join('\n');

  const userParts = [
    `Review Kind: ${kind}`,
    `Goal / Context:\n${goal}`,
    ...(focus ? [`Focus / Constraints:\n${focus}`] : []),
    ...(diff ? [`Diff / Artifact:\n\`\`\`diff\n${diff.replace(/```/g, "'''")}\n\`\`\``] : ['(No diff provided; review the goal/plan directly.)']),
  ];

  const endpoint = `${cfg.baseUrl}/chat/completions`;
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userParts.join('\n\n') },
        ],
        temperature: 0.2,
      }),
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(90_000) : undefined,
    });
    if (!res.ok) {
      let detail = '';
      try {
        const errJson = await res.json();
        detail = String(errJson?.error?.message || errJson?.message || '').trim().slice(0, 240);
      } catch {}
      return {
        ok: false,
        error: res.status === 401 || res.status === 403 ? 'auth_failed' : `http_${res.status}`,
        status: res.status,
        message: detail || `GLM API returned HTTP ${res.status}`,
      };
    }
    const data = await res.json();
    const review = String(data?.choices?.[0]?.message?.content || '').trim();
    if (!review) return { ok: false, error: 'empty_response', message: 'GLM API returned an empty review response.' };
    const verdict = parseReviewVerdict(review);
    return {
      ok: true,
      verdict,
      model: String(data?.model || cfg.model),
      baseUrl: cfg.baseUrl,
      review,
      usage: data?.usage || null,
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.name === 'TimeoutError' ? 'network_timeout' : 'network_error',
      message: String(err?.message || err).slice(0, 240),
    };
  }
}

export async function handleToolCall(name, rawArgs, opts = {}) {
  if (name !== 'glm_review') {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'unknown_tool' }) }] };
  }
  const result = await runGlmReview(rawArgs, opts);
  return { isError: !result.ok, content: [{ type: 'text', text: JSON.stringify(result) }] };
}

const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

export async function dispatchJsonRpcMessage(msg, opts = {}) {
  if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') return failure(null, -32600, 'Invalid Request');
  const { id, method, params } = msg;
  if (id === undefined || method === 'notifications/initialized') return null;
  let result;
  switch (method) {
    case 'initialize':
      result = { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'maga-opus-gate', version: '1.0.0' } };
      break;
    case 'ping':
      result = {};
      break;
    case 'tools/list':
      result = { tools: MCP_TOOLS };
      break;
    case 'tools/call':
      if (typeof params?.name !== 'string') return failure(id, -32602, 'Invalid params');
      result = await handleToolCall(params.name, params.arguments, opts);
      break;
    default:
      return failure(id, -32601, 'Method not found');
  }
  return { jsonrpc: '2.0', id, result };
}

export function startStdioMcpServer() {
  let pending = Buffer.alloc(0);
  let chain = Promise.resolve();
  process.stdin.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length) {
      const newline = pending.indexOf(10);
      if (newline < 0) return;
      const line = pending.toString('utf8', 0, newline).trim();
      const header = /^Content-Length:\s*(\d+)$/i.exec(line);
      let body = line;
      let framed = false;
      if (header) {
        const separator = /\r?\n\r?\n/.exec(pending.toString('latin1'));
        if (!separator) return;
        const start = separator.index + separator[0].length;
        const end = start + Number(header[1]);
        if (pending.length < end) return;
        body = pending.toString('utf8', start, end);
        pending = pending.subarray(end);
        framed = true;
      } else {
        pending = pending.subarray(newline + 1);
        if (!line) continue;
      }
      chain = chain.then(async () => {
        let response;
        try {
          response = await dispatchJsonRpcMessage(JSON.parse(body));
        } catch {
          response = failure(null, -32700, 'Parse error');
        }
        if (!response) return;
        const json = JSON.stringify(response);
        process.stdout.write(framed ? `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}` : `${json}\n`);
      });
    }
  });
}

function isDirectEntryExecution(moduleUrl) {
  if (!process.argv[1]) return false;
  const canonical = (file) => {
    const real = fs.realpathSync.native(file);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  try { return canonical(process.argv[1]) === canonical(fileURLToPath(moduleUrl)); } catch { return false; }
}

if (isDirectEntryExecution(import.meta.url)) startStdioMcpServer();
