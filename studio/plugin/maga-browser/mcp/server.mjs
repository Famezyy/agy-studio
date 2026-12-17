#!/usr/bin/env node
/**
 * Stdio JSON-RPC 2.0 MCP server for `maga-browser`.
 * Forwards validated browser tool calls to the Automation Broker over `./lib/core.gen.mjs`.
 * 100% self-contained & domain-neutral (Law 2 & Law 3) with INV-02 direct-entry guard.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MCP_TOOLS, validateBrowserToolArgs } from './tools.mjs';

const SERVER_INFO = Object.freeze({ name: 'maga-browser', version: '1.0.0' });

function rpcFailure(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

async function defaultCreateIpcClient() {
  const core = await import('./lib/core.gen.mjs');
  return core.createAutomationIpcClient({
    clientRole: 'mcp_browser',
    reconnect: true,
  });
}

export function createBrowserMcpServer({
  ipcClient = null,
  createIpcClient = defaultCreateIpcClient,
  requestTimeoutMs = 30_000,
} = {}) {
  let clientPromise = ipcClient ? Promise.resolve(ipcClient) : null;

  async function getClient() {
    if (!clientPromise) {
      clientPromise = Promise.resolve().then(() => createIpcClient());
    }
    return clientPromise;
  }

  async function handleToolCall(name, rawArgs) {
    const validated = validateBrowserToolArgs(name, rawArgs);
    if (!validated.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'invalid_arguments', message: validated.error } }) }],
      };
    }
    try {
      const client = await getClient();
      const response = await client.request(validated.operation, validated.arguments, {
        ...(validated.taskId ? { taskId: validated.taskId } : {}),
        ...(validated.taskGen !== undefined ? { taskGen: validated.taskGen } : {}),
        ...(validated.leaseId ? { leaseId: validated.leaseId } : {}),
        ...(validated.approvalId ? { approvalId: validated.approvalId } : {}),
        timeoutMs: requestTimeoutMs,
      });
      const isError = response?.ok === false || Boolean(response?.error);
      return {
        isError,
        content: [{ type: 'text', text: JSON.stringify(response ?? { ok: false, error: { code: 'empty_response' } }) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            error: { code: err?.code || 'broker_unavailable', message: String(err?.message || err) },
          }),
        }],
      };
    }
  }

  async function dispatchJsonRpcMessage(msg) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return rpcFailure(null, -32600, 'Invalid Request');
    }
    const { id, method, params } = msg;
    if (id === undefined || method === 'notifications/initialized') return null;

    switch (method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        };
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      case 'tools/call': {
        if (typeof params?.name !== 'string') {
          return rpcFailure(id, -32602, 'Invalid params');
        }
        const result = await handleToolCall(params.name, params.arguments);
        return { jsonrpc: '2.0', id, result };
      }
      default:
        return rpcFailure(id, -32601, 'Method not found');
    }
  }

  function startStdio({ stdin = process.stdin, stdout = process.stdout } = {}) {
    let pending = Buffer.alloc(0);
    stdin.on('data', (chunk) => {
      pending = Buffer.concat([pending, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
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
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          const errJson = JSON.stringify(rpcFailure(null, -32700, 'Parse error'));
          stdout.write(header ? `Content-Length: ${Buffer.byteLength(errJson)}\r\n\r\n${errJson}` : `${errJson}\n`);
          continue;
        }
        dispatchJsonRpcMessage(parsed).then((response) => {
          if (!response) return;
          const json = JSON.stringify(response);
          stdout.write(header ? `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}` : `${json}\n`);
        });
      }
    });
  }

  async function close() {
    if (!clientPromise) return;
    try {
      const client = await clientPromise;
      client?.close?.();
    } catch {}
  }

  return {
    handleToolCall,
    dispatchJsonRpcMessage,
    startStdio,
    close,
  };
}

export function isDirectEntryExecution(moduleUrl) {
  if (!process.argv[1]) return false;
  const canonical = (file) => {
    const real = fs.realpathSync.native(file);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  try {
    return canonical(process.argv[1]) === canonical(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isDirectEntryExecution(import.meta.url)) {
  createBrowserMcpServer().startStdio();
}
