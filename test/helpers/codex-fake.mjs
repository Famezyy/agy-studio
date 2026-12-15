import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

/** Write an ESM program and return its PATH-compatible launcher. */
export function writeFakeCodexBin(dir, scriptBody) {
  fs.mkdirSync(dir, { recursive: true });
  const script = path.resolve(dir, 'codex.mjs');
  fs.writeFileSync(script, scriptBody);
  const windows = process.platform === 'win32';
  const bin = path.resolve(dir, windows ? 'codex.cmd' : 'codex');
  if (windows) {
    fs.writeFileSync(bin, `@echo off\r\n"${process.execPath.replaceAll('%', '%%')}" "%~dp0codex.mjs" %*\r\n`);
  } else {
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(bin, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`);
    fs.chmodSync(bin, 0o755);
  }
  return bin;
}

/** Handlers are static results or (params, request) functions. Use .serve() in a fake binary. */
export function makeAppServerResponder(handlers = {}) {
  async function respond(request) {
    const { id, method, params } = request;
    const response = { jsonrpc: '2.0', id };
    if (!Object.hasOwn(handlers, method)) {
      if (id === undefined) return;
      return { ...response, error: { code: -32601, message: `Method not found: ${method}` } };
    }
    const handler = handlers[method];
    const result = typeof handler === 'function' ? await handler(params, request) : handler;
    if (id === undefined) return;
    return result?.error ? { ...response, error: result.error } : { ...response, result: result ?? null };
  }
  respond.serve = async (input = process.stdin, output = process.stdout) => {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      const reply = await respond(JSON.parse(line));
      if (reply) output.write(JSON.stringify(reply) + '\n');
    }
  };
  return respond;
}
