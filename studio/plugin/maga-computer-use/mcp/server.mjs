/**
 * AGY Studio Computer Use — Pure Node Stdio MCP Server (JSON-RPC 2.0).
 * 100% self-contained: imports only `node:*`, `./tools.mjs`, and lazily
 * `./lib/core.gen.mjs` (generated via `npm run build:hooks`), with injectable
 * clientFactory for hermetic unit testing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPUTER_TOOLS, stripComputerToolMetadata, validateToolCall } from './tools.mjs';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const SERVER_INFO = Object.freeze({ name: 'maga-computer-use', version: '1.0.0' });

function makeJsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function makeToolTextResult(payload, isError = false) {
  return {
    isError,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

async function createDefaultAutomationClient(opts = {}) {
  const core = await import('./lib/core.gen.mjs');
  if (typeof core.createAutomationIpcClient !== 'function') {
    throw new Error('Missing createAutomationIpcClient in ./lib/core.gen.mjs');
  }
  return core.createAutomationIpcClient({
    clientRole: 'mcp-computer-use',
    metadata: { plugin: 'maga-computer-use', version: SERVER_INFO.version },
    ...opts,
  });
}

export async function handleToolCall(name, rawArgs, { getClient } = {}) {
  let validated;
  try {
    validated = validateToolCall(name, rawArgs);
  } catch (err) {
    return makeToolTextResult({ ok: false, outcome: 'refused', code: 'invalid_arguments', message: String(err?.message || err) }, true);
  }

  let client;
  try {
    client = await getClient();
  } catch (err) {
    return makeToolTextResult({
      ok: false,
      outcome: 'refused',
      code: err?.code || 'broker_unavailable',
      message: String(err?.message || err || 'Automation broker unavailable'),
    }, true);
  }

  try {
    const {
      taskId,
      taskGen,
      leaseId,
      approvalId,
      arguments: operationArgs,
    } = stripComputerToolMetadata(validated);
    const response = await client.request(name, operationArgs, {
      ...(taskId ? { taskId } : {}),
      ...(taskGen !== undefined ? { taskGen } : {}),
      ...(leaseId ? { leaseId } : {}),
      ...(approvalId ? { approvalId } : {}),
    });
    const payload = response?.result !== undefined ? response.result : response;
    const isError = payload?.ok === false || response?.ok === false;
    return makeToolTextResult(payload, Boolean(isError));
  } catch (err) {
    return makeToolTextResult({
      ok: false,
      outcome: 'outcome_unknown',
      code: err?.code || 'broker_request_failed',
      message: String(err?.message || err || 'Broker request failed'),
    }, true);
  }
}

export async function dispatchJsonRpcMessage(msg, runtimeOpts = {}) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return makeJsonRpcError(null, -32600, 'Invalid Request');
  }
  const { id, method, params } = msg;
  if (id === undefined || method === 'notifications/initialized') return null;

  switch (method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: COMPUTER_TOOLS } };
    case 'tools/call': {
      if (typeof params?.name !== 'string') {
        return makeJsonRpcError(id, -32602, 'Invalid params: tool name is required');
      }
      const result = await handleToolCall(params.name, params.arguments ?? {}, runtimeOpts);
      return { jsonrpc: '2.0', id, result };
    }
    default:
      return makeJsonRpcError(id, -32601, `Method not found: ${method}`);
  }
}

export function createComputerMcpServer({
  input = process.stdin,
  output = process.stdout,
  ipcClient = null,
  clientFactory = createDefaultAutomationClient,
  clientOpts = {},
  onShutdown = null,
} = {}) {
  let ownedClient = ipcClient;
  let clientPromise = null;
  let shuttingDown = false;
  let shutdownPromise = null;
  let pendingBuf = Buffer.alloc(0);
  const inFlight = new Set();

  const getClient = async () => {
    if (ownedClient) return ownedClient;
    if (!clientPromise) {
      clientPromise = Promise.resolve()
        .then(() => clientFactory(clientOpts))
        .then((c) => {
          ownedClient = c;
          return c;
        })
        .catch((err) => {
          clientPromise = null;
          throw err;
        });
    }
    return clientPromise;
  };

  const writeResponse = (payload, useContentLength = false) => {
    if (!payload || output.destroyed || output.writableEnded) return;
    const json = JSON.stringify(payload);
    try {
      if (useContentLength) {
        output.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
      } else {
        output.write(`${json}\n`);
      }
    } catch {}
  };

  const processBody = async (rawBody, useContentLength) => {
    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      writeResponse(makeJsonRpcError(null, -32700, 'Parse error'), useContentLength);
      return;
    }
    try {
      const resp = await dispatchJsonRpcMessage(parsed, { getClient });
      if (resp) writeResponse(resp, useContentLength);
    } catch (err) {
      if (parsed && typeof parsed === 'object' && parsed.id !== undefined) {
        writeResponse(makeJsonRpcError(parsed.id, -32603, String(err?.message || err || 'Internal error')), useContentLength);
      }
    }
  };

  const onData = (chunk) => {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    pendingBuf = Buffer.concat([pendingBuf, bufChunk]);
    while (pendingBuf.length > 0) {
      const nl = pendingBuf.indexOf(10);
      if (nl < 0) return;
      const line = pendingBuf.toString('utf8', 0, nl).trim();
      const headerMatch = /^Content-Length:\s*(\d+)$/i.exec(line);
      let body = line;
      let framed = false;
      if (headerMatch) {
        framed = true;
        const sep = /\r?\n\r?\n/.exec(pendingBuf.toString('latin1'));
        if (!sep) return;
        const start = sep.index + sep[0].length;
        const end = start + Number(headerMatch[1]);
        if (pendingBuf.length < end) return;
        body = pendingBuf.toString('utf8', start, end);
        pendingBuf = pendingBuf.subarray(end);
      } else {
        pendingBuf = pendingBuf.subarray(nl + 1);
        if (!line) continue;
      }
      const p = processBody(body, framed).finally(() => inFlight.delete(p));
      inFlight.add(p);
    }
  };

  const shutdown = (reason = 'mcp_disconnect') => {
    if (shuttingDown) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      if (inFlight.size > 0) {
        await Promise.race([
          Promise.allSettled([...inFlight]),
          new Promise((resolve) => {
            const t = setTimeout(resolve, 100);
            t.unref?.();
          }),
        ]);
      }
      if (ownedClient && !ipcClient && typeof ownedClient.close === 'function') {
        try { ownedClient.close(); } catch {}
      }
      if (typeof onShutdown === 'function') {
        try { await onShutdown(reason); } catch {}
      }
    })();
    return shutdownPromise;
  };

  const onInputClose = () => {
    if (pendingBuf.length > 0) {
      const rest = pendingBuf.toString('utf8').trim();
      pendingBuf = Buffer.alloc(0);
      if (rest && !/^Content-Length:/i.test(rest)) {
        const p = processBody(rest, false).finally(() => inFlight.delete(p));
        inFlight.add(p);
      }
    }
    void shutdown('mcp_disconnect');
  };

  input.on('data', onData);
  input.once('end', onInputClose);
  input.once('close', onInputClose);

  return {
    getClient,
    shutdown,
    waitIdle: () => Promise.allSettled([...inFlight]),
    destroy: () => {
      input.removeListener('data', onData);
      input.removeListener('end', onInputClose);
      input.removeListener('close', onInputClose);
    },
  };
}

/** INV-02: Normalize process.argv[1] via fs.realpathSync.native (lowercased on win32). */
export function isDirectEntryExecution(moduleUrl = import.meta.url) {
  if (!process.argv[1]) return false;
  const canonical = (file) => {
    const real = fs.realpathSync.native(path.resolve(file));
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  try {
    return canonical(process.argv[1]) === canonical(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isDirectEntryExecution(import.meta.url)) {
  const server = createComputerMcpServer({
    onShutdown: () => {
      const t = setTimeout(() => process.exit(0), 25);
      t.unref?.();
    },
  });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.once(sig, () => {
      void server.shutdown(`signal_${sig}`).then(() => process.exit(0));
    });
  }
}
